"""Owner-reviewed floor reset with a verified private snapshot and atomic writes."""
from __future__ import annotations

import gzip
from hashlib import sha256
from uuid import uuid4

from bson.json_util import CANONICAL_JSON_OPTIONS, dumps
from fastapi import HTTPException
from pymongo.read_concern import ReadConcern
from pymongo.write_concern import WriteConcern

from media_storage.base import StorageError
from models import now_iso

FLOORS = {
    "ground-floor": ("Ground Floor — Tiles", "RESET GROUND FLOOR"),
    "first-floor": ("Sanitary Bathroom Floor", "RESET SANITARY FLOOR"),
    "second-floor": ("Kitchen Floor", "RESET KITCHEN FLOOR"),
    "third-floor": ("Furniture Floor", "RESET FURNITURE FLOOR"),
}
VISIBLE_CUSTOMER = {"floor_reset_id": {"$exists": False}}
KITCHEN = "second-floor"
MAX_RECORDS = 10000
MAX_SNAPSHOT_BYTES = 24 * 1024 * 1024
PRESERVED = {
    "customer_orders": "Placed customer orders",
    "purchase_orders": "Purchase orders",
    "payments": "Payment records",
    "godown_stock": "Inventory lots",
    "ready_batches": "Ready stock batches",
    "dispatches": "Dispatch records",
    "chalans": "Delivery challans",
    "material_movements": "Inventory movements",
}
QUOTE_REFERENCE_FIELDS = {
    "customer_orders": ("quotation_id",),
    "purchase_orders": ("quotation_id", "items.quotation_id"),
    "payments": ("quotation_id",),
    "godown_stock": ("source_quotation_id", "allocations.quotation_id"),
    "material_movements": ("quotation_id",),
    "event_outbox": ("payload.quotation_id",),
}
QUOTE_RESET_STATUSES = {
    "draft", "sent", "rejected", "expired", "cancelled", "canceled",
    "pending_approval", "approved", "lost",
}


async def require_owner(database, user, floor_id, *, session=None):
    if user.role != "owner" or not await database.users.find_one(
        {"id": user.id, "role": "owner", "active": True,
         "is_deleted": {"$ne": True}, "deleted_at": {"$in": [None, ""]}},
        {"_id": 1}, session=session,
    ):
        raise HTTPException(403, "Only the Owner can reset floor data.")
    if floor_id not in FLOORS:
        raise HTTPException(404, "Select a supported floor.")
    if user.active_floor_id != floor_id:
        raise HTTPException(409, "The selected floor does not match this request.")


