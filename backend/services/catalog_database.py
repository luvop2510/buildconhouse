"""Bounded Mongo catalog reads for catalogs beyond the warm-cache budget.

Filtering, placement expansion, grouping, counting and paging happen in Mongo.
Only a requested page and its exact related products/media enter API memory.
"""
from __future__ import annotations
import asyncio
from collections import defaultdict
import inspect
import re
from dataclasses import replace
from fastapi import HTTPException
from catalog_policy import STAFF_CATALOG_SOURCES
from db import db

MAX_CONTEXT_PRODUCTS = 2500
MAX_CONTEXT_MEDIA = 20000
MAX_REFERENCE_ROWS = 5000
MAX_RESPONSE_BYTES = 48 * 1024 * 1024
MAX_QUERY_MS = 30000
CATALOG_BATCH_SIZE = 512


def floor_query(floor_ids):
    return {} if floor_ids is None else {"floor_id": {"$in": floor_ids}}


async def bounded(cursor, maximum, description):
    from bson import BSON
    rows = []; size = 0
    cursor = cursor.batch_size(CATALOG_BATCH_SIZE)
    try:
        async for row in cursor:
            size += len(BSON.encode(row))
            if len(rows) >= maximum or size > MAX_RESPONSE_BYTES:
                raise HTTPException(status_code=413, detail=f"{description} is too large for one response; narrow the floor, brand, category or search filters")
            rows.append(row)
    finally:
        await cursor.close()
    return rows


def aggregate(pipeline):
    return db.products.aggregate(pipeline, allowDiskUse=True, maxTimeMS=MAX_QUERY_MS, batchSize=CATALOG_BATCH_SIZE)


def _tile_price_kind_expression():
    unit = {"$cond": [
        {"$in": [{"$ifNull": ["$specs.price_unit", ""]}, ["", False, 0]]},
        {"$ifNull": ["$specs.rate_unit", ""]}, "$specs.price_unit",
    ]}
    legacy_sqft = {"$or": [
        {"$ne": [{"$type": f"$specs.{field}"}, "missing"]}
        for field in ("rate_per_sqft", "sqft_per_box")
    ]}

    def matches(pattern):
        return {"$regexMatch": {"input": {"$trim": {"input": "$$unit"}}, "regex": pattern, "options": "i"}}

    separator = r"[\s._-]+"
    optional_per = rf"(?:per{separator})?"
    return {"$cond": [{"$eq": ["$floor_id", "ground-floor"]}, {"$let": {
        "vars": {"unit": {"$convert": {"input": {"$cond": [{"$in": [unit, [False, 0]]}, "", unit]},
                                          "to": "string", "onError": "", "onNull": ""}}},
        "in": {"$switch": {"branches": [
            {"case": {"$and": [{"$eq": ["$$unit", ""]}, legacy_sqft]}, "then": "sqft"},
            {"case": matches(rf"^(?:{optional_per}(?:pieces?|pcs?|tile)|)$"), "then": "piece"},
            {"case": matches(rf"^(?:{optional_per}(?:sqft|sq{separator}ft)|per{separator}square{separator}foot)$"), "then": "sqft"},
            {"case": matches(rf"^{optional_per}box$"), "then": "box"},
            {"case": matches(rf"^{optional_per}bag$"), "then": "bag"},
        ], "default": ""}},
    }}, ""]}


