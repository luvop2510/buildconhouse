"""Resolve quotation photos using current, floor-scoped catalogue records."""

from models import QuotationLineItem
from services import catalog_service


def _belongs_to_sibling(url: str, product: dict, catalogue: catalog_service.CatalogSnapshot) -> bool:
    def registered(candidate: dict) -> bool:
        return url in (candidate.get("images") or []) or any(
            media.get("public_url") == url for media in catalogue.media_rows_by_product.get(candidate["id"], ())
        )

    return bool(product.get("family_key")) and not registered(product) and any(
        sibling["id"] != product["id"] and registered(sibling)
        for sibling in catalog_service._family_siblings(catalogue, product)
    )


def _tile_line_attributes_match(row: dict, candidate: dict) -> bool:
    finish = str(row.get("finish") or "").strip().casefold()
    size = catalog_service._normalise_size(row.get("size"))
    return (not finish or str(candidate.get("finish") or "").strip().casefold() == finish) and (
        not size or catalog_service._normalise_size(catalog_service._product_size(candidate)) == size
    )


def _tile_line_photo_source(row: dict, product: dict, catalogue: catalog_service.CatalogSnapshot) -> dict | None:
    """Find the recorded variant within its own catalogue family on legacy rows."""
    sku = str(row.get("sku") or "").strip()

    def sku_matches(candidate: dict) -> bool:
        return str(candidate.get("sku") or "").strip() == sku

    if sku_matches(product) and _tile_line_attributes_match(row, product):
        return product

    design = catalog_service._tile_design_identity(product)
    siblings = [sibling for sibling in catalog_service._family_siblings(catalogue, product)
                if sibling["id"] != product["id"] and design[0]
                and catalog_service._tile_design_identity(sibling) == design]
    by_sku = [sibling for sibling in siblings if sku_matches(sibling) and _tile_line_attributes_match(row, sibling)]
    if len(by_sku) == 1:
        return by_sku[0]
    if (row.get("finish") or "").strip() and catalog_service._normalise_size(row.get("size")) and sku_matches(product):
        selected = [sibling for sibling in siblings if _tile_line_attributes_match(row, sibling)]
        if len(selected) == 1:
            return selected[0]
    # An exact SKU with an older printed label can retain its own product photo
    # if no separate SKU matches both saved attributes.
    return product if sku_matches(product) else None


async def canonicalize_item_images(items, floor_id: str | None = None, *, include_candidates: bool = False,
                                   include_tile_finishes: bool = False) -> list[dict]:
    """Resolve the exact SKU, retaining the saved photo as a historical fallback."""
    rows = [item.model_dump() if isinstance(item, QuotationLineItem) else dict(item) for item in (items or [])]
    for row in rows:
        row.pop("image_candidates", None)
    ids = {str(row["product_id"]) for row in rows if row.get("product_id")}
    if not ids or not floor_id:
        return rows

    # Use the warm snapshot or one bounded batch read on a cold process.
    catalogue = await catalog_service.snapshot_for_product_ids(list(ids))
    photos_by_product: dict[str, list[str]] = {}
    grohe_brands = {brand["id"] for brand in getattr(catalogue, "brands", ()) if brand.get("floor_id") == "first-floor"
                    and str(brand.get("slug") or brand.get("name") or "").strip().lower() == "grohe"}
    for row in rows:
        product_id = str(row.get("product_id"))
        product = catalogue.product_by_id.get(product_id)
        if not product:
            continue
        if product.get("floor_id") != floor_id:
            row.update(image=None, seat_cover_image_urls=[], dimension_image_urls=[])
            continue
        if floor_id == "ground-floor":
            selected = _tile_line_photo_source(row, product, catalogue)
            if selected is None:
                # Legacy embedded variants store their own explicit image.
                variants = [variant for variant in product.get("variants") or []
                            if variant.get("sku") == row.get("sku") and _tile_line_attributes_match(row, variant)]
                if len(variants) == 1:
                    variant = variants[0]
                    if include_tile_finishes and not (row.get("finish") or "").strip() and variant.get("finish"):
                        row["finish"] = variant["finish"]
                    image = variant.get("image")
                    if catalog_service._tile_photo_url(image):
                        row["image"] = image
                        continue
                    variant_design = catalog_service._tile_design_identity({
                        **product, **{key: variant[key] for key in ("name", "colour", "color") if variant.get(key)},
                    })
                    if variant_design != catalog_service._tile_design_identity(product):
                        row["image"] = None
                        continue
                    selected = product
                else:
                    # No current variant can authorize a replacement. Keep a
                    # historical photo only if its source SKU was retired.
                    if product.get("active") is False or product.get("catalog_deleted_at"):
                        continue
                    row["image"] = None
                    continue

            if include_tile_finishes and not (row.get("finish") or "").strip() and selected.get("finish"):
                row["finish"] = selected["finish"].strip()
            selected_id = selected["id"]
            if selected_id not in photos_by_product:
                photos_by_product[selected_id] = catalog_service.product_photo_urls(selected, catalogue)
            photos = photos_by_product[selected_id]
            row["image"] = next(iter(photos), None)
            if include_candidates and len(photos) > 1:
                row["image_candidates"] = photos[1:]
            continue

        if str(product.get("sku") or "").strip() != str(row.get("sku") or "").strip():
            continue

        if product_id not in photos_by_product:
            photos_by_product[product_id] = catalog_service.product_photo_urls(product, catalogue)
        photos = photos_by_product[product_id]

        saved = row.get("image")
        if (floor_id == "first-floor" and isinstance(saved, str) and saved.strip()
                and (product.get("brand_id") in grohe_brands or product.get("grohe_catalogue_retired_at"))
                and not _belongs_to_sibling(saved, product, catalogue)):
            # Catalogue refreshes and price updates must never change the
            # exact article photo already saved on a Sanitary quotation.
            continue
        if include_candidates:
            # Older quotation pickers could snapshot the representative card
            # photo when the selected SKU had no photo of its own.
            if isinstance(saved, str) and saved and saved not in photos and _belongs_to_sibling(saved, product, catalogue):
                saved = None
            row["image"] = photos[0] if photos else saved
            alternatives = list(dict.fromkeys(
                url for url in (*photos[1:], saved) if isinstance(url, str) and url and url != row["image"]
            ))
            if alternatives:
                row["image_candidates"] = alternatives
        elif photos and saved not in photos:
            row["image"] = photos[0]

    return rows
