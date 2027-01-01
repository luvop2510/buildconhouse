"""Preview and apply exactly the catalogue fields authorized by an import."""
from __future__ import annotations

from collections import Counter, defaultdict
from hashlib import sha256
from re import I, escape, sub
from unicodedata import normalize
from uuid import uuid4

from fastapi import HTTPException
from pymongo import ReturnDocument, UpdateOne

from catalog_policy import MANUAL_CATALOG_SOURCE, removed_brand_document
from catalog_pipeline.self_service_files import _normalized_unit, new_product_issues
from models import Brand, Category, Product, now_iso

TEXT_FIELDS = frozenset((
    "name", "subcategory", "series", "collection", "description", "finish", "finish_code",
    "colour", "size", "dimensions", "material", "warranty", "family_name", "family_key", "variant_label",
))
GROHE_ORDER_FIELDS = {
    "grohe_source_order", "grohe_category_order", "grohe_group_order", "grohe_finish_order", "grohe_chrome_group",
}
GROHE_FINISHES = ("Chrome", "Hard Graphite Glossy", "Hard Graphite Matte", "Rose Gold Matte", "Rose Gold Glossy")
GROHE_PRICE_LIST = "grohe_mrp_2026_27"
GROHE_CATEGORIES = (
    "CONCEALED BODY", "SHOWERS", "SINGLE LEVER", "THM", "SMART CONTROL", "SPOUT", "B-SPOUT",
    "HAND SHOWER", "SHOWER HOSES", "UNION-HOLDER", "BODY JET", "WALL MOUNTED", "TANK & PLATE",
    "TRIGGER & ANGLE VALVE", "KITCHEN TAP", "WC", "BASINS", "BASIN MIXER SMALL", "BASIN MIXER TALL",
    "ARM", "RAIL ANS SET", "3-HOLE BASIN MIXER", "SENSOR TAP", "SINKS KI", "BATH", "accessories",
)
PRODUCT_FIELDS = TEXT_FIELDS | GROHE_ORDER_FIELDS | {
    "category", "mrp", "price", "specs", "concealed_skus", "accessory_skus", "must_buy_skus", "must_buy_groups",
}
RATE_FIELDS = {"mrp", "price", "price_status"}
MATCH_FIELDS = RATE_FIELDS | {"id", "sku", "active", "updated_at", "catalog_version", "category_id",
                "catalog_mrp_override", "catalog_mrp_only_override", "catalog_entries.mrp"}
LISTING_FIELDS = {"name", "description", "subcategory"}


def slug_for(name: str) -> str:
    return sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or sha256(name.encode()).hexdigest()[:16]


def category_scope(floor: str, brand: dict, name: str) -> dict:
    return {"floor_id": floor, "slug": f"{brand['slug']}--{slug_for(name)}"}


def effective_mrp(product: dict) -> float | None:
    if product.get("catalog_mrp_override") or product.get("catalog_mrp_only_override"):
        return product.get("mrp")
    entry_values = {entry["mrp"] for entry in product.get("catalog_entries") or [] if entry.get("mrp") is not None}
    if len(entry_values) > 1:
        return None
    return next(iter(entry_values), product.get("mrp"))


def catalogue_price_changes(product: dict, delta: dict) -> bool:
    if RATE_FIELDS & delta.keys():
        return True
    specs = delta.get("specs") or {}
    previous = product.get("specs") or {}
    return any(key in specs and specs[key] != previous.get(key) for key in ("offer_rate", "price_unit", "rate_per_sqft"))


