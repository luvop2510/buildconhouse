"""Official BuildCon House quotation PDF — faithful A4 print template."""
from __future__ import annotations
from services.phone_format import format_department_phone
from services.referrer_identity import pdf_reference_label
from services.quotation_item_order import ordered_room_items, quotation_item_description, wc_seat_links

from datetime import datetime
from decimal import Decimal
from zoneinfo import ZoneInfo
from services.money import format_indian_money
import functools
from io import BytesIO
import logging
from math import atan2, cos, degrees, sin
from pathlib import Path
from threading import BoundedSemaphore
from time import monotonic
from typing import Iterable

from reportlab.lib import colors
from reportlab.lib.pagesizes import A4, landscape
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont, TTFontFile
from reportlab.pdfbase.pdfmetrics import stringWidth
from reportlab.platypus import (
    BaseDocTemplate, Flowable, Frame, HRFlowable, Image, KeepInFrame, KeepTogether, NextPageTemplate,
    PageBreak, PageTemplate, Paragraph, SimpleDocTemplate,
    Spacer, Table, TableStyle,
)
from services.pdf_image_loader import (
    MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS, embedded_image_bytes, image_loader_metrics,
    prefetch_urls, remote_image_bytes,
)

logger = logging.getLogger("forge.pdf")

BLUE = colors.HexColor("#1D5D98")
INK = colors.HexColor("#111111")
GREY = colors.HexColor("#6F6F6F")
LINE = colors.HexColor("#8E8E8E")
GRID = colors.HexColor("#9C9C9C")
HEADER_GREY = colors.HexColor("#C8C8C8")
ZEBRA = colors.HexColor("#F0F0F0")
QUOTATION_SERIAL_GREY = colors.HexColor("#595959")
WHITE = colors.white
PDF_DIR = Path(__file__).resolve().parent
LOGO_PATH = PDF_DIR / "buildcon_logo.png"
LOGO_RATIO = 1414 / 412  # native W/H of buildcon_logo.png — size by one edge only
# A single page contract for every customer-facing quotation artifact.  Keep
# this shared instead of allowing individual generators to silently fall back
# to portrait A4.
# Other document generators import this established landscape contract. The
# standard sanitary quotation alone opts into the portrait page below.
LANDSCAPE_A4 = landscape(A4)
PORTRAIT_A4 = A4
PORTRAIT_SCALE = 0.70


def _pw(value_mm: float) -> float:
    return value_mm * PORTRAIT_SCALE


def _register_rupee_font() -> str | None:
    """Register a font that contains U+20B9 in every supported runtime.

    The production Docker image installs DejaVu.  The project-owned Inter
    font keeps local development and non-container rendering just as reliable.
    ReportLab's core Helvetica font does not include the Indian rupee glyph.
    """
    candidates = (
        PDF_DIR.parent / "assets" / "fonts" / "Inter-Regular.ttf",
        Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
        Path("/usr/share/fonts/dejavu/DejaVuSans.ttf"),
        Path("/System/Library/Fonts/Supplemental/Georgia.ttf"),
    )
    for candidate in candidates:
        try:
            if not candidate.is_file() or TTFontFile(str(candidate)).charToGlyph.get(0x20B9, 0) == 0:
                continue
            pdfmetrics.registerFont(TTFont("BuildconRupee", str(candidate)))
            return "BuildconRupee"
        except Exception:
            continue
    return None


RUPEE_FONT = _register_rupee_font()

BRAND_LOGO_DIR = PDF_DIR / "brand_logos"
BRAND_PARTNERS = (
    ("grohe", "hansgrohe", "geberit", "vitra", "verantes_living"),
    ("oyster", "qutone", "nexion", "dimore", "ncl_ittimi"),
)


def brand_partners_table(_base_cell_style: ParagraphStyle, col_width_mm: float | None = None, grid_color=None, row_height_mm: float = 23) -> Table:
    """Place only the supplied partner artwork in the two-row cover strip."""
    # The legacy width argument describes one of six former cells; retain
    # the supplied total width while keeping every partner logo.
    columns = max(map(len, BRAND_PARTNERS))
    cell_width = ((col_width_mm * 6 / columns) if col_width_mm else _pw(267 / columns)) * mm
    rows = []
    for names in BRAND_PARTNERS:
        row = []
        for name in names:
            path = BRAND_LOGO_DIR / f"{name}.png"
            reader = ImageReader(str(path))
            source_width, source_height = reader.getSize()
            logo_height = min(row_height_mm - 3, 20 if name == "verantes_living" else 12) * mm
            scale = min((cell_width - 4 * mm) / source_width, logo_height / source_height)
            row.append(Image(str(path), width=source_width * scale, height=source_height * scale))
        rows.append(row)
    table = Table(rows, colWidths=[cell_width] * columns, rowHeights=[row_height_mm * mm] * len(rows))
    table.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("ALIGN", (0, 0), (-1, -1), "CENTER"),
        ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0),
        ("TOPPADDING", (0, 0), (-1, -1), 0), ("BOTTOMPADDING", (0, 0), (-1, -1), 0),
    ]))
    return table


def spaced_cover(sections: list[list[Flowable]], width: float, height: float, *, max_gap: float = 18 * mm) -> list[Flowable]:
    """Share spare vertical space across cover sections after wrapping their contents."""
    content_height = sum(
        flowable.wrap(width, height)[1] + flowable.getSpaceBefore() + flowable.getSpaceAfter()
        for section in sections for flowable in section
    )
    gap = min(max_gap, max(0, (height - content_height - 2 * mm) / max(1, len(sections) - 1)))
    story: list[Flowable] = []
    for index, section in enumerate(sections):
        if index and gap:
            story.append(Spacer(1, gap))
        story.extend(section)
    return story

# --- Dynamic pagination geometry (item/product table, pages 2+) -----------
# Page size + margins are unchanged (preserving the exact print template).
# Detail pages deliberately favour a legible catalogue over an artificially
# high row count: the previous 17-row layout left just 5.2 pt for product
# copy and consumed the whole frame.  Every page below reserves a physical
# buffer above the footer and leaves spare white space for small selections.
PAGE_H_MM = 297.0  # A4 portrait
TOP_MARGIN_MM = 12.0
BOTTOM_MARGIN_MM = 20.0
AREA_HEADER_BLOCK_MM = 25.75    # brand/area title block + rule + spacers above the table
ITEM_HEADER_ROW_MM = 10.0
ITEM_TOTAL_ROW_MM = 8.0
DETAIL_BOTTOM_SAFETY_MM = 8.0
# Six items keeps a clear, consistent product frame and at least 7.5 pt
# wrapped copy. Seven, seventeen and eighteen products intentionally exercise the
# continuation-page path instead of shrinking into an unreadable grid.
# Ten compact rows fit inside the measured printable frame while preserving
# the minimum type size below.  Keeping this as a capacity rather than a
# visual guess prevents needlessly spilling an otherwise ordinary room onto a
# continuation page.
MAX_ITEM_ROWS_PER_PAGE = 10
PRODUCT_IMAGE_ASPECT_RATIO = 16 / 10
PRODUCT_IMAGE_FRAME_WIDTH_MM = 23.0
PRODUCT_IMAGE_FRAME_HEIGHT_MM = 18.0
DETAIL_MEDIA_FRAME_WIDTH_MM = 31.0
DETAIL_MEDIA_FRAME_HEIGHT_MM = 30.0
DETAIL_MEDIA_STACK_HEIGHT_MM = 30.0
STANDARD_PRODUCT_IMAGE_WIDTH_MM = PRODUCT_IMAGE_FRAME_WIDTH_MM
STANDARD_PRODUCT_IMAGE_HEIGHT_MM = PRODUCT_IMAGE_FRAME_HEIGHT_MM
# Sparse rooms retain the same generous identification frame. They are not
# inflated to fill the page, so product photography remains consistent across
# one-product and six-product rooms.
MAX_SPARSE_PAGE_IMAGE_HEIGHT_MM = PRODUCT_IMAGE_FRAME_HEIGHT_MM
COMPACT_SPARSE_ITEM_LIMIT = 5
COMPACT_SPARSE_ITEM_ROW_MM = 25.0
# This is a print-safety lower bound.  Actual rows use the space available
# after the footer buffer but are never allowed below it.
ITEM_ROW_MM = 20.0
# Sanitary quotations are frequently printed, carried around a site, and
# reviewed from arm's length.  Keep every product-table value at a readable
# print size; pagination already protects that floor by using six rows.
MIN_DETAIL_FONT_SIZE_PT = 7.5
SUMMARY_HEADER_ROW_MM = 7.0
SUMMARY_ROW_MM = 5.6
SUMMARY_TOTAL_ROW_MM = 6.2