async def _snapshot(database, floor_id, session):
    floor = {"floor_id": floor_id}
    restore, bytes_used = {}, 0

    async def capture(name, query, *, exclude_ids=()):
        nonlocal bytes_used
        result = []
        cursor = database[name].find(query, session=session).sort("_id", 1)
        async for row in cursor:
            if row.get("id") in exclude_ids:
                continue
            result.append(row)
            bytes_used += len(dumps(row, json_options=CANONICAL_JSON_OPTIONS).encode())
            if len(result) > MAX_RECORDS or bytes_used > MAX_SNAPSHOT_BYTES:
                raise HTTPException(413, "This floor needs a larger operator-managed backup before reset.")
        restore[name] = result
        return result

    customers = await capture("customers", {**floor, **VISIBLE_CUSTOMER,
        "deleted_at": {"$in": [None, ""]}, "is_deleted": {"$ne": True}})
    await capture("walkins", floor)
    await capture("followups", floor)
    floor_quotes = await database.quotations.find(floor, {"id": 1}, session=session).limit(
        MAX_RECORDS + 1).to_list(MAX_RECORDS + 1)
    if len(floor_quotes) > MAX_RECORDS:
        raise HTTPException(413, "This floor needs a larger operator-managed backup before reset.")
    quote_ids = [row["id"] for row in floor_quotes if row.get("id")]
    quote_protected = set()
    for name, fields in QUOTE_REFERENCE_FIELDS.items():
        extra = {"event_type": "OrderPlaced"} if name == "event_outbox" else {}
        for field in fields:
            quote_protected.update(await database[name].distinct(
                field, {**extra, field: {"$in": quote_ids}}, session=session))
    quotes = await capture("quotations", {**floor, "status": {"$in": list(QUOTE_RESET_STATUSES)}},
                           exclude_ids=quote_protected)
    if floor_id == "third-floor":
        await capture("furniture_quotations", {**floor, "status": "draft",
            "deposits.0": {"$exists": False}})
    projects = []
    if floor_id == KITCHEN:
        projects = await capture("kitchen_projects", {**floor, "deleted_at": {"$exists": False}})
        await capture("kitchen_stage_followups", floor)

    quote_ids_to_reset = [row["id"] for row in quotes]
    shares = await capture("quotation_shares", {**floor, "quotation_id": {"$in": quote_ids_to_reset}})
    # Pending PDF events can recreate CRM activity from an archived quotation.
    # The producer binds this event to the globally unique quotation ID.
    await capture("event_outbox", {"event_type": "QuotationGenerated",
        "payload.quotation_id": {"$in": quote_ids_to_reset}})

    ids = [row["id"] for row in customers]
    removed = [row["id"] for key in ("quotations", "walkins", "followups",
        "furniture_quotations", "kitchen_projects") for row in restore.get(key, []) if row.get("id")]
    await capture("activity_events", {**floor,
        "entity_type": {"$in": ["customer", "quotation", "walkin", "walk_in", "followup", "kitchen_project"]},
        "$or": [{"entity_id": {"$in": ids + removed}},
                {"customer_id": {"$in": ids}, "entity_type": "customer"}]})

    protected = {label: await database[name].count_documents(floor, session=session)
                 for name, label in PRESERVED.items()}
    protected["Quotations with financial links or committed status"] = (
        len(floor_quotes) - len(quotes)
        + await database.furniture_quotations.count_documents(floor, session=session)
        - len(restore.get("furniture_quotations", [])))
    orders = [order for project in projects for order in project.get("orders") or []]
    protected["Kitchen order records retained in archived projects"] = len(orders)
    protected["Kitchen advance and payment entries retained"] = sum(
        bool(order.get("advance")) + len(order.get("installments") or []) for order in orders)
    documents = len(shares) + sum(len(project.get("attachments") or []) for project in projects)
    counts = {
        "Customer floor associations": len(customers),
        "Projects": len(projects),
        "Quotations": sum(len(restore.get(name, [])) for name in ("quotations", "furniture_quotations"))
            + sum(len(project.get("quotation_versions") or []) for project in projects),
        "Follow-ups": len(restore["followups"]) + len(restore.get("kitchen_stage_followups", [])),
        "Leads and visits": len(restore["walkins"]),
        "Activity and conversation records": len(restore["activity_events"]),
        "Document references (file bytes retained)": documents,
    }
    snapshot = dumps({"version": 1, "floor_id": floor_id, "records": restore,
                      "counts": counts, "protected": protected},
                     json_options=CANONICAL_JSON_OPTIONS, separators=(",", ":")).encode()
    return restore, snapshot, counts, protected


def _view(floor_id, backup_id, counts, protected):
    title, phrase = FLOORS[floor_id]
    return {"floor_id": floor_id, "floor_name": title, "confirmation_phrase": phrase,
            "backup_id": backup_id, "backup_verified": True, "counts": counts, "protected": protected}


async def prepare(database, storage, bucket, user, floor_id):
    await require_owner(database, user, floor_id)
    async with await database.client.start_session(snapshot=True) as session:
        _, snapshot, counts, protected = await _snapshot(database, floor_id, session)
    backup_id = str(uuid4())
    key = f"recovery/floor-resets/{floor_id}/{backup_id}.json.gz"
    archive = gzip.compress(snapshot, mtime=0)
    digest = sha256(archive).hexdigest()
    try:
        await storage.require_private_bucket(bucket)
        await storage.upload(bucket=bucket, key=key, data=archive, content_type="application/gzip",
                             upsert=False, cache_control="private, no-store")
        if await storage.download(bucket=bucket, key=key) != archive:
            raise StorageError("Floor backup checksum did not match")
    except StorageError as error:
        raise HTTPException(503, "The private backup could not be verified. Floor data was not changed.") from error
    await database.settings.with_options(write_concern=WriteConcern("majority")).insert_one({
        "_id": "floor-reset:" + backup_id, "kind": "floor-reset", "backup_key": key, "bucket": bucket,
        "backup_sha256": digest, "snapshot_sha256": sha256(snapshot).hexdigest(),
        "floor_id": floor_id, "actor_id": user.id, "actor_name": user.full_name,
        "prepared_at": now_iso(), "counts": counts, "protected": protected,
    })
    return _view(floor_id, backup_id, counts, protected)


async def execute(database, storage, user, floor_id, backup_id, confirmation):
    await require_owner(database, user, floor_id)
    if confirmation != FLOORS[floor_id][1]:
        raise HTTPException(422, "Type the displayed confirmation exactly.")
    selector = {"_id": "floor-reset:" + backup_id, "actor_id": user.id,
                "floor_id": floor_id, "kind": "floor-reset"}
    verified = await database.settings.find_one(selector)
    if not verified:
        raise HTTPException(404, "This floor does not have that verified backup.")
    if not verified.get("completed_at"):
        try:
            await storage.require_private_bucket(verified["bucket"])
            archive = await storage.download(bucket=verified["bucket"], key=verified["backup_key"])
            if sha256(archive).hexdigest() != verified["backup_sha256"]:
                raise StorageError("Floor backup checksum did not match")
        except StorageError as error:
            raise HTTPException(503, "The private backup could not be verified. Floor data was not changed.") from error

    async def commit(session):
        await require_owner(database, user, floor_id, session=session)
        manifest = await database.settings.find_one(selector, session=session)
        if not manifest:
            raise HTTPException(404, "This floor does not have that verified backup.")
        result = _view(floor_id, backup_id, manifest["counts"], manifest["protected"])
        if manifest.get("completed_at"):
            return {**result, "completed_at": manifest["completed_at"], "already_applied": True}
        rows, snapshot, _, _ = await _snapshot(database, floor_id, session)
        if sha256(snapshot).hexdigest() != manifest["snapshot_sha256"]:
            raise HTTPException(409, "Floor data changed after the backup. Review it and create a fresh backup.")
        at = now_iso()
        for name, selected in rows.items():
            if not selected:
                continue
            query = {"_id": {"$in": [row["_id"] for row in selected]}, "floor_id": floor_id}
            if name == "customers":
                # Only the floor association is hidden. The same identity can
                # still be resolved by historical documents on any floor.
                await database[name].update_many(query, {"$set": {"floor_reset_id": backup_id}}, session=session)
            elif name == "kitchen_projects":
                await database[name].update_many(query, {"$set": {"deleted_at": at, "deleted_by": user.id,
                    "is_deleted": True, "floor_reset_id": backup_id, "updated_at": at},
                    "$inc": {"version": 1}}, session=session)
            else:
                if name == "event_outbox":
                    del query["floor_id"]
                await database[name].delete_many(query, session=session)
        await database.settings.update_one({"id": "customer-reset-generation:" + floor_id},
            {"$set": {"generation": backup_id}}, upsert=True, session=session)
        await database.settings.update_one(selector, {"$set": {"completed_at": at}}, session=session)
        return {**result, "completed_at": at, "already_applied": False}

    async with await database.client.start_session() as session:
        return await session.with_transaction(commit, read_concern=ReadConcern("snapshot"),
                                              write_concern=WriteConcern("majority"))