def _reviewed_placements(row, product, categories, *, additive, create_categories, errors):
    placements = []
    existing_entries = (product.get("catalog_entries") or [product]) if product and additive else []
    names = defaultdict(set)
    for source in row["grohe_placements"]:
        fields = source["fields"]
        names[fields.get("category")].add(fields.get("name"))
    for source in row["grohe_placements"]:
        fields = source["fields"]
        name = fields.get("category", "")
        category = categories.get(name.casefold())
        if category is None and name and create_categories:
            category = {"name": name}
        if category is None:
            errors.append(f"Category does not exist for this brand: {name}")
            continue
        if any(category.get("id") and entry.get("category_id") == category["id"]
               and (entry.get("source_catalog") != GROHE_PRICE_LIST or entry.get("name") == fields.get("name"))
               for entry in existing_entries):
            continue
        order = fields["grohe_source_order"]
        identity = sha256(f"{GROHE_PRICE_LIST}:{row['sku']}:{source['sheet']}:{source['row']}".encode()).hexdigest()[:32]
        entry = {"entry_id": identity, "source_catalog": GROHE_PRICE_LIST, "source_sku": row["sku"],
                 "sheet_name": source["sheet"], "sheet_order": fields["grohe_category_order"],
                 "row_number": source["row"], "source_order": order,
                 "price_status": "known" if fields.get("mrp") is not None else "unspecified",
                 "must_buy_groups": fields.get("must_buy_groups", []),
                 **{key: fields[key] for key in LISTING_FIELDS | GROHE_ORDER_FIELDS | {"mrp"} if key in fields}}
        if len(names[name]) > 1:
            entry["listing_variant"] = fields.get("name")
        placements.append({"category": category, "entry": entry, "image_hashes": source.get("image_hashes", [])})
    return placements