def _max_item_rows_per_page() -> int:
    # Row height is allocated dynamically by `_item_row_height_mm`; capacity
    # is therefore the business/print limit, not a stale minimum-row division.
    return MAX_ITEM_ROWS_PER_PAGE


def _item_row_height_mm(item_count: int) -> float:
    """Height assigned to each real product row on one sanitary detail page."""
    usable = (
        PAGE_H_MM - TOP_MARGIN_MM - BOTTOM_MARGIN_MM - DETAIL_BOTTOM_SAFETY_MM
        - AREA_HEADER_BLOCK_MM - ITEM_HEADER_ROW_MM - ITEM_TOTAL_ROW_MM
    )
    if item_count <= COMPACT_SPARSE_ITEM_LIMIT:
        return COMPACT_SPARSE_ITEM_ROW_MM
    return max(ITEM_ROW_MM, usable / item_count)



def _currency_symbol() -> str:
    return f"<font name='{RUPEE_FONT}'>₹</font>" if RUPEE_FONT else "Rs."


def _money(value: object) -> str:
    """One unbreakable, PDF-safe Indian currency amount.

    ReportLab may split an ordinary space at a narrow table-cell boundary,
    leaving the rupee glyph above its number.  The non-breaking space keeps
    the sign and amount together in every rate/total column.
    """
    return f"{_currency_symbol()}&nbsp;{format_indian_money(value)}"


def _standard_money(value: object) -> str:
    """PDF-safe Indian currency amount for sanitary quotation cells."""
    return _money(value)


class _SingleLineParagraph(Flowable):
    """Fit a complete label/amount inside its cell without splitting digits.

    A non-breaking space alone still permits ReportLab to split a long number.
    Measure the rich-text fragments at their natural width, then scale the
    complete line only when it exceeds the actual table cell width.
    """

    def __init__(self, text: str, style: ParagraphStyle):
        super().__init__()
        self.paragraph = Paragraph(text, style)
        self.alignment = style.alignment
        self.natural_width = max(1, sum(
            stringWidth(fragment.text, fragment.fontName, fragment.fontSize)
            for fragment in self.paragraph.frags if hasattr(fragment, "text")
        ) + 0.1)
        _, self.natural_height = self.paragraph.wrap(self.natural_width, 100000)

    def wrap(self, availWidth: float, availHeight: float):
        self.width = max(0.1, availWidth)
        self.scale = min(1, self.width / self.natural_width)
        self.height = self.natural_height * self.scale
        return self.width, self.height

    def draw(self):
        offset = self.width - self.natural_width * self.scale
        if self.alignment == 1:
            offset /= 2
        elif self.alignment != 2:
            offset = 0
        self.canv.saveState()
        self.canv.translate(offset, 0)
        self.canv.scale(self.scale, self.scale)
        self.paragraph.drawOn(self.canv, 0, 0)
        self.canv.restoreState()


def _escape(value: object) -> str:
    return str(value or "").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def _ellipsize(value: object, limit: int) -> str:
    """Escape a bounded, table-safe representation of user-provided text.

    Detail rows have an intentionally fixed maximum height so a full 17-row
    page remains printable.  Paragraphs otherwise overflow the row for a
    very long SKU/name/finish; ellipsizing preserves the useful prefix and
    makes that capacity explicit instead of allowing drawing over grid lines.
    """
    text = " ".join(str(value or "").split())
    if len(text) > limit:
        text = text[: max(0, limit - 1)].rstrip() + "…"
    return _escape(text)


def pdf_document_date(document: dict | None = None) -> str:
    """Use the printed document date, with an India-calendar creation fallback."""
    doc = document or {}
    raw = str(doc.get("doc_date") or "").strip()
    for fmt in ("%d-%m-%Y", "%d/%m/%Y", "%d-%b-%y", "%d-%b-%Y", "%d %b %Y", "%Y-%m-%d"):
        try:
            return datetime.strptime(raw, fmt).strftime("%d-%m-%Y")
        except ValueError:
            continue
    try:
        created = datetime.fromisoformat(str(doc.get("created_at") or "").replace("Z", "+00:00"))
        if created.tzinfo:
            created = created.astimezone(ZoneInfo("Asia/Kolkata"))
        return created.strftime("%d-%m-%Y")
    except ValueError:
        return datetime.now(ZoneInfo("Asia/Kolkata")).strftime("%d-%m-%Y")


def quotation_pdf_filename(customer_name: object, document: dict | None = None, *, selection: bool = False) -> str:
    """A customer-readable, portable name shared by downloads and file sharing."""
    name = " ".join(str(customer_name or "Customer").split())
    safe = " ".join("".join(ch for ch in name if ch not in '\\/:*?"<>|' and ord(ch) >= 32).split()).strip(".")
    kind = "selection" if selection else "quotation"
    return f"{safe or 'Customer'} {pdf_document_date(document)} {kind} PDF.pdf"


# Kept as a local alias so quotation/PDF callers and existing tests can
# instrument image loading without importing the security implementation.
_remote_image_bytes = remote_image_bytes
MAX_PRINT_IMAGE_EDGE = 420  # About 267 dpi in the widest 40 mm product cell.
_print_image_decoders = BoundedSemaphore(2)


def _prepare_image_bytes(data: bytes, *, force_landscape: bool = False) -> bytes:
    """Honor source/EXIF orientation for legacy and current product media."""
    from PIL import Image as PILImage
    from services.product_image_normalizer import normalize_product_image

    try:
        with PILImage.open(BytesIO(data)) as image:
            fmt = (image.format or "").upper()
        mime = {"JPG": "image/jpeg", "JPEG": "image/jpeg", "PNG": "image/png", "WEBP": "image/webp", "GIF": "image/gif"}.get(fmt)
        if not mime:
            return data
        normalized, _ = normalize_product_image(data, mime, force_landscape=force_landscape)
        return normalized
    except Exception:
        return data


def _prepare_print_image(data: bytes) -> bytes | None:
    """Keep a print-sized copy while leaving the stored source untouched."""
    from PIL import Image as PILImage, ImageOps

    try:
        # PNG/WebP may briefly decode the entire supplier raster.
        with _print_image_decoders, PILImage.open(BytesIO(data)) as source:
            if (max(source.size) > MAX_IMAGE_DIMENSION
                    or source.width * source.height > MAX_IMAGE_PIXELS):
                return None
            if max(source.size) <= MAX_PRINT_IMAGE_EDGE and len(data) <= 768 * 1024:
                source.load()
                return data
            if source.format == "JPEG":
                source.draft("RGB", (MAX_PRINT_IMAGE_EDGE, MAX_PRINT_IMAGE_EDGE))
            source.thumbnail((MAX_PRINT_IMAGE_EDGE, MAX_PRINT_IMAGE_EDGE), PILImage.Resampling.LANCZOS)
            oriented = ImageOps.exif_transpose(source)
            output = BytesIO()
            if source.format == "JPEG":
                oriented.convert("RGB").save(output, format="JPEG", quality=92)
            else:
                mode = "RGBA" if "A" in oriented.getbands() or "transparency" in oriented.info else "RGB"
                oriented.convert(mode).save(output, format="PNG", compress_level=2)
            return output.getvalue()
    except (OSError, ValueError, PILImage.DecompressionBombError):
        return None


def prefetch_product_images(items: Iterable[dict], *, workers: int = 6, timeout: float = 8.0) -> dict[str, bytes | None]:
    """Capture print-sized image assets under one total deadline.

    Rendering uses this snapshot without starting serial network retries.
    Missing, corrupt and timed-out images retain the existing placeholder.
    """
    rows = list(items)
    references = dict.fromkeys(ref for ref in (
        *(row.get("image") for row in rows),
        *(url for row in rows for url in row.get("image_candidates") or []),
    ) if isinstance(ref, str))
    return {
        **prefetch_urls(
            [ref for ref in references if ref.startswith(("https://", "http://"))],
            _remote_image_bytes, workers=workers, timeout=timeout, prepare=_prepare_print_image,
        ),
        **{ref: _prepare_print_image(data) if (data := embedded_image_bytes(ref)) else None
           for ref in references if ref.startswith("data:image/")},
    }


def _media_urls(item: dict, field: str) -> list[str]:
    """Keep only usable, distinct manually supplied media URLs in saved order."""
    return list(dict.fromkeys(
        str(url) for url in item.get(field) or []
        if str(url).startswith(("https://", "http://"))
    ))


def _seat_cover_urls(item: dict) -> list[str]:
    """Avoid printing the same image twice when a seat photo is the main photo."""
    primary = str(item.get("image") or "")
    return [url for url in _media_urls(item, "seat_cover_image_urls") if url != primary]


