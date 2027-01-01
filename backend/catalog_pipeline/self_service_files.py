"""Deterministic source extraction and offline worksheets for catalogue imports."""
from __future__ import annotations

import base64
import binascii
from collections import Counter, defaultdict
import csv
from dataclasses import dataclass, field
from decimal import Decimal
import hashlib
import io
from itertools import chain, islice
import math
from pathlib import Path
import re
from typing import Iterable
from zipfile import ZipFile

from .base import MISSING
from .resource_limits import MAX_PDF_PAGES, MAX_ROWS, MAX_SOURCE_BYTES, MAX_WORKSHEET_COLUMNS, validate_source

FLOORS = {
    "ground-floor": "Ground Floor — Tiles",
    "first-floor": "Sanitary / Bathroom Floor",
    "second-floor": "Kitchen Floor",
    "third-floor": "Furniture Floor",
}
OPERATIONS = {"add", "prices", "update", "sync", "images"}
PRODUCT_COLUMNS = {
    "sku": "Article No.", "name": "Product Name", "brand": "Brand", "department": "Department",
    "category": "Category", "subcategory": "Subcategory", "series": "Series", "collection": "Collection",
    "description": "Description", "size": "Size", "finish": "Finish", "finish_code": "Finish Code",
    "colour": "Colour", "material": "Material", "dimensions": "Dimensions", "variant_label": "Variant",
    "family_key": "Family Key", "family_name": "Family Name", "unit": "Unit of Measurement",
    "mrp": "MRP", "price": "Base Rate", "tax_percent": "Tax %", "availability": "Availability",
    "accessory_skus": "Accessory Article Nos.", "concealed_skus": "Concealed Article Nos.",
    "must_buy_skus": "Must Buy",
    "image": "Product Image", "dimension_image": "Dimension Diagram",
}
TILE_COLUMNS = {
    "price_unit": "Price Unit", "pcs_per_box": "Pieces per Box", "sqft_per_box": "Square Feet per Box",
    "rate_per_sqft": "Rate per Square Foot",
}
CHEMICAL_COLUMNS = {
    "product_type": "Product Type", "package_weight_kg": "Weight (KG)", "packaging_unit": "Packaging",
    "offer_rate": "Offer Rate", "chemical_classification": "Chemical Classification",
    "usage_notes": "Usage Notes", "minimum_purchase_quantity": "Minimum Purchase Quantity",
}
PRICE_COLUMNS = {
    "sku": "Article No.", "name": "Product Name", "current_mrp": "Current MRP", "new_mrp": "New MRP",
    "current_base_rate": "Current Base Rate", "new_base_rate": "New Base Rate", "price_unit": "Price Unit",
}
IMAGE_COLUMNS = {"sku": "Article No.", "name": "Product Name", "image": "Product Image", "dimension_image": "Dimension Diagram"}
NUMERIC_COLUMNS = {"mrp", "price", "current_mrp", "new_mrp", "tax_percent", "sqft_per_box", "rate_per_sqft", "offer_rate", "package_weight_kg", "minimum_purchase_quantity", "current_base_rate", "new_base_rate"}
TEXT_LIMITS = {"sku": 200, "name": 200, "description": 4_000, "usage_notes": 4_000}
SPEC_FIELDS = {*TILE_COLUMNS, *CHEMICAL_COLUMNS, "tax_percent", "unit", "availability"}
MAX_IMAGE_BYTES = 12 * 1024 * 1024
MAX_TOTAL_IMAGE_BYTES = 100 * 1024 * 1024
PRICE_NUMBER = re.compile(
    r"(?:(?:₹|Rs\.?|INR)\s*)?(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,2}(?:,[0-9]{2})+,[0-9]{3})(?:\.[0-9]+)?\Z",
    re.IGNORECASE,
)
PRINTED_NUMBER = re.compile(r"(?:page\s+)?([0-9]{1,5})(?:\s+(?:of\s+|/\s*)[0-9]{1,5})?\Z", re.IGNORECASE)
PDF_PRICE = re.compile(r"(?P<sku>[A-Za-z0-9][A-Za-z0-9./_+-]{1,199})\s+(?P<price>.+)\Z")
MIXED_TILE_HEADERS = ("SR.", "NAME", "IMAGE", "SIZE", "RATE PER PCS", "COMPANY NAME")
MIXED_TILE_BRAND_LABELS = {"sanit": "sanitdesign", "orbitimpex": "obit"}
REVIEWED_TILE_HEADERS = ("SR.", "PRODUCT NAME", "IMAGE", "PRODUCT SIZE", "FINISHES", "BOX IN PIS", "BOX SQFT")
GROHE_MRP_HEADERS = ("sr_no", "finish", "must_buy_concealed", "article_no", "product_discription", "product_image", "mrp")


@dataclass(frozen=True)
class SourceImage:
    data: bytes
    mime: str
    width: int
    height: int
    quality: str


@dataclass
class CatalogueExtraction:
    rows: list[dict] = field(default_factory=list)
    images: dict[str, SourceImage] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)
    mappings: list[dict] = field(default_factory=list)


def _header(value) -> str:
    return re.sub(r"[^a-z0-9]+", "_", str(value or "").strip().casefold()).strip("_")


ALIASES = {
    _header(label): key
    for key, label in {**PRODUCT_COLUMNS, **TILE_COLUMNS, **CHEMICAL_COLUMNS, **PRICE_COLUMNS}.items()
}
ALIASES.update({key: key for key in PRODUCT_COLUMNS.keys() | TILE_COLUMNS.keys() | CHEMICAL_COLUMNS.keys() | PRICE_COLUMNS.keys()})
ALIASES.update({
    "article": "sku", "article_number": "sku", "art_no": "sku", "article_code": "sku", "product_code": "sku",
    "product_description": "description", "product_discription": "description",
    "item_code": "sku", "item_no": "sku", "code": "sku", "product": "name", "floor": "department",
    "floor_id": "department", "brand_name": "brand", "category_name": "category", "color": "colour",
    "variant_label": "variant_label", "dealer_price": "price", "trade_price": "price",
    "name": "name", "item_name": "name", "product_size": "size", "finishes": "finish", "surface": "finish",
    "must_buy_conceal": "must_buy_skus", "must_buy_concealed": "must_buy_skus",
    "rate": "price", "rate_per_pcs": "price", "rate_per_piece": "price", "rate_pcs": "price",
    "rate_sqft": "price", "rate_per_sqft": "rate_per_sqft", "rate_per_box": "price", "rate_per_bag": "price",
    "base_rate_per_bag": "price", "base_rate_per_sqft": "price", "base_rate_per_box": "price",
    "price_per_sqft": "price", "price_per_piece": "price", "price_per_box": "price", "price_per_bag": "price",
    "offer": "offer_rate", "offer_price": "offer_rate", "selling_price": "offer_rate",
    "m_r_p": "mrp", "company": "brand", "company_name": "brand",
    "coverage": "sqft_per_box", "sq_ft_box": "sqft_per_box", "sqft_box": "sqft_per_box",
    "box_sq_ft": "sqft_per_box", "box_in_pis": "pcs_per_box", "box_in_pcs": "pcs_per_box",
    "kg": "package_weight_kg", "weight": "package_weight_kg", "net_weight": "package_weight_kg",
    "net_weight_kg": "package_weight_kg", "bag": "packaging_unit", "bags": "packaging_unit",
    "packaging_unit": "packaging_unit", "application": "usage_notes", "application_notes": "usage_notes",
    "classification": "chemical_classification", "moq": "minimum_purchase_quantity",
    "sr": "serial", "sr_no": "serial", "serial_number": "serial",
    "list_price": "mrp", "mrp_inr": "mrp", "new_price": "new_mrp", "old_mrp": "current_mrp",
    "image": "image", "photo": "image", "product_photo": "image", "picture": "image",
    "box_sqft": "sqft_per_box", "sq_ft_per_box": "sqft_per_box", "rate_per_sq_ft": "rate_per_sqft",
    "pcs_box": "pcs_per_box", "pcs_per_box": "pcs_per_box", "box_pieces": "pcs_per_box",
    "rate_unit": "price_unit", "gst": "tax_percent", "gst_percent": "tax_percent",
    # The percent symbol is removed in header normalization.
    "tax": "tax_percent", "uom": "unit", "dimensions_diagram": "dimension_image",
    "dimension_diagram": "dimension_image", "dimension_image": "dimension_image",
})
FLOOR_ALIASES = {
    "ground-floor": {"ground", "tiles", "ground_floor_tiles"},
    "first-floor": {"first", "sanitary", "bathroom", "sanitary_floor", "the_sanitary_bathroom"},
    "second-floor": {"second", "kitchen"},
    "third-floor": {"third", "furniture"},
}