def preview_rows(job: dict, rows: list[dict], existing: dict, categories: dict, grants: set[str]) -> list[dict]:
    """Build an immutable, exact SKU plan with row-level validation outcomes."""
    operation = job["operation"]
    duplicates = Counter(row["sku"] for row in rows if row["sku"])
    categories_by_id = {category["id"]: category for category in categories.values() if category.get("id")}
    changes = []
    for index, row in enumerate(rows):
        sku = row["sku"]
        product = existing.get(sku)
        fields = row["fields"]
        reviewed_granoland = job["floor_id"] == "ground-floor" and row.get("reviewed_source") == "granoland"
        pending_rate = reviewed_granoland and fields.get("price_status") == "unspecified"
        errors = list(row["errors"])
        action = "unchanged"
        delta = {}
        category = None
        placements = []
        photos = list(dict.fromkeys(row.get("image_hashes", [])))
        if duplicates[sku] > 1:
            errors.append("Duplicate article number in the source.")
        if not sku:
            errors.append("Product name or catalogue article number is required.")
        is_grohe = job["floor_id"] == "first-floor" and (job.get("brand_name") or "").casefold() == "grohe"
        discontinued = is_grohe and (fields.get("specs") or {}).get("availability") == "Discontinued"
        reviewed_grohe = is_grohe and bool(row.get("grohe_placements"))
        reimport = bool(product and product.get("active") is False and (
            product.get("catalog_brand_retired_at") and operation in {"add", "sync"}
            or product.get("grohe_catalogue_retired_at") and is_grohe
            and (operation == "sync" or reviewed_grohe and operation == "add")
        ))
        reactivate = reimport and not discontinued
        if product and product.get("active") is False and not reimport:
            errors.append("Article number belongs to an inactive product.")
        if not product and operation in {"prices", "update", "images"}:
            errors.append("Article number has no matching product in this brand.")
        if operation == "prices" and product and "new_mrp" in fields:
            previous_mrp = effective_mrp(product)
            if previous_mrp is None and len({entry["mrp"] for entry in product.get("catalog_entries", [])
                                              if entry.get("mrp") is not None}) > 1:
                errors.append("This article has conflicting catalogue placement prices.")
            elif "current_mrp" in fields and previous_mrp != fields["current_mrp"]:
                errors.append("Current MRP changed since this workbook was exported.")
            elif previous_mrp != fields["new_mrp"]:
                delta = {"mrp": fields["new_mrp"], "catalog_mrp_only_override": True}
                action = "price"
            photos = []
        price = row.get("source_base_rate")
        offer = row.get("source_offer_rate")
        if operation == "prices" and product and (price is not None or offer is not None):
            specs = product.get("specs") or {}
            source_unit = (fields.get("specs") or {}).get("price_unit")
            updated_specs = {}
            if job["floor_id"] == "ground-floor":
                try:
                    current_unit = _normalized_unit(specs.get("price_unit") or specs.get("rate_unit") or (
                        "sqft" if specs.get("rate_per_sqft") or specs.get("sqft_per_box") else "piece"))
                except ValueError:
                    current_unit = None
                if not source_unit or source_unit != current_unit:
                    errors.append("The source rate unit must match the saved product pricing unit.")
                if current_unit == "sqft" and price is not None and specs.get("rate_per_sqft") != price:
                    updated_specs["rate_per_sqft"] = price
            if "current_base_rate" in fields and fields["current_base_rate"] != product.get("price"):
                errors.append("Current base rate changed since this workbook was exported.")
            if offer is not None and specs.get("offer_rate") != offer:
                updated_specs["offer_rate"] = offer
            if updated_specs:
                delta["specs"] = {**specs, **updated_specs}
                action = "price"
            if price is not None and product.get("price") != price:
                delta["price"] = price
                if product.get("has_catalogue_placements"):
                    delta["catalog_offer_override"] = True
                action = "price"
        if operation == "images":
            if not photos:
                errors.append("No verified image was found for this row.")
            elif product:
                action = "image"
        if operation in {"add", "sync", "update"}:
            if (product and operation == "add" and not reactivate) or (not product and discontinued):
                photos = []
            elif not errors:
                delta = {key: value for key, value in fields.items() if key in PRODUCT_FIELDS}
                if reactivate:
                    delta["active"] = True
                    for retirement in ("grohe_catalogue_retired_at", "catalog_brand_retired_at"):
                        if product.get(retirement):
                            delta[retirement] = None
                    if "mrp" in fields:
                        delta.setdefault("price", fields["mrp"])
                elif discontinued:
                    delta["active"] = False
                if reviewed_granoland:
                    delta["price_status"] = fields["price_status"]
                elif is_grohe and ("price" in delta or not product and "mrp" in delta):
                    delta["price_status"] = "known"
                label = delta.pop("category", None)
                if row.get("family_category_id"):
                    category = categories_by_id.get(row["family_category_id"])
                    if not category:
                        errors.append("The existing product family's category is unavailable.")
                elif label:
                    category = categories.get(label.casefold())
                    if category is None:
                        if not reviewed_granoland and job.get("create_categories") and "catalogue_categories" in grants:
                            category = {"name": label}
                        else:
                            errors.append("Category does not exist for this brand.")
                if reactivate:
                    errors.extend(new_product_issues(
                        {**fields, **({"category": category["name"]} if category else {})}, job["floor_id"],
                    ))
                if not product:
                    errors.extend(new_product_issues(
                        {**fields, **({"category": category["name"]} if category else {})},
                        job["floor_id"], allow_unpriced=pending_rate,
                    ))
                    action = "add"
                else:
                    saved_specs = product.get("specs") or {}
                    if (pending_rate and product.get("price_status") == "known" and (product.get("price") or 0) > 0
                            and saved_specs.get("price_unit") in {"piece", "box", "sqft"} and not saved_specs.get("needs_pricing")):
                        # A workbook with an ambiguous rate cannot replace a verified correction.
                        for key in ("mrp", "price", "price_status"):
                            delta.pop(key, None)
                        delta["specs"].update(price_unit=saved_specs["price_unit"], needs_pricing=False)
                    if not reactivate and "mrp" in delta and effective_mrp(product) == delta["mrp"]:
                        delta.pop("mrp")
                    if "specs" in delta:
                        delta["specs"] = {**saved_specs, **delta["specs"]}
                    if (reactivate and saved_specs.get("availability") == "Discontinued"
                            and "availability" not in fields.get("specs", {})):
                        delta["specs"] = {key: value for key, value in
                                          delta.get("specs", saved_specs).items() if key != "availability"}
                    if category and category.get("id") == product.get("category_id"):
                        category = None
                    delta = {key: value for key, value in delta.items()
                             if key in {"mrp", "price"} or product.get(key) != value}
                    if "price" in delta and product.get("price") == delta["price"] and (
                        not product.get("has_catalogue_placements") or product.get("catalog_offer_override")
                        or product.get("catalog_mrp_override")
                    ):
                        delta.pop("price")
                    if catalogue_price_changes(product, delta) and "catalogue_prices" not in grants:
                        errors.append("Updating prices requires Update Prices permission.")
                    if "mrp" in delta:
                        delta["catalog_mrp_only_override"] = True
                    if "price" in delta and product.get("has_catalogue_placements"):
                        delta["catalog_offer_override"] = True
                    if not reactivate and not reviewed_grohe:
                        entries = product.get("catalog_entries") or []
                        for key in LISTING_FIELDS & delta.keys():
                            values = {entry.get(key, product.get(key)) for entry in entries}
                            if len(values) > 1:
                                errors.append(f"Catalogue placements have different {key} values. Review them individually.")
                        if category and len({entry.get("category_id") for entry in entries}) > 1:
                            errors.append("This article has placements under several categories. Review them individually.")
                    if delta or category or photos:
                        action = "update"
        if reviewed_grohe and (action in {"add", "update"} or product and product.get("active") is not False and operation == "add") and not errors:
            additive = operation == "add" and not reactivate and product is not None
            placements = _reviewed_placements(row, product, categories, additive=additive, errors=errors,
                create_categories=job.get("create_categories") and "catalogue_categories" in grants)
            if additive and placements:
                if effective_mrp(product) != fields.get("mrp") or product.get("finish") not in (None, fields.get("finish")):
                    errors.append("This article has a different saved MRP or finish. Review it before adding a placement.")
                photos = list(dict.fromkeys(digest for placement in placements for digest in placement["image_hashes"]))
                action = "update"
        if photos and "catalogue_images" not in grants:
            errors.append("Importing images requires Manage Product Images permission.")
        if errors:
            action = "rejected"
        changes.append({
            "_id": f"{job['_id']}:{index}", "job_id": job["_id"], "index": index,
            "sku": sku, "sheet": row["sheet"], "row": row["row"], "action": action,
            "name": fields.get("name"), "new_variant": bool(row.get("new_variant") and action == "add"),
            "price_change": bool(product and catalogue_price_changes(product, delta) and action in {"update", "price"}),
            "previous_price": product.get("price") if product and "price" in delta else None,
            "errors": list(dict.fromkeys(errors)), "category": category,
            "placements": placements, "reviewed_grohe": reviewed_grohe,
            "product_id": product.get("id") if product else None,
            "previous_mrp": effective_mrp(product) if product and "mrp" in delta else None,
            "expected_updated_at": product.get("updated_at") if product else None,
            "expected_version": product.get("catalog_version") if product else None,
            "delta": delta, "image_hashes": photos,
        })
    return changes