def contain_box(
    source_width: float,
    source_height: float,
    box_width: float,
    box_height: float,
    inset: float = 0,
) -> tuple[float, float, float, float]:
    """Return a centered aspect-preserving box inside a target rectangle."""
    inner_width = max(0.0, box_width - (inset * 2))
    inner_height = max(0.0, box_height - (inset * 2))
    if source_width <= 0 or source_height <= 0 or inner_width <= 0 or inner_height <= 0:
        return inset, inset, 0.0, 0.0
    scale = min(inner_width / source_width, inner_height / source_height)
    width = source_width * scale
    height = source_height * scale
    return (
        inset + (inner_width - width) / 2,
        inset + (inner_height - height) / 2,
        width,
        height,
    )


class _ProductImageFrame(Flowable):
    """A fixed product-image frame with a centred ``contain`` fit.

    Giving ReportLab a frame (rather than a differently-sized ``Image`` for
    every source) makes image placement deterministic inside table cells.  A
    source is fitted without stretching or changing its intended orientation.
    """

    def __init__(self, data: bytes, width_mm: float, height_mm: float, *, trim_whitespace: bool = True):
        super().__init__()
        if trim_whitespace:
            data = _trim_product_whitespace(data)
        self.image_data = data
        self.width = width_mm * mm
        self.height = height_mm * mm
        # Match ReportLab Image's public geometry attributes so instrumentation
        # and layout checks can inspect every image flowable consistently.
        self.drawWidth = self.width
        self.drawHeight = self.height
        self.source_width, self.source_height = self.reader.getSize()

    @property
    def reader(self):
        # ReportLab caches decoded pixels on ImageReader, so create it on demand.
        return ImageReader(BytesIO(self.image_data))

    def wrap(self, avail_width, avail_height):
        return self.width, self.height

    def draw(self):
        # A white, finely outlined frame makes every cell look consistent
        # even when a supplier asset has a non-white background.
        self.canv.saveState()
        self.canv.setFillColor(WHITE)
        self.canv.setStrokeColor(colors.HexColor("#B8C1C9"))
        self.canv.setLineWidth(0.35)
        self.canv.roundRect(0, 0, self.width, self.height, 1.2 * mm, fill=1, stroke=1)
        if self.source_width <= 0 or self.source_height <= 0:
            self.canv.restoreState()
            return
        x, y, drawn_width, drawn_height = contain_box(
            self.source_width, self.source_height, self.width, self.height, inset=0.35 * mm,
        )
        self.canv.drawImage(
            self.reader, x, y,
            width=drawn_width, height=drawn_height, mask="auto",
        )
        self.canv.restoreState()


class _ImageUnavailableFrame(Flowable):
    """A clean, same-size fallback for missing, broken, or blocked media."""

    def __init__(self, width_mm: float, height_mm: float):
        super().__init__()
        self.width = self.drawWidth = width_mm * mm
        self.height = self.drawHeight = height_mm * mm

    def wrap(self, avail_width, avail_height):
        return self.width, self.height

    def draw(self):
        self.canv.saveState()
        self.canv.setFillColor(colors.HexColor("#FAFAFA"))
        self.canv.setStrokeColor(colors.HexColor("#B8C1C9"))
        self.canv.setLineWidth(0.35)
        self.canv.roundRect(0, 0, self.width, self.height, 1.2 * mm, fill=1, stroke=1)
        self.canv.setFillColor(GREY)
        self.canv.setFont("Helvetica-Oblique", MIN_DETAIL_FONT_SIZE_PT)
        self.canv.drawCentredString(self.width / 2, (self.height - MIN_DETAIL_FONT_SIZE_PT) / 2, "Image unavailable")
        self.canv.restoreState()


# Backwards-compatible name for integrations that imported the previous
# private flowable.  Its behaviour is intentionally now non-destructive.
_CoverImage = _ProductImageFrame


def _trim_product_whitespace(data: bytes) -> bytes:
    """Remove supplier canvas margins without cropping any visible product pixels."""
    from PIL import Image as PILImage, ImageChops

    with PILImage.open(BytesIO(data)) as opened:
        image = opened.convert("RGB")
    # Crop only white/near-white canvases. Other backgrounds can be part of a
    # tile or lifestyle photograph and must remain intact.
    corners = (image.getpixel((0, 0)), image.getpixel((image.width - 1, 0)),
               image.getpixel((0, image.height - 1)), image.getpixel((image.width - 1, image.height - 1)))
    if not all(min(pixel) >= 235 for pixel in corners):
        return data
    background = PILImage.new("RGB", image.size, "white")
    difference = ImageChops.difference(image, background)
    bounds = difference.point(lambda value: 255 if value > 18 else 0).getbbox()
    if not bounds:
        return data
    margin = max(2, round(min(image.size) * 0.015))
    left, top, right, bottom = bounds
    bounds = (max(0, left - margin), max(0, top - margin),
              min(image.width, right + margin), min(image.height, bottom + margin))
    if (bounds[2] - bounds[0]) * (bounds[3] - bounds[1]) >= image.width * image.height * 0.90:
        return data
    output = BytesIO()
    image.crop(bounds).save(output, format="PNG")
    return output.getvalue()


def _img(
    url: str | None,
    width_mm: float = STANDARD_PRODUCT_IMAGE_WIDTH_MM,
    height_mm: float = STANDARD_PRODUCT_IMAGE_HEIGHT_MM,
    force_landscape: bool = False,
    cover: bool = False,
    trim_whitespace: bool = True,
    image_bytes: dict[str, bytes | None] | None = None,
) -> Flowable:
    """Render the supplied product image inside the quotation image cell.

    Every successful image receives a fixed frame.  This removes
    table-cell alignment ambiguity and lets portrait and landscape products
    use the largest non-distorted fit without losing product detail.
    """
    if url and str(url).startswith(("https://", "http://", "data:image/")):
        if image_bytes is not None:
            data = image_bytes.get(url)
        else:
            data = embedded_image_bytes(url) if url.startswith("data:image/") else _remote_image_bytes(url)
            if data:
                data = _prepare_print_image(data)
        if data:
            try:
                prepared = _prepare_image_bytes(data)
                if force_landscape:
                    # Retain the existing presentation of other-floor tile PDFs.
                    from PIL import Image as PILImage
                    prepared = _trim_product_whitespace(prepared)
                    with PILImage.open(BytesIO(prepared)) as source:
                        if source.width < source.height:
                            output = BytesIO()
                            source.transpose(PILImage.Transpose.ROTATE_90).save(output, format="PNG")
                            prepared = output.getvalue()
                return _ProductImageFrame(
                    prepared, width_mm, height_mm,
                    trim_whitespace=trim_whitespace,
                )
            except Exception:
                pass
    return _ImageUnavailableFrame(width_mm, height_mm)


def _item_img(
    item: dict,
    *,
    image_bytes: dict[str, bytes | None],
    fallback_url: str | None = None,
    width_mm: float = STANDARD_PRODUCT_IMAGE_WIDTH_MM,
    height_mm: float = STANDARD_PRODUCT_IMAGE_HEIGHT_MM,
    force_landscape: bool = False,
    cover: bool = False,
    trim_whitespace: bool = True,
) -> Flowable:
    references = tuple(ref for ref in (item.get("image"), *(item.get("image_candidates") or []), fallback_url)
                       if isinstance(ref, str) and ref)
    for url in references or (None,):
        frame = _img(
            url, width_mm=width_mm, height_mm=height_mm, force_landscape=force_landscape,
            cover=cover, trim_whitespace=trim_whitespace, image_bytes=image_bytes,
        )
        if not isinstance(frame, _ImageUnavailableFrame):
            return frame
    logger.warning(
        "quotation_product_image_unavailable product_id=%s sku=%s reason=%s",
        item.get("product_id"), item.get("sku"), "unloadable" if references else "missing_reference",
    )
    return frame


def _draw_footer(cv, doc, branding: dict | None = None, *, floor_id: str | None = None) -> None:
    b = branding or {}
    cv.saveState()
    page_width, _ = doc.pagesize
    cv.setStrokeColor(LINE)
    cv.setLineWidth(0.45)
    cv.line(0, 15 * mm, page_width, 15 * mm)
    cv.setFillColor(INK)
    cv.setFont("Helvetica-Bold", 8)
    cv.drawString(doc.leftMargin, 10.5 * mm, b.get("footer_company_name") or "Buildcon House")
    cv.setFillColor(INK)
    cv.setFont("Helvetica", 7)
    cv.drawString(doc.leftMargin, 6.5 * mm, f"M: {format_department_phone(b.get('footer_phone') or '+91 99099 06652', floor_id)}   |   {b.get('footer_email') or 'buildconhouse10@gmail.com'}")
    right = page_width - doc.rightMargin
    cv.setFont("Helvetica", 7)
    cv.drawRightString(right, 10.5 * mm, f"Page {doc.page}")
    cv.setFillColor(BLUE)
    cv.setFont("Helvetica-Oblique", 7)
    cv.drawRightString(right, 6.5 * mm, b.get("footer_tagline") or "One Destination. Infinite Possibilities.")
    cv.restoreState()