def _check_scope(floor_id: str, operation: str) -> None:
    if floor_id not in FLOORS:
        raise ValueError("Select a supported department.")
    if operation not in OPERATIONS:
        raise ValueError("Select a supported catalogue operation.")


def _blank(value) -> bool:
    return value is None or isinstance(value, str) and not value.strip()


def _text(value, key: str) -> str:
    if isinstance(value, bool) or not isinstance(value, (str, int, float)):
        raise ValueError("Must be text.")
    value = str(value).strip()
    if len(value) > TEXT_LIMITS.get(key, 300) or "\x00" in value:
        raise ValueError("Text is too long or contains invalid characters.")
    return value


def _article(value, fmt: str) -> str:
    if _blank(value):
        raise ValueError("Article No. is required.")
    if isinstance(value, (float, int)) and not isinstance(value, bool):
        if not math.isfinite(value) or value != int(value) or value < 0 or value >= 10**15:
            raise ValueError("Numeric article is imprecise. Enter the full article as text.")
        # Excel custom zero masks are meaningful part numbers, not styling.
        width = len(fmt) if re.fullmatch(r"0{2,64}", fmt or "") else 0
        return str(int(value)).zfill(width)
    value = _text(value, "sku")
    if any(ord(character) < 32 for character in value):
        raise ValueError("Article No. contains invalid characters.")
    return value


_MUST_BUY_ARTICLE = re.compile(r"(?<![A-Z0-9])[A-Z0-9][A-Z0-9._+-]{1,39}(?![A-Z0-9])", re.I)


def _must_buy_articles(value, fmt: str) -> list[str]:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return [_article(value, fmt)]
    text = _text(value, "must_buy_skus")
    if text.casefold().strip(" -") in {"", "none", "n/a", "na", "not required", "no"}:
        return []
    codes = []
    for alternative in re.split(r"[/,;\n]+", text):
        if not alternative.strip():
            raise ValueError("Enter an article number for each Must Buy option.")
        # A descriptive phrase can precede the article. Require exactly one
        # code per alternative so a stray model number cannot become a link.
        tokens = [token.rstrip(".") for token in _MUST_BUY_ARTICLE.findall(alternative)
                  if any(character.isdigit() for character in token)]
        if len(tokens) != 1:
            raise ValueError("Enter one compatible article number per Must Buy option, separated by /.")
        codes.extend(tokens)
    return list(dict.fromkeys(codes))


_GROHE_ACCESSORY_CODE = re.compile(r"\b(?=[A-Z0-9]{8,10}\b)(?=[A-Z0-9]*\d)[A-Z0-9]+\b", re.I)


def _grohe_mrp_accessories(value, fmt: str) -> tuple[list[dict], list[str], str]:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return [{"label": "Concealed", "skus": [_article(value, fmt)]}], [], ""
    source = _text(value, "must_buy_skus")
    if source.casefold().strip(" -") in {"", "none", "n/a", "na", "not required", "no"}:
        return [], [], ""
    if _header(source) == "new" or source.casefold().startswith("note |"):
        return [], [], source

    # Two source cells repeat every label and contain two runs of article numbers.
    cleaned = re.sub(r"\bMust Must Buy Buy\b", "Must Buy", source, flags=re.I)
    cleaned = re.sub(r"\|\s*\|", "|", cleaned)
    cleaned = re.sub(r"\b(Concealed|Ceaserstone) \1\b", r"\1", cleaned, flags=re.I)
    notes = source if cleaned != source else ""
    groups, optional = [], []
    parts = re.split(r"\b(?:Must Buy\s*\|\s*|(?=Upgrades\s*\||For Extra outlet\b))", cleaned, flags=re.I)
    for part in filter(str.strip, parts):
        label, separator, content = part.strip().partition("|")
        if not separator:
            content = label
            label = "Must Buy" if cleaned.casefold().startswith("must buy") else "Concealed"
        codes = list(dict.fromkeys(_GROHE_ACCESSORY_CODE.findall(content)))
        if not codes:
            raise ValueError("Enter the exact article numbers for this Must Buy entry.")
        if label.strip().casefold() == "upgrades" or content.casefold().startswith("for extra outlet"):
            optional.extend(codes)
            notes = source
        else:
            groups.append({"label": label.strip(), "skus": codes})
            if _GROHE_ACCESSORY_CODE.sub("", content).strip(" /,;"):
                notes = source
    return groups, list(dict.fromkeys(optional)), notes


def _number(value, *, percent: bool = False) -> float:
    if isinstance(value, str):
        value = value.strip()
        if percent:
            value = value.removesuffix("%").strip()
        if not PRICE_NUMBER.fullmatch(value):
            raise ValueError("Enter a valid non-negative number.")
        value = re.sub(r"^(?:₹|Rs\.?|INR)\s*", "", value, flags=re.IGNORECASE).replace(",", "")
    elif isinstance(value, bool) or not isinstance(value, (int, float, Decimal)):
        raise ValueError("Enter a valid non-negative number.")
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError("Enter a valid non-negative number.")
    result = float(value)
    if not math.isfinite(result) or result < 0 or percent and result > 100:
        raise ValueError("Enter a number from 0 to 100." if percent else "Enter a valid non-negative number.")
    return result


def _identity(value: str) -> str:
    return " ".join(value.split()).casefold()


def _normalized_unit(value) -> str:
    units = {
        "piece": "piece", "pieces": "piece", "per_piece": "piece", "pcs": "piece", "tile": "piece",
        "box": "box", "per_box": "box", "sqft": "sqft", "sq_ft": "sqft", "square_foot": "sqft",
        "boxes": "box", "per_boxes": "box", "per_pieces": "piece",
        "per_sqft": "sqft", "per_sq_ft": "sqft", "per_square_foot": "sqft", "square_feet": "sqft",
        "bag": "bag", "bags": "bag", "per_bag": "bag", "per_bags": "bag", "per_pcs": "piece",
    }
    unit = units.get(_header(value))
    if unit is None:
        raise ValueError("Choose Piece, Box, Sqft or Bag.")
    return unit


def new_product_issues(fields: dict, floor_id: str, *, allow_unpriced: bool = False) -> list[str]:
    """Check fields required for a new SKU, including in an otherwise partial sync."""
    absent = [PRODUCT_COLUMNS[key] for key in ("name", "category") if not fields.get(key)]
    if not allow_unpriced and not {"price", "mrp"} & fields.keys():
        absent.append("Base Rate or MRP")
    if floor_id == "ground-floor":
        specs = fields.get("specs", {})
        unit = specs.get("price_unit")
        if not unit and not allow_unpriced:
            absent.append("Price Unit")
        if unit == "bag" and not specs.get("package_weight_kg"):
            absent.append("Package Weight")
        if unit == "box" or unit == "sqft" and {"pcs_per_box", "sqft_per_box"} & specs.keys():
            for key in ("pcs_per_box",) if unit == "box" else ("pcs_per_box", "sqft_per_box"):
                if not specs.get(key):
                    absent.append(TILE_COLUMNS[key])
    return [f"{label} is required for a new product." for label in absent]


