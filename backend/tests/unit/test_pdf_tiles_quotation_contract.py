"""Artifact-level contracts for the Ground Floor Tiles quotation PDF."""

from io import BytesIO

from PIL import Image
import pymupdf
from pypdf import PdfReader
import pytest

import pdf_generator
import pdf_tiles
from pdf_tiles import build_tiles_quotation_pdf


def _pdf_text(quotation: dict) -> str:
    pdf = build_tiles_quotation_pdf(quotation, {"name": quotation["customer_name"]})
    return " ".join(
        " ".join((page.extract_text() or "").split())
        for page in PdfReader(BytesIO(pdf)).pages
    )


def test_tiles_pdf_uses_offer_rate_and_quantity_unit():
    text = _pdf_text({
        "customer_name": "PDF Contract",
        "doc_date": "06-08-2026",
        "items": [{
            "qty": 2,
            "unit_price": 2170,
            "rate_sqft": 70,
            "offer_rate": None,
            "box_sqft": 31,
            "quantity_unit": "Box",
            "pcs_per_box": "3",
            "name": "Tile",
            "room": "Living",
            "size": "600x600",
        }],
        "subtotal": 4340,
        "transportation_fee": 100,
        "grand_total": 4440,
    })

    assert "RATE/ SQ.FT OFFER RATE RATE / BOX QUANTITY UNIT" in text
    assert "RATE/ UNIT" not in text
    assert "₹ 70.00" in text
    assert "₹ 2,170.00 2 box ₹ 4,340.00" in text
    assert "QUANTITY UNIT" in text
    assert "PIECES/ BOX" not in text
    assert "2 box ₹ 4,340.00" in text
    assert "2 BOX 3" not in text
    assert "TOTAL QUANTITY 2 BOX" in text
    assert "₹ 4,340.00" in text
    assert "₹ 100.00" in text
    assert "₹ 4,440.00" in text


def test_tiles_pdf_prints_direct_square_foot_rates_and_billable_area():
    text = _pdf_text({
        "customer_name": "Area Contract",
        "items": [{
            "qty": 12.5, "quantity_unit": "Sq. Ft.", "price_basis": "sqft",
            "rate_sqft": 220, "offer_rate": 200, "unit_price": 200, "net_amount": 2500,
            "name": "Area Tile",
        }],
    })
    assert "TOTAL QUANTITY 12.5 SQ. FT." in text
    assert "220 ₹ 200.00 — 12.5 sq. ft. ₹ 2,500.00" in text


def test_tiles_pdf_keeps_large_amounts_and_currency_header_on_single_lines():
    pdf = build_tiles_quotation_pdf({
        "customer_name": "Large Amount Contract",
        "items": [{"name": "Tile", "room": "Living", "qty": 2, "unit_price": 12345678.9,
                   "box_sqft": 100, "offer_rate": 123456.789, "quantity_unit": "Box"}],
        "subtotal": 24691357.8, "grand_total": 24691357.8,
    }, {"name": "Large Amount Contract"})
    symbol = "₹" if pdf_generator.RUPEE_FONT else "Rs."
    with pymupdf.open(stream=pdf, filetype="pdf") as document:
        detail_lines = document[1].get_text().splitlines()
    # Adjacent rates can share a baseline. Each full amount must fit on one line.
    for value in ("TOTAL ({})", "{} 2,46,91,357.80", "{} 1,23,45,678.90", "{} 1,23,456.79"):
        expected = value.format(symbol)
        assert any(expected in line for line in detail_lines), expected


def test_tiles_pdf_renders_piece_as_the_quantity_unit():
    text = _pdf_text({
        "customer_name": "PDF Piece Contract",
        "items": [{
            "qty": 1,
            "unit_price": 900,
            "rate_sqft": 30,
            "offer_rate": 30,
            "quantity_unit": "Pieces",
            "pcs_per_box": "1",
            "name": "Basin",
            "room": "Bath",
        }],
        "subtotal": 900,
        "transportation_fee": 0,
        "grand_total": 900,
    })

    assert "1 piece ₹ 900.00" in text
    assert "₹ 30.00 ₹ 30.00 1 piece ₹ 900.00" in text
    assert "N/A" not in text
    assert "TRANSPORTATION" not in text