# Use each page's actual diagonal, including the shorter sanitary cover. The
# inset accommodates printer margins while retaining the whole original mark.
WATERMARK_PAGE_INSET = 4 * mm
# Blend the mark more fully into white stock so product tables remain the
# strongest content on every page while the watermark still prints reliably.
WATERMARK_INK_STRENGTH = 0.18
QUOTATION_WATERMARK_INK_STRENGTH = 0.16
SANITARY_QUOTATION_WATERMARK_INK_STRENGTH = 0.07
HEADER_LOGO_INK_STRENGTH = 0.76


def watermark_angle(page_width: float, page_height: float) -> float:
    return degrees(atan2(page_height, page_width))


def watermark_geometry(page_width: float, page_height: float) -> tuple[float, float, float, float]:
    """Fit the largest complete logo along the diagonal of this page.

    Account for the rotated rectangle, not just its long edge; otherwise a
    diagonal-length image loses its outer letters/tagline at the paper edges.
    """
    angle = atan2(page_height, page_width)
    width = min(
        (page_width - 2 * WATERMARK_PAGE_INSET) / (cos(angle) + sin(angle) / LOGO_RATIO),
        (page_height - 2 * WATERMARK_PAGE_INSET) / (sin(angle) + cos(angle) / LOGO_RATIO),
    )
    height = width / LOGO_RATIO
    return (page_width - width) / 2, (page_height - height) / 2, width, height


@functools.lru_cache(maxsize=4)
def _print_watermark_image(path: str, modified_ns: int, ink_strength: float) -> ImageReader:
    """Bake pale ink into RGB pixels so PDF print engines need no alpha.

    The previous 7.5% PDF transparency made the logo almost white and depended
    on printer transparency handling. This image is painted before page content
    on white paper, with no PDF soft mask or graphics-state opacity.
    """
    from PIL import Image as PILImage

    with PILImage.open(path) as source:
        rgba = source.convert("RGBA")
    white = PILImage.new("RGBA", rgba.size, "white")
    original = PILImage.alpha_composite(white, rgba).convert("RGB")
    printable = PILImage.blend(white.convert("RGB"), original, ink_strength)
    return ImageReader(printable)


@functools.lru_cache(maxsize=4)
def _print_header_logo_image(path: str, modified_ns: int) -> ImageReader:
    """Return a lighter header wordmark while preserving its transparent edge."""
    from PIL import Image as PILImage

    with PILImage.open(path) as source:
        rgba = source.convert("RGBA")
    rgb = rgba.convert("RGB")
    white = PILImage.new("RGB", rgb.size, "white")
    lightened = PILImage.blend(white, rgb, HEADER_LOGO_INK_STRENGTH).convert("RGBA")
    lightened.putalpha(rgba.getchannel("A"))
    payload = BytesIO()
    lightened.save(payload, format="PNG")
    payload.seek(0)
    return ImageReader(payload)


class _HeaderLogo(Flowable):
    """Draw the cached lightened RGBA wordmark in the quotation header."""

    def __init__(self, image: ImageReader, width: float, height: float):
        super().__init__()
        self.image = image
        self.width = width
        self.height = height

    def wrap(self, avail_width: float, avail_height: float) -> tuple[float, float]:
        return min(self.width, avail_width), self.height

    def draw(self) -> None:
        self.canv.drawImage(self.image, 0, 0, width=self.width, height=self.height, mask="auto")


def _draw_room_watermark(cv, doc, branding: dict | None = None, *,
                         ink_strength: float = WATERMARK_INK_STRENGTH) -> None:
    b = branding or {}
    if not b.get("show_watermark", True):
        return
    if not LOGO_PATH.exists():
        return
    cv.saveState()
    page_width, page_height = doc.pagesize
    watermark_x, watermark_y, watermark_w, watermark_h = watermark_geometry(page_width, page_height)
    watermark_cx = watermark_x + watermark_w / 2
    watermark_cy = watermark_y + watermark_h / 2
    cv.translate(watermark_cx, watermark_cy)
    cv.rotate(watermark_angle(page_width, page_height))
    image = _print_watermark_image(str(LOGO_PATH), LOGO_PATH.stat().st_mtime_ns, ink_strength)
    cv.drawImage(image, -watermark_w / 2, -watermark_h / 2, width=watermark_w, height=watermark_h)
    cv.restoreState()


def _draw_quotation_page_chrome(cv, doc, branding: dict | None = None, *,
                                floor_id: str | None = None, product_quotation: bool = False) -> None:
    """Shared footer/watermark chrome for the summary and area pages."""
    if doc.page > 1:
        strength = QUOTATION_WATERMARK_INK_STRENGTH if product_quotation else WATERMARK_INK_STRENGTH
        if product_quotation and floor_id == "first-floor":
            strength = SANITARY_QUOTATION_WATERMARK_INK_STRENGTH
        _draw_room_watermark(cv, doc, branding, ink_strength=strength)
    _draw_footer(cv, doc, branding, floor_id=floor_id)


def _brand_header(right_title: str, styles: dict, style_key: str = "titleRight") -> Table:
    logo: Flowable
    if LOGO_PATH.exists():
        logo_width = 43 * mm
        logo = _HeaderLogo(
            _print_header_logo_image(str(LOGO_PATH), LOGO_PATH.stat().st_mtime_ns),
            width=logo_width,
            height=logo_width / LOGO_RATIO,
        )
    else:
        logo = Paragraph("<b>BUILDCON HOUSE</b><br/><font size='8'>Let You Live Better</font>", styles["brandFallback"])
    table = Table([[logo, Paragraph(right_title, styles[style_key])]], colWidths=[_pw(165) * mm, _pw(102) * mm])
    table.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("LEFTPADDING", (0, 0), (-1, -1), 6), ("RIGHTPADDING", (0, 0), (-1, -1), 6), ("TOPPADDING", (0, 0), (-1, -1), 0), ("BOTTOMPADDING", (0, 0), (-1, -1), 0)]))
    return table


def _room_totals(items: Iterable[dict]) -> tuple[float, float, float]:
    """Returns (mrp_total, discount, net). `mrp_total` uses each line's real
    catalog MRP (falling back to unit_price for older quotations saved before
    the mrp field existed) — it is NOT the pre-discount offer subtotal."""
    mrp_total = subtotal = discount = 0.0
    for item in items:
        qty = float(item.get("qty") or 0)
        unit_price = float(item.get("unit_price") or 0)
        mrp = float(item.get("mrp") or unit_price)
        gross = qty * unit_price
        disc = _line_discount(item, gross)
        mrp_total += qty * mrp
        subtotal += gross
        discount += disc
    return mrp_total, discount, subtotal - discount


def _line_discount(item: dict, gross: float) -> float:
    if "_pdf_discount_amount" in item:
        return item["_pdf_discount_amount"]
    return gross * float(item.get("discount_pct") or 0) / 100


def _reconciled_area_nets(nets: list[float], grand_total: float | None) -> list[Decimal]:
    """Distribute paise from area rounding while preserving saved quote totals."""
    paise = [Decimal(str(net)) * 100 for net in nets]
    rounded = [round(amount) for amount in paise]
    if grand_total is not None:
        target = round(Decimal(str(grand_total)) * 100)
        delta = target - sum(rounded)
        # Only allocate currency rounding. Older records may store a grand
        # total with adjustments that are absent from the available lines.
        if delta and abs(sum(paise) - target) <= Decimal("0.500001"):
            order = sorted(range(len(paise)), key=lambda i: paise[i] - rounded[i], reverse=delta > 0)
            for index in order[:abs(delta)]:
                rounded[index] += 1 if delta > 0 else -1
    return [Decimal(amount).scaleb(-2) for amount in rounded]


def _detail_copy(text: str, style: ParagraphStyle, row_height_mm: float | None) -> Flowable:
    paragraph = Paragraph(text, style)
    if row_height_mm is None:
        return paragraph
    # Respect the fixed table grid when unusually long copy wraps past its cell.
    return KeepInFrame(0, (row_height_mm - 1) * mm, [paragraph], mode="shrink")


def _format_pdf_date(raw: str | None) -> str:
    """Human-readable "15 Jul 2026" — matches the en-IN date formatting used
    everywhere else in the app (Quotations list, Customer Portal, etc.)
    instead of a raw ISO slice like "2026-07-15" which is what every
    quotation PDF showed before this fix."""
    value = raw or datetime.now().isoformat()
    try:
        # Handles both "...Z" and "+00:00"-style offsets.
        cleaned = value.replace("Z", "+00:00")
        return datetime.fromisoformat(cleaned).strftime("%d %b %Y")
    except (ValueError, TypeError):
        return value[:10] if isinstance(value, str) else datetime.now().strftime("%d %b %Y")