def _parse_row(row: int, sheet: str, cells: list[tuple[str, str, object, str, str]], floor_id: str, operation: str,
               brand: str | None, *, grohe_mrp: bool = False) -> dict:
    output = {"row": row, "sheet": sheet, "sku": "", "fields": {}, "errors": [], "image_hashes": []}
    fields, errors = output["fields"], output["errors"]
    specs = {}
    for key, label, value, fmt, cell_type in cells:
        if _blank(value):
            if key == "must_buy_skus" and operation in {"add", "sync", "update"}:
                fields[key] = []
                if grohe_mrp:
                    fields["must_buy_groups"] = []
            continue
        if not key or key == "serial":
            continue
        if operation == "prices" and key not in {
            "sku", "name", "size", "finish", "department", "brand", "current_mrp", "new_mrp",
            "price", "rate_per_sqft", "price_unit", "package_weight_kg", "packaging_unit",
            "current_base_rate", "new_base_rate", "offer_rate",
        }:
            continue
        try:
            if cell_type in {"f", "e"}:
                raise ValueError("Paste a value in place of a formula or spreadsheet error.")
            if key == "must_buy_skus":
                if grohe_mrp:
                    groups, optional, notes = _grohe_mrp_accessories(value, fmt)
                    fields["must_buy_groups"] = groups
                    fields[key] = list(dict.fromkeys(sku for group in groups for sku in group["skus"]))
                    if optional:
                        specs["supplier_accessory_skus"] = optional
                    if notes:
                        specs["usage_notes"] = notes
                else:
                    fields[key] = _must_buy_articles(value, fmt)
            elif key == "sku":
                output["sku"] = _article(value, fmt)
            elif key == "department":
                accepted = {_header(floor_id), _header(FLOORS[floor_id]), *FLOOR_ALIASES[floor_id]}
                if _header(_text(value, key)) not in accepted:
                    raise ValueError("Does not match the selected department.")
            elif key == "brand":
                if brand and _identity(_text(value, key)) != _identity(brand):
                    raise ValueError("Does not match the selected brand.")
            elif operation == "prices" and key in {"current_mrp", "new_mrp", "current_base_rate"}:
                fields[key] = _number(value)
            elif operation == "images" and key not in {"name", "size", "finish", "image", "dimension_image",
                                                        "package_weight_kg", "packaging_unit"}:
                continue
            elif key in {"image", "dimension_image"}:
                raise ValueError("Insert the product picture as an embedded image and leave the cell text empty.")
            elif key in (TILE_COLUMNS.keys() | CHEMICAL_COLUMNS.keys()) and floor_id != "ground-floor" and key != "offer_rate":
                raise ValueError("This field is available on the Tiles template only.")
            elif key in {"current_mrp", "new_mrp"}:
                raise ValueError("Use a price update for this column.")
            elif key in NUMERIC_COLUMNS:
                if key == "tax_percent" and fmt.endswith("%") and isinstance(value, (int, float)) and not isinstance(value, bool):
                    value *= 100
                if key == "package_weight_kg" and isinstance(value, str):
                    value = re.sub(r"\s*kgs?\s*$", "", value, flags=re.I)
                if key in {"price", "new_base_rate", "rate_per_sqft", "offer_rate"} and isinstance(value, str):
                    amount = re.fullmatch(r"(.*?\d)\s*(?:per\s*|/\s*)?(pcs|pieces?|sq\.?\s*ft\.?|square feet|boxes|box|bags?)",
                                          value.strip(), re.I)
                    if amount:
                        value = amount[1]
                        specs.setdefault("price_unit", _normalized_unit(amount[2]))
                if key == "price" and (unit := _unit_in_header(label)):
                    specs.setdefault("price_unit", unit)
                number = _number(value, percent=key == "tax_percent")
                if key == "package_weight_kg" and number <= 0:
                    raise ValueError("Enter a package weight greater than zero.")
                if key == "minimum_purchase_quantity" and (number <= 0 or not number.is_integer()):
                    raise ValueError("Enter a positive whole quantity.")
                if key == "sqft_per_box" and number <= 0:
                    raise ValueError("Enter coverage greater than zero.")
                (specs if key in SPEC_FIELDS else fields)[key] = int(number) if key == "minimum_purchase_quantity" else number
            elif key == "price_unit":
                specs[key] = _normalized_unit(value)
            elif key == "packaging_unit" and (
                _header(label) in {"bag", "bags"} and not isinstance(value, str)
            ):
                specs[key] = "Bag"
            elif key == "product_type":
                specs[key] = _header(_text(value, key))
            elif key == "pcs_per_box":
                number = _number(value)
                if number <= 0 or not number.is_integer():
                    raise ValueError("Enter a positive whole number.")
                specs[key] = str(int(number))
            elif key in {"accessory_skus", "concealed_skus"}:
                fields[key] = [_article(item, "") for item in re.split(r"[,;\n]", _text(value, key)) if item.strip()]
            elif key == "availability":
                statuses = {"in_stock": "In Stock", "on_order": "On Order", "unavailable": "Unavailable"}
                if floor_id == "first-floor" and (brand or "").casefold() == "grohe":
                    statuses["discontinued"] = "Discontinued"
                status = statuses.get(_header(value))
                if status is None:
                    raise ValueError("Choose " + ", ".join(statuses.values()) + ".")
                specs[key] = status
            else:
                (specs if key in SPEC_FIELDS else fields)[key] = _text(value, key)
        except (ValueError, OverflowError) as exc:
            errors.append(f"{label}: {exc}")
    if "rate_per_sqft" in specs:
        specs.setdefault("price_unit", "sqft")
    if "offer_rate" in specs and "price" not in fields and "mrp" in fields and not specs.get("package_weight_kg"):
        # Older BuildCon templates named the only sale-price column Offer Price.
        fields["price"] = specs.pop("offer_rate")
    if specs:
        fields["specs"] = specs
    return output


def _unit_in_header(label: str) -> str | None:
    words = _header(label)
    for suffix, unit in (("sqft", "sqft"), ("sq_ft", "sqft"), ("piece", "piece"), ("pcs", "piece"),
                         ("box", "box"), ("bag", "bag")):
        if words.endswith("_" + suffix):
            return unit
    return None


def _column_mapping(headers, operation: str, overrides: dict) -> list[tuple[str, str]]:
    pairs = []
    for raw in headers:
        label = str(raw).strip()[:200] if raw is not None else ""
        normalized = _header(label)
        key = overrides.get(normalized, ALIASES.get(normalized, ""))
        if operation == "prices" and key == "mrp":
            key = "new_mrp"
        if operation == "prices" and key == "offer_rate" and normalized == "offer_price" and normalized not in overrides:
            key = ""
        pairs.append((key, label))
    if not any(key == "name" for key, _ in pairs):
        pairs = [("name" if key == "description" else key, label) for key, label in pairs]
    return pairs


def _detect_headers(records, operation: str, overrides: dict, header_row: int | None):
    candidates = list(islice(records, max(50, header_row or 0)))
    if not candidates:
        return None
    scored = []
    for index, record in enumerate(candidates):
        mapping = _column_mapping((value for value, _, _ in record), operation, overrides)
        keys = {key for key, _ in mapping if key and key != "serial"}
        score = len(keys) if keys & {"sku", "name"} and len(keys) > 1 else 0
        if index + 1 == header_row:
            return index + 1, mapping, chain(candidates[index + 1:], records), bool(score)
        scored.append((score, -index, mapping))
    score, negative_index, mapping = max(scored)
    if not score:
        # Give the employee actual headings to map even when the auto-detection had no match.
        for index, record in enumerate(candidates):
            if sum(isinstance(value, str) and bool(value.strip()) for value, _, _ in record) >= 2:
                return index + 1, _column_mapping((value for value, _, _ in record), operation, overrides), chain(candidates[index + 1:], records), False
        return None
    index = -negative_index
    return index + 1, mapping, chain(candidates[index + 1:], records), True


def _package_product(fields: dict, *, bag_column: bool) -> None:
    specs = fields.get("specs") or {}
    if specs.get("package_weight_kg") and (bag_column or _header(specs.get("packaging_unit")) in {"bag", "bags"}):
        specs.setdefault("price_unit", "bag")
        specs.setdefault("packaging_unit", "Bag")
    if specs.get("price_unit") != "bag" and specs.get("product_type") != "tiles_chemicals":
        return
    fields["specs"] = specs
    specs["product_type"] = "tiles_chemicals"
    specs.setdefault("price_unit", "bag")
    specs.setdefault("packaging_unit", "Bag")
    fields.setdefault("category", "TILES CHEMICALS")
    if name := fields.get("name"):
        classification = re.search(r"\(([^()]+)\)", name)
        if classification:
            specs.setdefault("chemical_classification", classification[1])
        display = re.sub(r"\s*\b\d+(?:\.\d+)?\s*kgs?\b", "", name, count=1, flags=re.I)
        display = re.sub(r"\s+\d+(?:\.\d+)?\s*MT\s+TRUCK\s*LOAD\s*$", "", display, flags=re.I)
        fields["name"] = display.strip()
        fields.setdefault("description", name)
    if weight := specs.get("package_weight_kg"):
        fields.setdefault("variant_label", f"{weight:g} kg · {specs['packaging_unit']}")