def listing_pipeline(filters=None, *, floor_ids=None, q=None, per_category=False, per_placement=False,
                     deduplicate=True, family_kind=False, listing_variants=True):
    """Match floor before joins; expand source placements before user filters."""
    from services import catalog_service as catalog
    query = {"active": True, **floor_query(floor_ids)}
    filters = {key: {"$in": value} if isinstance(value, (list, tuple)) else value for key, value in (filters or {}).items() if value is not None}
    for field, label in catalog._HIERARCHY_FALLBACK_LABELS.items():
        value = filters.get(field)
        values = value.get("$in", []) if isinstance(value, dict) else [value]
        if label in values:
            filters[field] = {"$in": [*values, None, ""]}
    # These fields are invariant across source occurrences and can use indexes.
    for key in ("brand_id", "family_key", "finish", "colour", "series"):
        if key in filters:
            query[key] = filters[key]
    use_supplier_price = {"$and": [
        {"$ne": [{"$ifNull": ["$catalog_mrp_override", False]}, True]},
        {"$ne": [{"$ifNull": ["$_placement.mrp", None]}, None]},
    ]}
    use_supplier_offer = {"$and": [use_supplier_price,
        {"$ne": [{"$ifNull": ["$catalog_offer_override", False]}, True]}]}
    listing_price = {"$cond": [use_supplier_offer, "$_placement.mrp", "$price"]}
    pipeline = [
        {"$match": query},
        {"$lookup": {"from": "brands", "localField": "brand_id", "foreignField": "id", "as": "_brand"}},
        {"$set": {"_brand": {"$arrayElemAt": ["$_brand", 0]}}},
        {"$match": {"_brand.catalog_archived_at": None, "_brand.name": {"$not": {"$regex": r"^\s*axor\s*$", "$options": "i"}}, "_brand.slug": {"$not": {"$regex": r"^\s*axor\s*$", "$options": "i"}}, "$expr": {"$or": [
            {"$in": [{"$ifNull": ["$catalog_source", None]}, list(STAFF_CATALOG_SOURCES)]},
            {"$and": [
                {"$eq": [{"$ifNull": ["$catalog_source", None]}, None]},
                {"$eq": ["$custom_keep_in_catalog", True]},
                {"$eq": [{"$type": "$custom_created_by"}, "string"]},
                {"$ne": ["$custom_created_by", ""]},
            ]},
            {"$ne": [{"$ifNull": ["$_brand.catalog_authoritative", False]}, True]},
            {"$and": [{"$eq": ["$catalog_source", "$_brand.catalog_source"]}, {"$gt": [{"$size": {"$ifNull": ["$catalog_entries", []]}}, 0]}]},
        ]}}},
        {"$set": {"_placement": {"$cond": [{"$gt": [{"$size": {"$ifNull": ["$catalog_entries", []]}}, 0]}, "$catalog_entries", [None]]}}},
        {"$unwind": "$_placement"},
        {"$set": {**{key: {"$ifNull": [f"$_placement.{key}", f"${key}"]} for key in ("category_id", "name", "description")},
            **{key: {"$ifNull": [f"$_placement.{key}", f"${key}"]} for key in (
                "grohe_source_order", "grohe_category_order", "grohe_group_order", "grohe_chrome_group",
            )},
            "grohe_finish_order": {"$ifNull": ["$grohe_finish_order", "$_placement.grohe_finish_order"]},
            "subcategory": {"$cond": [{"$ne": [{"$type": "$_placement.subcategory"}, "missing"]}, "$_placement.subcategory", "$subcategory"]},
            "listing_id": {"$ifNull": ["$_placement.entry_id", "$$REMOVE"]},
            "catalog_entry": {"$ifNull": ["$_placement", "$$REMOVE"]},
            "price": listing_price,
            "mrp": {"$cond": [{"$and": [
                use_supplier_price, {"$ne": [{"$ifNull": ["$catalog_mrp_only_override", False]}, True]},
            ]}, "$_placement.mrp", "$mrp"]},
            "price_status": {"$cond": [use_supplier_price, "known", "$price_status"]},
            "source_price_unspecified": {"$and": [{"$ne": ["$_placement", None]}, {"$eq": [{"$ifNull": ["$_placement.mrp", None]}, None]}]},
            "price_source": {"$cond": [use_supplier_offer, "supplier", {"$cond": [{"$eq": ["$price_status", "unspecified"]}, "unspecified", "existing"]}]},
            "_catalog_database_listing": True,
            "_source_rank": {"$cond": [{"$or": [
                {"$ne": ["$_placement", None]}, {"$ne": [{"$ifNull": ["$grohe_source_order", None]}, None]},
            ]}, 0, 1]},
            "_source_catalog": {"$cond": [{"$ne": [{"$ifNull": ["$grohe_source_order", None]}, None]},
                                            "", {"$ifNull": ["$_placement.source_catalog", ""]}]},
            "_source_category_order": {"$ifNull": ["$_placement.grohe_category_order", "$grohe_category_order", 0]},
            "_source_chrome_rank": {"$cond": [{"$eq": [{"$ifNull": ["$_placement.grohe_chrome_group", "$grohe_chrome_group"]}, True]}, 0, 1]},
            "_source_order": {"$ifNull": ["$_placement.grohe_group_order", "$grohe_group_order", "$_placement.source_order", 0]},
            "_source_finish_order": {"$ifNull": ["$grohe_finish_order", "$_placement.grohe_finish_order", 0]},
            "_source_row": {"$ifNull": ["$_placement.grohe_source_order", "$grohe_source_order", 0]},
            "_brand_order": {"$ifNull": ["$_brand.catalog_order", 999]},
            "_sort_price": {"$ifNull": [listing_price, 0]},
        }},
    ]
    if filters:
        pipeline.append({"$match": filters})
    if q:
        pattern = re.escape(q[:120])
        pipeline.append({"$match": {"$or": [{field: {"$regex": pattern, "$options": "i"}} for field in catalog._SEARCH_FIELDS]}})
    # Atlas tiers without external sorting enforce a small memory ceiling.
    # Sort identities and listing fields, not every product's source workbook,
    # specifications and image gallery. Full documents are fetched only for
    # the selected page and restored before the existing hydration algorithms.
    listing_fields = {
        "id", "sku", "floor_id", "brand_id", "category_id", "name", "description",
        "family_key", "family_name", "subcategory", "series", "finish", "colour",
        "size", "dimensions", "material", "price", "mrp", "price_status",
        "source_price_unspecified", "price_source", "listing_id", "image_quality",
        "catalog_search_text", "_catalog_database_listing", "_source_rank",
        "_brand_order", "_sort_price", "grohe_source_order", "grohe_category_order", "grohe_group_order",
        "grohe_finish_order", "grohe_chrome_group", *source_sort(), *catalog._SEARCH_FIELDS,
    }
    pipeline.append({"$project": {
        "_id": 0, **{field: 1 for field in listing_fields},
        **({"_family_price_kind": {"$ifNull": ["$tile_family_price_kind", _tile_price_kind_expression()]}} if family_kind else {}),
        "images": {"$slice": [{"$ifNull": ["$images", []]}, 1]},
        **{f"_placement.{field}": 1 for field in ("source_catalog", "source_order")},
        **{f"catalog_entry.{field}": 1 for field in ("entry_id", "source_catalog", "sheet_name", "sheet_order", "row_number", "source_order", "serial_number", "category_id", "category_name", "source_sku", "subcategory", "mrp", "price_status", "name", "description", "source_status_note", "listing_variant")},
    }})
    # Facet buckets deduplicate their own (field value, SKU) identities. Keep
    # source occurrence metadata and price extrema until those aggregations.
    if not deduplicate:
        return pipeline
    identity = {"id": "$id"}
    if listing_variants:
        identity["variant"] = {"$ifNull": ["$catalog_entry.listing_variant", None]}
    if per_category:
        identity["category"] = "$category_id"
    if per_placement:
        for field in ("category_id", "subcategory", "series", "family_key", "family_name"):
            identity[field] = {"$cond": [
                {"$in": [{"$ifNull": [f"${field}", None]}, [None, ""]]},
                catalog._HIERARCHY_FALLBACK_LABELS[field], f"${field}",
            ]} if field in catalog._HIERARCHY_FALLBACK_LABELS else f"${field}"
    pipeline += [
        {"$sort": source_sort()},
        {"$group": {"_id": identity, "document": {"$first": "$$ROOT"}}},
        {"$replaceRoot": {"newRoot": "$document"}},
    ]
    return pipeline


