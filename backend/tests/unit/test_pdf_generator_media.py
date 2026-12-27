"""Regression tests for upright quotation product images and fit geometry."""

from io import BytesIO
from math import atan2, ceil, cos, sin
from pathlib import Path
import shutil
import subprocess

from PIL import Image as PILImage
import pymupdf
from pypdf import PdfReader
import pytest

import pdf_generator
import pdf_tiles


def _png_bytes(width: int, height: int) -> bytes:
    image = PILImage.new("RGB", (width, height), "red")
    out = BytesIO()
    image.save(out, format="PNG")
    return out.getvalue()


def _jpeg_with_orientation(width: int, height: int, orientation: int) -> bytes:
    image = PILImage.new("RGB", (width, height), "blue")
    exif = PILImage.Exif()
    exif[274] = orientation
    out = BytesIO()
    image.save(out, format="JPEG", exif=exif)
    return out.getvalue()


def _render_pdf_pages(pdf: bytes, output_dir: Path) -> list[Path]:
    """Rasterize a generated PDF so layout regressions are tested as pixels."""
    source = output_dir / "quotation.pdf"
    source.write_bytes(pdf)
    subprocess.run(
        ["pdftoppm", "-png", "-r", "96", str(source), str(output_dir / "page")],
        check=True,
        capture_output=True,
    )
    return sorted(output_dir.glob("page-*.png"))


def test_contain_box_centers_a_horizontal_product_image():
    assert callable(getattr(pdf_generator, "contain_box", None))
    x, y, width, height = pdf_generator.contain_box(1200, 600, 180, 90, 6)

    assert width == 156
    assert height == 78
    assert x == 12
    assert y == 6


def test_sanitary_pdf_filename_uses_customer_date_and_document_kind():
    doc = {"doc_date": "29-10-2026"}
    assert pdf_generator.quotation_pdf_filename("myrubai", doc) == "myrubai 29-10-2026 quotation PDF.pdf"
    assert pdf_generator.quotation_pdf_filename('  Myruba / Sons  ', doc) == "Myruba Sons 29-10-2026 quotation PDF.pdf"


def test_pdf_filenames_use_india_creation_date_and_keep_selection_distinct():
    doc = {"customer_name": "Client", "created_at": "2026-10-28T20:00:00Z", "doc_type": "tiles_selection"}
    assert pdf_tiles.tiles_pdf_filename(doc) == "Client 29-10-2026 selection PDF.pdf"
    assert pdf_tiles.tiles_pdf_filename({**doc, "doc_type": "tiles_quotation"}) == "Client 29-10-2026 quotation PDF.pdf"
    assert pdf_generator.quotation_pdf_filename('  /  ', doc) == "Customer 29-10-2026 quotation PDF.pdf"



def test_cover_uses_supplied_logos_on_a4():
    quotation = {
        "number": "LOGO-1", "items": [{"room": "Bath", "sku": "WC-1", "name": "WC", "qty": 1, "unit_price": 1000}],
        "subtotal": 1000, "grand_total": 1000,
    }
    pages = PdfReader(BytesIO(pdf_generator.build_quotation_pdf(quotation, {"name": "Logo QA"}))).pages
    cover = pages[0]
    assert len(pages) == 2
    assert float(cover.mediabox.height) == float(pages[1].mediabox.height)
    assert len(cover.images) >= 11  # House mark plus all ten partner marks.
    assert pdf_generator.BRAND_PARTNERS[0][-2:] == ("vitra", "verantes_living")
    text = cover.extract_text() or ""
    assert "OUR BRAND PARTNERS" in text
    assert all(name not in text for name in ("GROHE", "hansgrohe", "GEBERIT", "QUTONE", "IMPORTED FURNITURE"))


def test_product_photo_whitespace_is_trimmed_but_diagram_is_left_untouched():
    image = PILImage.new("RGB", (300, 200), "white")
    for x in range(110, 191):
        for y in range(40, 161):
            image.putpixel((x, y), (180, 30, 30))
    buffer = BytesIO()
    image.save(buffer, format="PNG")
    photo = pdf_generator._ProductImageFrame(buffer.getvalue(), 20, 20)
    diagram = pdf_generator._ProductImageFrame(buffer.getvalue(), 20, 20, trim_whitespace=False)
    assert photo.source_width < diagram.source_width
    assert photo.source_height < diagram.source_height


def test_pdf_money_uses_an_unbreakable_indian_currency_prefix_and_digit_grouping():
    assert pdf_generator.format_indian_money(12345678.9) == "1,23,45,678.90"
    assert pdf_generator.format_indian_money(-1000) == "-1,000.00"
    money = pdf_generator._standard_money(12345678.9)
    assert "&nbsp;1,23,45,678.90" in money
    assert "₹" in money if pdf_generator.RUPEE_FONT else "Rs." in money


def test_standard_pdf_prints_indian_currency_for_large_amounts():
    pdf = pdf_generator.build_quotation_pdf(
        {
            "customer_name": "Indian Currency Contract",
            "items": [{"sku": "INR-1", "name": "Premium Fixture", "room": "Bath", "qty": 1, "unit_price": 12345678.9}],
            "subtotal": 12345678.9,
            "grand_total": 12345678.9,
        },
        {"name": "Indian Currency Contract"},
    )
    text = " ".join(page.extract_text() or "" for page in PdfReader(BytesIO(pdf)).pages)
    assert "1,23,45,678.90" in text


def test_numeric_dimension_text_is_omitted_from_description():
    pdf = pdf_generator.build_quotation_pdf(
        {
            "customer_name": "Dimension Contract",
            "items": [
                {"sku": "DIM-1", "name": "Basin", "room": "Bath", "qty": 1, "unit_price": 1000,
                 "dimension": "600 x 400 mm", "exclude_dimension": False},
                {"sku": "DIM-2", "name": "WC", "room": "Bath", "qty": 1, "unit_price": 1000,
                 "dimension": "720 x 360 mm", "exclude_dimension": True},
            ],
            "subtotal": 2000, "grand_total": 2000,
        },
        {"name": "Dimension Contract"},
    )
    text = " ".join(page.extract_text() or "" for page in PdfReader(BytesIO(pdf)).pages)
    assert "600 x 400 mm" not in text
    assert "720 x 360 mm" not in text
    assert "DIMENSIONS" not in text


