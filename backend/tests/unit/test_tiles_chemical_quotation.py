from io import BytesIO

import pytest
from fastapi import HTTPException
from openpyxl import load_workbook
from PIL import Image
from pypdf import PdfReader

import pdf_tiles
from models import QuotationLineItem
from routes.quotation_routes import _apply_chemical_line_snapshot, _normalize_tiles_quotation_update, _tile_totals
from services import tiles_quotation_excel
from services.pricing import normalize_tile_line_item, recalc_quotation_totals
from services.tiles_quotation_excel import build_tiles_quotation_excel


def chemical_product(price=800, **specs):
    return {
        "price": price,
        "specs": {
            "product_type": "tiles_chemicals",
            "price_unit": "bag",
            "package_weight_kg": 25,
            "packaging_unit": "Bag",
            **specs,
        },
    }


def new_line(**values):
    return QuotationLineItem(
        **{"product_id": "kerabond-grey", "sku": "KERABOND-GREY", "name": "KERABOND PLUS GREY", "qty": 50, **values}
    )


def doc_for(lines):
    return {
        "customer_name": "Quotation acceptance fixture",
        "items": [line.model_dump() for line in lines],
        "transportation_fee": 600,
        **_tile_totals(recalc_quotation_totals(lines), 600, "tiles_quotation"),
    }


def test_historical_bag_snapshot_survives_catalogue_changes_and_quantity_edit():
    old = new_line(catalog_price=775, offer_rate=760)
    _apply_chemical_line_snapshot(old, chemical_product(775, minimum_purchase_quantity=225), "tiles_quotation")
    normalize_tile_line_item(old)
    assert old.qty * old.unit_price == 38000
    assert doc_for([old])["grand_total"] == 38600
    assert old.qty * old.package_weight_kg == 1250

    current = chemical_product(800, package_weight_kg=20)
    _apply_chemical_line_snapshot(updated := new_line(id=old.id, qty=51), current, "tiles_quotation", old.model_dump())
    updated.catalog_price = old.catalog_price
    [normalized] = _normalize_tiles_quotation_update([updated.model_dump()], [old.model_dump()], keep_box_coverage=True)
    assert normalized.catalog_price == 775
    assert normalized.package_weight_kg == 25
    assert normalized.base_rate_per_bag == 775
    assert "minimum_purchase_quantity" not in normalized.model_dump()
    assert normalized.unit_price == normalized.offer_rate == 760
    assert normalized.qty * normalized.unit_price == 38760

    _apply_chemical_line_snapshot(fresh := new_line(catalog_price=800), current, "tiles_quotation")
    normalize_tile_line_item(fresh)
    assert fresh.quantity_unit == "Bag"
    assert fresh.price_basis == "bag"
    assert fresh.unit_price == 800
    assert fresh.package_weight_kg == 20


def test_bag_lines_require_whole_quantities_and_verified_rates():
    for line, product, doc_type, status in [
        (new_line(qty=1.5), chemical_product(), "tiles_quotation", 422),
        (new_line(), chemical_product(None), "tiles_quotation", 409),
        (new_line(), chemical_product(), "tiles_selection", 422),
        (new_line(quantity_unit="Bag"), {"price": 800}, "tiles_quotation", 422),
    ]:
        with pytest.raises(HTTPException) as error:
            _apply_chemical_line_snapshot(line, product, doc_type)
        assert error.value.status_code == status

    _apply_chemical_line_snapshot(free := new_line(offer_rate=0), chemical_product(), "tiles_quotation")
    assert normalize_tile_line_item(free).unit_price == 0


