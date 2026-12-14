"""Render the saved Ground Floor Tiles quotation as an Excel workbook."""
from io import BytesIO

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

from pdf_generator import prefetch_product_images
from services.export import add_spreadsheet_photo
from services.pricing import chemical_base_rate, is_bag_quote_item, quote_packaging_name, saved_tile_unit_price, tile_quotation_rates
from services.product_display import tile_product_name
from services.tile_transportation import transportation_details


_RUPEES = '"₹"#,##0.00'
_HEADERS = (
    "SR. NO.", "AREA", "PRODUCT DETAIL", "SIZE", "FINISH", "SQ. FT. / BOX",
    "BASE RATE / SQ. FT.", "OFFER RATE", "RATE / BOX", "QUANTITY", "UNIT", "AMOUNT",
)
_WIDTHS = (9, 20, 34, 17, 18, 14, 17, 22, 17, 12, 10, 19)
_CHEMICAL_HEADERS = ("SR. NO.", "PRODUCT IMAGE", "PRODUCT NAME", "KG", "RATE", "OFFER RATE", "BAGS", "TOTAL (₹)")
_CHEMICAL_WIDTHS = (10, 19, 44, 11, 17, 17, 12, 19)


def _write_row(sheet, index, values):
    row = []
    for column, value in enumerate(values, 1):
        cell = sheet.cell(index, column, value)
        # Preserve saved text as a literal, even when it starts with '='.
        if isinstance(value, str):
            cell.data_type = "s"
        row.append(cell)
    return row


def _write_header(sheet, index, headings, widths, *, set_width=True):
    header = _write_row(sheet, index, headings)
    for column, (cell, width) in enumerate(zip(header, widths, strict=True), 1):
        if set_width:
            sheet.column_dimensions[get_column_letter(column)].width = width
        cell.font = Font(bold=True, color="FFFFFF")
        cell.fill = PatternFill("solid", fgColor="28323C")
        cell.alignment = Alignment(wrap_text=True, vertical="center")
    sheet.row_dimensions[index].height = 30


def _add_photo(sheet, column, row, item, photos):
    for reference in (item.get("image"), *(item.get("image_candidates") or [])):
        if reference and (photo := photos.get(reference)):
            sheet.row_dimensions[row].height = 52
            add_spreadsheet_photo(sheet, f"{column}{row}", photo)
            break


def _amount(item, unit_price):
    if item.get("net_amount") is not None:
        return item["net_amount"]
    if unit_price is not None and item.get("qty") is not None:
        return round(float(item["qty"]) * unit_price * (1 - float(item.get("discount_pct") or 0) / 100), 2)
    return None