def test_dimension_diagrams_and_seat_cover_stay_on_item_page(monkeypatch):
    captured = []
    original_img = pdf_generator._img

    def capture_img(url, **kwargs):
        captured.append((url, kwargs))
        return original_img(url, **kwargs)

    monkeypatch.setattr(pdf_generator, "_remote_image_bytes", lambda _url: _png_bytes(180, 100))
    monkeypatch.setattr(pdf_generator, "_img", capture_img)
    item = {
        "sku": "MEDIA-1", "name": "Seat", "room": "Bath", "qty": 1, "unit_price": 1000,
        "image": "https://example.test/product.png",
        "dimension_image_urls": ["https://example.test/diagram.png"],
        "seat_cover_image_urls": ["https://example.test/seat.png"],
        "dimension": "Forbidden dimension label",
    }
    quotation = {"customer_name": "Media", "items": [item], "subtotal": 1000, "grand_total": 1000, "include_dimensions": True}
    pages = PdfReader(BytesIO(pdf_generator.build_quotation_pdf(quotation, {"name": "Media"}))).pages

    assert len(pages) == 2
    assert "DIMENSIONS" in (pages[1].extract_text() or "")
    assert "Forbidden dimension label" not in (pages[1].extract_text() or "")
    assert [url for url, _ in captured] == [item["image"], item["seat_cover_image_urls"][0], item["dimension_image_urls"][0]]
    assert all(kwargs["width_mm"] == pdf_generator._pw(pdf_generator.DETAIL_MEDIA_FRAME_WIDTH_MM) for _, kwargs in captured)


def test_seat_cover_renders_without_dimension_column_enabled(monkeypatch):
    captured = []
    original_img = pdf_generator._img
    monkeypatch.setattr(pdf_generator, "_remote_image_bytes", lambda _url: _png_bytes(180, 100))

    def capture_img(url, **kwargs):
        captured.append(url)
        return original_img(url, **kwargs)

    monkeypatch.setattr(pdf_generator, "_img", capture_img)
    item = {"sku": "SEAT-1", "name": "Seat", "room": "Bath", "qty": 1, "unit_price": 1000,
            "image": "https://example.test/product.png", "seat_cover_image_urls": ["https://example.test/seat.png"],
            "dimension_image_urls": ["https://example.test/diagram.png"]}
    pdf = pdf_generator.build_quotation_pdf(
        {"customer_name": "Seat", "items": [item], "subtotal": 1000, "grand_total": 1000, "include_dimensions": False},
        {"name": "Seat"},
    )
    assert len(PdfReader(BytesIO(pdf)).pages) == 2
    assert "DIMENSIONS" not in PdfReader(BytesIO(pdf)).pages[1].extract_text()
    assert captured == [item["image"], item["seat_cover_image_urls"][0]]


@pytest.mark.parametrize("include_dimensions,has_diagram,excluded,expected", [
    (False, True, False, False),
    (True, False, False, False),
    (True, True, True, False),
    (True, True, False, True),
])
@pytest.mark.parametrize("discounted", [False, True])
def test_dimension_column_requires_enabled_and_included_diagrams(
    monkeypatch, include_dimensions, has_diagram, excluded, expected, discounted,
):
    monkeypatch.setattr(pdf_generator, "_remote_image_bytes", lambda _url: _png_bytes(180, 100))
    item = {
        "sku": "DIM-COLUMN", "name": "Basin", "room": "Bath", "qty": 1,
        "unit_price": 1000, "discount_pct": 10 if discounted else 0,
        "exclude_dimension": excluded,
        "dimension_image_urls": ["https://example.test/diagram.png"] if has_diagram else [],
    }
    pdf = pdf_generator.build_quotation_pdf(
        {"items": [item], "include_dimensions": include_dimensions, "subtotal": 1000, "grand_total": 900 if discounted else 1000},
        {"name": "Dimensions"},
    )
    pages = PdfReader(BytesIO(pdf)).pages
    assert len(pages) == 2
    text = pages[1].extract_text() or ""
    assert ("DIMENSIONS" in text) == expected
    assert "DIM-COLUMN" in text
    assert ("900.00" if discounted else "1,000.00") in text


@pytest.mark.parametrize("include_dimensions", [False, True])
def test_discounted_pdf_keeps_currency_digits_and_mrp_headers_on_single_lines(monkeypatch, include_dimensions):
    monkeypatch.setattr(pdf_generator, "_remote_image_bytes", lambda _url: _png_bytes(180, 100))
    pdf = pdf_generator.build_quotation_pdf(
        {"items": [{"sku": "LARGE-MRP", "name": "Premium Fixture", "room": "Bath", "qty": 2,
                    "unit_price": 12345678.9, "mrp": 12345678.9, "discount_pct": 10,
                    "dimension_image_urls": ["https://example.test/diagram.png"]}],
         "include_dimensions": include_dimensions, "subtotal": 24691357.8, "grand_total": 22222222.02},
        {"name": "Single Line"},
    )
    # pypdf 7 joins adjacent cells on the same baseline. Inspect rendered lines instead.
    with pymupdf.open(stream=pdf, filetype="pdf") as document:
        lines = [line.strip() for line in document[1].get_text().splitlines()]
    assert "MRP" in lines
    assert "MRP TOTAL" in lines
    prefix = "₹" if pdf_generator.RUPEE_FONT else "Rs."
    for amount in ("1,23,45,678.90", "2,46,91,357.80", "1,11,11,111.01", "2,22,22,222.02"):
        assert f"{prefix} {amount}" in lines