@pytest.mark.parametrize("mixed", [False, True], ids=["chemical-only", "mixed"])
def test_chemical_quote_pdf_and_excel_preserve_prices_images_and_separate_units(monkeypatch, mixed):
    image = BytesIO()
    Image.new("RGB", (100, 150), color="#176796").save(image, "PNG")
    photo = "https://example.invalid/kerabond.png"
    for module in (pdf_tiles, tiles_quotation_excel):
        monkeypatch.setattr(module, "prefetch_product_images", lambda _: {photo: image.getvalue()})
    chemical = new_line(catalog_price=775, base_rate_per_bag=782, offer_rate=760, image=photo)
    _apply_chemical_line_snapshot(chemical, chemical_product(), "tiles_quotation")
    normalize_tile_line_item(chemical)
    tile = new_line(product_id="tile", sku="TILE", name="Porcelain", qty=2, rate_sqft=50, box_sqft=10)
    normalize_tile_line_item(tile, keep_box_coverage=True)
    doc = doc_for([tile, chemical] if mixed else [chemical])
    customer = {"name": doc["customer_name"]}

    pdf = PdfReader(BytesIO(pdf_tiles.build_tiles_quotation_pdf(doc, customer)))
    text = " ".join(" ".join(page.extract_text().split()) for page in pdf.pages)
    assert "KG RATE OFFER RATE BAGS" in text
    assert "supplier minimum" not in text.lower()
    assert "25 ₹ 782.00 ₹ 760.00 50 ₹ 38,000.00" in text
    assert "1,250" in text or "1250 KG" in text
    assert "₹ 600.00" in text
    assert sum(len(page.images) for page in pdf.pages) >= 1
    if mixed:
        assert "2 BOXES" in text and "50 BAGS" in text
        assert "RATE/ SQ.FT" in text and "TILES SUBTOTAL" in text and "CHEMICALS SUBTOTAL" in text
        assert "₹ 39,600.00" in text
    else:
        assert "RATE/ SQ.FT" not in text and "TOTAL BAGS" in text
        assert "₹ 38,600.00" in text

    sheet = load_workbook(BytesIO(build_tiles_quotation_excel(doc, customer))).active
    rows = list(sheet.values)
    chem_row = next(row for row in rows if "KERABOND PLUS GREY" in row)
    assert chem_row[3:8] == (25, 782, 760, 50, 38000)
    assert any("Total Bags" in row and 50 in row for row in rows)
    assert any("Total Weight (kg)" in row and 1250 in row for row in rows)
    assert any("Transportation" in row and 600 in row for row in rows)
    assert any("Grand Total" in row and (39600 if mixed else 38600) in row for row in rows)
    assert len(sheet._images) == 1
    assert (any("Tiles Subtotal" in row and 1000 in row for row in rows)) == mixed


def test_other_chemical_packaging_is_displayed_without_counting_it_as_bags():
    line = new_line(qty=2, catalog_price=800)
    _apply_chemical_line_snapshot(line, chemical_product(packaging_unit="Pail"), "tiles_quotation")
    normalize_tile_line_item(line)
    doc = doc_for([line])
    customer = {"name": doc["customer_name"]}
    pdf = PdfReader(BytesIO(pdf_tiles.build_tiles_quotation_pdf(doc, customer)))
    text = " ".join(" ".join(page.extract_text().split()) for page in pdf.pages)
    assert "2 PACKAGES" in text
    assert "OFFER RATE QUANTITY" in text
    assert "2 Pail ₹ 1,600.00" in text
    rows = list(load_workbook(BytesIO(build_tiles_quotation_excel(doc, customer))).active.values)
    assert any("Other Packages" in row and 2 in row for row in rows)
    assert any("KERABOND PLUS GREY · Pail" in row and 2 in row for row in rows)
    assert all("Total Bags" not in row for row in rows)


@pytest.mark.parametrize("qty, total", [(1, 640), (30, 19200), (100, 64000)])
def test_bag_rate_is_independent_of_weight_base_and_supplier_minimum(qty, total):
    product = chemical_product(650, package_weight_kg=40, minimum_purchase_quantity=225)
    edited = new_line(qty=qty, catalog_price=650, base_rate_per_bag=670, offer_rate=640, discount_pct=10)
    _apply_chemical_line_snapshot(edited, product, "tiles_quotation")
    normalize_tile_line_item(edited)
    assert edited.catalog_price == product["price"] == 650
    assert edited.base_rate_per_bag == 670
    assert edited.unit_price == edited.offer_rate == 640
    assert recalc_quotation_totals([edited], project_discount_pct=15)["grand_total"] == total