def build_tiles_quotation_excel(doc: dict, customer: dict) -> bytes:
    items = doc.get("items") or []
    tile_rows, chemical_rows = [], []
    for index, item in enumerate(items, 1):
        (chemical_rows if is_bag_quote_item(item) else tile_rows).append((index, item))
    photos = prefetch_product_images(items)
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "Tiles Quotation"

    sheet["A1"] = "TILES QUOTATION"
    sheet["A1"].font = Font(size=16, bold=True)
    _write_row(sheet, 2, (
        "Customer", doc.get("customer_name") or customer.get("name"),
        "Quotation", doc.get("doc_number") or doc.get("number"),
        "Date", doc.get("doc_date") or doc.get("created_at"),
    ))
    _write_row(sheet, 3, ("Address", doc.get("address_snapshot"), None, "Phone", doc.get("phone_snapshot")))
    sheet.merge_cells("B3:C3")
    sheet.row_dimensions[3].height = 30
    sheet["B3"].alignment = Alignment(wrap_text=True, vertical="center")

    header_row = 4
    if chemical_rows and tile_rows:
        _write_row(sheet, header_row, ("TILES",))[0].font = Font(bold=True)
        header_row += 1
    photo_keys = {reference for _, item in tile_rows for reference in (item.get("image"), *(item.get("image_candidates") or []))}
    has_photos = any(photos.get(reference) for reference in photo_keys) if chemical_rows else any(photos.values())
    if tile_rows or not chemical_rows:
        _write_header(sheet, header_row, (*_HEADERS, "PRODUCT IMAGE") if has_photos else _HEADERS,
                      (*_WIDTHS, 17) if has_photos else _WIDTHS)
        sheet.freeze_panes = f"A{header_row + 1}"
        sheet.print_title_rows = f"{header_row}:{header_row}"

    for offset, (index, item) in enumerate(tile_rows, 1):
        _add_photo(sheet, "M", header_row + offset, item, photos)
        piece = str(item.get("quantity_unit") or "").strip().lower() in {"piece", "pieces", "pc", "pcs"}
        area = item.get("quantity_unit") == "Sq. Ft."
        boxed = not piece and not area
        quantity_unit = "Pieces" if piece else "Sq. Ft." if area else "Box"
        size = item.get("size")
        per_sqft = not piece and item.get("price_basis") != "box"
        unit_price = saved_tile_unit_price(item, per_piece=piece)
        basis, source_offer, box_rate = tile_quotation_rates(item, quantity_unit, unit_price)
        # Keep the preexisting offer display when the source packaging is unknown.
        if box_rate is None:
            basis = "piece" if piece else "sqft" if per_sqft else "box"
            source_offer = item.get("offer_rate") if per_sqft else unit_price
        base = item.get("rate_sqft") if basis == "sqft" else None
        offer = source_offer if source_offer is not None else base
        row = _write_row(sheet, header_row + offset, (
            index, item.get("room") or item.get("area"), tile_product_name(item.get("name"), size),
            size, item.get("finish"), item.get("box_sqft") if boxed else None,
            base, offer, box_rate if box_rate is not None else "—", item.get("qty"), "Piece" if piece else quantity_unit,
            _amount(item, unit_price),
        ))
        for column in (1, 2, 3, 4):
            row[column].alignment = Alignment(wrap_text=True, vertical="center")
        for column in (6, 7, 8, 11):
            row[column].number_format = _RUPEES
        if basis == "piece":
            row[7].number_format += '" / piece"'
        elif basis == "box":
            row[7].number_format += '" / box"'
        else:
            row[7].number_format += '" / sq. ft."'

    summary_row = header_row + len(tile_rows) + 1
    summary_column = len(_HEADERS)
    if chemical_rows:
        heading = summary_row + 1 if tile_rows else header_row
        _write_row(sheet, heading, ("TILES CHEMICALS",))[0].font = Font(bold=True)
        headers = _CHEMICAL_HEADERS
        if any(quote_packaging_name(item).lower() not in {"bag", "bags"} for _, item in chemical_rows):
            headers = (*headers[:6], "QUANTITY", headers[7])
        _write_header(sheet, heading + 1, headers, _CHEMICAL_WIDTHS, set_width=not tile_rows)
        if not tile_rows:
            summary_column = len(_CHEMICAL_HEADERS)
            sheet.freeze_panes = f"A{heading + 2}"
            sheet.print_title_rows = f"{heading + 1}:{heading + 1}"
        for offset, (index, item) in enumerate(chemical_rows, heading + 2):
            _add_photo(sheet, "B", offset, item, photos)
            unit_price = saved_tile_unit_price(item, per_piece=False)
            offer = item.get("offer_rate")
            packaging = quote_packaging_name(item)
            name = item.get("name")
            if packaging.lower() not in {"bag", "bags"}:
                name = f"{name} · {packaging}"
            row = _write_row(sheet, offset, (
                index, None, name, item.get("package_weight_kg"), chemical_base_rate(item),
                offer if offer is not None else unit_price, item.get("qty"), _amount(item, unit_price),
            ))
            row[2].alignment = Alignment(wrap_text=True, vertical="center")
            for column in (4, 5, 7):
                row[column].number_format = _RUPEES
        summary_row = heading + 2 + len(chemical_rows)

    # These document totals already reflect the saved pricing and transportation.
    transport_status, transport_amount, transport_note = transportation_details(doc)
    if transport_status or transport_note:
        row = _write_row(sheet, summary_row, (
            "Transportation", None, transport_status, None, transport_note or None,
            *(None,) * (summary_column - 6), transport_amount,
        ))
        for start, end in ((1, 2), (3, 4), (5, summary_column - 1)):
            sheet.merge_cells(start_row=summary_row, start_column=start, end_row=summary_row, end_column=end)
        for index in (0, 2, 4, summary_column - 1):
            row[index].alignment = Alignment(wrap_text=True, vertical="center")
        row[0].font = Font(bold=True)
        row[-1].number_format = _RUPEES
        note_lines = sum(max(1, (len(line) + 99) // 100) for line in transport_note.splitlines())
        sheet.row_dimensions[summary_row].height = min(400, 15 * max(2, note_lines + 1))
        summary_row += 1
        transport_amount = None

    summary = []
    if chemical_rows:
        total_bags = sum(float(item.get("qty") or 0) for _, item in chemical_rows if quote_packaging_name(item).lower() in {"bag", "bags"})
        other_packages = sum(float(item.get("qty") or 0) for _, item in chemical_rows if quote_packaging_name(item).lower() not in {"bag", "bags"})
        total_weight = sum(float(item.get("qty") or 0) * float(item.get("package_weight_kg") or 0) for _, item in chemical_rows)
        summary.extend([("Total Bags", total_bags or None, "0"), ("Other Packages", other_packages or None, "0"),
                        ("Total Weight (kg)", total_weight or None, "0.##")])
        if tile_rows:
            for label, group in (("Tiles Subtotal", tile_rows), ("Chemicals Subtotal", chemical_rows)):
                amount = sum(float(item.get("qty") or 0) * (saved_tile_unit_price(
                    item, per_piece=str(item.get("quantity_unit") or "").lower() in {"piece", "pieces", "pc", "pcs"},
                ) or 0) for _, item in group)
                summary.append((label, amount, _RUPEES))
    summary.extend([
        ("Transportation", transport_amount, _RUPEES),
        ("Subtotal", doc.get("subtotal"), _RUPEES),
        ("Discount", doc.get("discount_total") or None, _RUPEES),
        ("Grand Total", doc.get("grand_total"), _RUPEES),
    ])
    for label, amount, number_format in summary:
        if amount is None:
            continue
        row = _write_row(sheet, summary_row, (None,) * (summary_column - 3) + (label, None, amount))
        sheet.merge_cells(start_row=summary_row, start_column=summary_column - 2,
                          end_row=summary_row, end_column=summary_column - 1)
        row[-3].font = Font(bold=True)
        row[-1].font = Font(bold=True)
        row[-1].number_format = number_format
        summary_row += 1

    sheet.sheet_properties.pageSetUpPr.fitToPage = True
    sheet.page_setup.orientation = sheet.ORIENTATION_LANDSCAPE
    sheet.page_setup.paperSize = sheet.PAPERSIZE_A4
    sheet.page_setup.fitToWidth = 1
    sheet.page_setup.fitToHeight = 0

    with BytesIO() as output:
        workbook.save(output)
        return output.getvalue()