def test_main_seat_photo_is_not_duplicated_and_multiple_diagrams_fit(monkeypatch):
    captured = []
    original_img = pdf_generator._img
    monkeypatch.setattr(pdf_generator, "_remote_image_bytes", lambda _url: _png_bytes(180, 100))

    def capture_img(url, **kwargs):
        captured.append(url)
        return original_img(url, **kwargs)

    monkeypatch.setattr(pdf_generator, "_img", capture_img)
    diagram_urls = [f"https://example.test/diagram-{index}.png" for index in range(4)]
    item = {"sku": "DIAGRAM-1", "name": "Seat", "room": "Bath", "qty": 1, "unit_price": 1000,
            "image": "https://example.test/seat.png", "seat_cover_image_urls": ["https://example.test/seat.png"],
            "dimension_image_urls": diagram_urls}
    pdf = pdf_generator.build_quotation_pdf(
        {"customer_name": "Diagrams", "items": [item], "subtotal": 1000, "grand_total": 1000, "include_dimensions": True},
        {"name": "Diagrams"},
    )
    assert len(PdfReader(BytesIO(pdf)).pages) == 2
    assert captured == [item["image"], *diagram_urls]


def test_standard_item_tables_scale_into_portrait_printable_width():
    source = Path(pdf_generator.__file__).read_text()

    assert "PORTRAIT_SCALE" in source
    assert "item_widths = [_pw(v) * mm" in source


def test_sanitary_item_text_columns_are_center_aligned():
    """Article, description, rate and total must share the table's center axis."""
    source = Path(pdf_generator.__file__).read_text()

    assert '"itemDescription", parent=base["Normal"], fontName="Helvetica", fontSize=MIN_DETAIL_FONT_SIZE_PT, leading=8.5, textColor=INK, alignment=1' in source
    assert '"itemSku", parent=base["Normal"], fontName="Helvetica", fontSize=MIN_DETAIL_FONT_SIZE_PT, leading=8.2, textColor=INK, alignment=1' in source
    assert '"itemMoney", parent=base["Normal"], fontName="Helvetica", fontSize=MIN_DETAIL_FONT_SIZE_PT, leading=8.2, textColor=INK, alignment=1' in source


def test_standard_pdf_keeps_supplied_terms_enquiries_and_signature_on_page_one():
    quotation = {
        "customer_name": "Page One Contract",
        "items": [{"sku": "ART-100", "name": "Wall Mixer", "room": "Master Bath", "qty": 1, "unit_price": 1000}],
        "rooms": ["Master Bath"], "subtotal": 1000, "grand_total": 1000,
        "address_snapshot": "Rajkot, Gujarat - detailed delivery address",
    }

    pages = PdfReader(BytesIO(pdf_generator.build_quotation_pdf(quotation, {"name": "Page One Contract"}))).pages
    first_page_text = pages[0].extract_text()

    assert "TERMS & CONDITIONS" in first_page_text
    assert "For general enquiries" in first_page_text
    assert "CUSTOMER SIGNATURE & DATE" in first_page_text
    assert len(pages) == 2


def test_three_products_in_one_room_share_a_single_detail_page():
    """The compact image frame keeps a typical three-item room together."""
    items = [
        {"sku": f"MB-{index}", "name": f"Master Bathroom Product {index}", "room": "Master Bathroom", "qty": 1, "unit_price": 1000}
        for index in range(1, 4)
    ]
    quotation = {"customer_name": "Master Bath", "items": items, "rooms": ["Master Bathroom"], "subtotal": 3000, "grand_total": 3000}

    pages = PdfReader(BytesIO(pdf_generator.build_quotation_pdf(quotation, {"name": "Master Bath"}))).pages

    assert len(pages) == 2  # cover + one room-detail page
    detail_text = pages[1].extract_text() or ""
    assert all(item["sku"] in detail_text for item in items)
    assert pdf_generator._max_item_rows_per_page() == 10


def test_sanitary_pdf_uses_persisted_tile_order_within_each_area():
    """PDF rows must reflect the staff canvas order, not incidental API order."""
    items = [
        {"sku": "LAST", "name": "Last", "room": "Master", "sort_order": 30, "qty": 1, "unit_price": 1000},
        {"sku": "FIRST", "name": "First", "room": "Master", "sort_order": 10, "qty": 1, "unit_price": 1000},
        {"sku": "MIDDLE", "name": "Middle", "room": "Master", "sort_order": 20, "qty": 1, "unit_price": 1000},
    ]
    pages = PdfReader(BytesIO(pdf_generator.build_quotation_pdf(
        {"customer_name": "Ordered", "items": items, "subtotal": 3000, "grand_total": 3000},
        {"name": "Ordered"},
    ))).pages
    detail = pages[1].extract_text() or ""

    assert detail.index("FIRST") < detail.index("MIDDLE") < detail.index("LAST")


def test_sanitary_detail_pages_continue_after_six_products_and_start_each_area_fresh():
    """A room continuation consumes its own pages; a new area never shares one."""
    primary_area = [
        {"sku": f"BATH-1-{index:02}", "name": f"Bathroom One Product {index}", "room": "Bathroom One", "qty": 1, "unit_price": 1000}
        for index in range(1, 21)
    ]
    next_area = [{"sku": "BATH-2-01", "name": "Bathroom Two Product", "room": "Bathroom Two", "qty": 1, "unit_price": 1000}]
    quotation = {
        "customer_name": "Seventeen Per Page", "items": primary_area + next_area,
        "rooms": ["Bathroom One", "Bathroom Two"], "subtotal": 21000, "grand_total": 21000,
    }

    pages = PdfReader(BytesIO(pdf_generator.build_quotation_pdf(quotation, {"name": "Seventeen Per Page"}))).pages
    page_text = [page.extract_text() or "" for page in pages]

    assert len(pages) == 4  # portrait cover + two Bathroom One pages + Bathroom Two
    assert all(item["sku"] in page_text[1] for item in primary_area[:10])
    assert all(item["sku"] not in page_text[1] for item in primary_area[10:])
    assert all(item["sku"] in page_text[2] for item in primary_area[10:20])
    assert "AREA 1: Bathroom One" in page_text[2]
    assert "(continued)" in page_text[2]
    assert "AREA 2: Bathroom Two" in page_text[3]
    assert "BATH-2-01" in page_text[3]


