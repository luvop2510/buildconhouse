"""Product / Brand / Category endpoints + AI-assisted catalog import stub."""

from services.export import spreadsheet_cell
import asyncio
import hashlib
import json
from datetime import datetime, timezone
from typing import Literal, Optional
from uuid import NAMESPACE_URL, uuid5

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, Field, ValidationError
from pymongo import ReturnDocument
from pymongo.errors import DuplicateKeyError

from auth import ROLE_HIERARCHY, floor_for_write, floor_inherit, floor_query, floor_scope_ids, get_current_user, get_floor_scoped_or_404, require_min_role
from db import db, strip_ids
from pymongo.read_concern import ReadConcern
from pymongo.write_concern import WriteConcern
from catalog_policy import MANUAL_CATALOG_SOURCE, removed_brand_document
from catalog_pipeline.self_service_files import new_product_issues
from models import Brand, BrandCreate, Category, CategoryCreate, ChemicalPackaging, ConcealedPart, Product, ProductCreate, ProductPatch, ProductVariant, SizeVariantResolution, TILES_CHEMICALS, TilePackaging, TilePriceUnit, UserPublic
from services import catalog_service, media_service
from services import catalog_product_order as product_order
from services.activity_log import log_event
from services.catalogue_changes import get_or_create_category, new_product
from services.catalogue_permissions import require_capabilities
from services.grohe_finishes import grohe_finish_rank, grohe_variant_fields, is_sanitary_grohe
from services.pagination import MAX_PAGE_LIMIT, normalize_pagination

router = APIRouter(tags=["catalog"])
FamilySort = Literal["source", "popular", "recent", "price_asc", "price_desc", "name", "custom", "default"]


async def _require_product_write(user: UserPublic, floor_id: str, capability: str) -> None:
    if floor_id == "ground-floor" and capability == "catalogue_products_delete":
        await require_capabilities(db, user.id, floor_id, capability)
    elif not user.custom_access and ROLE_HIERARCHY.get(user.role, 0) < ROLE_HIERARCHY["purchase"]:
        if floor_id != "ground-floor":
            raise HTTPException(403, "Insufficient role")
        await require_capabilities(db, user.id, floor_id, capability)


def _set_new_tile_unit(payload: dict, floor_id: str) -> None:
    unit = payload.pop("price_unit", None)
    chemical = payload.pop("chemical_packaging", None)
    if chemical is not None:
        if floor_id != "ground-floor" or unit is not None:
            raise HTTPException(422, "Tiles Chemicals use per-package pricing on the Ground Floor.")
        package = ChemicalPackaging(**chemical)
        payload["specs"] = package.catalog_specs()
        payload["variant_label"] = package.variant_label()
        return
    if unit is not None:
        if floor_id != "ground-floor":
            raise HTTPException(422, "Pricing Unit is available on the Ground Floor")
        payload["specs"] = {"price_unit": unit}


def _require_tile_rate_review(floor_id: str, updates: dict) -> None:
    if floor_id != "ground-floor":
        raise HTTPException(422, "Pricing Unit is available on the Ground Floor")
    if "price" not in updates:
        raise HTTPException(422, "Review and include the rate when changing Pricing Unit")


async def _validate_diagram_media_urls(product_id: str, updates: dict) -> None:
    for field, role in (("dimension_image_urls", "dimension"), ("seat_cover_image_urls", "seat-cover")):
        if field not in updates:
            continue
        urls = updates[field] or []
        updates[field] = urls
        if len(urls) != len(set(urls)) or any(not isinstance(url, str) or not url for url in urls):
            raise HTTPException(status_code=422, detail=f"Invalid {field}")
        if not urls:
            continue
        rows = await db.product_media.find({"product_id": product_id, "role": role, "public_url": {"$in": urls}}, {"_id": 0, "public_url": 1}).to_list(len(urls))
        if {row["public_url"] for row in rows} != set(urls):
            raise HTTPException(status_code=422, detail=f"{field} must reference images uploaded for this product")


async def _require_product_relations_on_floor(brand_id: str, category_id: str, floor_id: str, *, chemical: bool = False) -> dict:
    """Keep a product's denormalized catalog hierarchy within one floor."""
    brand, category = await asyncio.gather(
        db.brands.find_one({"id": brand_id, "floor_id": floor_id, "catalog_archived_at": None}, {"_id": 0, "id": 1, "name": 1, "slug": 1}),
        db.categories.find_one({"id": category_id, "floor_id": floor_id, "catalog_archived_at": None}, {"_id": 0, "id": 1, "brand_id": 1, "name": 1}),
    )
    if brand and removed_brand_document(brand):
        raise HTTPException(status_code=400, detail="This brand is no longer distributed")
    if not brand or not category:
        raise HTTPException(
            status_code=400,
            detail="Product brand_id and category_id must belong to the same floor as the product.",
        )
    if category.get("brand_id") and category["brand_id"] != brand_id:
        raise HTTPException(status_code=400, detail="This category belongs to a different brand.")
    if chemical and str(category.get("name", "")).upper() != TILES_CHEMICALS:
        raise HTTPException(422, "Choose the Tiles Chemicals category.")
    return brand


# ---------- Brands ----------
@router.get("/brands")
async def list_brands(user: UserPublic = Depends(get_current_user)):
    """Return every brand + its active product count, scoped to the
    caller's floor(s). Counts drive the left-rail brand badges in the
    Quotation Builder V4."""
    return await catalog_service.list_brands_with_counts(floor_ids=floor_scope_ids(user))


@router.get("/categories")
async def list_categories(
    brand_id: Optional[str] = None,
    user: UserPublic = Depends(get_current_user),
):
    """Return categories + per-brand-scoped product counts, scoped to the
    caller's floor(s).

    When `brand_id` is passed, counts reflect ONLY that brand — this is what
    powers the left-rail "Categories under Hansgrohe" list.
    """
    floors = floor_scope_ids(user)
    categories = await catalog_service.list_categories_with_counts(brand_id, floor_ids=floors)
    if brand_id and floors and len(floors) == 1:
        order = await product_order.read_category_order(db, product_order.category_order_scope(floors[0], brand_id))
        categories = product_order.order_categories(categories, order)
    return categories


@router.post("/brands", response_model=Brand)
async def create_brand(
    body: BrandCreate,
    user: UserPublic = Depends(require_min_role("purchase")),
):
    if removed_brand_document(body.model_dump()):
        raise HTTPException(status_code=400, detail="This brand is no longer distributed")
    if saved := await db.brands.find_one({"slug": body.slug, "floor_id": floor_for_write(user)}):
        detail = "A brand with this slug is archived." if saved.get("catalog_archived_at") else "A brand with this slug already exists"
        raise HTTPException(409, detail)
    payload = body.model_dump()
    payload["floor_id"] = floor_for_write(user)
    brand = Brand(**payload)
    await db.brands.insert_one(brand.model_dump())
    catalog_service.schedule_catalog_refresh()
    return brand


@router.delete("/brands/{brand_id}")
async def delete_catalog_brand(
    brand_id: str,
    confirmation: str = Query(min_length=1, max_length=200),
    user: UserPublic = Depends(get_current_user),
):
    """Retire this brand and its active catalogue entries on the selected floor."""
    if user.role != "owner":
        raise HTTPException(403, "Only the owner can delete catalogue brands.")
    floor = floor_for_write(user)
    if floor not in {"first-floor", "ground-floor"}:
        raise HTTPException(403, "Brand deletion is available on Ground and Sanitary floors.")
    changed_at = datetime.now(timezone.utc).isoformat()

    async def retire(session):
        brand = await db.brands.find_one({"id": brand_id, "floor_id": floor}, session=session)
        if not brand or removed_brand_document(brand):
            raise HTTPException(404, "Brand not found")
        if confirmation.strip() != brand["name"].strip():
            raise HTTPException(422, "Enter the exact brand name to confirm deletion.")
        if brand.get("catalog_archived_at"):
            return brand.get("catalog_archived_product_count", 0)
        if brand.get("slug") == "custom":
            raise HTTPException(409, '“Custom” is used for one-off items and cannot be deleted.')

        scope = {"floor_id": floor, "brand_id": brand_id}
        product_ids = await db.products.distinct("id", scope, session=session)
        sku_refs = await db.products.distinct("sku", {**scope, "active": True}, session=session)
        category_ids = await db.categories.distinct("id", {**scope, "catalog_archived_at": None}, session=session)
        stock = await db.godown_stock.find_one({
            "floor_id": floor, "archived": {"$ne": True}, "$and": [
                {"$or": [{"brand_id": brand_id}, {"product_id": {"$in": product_ids}}]},
                {"$or": [{"available_qty": {"$gt": 0}}, {"loaned_out_qty": {"$gt": 0}}, {"quantity_missing": True}]},
            ],
        }, {"_id": 1}, session=session)
        if stock:
            raise HTTPException(409, "This brand has stock in Godown. Resolve the remaining stock before deleting it.")

        reference_fields = ("accessory_ids", "compatible_ids", "related_ids", "variants.id", "concealed_part.product_id")
        dependency = await db.products.find_one({
            "floor_id": floor, "active": True, "brand_id": {"$ne": brand_id}, "$or": [
                *({field: {"$in": product_ids}} for field in reference_fields),
                {"concealed_part.product_id": None, "concealed_part.sku": {"$in": sku_refs}},
                {"category_id": {"$in": category_ids}}, {"catalog_entries.category_id": {"$in": category_ids}},
            ],
        }, {"_id": 1}, session=session)
        category_dependency = category_ids and await db.categories.find_one({
            "floor_id": floor, "brand_id": {"$ne": brand_id}, "catalog_archived_at": None,
            "parent_id": {"$in": category_ids},
        }, {"_id": 1}, session=session)
        if dependency or category_dependency:
            raise HTTPException(409, "Another active catalogue item uses this brand’s products or categories. Move or update it before deleting the brand.")

        products = await db.products.update_many({**scope, "active": True}, [
            {"$set": {"active": False, "catalog_deleted_at": changed_at, "catalog_deleted_by": user.id,
                      "catalog_brand_retired_at": changed_at, "updated_at": changed_at,
                      "catalog_version": {"$add": [{"$ifNull": ["$catalog_version", 0]}, 1]}}},
        ], session=session)
        archived = {"catalog_archived_at": changed_at, "catalog_archived_by": user.id, "updated_at": changed_at}
        await db.categories.update_many({**scope, "catalog_archived_at": None}, {"$set": archived}, session=session)
        await db.brands.update_one({"_id": brand["_id"]}, {"$set": {
            **archived, "catalog_archived_product_count": products.modified_count,
        }}, session=session)
        return products.modified_count

    async with await db.client.start_session() as session:
        retired = await session.with_transaction(retire, read_concern=ReadConcern("snapshot"),
                                                 write_concern=WriteConcern("majority"))
    await catalog_service.refresh_catalog_snapshot()
    return {"ok": True, "retired_products": retired}