def _po_final_payment_table(quotation: dict, style: ParagraphStyle, width_mm: float) -> Table:
    """Payment ledger shared by sanitary and tile PO Final covers."""
    final = quotation["_po_final"]
    payment_rows = []
    received = 0.0
    credits = 0.0
    for payment in final.get("payments") or []:
        if payment.get("status") != "completed":
            continue
        amount = float(payment.get("amount") or 0)
        if payment.get("entry_type") == "godown_stock_credit":
            credits += amount
            label = "GoDown stock credit"
        elif payment.get("entry_type") in (None, "payment"):
            received += amount
            label = str(payment.get("mode") or "Payment").replace("_", " ").title()
        else:
            continue
        date = str(payment.get("paid_at") or payment.get("created_at") or "")[:10]
        reference = str(payment.get("reference") or "").strip()
        payment_rows.append((f"{date}  {label}" + (f"  {reference}" if reference else ""), amount))
    payable = float(final.get("payable_total") or 0)
    transportation = float(quotation.get("transportation_fee") or 0)
    product_total = float(final.get("total") or 0) - transportation
    sections: list[tuple[str, float]] = [("Products", product_total)]
    if transportation:
        sections.append(("Transportation", transportation))
    costs = final.get("additional_costs") or []
    sections.extend((f"Additional cost: {cost.get('name') or 'Cost'}", float(cost.get("amount") or 0))
                    for cost in costs)
    unlisted_cost = payable - float(final.get("total") or 0) - sum(float(cost.get("amount") or 0) for cost in costs)
    if unlisted_cost > .005:
        sections.append(("Additional costs", unlisted_cost))
    sections.append(("Total payable", payable))
    sections.extend(payment_rows)
    sections.append(("Payments received", received))
    if credits:
        # PO Final already lowers the quotation total for stock moved to GoDown.
        # The ledger credit documents that move; subtracting it again would
        # understate the customer's balance.
        sections.append(("GoDown stock credits (included in total)", credits))
    sections.append(("Balance due", max(0.0, payable - received)))
    rows = [[Paragraph("DETAIL", style), Paragraph("AMOUNT", style)]]
    rows.extend([Paragraph(_escape(label), style), _SingleLineParagraph(_standard_money(amount), style)] for label, amount in sections)
    table = Table(rows, colWidths=[width_mm * .72 * mm, width_mm * .28 * mm], repeatRows=1)
    table.setStyle(TableStyle([
        ("GRID", (0, 0), (-1, -1), .35, GRID),
        ("BACKGROUND", (0, 0), (-1, 0), HEADER_GREY),
        ("BACKGROUND", (0, -1), (-1, -1), HEADER_GREY),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("LEFTPADDING", (0, 0), (-1, -1), 4),
        ("RIGHTPADDING", (0, 0), (-1, -1), 4),
        ("TOPPADDING", (0, 0), (-1, -1), 4),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
    ]))
    return table