def test_seventeen_long_products_continue_without_clipping_or_blank_pages():
    items = [
        {
            "sku": f"LONG-{index}-" + "SKU" * 40,
            "name": "Premium wall-mounted sanitary fitting " * 30,
            "description": "Long description " * 50,
            "finish": "Brushed nickel with a deliberately verbose factory colour name " * 8,
            "room": "Master suite bathroom with a deliberately verbose room name " * 6,
            "qty": 1,
            "unit_price": 1000,
        }
        for index in range(17)
    ]
    quotation = {"customer_name": "Long detail rows", "items": items, "subtotal": 17000, "grand_total": 17000}

    pages = PdfReader(BytesIO(pdf_generator.build_quotation_pdf(quotation, {"name": "Long detail rows"}))).pages

    # A readable six-row frame makes the seventeenth product a continuation,
    # rather than squeezing 17 rows into one unsafe page.
    assert len(pages) >= 3
    text = "\n".join(page.extract_text() or "" for page in pages[1:])
    assert "LONG-0" in text and "LONG-16" in text
    assert "…" in text


@pytest.mark.parametrize("page_width,page_height", [pdf_generator.LANDSCAPE_A4, pdf_generator.PORTRAIT_A4, (595, 609)])
def test_watermark_geometry_fills_the_diagonal_without_clipping(page_width, page_height):
    x, y, width, height = pdf_generator.watermark_geometry(page_width, page_height)

    assert height == pytest.approx(width / pdf_generator.LOGO_RATIO)
    assert x + width / 2 == pytest.approx(page_width / 2)
    assert y + height / 2 == pytest.approx(page_height / 2)
    angle = atan2(page_height, page_width)
    rotated_width = width * cos(angle) + height * sin(angle)
    rotated_height = width * sin(angle) + height * cos(angle)
    available_width = page_width - 2 * pdf_generator.WATERMARK_PAGE_INSET
    available_height = page_height - 2 * pdf_generator.WATERMARK_PAGE_INSET
    assert rotated_width <= available_width + 0.001
    assert rotated_height <= available_height + 0.001
    # At least one edge is at the printable limit: the logo cannot grow.
    assert max(rotated_width / available_width, rotated_height / available_height) == pytest.approx(1)
    assert pdf_generator.watermark_angle(page_width, page_height) == pytest.approx(angle * 180 / 3.141592653589793)


def test_cover_and_detail_pages_retain_logo_artwork():
    quotation = {
        "customer_name": "Watermark contract",
        "items": [{"sku": "WM-1", "name": "Mixer", "room": "Bath", "qty": 1, "unit_price": 1000}],
        "subtotal": 1000,
        "grand_total": 1000,
    }
    pages = PdfReader(BytesIO(pdf_generator.build_quotation_pdf(quotation, {"name": "Watermark contract"}))).pages

    # The logo XObject is reused, but each page must invoke it in its stream.
    assert all(b"/FormXob" in page.get_contents().get_data() for page in pages)


@pytest.mark.parametrize("count", [1, 3, 7, 9, 17, 18])
def test_sanitary_detail_pagination_covers_required_product_counts(count):
    """A readable fixed frame paginates predictably without filler rows."""
    items = [
        {"sku": f"FILL-{count}-{index}", "name": "Bathroom Product", "room": "Bath", "qty": 1, "unit_price": 1000}
        for index in range(count)
    ]
    pages = PdfReader(BytesIO(pdf_generator.build_quotation_pdf(
        {"customer_name": "Adaptive layout", "items": items, "rooms": ["Bath"], "subtotal": count * 1000, "grand_total": count * 1000},
        {"name": "Adaptive layout"},
    ))).pages
    assert len(pages) == 1 + ceil(count / pdf_generator._max_item_rows_per_page())
    assert all(item["sku"] in "\n".join(page.extract_text() or "" for page in pages) for item in items)


def test_two_product_sanitary_page_uses_compact_rows_not_a_full_page_layout():
    row_height = pdf_generator._item_row_height_mm(2)
    usable = (
        pdf_generator.PAGE_H_MM - pdf_generator.TOP_MARGIN_MM
        - pdf_generator.BOTTOM_MARGIN_MM - pdf_generator.DETAIL_BOTTOM_SAFETY_MM
        - pdf_generator.AREA_HEADER_BLOCK_MM
        - pdf_generator.ITEM_HEADER_ROW_MM - pdf_generator.ITEM_TOTAL_ROW_MM
    )

    assert row_height == pdf_generator.COMPACT_SPARSE_ITEM_ROW_MM
    assert 2 * row_height < usable


@pytest.mark.skipif(shutil.which("pdftoppm") is None, reason="Poppler pdftoppm is required for PDF raster regression testing")
@pytest.mark.parametrize("count,discounted,expected_pages", [
    (1, False, 2), (3, False, 2), (7, True, 2), (9, True, 2), (17, True, 3), (18, False, 3),
])
def test_sanitary_pdf_raster_regressions_cover_counts_discount_and_image_orientations(
    monkeypatch, tmp_path, count, discounted, expected_pages,
):
    """Rendered pixels retain all rows with no unexpected blank PDF page."""
    monkeypatch.setattr(pdf_generator, "_remote_image_bytes", lambda url: _png_bytes(80, 140) if "portrait" in url else _png_bytes(140, 80))
    items = [
        {
            "sku": f"RASTER-{index}", "name": "Long product name " * 8,
            "description": "Detailed description " * 12, "finish": "Brushed nickel " * 6,
            "room": "Main Bathroom", "qty": 1, "unit_price": 1000,
            "discount_pct": 10 if discounted else 0,
            "image": f"https://cdn.example.test/{'portrait' if index % 2 else 'landscape'}.png",
        }
        for index in range(count)
    ]
    quotation = {"customer_name": "Raster regression", "items": items, "subtotal": count * 1000, "grand_total": count * (900 if discounted else 1000)}
    pages = _render_pdf_pages(pdf_generator.build_quotation_pdf(quotation, {"name": "Raster regression"}), tmp_path)

    assert len(pages) == expected_pages
    for page in pages:
        with PILImage.open(page) as image:
            assert image.height > image.width
            # An all-white page indicates an unwanted blank rendering page.
            assert image.getbbox() is not None


