"""Importer for the five-column 2026 Ground Floor tile catalog workbooks.

Each source follows ``SR. / NAME / IMAGE / SIZE / RATE PER PCS``.  The final
heading is not wholly reliable: some suppliers provide a ``PER SQFT`` rate in
that column, so the exact supplied rate and its unit are retained in ``specs``.
"""
from __future__ import annotations

import io
import re

from ..base import MISSING, BrandAdapter, ExtractionReport, ProductRow, dedupe_iter
from ..image_extractor import ExtractedImage, extract_images_from_xlsx_ex

CATEGORY = "Tiles"
RATE_RE = re.compile(r"^\s*([\d,]+(?:\.\d+)?)\s*(?:PER\s*)?(PCS|SQFT|P)\s*$", re.I)


def _slug(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")


def _compact(value: str) -> str:
    return re.sub(r"[^A-Z0-9]+", "", value.upper())


def tile_internal_sku(brand: str, name: str, size: str, finish: str = "") -> str:
    return "-".join(filter(None, [
        _compact(brand), _compact(name)[:36] or "PRODUCT", _compact(size)[:16] or "SIZE", _compact(finish)[:24],
    ]))


class TileCatalog2026Adapter(BrandAdapter):
    """Parse a named supplier workbook without fabricating product details."""

    rate_pattern = RATE_RE
    preserve_source_name = False

    def __init__(self, brand: str) -> None:
        self.brand = brand

    def extract(self, data: bytes, filename: str, *, sheet=None, include_images=True) -> tuple[list[ProductRow], ExtractionReport]:
        report = ExtractionReport(brand=self.brand, filename=filename, source_type="excel")
        try:
            from openpyxl import load_workbook
            workbook = load_workbook(io.BytesIO(data), data_only=True, read_only=True, keep_links=False)
        except Exception as error:  # pragma: no cover - parsing boundary
            report.warnings.append(f"xlsx open failed: {error}")
            return [], report

        rows: list[ProductRow] = []
        sku_occurrences: dict[str, int] = {}
        quality_rank = {"excellent": 4, "good": 3, "acceptable": 2, "poor": 1}
        for worksheet in workbook.worksheets:
            if sheet is not None and worksheet.title != sheet:
                continue
            values = [list(row) for row in worksheet.iter_rows(values_only=True)]
            if not values:
                continue
            headers = {str(value or "").strip().lower(): index for index, value in enumerate(values[0])}
            # Panda's workbook uses the same five-column tile layout as this
            # adapter, but labels the fields "PRODUCT NAME" and
            # "PRODUCT SIZE". Keep the source labels intact while resolving
            # those aliases to the canonical parser keys.
            if "name" not in headers and "product name" in headers:
                headers["name"] = headers["product name"]
            if "size" not in headers and "product size" in headers:
                headers["size"] = headers["product size"]
            required = {"name", "size"}
            if not required <= headers.keys():
                report.warnings.append(f"Sheet {worksheet.title!r}: expected NAME and SIZE columns")
                continue
            rate_label = next((label for label in headers if "rate" in label), "")
            rate_column = headers.get(rate_label)
            if rate_column is None:
                report.warnings.append(f"Sheet {worksheet.title!r}: expected a RATE column")
                continue
            image_column = headers.get("image")
            finish_column = next((index for label, index in headers.items() if "finish" in label), None)
            box_pieces_column = next(
                (index for label, index in headers.items() if "box" in label and ("pcs" in label or "pis" in label)),
                None,
            )
            box_sqft_column = next((index for label, index in headers.items() if "box" in label and "sqft" in label), None)
            serial_column = next((index for label, index in headers.items() if label.rstrip(".") in {"sr", "serial", "sr no"}), None)
            images_by_row: dict[int, ExtractedImage] = {}
            anchors = extract_images_from_xlsx_ex(data, optimize=False, selected_sheet=worksheet.title,
                selected_column=image_column) if include_images else ()
            for _, row, _, image in anchors:
                previous = images_by_row.get(row)
                if previous is None or quality_rank.get(image.quality, 0) > quality_rank.get(previous.quality, 0):
                    images_by_row[row] = image
            report.images_found += len(images_by_row)

            for row_number, row in enumerate(values[1:], start=2):
                raw_name = str(row[headers["name"]] or "")
                name = raw_name.strip()
                size = str(row[headers["size"]] or "").strip()
                if not name or not size:
                    continue
                raw_rate = str(row[rate_column] or "").strip()
                match = self.rate_pattern.match(raw_rate)
                if match:
                    price = float(match.group(1).replace(",", ""))
                    raw_unit = match.group(2).lower()
                    unit = "pcs" if raw_unit == "pcs" else "sqft"
                elif re.fullmatch(r"[\d,]+(?:\.\d+)?", raw_rate):
                    price = float(raw_rate.replace(",", ""))
                    unit = "sqft" if "sqft" in rate_label else ("pcs" if "pcs" in rate_label or "pis" in rate_label else None)
                else:
                    price = None
                    unit = None
                finish = str(row[finish_column] or "").strip() if finish_column is not None else ""
                raw_box_pieces = str(row[box_pieces_column] or "").strip() if box_pieces_column is not None else ""
                raw_box_sqft = str(row[box_sqft_column] or "").strip() if box_sqft_column is not None else ""
                source_serial = str(row[serial_column] or "").strip() if serial_column is not None else ""
                base_sku = tile_internal_sku(self.brand, name, size, finish)
                occurrence = sku_occurrences.get(base_sku, 0) + 1
                sku_occurrences[base_sku] = occurrence
                sku = base_sku if occurrence == 1 else f"{base_sku}-{occurrence}"
                image = images_by_row.get(row_number)
                if image:
                    report.images_mapped += 1
                product = ProductRow(
                    brand=self.brand, sku=sku, name=raw_name if self.preserve_source_name else f"{name} ({size})",
                    category=CATEGORY,
                    family_key=f"{_slug(self.brand)}:{_slug(name)}", variant=finish or size, finish=finish or MISSING, size=size,
                    mrp=price if price is not None else 0.0,
                    dealer_price=price if price is not None else 0.0,
                    images=[image.data_url] if image else [], image_meta=[image.to_dict()] if image else [],
                    image_quality=image.quality if image else "missing",
                    specs={"source_file": filename, "source_row": row_number,
                           "source_serial": source_serial or None, "source_rate": raw_rate, "price_unit": unit,
                           "box_pieces": raw_box_pieces or None, "box_sqft": raw_box_sqft or None,
                           "needs_pricing": price is None},
                    tags=dedupe_iter(["tiles", _slug(self.brand), _slug(finish), unit or "rate-review"]),
                    confidence=0.95 if price is not None else 0.6,
                )
                if price is None:
                    product.issues.append(f"Unrecognized source rate {raw_rate!r}; imported at ₹0 for review")
                if not image:
                    product.issues.append("No image mapped from supplier file")
                if occurrence > 1:
                    product.issues.append(f"Duplicate listing occurrence {occurrence}; SKU suffixed to retain it")
                rows.append(product)
        report.parsed_rows = len(rows)
        workbook.close()
        return rows, report


class PandaAdapter(TileCatalog2026Adapter):
    """Panda 2026 tile pricelist (PRODUCT NAME / PRODUCT SIZE / RATE)."""

    def __init__(self) -> None:
        super().__init__("Panda")


class BoffoAdapter(TileCatalog2026Adapter):
    """BOFFO 2026 ground-floor tile catalogue."""

    def __init__(self) -> None:
        super().__init__("BOFFO")


class MCMAdapter(TileCatalog2026Adapter):
    """MCM 2026 ground-floor tile catalogue."""

    def __init__(self) -> None:
        super().__init__("MCM")

    def extract(self, data: bytes, filename: str, *, sheet=None, include_images=True) -> tuple[list[ProductRow], ExtractionReport]:
        rows, report = super().extract(data, filename, sheet=sheet, include_images=include_images)
        for row in rows:
            row.name = row.name.removesuffix(f" ({row.size})")
            row.family_name = row.name
            if row.specs.get("box_pieces"):
                row.specs["pcs_per_box"] = row.specs["box_pieces"]
            if row.specs.get("box_sqft"):
                row.specs["sqft_per_box"] = row.specs["box_sqft"]
        return rows, report


class GranolandAdapter(TileCatalog2026Adapter):
    """GRANOLAND 2026 ground-floor tile catalogue."""

    rate_pattern = re.compile(r"^\s*([\d,]+(?:\.\d+)?)\s*PER\s*(SQFT)\s*$", re.I)
    preserve_source_name = True

    def __init__(self) -> None:
        super().__init__("GRANOLAND")

    def extract(self, data: bytes, filename: str, *, sheet=None, include_images=True) -> tuple[list[ProductRow], ExtractionReport]:
        rows, report = super().extract(data, filename, sheet=sheet, include_images=include_images)
        for row in rows:
            row.family_name = row.name
            if size := re.fullmatch(r"(\d+)\s*[x×]\s*(\d+)(?:\s*mm)?", row.size, re.I):
                row.size = f"{size[1]} × {size[2]}"
            for canonical, source in (("pcs_per_box", "box_pieces"), ("sqft_per_box", "box_sqft")):
                if value := row.specs.get(source):
                    row.specs[canonical] = value
            prefix = row.name.strip().split(maxsplit=1)[0].title()
            if prefix in {"Boost", "Flow", "Rigato", "Lucido", "Eleganza"}:
                row.collection = prefix
        return rows, report