def prepare_grohe_rows(rows: list[dict]) -> list[dict]:
    """Keep source order and use only explicit workbook family relationships."""
    reviewed = all(row.get("reviewed_source") == GROHE_PRICE_LIST for row in rows)
    if reviewed:
        rank = {name.casefold(): index for index, name in enumerate(GROHE_CATEGORIES)}
        rows = sorted(rows, key=lambda row: rank.get((row["fields"].get("category") or "").casefold(), len(rank)))
    families = defaultdict(list)
    category_order = {}
    for order, row in enumerate(rows):
        fields = row["fields"]
        if not row["sku"]:
            continue
        fields["grohe_source_order"] = order
        family = fields.get("family_key")
        if not family:
            fields.update(family_key=None, family_name=None)
        category = (fields.get("category") or "").casefold()
        fields["grohe_category_order"] = category_order.setdefault(category, order)
        families[(category, family or ("article", row["sku"]))].append(fields)
    priorities = {finish.casefold(): index for index, finish in enumerate(GROHE_FINISHES)}
    for members in families.values():
        has_chrome = any((fields.get("finish") or "").casefold() == "chrome"
                         and (fields.get("specs") or {}).get("availability") != "Discontinued" for fields in members)
        first = members[0]["grohe_source_order"]
        for fields in members:
            finish = (fields.get("finish") or "").casefold()
            fields.update(grohe_group_order=first, grohe_chrome_group=has_chrome,
                          grohe_finish_order=priorities.get(finish, len(priorities)))
    if not reviewed:
        return rows
    groups = defaultdict(list)
    for index, row in enumerate(rows):
        groups[row["sku"] or ("unknown", index)].append(row)
    combined = []
    for placements in groups.values():
        primary = placements[0]
        fields = primary["fields"]
        fields.setdefault("must_buy_groups", [])
        fields.setdefault("must_buy_skus", [])
        errors = [error for row in placements for error in row["errors"]]
        if any(any(row["fields"].get(key) != fields.get(key) for key in ("mrp", "finish")) for row in placements[1:]):
            errors.append("Repeated article has different source prices or finishes.")
        combined.append({**primary, "grohe_placements": placements, "errors": list(dict.fromkeys(errors)),
            "image_hashes": list(dict.fromkeys(digest for row in placements for digest in row["image_hashes"])),
            "image_roles": {digest: role for row in placements for digest, role in row.get("image_roles", {}).items()}})
    return combined