@router.post("/categories", response_model=Category)
async def create_category(
    body: CategoryCreate,
    user: UserPublic = Depends(require_min_role("purchase")),
):
    floor = floor_for_write(user)
    identity = {"slug": body.slug, "floor_id": floor}
    if body.parent_id and not await db.categories.find_one({
        "id": body.parent_id, "floor_id": floor, "catalog_archived_at": None,
    }, {"_id": 1}):
        raise HTTPException(422, "Choose an active parent category on this floor.")
    if saved := await db.categories.find_one(identity):
        if (not saved.get("catalog_archived_at") or saved.get("brand_id")
                or saved["name"].casefold() != body.name.casefold() or saved.get("parent_id") != body.parent_id):
            raise HTTPException(409, "A category with this slug already exists.")
        restored = await db.categories.find_one_and_update(
            {**identity, "id": saved["id"]}, {"$unset": {"catalog_archived_at": "", "catalog_archived_by": ""},
                                             "$set": {"updated_at": datetime.now(timezone.utc).isoformat()}},
            return_document=ReturnDocument.AFTER,
        )
        catalog_service.schedule_catalog_refresh()
        return Category(**restored)
    payload = body.model_dump()
    payload["floor_id"] = floor
    category = Category(**payload)
    await db.categories.insert_one(category.model_dump())
    catalog_service.schedule_catalog_refresh()
    return category


@router.delete("/categories/{category_id}")
async def delete_empty_category(category_id: str, user: UserPublic = Depends(require_min_role("purchase"))):
    floor = floor_for_write(user)
    if floor not in {"first-floor", "ground-floor"}:
        raise HTTPException(403, "Category deletion is available on Ground and Sanitary floors")
    async def remove(session):
        category = await db.categories.find_one({"id": category_id, "floor_id": floor}, session=session)
        if not category:
            raise HTTPException(404, "Category not found")
        if category.get("catalog_archived_at"):
            return
        if category.get("slug") == "custom":
            raise HTTPException(409, '“Custom” is used for one-off items and cannot be deleted.')
        if await db.products.find_one({"floor_id": floor, "active": True, "$or": [
            {"category_id": category_id}, {"catalog_entries.category_id": category_id}]}, {"_id": 1}, session=session):
            raise HTTPException(409, "Move or delete the remaining products before deleting this category.")
        if await db.categories.find_one({
            "floor_id": floor, "parent_id": category_id, "catalog_archived_at": None,
        }, {"_id": 1}, session=session):
            raise HTTPException(409, "Remove the subcategories before deleting this category.")
        changed_at = datetime.now(timezone.utc).isoformat()
        await db.categories.update_one({"_id": category["_id"]}, {"$set": {
            "catalog_archived_at": changed_at, "catalog_archived_by": user.id, "updated_at": changed_at,
        }}, session=session)
    async with await db.client.start_session() as session:
        await session.with_transaction(remove, read_concern=ReadConcern("snapshot"), write_concern=WriteConcern("majority"))
    await catalog_service.refresh_catalog_snapshot()
    return {"ok": True}


async def _usage_ranked_product_page(
    *,
    query: dict,
    ranked_ids: set[str],
    rank_key,
    skip: int,
    limit: int,
) -> list[dict]:
    """Return a deterministic page with sparse usage-ranked products first.

    Usage exists for only a small fraction of the catalog. The previous path
    downloaded all 2,966 matching {id,name} rows on every page and sorted them
    in Python. This path fetches only matching usage IDs, then lets Mongo page
    the non-usage remainder by the indexed/stable (name,id) order.
    """
    ranked_pool: list[dict] = []
    if ranked_ids:
        ranked_pool = await db.products.find(
            {**query, "id": {"$in": list(ranked_ids)}},
            {"_id": 0, "id": 1, "name": 1},
        ).to_list(len(ranked_ids))
        ranked_pool.sort(key=rank_key)

    ranked_count = len(ranked_pool)
    selected_ranked = ranked_pool[skip:min(skip + limit, ranked_count)] if skip < ranked_count else []
    regular_skip = max(0, skip - ranked_count)
    regular_needed = limit - len(selected_ranked)

    async def _ranked_full() -> list[dict]:
        ids = [d["id"] for d in selected_ranked]
        if not ids:
            return []
        rows = await db.products.find({"id": {"$in": ids}}, {"_id": 0}).to_list(len(ids))
        by_id = {row["id"]: row for row in rows}
        return [by_id[pid] for pid in ids if pid in by_id]

    async def _regular_full() -> list[dict]:
        if regular_needed <= 0:
            return []
        regular_query = query if not ranked_ids else {**query, "id": {"$nin": list(ranked_ids)}}
        return await db.products.find(regular_query, {"_id": 0}).sort([
            ("name", 1), ("id", 1),
        ]).skip(regular_skip).limit(regular_needed).to_list(regular_needed)

    ranked_full, regular_full = await asyncio.gather(_ranked_full(), _regular_full())
    return [*ranked_full, *regular_full]

# ---------- Products ----------
@router.get("/products")
async def list_products(
    q: Optional[str] = Query(None, max_length=120, description="Literal free text search on name/sku/description/series/family/finish/colour/tags"),
    brand_id: Optional[str] = None,
    category_id: Optional[str] = None,
    subcategory: Optional[str] = None,
    series: Optional[str] = None,
    family_key: Optional[str] = None,
    finish: Optional[str] = None,
    colour: Optional[str] = None,
    sort: str = Query("popular", description="source | popular | recent | price_asc | price_desc | name; supplier catalogs default to source order"),
    limit: int = Query(50, ge=1),
    skip: int = Query(0, ge=0),
    brand_ids: Optional[list[str]] = Query(None, max_length=100),
    category_ids: Optional[list[str]] = Query(None, max_length=100),
    subcategories: Optional[list[str]] = Query(None, max_length=100),
    series_values: Optional[list[str]] = Query(None, max_length=100),
    finishes: Optional[list[str]] = Query(None, max_length=100),
    colours: Optional[list[str]] = Query(None, max_length=100),
    sizes: Optional[list[str]] = Query(None, max_length=100),
    user: UserPublic = Depends(get_current_user),
):
    skip, limit = normalize_pagination(skip, limit)
    return await catalog_service.list_products_page(
        user_id=user.id,
        q=q,
        brand_id=brand_ids if isinstance(brand_ids, list) else brand_id,
        category_id=category_ids if isinstance(category_ids, list) else category_id,
        subcategory=subcategories if isinstance(subcategories, list) else subcategory,
        series=series_values if isinstance(series_values, list) else series,
        family_key=family_key,
        finish=finishes if isinstance(finishes, list) else finish,
        colour=colours if isinstance(colours, list) else colour,
        size=sizes if isinstance(sizes, list) else None,
        sort=sort,
        limit=limit,
        skip=skip,
        floor_ids=floor_scope_ids(user),
    )