def test_tiles_pdf_renders_box_as_the_quantity_unit_and_preserves_box_metadata():
    text = _pdf_text({
        "customer_name": "PDF Box Contract",
        "items": [{
            "qty": 2,
            "unit_price": 1200,
            "quantity_unit": "Box",
            "pcs_per_box": "4",
            "name": "Wall Tile",
            "room": "Bath",
        }],
        "subtotal": 2400,
        "grand_total": 2400,
    })

    assert "2 box ₹ 2,400.00" in text
    assert "2 BOXES 4" not in text


def test_tiles_pdf_normalizes_legacy_lowercase_piece_unit():
    text = _pdf_text({
        "customer_name": "Legacy Piece Contract",
        "items": [{
            "qty": 2,
            "unit_price": 900,
            "quantity_unit": "piece",
            "pcs_per_box": "4",
            "name": "Basin",
            "room": "Bath",
        }],
        "subtotal": 1800,
        "grand_total": 1800,
    })

    assert "TOTAL QUANTITY 2 PIECES" in text
    assert "₹ 900.00 ₹ 3,600.00 2 piece ₹ 1,800.00" in text


def test_tiles_quotation_detail_rows_separate_numeric_quantity_from_unit():
    text = _pdf_text({
        "customer_name": "Mixed Units Contract",
        "items": [
            {"qty": 15, "unit_price": 100, "quantity_unit": "Box", "name": "Box tile"},
            {"qty": 120, "unit_price": 100, "quantity_unit": "Box", "name": "More box tiles"},
            {"qty": 15, "unit_price": 100, "quantity_unit": "Pieces", "name": "Piece tile"},
        ],
        "subtotal": 15000,
        "grand_total": 15000,
    })

    assert "15 box ₹ 1,500.00" in text
    assert "120 box ₹ 12,000.00" in text
    assert "15 piece ₹ 1,500.00" in text


def test_tiles_quotation_portrait_media_uses_landscape(monkeypatch):
    portrait = BytesIO()
    Image.new("RGB", (60, 120), "#306090").save(portrait, format="PNG")
    monkeypatch.setattr(pdf_generator, "_remote_image_bytes", lambda _url: portrait.getvalue())
    original_img = pdf_generator._img
    rendered_sources: list[tuple[int, int]] = []

    def capture_img(*args, **kwargs):
        image = original_img(*args, **kwargs)
        rendered_sources.append((image.source_width, image.source_height))
        return image

    monkeypatch.setattr(pdf_generator, "_img", capture_img)
    pdf = build_tiles_quotation_pdf({
        "customer_name": "Portrait Tile Contract",
        "items": [{"image": "https://example.test/portrait.png", "name": "Tile", "size": "600x600", "qty": 1, "unit_price": 100}],
        "subtotal": 100,
    }, {"name": "Portrait Tile Contract"})

    assert pdf.startswith(b"%PDF-")
    assert rendered_sources[0] == (120, 60)