def required_article_codes(row: dict) -> set[str]:
    placement_groups = (group for placement in row.get("placements", []) for group in placement["entry"]["must_buy_groups"])
    return set(row["delta"].get("must_buy_skus", [])) | {sku for group in placement_groups for sku in group["skus"]}


def flag_unresolved_must_buy(changes: list[dict], saved: dict) -> list[str]:
    """Reject rows whose exact linked articles or prices cannot be resolved."""
    from services.catalog_service import must_buy_listing

    saved_ready = {sku for sku, product in saved.items() if must_buy_listing(product)}
    available = set(saved_ready)
    for row in changes:
        if row["action"] not in {"add", "update"} or row["sku"] not in saved:
            continue
        # A rejected update leaves the old saved SKU untouched. Accepted
        # updates may archive the article or make a previously unknown rate valid.
        candidate = {**saved[row["sku"]], **row["delta"]}
        if row["delta"].get("active") is True:
            candidate["catalog_entries"] = []
        if must_buy_listing(candidate):
            available.add(row["sku"])
        else:
            available.discard(row["sku"])
    for row in changes:
        if row["action"] != "add":
            continue
        candidate = {"active": True, "price": row["delta"].get("mrp"), **row["delta"]}
        if must_buy_listing(candidate):
            available.add(row["sku"])
    while True:
        changed = False
        for row in changes:
            if row.get("reviewed_grohe"):
                continue
            missing = [sku for sku in row["delta"].get("must_buy_skus", [])
                       if sku not in available or sku == row["sku"]]
            if row["action"] != "rejected" and row["delta"].get("active") is not False and missing:
                row["errors"].append("Unresolved Must Buy article(s): " + ", ".join(missing))
                row["action"] = "rejected"
                if row["sku"] in saved_ready:
                    available.add(row["sku"])
                else:
                    available.discard(row["sku"])
                changed = True
        if not changed:
            break
    warnings = []
    for row in changes:
        if not row.get("reviewed_grohe") or row["action"] == "rejected":
            continue
        for placement in row["placements"]:
            entry = placement["entry"]
            for group in entry["must_buy_groups"]:
                if not (set(group["skus"]) - {row["sku"]}) & available:
                    warnings.append(f"{entry['sheet_name']} row {entry['row_number']}: {row['sku']} requires {group['label']} ({', '.join(group['skus'])}), which is unavailable.")
    return warnings


async def scoped_brand(database, floor: str, *, brand_id: str | None = None, name: str | None = None, session=None):
    identity = {"id": brand_id} if brand_id else {"slug": slug_for(name or "")}
    return await database.brands.find_one({"floor_id": floor, **identity}, {"_id": 0}, session=session)