def family_group_key():
    return {"key": {"$ifNull": ["$family_key", {"$concat": ["solo:", "$id"]}]}, "floor": "$floor_id", "brand": "$brand_id", "category": "$category_id",
            "listing_variant": {"$ifNull": ["$catalog_entry.listing_variant", None]}}


def _catalog_family_group_key():
    key = family_group_key()
    key["key"] = {"$cond": [
        {"$in": [{"$ifNull": ["$family_key", ""]}, [""]]}, {"$concat": ["solo:", "$id"]}, "$family_key",
    ]}
    key["price_kind"] = "$_family_price_kind"
    return key


def source_sort():
    return {"_source_rank": 1, "_brand_order": 1, "_source_catalog": 1, "_source_category_order": 1, "_source_chrome_rank": 1,
            "_source_order": 1, "_source_finish_order": 1, "_source_row": 1, "name": 1, "listing_id": 1, "id": 1}


def usage_lookup(user_id):
    return [
        {"$lookup": {"from": "product_usage", "let": {"pid": "$id"}, "pipeline": [
            {"$match": {"$expr": {"$eq": ["$product_id", "$$pid"]}}},
            {"$group": {"_id": None, "usage_count": {"$sum": "$count"}, "my_usage_count": {"$sum": {"$cond": [{"$eq": ["$user_id", user_id]}, "$count", 0]}}, "last_used_at": {"$max": {"$cond": [{"$eq": ["$user_id", user_id]}, "$last_used_at", None]}}}},
        ], "as": "_usage"}},
        {"$set": {"_usage": {"$arrayElemAt": ["$_usage", 0]}}},
        {"$set": {"usage_count": {"$ifNull": ["$_usage.usage_count", 0]}, "my_usage_count": {"$ifNull": ["$_usage.my_usage_count", 0]}, "_recent_rank": {"$cond": [{"$ne": [{"$ifNull": ["$_usage.last_used_at", None]}, None]}, 0, 1]}}},
    ]


