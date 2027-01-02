"""Populate finish labels and family keys for the active Sanitary Grohe catalogue.

Run with Grohe catalogue writes paused until the new writers are deployed.
Article IDs, categories, occurrence IDs, prices, stock, media and quotation
history remain intact.
"""
from collections import defaultdict

from pymongo import UpdateOne

from models import now_iso
from services.grohe_finishes import GROHE_PRICE_LIST, grohe_variant_fields, order_grohe_family


async def up(db):
    brands = db.brands.find({"floor_id": "first-floor", "catalog_archived_at": None, "$or": [
        {"slug": {"$regex": r"^\s*grohe\s*$", "$options": "i"}},
        {"name": {"$regex": r"^\s*grohe\s*$", "$options": "i"}},
    ]}, {"id": 1})
    async for brand in brands:
        scope = {"floor_id": "first-floor", "brand_id": brand["id"], "active": True, "$or": [
            {"is_custom": {"$ne": True}}, {"custom_keep_in_catalog": True},
        ]}
        products = []
        groups = defaultdict(list)
        catalogue = db.products.find(scope, {
            "id": 1, "sku": 1, "category_id": 1, "name": 1, "finish": 1, "finish_code": 1, "variant_label": 1,
            "family_key": 1, "family_name": 1, "updated_at": 1, "catalog_version": 1,
            "grohe_source_order": 1, "grohe_group_order": 1, "grohe_finish_order": 1,
            "grohe_chrome_group": 1, "catalog_entries": 1, "specs.availability": 1,
        }).batch_size(80)
        async for row in catalogue:
            entries = [dict(entry) for entry in row.get("catalog_entries") or ()]
            reviewed = any(entry.get("source_catalog") == GROHE_PRICE_LIST for entry in entries)
            fields = grohe_variant_fields(row.get("sku"), reviewed_source=reviewed, **{
                key: row.get(key) for key in ("name", "finish", "finish_code", "family_key", "family_name", "variant_label")
            })
            article = {**row, **fields}
            family = article.get("family_key") or row["id"]
            primary_entry = None
            if entries:
                fields["catalog_entries"] = entries
                for entry in entries:
                    if entry.get("grohe_source_order") is not None:
                        groups[entry.get("category_id"), family, entry.get("listing_variant")].append((entry, article))
                primary_entry = next((entry for entry in entries if entry.get("category_id") == row.get("category_id")
                                      and entry.get("grohe_source_order") is not None), None)
            elif row.get("grohe_source_order") is not None:
                fields["grohe_source_order"] = row["grohe_source_order"]
                groups[row.get("category_id"), family, None].append((fields, article))
            products.append((row, fields, primary_entry))

        for members in groups.values():
            order_grohe_family(members)

        product_updates = []
        stamp = now_iso()
        for row, fields, primary_entry in products:
            if primary_entry:
                fields.update({key: primary_entry[key] for key in (
                    "grohe_group_order", "grohe_finish_order", "grohe_chrome_group",
                )})
            changed = {key: value for key, value in fields.items() if row.get(key) != value}
            if changed:
                product_updates.append(UpdateOne({
                    **scope, "_id": row["_id"], "updated_at": row.get("updated_at"),
                    "catalog_version": row.get("catalog_version"),
                }, {"$set": {**changed, "updated_at": stamp}}))
        if product_updates:
            updated = await db.products.bulk_write(product_updates)
            if updated.matched_count != len(product_updates):
                raise RuntimeError("Grohe catalogue changed during finish migration. Retry after catalogue writes finish.")