async def get_or_create_brand(database, floor: str, name: str, session=None, *, restore_archived=False) -> dict:
    identity = {"floor_id": floor, "slug": slug_for(name)}
    if removed_brand_document({"name": name, **identity}):
        raise HTTPException(422, "This brand is no longer distributed.")
    brand = Brand(name=name, **identity).model_dump()
    await database.brands.update_one(identity, {"$setOnInsert": brand}, upsert=True, session=session)
    result = await database.brands.find_one(identity, {"_id": 0}, session=session)
    if result["name"].casefold() != name.casefold():
        raise HTTPException(409, "A different brand already uses this name or slug.")
    if result.get("catalog_archived_at"):
        if not restore_archived:
            raise HTTPException(409, "This brand is archived. Use Add brand in Catalogue Management to reopen it first.")
        result = await database.brands.find_one_and_update(
            {**identity, "id": result["id"], "catalog_archived_at": result["catalog_archived_at"]},
            {"$unset": {"catalog_archived_at": "", "catalog_archived_by": "", "catalog_archived_product_count": ""},
             "$set": {"updated_at": now_iso()}},
            projection={"_id": 0}, return_document=ReturnDocument.AFTER, session=session,
        )
        if not result:
            raise HTTPException(409, "The brand changed. Reload Catalogue Management and try again.")
    return result


async def get_or_create_category(database, floor: str, brand: dict, name: str, session=None) -> dict:
    same_name = {"floor_id": floor, "brand_id": brand["id"], "name": {"$regex": f"^{escape(name)}$", "$options": "i"}}
    existing = await database.categories.find_one(same_name, {"_id": 0}, session=session)
    if existing:
        if not existing.get("catalog_archived_at"):
            return existing
        # An explicit Add Category or reviewed import can bring back the
        # same category without assigning historical products a new ID.
        return await database.categories.find_one_and_update(
            {**same_name, "id": existing["id"]}, {"$unset": {"catalog_archived_at": "", "catalog_archived_by": ""},
                                                 "$set": {"updated_at": now_iso()}},
            projection={"_id": 0}, return_document=ReturnDocument.AFTER, session=session,
        )
    identity = category_scope(floor, brand, name)
    category = Category(name=name, brand_id=brand["id"], **identity).model_dump()
    await database.categories.update_one(identity, {"$setOnInsert": category}, upsert=True, session=session)
    result = await database.categories.find_one(identity, {"_id": 0}, session=session)
    if result.get("catalog_archived_at"):
        raise HTTPException(409, "This category is archived. Choose an active catalogue category.")
    if result["name"].casefold() != name.casefold() or result.get("brand_id") != brand["id"]:
        raise HTTPException(409, "A different category already uses this name or slug.")
    return result


async def matching_products(database, floor: str, brand_id: str, skus: list[str], operation: str) -> dict:
    fields = MATCH_FIELDS | (TEXT_FIELDS | GROHE_ORDER_FIELDS | {"specs", "concealed_skus", "must_buy_skus", "must_buy_groups",
        "grohe_catalogue_retired_at", "catalog_brand_retired_at", "catalog_offer_override", "catalog_entries.category_id", "catalog_entries.source_catalog",
        *[f"catalog_entries.{key}" for key in LISTING_FIELDS]}
        if operation in {"add", "update", "sync"} else set())
    if operation in {"update", "sync", "images"}:
        fields |= {"catalogue_image_key", "dimension_image_urls"}
    if operation == "prices":
        fields |= {"specs", "name", "catalog_offer_override", "catalog_entries.entry_id"}
    projection = {"_id": 0, **dict.fromkeys(fields, 1)}
    found = {}
    for start in range(0, len(skus), 250):
        batch = skus[start:start + 250]
        cursor = database.products.find({"floor_id": floor, "brand_id": brand_id, "sku": {"$in": batch}}, projection)
        async for product in cursor:
            product["has_catalogue_placements"] = bool(product.get("catalog_entries"))
            found[product["sku"]] = product
    return found


def _tile_identity(row: dict, *, mixed_brand_source: bool = False) -> tuple[str, ...]:
    name = row.get("name") or ""
    size = row.get("size") or ""
    if size:
        name = sub(r"\s*\(\d+\s*[x×]\s*\d+(?:\s*mm)?\)\s*$", "", name, flags=I)
    if mixed_brand_source:
        name = normalize("NFKD", name)
    size = sub(r"\s*mm\s*$", "", size.replace("×", "x"), flags=I)
    fields = (name, size) if mixed_brand_source else (name, size, row.get("finish") or "")
    return tuple(sub(r"[^a-z0-9]+", "", value.casefold()) for value in fields)