async def context(products, *, product_ids=None, floor_ids=None, listing_rows=None):
    """Complete bounded relationships for a page; namespace all family joins."""
    from services import catalog_service as catalog
    if product_ids is not None:
        products = await bounded(db.products.find({"id": {"$in": list(product_ids)}, **floor_query(floor_ids)}, {"_id": 0}), MAX_CONTEXT_PRODUCTS, "Requested product page")
    products = list(products)
    relatives = []
    # A workbook occurrence can live in a different category than its SKU's
    # canonical document. Include those categories in the family relationships.
    for product in [*products, *(listing_rows or [])]:
        namespace = {"floor_id": product.get("floor_id"), "brand_id": product.get("brand_id"), "active": True}
        if product.get("family_key"):
            relatives.append({**namespace, "family_key": product["family_key"], "$or": [{"category_id": product.get("category_id")}, {"catalog_entries.category_id": product.get("category_id")}]})
        configured = product.get("concealed_part") or {}
        if configured.get("sku"):
            relatives.append({"floor_id": product.get("floor_id"), "sku": configured["sku"], "active": True})
        configuration_group = (product.get("specs") or {}).get("configuration_group")
        if configuration_group:
            relatives.append({**namespace, "category_id": product.get("category_id"), "specs.configuration_group": configuration_group})
    if relatives:
        related = await bounded(db.products.find({"$or": relatives}, {"_id": 0}), MAX_CONTEXT_PRODUCTS, "Product family relationships")
        by_id = {p["id"]: p for p in [*products, *related]}
    else:
        by_id = {p["id"]: p for p in products}
    must_buy = set()
    for row in by_id.values():
        floor, brand = row.get("floor_id"), row.get("brand_id")
        must_buy.update((floor, brand, code) for code in row.get("must_buy_skus") or [])
        must_buy.update((floor, brand, code) for entry in row.get("catalog_entries") or []
                        for group in entry.get("must_buy_groups") or [] for code in group["skus"])
    if must_buy:
        grouped = defaultdict(set)
        for floor, brand, code in must_buy:
            grouped[floor, brand].add(code)
        required = await bounded(db.products.find({"active": True, "$or": [
            {"floor_id": floor, "brand_id": brand, "sku": {"$in": list(codes)}} for (floor, brand), codes in grouped.items()
        ]}, {"_id": 0}), MAX_CONTEXT_PRODUCTS, "Must Buy product relationships")
        by_id.update((row["id"], row) for row in required)
    if len(by_id) > MAX_CONTEXT_PRODUCTS:
        raise HTTPException(status_code=413, detail="Product families exceed the response budget; narrow the catalog page")
    products = list(by_id.values())
    ids = list(by_id)
    def media_floor(product):
        # ProductMedia requires an explicit floor; ambiguous legacy rows
        # cannot establish ownership of a requested product.
        return {"floor_id": product.get("floor_id")}
    family_scopes = [{"family_key": p["family_key"], **media_floor(p), "brand_id": {"$in": [p.get("brand_id"), None]}} for p in products if p.get("family_key")]
    product_scopes = [{"product_id": p["id"], **media_floor(p)} for p in products]
    media_query = {"$or": product_scopes + family_scopes} if products else {"id": {"$in": []}}
    brands, categories, media, usage = await asyncio.gather(
        bounded(db.brands.find({"id": {"$in": list({p.get("brand_id") for p in products})}}, {"_id": 0}), MAX_REFERENCE_ROWS, "Brands"),
        bounded(db.categories.find({"id": {"$in": list({p.get("category_id") for p in products} | {e.get("category_id") for p in products for e in p.get("catalog_entries") or []})}}, {"_id": 0}), MAX_REFERENCE_ROWS, "Categories"),
        bounded(db.product_media.find(media_query, {"_id": 0}), MAX_CONTEXT_MEDIA, "Product media"),
        bounded(db.product_usage.aggregate([{"$match": {"product_id": {"$in": ids}}}, {"$group": {"_id": "$product_id", "count": {"$sum": "$count"}}}, {"$project": {"_id": 0, "product_id": "$_id", "count": 1}}], allowDiskUse=True, maxTimeMS=MAX_QUERY_MS), MAX_CONTEXT_PRODUCTS, "Product usage"),
    )
    return catalog._build_snapshot(products, media, brands, categories, usage)


async def run_in_memory(name, snapshot, arguments):
    from services import catalog_service as catalog
    token = catalog._snapshot_override.set(snapshot)
    try:
        return await getattr(catalog, name)(**arguments)
    finally:
        catalog._snapshot_override.reset(token)


def restore_listing(row, snapshot):
    """Restore full source metadata while retaining the chosen occurrence."""
    product = snapshot.product_by_id.get(row["id"], {})
    restored = {**product, **row}
    if "images" in product:
        restored["images"] = product["images"]
    if row.get("listing_id"):
        entry = next((entry for entry in product.get("catalog_entries") or []
                      if entry.get("entry_id") == row["listing_id"]), None)
        if entry is not None:
            restored["catalog_entry"] = entry
    return restored