def build_quotation_pdf(quotation: dict, customer: dict, branding: dict | None = None) -> bytes:
    """Render the supplied BuildCon House A4 quotation template.

    Page one is the commercial summary / contractual page, with a dynamic
    per-room summary table (exactly one row per room — never padded, never
    truncated). Each room then starts on its own itemised page(s); item rows
    are fully dynamic (only real products render, no blank filler rows) and
    paginate automatically once a room's item count exceeds one page's real
    capacity (`_max_item_rows_per_page`), repeating the brand/area header and
    column headers on every continuation page while keeping SR NO. counting
    up instead of restarting. Pricing columns switch automatically for the
    whole document depending on whether ANY line item carries a discount —
    MRP/Offer Rate/Offer Total when discounted, plain Rate/Total otherwise —
    never mixing the two within a single PDF.

    `branding` (optional) is the merged Settings > Company + Settings > PDF
    dict — footer text, watermark on/off, an appended "additional terms" line,
    and an appended signatory line. Every key has a fallback identical to what
    was hardcoded here before Settings > PDF existed, so passing None (or a
    partial dict) renders the same document as before.
    """
    started_at = monotonic()
    b = branding or {}
    floor_id = quotation.get("floor_id") or customer.get("floor_id")
    doc_type = quotation.get("doc_type") or "standard"
    standard = doc_type == "standard"
    product_quotation = standard and floor_id != "second-floor" and quotation.get("_po_final") is None
    sanitary_quotation = product_quotation and floor_id == "first-floor"
    # The staff builder uses first-floor for Sanitary Bathroom. Ground also
    # has standard records, and the portal uses this template for tile quotes.
    wide_customer_meta = quotation.get("_po_final") is None and (
        (standard and floor_id in ("first-floor", "ground-floor")) or doc_type == "tiles_quotation"
    )
    items = quotation.get("items") or []
    wc_seats = wc_seat_links(items)
    media_urls = [
        url for item in items
        for url in (
            (_media_urls(item, "dimension_image_urls") if quotation.get("include_dimensions") and not item.get("exclude_dimension") else [])
            + _seat_cover_urls(item)
        )
    ]
    image_bytes = prefetch_product_images([*items, *({"image": url} for url in media_urls)])
    buf = BytesIO()
    cover_height_mm = PAGE_H_MM
    doc = BaseDocTemplate(
        buf, pagesize=PORTRAIT_A4, leftMargin=10 * mm, rightMargin=10 * mm,
        topMargin=TOP_MARGIN_MM * mm, bottomMargin=BOTTOM_MARGIN_MM * mm,
        title=quotation.get("number", "Quotation"),
        author=b.get("footer_company_name") or "Buildcon House",
    )
    cover_size = (PORTRAIT_A4[0], cover_height_mm * mm)

    def page_chrome(cv, template_doc, size):
        cv.setPageSize(size)
        template_doc.pagesize = size
        _draw_quotation_page_chrome(cv, template_doc, branding=b, floor_id=floor_id, product_quotation=product_quotation)

    doc.addPageTemplates([
        PageTemplate(id="cover", frames=[Frame(10 * mm, BOTTOM_MARGIN_MM * mm,
                     PORTRAIT_A4[0] - 20 * mm,
                     (cover_height_mm - TOP_MARGIN_MM - BOTTOM_MARGIN_MM) * mm,
                     leftPadding=0, rightPadding=0, topPadding=0, bottomPadding=0)],
                     onPage=functools.partial(page_chrome, size=cover_size)),
        PageTemplate(id="details", frames=[Frame(10 * mm, BOTTOM_MARGIN_MM * mm,
                     PORTRAIT_A4[0] - 20 * mm,
                     (PAGE_H_MM - TOP_MARGIN_MM - BOTTOM_MARGIN_MM) * mm,
                     leftPadding=0, rightPadding=0, topPadding=0, bottomPadding=0)],
                     onPage=functools.partial(page_chrome, size=PORTRAIT_A4)),
    ])
    base = getSampleStyleSheet()
    styles = {
        "brandFallback": ParagraphStyle("brandFallback", parent=base["Normal"], fontName="Helvetica-Bold", fontSize=14, leading=15, textColor=INK),
        "titleRight": ParagraphStyle("titleRight", parent=base["Normal"], fontName="Helvetica-Bold", fontSize=14, leading=16, textColor=INK, alignment=2),
        "areaTitle": ParagraphStyle("areaTitle", parent=base["Normal"], fontName="Helvetica-Bold", fontSize=15.5, leading=17.5, textColor=INK, alignment=2),
        "label": ParagraphStyle("label", parent=base["Normal"], fontName="Helvetica-Bold", fontSize=9.5, leading=11.5, textColor=INK),
        "body": ParagraphStyle("body", parent=base["Normal"], fontName="Helvetica", fontSize=11.5, leading=14, textColor=INK),
        "small": ParagraphStyle("small", parent=base["Normal"], fontName="Helvetica", fontSize=7.5, leading=9, textColor=INK),
        "terms": ParagraphStyle("terms", parent=base["Normal"], fontName="Helvetica", fontSize=8.3, leading=11, spaceAfter=3, textColor=INK),
        "tiny": ParagraphStyle("tiny", parent=base["Normal"], fontName="Helvetica", fontSize=7.5, leading=9, textColor=INK, alignment=1),
        "itemDescription": ParagraphStyle("itemDescription", parent=base["Normal"], fontName="Helvetica", fontSize=MIN_DETAIL_FONT_SIZE_PT, leading=8.5, textColor=INK, alignment=1, wordWrap="CJK"),
        "itemSku": ParagraphStyle("itemSku", parent=base["Normal"], fontName="Helvetica", fontSize=MIN_DETAIL_FONT_SIZE_PT, leading=8.2, textColor=INK, alignment=1, wordWrap="CJK"),
        "itemMoney": ParagraphStyle("itemMoney", parent=base["Normal"], fontName="Helvetica", fontSize=MIN_DETAIL_FONT_SIZE_PT, leading=8.2, textColor=INK, alignment=1),
        "itemQty": ParagraphStyle("itemQty", parent=base["Normal"], fontName="Helvetica", fontSize=MIN_DETAIL_FONT_SIZE_PT, leading=8.2, textColor=INK, alignment=1),
        "section": ParagraphStyle("section", parent=base["Normal"], fontName="Helvetica-Bold", fontSize=10, leading=12, textColor=INK),
        "cell": ParagraphStyle("cell", parent=base["Normal"], fontName="Helvetica", fontSize=8.0, leading=9.4, textColor=INK, alignment=1),
        "cellRight": ParagraphStyle("cellRight", parent=base["Normal"], fontName="Helvetica", fontSize=8.0, leading=9.4, textColor=INK, alignment=2),
        "cellCenter": ParagraphStyle("cellCenter", parent=base["Normal"], fontName="Helvetica", fontSize=8.0, leading=9.4, textColor=INK, alignment=1),
        # Headers remain readable in the expanded image and diagram columns.
        "tableHead": ParagraphStyle("tableHead", parent=base["Normal"], fontName="Helvetica-Bold", fontSize=7.5, leading=9.0, textColor=INK, alignment=1),
        "signature": ParagraphStyle("signature", parent=base["Normal"], fontName="Helvetica-Bold", fontSize=7.5, leading=9, textColor=INK, alignment=2),
    }
    serial_style = styles["cellCenter"]
    if product_quotation:
        serial_style = ParagraphStyle("quoteSerial", parent=serial_style, fontSize=9, textColor=QUOTATION_SERIAL_GREY)
    if sanitary_quotation:
        for style_key in ("itemDescription", "itemSku", "itemMoney", "itemQty"):
            styles[style_key].fontSize = 8.5
            styles[style_key].leading = 10
        styles["itemDescription"].wordWrap = None
        styles["itemDescription"].alignment = 0
        styles["areaTotal"] = ParagraphStyle("areaTotal", parent=styles["itemMoney"], fontName="Helvetica-Bold",
                                             fontSize=9.5, leading=11)
    # Discount-aware layout mode — decided ONCE for the whole document so the
    # summary table and every item table switch columns consistently (never
    # mixed within a single PDF). Signal: the quotation's own resolved
    # discount_total, backed up by a direct scan of line-item discount_pct
    # (both should always agree since callers resolve effective pct into
    # each item before invoking this function — see _enriched_items_for_pdf).
    has_discount = float(quotation.get("discount_total") or 0) > 0.005 or any(
        float(item.get("discount_pct") or 0) > 0 for item in quotation.get("items", [])
    )
    created = datetime.strptime(pdf_document_date(quotation), "%d-%m-%Y").strftime("%d %b %Y")
    grouped = {room: [item for _, item in entries]
               for room, entries in ordered_room_items(items, quotation.get("rooms")).items()}
    room_order = list(grouped)
    totals_by_room = {room: _room_totals(room_items) for room, room_items in grouped.items()}
    area_nets = [totals_by_room[room][2] for room in room_order]
    if sanitary_quotation:
        area_nets = _reconciled_area_nets(area_nets, quotation.get("grand_total"))

    # --- PAGE 1: supplied BuildCon House quotation cover ---------------------
    # Keep this cover deliberately close to the approved quotation's first
    # page: the broad header, customer and reference information, clear price
    # summary and roomy contractual block are the visual system.  Product
    # images belong on the itemised pages, where up to 17 real selections can
    # be read without turning the cover into a cramped catalogue.
    masthead = [
        _brand_header("PRODUCT QUOTATION<br/><font name='Helvetica' size='8'>Tiles &amp; Sanitaryware Solutions</font>", styles),
        Spacer(1, 3 * mm),
        HRFlowable(width="100%", thickness=1.25, color=BLUE),
    ]
    reference = pdf_reference_label(quotation)
    address = quotation.get("address_snapshot") or customer.get("address") or ""
    if wide_customer_meta:
        labels = ["REFERENCE", "", "ADDRESS", ""]
        details = [reference, "", address, ""]
    else:
        labels = ["REFERENCE", "ATTENDED BY", "PREPARED BY", "ADDRESS"]
        details = [reference, quotation.get("attended_by") or "",
                   quotation.get("prepared_by") or b.get("footer_company_name") or "Buildcon House", address]
    contact_label = "CONTACT NUMBER" if sanitary_quotation else "CONTACT NO."
    date_label = "QUOTATION DATE" if sanitary_quotation else "SELECTION / QUOTATION DATE"
    number_label = "QUOTATION NUMBER" if sanitary_quotation else "QUOTATION NO."
    meta = [
        [Paragraph(label, styles["label"]) for label in ("CUSTOMER NAME", contact_label, date_label, number_label)],
        [Paragraph(_escape(customer.get("name") or quotation.get("customer_name")), styles["body"]), Paragraph(_escape(format_department_phone(quotation.get("phone_snapshot") or customer.get("phone"), floor_id)), styles["body"]), Paragraph(created, styles["body"]), Paragraph(_escape(quotation.get("number")), styles["body"])],
        [Paragraph(label, styles["label"]) if label else "" for label in labels],
        [Paragraph(_escape(value), styles["body"]) if value else "" for value in details],
    ]
    meta_style = [
        ("LINEBELOW", (0, 1), (-1, 1), 0.4, LINE),
        ("LINEBELOW", (0, 3), (-1, 3), 0.4, LINE),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("LEFTPADDING", (0, 0), (-1, -1), 3), ("RIGHTPADDING", (0, 0), (-1, -1), 3),
        ("TOPPADDING", (0, 0), (-1, -1), 1), ("BOTTOMPADDING", (0, 0), (-1, -1), 1),
    ]
    if wide_customer_meta:
        # Give each value two columns and align the first lines when they wrap.
        for row in (2, 3):
            meta_style.extend([("SPAN", (0, row), (1, row)), ("SPAN", (2, row), (3, row))])
        meta_style.extend([("VALIGN", (0, 3), (-1, 3), "TOP"),
                           ("TOPPADDING", (0, 3), (-1, 3), 4), ("BOTTOMPADDING", (0, 3), (-1, 3), 4)])
    if sanitary_quotation:
        meta_style.extend([("TOPPADDING", (0, 0), (-1, -1), 4), ("BOTTOMPADDING", (0, 0), (-1, -1), 4)])
    meta_table = Table(meta, colWidths=[_pw(66.75) * mm] * 4,
                       minRowHeights=[7 * mm, 8 * mm, 7 * mm, 8 * mm], splitInRow=int(wide_customer_meta))
    meta_table.setStyle(TableStyle(meta_style))
    introduction = Paragraph("Dear Sir/Madam, thank you for your interest in our products. We are pleased to offer our most competitive rates for premium tiles and sanitaryware, prepared as per your selection.", styles["body"])

    # ---- Dynamic Quotation Summary: exactly one row per room, no filler ----
    n_rooms = len(room_order)
    if has_discount:
        summary_header = ["SL. NO.", "BATHROOM / AREA", "MRP (Rs.)", "OFFER TOTAL (Rs.)"]
        summary_col_widths = [_pw(v) * mm for v in (20, 120, 63, 64)]
    else:
        summary_header = ["SL. NO.", "BATHROOM / AREA", "TOTAL (Rs.)"]
        summary_col_widths = [_pw(v) * mm for v in (20, 135, 112)]
    summary_rows: list[list[object]] = [[Paragraph(h, styles["tableHead"]) for h in summary_header]]
    for index, room in enumerate(room_order):
        gross = totals_by_room[room][0]
        net = area_nets[index]
        if has_discount:
            summary_rows.append([
                Paragraph(str(index + 1), serial_style), Paragraph(_ellipsize(room, 180), styles["cell"]),
                _SingleLineParagraph(_standard_money(gross), styles["cellCenter"]), _SingleLineParagraph(_standard_money(net), styles["cellCenter"]),
            ])
        else:
            summary_rows.append([
                Paragraph(str(index + 1), serial_style), Paragraph(_ellipsize(room, 180), styles["cell"]),
                _SingleLineParagraph(_standard_money(net), styles["cellCenter"]),
            ])
    if has_discount:
        summary_rows.extend([
            ["", Paragraph("<b>TOTAL</b>", styles["cellCenter"]), Paragraph(f"<b>{_standard_money(quotation.get('subtotal', 0))}</b>", styles["cellCenter"]), Paragraph(f"<b>{_standard_money(quotation.get('grand_total', 0))}</b>", styles["cellCenter"])],
            ["", Paragraph("<b>SPECIAL OFFER TOTAL</b>", styles["cellCenter"]), "", Paragraph(f"<b>{_standard_money(quotation.get('grand_total', 0))}</b>", styles["cellCenter"])],
        ])
    else:
        summary_rows.extend([
            ["", Paragraph("<b>TOTAL</b>", styles["cellCenter"]), Paragraph(f"<b>{_standard_money(quotation.get('subtotal', 0))}</b>", styles["cellCenter"])],
            ["", Paragraph("<b>GRAND TOTAL</b>", styles["cellCenter"]), Paragraph(f"<b>{_standard_money(quotation.get('grand_total', 0))}</b>", styles["cellCenter"])],
        ])
    summary_row_heights = [SUMMARY_HEADER_ROW_MM * mm] + [SUMMARY_ROW_MM * mm] * n_rooms + [SUMMARY_TOTAL_ROW_MM * mm] * 2
    summary_style_cmds = [
        ("GRID", (0, 0), (-1, -1), 0.35, GRID), ("BACKGROUND", (0, 0), (-1, 0), HEADER_GREY),
        ("BACKGROUND", (0, -2), (-1, -1), HEADER_GREY), ("ALIGN", (0, 0), (0, -1), "CENTER"),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"), ("LEFTPADDING", (0, 0), (-1, -1), 3), ("RIGHTPADDING", (0, 0), (-1, -1), 3),
    ]
    if not product_quotation:
        for r in range(2, n_rooms + 1, 2):
            summary_style_cmds.append(("BACKGROUND", (0, r), (0, r), ZEBRA))
    summary = Table(summary_rows, colWidths=summary_col_widths, rowHeights=summary_row_heights, repeatRows=1)
    summary.setStyle(TableStyle(summary_style_cmds))

    terms = [
        "1. Prices quoted are based on the current NET prices at the time of selection.",
        "2. Prices are subject to revision by any brand without prior notice.",
        "3. 100% advance payment is required to confirm orders.",
        "4. Freight and unloading charges will be applicable as per actuals.",
        "5. Delivery timelines are subject to the manufacturer's schedule.",
        "6. Rates are valid for 5 days, unless stated otherwise in writing.",
        "7. Above rates are inclusive of GST @18%, unless stated otherwise.",
        "8. All orders and deliveries are subject to material availability.",
        "9. Prices are subject to change in case of changes in government levy.",
        "10. Cheques should be written in favour of Buildcon House.",
        "11. On confirmation of purchase order, material will be delivered within 15 days.",
        "12. Labour cost is extra and not included in this quotation.",
    ]
    if b.get("terms_text"):
        terms.append(f"Additional terms: {_escape(b['terms_text'])}")
    terms_paragraphs = [Paragraph(term, styles["terms"]) for term in terms[:12]]
    terms_table = Table([[terms_paragraphs[:6], terms_paragraphs[6:]]], colWidths=[_pw(133.5) * mm] * 2)
    terms_table.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 2), ("RIGHTPADDING", (0, 0), (-1, -1), 5),
        ("TOPPADDING", (0, 0), (-1, -1), 0), ("BOTTOMPADDING", (0, 0), (-1, -1), 0),
    ]))
    enquiries = Paragraph(
        f"For general enquiries: M: {_escape(format_department_phone(b.get('footer_phone') or '+91 99099 06652', floor_id))}  |  Email: {_escape(b.get('footer_email') or 'buildconhouse10@gmail.com')}",
        styles["small"],
    )
    signature = Table([[Paragraph("I/We have reviewed and agree to the terms and conditions mentioned in this quotation.", styles["small"]), Paragraph("CUSTOMER SIGNATURE &amp; DATE", styles["signature"])]], colWidths=[_pw(160) * mm, _pw(107) * mm], minRowHeights=[12 * mm])
    signature.setStyle(TableStyle([("BOX", (0, 0), (-1, -1), 0.45, GRID), ("VALIGN", (0, 0), (-1, -1), "MIDDLE"), ("LEFTPADDING", (0, 0), (-1, -1), 4), ("RIGHTPADDING", (0, 0), (-1, -1), 4), ("TOPPADDING", (0, 0), (-1, -1), 1.5), ("BOTTOMPADDING", (0, 0), (-1, -1), 1.5)]))
    terms_section = [Paragraph("TERMS &amp; CONDITIONS", styles["section"]), Spacer(1, 3 * mm), terms_table]
    if b.get("terms_text"):
        terms_section.extend([Spacer(1, 2 * mm), Paragraph(terms[-1], styles["terms"])])
    contact_section = [enquiries, Spacer(1, 4 * mm), signature]
    if b.get("signature_name"):
        sig_line = _escape(b["signature_name"]) + (f", {_escape(b['signature_title'])}" if b.get("signature_title") else "")
        contact_section.append(Paragraph(f"For {_escape(b.get('footer_company_name') or 'Buildcon House')} — {sig_line}", ParagraphStyle("sigLine", parent=styles["small"], alignment=2, spaceBefore=4)))
    story = spaced_cover([
        masthead,
        [meta_table],
        [introduction],
        [Paragraph("PRICE SUMMARY", styles["section"]), Spacer(1, 2 * mm), summary],
        [Paragraph("OUR BRAND PARTNERS", styles["section"]), Spacer(1, 2 * mm), brand_partners_table(styles["cell"])],
        terms_section,
        contact_section,
    ], doc.width, (cover_height_mm - TOP_MARGIN_MM - BOTTOM_MARGIN_MM) * mm)

    # --- PAGES 2+: dynamic item rows per area page -----------------------------
    # Every room renders only its real item rows, paginated at
    # `_max_item_rows_per_page()` capacity (derived from real print geometry,
    # not a hardcoded count) — no blank filler rows, ever. Continuation pages
    # of the same room repeat the brand/area header + column headers and
    # continue the SR NO sequence rather than restarting at 1.
    show_dimensions = bool(quotation.get("include_dimensions")) and any(
        not item.get("exclude_dimension") and _media_urls(item, "dimension_image_urls")
        for item in quotation.get("items") or []
    )
    if has_discount:
        item_header = [
            Paragraph("SR.<br/>NO.", styles["tableHead"]), Paragraph("PRODUCT IMAGE", styles["tableHead"]),
            Paragraph("DIMENSIONS", styles["tableHead"]),
            Paragraph("ARTICLE<br/>NO.", styles["tableHead"]), Paragraph("DESCRIPTION", styles["tableHead"]),
            _SingleLineParagraph("MRP", styles["tableHead"]), Paragraph("QTY", styles["tableHead"]),
            _SingleLineParagraph("MRP TOTAL", styles["tableHead"]),
            Paragraph("OFFER<br/>RATE", styles["tableHead"]), Paragraph("OFFER<br/>TOTAL (Rs.)", styles["tableHead"]),
        ]
        item_widths = [_pw(v) * mm for v in (12, 33, 33, 34, 54, 22, 12, 23, 22, 22)]
    else:
        item_header = [
            Paragraph("SR.<br/>NO.", styles["tableHead"]), Paragraph("PRODUCT IMAGE", styles["tableHead"]),
            Paragraph("DIMENSIONS", styles["tableHead"]),
            Paragraph("ARTICLE<br/>NO.", styles["tableHead"]), Paragraph("DESCRIPTION", styles["tableHead"]),
            Paragraph("RATE<br/>(Rs.)", styles["tableHead"]), Paragraph("QTY", styles["tableHead"]),
            Paragraph("TOTAL<br/>(Rs.)", styles["tableHead"]),
        ]
        item_widths = [_pw(v) * mm for v in (12, 33, 33, 34, 80, 25, 12, 38)]
    if not show_dimensions:
        del item_header[2]
        # Give the freed diagram space to description and monetary columns.
        widths = (12, 33, 34, 64, 28, 12, 30, 27, 27) if has_discount else (12, 33, 34, 90, 36, 12, 50)
        item_widths = [_pw(v) * mm for v in widths]
    max_rows = _max_item_rows_per_page()
    story.append(NextPageTemplate("details"))
    for area_index, room in enumerate(room_order, 1):
        room_items = grouped.get(room, [])
        # Stacked photos and diagrams need more vertical space than ordinary
        # product images. Reduce page capacity when this area contains them.
        media_depth = max((
            max(
                1 + bool(_seat_cover_urls(item)),
                len(_media_urls(item, "dimension_image_urls")) if quotation.get("include_dimensions") and not item.get("exclude_dimension") else 0,
            )
            for item in room_items
        ), default=1)
        usable_rows_mm = (
            PAGE_H_MM - TOP_MARGIN_MM - BOTTOM_MARGIN_MM - DETAIL_BOTTOM_SAFETY_MM
            - AREA_HEADER_BLOCK_MM - ITEM_HEADER_ROW_MM - ITEM_TOTAL_ROW_MM
        )
        media_frame_height_mm = min(_pw(DETAIL_MEDIA_STACK_HEIGHT_MM), (usable_rows_mm - 4) / media_depth)
        media_row_mm = media_depth * media_frame_height_mm + 4 if media_depth > 1 else 0
        area_max_rows = min(max_rows, max(1, int(usable_rows_mm // media_row_mm))) if media_row_mm else max_rows
        blocks = [room_items[i:i + area_max_rows] for i in range(0, len(room_items), area_max_rows)] or [[]]
        sr_offset = 0
        for block_index, block in enumerate(blocks):
            show_area_total = not sanitary_quotation or block_index == len(blocks) - 1
            story.append(PageBreak())
            # The large area title has a fixed vertical band above a readable
            # six-row table; one line retains that capacity.
            area_label = f"AREA {area_index}: <u>{_ellipsize(room, 58)}</u>"
            if block_index:
                area_label += " <font size='9'>(continued)</font>"
            story.append(_brand_header(area_label, styles, style_key="areaTitle"))
            story.extend([Spacer(1, 4 * mm), HRFlowable(width="100%", thickness=1.25, color=BLUE), Spacer(1, 3 * mm)])
            n_data_rows = len(block)
            item_row_mm = max(_item_row_height_mm(n_data_rows), media_row_mm)
            # The product image always gets the same explicit frame.  This is
            # intentionally independent of the number of products in a room:
            # a single selected faucet must not look unlike the same faucet in
            # a six-product bathroom.
            # Table columns use the portrait scale; the image frame must use
            # the same coordinate system.  Previously it remained 23×18 mm
            # inside a 17.5 mm-wide column, physically painting across the
            # article number and pricing cells.
            image_width_mm = _pw(DETAIL_MEDIA_FRAME_WIDTH_MM)
            image_height_mm = media_frame_height_mm
            rows: list[list[object]] = [item_header]
            for offset_in_block, item in enumerate(block):
                sr_no = sr_offset + offset_in_block + 1
                qty = float(item.get("qty") or 0)
                base_rate = float(item.get("unit_price") or 0)
                pct = float(item.get("discount_pct") or 0)
                offer_rate = base_rate * (1 - pct / 100)   # discounted per-unit rate
                line_total = qty * offer_rate
                if sanitary_quotation:
                    line_total = qty * base_rate - _line_discount(item, qty * base_rate)
                listed_mrp = float(item.get("mrp") or base_rate)
                # Normal selections wrap naturally; caps are deliberately
                # high enough that ellipsis is a true final safeguard against
                # unbounded pasted catalogue copy, not the normal rendering.
                description_parts = [quotation_item_description(item, wc_seats)]
                finish = item.get("finish") or item.get("colour") or ""
                if finish:
                    description_parts.append(f"Finish: {finish}")
                description = _ellipsize(" | ".join(description_parts), 210)
                copy_height = item_row_mm if sanitary_quotation else None
                article_cell = _detail_copy(_ellipsize(item.get("sku"), 80), styles["itemSku"], copy_height)
                description_cell = _detail_copy(description, styles["itemDescription"], copy_height)
                qty_cell = (_SingleLineParagraph if sanitary_quotation else Paragraph)(f"{qty:g}", styles["itemQty"])
                seat_urls = _seat_cover_urls(item)
                diagram_urls = _media_urls(item, "dimension_image_urls") if quotation.get("include_dimensions") and not item.get("exclude_dimension") else []
                seat_fallback = seat_urls[0] if not item.get("image") and seat_urls else None
                product_images: list[Flowable] = [_item_img(
                    item, fallback_url=seat_fallback, width_mm=image_width_mm, height_mm=image_height_mm,
                    trim_whitespace=False, image_bytes=image_bytes,
                )]
                product_images.extend(
                    _img(url, width_mm=image_width_mm, height_mm=image_height_mm, trim_whitespace=False, image_bytes=image_bytes)
                    for url in seat_urls[:1] if url != seat_fallback
                )
                diagram_images: list[Flowable] = [
                    _img(url, width_mm=image_width_mm, height_mm=image_height_mm, trim_whitespace=False, image_bytes=image_bytes)
                    for url in diagram_urls
                ]
                if has_discount:
                    rows.append([
                        Paragraph(str(sr_no), serial_style), product_images, diagram_images,
                        article_cell, description_cell,
                        _SingleLineParagraph(_standard_money(listed_mrp), styles["itemMoney"]), qty_cell,
                        _SingleLineParagraph(_standard_money(qty * listed_mrp), styles["itemMoney"]),
                        _SingleLineParagraph(_standard_money(offer_rate), styles["itemMoney"]), _SingleLineParagraph(_standard_money(line_total), styles["itemMoney"]),
                    ])
                else:
                    rows.append([
                        Paragraph(str(sr_no), serial_style), product_images, diagram_images,
                        article_cell, description_cell,
                        _SingleLineParagraph(_standard_money(base_rate), styles["itemMoney"]), qty_cell,
                        _SingleLineParagraph(_standard_money(qty * base_rate), styles["itemMoney"]),
                    ])
                if not show_dimensions:
                    del rows[-1][2]
            row_heights = [ITEM_HEADER_ROW_MM * mm] + [item_row_mm * mm] * n_data_rows
            item_style_cmds = [
                ("GRID", (0, 0), (-1, -1), 0.3, GRID), ("BACKGROUND", (0, 0), (-1, 0), HEADER_GREY),
                ("ALIGN", (0, 1), (0, -1), "CENTER"),
                ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
                ("LEFTPADDING", (0, 0), (-1, -1), 3), ("RIGHTPADDING", (0, 0), (-1, -1), 3),
                ("LEFTPADDING", (1, 1), (2 if show_dimensions else 1, n_data_rows), 1), ("RIGHTPADDING", (1, 1), (2 if show_dimensions else 1, n_data_rows), 1),
                ("TOPPADDING", (0, 1), (-1, n_data_rows), 0.5 * mm), ("BOTTOMPADDING", (0, 1), (-1, n_data_rows), 0.5 * mm),
                ("TOPPADDING", (0, 0), (-1, 0), 2), ("BOTTOMPADDING", (0, 0), (-1, 0), 2),
            ]
            if show_area_total:
                total_row: list[object] = ["" for _ in item_header]
                if sanitary_quotation:
                    net = area_nets[area_index - 1]
                    total_style = styles["areaTotal"]
                    label = f"{_ellipsize(room.upper(), 94)} TOTAL"
                    total_row[0] = _SingleLineParagraph(f"<b>{label}</b>", total_style)
                    amount_col = -2
                    item_style_cmds.extend([
                        ("SPAN", (0, -1), (-3, -1)),
                        ("SPAN", (-2, -1), (-1, -1)),
                        ("LINEABOVE", (0, -1), (-1, -1), 0.8, BLUE),
                    ])
                else:
                    net = sum(
                        float(item.get("qty") or 0) * float(item.get("unit_price") or 0) * (1 - float(item.get("discount_pct") or 0) / 100)
                        for item in block
                    )
                    total_style = styles["itemMoney"]
                    total_label_col = 4 if show_dimensions else 3  # DESCRIPTION column
                    total_row[total_label_col] = Paragraph("<b>TOTAL</b>", styles["cellCenter"])
                    amount_col = -1
                total_row[amount_col] = _SingleLineParagraph(f"<b>{_standard_money(net)}</b>", total_style)
                rows.append(total_row)
                row_heights.append(ITEM_TOTAL_ROW_MM * mm)
                item_style_cmds.extend([
                    ("BACKGROUND", (0, -1), (-1, -1), HEADER_GREY),
                    ("TOPPADDING", (0, -1), (-1, -1), 2), ("BOTTOMPADDING", (0, -1), (-1, -1), 2),
                ])
            if not product_quotation:
                for r in range(2, n_data_rows + 1, 2):
                    item_style_cmds.append(("BACKGROUND", (0, r), (0, r), ZEBRA))
            table = Table(rows, colWidths=item_widths, rowHeights=row_heights, repeatRows=1)
            table.setStyle(TableStyle(item_style_cmds))
            story.append(table)
            sr_offset += n_data_rows

    final = quotation.get("_po_final") or {}
    if final and (final.get("payments") or final.get("additional_costs")
                  or abs(float(final.get("payable_total") or 0) - float(final.get("total") or 0)) > .005):
        # Keep the ledger with the products instead of inserting a duplicate cover.
        story.extend([
            Spacer(1, 4 * mm), Paragraph("Payments and additional costs", styles["section"]),
            Spacer(1, 2 * mm), _po_final_payment_table(quotation, styles["cell"], _pw(267)),
        ])

    doc.build(story)
    rendered = buf.getvalue()
    logger.info(
        "quotation_pdf_complete duration_ms=%.1f bytes=%d image_loader=%s",
        (monotonic() - started_at) * 1000,
        len(rendered),
        image_loader_metrics(),
    )
    return rendered
