"""Preview and retire the active Sanitary Grohe catalogue without deleting any records.

From backend, use python -m scripts.retire_grohe_catalogue for a read-only
dependency inventory. To apply the reviewed catalogue state, pass
--apply <revision from preview> --backup-root <private local directory>.
"""
from __future__ import annotations

import argparse
import asyncio
from hashlib import sha256
import json
import os
from pathlib import Path
from tempfile import mkdtemp

from bson import BSON, json_util
from pymongo.read_concern import ReadConcern
from pymongo.write_concern import WriteConcern

from db import db
from models import now_iso
from services.mutation_admission import admission
from services.mutation_scopes import CATALOG

FLOOR = "first-floor"
BACKUP_BATCH_SIZE = 25


def revision(rows: list[dict]) -> str:
    digest = sha256()
    for row in rows:
        digest.update(BSON.encode(row))
    return digest.hexdigest()


async def load_scope(database, session=None):
    brands = await database.brands.find({"floor_id": FLOOR, "slug": "grohe"}, session=session).to_list(2)
    if len(brands) != 1 or brands[0].get("name", "").strip().casefold() != "grohe":
        raise ValueError("Expected exactly one Grohe brand on the Sanitary floor.")
    brand = brands[0]
    scope = {"floor_id": FLOOR, "brand_id": brand["id"]}
    cursor = database.products.find(scope, session=session).sort("_id", 1).batch_size(BACKUP_BATCH_SIZE)
    products = await cursor.to_list(None)
    active = [row for row in products if row.get("active") is True]
    return brand, scope, products, active


async def inventory(database, scope, products, active):
    ids = [product["id"] for product in products]
    lines = {"floor_id": FLOOR, "items.product_id": {"$in": ids}}
    stock = {"floor_id": FLOOR, "product_id": {"$in": ids}}
    relations = {"floor_id": FLOOR, "brand_id": {"$ne": scope["brand_id"]}, "active": True, "$or": [
        {field: {"$in": ids}} for field in ("accessory_ids", "compatible_ids", "related_ids", "concealed_part.product_id")
    ]}
    return {
        "active_products": len(active), "total_products": len(products), "revision": revision(active),
        "quotations": await database.quotations.count_documents(lines),
        "editable_quotations": await database.quotations.count_documents({
            **lines, "deleted_at": None, "status": {"$in": ["draft", "pending_approval", "sent", "approved"]},
            "ordered_at": None, "customer_outcome": None,
        }),
        "purchase_orders": await database.purchase_orders.count_documents(lines),
        "purchase_orders_in_progress": await database.purchase_orders.count_documents({
            **lines, "status": {"$nin": ["cancelled", "delivered"]}, "delivered_at": None,
        }),
        "stock_lots": await database.godown_stock.count_documents(stock),
        "available_stock_lots": await database.godown_stock.count_documents({**stock, "available_qty": {"$gt": 0}}),
        "other_brand_active_catalogue_dependencies": await database.products.count_documents(relations),
        "grohe_jobs_in_progress": await database.catalogue_imports.count_documents({
            **scope, "status": {"$in": ["queued", "previewing", "applying", "rollback_queued", "rolling_back"]},
        }),
    }


def write_backup(root: Path, payload: dict) -> Path:
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    folder = Path(mkdtemp(prefix="grohe-catalogue-", dir=root))
    raw = json_util.dumps(payload, json_options=json_util.CANONICAL_JSON_OPTIONS).encode()
    backup = folder / "catalogue.json"
    with os.fdopen(os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as stream:
        stream.write(raw)
        stream.flush()
        os.fsync(stream.fileno())
    if sha256(backup.read_bytes()).digest() != sha256(raw).digest():
        raise RuntimeError("The saved Grohe backup failed its integrity check.")
    return backup


async def run(database, expected_revision=None, backup_root=None):
    if expected_revision is None:
        _, scope, products, active = await load_scope(database)
        return await inventory(database, scope, products, active)
    async with admission(database, exclusive=True, operation="retire-sanitary-grohe-catalogue", scope=CATALOG):
        brand, scope, products, active = await load_scope(database)
        report = await inventory(database, scope, products, active)
        if report["revision"] != expected_revision:
            raise ValueError("The active Grohe catalogue changed since the reviewed preview.")
        if report["other_brand_active_catalogue_dependencies"] or report["grohe_jobs_in_progress"]:
            raise ValueError("An active catalogue relationship or import still depends on Grohe. Review the dependency inventory.")
        if not active:
            return {**report, "retired": 0, "remaining_active": 0}
        ids = [row["id"] for row in products]
        media = await database.product_media.find({
            "floor_id": FLOOR, "$or": [{"brand_id": brand["id"]}, {"product_id": {"$in": ids}}],
        }).batch_size(BACKUP_BATCH_SIZE).to_list(None)
        categories = await database.categories.find({
            "floor_id": FLOOR, "$or": [{"brand_id": brand["id"]}, {"id": {"$in": list({
                row["category_id"] for row in products
            } | {entry["category_id"] for row in products for entry in row.get("catalog_entries") or []})}}],
        }).to_list(None)
        order = await database.catalog_product_orders.find({
            "_id.floor_id": FLOOR, "_id.brand_id": brand["id"],
        }).to_list(None)
        category_order = await database.catalog_category_orders.find_one({"_id": scope})
        timestamp = now_iso()
        backup = write_backup(backup_root, {
            "brand": brand, "products": products, "product_media": media,
            "categories": categories, "product_orders": order, "category_order": category_order,
            "created_at": timestamp, "report": report,
        })

        async def retire(session):
            _, current_scope, _, current = await load_scope(database, session)
            if current_scope != scope or revision(current) != expected_revision:
                raise ValueError("The catalogue changed during backup. Preview the new revision.")
            result = await database.products.update_many(
                {**scope, "active": True, "id": {"$in": [row["id"] for row in current]}},
                [{"$set": {
                    "active": False, "grohe_catalogue_retired_at": timestamp, "updated_at": timestamp,
                    # The legacy detail endpoint can serve inactive custom items by ID.
                    "catalog_deleted_at": {"$cond": [
                        {"$eq": ["$is_custom", True]}, timestamp, "$catalog_deleted_at",
                    ]},
                    "catalog_version": {"$add": [{"$ifNull": ["$catalog_version", 0]}, 1]},
                }}], session=session,
            )
            if result.modified_count != len(current):
                raise RuntimeError("Grohe retirement did not match the documented backup.")
            return result.modified_count

        async with await database.client.start_session() as session:
            retired = await session.with_transaction(retire, read_concern=ReadConcern("snapshot"),
                                                    write_concern=WriteConcern("majority"))
        remaining = await database.products.count_documents({**scope, "active": True})
        return {**report, "retired": retired, "remaining_active": remaining, "backup": str(backup)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", metavar="REVIEWED_REVISION")
    parser.add_argument("--backup-root", type=Path)
    args = parser.parse_args()
    if args.apply and args.backup_root is None:
        parser.error("--apply requires --backup-root")
    try:
        print(json.dumps(asyncio.run(run(db, args.apply, args.backup_root)), indent=2))
    finally:
        db.client.close()