async def resolve_reviewed_tile_identities(database, floor: str, brand_id: str, rows: list[dict]) -> None:
    """Resolve an article-less reviewed tile row to a single existing identity."""
    reviewed = [row for row in rows if "legacy_identity" in row]
    if not reviewed:
        return
    # The mixed-brand workbook supplies no standalone finish. Its full name
    # contains any finish designation, so only a unique named size can match.
    mixed_brand_source = "finish" not in reviewed[0]["legacy_identity"]
    identities = defaultdict(list)
    by_name = defaultdict(list)
    by_sku = {}
    variant_names = set()
    variant_skus = set()
    async for product in database.products.find({"floor_id": floor, "brand_id": brand_id}, {
        "_id": 0, "sku": 1, "name": 1, "size": 1, "finish": 1, "variants.sku": 1, "variants.name": 1,
    }):
        key = _tile_identity(product, mixed_brand_source=mixed_brand_source)
        identities[key].append(product)
        by_name[key[0]].append(product)
        by_sku[product["sku"]] = key
        if mixed_brand_source:
            for variant in product.get("variants") or []:
                variant_names.add(_tile_identity(variant, mixed_brand_source=True)[0])
                variant_skus.add(variant.get("sku"))
    for row in reviewed:
        key = _tile_identity(row["legacy_identity"], mixed_brand_source=mixed_brand_source)
        matches = identities[key]
        same_sku = by_sku.get(row["sku"])
        unknown_variants = any(
            product.get("variants") or not all(_tile_identity(product, mixed_brand_source=mixed_brand_source))
            for product in by_name[key[0]]
        )
        if (not all(key) or len(matches) > 1 or same_sku and same_sku != key
                or key[0] in variant_names or row["sku"] in variant_skus
                or unknown_variants and (mixed_brand_source or not matches)):
            row["errors"].append("This supplier variant has an ambiguous saved identity. Use its exact catalogue article number.")
        elif matches:
            row["sku"] = matches[0]["sku"]
            if mixed_brand_source:
                row["fields"].pop("category", None)


def _supplier_key(fields: dict) -> tuple[str, ...]:
    name, size, finish = _tile_identity(fields)
    specs = fields.get("specs") or {}
    if specs.get("price_unit") != "bag" and specs.get("product_type") != "tiles_chemicals":
        return name, size, finish, "", ""
    weight = specs.get("package_weight_kg")
    return name, "", "", f"{float(weight):g}" if weight else "", str(specs.get("packaging_unit") or "Bag").casefold()