async def list_page(arguments):
    from services import catalog_service as catalog
    filters = {key: arguments.get(key) for key in ("brand_id", "category_id", "subcategory", "series", "family_key", "finish", "colour", "size")}
    pipeline = listing_pipeline(filters, floor_ids=arguments.get("floor_ids"), q=arguments.get("q"))
    sort = arguments["sort"]
    if sort in {"recent", "popular"}:
        # Authoritative source placements retain workbook ordering.
        has_source = await aggregate(pipeline + [{"$match": {"_source_rank": 0}}, {"$limit": 1}, {"$project": {"id": 1}}]).to_list(1)
        if sort == "popular" and has_source:
            order = source_sort()
        else:
            pipeline += usage_lookup(arguments["user_id"])
            order = {"_recent_rank": 1, "_usage.last_used_at": -1, "name": 1, "id": 1} if sort == "recent" else {"usage_count": -1, "my_usage_count": -1, "name": 1, "id": 1}
    else:
        order = {"_sort_price": 1, "id": 1} if sort == "price_asc" else {"_sort_price": -1, "id": 1} if sort == "price_desc" else {"name": 1, "id": 1} if sort == "name" else source_sort()
    pipeline += [{"$sort": order}, {"$group": {"_id": family_group_key(), "document": {"$first": "$$ROOT"}}}, {"$replaceRoot": {"newRoot": "$document"}}]
    result = await aggregate(pipeline + [{"$facet": {"total": [{"$count": "value"}], "items": [{"$sort": order}, {"$skip": arguments["skip"]}, {"$limit": arguments["limit"]}, {"$unset": ["_brand", "_placement"]}]}}]).to_list(1)
    result = result[0] if result else {}; rows = result.get("items", [])
    snapshot = await context([], product_ids=[row["id"] for row in rows], floor_ids=arguments.get("floor_ids"), listing_rows=rows)
    rows = [restore_listing(row, snapshot) for row in rows]
    ids = [p["id"] for p in rows]
    mine = await bounded(db.product_usage.find({"user_id": arguments["user_id"], "product_id": {"$in": ids}}, {"_id": 0}), MAX_CONTEXT_PRODUCTS, "User product usage")
    my_rows = {row["product_id"]: row for row in mine}
    # The badge describes the top 15% of used products. Mongo computes the
    # threshold without shipping all usage records or counts to API memory.
    grouped_usage = [{"$group": {"_id": "$product_id", "count": {"$sum": "$count"}}}]
    total_usage = await db.product_usage.aggregate(grouped_usage + [{"$count": "value"}], allowDiskUse=True, maxTimeMS=MAX_QUERY_MS).to_list(1)
    n = total_usage[0]["value"] if total_usage else 0
    cut = await db.product_usage.aggregate(grouped_usage + [{"$sort": {"count": -1}}, {"$skip": min(n - 1, int(n * .15)) if n else 0}, {"$limit": 1}], allowDiskUse=True, maxTimeMS=MAX_QUERY_MS).to_list(1)
    threshold = cut[0]["count"] if cut else 0
    items = []
    for row in rows:
        item = catalog.hydrate_product(row, snapshot); mine = my_rows.get(row["id"], {}); usage = snapshot.global_usage.get(row["id"], 0)
        item.update(usage_count=usage, my_usage_count=int(mine.get("count", 0)), popular=bool(threshold > 0 and usage >= threshold), frequently_used=int(mine.get("count", 0)) >= 3, recently_used=bool(mine.get("last_used_at")))
        items.append(item)
    return {"total": result.get("total", [{}])[0].get("value", 0) if result.get("total") else 0, "items": items}


async def reference_counts(name, arguments):
    from services import catalog_service as catalog
    categories = name == "list_categories_with_counts"
    field = "category_id" if categories else "brand_id"
    filters = {"brand_id": arguments.get("brand_id")} if categories else {}
    counts = await bounded(aggregate(listing_pipeline(filters, floor_ids=arguments.get("floor_ids"), per_category=categories, listing_variants=False) + [{"$group": {"_id": f"${field}", "count": {"$sum": 1}}}]), MAX_REFERENCE_ROWS, "Catalog reference counts")
    by_id = {row["_id"]: row["count"] for row in counts}
    collection = db.categories if categories else db.brands
    rows = await bounded(collection.find(
        {**floor_query(arguments.get("floor_ids")), "catalog_archived_at": None}, {"_id": 0},
    ), MAX_REFERENCE_ROWS, "Catalog references")
    from catalog_policy import removed_brand_document
    output = []
    for row in rows:
        if not categories and removed_brand_document(row): continue
        if categories and arguments.get("brand_id") and (not by_id.get(row["id"]) or row.get("brand_id") not in (None, arguments["brand_id"])): continue
        output.append({**row, "product_count": by_id.get(row["id"], 0)})
    return sorted(output, key=catalog._category_sort_key if categories else lambda row: row.get("name") or "")


async def ordered_scope_members(scope):
    """Read live canonical IDs for every visible card before accepting a save."""
    from services.catalog_product_order import MAX_ORDER_PRODUCTS

    base = listing_pipeline({"brand_id": scope["brand_id"], "category_id": scope["category_id"]},
                            floor_ids=[scope["floor_id"]], family_kind=True, listing_variants=False)
    rows = await aggregate(base + [
        {"$limit": MAX_ORDER_PRODUCTS + 1},
        {"$sort": source_sort()},
        {"$group": {"_id": _catalog_family_group_key(), "sample_id": {"$first": "$id"},
                    "product_ids": {"$push": "$id"}}},
    ]).to_list(MAX_ORDER_PRODUCTS + 1)
    if sum(len(row["product_ids"]) for row in rows) > MAX_ORDER_PRODUCTS:
        raise HTTPException(413, "This catalog view has too many products to reorder in one edit")
    return {row["sample_id"]: row["product_ids"] for row in rows}