def _complete_supplier_row(row: dict, floor_id: str, operation: str, brand: str | None, price_unit: str | None,
                           *, bag_column: bool, flex: bool) -> None:
    from .adapters.tile_catalog_2026 import tile_internal_sku

    fields = row["fields"]
    specs = fields.get("specs", {})
    if price_unit and floor_id == "ground-floor" and not specs.get("price_unit"):
        fields.setdefault("specs", specs)["price_unit"] = price_unit
    if floor_id == "ground-floor":
        _package_product(fields, bag_column=bag_column)
    specs = fields.get("specs", {})
    if operation != "prices" and "offer_rate" in specs and "price" not in fields and "mrp" not in fields:
        fields["price"] = specs["offer_rate"]
    if floor_id == "ground-floor" and specs.get("price_unit") == "sqft" and "price" in fields:
        specs.setdefault("rate_per_sqft", fields["price"])
    if (flex or not row["sku"]) and floor_id == "ground-floor" and operation in {"add", "sync"} and fields.get("name") and "category" not in fields:
        fields["category"] = "Tiles"
        row["derived_category"] = True
    if operation == "prices":
        base_rate = fields.get("new_base_rate", fields.get("price", specs.get("rate_per_sqft")))
        if base_rate is not None:
            row["source_base_rate"] = base_rate
        if "offer_rate" in specs:
            row["source_offer_rate"] = specs["offer_rate"]
        fields.pop("price", None)
        fields.pop("new_base_rate", None)
    if not row["sku"] and floor_id == "first-floor" and (brand or "").casefold() == "grohe":
        row["errors"].append("Enter the verified Grohe article number.")
    elif not row["sku"] and fields.get("name"):
        name = fields["name"]
        size = fields.get("size") or ""
        finish = fields.get("finish") or ""
        if specs.get("price_unit") == "bag" and (weight := specs.get("package_weight_kg")):
            weight_key = f"{weight:g}".replace(".", "P")
            size = f"{weight_key}KG-{specs.get('packaging_unit', '')}"
        row["sku"] = tile_internal_sku(brand or "", name, size, finish)
        row["supplier_identity"] = {"name": name, "size": fields.get("size"), "finish": finish, "specs": specs}
    if (floor_id == "ground-floor" and fields.get("name") and operation in {"add", "sync", "update"}
            and (flex or row.get("supplier_identity") or specs.get("price_unit") == "bag")):
        row["group_supplier_variant"] = True
    if operation == "prices" and not row.get("supplier_identity"):
        for key in ("name", "size", "finish"):
            fields.pop(key, None)
    if not row["sku"]:
        row["errors"].append("Identify the product using its name or catalogue article number.")
    if "price" in fields and floor_id == "ground-floor" and not specs.get("price_unit"):
        row["errors"].append("Set or map the supplier's pricing unit before importing this rate.")
    if operation == "add" and not row.get("supplier_identity"):
        row["errors"].extend(new_product_issues(fields, floor_id))


def _add_continuation(previous: dict, text: str) -> None:
    fields = previous["fields"]
    specs = fields.setdefault("specs", {})
    spec_notes = "\n".join(filter(None, (specs.get("usage_notes"), text)))
    description = "\n".join(filter(None, (fields.get("description"), text)))
    if len(spec_notes) > 4_000 or len(description) > 4_000:
        previous["errors"].append("Product description exceeds the import limit.")
        return
    specs["usage_notes"] = spec_notes
    fields["description"] = description
    minimum = re.search(r"\b(?:MINIMUM|MIN\.?)\s+(\d+)\s+BAGS?\b", text, flags=re.I)
    if minimum and specs.get("price_unit") == "bag":
        specs.setdefault("minimum_purchase_quantity", int(minimum[1]))


def _tabular_rows(records, sheet: str, floor_id: str, operation: str, brand: str | None, *,
                  overrides: dict | None = None, price_unit: str | None = None, header_row: int | None = None,
                  merged_names: dict | None = None, image_cells: set | None = None,
                  grohe_mrp: bool = False) -> tuple[list[dict], list[tuple[int | None, str]], dict] | None:
    found = _detect_headers(iter(records), operation, overrides or {}, header_row)
    if not found:
        return None
    start, mapping, records, recognized = found
    keys = {key for key, _ in mapping}
    conflicts = {key for key, count in Counter(key for key, _ in mapping if key).items() if count > 1}
    review = {"sheet": sheet, "row": start, "recognized": recognized and not conflicts,
              "columns": [{"label": label, "field": key or ""} for key, label in mapping if label]}
    rows = []
    if not recognized:
        return rows, [], review
    bag_column = any(_header(label) in {"bags", "bag"} for key, label in mapping if key == "packaging_unit")
    use_bag_image = bag_column and "image" not in keys
    images = [(index, "dimension" if key == "dimension_image" else "hero") for index, (key, label) in enumerate(mapping)
              if key in {"image", "dimension_image"} or use_bag_image and _header(label) in {"bag", "bags"}]
    previous = None
    for row_number, record in enumerate(records, start=start + 1):
        cells = []
        for index, (value, fmt, cell_type) in enumerate(record[:len(mapping)]):
            key, label = mapping[index]
            if key in {"image", "dimension_image"} and image_cells and (row_number, index + 1) in image_cells:
                value = None
            cells.append((key, label, value, fmt, cell_type))
        useful = {key for key, _, value, _, _ in cells if key and not _blank(value)}
        if not useful:
            continue
        if grohe_mrp and useful == {"serial"} and any(key == "serial" and _header(value) == "total"
                                                       for key, _, value, _, _ in cells):
            continue
        if (previous and useful <= {"name", "description", "usage_notes"}
                and operation in {"add", "update", "sync"}):
            continuation = next((value for key, _, value, _, _ in cells
                                 if key in useful and isinstance(value, str) and value.strip()), None)
            if continuation and re.match(r"\s*(?:\(|for\b|suitable\b|application\b|minimum\b|usage\b)", continuation, re.I):
                _add_continuation(previous, continuation.strip())
                continue
        if len(rows) >= MAX_ROWS:
            raise ValueError("Catalogue row limit exceeded. Split the source file.")
        if merged_names and useful & {"serial", "size", "finish", "price", "rate_per_sqft", "new_mrp", "mrp", "package_weight_kg"}:
            for index, (key, label, value, fmt, cell_type) in enumerate(cells):
                if key in {"name", "brand", "category"} and _blank(value):
                    reference = merged_names.get(index + 1, ())
                    if carried := next((item for lower, upper, item in reference if lower <= row_number <= upper), None):
                        cells[index] = (key, label, *carried)
        row = _parse_row(row_number, sheet, cells, floor_id, operation, brand, grohe_mrp=grohe_mrp)
        if grohe_mrp and operation in {"add", "sync", "update"}:
            row["fields"].setdefault("category", sheet.strip())
            row["reviewed_source"] = "grohe_mrp_2026_27"
        if conflicts:
            row["errors"].append("Map each catalogue field to a single source column.")
        _complete_supplier_row(row, floor_id, operation, brand, price_unit, bag_column=bag_column, flex="sku" not in keys)
        rows.append(row)
        previous = row if row["fields"].get("name") else None
    if not images and "dimension_image" not in keys:
        images = [(None, "hero")]
    return rows, images, review