def test_tiles_quotation_recovers_portrait_media_inside_an_old_white_canvas():
    padded = Image.new("RGB", (192, 120), "white")
    padded.paste(Image.new("RGB", (60, 120), "#306090"), (66, 0))
    source = BytesIO()
    padded.save(source, format="PNG")

    with Image.open(BytesIO(pdf_generator._trim_product_whitespace(source.getvalue()))) as rendered:
        assert rendered.width < rendered.height
        assert rendered.height / rendered.width > 1.5
        assert rendered.getpixel((rendered.width // 2, rendered.height // 2)) == (48, 96, 144)


def test_tiles_quotation_keeps_the_cover_on_page_one_and_starts_details_on_page_two():
    quotation = {
        "customer_name": "Two Page Contract",
        "doc_date": "22-08-2026",
        "items": [{
            "qty": 1,
            "unit_price": 6277.5,
            "rate_sqft": 135,
            "offer_rate": 135,
            "rate_box": 6277.5,
            "quantity_unit": "Box",
            "name": "Aemilia Grigio Dove (1200X1800)",
            "room": "Bathroom",
            "size": "1200X1800",
        }],
        "subtotal": 6277.5,
        "grand_total": 6277.5,
    }

    pages = PdfReader(BytesIO(build_tiles_quotation_pdf(quotation, {"name": "Two Page Contract"}))).pages

    assert len(pages) == 2
    assert "CUSTOMER SIGNATURE" in (pages[0].extract_text() or "")
    assert "PRODUCT DETAILS" in (pages[1].extract_text() or "")
    assert sum(width / pdf_tiles.mm for width in pdf_tiles._QUO_COLS) == 194
    assert pdf_tiles.QUOTATION_PRODUCT_IMAGE_WIDTH_MM == 28


@pytest.mark.parametrize(("line", "offer", "rate_box", "net"), [
    ({"rate_sqft": 120, "box_sqft": 16}, 120, 1920, 9600),
    ({"rate_sqft": 170, "offer_rate": 120, "box_sqft": 12.5}, 120, 1500, 7500),
    ({"rate_sqft": 170, "offer_rate": 120, "box_sqft": 12.5,
      "rate_box": 1900, "unit_price": 1800, "net_amount": 8550,
      "catalog_price": 6000}, 120, 1500, 8550),
    ({"price_basis": "box", "rate_box": 200, "rate_sqft": 120, "box_sqft": 16}, 200, 200, 1000),
    ({"rate_sqft": 120, "box_sqft": 16, "unit_price": 0, "net_amount": 0}, 120, 1920, 0),
])
def test_tiles_pdf_uses_box_basis_and_preserves_saved_prices(line, offer, rate_box, net):
    text = _pdf_text({
        "customer_name": "Rate Basis",
        "items": [{"name": "Sandstone", "finish": "Matt", "size": "600x1200",
                   "qty": 5, "quantity_unit": "Box", **line}],
    })
    assert "Sandstone Matt 600x1200" in text
    assert "sq. ft./box" not in text.lower()
    assert f"₹ {offer:,.2f} ₹ {rate_box:,.2f} 5 box ₹ {net:,.2f}" in text


def test_tiles_quotation_paginates_products_and_places_saved_transport_before_totals():
    items = [
        {
            "qty": 10,
            "unit_price": 11160,
            "rate_sqft": 360,
            "offer_rate": 360,
            "rate_box": 11160,
            "box_sqft": 31,
            "quantity_unit": "Box",
            "pcs_per_box": "3",
            "name": f"Tile-{index:02}",
            "room": "Living",
            "size": "1200X2400",
        }
        for index in range(1, 15)
    ]
    total = sum(item["qty"] * item["unit_price"] for item in items)
    items[-1]["net_amount"] = 111100
    transportation_fee = 450
    discount = 500
    grand_total = total + transportation_fee - discount
    pages = PdfReader(BytesIO(build_tiles_quotation_pdf({
        "customer_name": "Overflow Contract",
        "items": items,
        "subtotal": total,
        "transportation_fee": transportation_fee,
        "discount_total": discount,
        "grand_total": grand_total,
    }, {"name": "Overflow Contract"}))).pages

    page_text = [" ".join((page.extract_text() or "").split()) for page in pages]
    assert len(pages) >= 3
    assert all("RATE / BOX" in detail for detail in page_text[1:])
    text = " ".join(page_text)
    assert all(text.count(item["name"]) == 1 for item in items)
    assert text.count("TRANSPORTATION") == 1
    assert text.count("₹ 450.00") == 1
    assert (
        "Tile-14 1200X2400 360 ₹ 360.00 ₹ 11,160.00 10 box ₹ 1,11,100.00 "
        "TRANSPORTATION ₹ 450.00 SUBTOTAL ₹ 15,62,400.00 DISCOUNT ₹ 500.00 TOTAL QUOTE ₹ 15,62,350.00"
    ) in page_text[-1]


def test_tiles_quotation_preserves_zero_saved_total():
    text = _pdf_text({
        "customer_name": "Zero Total",
        "items": [{"name": "Tile", "qty": 1, "unit_price": 100, "net_amount": 0}],
        "subtotal": 100,
        "discount_total": 100,
        "grand_total": 0,
    })
    assert "1 box ₹ 0.00 SUBTOTAL ₹ 100.00 DISCOUNT ₹ 100.00 TOTAL QUOTE ₹ 0.00" in text


def test_tiles_quotation_fills_in_missing_legacy_discount_totals():
    text = _pdf_text({
        "customer_name": "Legacy Discount",
        "items": [{"name": "Tile", "qty": 2, "unit_price": 150, "discount_pct": 10}],
        "transportation_fee": 50,
    })
    assert "2 box ₹ 270.00 TRANSPORTATION ₹ 50.00 SUBTOTAL ₹ 300.00 DISCOUNT ₹ 30.00 TOTAL QUOTE ₹ 320.00" in text


def test_tiles_po_final_retains_its_cover_and_detail_layout():
    pdf = build_tiles_quotation_pdf({
        "customer_name": "PO Final",
        "items": [{"name": "Tile", "qty": 2, "unit_price": 150}],
        "subtotal": 300,
        "transportation_fee": 50,
        "grand_total": 350,
        "_po_final": {"total": 350, "payable_total": 350},
    }, {})
    cover, detail = [" ".join((page.extract_text() or "").split()) for page in PdfReader(BytesIO(pdf)).pages]
    assert "PRICE & PAYMENT SUMMARY" in cover
    assert "TRANSPORTATION ₹ 50.00" in cover
    assert "RATE / BOX" not in detail
    assert "TRANSPORTATION" not in detail
    assert "2 box ₹ 300.00 TOTAL ₹ 300.00" in detail


def test_both_tile_documents_paginate_many_products_on_a4_without_stretching(monkeypatch):
    from reportlab.lib.pagesizes import A4
    monkeypatch.setattr(pdf_tiles, "prefetch_product_images", lambda _items: None)
    for builder in (pdf_tiles.build_tiles_selection_pdf, pdf_tiles.build_tiles_quotation_pdf):
        document = {"customer_name": "Pagination Customer", "address_snapshot": "Site address",
                    "items": [{"name": f"Tile {index}", "qty": 1, "unit_price": 100} for index in range(1, 41)]}
        pages = PdfReader(BytesIO(builder(document, {"name": "Pagination Customer"}))).pages
        assert len(pages) > 3
        for page in pages:
            assert abs(float(page.mediabox.width) - A4[0]) < 0.01
            assert abs(float(page.mediabox.height) - A4[1]) < 0.01
        text = " ".join(page.extract_text() or "" for page in pages)
        assert "Tile 1" in text and "Tile 40" in text


def test_tile_customer_and_reference_cells_grow_to_fit_wrapped_values():
    from reportlab.lib.units import mm
    styles = pdf_tiles._tiles_styles()
    short = pdf_tiles._meta_grid({"customer_name": "Name"}, {}, styles)
    long = pdf_tiles._meta_grid({"customer_name": "Long customer name " * 12,
                                 "address_snapshot": "Long site address " * 12,
                                 "reference_source": "Architect and interior studio reference " * 12}, {}, styles)
    short.wrap(194 * mm, 300 * mm)
    long.wrap(194 * mm, 300 * mm)
    assert long._rowHeights[1] > short._rowHeights[1]
    assert long._rowHeights[3] > short._rowHeights[3]
    assert all(height >= 7 * mm for height in (long._rowHeights[1], long._rowHeights[3]))


def test_selection_displays_piece_price_and_reference_and_staff():
    pdf = pdf_tiles.build_tiles_selection_pdf({
        "customer_name": "Selection", "reference_source": "Private Reference",
        "attended_by": "Attendant", "prepared_by": "Preparer",
        "items": [{"name": "Imported tile", "qty": 1, "quantity_unit": "Pieces", "rate_box": 160, "unit_price": 160}],
    }, {"name": "Selection"})
    text = " ".join(" ".join((page.extract_text() or "").split()) for page in PdfReader(BytesIO(pdf)).pages)
    assert "160.00" in text
    assert all(value in text for value in ("REFERENCE", "Private Reference", "ATTENDED BY", "Attendant", "PREPARED BY", "Preparer"))
    pages = PdfReader(BytesIO(pdf)).pages
    assert "Imported tile" not in (pages[0].extract_text() or "")
    assert "PRODUCT DETAILS" in (pages[1].extract_text() or "")
    assert "Imported tile" in (pages[1].extract_text() or "")


@pytest.mark.parametrize("address", ["Site", "Long address " * 12])
@pytest.mark.parametrize("generator", [build_tiles_quotation_pdf, pdf_tiles.build_tiles_selection_pdf])
def test_tiles_cover_fills_page_without_moving_products(address, generator):
    pdf = generator({"customer_name": "Customer", "address_snapshot": address,
                     "items": [{"name": "Tile", "qty": 1, "unit_price": 100}]}, {})
    pages = PdfReader(BytesIO(pdf)).pages
    assert len(pages) == 2
    signature_positions = []
    pages[0].extract_text(visitor_text=lambda text, cm, tm, font, size: signature_positions.append(cm[5] + tm[5]) if "CUSTOMER SIGNATURE" in text else None)
    assert signature_positions and 50 < signature_positions[0] < 130
    assert "PRODUCT DETAILS" not in (pages[0].extract_text() or "")
    assert "PRODUCT DETAILS" in (pages[1].extract_text() or "")
