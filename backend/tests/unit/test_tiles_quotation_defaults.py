"""Contract tests for the tile-only quotation defaults and totals."""

from models import QuotationLineItem
from services.pricing import tile_quotation_rates
from routes.quotation_routes import _enriched_items_for_pdf, _normalize_tile_items, _normalize_tiles_quotation_update, _require_tile_item_images, _require_tiles_quotation_address, _tile_totals


def _item(**kwargs) -> QuotationLineItem:
    return QuotationLineItem(
        id="line-1",
        product_id="tile-1",
        sku="T-1",
        name="Tile",
        qty=2,
        unit_price=125,
        **kwargs,
    )


def test_tile_offer_rate_defaults_to_product_rate_but_standard_does_not_mutate():
    tile = _item()
    standard = _item()

    _normalize_tile_items([tile], "tiles_quotation")
    _normalize_tile_items([standard], "standard")

    assert tile.offer_rate == 125
    assert standard.offer_rate is None


def test_tile_offer_rate_defaults_to_rate_per_sqft_not_derived_box_rate():
    tile = _item(rate_sqft=70, box_sqft=31)

    _normalize_tile_items([tile], "tiles_quotation")

    assert tile.unit_price == 2170
    assert tile.offer_rate == 70


def test_square_foot_quotation_keeps_box_coverage_as_display_metadata():
    quote = _item(quantity_unit="Sq. Ft.", rate_sqft=150, offer_rate=120, box_sqft=16)
    selection = quote.model_copy()

    _normalize_tile_items([quote], "tiles_quotation")
    _normalize_tile_items([selection], "tiles_selection")

    assert (quote.box_sqft, quote.unit_price, quote.rate_box) == (16, 120, None)
    assert (selection.box_sqft, selection.unit_price, selection.rate_box) == (None, 120, None)

    saved = quote.model_dump()
    saved["unit_price"] = 125
    amended = _normalize_tiles_quotation_update([{**saved, "box_sqft": 15}], [saved], keep_box_coverage=True)[0]
    assert (amended.box_sqft, amended.unit_price, amended.rate_box) == (15, 125, None)


def test_quotation_pdf_uses_saved_piece_rate_when_legacy_square_foot_field_is_present():
    line = _item(price_basis="piece", quantity_unit="Pieces", rate_sqft=20, pcs_per_box="4").model_dump()
    [pdf_line] = _enriched_items_for_pdf({"doc_type": "tiles_quotation", "items": [line]})

    assert tile_quotation_rates(pdf_line, "Pieces", pdf_line["unit_price"]) == ("piece", 125, 500)


def test_tile_transportation_fee_is_separate_from_subtotal_and_in_grand_total():
    totals = _tile_totals({"subtotal": 250, "grand_total": 225, "discount_total": 25}, 75, "tiles_quotation")

    assert totals["subtotal"] == 250
    assert totals["grand_total"] == 300
    assert totals["discount_total"] == 25


def test_transportation_fee_does_not_change_standard_quotation_totals():
    totals = {"subtotal": 250, "grand_total": 225, "discount_total": 25}

    assert _tile_totals(totals, 75, "standard") == totals


def test_tile_quotation_requires_a_non_blank_address():
    import pytest

    for address in (None, "", "   "):
        with pytest.raises(Exception, match="address is required"):
            _require_tiles_quotation_address("tiles_quotation", address)

    _require_tiles_quotation_address("tiles_quotation", "  12 Ring Road  ")
    _require_tiles_quotation_address("tiles_selection", None)


def test_tile_document_pdf_requires_an_image_for_every_product():
    import pytest

    with pytest.raises(Exception, match="Every tile product requires an image"):
        _require_tile_item_images([
            {"sku": "TILE-001", "image": "https://cdn.example.test/tile.jpg"},
            {"sku": "TILE-002", "image": None},
        ])

    _require_tile_item_images([{"sku": "TILE-001", "image": "https://cdn.example.test/tile.jpg"}])