def _stage_image(result: CatalogueExtraction, row: dict, url: str, *, role: str = "hero", image_bytes: list[int]) -> str | None:
    from PIL import Image, UnidentifiedImageError
    from .image_extractor import classify_quality

    try:
        header, encoded = url.split(",", 1)
        if not re.fullmatch(r"data:image/(?:png|jpe?g|webp);base64", header, re.IGNORECASE):
            raise ValueError("Image must be PNG, JPEG or WebP.")
        if len(encoded) > 4 * math.ceil(MAX_IMAGE_BYTES / 3):
            raise ValueError("Image exceeds the 12 MiB limit.")
        data = base64.b64decode(encoded, validate=True)
        if not data or len(data) > MAX_IMAGE_BYTES:
            raise ValueError("Image is empty or exceeds the 12 MiB limit.")
        with Image.open(io.BytesIO(data)) as image:
            if image.format not in {"PNG", "JPEG", "WEBP"}:
                raise ValueError("Image is not PNG, JPEG or WebP.")
            media_type = Image.MIME[image.format]
            width, height = image.size
            image.verify()
    except (ValueError, binascii.Error, UnidentifiedImageError, Image.DecompressionBombError, OSError, SyntaxError) as exc:
        row["errors"].append(f"Invalid embedded image ({type(exc).__name__}).")
        return None
    digest = hashlib.sha256(data).hexdigest()
    if digest not in result.images:
        image_bytes[0] += len(data)
        if image_bytes[0] > MAX_TOTAL_IMAGE_BYTES:
            raise ValueError("Decoded images exceed the import limit. Split the workbook into smaller files.")
        result.images[digest] = SourceImage(data, media_type, width, height, classify_quality(max(width, height), "raster"))
    if digest not in row["image_hashes"]:
        row["image_hashes"].append(digest)
    elif role == "dimension":
        row["errors"].append("The same image is marked as both a product photo and a dimension diagram.")
        return None
    if role == "dimension":
        row.setdefault("image_roles", {})[digest] = role
    return digest


def _mixed_tiles_workbook(data, worksheet, *, brand, operation, include_images):
    from .adapters.tile_catalog_2026 import CATEGORY, RATE_RE, tile_internal_sku
    from .image_extractor import extract_images_from_xlsx_ex

    if not brand or operation == "prices":
        raise ValueError("Select one workbook brand for a product import. Price-only updates require catalogue article numbers.")
    brand_key = _header(brand).replace("_", "")
    source_brand = MIXED_TILE_BRAND_LABELS.get(brand_key, brand_key)
    result = CatalogueExtraction()
    for number, (serial, name, _, size, rate, company) in enumerate(worksheet.values, 1):
        if number == 1 or all(_blank(value) for value in (serial, name, size, rate, company)):
            continue
        if _blank(company):
            raise ValueError(f"{worksheet.title} row {number} has no company name.")
        if _header(company).replace("_", "") != source_brand:
            continue
        if len(result.rows) >= MAX_ROWS:
            raise ValueError("Catalogue row limit exceeded. Split the source file.")
        row = {"sku": "", "row": number, "sheet": worksheet.title, "fields": {}, "errors": [], "image_hashes": []}
        try:
            name, size = _text(name, "name"), _text(size, "size")
            if not serial or not name or not size:
                raise ValueError("Source serial, product name and size are required.")
            row["sku"] = tile_internal_sku(brand, name, size)
            row["legacy_identity"] = {"name": name, "size": size}
            if operation != "images":
                money = RATE_RE.fullmatch(str(rate))
                if not money or money[2].upper() not in {"PCS", "SQFT"}:
                    raise ValueError("Enter the supplier rate with its explicit PCS or SQFT unit.")
                amount = _number(money[1])
                unit = "piece" if money[2].upper() == "PCS" else "sqft"
                specs = {"price_unit": unit}
                if unit == "sqft":
                    specs["rate_per_sqft"] = amount
                row["fields"] = {"name": name, "category": CATEGORY, "size": size,
                                 "mrp": amount, "price": amount, "specs": specs}
        except ValueError as exc:
            row["errors"].append(str(exc))
        result.rows.append(row)
    if not result.rows:
        raise ValueError(f"No rows for {brand!r} in the selected supplier worksheet.")
    if include_images:
        anchors = defaultdict(list)
        invalid = set()
        for _, row_number, _, image in extract_images_from_xlsx_ex(
            data, optimize=False, selected_sheet=worksheet.title, selected_rows={row["row"] for row in result.rows},
            selected_column=2, invalid_rows=invalid,
        ):
            anchors[row_number].append(image.data_url)
        total = [0]
        for row in result.rows:
            photos = anchors[row["row"]]
            if len(photos) == 1 and row["row"] not in invalid:
                _stage_image(result, row, photos[0], image_bytes=total)
            else:
                row["errors"].append("Expected one image anchored to this source row.")
    return result


def _reviewed_workbook(path, data, *, floor_id, brand, operation, worksheet, headers, include_images):
    """Use the reviewed supplier worksheet shapes for article-less imports."""
    recognized = _identity(brand or "")
    if recognized == "biana" and floor_id == "first-floor" and worksheet == "Table 1" and headers == (
        "SR.", None, "IMAGES", "SIZE", None, None,
    ):
        from .biana_source import extract_rows

        records = extract_rows(path)
        source = "biana"
    elif operation != "prices" and (recognized, headers) in (
        ("mcm", (*REVIEWED_TILE_HEADERS, "RATE SQFT")), ("granoland", (*REVIEWED_TILE_HEADERS, "RATE")),
    ):
        if floor_id != "ground-floor":
            raise ValueError(f"This {recognized.upper()} sheet belongs to Ground Floor Tiles.")
        if operation == "prices":
            raise ValueError(f"This {recognized.upper()} sheet has no supplier article numbers. Export a price workbook for a price-only update.")
        from .adapters.tile_catalog_2026 import GranolandAdapter, MCMAdapter

        adapter = MCMAdapter() if recognized == "mcm" else GranolandAdapter()
        extracted, report = adapter.extract(data, path.name, sheet=worksheet, include_images=include_images)
        if not extracted or report.warnings:
            raise ValueError(f"The selected {recognized.upper()} worksheet could not be mapped reliably.")
        records = [{**item.to_public(), "variant": item.variant, "specs": item.specs} for item in extracted]
        source = recognized
    else:
        return None

    result = CatalogueExtraction()
    total = [0]
    for item in records:
        sku = item["sku"]
        specs = item["specs"]
        pending = source == "granoland" and specs.get("needs_pricing") and specs.get("source_rate", "").upper() == "85P"
        row = {"sku": sku, "row": specs["source_row"], "sheet": worksheet,
               "fields": {}, "errors": [], "image_hashes": []}
        if operation == "prices":
            row["fields"]["new_mrp"] = item["mrp"]
        elif operation != "images":
            row["fields"] = {
                key: item[key] for key in ("name", "category", "size", "dimensions", "description", "family_key",
                    "family_name", "finish", "finish_code", "collection", "mrp")
                if item.get(key) not in (None, MISSING, "")
            }
            if item.get("variant") not in (None, MISSING, ""):
                row["fields"]["variant_label"] = item["variant"]
            if source in {"mcm", "granoland"}:
                if not pending and (specs.get("needs_pricing") or not specs.get("source_rate")
                                    or source == "granoland" and specs.get("price_unit") != "sqft"):
                    row["errors"].append("A valid supplier rate is required.")
                row["fields"]["specs"] = {key: specs[key] for key in (
                    "price_unit", "pcs_per_box", "sqft_per_box",
                ) if specs.get(key)}
                try:
                    for key in ("pcs_per_box", "sqft_per_box"):
                        if key in row["fields"]["specs"]:
                            value = _number(row["fields"]["specs"][key])
                            if not value or key == "pcs_per_box" and not value.is_integer():
                                raise ValueError("Packaging measurements must be positive.")
                            row["fields"]["specs"][key] = str(int(value)) if key == "pcs_per_box" else value
                except ValueError:
                    row["errors"].append("Invalid pieces or square feet per box.")
                if source == "granoland":
                    row["reviewed_source"] = source
                    row["fields"].update(price=item["dealer_price"], price_status="unspecified" if pending else "known")
                    row["fields"]["specs"].update({key: specs[key] for key in (
                        "source_row", "source_serial", "source_rate", "price_unit", "needs_pricing",
                    )})
                    if pending:
                        result.warnings.append(f"Confirm the 85P pricing unit for {item['name']} (serial {specs['source_serial']}) before quoting.")
                    if not all(row["fields"]["specs"].get(key) for key in ("pcs_per_box", "sqft_per_box")):
                        row["errors"].append("Pieces and square feet per box are required for GRANOLAND.")
        if source in {"mcm", "granoland"}:
            if not specs.get("source_serial"):
                row["errors"].append(f"The {source.upper()} source serial is required for reviewed identity matching.")
            row["legacy_identity"] = {key: item.get(key) for key in ("name", "size", "finish")}
        if operation == "add":
            row["errors"].extend(new_product_issues(row["fields"], floor_id, allow_unpriced=pending))
        if include_images and operation != "prices":
            if source == "granoland" and len(item["images"]) != 1:
                row["errors"].append("Expected one image anchored to this source row.")
            for url in item.get("images") or []:
                _stage_image(result, row, url, image_bytes=total)
        result.rows.append(row)
    return result