def _family_sort_stages(sort, ranks, user_id):
    stages = []
    accumulators = {}
    order = {}
    if sort == "custom" and ranks:
        stages.append({"$set": {"_custom_rank": {"$indexOfArray": [{"$literal": ranks}, "$id"]}}})
        accumulators["_custom_rank"] = {"$min": {"$cond": [{"$lt": ["$_custom_rank", 0]}, len(ranks), "$_custom_rank"]}}
        order["_custom_rank"] = 1
    if sort in {"price_asc", "price_desc"}:
        order["sample._sort_price"] = 1 if sort == "price_asc" else -1
    if sort in {"default", "recent", "popular"}:
        stages.extend(usage_lookup(user_id))
        if sort in {"default", "popular"}:
            if sort == "default":
                grohe = {"$ne": [{"$ifNull": ["$grohe_source_order", None]}, None]}
                accumulators["_default_rank"] = {"$min": {"$cond": [grohe, 0, 1]}}
                order["_default_rank"] = 1
                for field in ("usage_count", "my_usage_count"):
                    accumulators[f"_{field}"] = {"$sum": {"$cond": [grohe, 0, f"${field}"]}}
            else:
                accumulators.update(_usage_count={"$sum": "$usage_count"}, _my_usage_count={"$sum": "$my_usage_count"})
            order.update(_usage_count=-1, _my_usage_count=-1)
        else:
            accumulators["_last_used_at"] = {"$max": {"$convert": {"input": "$_usage.last_used_at", "to": "date", "onError": None, "onNull": None}}}
            order["_last_used_at"] = -1
    return stages, accumulators, order


async def _order_cards(base, groups, order, arguments):
    from services import catalog_service as catalog

    limit = arguments["limit"]
    # A cursor keeps the collection out of a single BSON document. Reuse the
    # family grouping and order without fetching siblings for every card.
    rows = await bounded(aggregate(base + groups + [
        {"$sort": order},
        {"$project": {"_id": 0, "_sort_name": 1, "_member_count": 1,
                      **{f"sample.{key}": 1 for key in ("id", "sku", "price", "price_status", "images")}}},
    ]), limit, "Catalog reorder cards")
    if sum(row["_member_count"] for row in rows) > limit:
        raise HTTPException(413, "This catalog view has too many products to reorder in one edit")
    samples = [row["sample"] for row in rows]
    if not samples:
        return {"items": [], "total": 0}
    media = await bounded(db.product_media.find({
        "product_id": {"$in": [sample["id"] for sample in samples]},
        "public_url": {"$type": "string"},
        "role": {"$ne": "dimension"},
        **floor_query(arguments.get("floor_ids")),
    }, {"_id": 0}), MAX_CONTEXT_MEDIA, "Catalog reorder thumbnails")
    snapshot = catalog._build_snapshot(samples, media, [], [], [])
    return {"items": [
        catalog.order_card(row["sample"], row.get("_sort_name"), snapshot) for row in rows
    ], "total": len(rows)}


async def families(arguments):
    filters = {key: arguments.get(key) for key in ("brand_id", "category_id", "subcategory", "series", "finish", "colour", "size")}
    base = listing_pipeline(filters, floor_ids=arguments.get("floor_ids"), q=arguments.get("q"), family_kind=True,
                            listing_variants=not arguments.get("order_summary"))
    sort = arguments.get("sort")
    stages, accumulators, order = _family_sort_stages(sort, arguments.get("ranked_product_ids") or [], arguments.get("user_id"))
    if arguments.get("order_summary"):
        base += [{"$limit": arguments["limit"] + 1}]
        accumulators["_member_count"] = {"$sum": 1}
    groups = [*stages, {"$sort": source_sort()}, {"$group": {
        "_id": _catalog_family_group_key(), "sample": {"$first": "$$ROOT"}, **accumulators,
    }}, {"$set": {"_sort_name": {"$cond": [
        {"$eq": ["$sample._source_rank", 0]}, "$sample.name", {"$cond": [
            {"$ne": [{"$ifNull": ["$sample.family_name", ""]}, ""]}, "$sample.family_name", "$sample.name",
        ]},
    ]}}}]
    if sort == "source" or (sort not in {"name", "price_asc", "price_desc"} and await aggregate(
            base + [{"$match": {"_source_rank": 0}}, {"$limit": 1}, {"$project": {"id": 1}}]).to_list(1)):
        order.update(("_sort_name" if field == "name" else f"sample.{field}", direction)
                     for field, direction in source_sort().items())
    else:
        order.update({"_sort_name": 1, "sample.id": 1})
    if arguments.get("order_summary"):
        return await _order_cards(base, groups, order, arguments)
    result = await aggregate(base + groups + [{"$facet": {"total": [{"$count": "value"}], "items": [{"$sort": order}, {"$skip": arguments["skip"]}, {"$limit": arguments["limit"]}]}}]).to_list(1)
    result = result[0] if result else {}; selected = result.get("items", [])
    if not selected: return {"total": result.get("total", [{}])[0].get("value", 0) if result.get("total") else 0, "items": []}
    keys = [row["_id"] for row in selected]
    rows = await bounded(aggregate(base + [{"$set": {"_family_group": _catalog_family_group_key()}}, {"$match": {"_family_group": {"$in": keys}}}, {"$unset": ["_brand", "_placement", "_family_group"]}]), MAX_CONTEXT_PRODUCTS, "Family page variants")
    snapshot = await context([], product_ids=[row["id"] for row in rows], floor_ids=arguments.get("floor_ids"), listing_rows=rows)
    rows = [restore_listing(row, snapshot) for row in rows]
    page_snapshot = replace(snapshot, products=tuple(rows))
    response = await run_in_memory("list_family_groups", page_snapshot, {**arguments, "skip": 0})
    # Mongo applies sort before paging. Hydration may see a different (page
    # only) mix of source products and usage rows, so keep that selected order.
    # The card may open on a different finish than the member used to place
    # its family on the page.
    identity_fields = ("key", "floor", "brand", "category", "price_kind", "listing_variant")
    positions = {tuple(key.get(field) for field in identity_fields): index for index, key in enumerate(keys)}
    def position(row):
        return positions[(
            row.get("family_key") or f"solo:{row['sample_product_id']}", row.get("floor_id"),
            row.get("brand_id"), row.get("category_id"), row.get("price_kind"),
            (row.get("catalog_entry") or {}).get("listing_variant"),
        )]
    response["items"].sort(key=position)
    response["total"] = result["total"][0]["value"] if result.get("total") else 0
    return response