async def resolve_supplier_identities(database, floor: str, brand: dict, rows: list[dict], operation: str) -> None:
    """Resolve generated SKUs and put new variants in the existing product family."""
    groups = defaultdict(list)
    for row in rows:
        if "supplier_identity" in row or row.get("group_supplier_variant"):
            groups[_supplier_key(row.get("supplier_identity") or row["fields"])[0]].append(row)
    if not groups:
        return
    by_sku = {}
    related = defaultdict(list)
    projection = {"_id": 0, "sku": 1, "name": 1, "family_name": 1, "family_key": 1, "active": 1,
                  "size": 1, "finish": 1, "specs": 1, "category_id": 1, "variants": 1,
                  "catalog_deleted_at": 1}
    if brand["id"]:
        async for product in database.products.find({"floor_id": floor, "brand_id": brand["id"]}, projection):
            key = _supplier_key(product)
            by_sku[product["sku"]] = (key, product)
            name = _tile_identity({"name": product["family_name"]})[0] if product.get("family_name") else key[0]
            for label in {name, key[0]} & groups.keys():
                related[label].append(product)
    for name, group in groups.items():
        candidates = related[name]
        source_keys = {_supplier_key(row.get("supplier_identity") or row["fields"])[1:] for row in group}
        archived = [product for product in candidates if product.get("catalog_deleted_at")
                    and _supplier_key(product)[1:] in source_keys]
        if archived and operation in {"add", "sync", "update"}:
            saved = ", ".join(product["sku"] for product in archived[:5])
            for row in group:
                row["errors"].append(f"Restore archived catalogue article {saved} before importing this product's variants.")
            continue
        active = [product for product in candidates if product.get("active") is not False]
        multiple = any(any(_supplier_key(row.get("supplier_identity") or row["fields"])[1:]) for row in group)
        family_keys = {product["family_key"] for product in active if product.get("family_key")}
        category_ids = {product["category_id"] for product in active if product.get("category_id")}
        family = next(iter(family_keys), None) or f"{brand['slug']}:{slug_for(group[0]['fields']['name'])}"
        placeholder = active[0] if len(active) == 1 and not active[0].get("variants") else None
        placeholder_row = None
        if placeholder and len(group) > 1 and operation == "sync" and "supplier_identity" in group[0]:
            placeholder_key = _supplier_key(placeholder)
            # A single manually created family may predate variant metadata. Reuse
            # its document identity for the first compatible workbook variant.
            if placeholder_key[1:] not in source_keys and not all(placeholder_key[1:3]):
                placeholder_row = next((row for row in group if not row["errors"] and "supplier_identity" in row and
                                        all(not saved or saved == incoming for saved, incoming in zip(
                                            placeholder_key[1:], _supplier_key(row["supplier_identity"])[1:], strict=True))), None)
        for row in group:
            fields = row["fields"]
            key = _supplier_key(row.get("supplier_identity") or fields)
            matches = [product for product in candidates if _supplier_key(product)[1:] == key[1:]]
            if "supplier_identity" not in row:
                matches = [by_sku[row["sku"]][1]] if row["sku"] in by_sku else []
            collision = by_sku.get(row["sku"])
            if (len(matches) > 1 or len(family_keys) > 1 or len(category_ids) > 1
                    or "supplier_identity" in row and collision and collision[0] != key
                    or any(product.get("variants") for product in active)):
                row["errors"].append("This product has multiple saved identities. Map the exact catalogue article number.")
                continue
            if row is placeholder_row:
                matches = [placeholder]
            if matches:
                row["sku"] = matches[0]["sku"]
            if operation not in {"add", "sync", "update"}:
                continue
            if category_ids and (multiple or matches):
                if row.get("derived_category") or "category" not in fields:
                    row["family_category_id"] = next(iter(category_ids))
            elif "category" not in fields and len(category_ids) == 1:
                row["family_category_id"] = next(iter(category_ids))
            if multiple:
                fields.setdefault("family_key", family)
                fields.setdefault("family_name", (active[0].get("family_name") if active else None) or group[0]["fields"]["name"])
                if key[1] and key[2]:
                    fields.setdefault("variant_label", fields.get("finish"))
                row["new_variant"] = not matches and bool(active or len(group) > 1)
                if operation == "add" and active and not family_keys and row["new_variant"]:
                    row["errors"].append("Use Add and update products to join the saved product to these variants.")


async def applicable_categories(database, floor: str, brand_id: str | None) -> dict:
    cursor = database.categories.find({
        "floor_id": floor, "brand_id": {"$in": [None, brand_id]}, "catalog_archived_at": None,
    }, {"_id": 0})
    rows = await cursor.to_list(2000)
    return {row["name"].casefold(): row for row in sorted(rows, key=lambda row: bool(row.get("brand_id")))}


def new_product(floor: str, brand: str, category: str, sku: str, fields: dict, *, product_id=None) -> dict:
    payload = dict(fields)
    if "price" not in payload:
        payload["price"] = payload["mrp"]
    return Product(
        **payload, id=product_id or str(uuid4()), floor_id=floor, brand_id=brand, category_id=category,
        sku=sku, catalog_source=MANUAL_CATALOG_SOURCE,
    ).model_dump()


def before_values(product: dict, fields: dict) -> tuple[dict, list[str]]:
    return ({key: product[key] for key in fields if key in product}, [key for key in fields if key not in product])


async def save_preview(database, changes: list[dict]):
    for start in range(0, len(changes), 100):
        await database.catalogue_import_rows.bulk_write(
            [UpdateOne({"_id": row["_id"]}, {"$set": row}, upsert=True) for row in changes[start:start + 100]],
            ordered=False,
        )