def _worksheet_metadata(worksheet, rich_image_paths: dict[str, str]) -> tuple[dict, set[tuple[int, int]]]:
    from openpyxl.utils.cell import coordinate_to_tuple, range_boundaries
    from xml.etree.ElementTree import iterparse

    # The streaming reader leaves merged children empty and reports native
    # in-cell pictures as spreadsheet errors instead of exposing their metadata.
    ranges = []
    image_cells = set()
    with worksheet._get_source() as source:
        for _, element in iterparse(source, events=("end",)):
            if element.tag.endswith("}mergeCell") and element.get("ref"):
                left, top, right, bottom = range_boundaries(element.get("ref"))
                if left == right and top < bottom:
                    ranges.append((left, top, bottom))
            elif element.tag.endswith("}c") and element.get("vm") in rich_image_paths and element.get("r"):
                image_cells.add(coordinate_to_tuple(element.get("r")))
            element.clear()
    return {(column, top): bottom for column, top, bottom in ranges}, image_cells


def _xlsx(path: Path, floor_id: str, operation: str, brand: str | None, sheet: str | None, include_images: bool,
          overrides: dict, price_unit: str | None, header_row: int | None) -> CatalogueExtraction:
    from openpyxl import load_workbook

    from .image_extractor import read_xlsx_rich_image_paths

    data = path.read_bytes()
    validate_source(data, path.name)
    with ZipFile(io.BytesIO(data)) as archive:
        rich_image_paths = read_xlsx_rich_image_paths(archive)
    result = CatalogueExtraction()
    targets = []
    try:
        with path.open("rb") as source:
            workbook = load_workbook(source, read_only=True, keep_links=False)
            try:
                if sheet and sheet not in workbook.sheetnames:
                    raise ValueError(f"Worksheet {sheet!r} was not found.")
                default = "Price Updates" if operation == "prices" else "Products"
                worksheets = [workbook[sheet]] if sheet else [
                    ws for ws in workbook.worksheets if ws.sheet_state == "visible"
                    and ws.title != "Instructions" and not (ws.title == "Product Photos" and default in workbook.sheetnames)
                ]
                for worksheet in worksheets:
                    first_row, second_row = (list(islice(worksheet.values, 2)) + [(), ()])[:2]
                    headers = tuple(first_row)
                    grohe_mrp = (
                        floor_id == "first-floor" and (brand or "").casefold() == "grohe"
                        and header_row in {None, 2} and bool(headers)
                        and _header(headers[0]) == _header(worksheet.title)
                        and tuple(_header(value) for value in second_row[:7]) == GROHE_MRP_HEADERS
                    )
                    worksheet_overrides = overrides
                    if grohe_mrp:
                        # This supplier workbook places the photos in column E
                        # and the descriptions in column F, reversing their labels.
                        worksheet_overrides = {"product_discription": "image", "product_image": "name", **overrides}
                    if not overrides and not header_row:
                        if floor_id == "ground-floor" and operation != "prices" and headers == MIXED_TILE_HEADERS:
                            extracted = _mixed_tiles_workbook(data, worksheet, brand=brand, operation=operation,
                                                              include_images=include_images)
                        else:
                            extracted = _reviewed_workbook(path, data, floor_id=floor_id, brand=brand, operation=operation,
                                worksheet=worksheet.title, headers=headers, include_images=include_images)
                        if extracted is not None:
                            result.rows.extend(extracted.rows)
                            result.images.update(extracted.images)
                            result.warnings.extend(extracted.warnings)
                            continue
                    merges, image_cells = _worksheet_metadata(worksheet, rich_image_paths)
                    merged_values = defaultdict(list)

                    def records():
                        for number, record in enumerate(worksheet.iter_rows(), 1):
                            output = tuple((cell.value, cell.number_format, cell.data_type) for cell in record)
                            for column, value in enumerate(output, 1):
                                if bottom := merges.get((column, number)):
                                    merged_values[column].append((number + 1, bottom, value))
                            yield output

                    parsed = _tabular_rows(records(), worksheet.title, floor_id, operation, brand, overrides=worksheet_overrides,
                                           price_unit=price_unit, header_row=header_row, merged_names=merged_values,
                                           image_cells=image_cells, grohe_mrp=grohe_mrp)
                    if parsed is None:
                        continue
                    rows, images, review = parsed
                    if not rows and not review["recognized"] and len(worksheets) > 1:
                        result.warnings.append(f"{worksheet.title}: no catalogue headers detected. Review its column mapping to include it.")
                    result.mappings.append(review)
                    result.rows.extend(rows)
                    if len(result.rows) > MAX_ROWS:
                        raise ValueError("Catalogue row limit exceeded. Split the source file.")
                    if rows and include_images and operation != "prices" and images:
                        targets.append((worksheet.title, rows, images))
            finally:
                workbook.close()
    except (KeyError, OSError, TypeError) as exc:
        raise ValueError("This workbook could not be read.") from exc
    if len(result.rows) > MAX_ROWS:
        raise ValueError("Catalogue row limit exceeded. Split the source file.")
    if not result.rows and not result.mappings:
        raise ValueError("Could not detect catalogue headings. Choose a sheet with column names for the products.")
    total = [sum(len(image.data) for image in result.images.values())]
    if total[0] > MAX_TOTAL_IMAGE_BYTES:
        raise ValueError("Decoded images exceed the import limit. Split the workbook into smaller files.")
    for title, rows, images in targets:
        _attach_workbook_images(data, result, title, rows, images, total, rich_image_paths=rich_image_paths)
    return result


def _attach_workbook_images(data, result, sheet, rows, columns, total, *, rich_image_paths) -> None:
    from .image_extractor import extract_images_from_xlsx_ex

    targets = {row["row"]: row for row in rows}
    invalid: set[int] = set()
    by_role = {}
    role_by_column = dict(columns)
    exact_column = columns[0][0] if len(columns) == 1 else None
    for _, row_number, column, image in extract_images_from_xlsx_ex(
        data, selected_sheet=sheet, selected_rows=set(targets), selected_column=exact_column, invalid_rows=invalid,
        rich_image_paths=rich_image_paths,
    ):
        role = role_by_column.get(column, role_by_column.get(None))
        if role is None:
            continue
        row = targets[row_number]
        previous = by_role.get((row_number, role))
        if previous is not None:
            _, encoded = image.data_url.split(",", 1)
            if hashlib.sha256(base64.b64decode(encoded)).hexdigest() != previous:
                row["errors"].append("Multiple different images have the same role on this row. Keep one exact image per role.")
        else:
            digest = _stage_image(result, row, image.data_url, role=role, image_bytes=total)
            if digest:
                by_role[row_number, role] = digest
    for row_number in invalid:
        targets[row_number]["errors"].append("The embedded image could not be decoded.")


def _csv(path: Path, floor_id: str, operation: str, brand: str | None, overrides: dict,
         price_unit: str | None, header_row: int | None) -> CatalogueExtraction:
    try:
        with path.open(encoding="utf-8-sig", newline="") as handle:
            def records():
                for row in csv.reader(handle, strict=True):
                    if len(row) > MAX_WORKSHEET_COLUMNS:
                        raise ValueError("CSV contains too many columns.")
                    yield tuple((value, "", "s") for value in row)
            parsed = _tabular_rows(records(), "CSV", floor_id, operation, brand,
                                   overrides=overrides, price_unit=price_unit, header_row=header_row)
    except (UnicodeError, csv.Error) as exc:
        raise ValueError("Use a valid, comma-separated UTF-8 CSV file.") from exc
    if not parsed:
        raise ValueError("Could not detect catalogue headings in this CSV.")
    rows, _, review = parsed
    return CatalogueExtraction(rows=rows, mappings=[review])