def _text_positions(page, tokens: set[str]) -> dict[str, list[float]]:
    """Return PDF-space y coordinates for important detail-page text."""
    positions = {token: [] for token in tokens}

    def capture(text, cm, tm, _font_dict, _font_size):
        for token in tokens:
            if token in text:
                # Table cells use a local text matrix; the graphics-state
                # translation carries its page-relative position.
                positions[token].append(float(cm[5] + tm[5]))

    page.extract_text(visitor_text=capture)
    return positions


@pytest.mark.skipif(shutil.which("pdftoppm") is None, reason="Poppler pdftoppm is required for PDF raster regression testing")
def test_detail_pages_repeat_chrome_keep_content_inside_safe_bounds_and_preserve_totals(monkeypatch, tmp_path):
    """Rendered multi-room PDF has no blank, clipped, or footer-colliding detail page."""
    monkeypatch.setattr(
        pdf_generator, "_remote_image_bytes",
        lambda url: _png_bytes(80, 150) if "portrait" in url else _png_bytes(150, 80),
    )
    ensuite = [
        {
            "sku": f"ENS-{index:02}", "name": "Thermostatic shower mixer with handset",
            "description": "Premium thermostatic shower mixer with exposed control and handset.",
            "room": "Ensuite Bathroom", "qty": 2, "unit_price": 1234.5,
            "image": f"https://cdn.example.test/{'portrait' if index % 2 else 'landscape'}.png",
        }
        for index in range(7)
    ]
    guest = [
        {"sku": f"GUEST-{index}", "name": "Wall mounted basin mixer", "room": "Guest Bathroom", "qty": 1,
         "unit_price": 999, "image": "https://cdn.example.test/landscape.png"}
        for index in range(3)
    ]
    quotation = {
        "customer_name": "Boundary QA", "items": ensuite + guest,
        "rooms": ["Ensuite Bathroom", "Guest Bathroom"],
        "subtotal": 20280, "grand_total": 20280,
    }
    pdf = pdf_generator.build_quotation_pdf(quotation, {"name": "Boundary QA"})
    pages = PdfReader(BytesIO(pdf)).pages
    rendered = _render_pdf_pages(pdf, tmp_path)

    assert len(pages) == len(rendered) == 3  # portrait cover + Ensuite + Guest Bathroom
    detail_text = [page.extract_text() or "" for page in pages[1:]]
    assert "AREA 1: Ensuite Bathroom" in " ".join(detail_text[0].split())
    assert "AREA 2: Guest Bathroom" in " ".join(detail_text[1].split())
    assert all("PRODUCT IMAGE" in " ".join(text.split()) and "Buildcon House" in text and "TOTAL" in text for text in detail_text)
    assert "20,280.00" in pages[0].extract_text()
    assert all((page.extract_text() or "").strip() for page in pages)

    footer_ceiling = 20 * pdf_generator.mm
    content_ceiling = pdf_generator.PORTRAIT_A4[1] - (pdf_generator.TOP_MARGIN_MM * pdf_generator.mm)
    expected = [{f"ENS-{index:02}" for index in range(7)}, {"GUEST-0", "GUEST-1", "GUEST-2"}]
    for page, tokens in zip(pages[1:], expected, strict=True):
        positions = _text_positions(page, tokens | {"TOTAL"})
        for token in tokens | {"TOTAL"}:
            assert positions[token], f"{token} was not rendered on its expected page"
            assert all(footer_ceiling < y < content_ceiling for y in positions[token]), f"{token} crossed a safe boundary: {positions[token]}"


def test_detail_copy_is_never_below_the_print_minimum_and_full_fitting_skus_survive():
    source = Path(pdf_generator.__file__).read_text()
    assert pdf_generator.MIN_DETAIL_FONT_SIZE_PT == 7.5
    assert "fontSize=5" not in source
    assert "size='5" not in source

    sku = "FIT-ARTICLE-2026-ABCD-123456"
    pdf = pdf_generator.build_quotation_pdf(
        {"customer_name": "SKU QA", "items": [{"sku": sku, "name": "Compact mixer", "room": "Bath", "qty": 1, "unit_price": 1000}], "subtotal": 1000, "grand_total": 1000},
        {"name": "SKU QA"},
    )
    normalized = "".join((PdfReader(BytesIO(pdf)).pages[1].extract_text() or "").split()).replace("-", "")
    assert sku.replace("-", "") in normalized


def test_missing_and_corrupt_product_images_use_a_clean_matching_placeholder(monkeypatch):
    monkeypatch.setattr(pdf_generator, "_remote_image_bytes", lambda url: b"not an image" if url else None)
    unavailable = pdf_generator._img(None)
    corrupt = pdf_generator._img("https://cdn.example.test/corrupt.png")
    assert isinstance(unavailable, pdf_generator._ImageUnavailableFrame)
    assert isinstance(corrupt, pdf_generator._ImageUnavailableFrame)
    assert (unavailable.drawWidth, unavailable.drawHeight) == (corrupt.drawWidth, corrupt.drawHeight)

    pdf = pdf_generator.build_quotation_pdf(
        {"customer_name": "Missing media", "items": [
            {"sku": "NO-IMAGE", "name": "Basin mixer", "room": "Bath", "qty": 1, "unit_price": 1000},
            {"sku": "BAD-IMAGE", "name": "Shower mixer", "room": "Bath", "qty": 1, "unit_price": 1000, "image": "https://cdn.example.test/corrupt.png"},
        ], "subtotal": 2000, "grand_total": 2000},
        {"name": "Missing media"},
    )
    assert (PdfReader(BytesIO(pdf)).pages[1].extract_text() or "").count("Image unavailable") == 2