# ---------- Hierarchy + family-grouped views ----------
@router.get("/catalog/hierarchy")
async def catalog_hierarchy(user: UserPublic = Depends(get_current_user)):
    """Return the full Brand → Category → Subcategory → Series → Family tree,
    scoped to the caller's floor(s). Only counts active products.
    """
    pipeline = [
        {"$match": {"active": True}},
        {"$group": {
            "_id": {
                "brand_id":    "$brand_id",
                "category_id": "$category_id",
                "subcategory": "$subcategory",
                "series":      "$series",
                "family_key":  "$family_key",
                "family_name": "$family_name",
            },
            "product_count": {"$sum": 1},
            "min_price":     {"$min": "$price"},
            "sample_image":  {"$first": {"$arrayElemAt": ["$images", 0]}},
            "image_quality": {"$first": "$image_quality"},
        }},
    ]
    rows, brands, cats = await catalog_service.hierarchy_rows(floor_ids=floor_scope_ids(user))

    # Fold into brand → category → subcategory → series → family tree
    tree: dict = {}
    for r in rows:
        k = r["_id"]
        bid = k.get("brand_id") or "_"
        cid = k.get("category_id") or "_"
        subcat = k.get("subcategory") or "General"
        series = k.get("series") or "Uncategorised"
        family_key = k.get("family_key") or f"{bid}:{cid}:{subcat}:{series}:_"
        family_name = k.get("family_name") or series

        brand = brands.get(bid, {"id": bid, "name": "Unknown"})
        category = cats.get(cid, {"id": cid, "name": "Uncategorised"})
        b = tree.setdefault(bid, {"brand": brand, "categories": {}})
        c = b["categories"].setdefault(cid, {"category": category, "subcategories": {},
                                           "product_count": r.get("category_product_count")})
        s = c["subcategories"].setdefault(subcat, {"name": subcat, "series": {}})
        se = s["series"].setdefault(series, {"name": series, "families": {}})
        fam = se["families"].setdefault(family_key, {
            "family_key": family_key, "family_name": family_name,
            "product_count": 0, "min_price": 0.0,
            "sample_image": None, "image_quality": None,
        })
        fam["product_count"] += r["product_count"]
        if fam["min_price"] == 0 or r["min_price"] < fam["min_price"]:
            fam["min_price"] = r["min_price"]
        if not fam["sample_image"] and r.get("sample_image"):
            fam["sample_image"] = r["sample_image"]
        if not fam["image_quality"]:
            fam["image_quality"] = r.get("image_quality")

    # Flatten to arrays for JSON friendliness
    floor_ids = floor_scope_ids(user)
    orders = {}
    if tree:
        async for entry in db.catalog_category_orders.find({
            "_id.brand_id": {"$in": list(tree)},
            **({"_id.floor_id": {"$in": floor_ids}} if floor_ids is not None else {}),
        }):
            orders[entry["_id"]["brand_id"]] = entry

    def _flatten(d: dict) -> list:
        out = []
        for bid, b in d.items():
            cats_out = []
            for cid, c in b["categories"].items():
                subs_out = []
                for subname, s in c["subcategories"].items():
                    ser_out = []
                    for sername, se in s["series"].items():
                        fams_out = list(se["families"].values())
                        fams_out.sort(key=lambda f: f["family_name"] or "")
                        ser_out.append({
                            "name": sername, "family_count": len(fams_out),
                            "product_count": sum(f["product_count"] for f in fams_out),
                            "families": fams_out,
                        })
                    ser_out.sort(key=lambda x: x["name"])
                    subs_out.append({
                        "name": subname, "series_count": len(ser_out),
                        "product_count": sum(sr["product_count"] for sr in ser_out),
                        "series": ser_out,
                    })
                subs_out.sort(key=lambda x: x["name"])
                cats_out.append({
                    "category": c["category"],
                    "subcategory_count": len(subs_out),
                    "product_count": c["product_count"] if c["product_count"] is not None else sum(sub["product_count"] for sub in subs_out),
                    "subcategories": subs_out,
                })
            cats_out.sort(key=lambda x: catalog_service._category_sort_key(x["category"]))
            order = orders.get(bid)
            if order:
                by_category = {row["category"]["id"]: row for row in cats_out}
                cats_out = [by_category[category["id"]] for category in product_order.order_categories(
                    [row["category"] for row in cats_out], order,
                )]
            out.append({
                "brand": b["brand"],
                "category_count": len(cats_out),
                "product_count": b["brand"].get("product_count", sum(c["product_count"] for c in cats_out)),
                "categories": cats_out,
            })
        out.sort(key=lambda x: x["brand"].get("name", ""))
        return out

    return {"tree": _flatten(tree)}


@router.get("/products/families")
async def list_families(
    brand_id: Optional[str] = None,
    category_id: Optional[str] = None,
    subcategory: Optional[str] = None,
    series: Optional[str] = None,
    q: Optional[str] = None,
    sort: Optional[FamilySort] = None,
    limit: int = Query(50, ge=1),
    skip: int = Query(0, ge=0),
    brand_ids: Optional[list[str]] = Query(None, max_length=100),
    category_ids: Optional[list[str]] = Query(None, max_length=100),
    subcategories: Optional[list[str]] = Query(None, max_length=100),
    series_values: Optional[list[str]] = Query(None, max_length=100),
    finishes: Optional[list[str]] = Query(None, max_length=100),
    colours: Optional[list[str]] = Query(None, max_length=100),
    sizes: Optional[list[str]] = Query(None, max_length=100),
    user: UserPublic = Depends(get_current_user),
):
    """Return products grouped by family_key — one card per family, variants
    collapsed underneath. Ideal for the premium grouped catalog view.
    """
    skip, limit = normalize_pagination(skip, limit)
    brands = brand_ids if isinstance(brand_ids, list) else brand_id
    categories = category_ids if isinstance(category_ids, list) else category_id
    floors = floor_scope_ids(user)
    scope = product_order.selected_scope(floors, brands, categories) if sort in {"custom", "default"} else None
    order = await product_order.read_order(db, scope) if scope else {}
    version = order.get("version", 0)
    result = await catalog_service.list_family_groups(
        brand_id=brands,
        category_id=categories,
        subcategory=subcategories if isinstance(subcategories, list) else subcategory,
        series=series_values if isinstance(series_values, list) else series,
        finish=finishes if isinstance(finishes, list) else None,
        colour=colours if isinstance(colours, list) else None,
        size=sizes if isinstance(sizes, list) else None,
        q=q,
        limit=limit,
        skip=skip,
        floor_ids=floors,
        sort="custom" if sort == "default" and version else sort,
        user_id=user.id,
        ranked_product_ids=order.get("product_ids", []),
    )
    if scope:
        result["order_version"] = version
    return result


def _product_order_scope(user: UserPublic, brand_id: str | None, category_id: str | None) -> dict:
    scope = product_order.selected_scope(floor_scope_ids(user), brand_id, category_id)
    if not scope:
        raise HTTPException(400, "Select a supported quotation catalog floor")
    return scope


@router.get(product_order.ORDER_PATH)
async def get_catalog_product_order(
    response: Response,
    brand_id: str | None = Query(None, min_length=1, max_length=200),
    category_id: str | None = Query(None, min_length=1, max_length=200),
    include_products: bool = Query(False),
    user: UserPublic = Depends(get_current_user),
):
    response.headers["Cache-Control"] = "no-store"
    scope = _product_order_scope(user, brand_id, category_id)
    await product_order.require_catalog_scope(db, scope)
    order, allowed = await asyncio.gather(product_order.read_order(db, scope),
        product_order.can_reorder_products(db, user, scope["floor_id"]))
    version = order.get("version", 0)
    result = {"version": version, "can_reorder": allowed}
    if include_products and allowed:
        snapshot = await catalog_service.list_family_groups(
            brand_id=scope["brand_id"], category_id=scope["category_id"], floor_ids=[scope["floor_id"]],
            subcategory=None, series=None, q=None, limit=product_order.MAX_ORDER_PRODUCTS, skip=0,
            sort="custom" if version else "default", user_id=user.id,
            ranked_product_ids=order.get("product_ids", []), order_summary=True,
        )
        cards = snapshot["items"]
        # Keep the all-products response comfortably within the web proxy's
        # body budget even if legacy product names or image URLs are large.
        if len(json.dumps(cards, ensure_ascii=False, separators=(",", ":")).encode()) > 3 * 1024 * 1024:
            raise HTTPException(413, "This catalog view is too large to open in one edit")
        result["products"] = cards
    return result


@router.put(product_order.ORDER_PATH)
async def update_catalog_product_order(
    body: product_order.CatalogProductOrderUpdate,
    response: Response,
    brand_id: str | None = Query(None, min_length=1, max_length=200),
    category_id: str | None = Query(None, min_length=1, max_length=200),
    user: UserPublic = Depends(get_current_user),
):
    response.headers["Cache-Control"] = "no-store"
    scope = _product_order_scope(user, brand_id, category_id)
    if not await product_order.can_reorder_products(db, user, scope["floor_id"]):
        raise HTTPException(403, "Catalog reordering requires owner or explicitly granted catalog access")
    await product_order.require_catalog_scope(db, scope)
    version = await product_order.save_order(db, scope, body, user.id)
    return {"version": version, "can_reorder": True}


@router.get(product_order.CATEGORY_ORDER_PATH)
async def get_catalog_category_order(
    response: Response,
    brand_id: str = Query(..., min_length=1, max_length=200),
    user: UserPublic = Depends(get_current_user),
):
    response.headers["Cache-Control"] = "no-store"
    scope = _product_order_scope(user, brand_id, None)
    await product_order.require_catalog_scope(db, scope)
    floor = scope["floor_id"]
    order, allowed, categories = await asyncio.gather(
        product_order.read_category_order(db, product_order.category_order_scope(floor, brand_id)),
        product_order.can_reorder_products(db, user, floor),
        catalog_service.list_categories_with_counts(brand_id, floor_ids=[floor]),
    )
    return {"version": order.get("version", 0), "can_reorder": allowed,
            "category_ids": [row["id"] for row in product_order.order_categories(categories, order)]}


@router.put(product_order.CATEGORY_ORDER_PATH)
async def put_catalog_category_order(
    body: product_order.CatalogCategoryOrderUpdate,
    response: Response,
    brand_id: str = Query(..., min_length=1, max_length=200),
    user: UserPublic = Depends(get_current_user),
):
    response.headers["Cache-Control"] = "no-store"
    scope = _product_order_scope(user, brand_id, None)
    floor = scope["floor_id"]
    if not await product_order.can_reorder_products(db, user, floor):
        raise HTTPException(403, "Catalog reordering requires owner or explicitly granted catalog access")
    await product_order.require_catalog_scope(db, scope)
    categories = await catalog_service.list_categories_with_counts(brand_id, floor_ids=[floor])
    version = await product_order.save_category_order(
        db, product_order.category_order_scope(floor, brand_id), body, user.id, [row["id"] for row in categories],
    )
    await catalog_service.refresh_catalog_snapshot()
    return {"version": version}