def _select_pdf_pages(document, physical_pages: tuple[int, int] | None, printed_pages: tuple[int, int] | None) -> list[int]:
    if not physical_pages and not printed_pages:
        return list(range(len(document)))
    start, end = physical_pages or printed_pages
    minimum = 1 if physical_pages else 0
    if start < minimum or end < start or end - start + 1 > MAX_PDF_PAGES:
        raise ValueError("Enter a valid inclusive PDF page range.")
    if physical_pages:
        if end > len(document):
            raise ValueError("The requested physical PDF pages do not exist.")
        return list(range(start - 1, end))
    wanted = set(range(start, end + 1))
    by_number: dict[int, list[int]] = {}
    labels = bool(document.get_page_labels())
    for index, page in enumerate(document):
        if labels:
            candidates = [page.get_label()]
        else:
            rectangle = page.rect
            clip = (rectangle.x0, rectangle.y0 + rectangle.height * 0.9, rectangle.x1, rectangle.y1)
            candidates = page.get_text(clip=clip).splitlines()
        numbers = {int(match[1]) for value in candidates if (match := PRINTED_NUMBER.fullmatch(value.strip()))}
        if len(numbers) == 1:
            number = numbers.pop()
            if number in wanted:
                by_number.setdefault(number, []).append(index)
    selected = [by_number.get(number, []) for number in range(start, end + 1)]
    if any(len(matches) != 1 for matches in selected):
        raise ValueError("The printed PDF range could not be mapped uniquely. Supply the confirmed physical PDF page indexes.")
    return [matches[0] for matches in selected]


def _plain_pdf_prices(document) -> list[tuple[int, str, float]]:
    rows = []
    for page in document:
        in_price_table = False
        for line in page.get_text("text", sort=True).splitlines():
            line = line.strip()
            if re.fullmatch(r"(?:ARTICLE(?:\s+(?:NO\.?|NUMBER))?|SKU|PRODUCT CODE)\s+(?:NEW\s+)?(?:MRP|LIST PRICE)(?:\s+\(?(?:INR|₹)\)?)?", line, re.IGNORECASE):
                in_price_table = True
                continue
            if not in_price_table or not line:
                continue
            match = PDF_PRICE.fullmatch(line)
            if match is None or not PRICE_NUMBER.fullmatch(match["price"]):
                in_price_table = False
                continue
            rows.append((page.number, match["sku"], _number(match["price"])))
    return rows


def _reviewed_grohe_pdf(path: Path, floor_id: str, operation: str, brand: str | None,
                        physical_pages, printed_pages, include_images: bool) -> CatalogueExtraction | None:
    """Reuse the verified per-card map for the original two-up ceramics section."""
    if (brand or "").casefold() != "grohe" or floor_id != "first-floor" or not (printed_pages or physical_pages):
        return None
    from .grohe_ceramics import extract_images, load_manifest

    manifest = load_manifest()
    with path.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != manifest["pdf_sha256"]:
            return None
    key = "printed_page" if printed_pages else "pdf_page"
    reviewed_start, reviewed_end = (
        manifest["printed_page_range"] if printed_pages else
        (min(row[key] for row in manifest["products"]), max(row[key] for row in manifest["products"]))
    )
    start, end = printed_pages or physical_pages
    if not reviewed_start <= start <= end <= reviewed_end:
        raise ValueError(
            f"The reviewed GROHE section covers {reviewed_start}–{reviewed_end} in this page numbering. "
            "Select a range fully inside the reviewed section or supply a verified worksheet for the other pages."
        )
    chosen = [row for row in manifest["products"] if start <= row[key] <= end]
    if not chosen:
        raise ValueError("No priced GROHE product cards exist in the selected range.")
    assets = extract_images(path.read_bytes(), {**manifest, "products": chosen}) if include_images and operation != "prices" else {}
    result = CatalogueExtraction()
    total = [0]
    for card in chosen:
        fields = {}
        if operation == "prices":
            fields["new_mrp"] = card["mrp"]
        elif operation != "images":
            fields = {key: card[key] for key in ("name", "category", "series", "mrp", "finish", "colour", "dimensions")
                      if card.get(key)}
            fields.update(
                subcategory=card["product_type"],
                description="\n".join((card["name"], *card.get("notes", []))),
                family_key=f"grohe:ceramics:{card['sku'].lower()}",
                family_name=card["name"],
                specs={"source_page": card["pdf_page"], "printed_source_page": card["printed_page"],
                       "source_article": card["article_label"]},
            )
            if card.get("dimensions"):
                fields["size"] = card["dimensions"]
            if card.get("finish"):
                fields["variant_label"] = card["finish"]
            if card.get("seat_cover_sku"):
                fields["specs"]["grohe_seat_cover_sku"] = card["seat_cover_sku"]
        row = {"row": card["printed_page"], "sheet": f"PDF page {card['pdf_page']}", "sku": card["sku"],
               "fields": fields, "errors": [], "image_hashes": []}
        if assets:
            image, mime = assets[card["image_xref"]]
            _stage_image(result, row, f"data:{mime};base64,{base64.b64encode(image).decode('ascii')}", image_bytes=total)
        result.rows.append(row)
    return result


def _pdf(path: Path, floor_id: str, operation: str, brand: str | None, physical_pages, printed_pages, include_images: bool) -> CatalogueExtraction:
    import fitz
    from .adapters import get_adapter

    reviewed = _reviewed_grohe_pdf(path, floor_id, operation, brand, physical_pages, printed_pages, include_images)
    if reviewed is not None:
        return reviewed
    try:
        with fitz.open(path) as original:
            if original.needs_pass or not original.is_pdf or len(original) > MAX_PDF_PAGES:
                raise ValueError("PDF is encrypted, invalid or exceeds the page limit.")
            page_indexes = _select_pdf_pages(original, physical_pages, printed_pages)
            with fitz.open() as selected:
                for index in page_indexes:
                    selected.insert_pdf(original, from_page=index, to_page=index, links=False, annots=False, widgets=False)
                simple = _plain_pdf_prices(selected) if operation == "prices" else []
                if simple:
                    rows = [
                        _parse_row(page_indexes[index] + 1, "PDF", [
                            ("sku", "Article No.", sku, "", "s"), ("new_mrp", "New MRP", price, "", "n"),
                        ], floor_id, operation, brand)
                        for index, sku, price in simple
                    ]
                    return CatalogueExtraction(rows=rows)
                if not any(page.get_text().strip() for page in selected):
                    raise ValueError("Selected PDF pages have no text. Upload a verified text extraction or workbook.")
                data = selected.tobytes(garbage=4, deflate=True)
    except (RuntimeError, OSError) as exc:
        raise ValueError("This PDF could not be read.") from exc

    adapter = get_adapter(brand or "")
    if ".pdf" not in adapter.supported_extensions:
        raise ValueError("This PDF layout has no verified supplier parser. Supply a workbook or UTF-8 CSV with confirmed article numbers.")
    validate_source(data, path.name)
    extracted, report = adapter.extract(data, path.name)
    if not extracted or len(extracted) > MAX_ROWS:
        raise ValueError("No reliable product rows were found in the requested PDF pages, or the row limit was exceeded.")
    result = CatalogueExtraction(warnings=report.warnings)
    total = [0]
    for index, item in enumerate(extracted, 1):
        page = item.image_page
        source_row = page_indexes[page - 1] + 1 if page and 1 <= page <= len(page_indexes) else index
        raw = item.to_public()
        raw.update(price=item.dealer_price, variant_label=item.variant)
        raw["accessory_skus"] = ", ".join(item.accessories or [])
        raw["concealed_skus"] = ", ".join(item.concealed_skus or [])
        if operation == "prices":
            raw["new_mrp"] = item.mrp
        keys = ("sku", "new_mrp") if operation == "prices" else tuple(key for key in PRODUCT_COLUMNS if key not in {"image", "brand", "department"})
        cells = [(key, PRODUCT_COLUMNS.get(key, PRICE_COLUMNS.get(key, key)), raw.get(key), "", "s")
                 for key in keys if raw.get(key) not in (None, MISSING, [], "")]
        if not any(cell[0] == "sku" for cell in cells):
            cells.insert(0, ("sku", "Article No.", None, "", "s"))
        row = _parse_row(source_row, "PDF", cells, floor_id, operation, brand)
        result.rows.append(row)
        if floor_id == "ground-floor" and item.specs and operation in {"add", "sync", "update"}:
            row["fields"].setdefault("specs", {}).update({key: item.specs[key] for key in TILE_COLUMNS if key in item.specs})
            row["errors"] = [error for error in row["errors"] if not error.endswith("is required for a new product.")]
            if operation == "add":
                row["errors"].extend(new_product_issues(row["fields"], floor_id))
        if include_images and operation != "prices":
            for url in item.images:
                _stage_image(result, row, url, image_bytes=total)
    return result