async def facets(arguments):
    filters = {key: arguments.get(key) for key in ("brand_id", "category_id", "subcategory", "series")}
    fields = {"brands": "brand_id", "categories": "category_id", "subcategories": "subcategory", "series": "series", "finishes": "finish", "sizes": "size", "colours": "colour", "materials": "material"}
    buckets = {name: [{"$match": {field: {"$nin": [None, ""]}}}, {"$group": {"_id": {"value": f"${field}", "id": "$id"}}}, {"$group": {"_id": "$_id.value", "count": {"$sum": 1}}}, {"$sort": {"count": -1, "_id": 1}}, {"$limit": 100}, {"$project": {"_id": 0, "value": "$_id", "count": 1}}] for name, field in fields.items()}
    buckets["price"] = [{"$match": {"price_status": {"$ne": "unspecified"}}}, {"$group": {"_id": None, "min": {"$min": "$price"}, "max": {"$max": "$price"}}}, {"$project": {"_id": 0}}]
    result = await aggregate(listing_pipeline(filters, floor_ids=arguments.get("floor_ids"), deduplicate=False) + [{"$facet": buckets}]).to_list(1)
    result = result[0] if result else {key: [] for key in fields}; result["price"] = result.get("price", [{}])[0] if result.get("price") else {"min": 0, "max": 0}
    return result


async def search(arguments):
    filters = {key: arguments.get(key) for key in ("brand_id", "category_id", "subcategory", "series")}
    query = (arguments.get("q") or "").strip()[:120]; lower = query.lower(); escaped = re.escape(query)
    base = listing_pipeline(filters, floor_ids=arguments.get("floor_ids"))
    if query:
        def match(field, regex): return {"$regexMatch": {"input": {"$convert": {"input": f"${field}", "to": "string", "onError": "", "onNull": ""}}, "regex": regex, "options": "i"}}
        score = [{"$switch": {"branches": [{"case": {"$eq": [{"$toLower": {"$ifNull": ["$sku", ""]}}, lower]}, "then": 100}, {"case": match("sku", "^" + escaped), "then": 60}, {"case": match("sku", escaped), "then": 30}], "default": 0}}]
        score += [{"$cond": [match(field, escaped), weight, 0]} for field, weight in (("name", 12), ("family_name", 10), ("series", 6), ("subcategory", 4), ("finish", 3), ("size", 3), ("colour", 3), ("dimensions", 1), ("description", 1), ("catalog_search_text", 1))]
        base += [{"$set": {"_score": {"$add": score}}}, {"$match": {"_score": {"$gt": 0}}}]
    search_order = {"_score": -1, **source_sort()} if query else source_sort()
    if arguments["group"]:
        base += [{"$sort": search_order}, {"$group": {"_id": family_group_key(), "document": {"$first": "$$ROOT"}}}, {"$replaceRoot": {"newRoot": "$document"}}]
    result = await aggregate(base + [{"$facet": {"total": [{"$count": "value"}], "items": [{"$sort": search_order}, {"$limit": arguments["limit"]}, {"$unset": ["_brand", "_placement"]}]}}]).to_list(1)
    result = result[0] if result else {}; rows = result.get("items", [])
    snapshot = await context([], product_ids=[row["id"] for row in rows], floor_ids=arguments.get("floor_ids"), listing_rows=rows)
    rows = [restore_listing(row, snapshot) for row in rows]
    response = await run_in_memory("search_catalog", replace(snapshot, products=tuple(rows)), arguments)
    response["total"] = result["total"][0]["value"] if result.get("total") else 0
    return response


async def hierarchy(arguments):
    base = listing_pipeline(floor_ids=arguments.get("floor_ids"), per_placement=True)
    grouped = await bounded(aggregate(base + [{"$group": {"_id": {key: f"${key}" for key in ("brand_id", "category_id", "subcategory", "series", "family_key", "family_name")}, "product_count": {"$sum": 1}, "min_price": {"$min": "$price"}, "sample_image": {"$first": {"$arrayElemAt": ["$images", 0]}}, "image_quality": {"$first": "$image_quality"}}}]), MAX_REFERENCE_ROWS, "Catalog hierarchy")
    brands, categories, category_totals = await asyncio.gather(
        reference_counts("list_brands_with_counts", arguments),
        bounded(db.categories.find(floor_query(arguments.get("floor_ids")), {"_id": 0}), MAX_REFERENCE_ROWS, "Catalog categories"),
        bounded(aggregate(listing_pipeline(floor_ids=arguments.get("floor_ids"), per_category=True) + [
            {"$group": {"_id": {"brand_id": "$brand_id", "category_id": "$category_id"}, "count": {"$sum": 1}}},
        ]), MAX_REFERENCE_ROWS, "Catalog category counts"),
    )
    by_category = {(r["_id"]["brand_id"], r["_id"]["category_id"]): r["count"] for r in category_totals}
    for row in grouped:
        row["category_product_count"] = by_category.get((row["_id"]["brand_id"], row["_id"]["category_id"]), 0)
    return grouped, {row["id"]: row for row in brands}, {row["id"]: row for row in categories}