# ---------- Ranked search (Iteration 2A) ----------
@router.get("/catalog/search")
async def catalog_search(
    q: str = Query("", description="Free-text query"),
    brand_id: Optional[str] = None,
    category_id: Optional[str] = None,
    subcategory: Optional[str] = None,
    series: Optional[str] = None,
    limit: int = 30,
    group: bool = Query(True, description="Group variants by family_key (Shopify-style)"),
    user: UserPublic = Depends(get_current_user),
):
    """Ranked catalog search, scoped to the caller's floor(s).

    Ranking priority (highest first):
      1. Exact SKU / SKU prefix
      2. Product name / family name (Mongo text score)
      3. Series / subcategory / finish / colour matches
      4. Fallback dimension / description matches

    Results are grouped by `family_key` by default so callers don't see 6
    duplicates of the same product with different finishes.
    """
    return await catalog_service.search_catalog(
        q=q,
        brand_id=brand_id,
        category_id=category_id,
        subcategory=subcategory,
        series=series,
        limit=limit,
        group=group,
        floor_ids=floor_scope_ids(user),
    )


@router.get("/catalog/facets")
async def catalog_facets(
    brand_id: Optional[str] = None,
    category_id: Optional[str] = None,
    subcategory: Optional[str] = None,
    series: Optional[str] = None,
    user: UserPublic = Depends(get_current_user),
):
    """Return the facet buckets (brands, categories, finishes, colours,
    price range) for the current selection, scoped to the caller's floor(s).
    """
    return await catalog_service.facet_buckets(
        brand_id=brand_id,
        category_id=category_id,
        subcategory=subcategory,
        series=series,
        floor_ids=floor_scope_ids(user),
    )


# ---------- Family-first canonical page (Iteration 2A shell — used by 2B) ----------
@router.get("/families/{family_key}")
async def get_family(family_key: str, user: UserPublic = Depends(get_current_user)):
    """Return everything the Shopify-style family page needs in a single
    call: family metadata + variants + gallery + specs union. Missing data
    is honestly reported (nulls / empty arrays), never fabricated.
    """
    if not await db.products.find_one(floor_query(user, {"family_key": family_key}), {"_id": 0, "id": 1}):
        raise HTTPException(status_code=404, detail="Family not found")
    doc = await catalog_service.family_detail(family_key, floor_ids=floor_scope_ids(user))
    if not doc:
        raise HTTPException(status_code=404, detail="Family not found")
    return doc


@router.get("/products/recent")
async def recent_products(
    limit: int = 12,
    user: UserPublic = Depends(get_current_user),
):
    """Products this user has recently added to a quotation."""
    return await catalog_service.recent_or_frequent_products(
        user.id, limit=limit, recent=True, floor_ids=floor_scope_ids(user),
    )


@router.get("/products/frequent")
async def frequent_products(
    limit: int = 12,
    user: UserPublic = Depends(get_current_user),
):
    """Products this user adds most often."""
    return await catalog_service.recent_or_frequent_products(
        user.id, limit=limit, recent=False, floor_ids=floor_scope_ids(user),
    )


@router.get("/products/{product_id}/size-variants", response_model=SizeVariantResolution)
async def resolve_product_size_variant(
    product_id: str,
    size: Optional[str] = Query(None, min_length=1, max_length=120, description="Nominal size returned by available_sizes"),
    user: UserPublic = Depends(get_current_user),
):
    """Discover or resolve a size selection on the source product's floor.

    Omit ``size`` to fetch the selected SKU plus its full size metadata. When
    supplied, clients replace their selection with the returned ``product``;
    it carries the sibling's own price, SKU, stock, specifications and media.
    """
    source = await get_floor_scoped_or_404(
        db.products, product_id, user, not_found="Product not found",
        projection={"_id": 0, "id": 1, "floor_id": 1},
    )
    # FastAPI supplies ``None`` for an omitted query argument.  Treating the
    # default Query object the same way also keeps direct route calls (unit
    # tests and internal callers) on the discoverability path.
    requested_size = size if isinstance(size, str) else None
    result = await catalog_service.resolve_size_variant(
        product_id, requested_size, floor_ids=[floor_inherit(source)],
    )
    if result is None:
        raise HTTPException(status_code=404, detail="Size variant not found")
    return result


@router.get("/products/{product_id}")
async def get_product(product_id: str, user: UserPublic = Depends(get_current_user),
                      catalog_entry_id: Optional[str] = None):
    source = await get_floor_scoped_or_404(db.products, product_id, user, not_found="Product not found", projection={"_id": 0})
    if source.get("catalog_deleted_at"):
        raise HTTPException(status_code=404, detail="Product not found")
    if catalog_entry_id:
        doc = await catalog_service.product_by_id(product_id, floor_ids=None, catalog_entry_id=catalog_entry_id)
    else:
        doc = await catalog_service.product_by_id(product_id, floor_ids=None)
    if not doc:
        if not source.get("is_custom") or catalog_entry_id:
            raise HTTPException(status_code=404, detail="Product not found")
        doc = Product(**source).model_dump()
        if source["floor_id"] == "ground-floor":
            snapshot = await catalog_service.snapshot_for_product_ids([product_id], ["ground-floor"], include_inactive=True)
            return catalog_service.hydrate_product(source, snapshot)
    if doc.get("floor_id") == "ground-floor":
        return doc
    # Exact detail reads reflect a just-saved/replaced/deleted photo before
    # the background snapshot refresh completes. Catalog list reads retain
    # their bounded, batch-hydrated warm snapshot path.
    doc["images"] = source.get("images") or []
    doc["floor_id"] = source["floor_id"]
    return await media_service.hydrate_product_media(doc)


@router.delete("/products/{product_id}")
async def delete_product(product_id: str, user: UserPublic = Depends(get_current_user)):
    """Remove a product from this floor's catalog while retaining order history."""
    floor_id = floor_for_write(user)
    if floor_id not in {"ground-floor", "first-floor"}:
        raise HTTPException(403, "Product deletion is available on the Ground and Sanitary floors")
    await _require_product_write(user, floor_id, "catalogue_products_delete")
    source = await get_floor_scoped_or_404(db.products, product_id, user, not_found="Product not found", projection={"_id": 0})
    if source.get("floor_id") != floor_id:
        raise HTTPException(404, "Product not found")
    async def remove(session):
        await db.products.update_one({"id": product_id, "floor_id": floor_id, "catalog_deleted_at": None}, {"$set": {
            "active": False, "catalog_deleted_at": datetime.now(timezone.utc).isoformat(), "catalog_deleted_by": user.id,
        }}, session=session)
        # Older imported families can embed a copy of the same SKU. Remove
        # only that exact floor/brand variant and explicit ID relationships.
        variant = {"$or": [{"id": product_id}, {"$and": [{"id": None}, {"sku": source.get("sku")}]}]}
        others = {"floor_id": floor_id, "id": {"$ne": product_id}}
        await db.products.update_many({**others, "brand_id": source.get("brand_id"), "variants": {"$elemMatch": variant}}, {"$pull": {"variants": variant}}, session=session)
        for field in ("related_ids", "accessory_ids", "compatible_ids"):
            await db.products.update_many({**others, field: {"$type": "array", "$in": [product_id]}}, {"$pull": {field: product_id}}, session=session)
    async with await db.client.start_session() as session:
        await session.with_transaction(remove, read_concern=ReadConcern("snapshot"), write_concern=WriteConcern("majority"))
    # Publishing an inactive flag alone leaves the warm snapshot's search and
    # family indexes stale; rebuild before acknowledging the deletion.
    await catalog_service.refresh_catalog_snapshot()
    return {"ok": True}


@router.delete("/products/{product_id}/variants")
async def delete_product_variant(product_id: str, sku: str = Query(min_length=1, max_length=200), user: UserPublic = Depends(get_current_user)):
    floor_id = floor_for_write(user)
    if floor_id not in {"ground-floor", "first-floor"}:
        raise HTTPException(403, "Product deletion is available on the Ground and Sanitary floors")
    await _require_product_write(user, floor_id, "catalogue_products_delete")
    parent = await get_floor_scoped_or_404(db.products, product_id, user, not_found="Product not found", projection={"_id": 0})
    if parent.get("floor_id") != floor_id or parent.get("catalog_deleted_at"):
        raise HTTPException(404, "Product not found")
    if sku == parent.get("sku"):
        return await delete_product(product_id, user)
    matches = [variant for variant in parent.get("variants", []) if isinstance(variant, dict) and variant.get("sku") == sku]
    if floor_id == "ground-floor" and len(matches) > 1:
        raise HTTPException(409, "More than one product variant uses this SKU")
    if not matches:
        if floor_id == "ground-floor" and not any(variant.get("sku") == sku for variant in parent.get("catalog_archived_variants", [])):
            raise HTTPException(404, "Product variant not found")
        await catalog_service.refresh_catalog_snapshot()
        return {"ok": True}
    separate = await db.products.find_one({"floor_id": floor_id, "brand_id": parent.get("brand_id"), "sku": sku, "active": True}, {"_id": 0, "id": 1})
    if separate:
        return await delete_product(separate["id"], user)
    async def remove(session):
        if floor_id == "ground-floor":
            await db.products.update_one({"id": product_id, "floor_id": floor_id, "variants.sku": sku}, {"$push": {
                "catalog_archived_variants": {**matches[0], "catalog_deleted_at": datetime.now(timezone.utc).isoformat(),
                                              "catalog_deleted_by": user.id},
            }}, session=session)
        await db.products.update_many({"floor_id": floor_id, "brand_id": parent.get("brand_id"), "variants.sku": sku},
            {"$pull": {"variants": {"sku": sku}}}, session=session)
    async with await db.client.start_session() as session:
        await session.with_transaction(remove, read_concern=ReadConcern("snapshot"), write_concern=WriteConcern("majority"))
    await catalog_service.refresh_catalog_snapshot()
    return {"ok": True}