def read_catalogue(
    source: Path, *, floor_id: str, operation: str, sheet: str | None = None, brand: str | None = None,
    physical_pages: tuple[int, int] | None = None, printed_pages: tuple[int, int] | None = None, include_images: bool = True,
    columns: dict[str, str] | None = None, price_unit: str | None = None, header_row: int | None = None,
) -> CatalogueExtraction:
    """Return row-level validation and deduplicated source media without database access."""
    _check_scope(floor_id, operation)
    if not 0 < source.stat().st_size <= MAX_SOURCE_BYTES:
        raise ValueError("Upload a nonempty source file up to 80 MiB.")
    suffix = source.suffix.casefold()
    if physical_pages and printed_pages or (physical_pages or printed_pages) and suffix != ".pdf":
        raise ValueError("Choose either physical or printed PDF pages for a PDF source.")
    if sheet and suffix != ".xlsx":
        raise ValueError("A worksheet selection requires an XLSX workbook.")
    overrides = {_header(label): field for label, field in (columns or {}).items()}
    if price_unit:
        price_unit = _normalized_unit(price_unit)
    if any(field not in {*ALIASES.values(), ""} for field in overrides.values()):
        raise ValueError("Unknown catalogue field in the column mapping.")
    if suffix == ".xlsx":
        result = _xlsx(source, floor_id, operation, brand, sheet, include_images, overrides, price_unit, header_row)
    elif suffix == ".csv":
        result = _csv(source, floor_id, operation, brand, overrides, price_unit, header_row)
    elif suffix == ".pdf":
        result = _pdf(source, floor_id, operation, brand, physical_pages, printed_pages, include_images)
    else:
        raise ValueError("Use an XLSX, UTF-8 CSV or supported text PDF catalogue.")
    if not result.rows and not result.mappings:
        raise ValueError("The selected source has no product rows below the headers.")
    if operation == "images" and include_images:
        for row in result.rows:
            if not row["image_hashes"]:
                row["errors"].append("No verified embedded image was found for this article.")
    return result


def write_template(floor_id: str, operation: str, rows: Iterable[dict] = (), *, include_photos: bool = False) -> bytes:
    """Return an editable workbook or a prefilled export using the same import headers."""
    from openpyxl import Workbook
    from openpyxl.cell import WriteOnlyCell
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter
    from openpyxl.worksheet.datavalidation import DataValidation

    _check_scope(floor_id, operation)
    if operation == "prices":
        columns = {key: label for key, label in PRICE_COLUMNS.items() if key != "price_unit" or floor_id == "ground-floor"}
    elif operation == "images":
        columns = IMAGE_COLUMNS
    else:
        columns = {**PRODUCT_COLUMNS, **({**TILE_COLUMNS, **CHEMICAL_COLUMNS} if floor_id == "ground-floor" else {})}
    workbook = Workbook(write_only=True)
    data = workbook.create_sheet("Price Updates" if operation == "prices" else "Products")
    data.freeze_panes = "B2"
    headers = []
    for offset, (key, label) in enumerate(columns.items(), 1):
        cell = WriteOnlyCell(data, value=label)
        cell.font = Font(color="FFFFFF", bold=True)
        cell.fill = PatternFill("solid", fgColor="24515A")
        letter = get_column_letter(offset)
        dimension = data.column_dimensions[letter]
        dimension.width = max(len(label) + 3, 18 if key in NUMERIC_COLUMNS else 23)
        if key == "sku":
            dimension.number_format = "@"
        elif key in NUMERIC_COLUMNS:
            dimension.number_format = "#,##0.00"
        if key in {"price_unit", "availability"}:
            choices = "Piece,Box,Sqft,Bag" if key == "price_unit" else "In Stock,On Order,Unavailable"
            validation = DataValidation(type="list", formula1=f'"{choices}"', allow_blank=True, showErrorMessage=True)
            validation.errorTitle = "Choose a listed value"
            validation.error = "Use the dropdown to select a value."
            data.data_validations.append(validation)
            validation.add(f"{letter}2:{letter}{MAX_ROWS + 1}")
        headers.append(cell)
    data.append(headers)

    if include_photos:
        rows = list(rows)
    last_row = 1
    for last_row, row in enumerate(rows, 2):
        fields = {**row, **(row.get("fields") or {})}
        output = []
        for key in columns:
            value = fields.get(key)
            if key == "current_mrp" and key not in fields:
                value = fields.get("mrp")
            if key == "current_base_rate" and key not in fields:
                value = fields.get("price")
            if key in SPEC_FIELDS and value is None:
                value = (fields.get("specs") or {}).get(key)
            if isinstance(value, list):
                value = ", ".join(map(str, value))
            cell = WriteOnlyCell(data, value=value)
            if isinstance(value, str) or key == "sku" and value is not None:
                # Force literal text instead of prefixing an apostrophe that
                # would change the article number on re-import.
                cell.value = str(value)
                cell.data_type = "s"
            if key == "sku":
                cell.number_format = "@"
            elif key in NUMERIC_COLUMNS:
                cell.number_format = "#,##0.00"
            output.append(cell)
        data.append(output)
    data.auto_filter.ref = f"A1:{get_column_letter(len(columns))}{last_row}"

    instructions = workbook.create_sheet("Instructions")
    instructions.column_dimensions["A"].width = 108
    title = WriteOnlyCell(instructions, value=FLOORS[floor_id])
    title.font = Font(color="24515A", size=15, bold=True)
    instructions.append([title])
    notes = ["Write one product per row. Enter an article as text when the supplier provides one, including leading zeros."]
    if operation == "prices":
        notes.extend((
            "For a price change, identify the saved product and provide its new rate or MRP. Blank prices leave it unchanged.",
            "Keep exported Current MRP as shown. It is used to detect a price change made while the workbook was offline.",
            "Example: Article No. 00125A · Current MRP 11350 · New MRP 12500.",
        ))
    elif operation == "images":
        notes.append("Anchor exact product images and optional dimension diagrams in their named columns on the article's row.")
    else:
        notes.extend((
            "For new products, provide Product Name, Category and a Base Rate or MRP. Leave unavailable fields blank.",
            "Optional fields can stay blank. Keep an embedded product picture anchored in that product's Product Image cell.",
            "Example: Article No. 00125A · Product Name Basin Mixer · Category Basin Mixer · Finish Chrome · MRP 12500.",
        ))
        if floor_id == "ground-floor":
            notes.extend((
                "For Ground Floor products, clarify the Price Unit. Enter chemical weight per package, with Bag pricing.",
                "For Box pricing, enter Pieces per Box. For Sqft pricing sold by the box, enter Pieces per Box and Square Feet per Box.",
                "For direct Sqft pricing, leave both box fields blank.",
            ))
    for index, note in enumerate(notes, 2):
        cell = WriteOnlyCell(instructions, value=note)
        cell.alignment = Alignment(wrap_text=True, vertical="center")
        instructions.row_dimensions[index].height = 34
        instructions.append([cell])
    if include_photos:
        from pdf_generator import prefetch_product_images
        from services.export import add_spreadsheet_photo

        images = prefetch_product_images({"image": row.get("hero_image_url")} for row in rows)
        photo_sheet = workbook.create_sheet("Product Photos")
        photo_sheet.column_dimensions["A"].width = 28
        photo_sheet.column_dimensions["B"].width = 38
        photo_sheet.column_dimensions["C"].width = 18
        photo_sheet.freeze_panes = "C2"
        photo_sheet.append(["Article No.", "Product Name", "Product Image"])
        for index, row in enumerate(rows, 2):
            cells = [WriteOnlyCell(photo_sheet, value=str(row.get(key) or "")) for key in ("sku", "name")]
            for cell in cells:
                cell.data_type = "s"
            if photo := images.get(row.get("hero_image_url")):
                photo_sheet.row_dimensions[index].height = 52
                add_spreadsheet_photo(photo_sheet, f"C{index}", photo)
            photo_sheet.append(cells)
    output = io.BytesIO()
    workbook.save(output)
    return output.getvalue()