def test_pdf_image_bytes_preserve_portrait_sources_for_contain_fit():
    source = _png_bytes(60, 120)

    assert callable(getattr(pdf_generator, "_prepare_image_bytes", None))
    prepared = pdf_generator._prepare_image_bytes(source)

    with PILImage.open(BytesIO(prepared)) as image:
        assert image.size == (60, 120)


def test_pdf_image_bytes_force_landscape_flag_does_not_rotate_source_pixels():
    source = _png_bytes(192, 120)

    prepared = pdf_generator._prepare_image_bytes(source, force_landscape=True)

    with PILImage.open(BytesIO(prepared)) as image:
        assert image.size == (192, 120)


def test_pdf_img_contains_a_portrait_source_inside_a_landscape_frame(monkeypatch):
    monkeypatch.setattr(pdf_generator, "_remote_image_bytes", lambda _url: _png_bytes(60, 120))

    image = pdf_generator._img("https://example.test/product.png")

    assert image.drawWidth == pdf_generator.STANDARD_PRODUCT_IMAGE_WIDTH_MM * pdf_generator.mm
    assert image.drawHeight == pdf_generator.STANDARD_PRODUCT_IMAGE_HEIGHT_MM * pdf_generator.mm
    prepared = pdf_generator._prepare_image_bytes(_png_bytes(60, 120))
    with PILImage.open(BytesIO(prepared)) as normalized:
        assert normalized.size == (60, 120)


def test_exif_orientation_six_is_honored_once():
    source = _jpeg_with_orientation(60, 120, 6)

    prepared = pdf_generator._prepare_image_bytes(source)

    with PILImage.open(BytesIO(prepared)) as image:
        assert image.size == (120, 60)


def test_exif_orientation_eight_is_honored_once():
    source = _jpeg_with_orientation(60, 120, 8)

    prepared = pdf_generator._prepare_image_bytes(source)

    with PILImage.open(BytesIO(prepared)) as image:
        assert image.size == (120, 60)


def test_large_pdf_photo_is_prefetched_at_print_resolution_with_exif(monkeypatch):
    url = "https://cdn.test/large.jpg"
    source = _jpeg_with_orientation(1200, 2400, 6)
    monkeypatch.setattr(pdf_generator, "_remote_image_bytes", lambda _url: source)

    images = pdf_generator.prefetch_product_images([{"image": url}])

    with PILImage.open(BytesIO(images[url])) as image:
        assert image.size == (pdf_generator.MAX_PRINT_IMAGE_EDGE, pdf_generator.MAX_PRINT_IMAGE_EDGE // 2)
        assert image.getexif().get(274, 1) == 1
    frame = pdf_generator._img(url, image_bytes=images, trim_whitespace=False)
    assert frame.source_width == pdf_generator.MAX_PRINT_IMAGE_EDGE
    assert frame.reader is not frame.reader


def test_sanitary_keeps_portrait_while_tile_pdfs_retain_existing_presentation(monkeypatch):
    """Only the sanitary canvas preservation rule changes orientation policy."""
    monkeypatch.setattr(pdf_generator, "_remote_image_bytes", lambda _url: _png_bytes(60, 120))
    original_img = pdf_generator._img
    rendered_sizes: list[tuple[float, float]] = []
    source_sizes: list[tuple[int, int]] = []
    requested_boxes: list[tuple[float, float]] = []
    cover_values: list[bool] = []

    def capture_img(*args, **kwargs):
        requested_boxes.append((
            kwargs.get("width_mm", pdf_generator.STANDARD_PRODUCT_IMAGE_WIDTH_MM),
            kwargs.get("height_mm", pdf_generator.STANDARD_PRODUCT_IMAGE_HEIGHT_MM),
        ))
        cover_values.append(bool(kwargs.get("cover", False)))
        image = original_img(*args, **kwargs)
        rendered_sizes.append((image.drawWidth, image.drawHeight))
        source_sizes.append((image.source_width, image.source_height))
        return image

    monkeypatch.setattr(pdf_generator, "_img", capture_img)
    item = {
        "image": "https://example.test/portrait.png", "sku": "UPRIGHT-1",
        "name": "Upright Product", "room": "Living", "qty": 1,
        "unit_price": 1000, "rate_sqft": 100, "rate_box": 1000,
        "offer_rate": 100, "net_amount": 1000, "quantity_unit": "Box",
    }
    standard = {"customer_name": "PDF Test", "items": [item], "subtotal": 1000, "grand_total": 1000}
    tiles = {**standard, "doc_date": "12-08-2026"}

    assert pdf_generator.build_quotation_pdf(standard, {"name": "PDF Test"}).startswith(b"%PDF-")
    assert pdf_tiles.build_tiles_selection_pdf(tiles, {"name": "PDF Test"}).startswith(b"%PDF-")
    assert pdf_tiles.build_tiles_quotation_pdf(tiles, {"name": "PDF Test"}).startswith(b"%PDF-")
    assert len(rendered_sizes) == 3
    assert source_sizes == [(60, 120), (120, 60), (120, 60)]
    assert all(width > height for width, height in requested_boxes[1:])
    assert requested_boxes == [
        (pdf_generator._pw(pdf_generator.DETAIL_MEDIA_FRAME_WIDTH_MM), pdf_generator._pw(pdf_generator.DETAIL_MEDIA_FRAME_HEIGHT_MM)),
        (pdf_tiles.SELECTION_PRODUCT_IMAGE_WIDTH_MM, pdf_tiles.SELECTION_PRODUCT_IMAGE_HEIGHT_MM),
        (pdf_tiles.QUOTATION_PRODUCT_IMAGE_WIDTH_MM, pdf_tiles.QUOTATION_PRODUCT_IMAGE_HEIGHT_MM),
    ]
    assert all(width > 0 and height > 0 for width, height in rendered_sizes)
    assert cover_values == [False, True, True]
    assert all(
        (width, height) == (box_width * pdf_generator.mm, box_height * pdf_generator.mm)
        for (width, height), (box_width, box_height) in zip(rendered_sizes, requested_boxes, strict=True)
    )


@pytest.mark.parametrize("count", [1, 3, 6, 7, 17])
def test_sanitary_pages_use_one_large_contained_image_frame(monkeypatch, count):
    """Image geometry is stable across sparse rooms and continuations."""
    monkeypatch.setattr(pdf_generator, "_remote_image_bytes", lambda _url: _png_bytes(140, 80))
    images = []
    original_img = pdf_generator._img

    def capture_img(*args, **kwargs):
        image = original_img(*args, **kwargs)
        images.append((image, kwargs))
        return image

    monkeypatch.setattr(pdf_generator, "_img", capture_img)
    items = [
        {"image": f"https://example.test/{index}.png", "sku": f"SPARSE-{index}", "name": "Mixer", "room": "Bath", "qty": 1, "unit_price": 1000}
        for index in range(count)
    ]
    pdf_generator.build_quotation_pdf(
        {"customer_name": "Sparse", "items": items, "subtotal": count * 1000, "grand_total": count * 1000},
        {"name": "Sparse"},
    )

    assert len(images) == count
    for image, kwargs in images:
        assert kwargs["width_mm"] == pdf_generator._pw(pdf_generator.DETAIL_MEDIA_FRAME_WIDTH_MM)
        assert kwargs["height_mm"] == pdf_generator._pw(pdf_generator.DETAIL_MEDIA_FRAME_HEIGHT_MM)
        assert image.drawWidth == pdf_generator._pw(pdf_generator.DETAIL_MEDIA_FRAME_WIDTH_MM) * pdf_generator.mm
        assert image.drawHeight == pdf_generator._pw(pdf_generator.DETAIL_MEDIA_FRAME_HEIGHT_MM) * pdf_generator.mm


def test_portrait_product_frame_fits_inside_its_scaled_table_column():
    """A product image must never intrude into article/rate cells."""
    image_frame = pdf_generator._pw(pdf_generator.DETAIL_MEDIA_FRAME_WIDTH_MM)
    image_column = pdf_generator._pw(33)
    # More than one millimetre remains for ReportLab's 1 pt side paddings.
    assert image_frame + 1 <= image_column


def test_every_quotation_pdf_is_portrait_a4(monkeypatch):
    monkeypatch.setattr(pdf_generator, "_remote_image_bytes", lambda _url: _png_bytes(60, 120))
    item = {
        "image": "https://example.test/portrait.png", "sku": "LANDSCAPE-1",
        "name": "Portrait Source", "room": "Living", "qty": 1,
        "unit_price": 1000, "rate_sqft": 100, "rate_box": 1000,
        "offer_rate": 100, "net_amount": 1000, "quantity_unit": "Box",
    }
    quotation = {"customer_name": "Landscape Contract", "items": [item], "subtotal": 1000, "grand_total": 1000}
    pdf = pdf_generator.build_quotation_pdf(quotation, {"name": "Portrait Contract"})
    page = PdfReader(BytesIO(pdf)).pages[0]
    assert float(page.mediabox.height) > float(page.mediabox.width)


def test_product_images_are_prefetched_concurrently(monkeypatch):
    import threading
    import time

    active = 0
    peak = 0
    lock = threading.Lock()

    def fetch(_url):
        nonlocal active, peak
        with lock:
            active += 1
            peak = max(peak, active)
        time.sleep(0.03)
        with lock:
            active -= 1
        return None

    monkeypatch.setattr(pdf_generator, "_remote_image_bytes", fetch)
    pdf_generator.prefetch_product_images(
        [{"image": f"https://example.test/{index}.png"} for index in range(8)],
        workers=4,
        timeout=1,
    )

    assert peak == 4


@pytest.mark.parametrize("builder", [pdf_generator.build_quotation_pdf, pdf_tiles.build_tiles_selection_pdf, pdf_tiles.build_tiles_quotation_pdf])
def test_customer_metadata_prints_at_readable_size_and_wraps_without_overlap(builder):
    name = "Sample Customer With a Longer Family Name"
    doc = {"customer_name": name, "phone_snapshot": "+91 90000 00000", "address_snapshot": "Sample Site, Building 12, Showroom Road, Rajkot 360005", "reference_source": "Architect", "referrer_name": "Sample Architecture and Interior Design Studio", "items": [{"name": "Product", "qty": 1, "unit_price": 100}], "subtotal": 100, "grand_total": 100}
    page = PdfReader(BytesIO(builder(doc, {"name": name}))).pages[0]
    spans = []
    page.extract_text(visitor_text=lambda text, _cm, _tm, _font, size: spans.append((text, size)))
    assert any("Sample Customer" in text and size >= 11 for text, size in spans)
    expected_phone = "+91 900-000-00-00" if builder is pdf_generator.build_quotation_pdf else "+91 9000000000"
    assert any(expected_phone in text and size >= 11 for text, size in spans)
    if builder is pdf_generator.build_quotation_pdf:
        assert any("Architecture" in text and size >= 11 for text, size in spans)
    else:
        assert any("Sample Site" in text and size >= 11 for text, size in spans)
    assert "CUSTOMER SIGNATURE" in (page.extract_text() or "")


def test_sanitary_cover_uses_quotation_date_and_spaced_customer_details():
    doc = {"floor_id": "first-floor", "number": "Q-0123", "created_at": "2026-12-14T10:00:00Z",
           "phone_snapshot": "9000000000", "reference_source": "Example Architect",
           "address_snapshot": "Example Studio, Main Road, Rajkot", "attended_by": "Staff One", "prepared_by": "Staff Two"}
    cover = PdfReader(BytesIO(pdf_generator.build_quotation_pdf(doc, {"name": "Example Customer"}))).pages[0]
    text = " ".join(cover.extract_text().split())
    for value in ("CUSTOMER NAME", "CONTACT NUMBER", "QUOTATION DATE", "14 Dec 2026", "QUOTATION NUMBER",
                  "Q-0123", "REFERENCE", "Example Architect", "ADDRESS", doc["address_snapshot"]):
        assert value in text
    assert "SELECTION" not in text
    assert "ATTENDED BY" not in text and "PREPARED BY" not in text


@pytest.mark.parametrize("builder", [pdf_generator.build_quotation_pdf, pdf_tiles.build_tiles_selection_pdf, pdf_tiles.build_tiles_quotation_pdf])
@pytest.mark.parametrize("kind,prefix", [("architect", "ARC"), ("interior_designer", "INT")])
def test_customer_pdf_reference_contains_only_typed_name(builder, kind, prefix):
    doc = {"customer_name": "Customer", "reference_source": "Reference", "referrer_name": "Nikita Shah",
           "referrer_type": kind, "referrer_id": "4d2a6042-78a7-453b-a7be-97d60ed4571d", "items": []}
    text = " ".join((page.extract_text() or "") for page in PdfReader(BytesIO(builder(doc, {"name": "Customer"}))).pages)
    assert f"{prefix}-Nikita Shah" in text
    assert "4D2A6042" not in text
    assert "Reference ·" not in text


def test_pdf_optional_images_share_one_prefetch_and_missing_images_are_not_refetched(monkeypatch):
    calls, batches = [], []
    def fetch(url):
        calls.append(url)
        return _png_bytes(60, 120) if "healthy" in url else None
    def prefetch(urls, fetch, **kwargs):
        batches.append(list(urls))
        return {url: fetch(url) for url in urls if "late" not in url}
    monkeypatch.setattr(pdf_generator, "_remote_image_bytes", fetch)
    monkeypatch.setattr(pdf_generator, "prefetch_urls", prefetch)
    doc = {"customer_name": "Images", "include_dimensions": True, "items": [
        {"sku": "ONE", "name": "Basin", "room": "Bath", "qty": 1, "unit_price": 100,
         "image": "https://cdn.test/healthy.png", "seat_cover_image_urls": ["https://cdn.test/missing.png"],
         "dimension_image_urls": ["https://cdn.test/late.png"]},
    ], "subtotal": 100, "grand_total": 100}
    pdf = pdf_generator.build_quotation_pdf(doc, {"name": "Images"})
    assert len(batches) == 1
    assert set(batches[0]) == {"https://cdn.test/healthy.png", "https://cdn.test/missing.png", "https://cdn.test/late.png"}
    assert calls == ["https://cdn.test/healthy.png", "https://cdn.test/missing.png"]
    assert "Image unavailable" in " ".join(page.extract_text() or "" for page in PdfReader(BytesIO(pdf)).pages)


@pytest.mark.parametrize("url", ["https://[broken", "https://cdn.example.test\uff0fimage.png"])
def test_malformed_optional_image_urls_preserve_quotation_pdf_placeholders(monkeypatch, url):
    from services import pdf_image_loader

    monkeypatch.setattr(pdf_image_loader, "_fetch_uncached", lambda _url: pytest.fail("Malformed media must not be fetched"))
    doc = {"customer_name": "Malformed Media", "floor_id": "first-floor", "include_dimensions": True, "items": [
        {"sku": "BAD-MEDIA", "name": "Basin", "room": "Bath", "qty": 1, "unit_price": 100,
         "image": url, "seat_cover_image_urls": [url + "?seat"],
         "dimension_image_urls": [url + "?diagram"]},
    ], "subtotal": 100, "grand_total": 100}

    pdf = pdf_generator.build_quotation_pdf(doc, {"name": "Malformed Media"})
    text = " ".join(page.extract_text() or "" for page in PdfReader(BytesIO(pdf)).pages)
    assert "BAD-MEDIA" in text
    assert text.count("Image unavailable") == 3


@pytest.mark.parametrize("size", [(90, 180), (180, 90), (120, 120)])
def test_sanitary_pdf_keeps_full_supplied_canvas_and_pixels(monkeypatch, size):
    source = PILImage.new("RGB", size, "white")
    source.paste((180, 30, 30), (size[0] // 3, size[1] // 3, size[0] * 2 // 3, size[1] * 2 // 3))
    output = BytesIO()
    source.save(output, format="PNG")
    monkeypatch.setattr(pdf_generator, "_remote_image_bytes", lambda _url: output.getvalue())
    frames = []
    original = pdf_generator._img
    def capture(*args, **kwargs):
        frame = original(*args, **kwargs)
        frames.append(frame)
        return frame
    monkeypatch.setattr(pdf_generator, "_img", capture)
    pdf_generator.build_quotation_pdf({"floor_id": "first-floor", "include_dimensions": True,
        "items": [{"name": "Catalog original", "sku": "SOURCE", "qty": 1, "unit_price": 100,
                   "image": "https://cdn.test/source.png", "seat_cover_image_urls": ["https://cdn.test/seat.png"],
                   "dimension_image_urls": ["https://cdn.test/diagram.png"]}],
        "subtotal": 100, "grand_total": 100}, {"name": "Customer"})
    assert len(frames) == 3
    for frame in frames:
        assert (frame.source_width, frame.source_height) == size
        assert frame.reader.getRGBData() == source.tobytes()
        _, _, width, height = pdf_generator.contain_box(*size, frame.width, frame.height)
        assert width / height == pytest.approx(size[0] / size[1])