@router.get("/products/{product_id}/alternates")
async def product_alternates(
    product_id: str,
    limit: int = 12,
    user: UserPublic = Depends(get_current_user),
):
    """Return alternate products a salesperson might swap in for `product_id`.

    Smart-mix ranking (closest matches first):
      Tier 1  same brand + same category + same name-prefix  (approximates family)
      Tier 2  same brand + same category
      Tier 3  same category (any brand)

    Within every tier we rank by (this user's usage count DESC, price ASC) so
    the salesperson sees products they actually reach for. The current product
    itself is always excluded.
    """
    source = await get_floor_scoped_or_404(db.products, product_id, user, not_found="Product not found", projection={"_id": 0, "id": 1, "floor_id": 1})
    result = await catalog_service.alternate_products(product_id, user.id, limit, floor_ids=[floor_inherit(source)])
    if result is None:
        raise HTTPException(status_code=404, detail="Product not found")
    return result


@router.get("/products/{product_id}/complete-the-set")
async def complete_the_set(
    product_id: str,
    limit: int = 12,
    user: UserPublic = Depends(get_current_user),
):
    """"Complete the set" — same family (Series/Collection) but different
    category. E.g. viewing a Talis E basin mixer suggests the Talis E shower
    valve, spout, robe hook — the classic bathroom cross-sell.
    """
    source = await get_floor_scoped_or_404(db.products, product_id, user, not_found="Product not found", projection={"_id": 0, "id": 1, "floor_id": 1})
    result = await catalog_service.complete_set_products(product_id, limit, floor_ids=[floor_inherit(source)])
    if result is None:
        raise HTTPException(status_code=404, detail="Product not found")
    return result


@router.post("/products/custom", response_model=Product)
async def create_custom_product(
    body: ProductCreate,
    user: UserPublic = Depends(require_min_role("sales")),
):
    """Create a custom / one-off product from the Quotation Builder.

    When body.is_custom=True, the SKU can collide with existing rows (we
    auto-suffix). If False, we behave like /products with duplicate-SKU
    rejection.
    """
    prod = await _create_custom_record(body, user, keep_in_catalog=body.keep_in_catalog)
    if prod["active"]:
        await catalog_service.refresh_after_product_creation()
    return Product(**prod)