async def related(name, arguments):
    filters = floor_query(arguments.get("floor_ids"))
    source = await db.products.find_one({"id": arguments["product_id"], "active": True, **filters}, {"_id": 0})
    if not source: return None
    if name == "alternate_products":
        candidates = await bounded(db.products.find({"id": {"$ne": source["id"]}, "category_id": source.get("category_id"), "active": True, **filters}, {"_id": 0}).limit(400), 400, "Alternate product candidates")
    elif name == "complete_set_products":
        matches = []
        if source.get("family_key"): matches.append({"family_key": source["family_key"]})
        for key in ("series", "collection"):
            if source.get(key): matches.append({key: source[key], "brand_id": source.get("brand_id")})
        candidates = await bounded(db.products.find({"id": {"$ne": source["id"]}, "category_id": {"$ne": source.get("category_id")}, "active": True, **filters, "$or": matches or [{"id": None}]}, {"_id": 0}).limit(arguments["limit"]), MAX_CONTEXT_PRODUCTS, "Complete set candidates")
    else:
        candidates = []
    entry = next((entry for entry in source.get("catalog_entries") or ()
                  if entry.get("entry_id") == arguments.get("catalog_entry_id")), None)
    listing_rows = [{**source, "category_id": entry["category_id"]}] if entry else None
    snapshot = await context([source, *candidates], listing_rows=listing_rows)
    if name in {"alternate_products", "complete_set_products"}:
        snapshot = replace(snapshot, products=tuple([source, *candidates]))
    if arguments.get("user_id"):
        usage = await bounded(db.product_usage.find({"user_id": arguments["user_id"], "product_id": {"$in": list(snapshot.product_by_id)}}, {"_id": 0}), MAX_CONTEXT_PRODUCTS, "User product usage")
        snapshot.usage_by_user[arguments["user_id"]] = {row["product_id"]: row for row in usage}
    return await run_in_memory(name, snapshot, arguments)


async def recent(arguments):
    query = {"active": True, **floor_query(arguments.get("floor_ids"))}
    rows = await bounded(db.product_usage.aggregate([
        {"$match": {"user_id": arguments["user_id"]}},
        {"$sort": {"last_used_at" if arguments["recent"] else "count": -1, "product_id": 1}},
        {"$lookup": {"from": "products", "localField": "product_id", "foreignField": "id", "as": "product"}},
        {"$unwind": "$product"}, {"$match": {f"product.{key}": value for key, value in query.items()}},
        {"$group": {"_id": {
            "key": {"$ifNull": ["$product.family_key", {"$concat": ["solo:", "$product.id"]}]},
            "floor": "$product.floor_id", "brand": "$product.brand_id", "category": "$product.category_id",
        }, "document": {"$first": "$$ROOT"}}},
        {"$replaceRoot": {"newRoot": "$document"}},
        {"$sort": {"last_used_at" if arguments["recent"] else "count": -1, "product_id": 1}},
        {"$limit": arguments["limit"]},
    ], allowDiskUse=True, maxTimeMS=MAX_QUERY_MS), MAX_CONTEXT_PRODUCTS, "Recent products")
    snapshot = await context([row["product"] for row in rows]); snapshot.usage_by_user[arguments["user_id"]] = {row["product_id"]: {**row, "product": None} for row in rows}
    return await run_in_memory("recent_or_frequent_products", snapshot, arguments)


async def call(name, function, args, kwargs):
    bound = inspect.signature(function).bind(*args, **kwargs); bound.apply_defaults(); arguments = dict(bound.arguments)
    if "limit" in arguments and not arguments.get("order_summary"):
        from services.pagination import normalize_pagination
        _, arguments["limit"] = normalize_pagination(0, arguments["limit"])
    if name == "list_products_page": return await list_page(arguments)
    if name in {"list_brands_with_counts", "list_categories_with_counts"}: return await reference_counts(name, arguments)
    if name == "list_family_groups": return await families(arguments)
    if name == "facet_buckets": return await facets(arguments)
    if name == "search_catalog": return await search(arguments)
    if name == "hierarchy_rows": return await hierarchy(arguments)
    if name == "recent_or_frequent_products": return await recent(arguments)
    if name == "family_detail":
        rows = await bounded(db.products.find({"family_key": arguments["family_key"], "active": True, **floor_query(arguments.get("floor_ids"))}, {"_id": 0}), MAX_CONTEXT_PRODUCTS, "Family detail")
        return await run_in_memory(name, await context(rows), arguments)
    return await related(name, arguments)