class CatalogCustomProductInput(BaseModel):
    model_config = {"allow_inf_nan": False}
    name: str = Field(min_length=1, max_length=200)
    sku: str = Field(default="", max_length=100)
    price: float = Field(ge=0)
    mrp: Optional[float] = Field(ge=0)
    price_unit: Optional[TilePriceUnit] = None
    chemical_packaging: Optional[ChemicalPackaging] = None
    description: Optional[str] = Field(default=None, max_length=8000)
    brand_id: str = ""
    category_id: str = ""
    size: Optional[str] = Field(default=None, max_length=200)
    finish: Optional[str] = Field(default=None, max_length=200)
    request_id: str = Field(min_length=8, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")


async def _custom_reference(collection, model, floor_id):
    query = {"floor_id": floor_id, "slug": "custom"}
    row = await collection.find_one(query, {"_id": 0})
    if row:
        return row["id"]
    record = model(name="Custom", slug="custom", floor_id=floor_id,
                   id=str(uuid5(NAMESPACE_URL, f"forge-custom-reference:{collection.name}:{floor_id}"))).model_dump()
    try:
        await collection.update_one(query, {"$setOnInsert": record}, upsert=True)
    except DuplicateKeyError:
        pass
    row = await collection.find_one(query, {"_id": 0})
    if not row:
        raise HTTPException(409, "Could not prepare the custom product category. Try again.")
    return row["id"]


async def _catalog_custom_body(body: CatalogCustomProductInput, user: UserPublic) -> ProductCreate:
    name = body.name.strip()
    if not name:
        raise HTTPException(422, "Enter a product name")
    floor_id = floor_for_write(user)
    if floor_id not in {"ground-floor", "first-floor"}:
        raise HTTPException(403, "Custom catalog addition is available on the Ground and Sanitary floors")
    brand_id = body.brand_id or await _custom_reference(db.brands, Brand, floor_id)
    if body.chemical_packaging is not None:
        if floor_id != "ground-floor" or not body.brand_id:
            raise HTTPException(422, "Select a Ground Floor brand for Tiles Chemicals.")
        brand = await db.brands.find_one({"id": brand_id, "floor_id": floor_id, "catalog_archived_at": None}, {"_id": 0})
        if not brand or removed_brand_document(brand):
            raise HTTPException(422, "Select an available Ground Floor brand.")
        category_id = body.category_id or (await get_or_create_category(db, floor_id, brand, TILES_CHEMICALS))["id"]
    else:
        category_id = body.category_id or await _custom_reference(db.categories, Category, floor_id)
    return ProductCreate(
        name=name, sku=body.sku.strip(), brand_id=brand_id, category_id=category_id,
        price=body.price, mrp=body.mrp, size=(body.size or "").strip() or None,
        finish=(body.finish or "").strip() or None, price_unit=body.price_unit, chemical_packaging=body.chemical_packaging,
        description=body.description, is_custom=True, request_id=body.request_id,
    )


@router.post("/products/catalog-custom", response_model=Product)
async def create_catalog_custom_product(body: CatalogCustomProductInput, user: UserPublic = Depends(get_current_user)):
    await _require_product_write(user, floor_for_write(user), "catalogue_products_add")
    product = await _create_custom_record(await _catalog_custom_body(body, user), user)
    await catalog_service.refresh_after_product_creation()
    return Product(**product)


async def _create_custom_record(body: ProductCreate, user: UserPublic, *, keep_in_catalog: bool = True,
                                pending_media: bool = False, image_sha1: str | None = None) -> dict:
    """Bind a retryable addition to its creator, exact floor, and full content.

    Incomplete uploads and quotation-only items are inactive, so neither can
    appear as an ordinary catalog product. Mongo's built-in unique _id protects
    simultaneous retries without requiring a production index migration.
    """
    floor_id = floor_for_write(user)
    brand = None
    if keep_in_catalog or (body.brand_id and body.category_id):
        brand = await _require_product_relations_on_floor(
            body.brand_id, body.category_id, floor_id, chemical=body.chemical_packaging is not None,
        )
    else:
        for collection, relation_id in ((db.brands, body.brand_id), (db.categories, body.category_id)):
            if relation_id and not await collection.find_one({"id": relation_id, "floor_id": floor_id}, {"_id": 0, "id": 1}):
                raise HTTPException(status_code=400, detail="Custom product references must belong to the selected floor")
    payload = body.model_dump()
    _set_new_tile_unit(payload, floor_id)
    request_id = payload.pop("request_id", None)
    payload.pop("keep_in_catalog", None)
    fingerprint = hashlib.sha256(json.dumps({"product": payload, "keep_in_catalog": keep_in_catalog,
                                            "image_sha1": image_sha1}, sort_keys=True).encode()).hexdigest()
    product_id = str(uuid5(NAMESPACE_URL, f"forge-custom:{user.id}:{floor_id}:{request_id}")) if request_id else None
    lookup = {"id": product_id, "floor_id": floor_id, "custom_created_by": user.id} if product_id else None
    if lookup:
        existing = await db.products.find_one(lookup, {"_id": 0})
        if existing:
            if not existing.get("is_custom") or existing.get("custom_request_fingerprint") != fingerprint:
                raise HTTPException(status_code=409, detail="This addition has changed. Start a new custom product.")
            return existing
    grohe = keep_in_catalog and is_sanitary_grohe(floor_id, brand or {})
    sku = body.sku
    if grohe:
        sku = sku.strip().upper()
        if not sku:
            raise HTTPException(422, "Enter the Grohe article number.")
    elif not sku:
        sku = f"CUSTOM-{datetime.now(timezone.utc).strftime('%y%m%d%H%M%S')}"
    if body.is_custom and not grohe:
        # Auto-uniquify — never fail because the user typed the same SKU twice.
        base = sku
        n = 1
        while await db.products.find_one({"sku": sku, "floor_id": floor_id, "brand_id": body.brand_id}):
            n += 1
            sku = f"{base}-{n}"
    elif await db.products.find_one({"sku": sku, "floor_id": floor_id, "brand_id": body.brand_id}):
        raise HTTPException(status_code=409, detail="SKU already exists")

    if grohe:
        payload.update(grohe_variant_fields(
            sku, finish=body.finish, finish_code=body.finish_code, name=body.name,
            family_key=body.family_key, family_name=body.family_name, variant_label=body.variant_label,
        ))
    payload["sku"] = sku
    payload["tags"] = list(set([*(payload.get("tags") or []), "custom"]))
    payload["floor_id"] = floor_id
    payload["active"] = keep_in_catalog and not pending_media
    if keep_in_catalog:
        payload["catalog_source"] = MANUAL_CATALOG_SOURCE
    if product_id:
        payload["id"] = product_id
    prod = Product(**payload)
    record = {**prod.model_dump(), "custom_created_by": user.id,
              "custom_request_fingerprint": fingerprint, "custom_keep_in_catalog": keep_in_catalog}
    if product_id:
        record["_id"] = f"custom:{product_id}"
    try:
        await db.products.insert_one(record)
    except DuplicateKeyError:
        existing = await db.products.find_one(lookup, {"_id": 0}) if lookup else None
        if not existing or not existing.get("is_custom") or existing.get("custom_request_fingerprint") != fingerprint:
            raise HTTPException(status_code=409, detail="Custom product already exists. Please try again.") from None
        return existing
    record.pop("_id", None)
    return record


@router.post("/products", response_model=Product)
async def create_product(
    body: ProductCreate,
    user: UserPublic = Depends(get_current_user),
):
    floor_id = floor_for_write(user)
    await _require_product_write(user, floor_id, "catalogue_products_add")
    brand = await _require_product_relations_on_floor(
        body.brand_id, body.category_id, floor_id, chemical=body.chemical_packaging is not None,
    )
    grohe = is_sanitary_grohe(floor_id, brand)
    sku = body.sku.strip().upper() if grohe else body.sku
    if grohe and not sku:
        raise HTTPException(422, "Enter the Grohe article number.")
    if await db.products.find_one({"sku": sku, "floor_id": floor_id, "brand_id": body.brand_id}):
        raise HTTPException(status_code=409, detail="SKU already exists")
    payload = body.model_dump(exclude={"sku", "brand_id", "category_id", "request_id", "keep_in_catalog"})
    _set_new_tile_unit(payload, floor_id)
    if grohe:
        payload.update(grohe_variant_fields(
            sku, finish=body.finish, finish_code=body.finish_code, name=body.name,
            family_key=body.family_key, family_name=body.family_name, variant_label=body.variant_label,
        ))
    record = new_product(floor_id, body.brand_id, body.category_id, sku, payload)
    try:
        await db.products.insert_one(dict(record))
    except DuplicateKeyError:
        raise HTTPException(409, "SKU already exists") from None
    await catalog_service.refresh_after_product_creation()
    return Product(**record)


@router.patch("/products/{product_id}", response_model=Product)
async def update_product(
    product_id: str,
    body: ProductPatch,
    user: UserPublic = Depends(get_current_user),
):
    """The single write path for the "single source of truth" product
    editor — used identically from Catalog, the Quotation Builder's product
    sheet, and (per the same shared component) Purchases in future. Only
    fields present in the request are touched (exclude_unset); everything
    else on the product document is left exactly as-is.

    Quotations already snapshot `name`/`sku`/`unit_price`/`finish`/`colour`/
    `image` onto each line item at the moment a product is added (see
    QuotationLineItem + the /quotations/{id}/items endpoint) — so this
    endpoint intentionally never touches `db.quotations`. Editing a product
    here changes what FUTURE quotations copy in; every quotation already
    generated (and its PDF) is unaffected by construction, not by any special
    case here.
    """
    existing = await db.products.find_one(floor_query(user, {"id": product_id}), {"_id": 0})
    if not existing:
        raise HTTPException(status_code=404, detail="Product not found")
    if existing.get("floor_id") == "ground-floor" and existing.get("catalog_deleted_at"):
        raise HTTPException(404, "Product not found")
    await _require_product_write(user, existing.get("floor_id"), "catalogue_products_edit")

    return await _apply_product_updates(product_id, body, user, existing)


class TileVariantPricing(BaseModel):
    model_config = {"allow_inf_nan": False, "str_strip_whitespace": True}
    price_unit: Optional[TilePriceUnit] = None
    price: Optional[float] = Field(default=None, ge=0)
    mrp: Optional[float] = Field(default=None, ge=0)
    size: Optional[str] = Field(default=None, max_length=120)
    finish: Optional[str] = Field(default=None, max_length=120)
    tile_packaging: Optional[TilePackaging] = None


class NewTileVariant(BaseModel):
    model_config = {"allow_inf_nan": False, "str_strip_whitespace": True, "extra": "forbid"}

    sku: str = Field(default="", max_length=200)
    size: Optional[str] = Field(default=None, min_length=1, max_length=120)
    finish: Optional[str] = Field(default=None, min_length=1, max_length=120)
    price: float = Field(ge=0)
    mrp: Optional[float] = Field(default=None, ge=0)
    price_unit: Optional[TilePriceUnit] = None
    tile_packaging: TilePackaging = Field(default_factory=TilePackaging)
    chemical_packaging: Optional[ChemicalPackaging] = None
    request_id: str = Field(min_length=8, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")


@router.post("/products/{product_id}/variants", response_model=Product, status_code=201)
async def create_tile_variant(product_id: str, body: NewTileVariant, user: UserPublic = Depends(get_current_user)):
    floor_id = floor_for_write(user)
    if floor_id != "ground-floor":
        raise HTTPException(403, "Tile variants are available on the Ground Floor")
    await require_capabilities(db, user.id, floor_id, "catalogue_products_add", "catalogue_products_edit")
    variant_id = uuid5(NAMESPACE_URL, f"forge-tile-variant:{user.id}:{product_id}:{body.request_id}")
    request_hash = hashlib.sha256(body.model_dump_json().encode()).hexdigest()
    sku = body.sku or f"VAR-{variant_id.hex.upper()}"
    package = body.chemical_packaging
    specs = package.catalog_specs() if package else {"price_unit": body.price_unit, **body.tile_packaging.model_dump(exclude_none=True)}
    async def add(session):
        parent_scope = {"id": product_id, "floor_id": floor_id, "active": True, "catalog_deleted_at": None}
        source = await db.products.find_one(parent_scope, {"_id": 0}, session=session)
        if not source:
            raise HTTPException(404, "Product not found")
        source_specs = source.get("specs") or {}
        if (source_specs.get("product_type") == "tiles_chemicals") != bool(package):
            raise HTTPException(422, "The variant must use the same packaging type as its product.")
        if not package and not (body.size and body.finish and body.price_unit):
            raise HTTPException(422, "Enter a tile size, finish and pricing unit.")
        prior = await db.products.find_one({"id": str(variant_id), "floor_id": floor_id}, {"_id": 0}, session=session)
        if prior:
            if prior.get("custom_variant_request_hash") != request_hash or prior.get("catalog_deleted_at"):
                raise HTTPException(409, "This addition has changed. Start a new variant.")
            return prior
        brand_id = source["brand_id"]
        category_id = source["category_id"]
        await _require_product_relations_on_floor(brand_id, category_id, floor_id)
        if await db.products.find_one({"floor_id": floor_id, "brand_id": brand_id,
                                      "$or": [{"sku": sku}, {"variants.sku": sku}, {"catalog_archived_variants.sku": sku}]},
                                      {"_id": 1}, session=session):
            raise HTTPException(409, "SKU already exists")
        family_key = source.get("family_key") or f"tile-variants:{product_id}"
        family_price_kind = catalog_service.tile_family_price_kind(source)
        fields = {key: source[key] for key in ("name", "subcategory", "series", "collection") if key in source}
        fields.update(family_key=family_key, family_name=source.get("family_name") or source["name"],
                      size=body.size, finish=body.finish, price=body.price,
                      mrp=body.price if not package and body.mrp is None else body.mrp, specs=specs)
        if package:
            fields.update(variant_label=package.variant_label(), description=source.get("description"))
        issues = new_product_issues({**fields, "category": category_id}, floor_id)
        if issues:
            raise HTTPException(422, " ".join(issues))
        variant = new_product(floor_id, brand_id, category_id, sku, fields, product_id=str(variant_id))
        variant["tile_family_price_kind"] = family_price_kind
        variant["custom_variant_request_hash"] = request_hash
        await db.products.update_one(parent_scope, {"$set": {
            "family_key": family_key, "tile_family_price_kind": family_price_kind,
            "updated_at": datetime.now(timezone.utc).isoformat(), "catalog_updated_by": user.id,
        }, "$inc": {"catalog_version": 1}}, session=session)
        await db.products.insert_one({**variant, "_id": str(variant_id)}, session=session)
        return variant

    try:
        async with await db.client.start_session() as session:
            variant = await session.with_transaction(add, read_concern=ReadConcern("snapshot"), write_concern=WriteConcern("majority"))
    except DuplicateKeyError:
        raise HTTPException(409, "SKU already exists") from None
    await catalog_service.refresh_after_product_creation()
    return Product(**variant)


@router.patch("/products/{product_id}/variants", response_model=ProductVariant)
async def update_tile_variant_pricing(product_id: str, body: TileVariantPricing, sku: str = Query(min_length=1, max_length=200),
                                      user: UserPublic = Depends(get_current_user)):
    floor_id = floor_for_write(user)
    if floor_id != "ground-floor":
        raise HTTPException(403, "Tile variant pricing is available on the Ground Floor")
    await _require_product_write(user, floor_id, "catalogue_products_edit")
    parent = await db.products.find_one({"id": product_id, "floor_id": floor_id, "catalog_deleted_at": None}, {"_id": 0})
    if not parent or sku == parent.get("sku"):
        raise HTTPException(404, "Product variant not found")
    matches = [variant for variant in parent.get("variants", []) if isinstance(variant, dict) and variant.get("sku") == sku]
    if len(matches) != 1:
        raise HTTPException(409 if matches else 404, "Product variant is ambiguous" if matches else "Product variant not found")
    changes = body.model_dump(exclude_unset=True, exclude_none=True)
    separate = await db.products.find_one({"floor_id": floor_id, "brand_id": parent.get("brand_id"), "sku": sku,
                                           "active": True, "catalog_deleted_at": None}, {"_id": 0})
    if separate:
        updated = await _apply_product_updates(separate["id"], ProductPatch(**changes), user, separate)
        return ProductVariant(**updated.model_dump())
    variant = matches[0]
    packaging = body.tile_packaging
    changes.pop("tile_packaging", None)
    _keep_tile_finish_label(variant, changes)
    new_specs, _ = _tile_product_specs(variant, changes.pop("price_unit", None), packaging, changes, floor_id)
    if new_specs is not None:
        changes["specs"] = new_specs
    result = ProductVariant(**{**variant, **changes})
    if not changes:
        return result
    write = await db.products.update_one({"id": product_id, "floor_id": floor_id, "catalog_deleted_at": None, "variants.sku": sku}, {
        "$set": {**{f"variants.$.{key}": value for key, value in changes.items()},
                  "updated_at": datetime.now(timezone.utc).isoformat(), "catalog_updated_by": user.id},
        "$inc": {"catalog_version": 1},
    })
    if not write.matched_count:
        raise HTTPException(409, "The product variant changed. Refresh and try again.")
    await catalog_service.refresh_catalog_snapshot()
    return result


_TILE_PACKAGING_ALIASES = {
    "pcs_per_box": ("pcs_box", "box_pieces", "pcs"),
    "sqft_per_box": ("box_sqft",),
}


def _keep_tile_finish_label(existing: dict, updates: dict) -> None:
    if ("finish" in updates and "variant_label" not in updates
            and existing.get("finish") and existing.get("variant_label") == existing["finish"]):
        updates["variant_label"] = updates["finish"] or None


def _keep_grohe_finish_labels(existing: dict, updates: dict) -> None:
    sku = updates.get("sku", existing["sku"])
    if sku != existing["sku"]:
        previous_article = grohe_variant_fields(existing["sku"], variant_label=existing.get("finish"))
        article = grohe_variant_fields(sku)
        saved_family = existing.get("family_key")
        # Older Grohe imports assumed a three-character suffix on every article.
        legacy_family = f"grohe:sku:{existing['sku'].strip()[:-3].lower()}"
        if "family_key" not in updates and saved_family in (None, "", previous_article.get("family_key"), legacy_family):
            updates["family_key"] = article.get("family_key")
        updates["finish_code"] = article.get("finish_code")
        if "finish" not in updates and (not existing.get("finish") or "variant_label" in previous_article):
            updates["finish"] = article.get("finish")

    previous_finish = grohe_variant_fields(
        existing["sku"], finish=existing.get("finish"), finish_code=existing.get("finish_code"), name=existing.get("name"),
    ).get("finish")
    finish = previous_finish
    if "finish" in updates:
        submitted = (updates["finish"] or "").strip() or None
        original_name = existing.get("name") if sku == existing["sku"] else None
        finish = grohe_variant_fields(
            sku, finish=submitted, finish_code=None if submitted else updates.get("finish_code", existing.get("finish_code")),
            name=None if submitted else updates.get("name", original_name),
        ).get("finish")
        updates.update(finish=finish, grohe_finish_order=grohe_finish_rank(finish))

    for field in ("variant_label", "colour"):
        if field not in updates and "finish" not in updates:
            continue
        label = updates.get(field, existing.get(field))
        if not label:
            continue
        named = grohe_variant_fields(sku, finish=finish, variant_label=label)
        matches_previous_finish = field not in updates and previous_finish and label.strip().casefold() == previous_finish.casefold()
        if "variant_label" in named or matches_previous_finish:
            updates[field] = finish


def _tile_product_specs(existing: dict, price_unit: Optional[TilePriceUnit], packaging: Optional[TilePackaging],
                        updates: dict, floor_id: str) -> tuple[Optional[dict], list[str]]:
    if price_unit is not None:
        _require_tile_rate_review(floor_id, updates)
    if packaging is not None and floor_id != "ground-floor":
        raise HTTPException(422, "Tile packaging is available on the Ground Floor")
    if price_unit is None and packaging is None:
        return None, []
    specs = {**(existing.get("specs") or {}), **(updates.get("specs") or {})}
    if price_unit is not None or not specs.get("price_unit"):
        specs["price_unit"] = price_unit or catalog_service._tile_price_kind({**existing, "floor_id": floor_id})
    removed = []
    if packaging is not None:
        for field, value in packaging.model_dump(exclude_unset=True).items():
            for alias in _TILE_PACKAGING_ALIASES[field]:
                specs.pop(alias, None)
                removed.append(alias)
            if value is None:
                specs.pop(field, None)
                removed.append(field)
            else:
                specs[field] = value
        if specs.get("price_unit") == "box" and not any(specs.get(field) for field in ("pcs_per_box", *_TILE_PACKAGING_ALIASES["pcs_per_box"])):
            raise HTTPException(422, "Enter pieces per box for a per-box rate")
    return specs, removed


async def _apply_product_updates(product_id: str, body: ProductPatch, user: UserPublic, existing: dict):
    updates = body.model_dump(exclude_unset=True)
    price_unit = updates.pop("price_unit", None)
    updates.pop("tile_packaging", None)
    updates.pop("chemical_packaging", None)
    if updates.pop("clear_mrp", False):
        if "mrp" in updates:
            raise HTTPException(422, "Choose whether to set or clear MRP.")
        updates["mrp"] = None
    existing_specs = existing.get("specs") or {}
    is_chemical = existing_specs.get("product_type") == "tiles_chemicals"
    if body.chemical_packaging is not None and not is_chemical:
        raise HTTPException(422, "Package weight is available for Tiles Chemicals.")
    if is_chemical and (price_unit is not None or body.tile_packaging is not None):
        raise HTTPException(422, "Tiles Chemicals use per-package pricing.")
    verify_price = (
        existing.get("floor_id") == "ground-floor"
        and existing.get("price_status") == "unspecified"
        and existing_specs.get("needs_pricing") is True
        and (price_unit is not None or "price" in updates or "mrp" in updates)
    )
    if verify_price and ((price_unit is None and not is_chemical) or not updates.get("price")):
        raise HTTPException(422, "Enter the verified selling rate and its pricing unit together")
    new_specs, removed_specs = _tile_product_specs(existing, price_unit, body.tile_packaging, updates, existing.get("floor_id"))
    if body.chemical_packaging is not None:
        new_specs = {**existing_specs, **body.chemical_packaging.catalog_specs()}
        updates["variant_label"] = body.chemical_packaging.variant_label()
    if is_chemical and verify_price and new_specs is None:
        new_specs = dict(existing_specs)
    if new_specs is not None:
        updates["specs"] = new_specs
    if price_unit is not None and existing.get("family_key"):
        updates["tile_family_price_kind"] = catalog_service.tile_family_price_kind(existing)
    if existing.get("floor_id") == "ground-floor":
        _keep_tile_finish_label(existing, updates)
        if existing.get("catalog_entries") and "price" in updates:
            updates["catalog_offer_override"] = True
        if existing.get("catalog_entries") and "mrp" in updates:
            updates["catalog_mrp_only_override"] = True
    if verify_price:
        updates["price_status"] = "known"
        updates["specs"]["needs_pricing"] = False
        if not is_chemical and not existing.get("mrp") and "mrp" not in updates:
            updates.setdefault("mrp", updates["price"])
    if not updates:
        return Product(**existing)
    if "variant_label" in updates and updates["variant_label"] is not None:
        label = updates["variant_label"].strip()
        if not label or len(label) > 80:
            raise HTTPException(status_code=422, detail="Color variant name must contain 1–80 characters")
        updates["variant_label"] = label

    await _validate_diagram_media_urls(product_id, updates)

    # A salesperson configures a concealed part by its supplier SKU. It must
    # resolve to one active product on this floor: quotation lines need the
    # durable product id, not an unverified free-form SKU. A SKU may legally
    # exist under multiple brands, so prefer this product's brand and reject a
    # remaining ambiguity instead of choosing an arbitrary rough-in. The
    # Catalog preview can additionally submit the chosen product_id, which is
    # verified here rather than trusted; this lets staff deliberately choose
    # the right item when a supplier reuses an SKU across brands.
    concealed = updates.get("concealed_part")
    if concealed and concealed.get("sku"):
        sku = str(concealed["sku"]).strip()
        if not sku:
            raise HTTPException(status_code=422, detail="Conceal-part SKU is required")
        selected_product_id = str(concealed.get("product_id") or "").strip()
        if selected_product_id:
            linked = await db.products.find_one({
                "id": selected_product_id,
                "floor_id": existing.get("floor_id"),
                "sku": sku,
                "active": {"$ne": False},
            }, {"_id": 0})
            if not linked:
                raise HTTPException(status_code=422, detail="Selected conceal part is no longer available for this SKU")
        else:
            matches = await db.products.find(
                {"floor_id": existing.get("floor_id"), "sku": sku, "active": {"$ne": False}}, {"_id": 0},
            ).to_list(3)
            same_brand = [row for row in matches if row.get("brand_id") == existing.get("brand_id")]
            linked = same_brand[0] if len(same_brand) == 1 else matches[0] if len(matches) == 1 else None
            if not linked:
                detail = "Conceal-part SKU was not found in this floor's catalog" if not matches else "Conceal-part SKU is ambiguous; select the matching catalog item"
                raise HTTPException(status_code=404 if not matches else 409, detail=detail)
        if linked.get("id") == product_id:
            raise HTTPException(status_code=422, detail="A product cannot be its own conceal part")
        concealed = {**concealed, "sku": sku,
            "product_id": linked["id"], "name": linked.get("name"),
            "description": linked.get("description"), "unit_price": linked.get("price"),
            "mrp": linked.get("mrp"),
            "image": linked.get("hero_image_url") or (linked.get("images") or [None])[0],
        }
        updates["concealed_part"] = concealed

    floor_id = existing.get("floor_id")
    new_brand_id = updates.get("brand_id", existing.get("brand_id"))
    new_category_id = updates.get("category_id", existing.get("category_id"))
    brand = None
    if "brand_id" in updates or "category_id" in updates:
        brand = await _require_product_relations_on_floor(new_brand_id, new_category_id, floor_id, chemical=is_chemical)
    if floor_id == "first-floor" and updates.keys() & {"sku", "finish", "variant_label", "colour"}:
        if brand is None:
            brand = await db.brands.find_one({"id": new_brand_id, "floor_id": floor_id}, {"_id": 0, "name": 1, "slug": 1})
        if is_sanitary_grohe(floor_id, brand or {}):
            if "sku" in updates:
                updates["sku"] = updates["sku"].strip().upper()
                if not updates["sku"]:
                    raise HTTPException(422, "Enter the Grohe article number.")
            _keep_grohe_finish_labels(existing, updates)

    new_sku = updates.get("sku", existing.get("sku"))
    sku_changing = "sku" in updates and new_sku != existing.get("sku")
    brand_changing = "brand_id" in updates and new_brand_id != existing.get("brand_id")
    if sku_changing or brand_changing:
        if await db.products.find_one({
            "sku": new_sku,
            "floor_id": floor_id,
            "brand_id": new_brand_id,
            "id": {"$ne": product_id},
        }):
            raise HTTPException(status_code=409, detail="SKU already exists")

    # Validate the complete candidate before either durable storage or the
    # shared catalog snapshot changes. Response validation is too late: an
    # invalid PATCH previously poisoned both stores before it raised.
    try:
        Product(**{**existing, **updates})
    except ValidationError as exc:
        raise HTTPException(status_code=422, detail="The product update contains invalid values") from exc

    updates["updated_at"] = datetime.now(timezone.utc).isoformat()
    updates["catalog_version"] = int(existing.get("catalog_version") or 0) + 1
    updates["catalog_updated_by"] = user.id
    if any(key in updates and updates[key] != existing.get(key) for key in ("price", "mrp")):
        updates["catalog_price_updated_at"] = updates["updated_at"]
    stored_updates = updates
    unset_specs = {}
    if new_specs is not None and "specs" not in body.model_fields_set and isinstance(existing.get("specs"), dict):
        stored_updates = {key: value for key, value in updates.items() if key != "specs"}
        stored_updates.update({f"specs.{key}": value for key, value in new_specs.items()
                               if key not in existing_specs or existing_specs[key] != value})
        unset_specs = {f"specs.{key}": "" for key in removed_specs if key not in new_specs}
        if verify_price:
            stored_updates["specs.needs_pricing"] = False
    try:
        await db.products.update_one(floor_query(user, {"id": product_id}), {
            "$set": stored_updates, **({"$unset": unset_specs} if unset_specs else {}),
        })
    except DuplicateKeyError:
        if sku_changing or brand_changing:
            raise HTTPException(409, "SKU already exists") from None
        raise

    catalog_service.patch_product_in_snapshot(product_id, updates)

    await log_event(
        event_type="product.updated",
        entity_type="product",
        entity_id=product_id,
        actor=user,
        payload={"fields": sorted(updates.keys())},
        summary=f"Updated {', '.join(sorted(k for k in updates if k != 'updated_at'))}",
    )

    updated = await catalog_service.product_by_id(product_id, floor_ids=floor_scope_ids(user))
    if updated is None:
        # Quotation-only custom products are deliberately absent from the
        # active catalog snapshot, but their exact editor still saves normally.
        updated = await db.products.find_one(floor_query(user, {"id": product_id}), {"_id": 0})
        if updated is None:
            raise HTTPException(status_code=404, detail="Product not found")
        updated = await media_service.hydrate_product_media(updated)
    return Product(**{k: v for k, v in updated.items() if k in Product.model_fields})


@router.patch("/products/{product_id}/concealed-part", response_model=Product)
async def save_product_concealed_part(
    product_id: str,
    body: ConcealedPart,
    user: UserPublic = Depends(require_min_role("sales")),
):
    """Persist a reusable SKU association from the quotation product picker.

    This narrow write does not allow sales staff to edit prices or unrelated
    catalog fields. The shared editor path validates both products on the
    active floor, stamps the catalog revision, and updates the warm snapshot.
    Custom page/action grants are enforced by the access middleware.
    """
    existing = await db.products.find_one(floor_query(user, {"id": product_id}), {"_id": 0})
    if not existing:
        raise HTTPException(status_code=404, detail="Product not found")
    return await _apply_product_updates(product_id, ProductPatch(concealed_part=body), user, existing)


# ---------- Catalog import (AI-assisted scaffold) ----------
@router.get("/catalog/imports")
async def list_import_jobs(user: UserPublic = Depends(require_min_role("purchase"))):
    docs = await db.catalog_imports.find(floor_query(user), {"_id": 0, "rows": 0}).sort("created_at", -1).to_list(200)
    return docs


# ---------- Catalog export (Settings > Catalog > Export) ----------
@router.get("/catalog/export.xlsx")
async def export_catalog_xlsx(user: UserPublic = Depends(require_min_role("manager"))):
    from io import BytesIO
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill
    from openpyxl.utils import get_column_letter

    scope = floor_query(user)
    products = await db.products.find(scope, {"_id": 0}).sort("name", 1).to_list(10000)
    brands = {b["id"]: b["name"] for b in await db.brands.find(scope, {"_id": 0, "id": 1, "name": 1}).to_list(500)}
    categories = {c["id"]: c["name"] for c in await db.categories.find(scope, {"_id": 0, "id": 1, "name": 1}).to_list(500)}

    wb = Workbook()
    ws = wb.active
    ws.title = "Catalog"
    ws["A1"] = "Forge — Catalog Export"
    ws["A1"].font = Font(bold=True, size=14)
    ws.merge_cells("A1:J1")
    stamp = datetime.now(timezone.utc).strftime("%d %b %Y · %H:%M UTC")
    ws["A2"] = f"{len(products)} products · Exported {stamp}"
    ws["A2"].font = Font(color="6B7280", size=10)
    ws.merge_cells("A2:J2")

    headers = ["SKU", "Name", "Brand", "Category", "Series", "Finish", "MRP", "Trade Price", "Stock", "Warranty"]
    has_chemicals = any((product.get("specs") or {}).get("product_type") == "tiles_chemicals" for product in products)
    if has_chemicals:
        headers += ["Price Unit", "Weight (kg)", "Packaging", "Offer Rate", "Minimum Quantity", "Classification", "Application Notes", "Description", "Product Image"]
        await media_service.hydrate_media_batch(products)
    header_fill = PatternFill(start_color="F8FAFC", end_color="F8FAFC", fill_type="solid")
    for col, h in enumerate(headers, start=1):
        cell = ws.cell(row=4, column=col, value=spreadsheet_cell(h))
        cell.font = Font(bold=True, color="374151", size=11)
        cell.fill = header_fill

    for i, p in enumerate(products, start=5):
        ws.cell(row=i, column=1, value=spreadsheet_cell(p.get("sku")))
        ws.cell(row=i, column=2, value=spreadsheet_cell(p.get("name")))
        ws.cell(row=i, column=3, value=spreadsheet_cell(brands.get(p.get("brand_id"), "")))
        ws.cell(row=i, column=4, value=spreadsheet_cell(categories.get(p.get("category_id"), "")))
        ws.cell(row=i, column=5, value=spreadsheet_cell(p.get("series")))
        ws.cell(row=i, column=6, value=spreadsheet_cell(p.get("finish")))
        ws.cell(row=i, column=7, value=spreadsheet_cell(p.get("mrp")))
        ws.cell(row=i, column=8, value=spreadsheet_cell(p.get("price")))
        ws.cell(row=i, column=9, value=spreadsheet_cell(p.get("stock")))
        ws.cell(row=i, column=10, value=spreadsheet_cell(p.get("warranty")))
        specs = p.get("specs") or {}
        if has_chemicals and specs.get("product_type") == "tiles_chemicals":
            values = [specs.get(key) for key in ("price_unit", "package_weight_kg", "packaging_unit",
                      "offer_rate", "minimum_purchase_quantity", "chemical_classification", "usage_notes")]
            values += [p.get("description"), p.get("hero_image_url") or (p.get("images") or [None])[0]]
            for col, value in enumerate(values, start=11):
                ws.cell(row=i, column=col, value=spreadsheet_cell(value))

    widths = [16, 40, 16, 18, 16, 16, 10, 12, 8, 16]
    if has_chemicals:
        widths += [12, 13, 15, 13, 19, 23, 55, 55, 45]
    for i, w in enumerate(widths, start=1):
        ws.column_dimensions[get_column_letter(i)].width = w
    ws.freeze_panes = "A5"

    buf = BytesIO()
    wb.save(buf)
    buf.seek(0)
    from fastapi.responses import StreamingResponse
    filename = f"forge-catalog-{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M')}.xlsx"
    return StreamingResponse(
        buf, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )
