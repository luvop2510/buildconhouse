"""Exact persisted concealed associations survive every catalog read shape."""
import pytest

from services.catalogue_changes import flag_unresolved_must_buy
from services.catalog_service import _build_snapshot, hydrate_product


def product(product_id, sku, *, brand="brand-a", floor="first-floor", **values):
    return {"id": product_id, "sku": sku, "name": product_id, "floor_id": floor,
            "brand_id": brand, "category_id": "mixers", "price": 100, "mrp": 120,
            "active": True, "images": [], **values}


def hydrate(selected, *others):
    return hydrate_product(selected, _build_snapshot([selected, *others], [], [], [], []))


def test_selected_id_wins_over_same_sku_at_another_brand_and_refreshes_price():
    trim = product("trim", "TRIM", concealed_part={"sku": "BODY", "product_id": "body-b", "unit_price": 1, "name": "Old body", "qty": 2})
    result = hydrate(trim, product("body-a", "BODY"), product("body-b", "BODY", brand="brand-b", price=350, name="Chosen body"))
    assert result["concealed_part"]["product_id"] == "body-b"
    assert result["concealed_part"]["name"] == "Chosen body"
    assert result["concealed_part"]["unit_price"] == 350
    assert result["concealed_part"]["qty"] == 2


def test_sku_only_legacy_association_prefers_its_brand_and_rejects_ambiguity():
    trim = product("trim", "TRIM", concealed_part={"sku": "BODY"})
    result = hydrate(trim, product("body-b", "BODY", brand="brand-b"), product("body-a", "BODY"))
    assert result["concealed_part"]["product_id"] == "body-a"
    ambiguous = hydrate(trim, product("body-b", "BODY", brand="brand-b"), product("body-c", "BODY", brand="brand-c"))
    assert ambiguous["concealed_part"]["product_id"] is None


def test_saved_id_is_not_replaced_by_an_unrelated_matching_sku():
    trim = product("trim", "TRIM", concealed_part={"sku": "BODY", "product_id": "retired"})
    result = hydrate(trim, product("retired", "BODY", active=False), product("other-body", "BODY"))
    assert result["concealed_part"]["product_id"] is None
    foreign = hydrate(trim, product("retired", "BODY", floor="ground-floor"), product("other-body", "BODY"))
    assert foreign["concealed_part"]["product_id"] is None


def test_family_sibling_without_association_exposes_explicit_null():
    trim = product("trim", "TRIM", family_key="trim-family", finish="Chrome", concealed_part={"sku": "BODY", "product_id": "body"})
    black = product("black", "BLACK", family_key="trim-family", finish="Black")
    result = hydrate(trim, black, product("body", "BODY"))
    assert next(row for row in result["variants"] if row["id"] == "black")["concealed_part"] is None
    assert result["concealed_part"]["product_id"] == "body"


@pytest.mark.parametrize(("price", "status", "usable"), [
    (None, "known", False), (float("inf"), "known", False),
    (float("nan"), "known", False), (-1, "known", False), (50, "unspecified", False),
    (0, None, False), (0, "known", True), (50, None, True),
])
def test_must_buy_rejects_unverified_accessory_rates_in_preview_and_hydration(price, status, usable):
    trim = product("trim", "TRIM", must_buy_skus=["BODY"])
    accessory = product("body", "BODY", price=price, price_status=status)
    result = hydrate(trim, accessory)
    preview = {"sku": "TRIM", "action": "add", "delta": {"must_buy_skus": ["BODY"], "price": 100}, "errors": []}
    flag_unresolved_must_buy([preview], {"BODY": accessory})

    if usable:
        assert result["concealed_part_options"][0]["unit_price"] == price
        assert result["must_buy_unresolved"] == []
        assert preview["action"] == "add"
    else:
        assert result["concealed_part_options"] == []
        assert result["must_buy_unresolved"] == ["BODY"]
        assert preview["action"] == "rejected"
        assert preview["errors"] == ["Unresolved Must Buy article(s): BODY"]


def test_reviewed_grohe_placement_uses_its_own_image_and_all_required_groups():
    from services.catalog_service import _family_card_key, _listing_products, _unique_listings

    cascade = {"entry_id": "cascade", "listing_variant": "Cascade", "category_id": "mixers",
               "name": "Cascade", "image_url": "https://images.example/cascade.png",
               "must_buy_groups": [{"label": "Concealed", "skus": ["CASCADE"]}]}
    rainfall = {"entry_id": "rainfall", "listing_variant": "Rainfall", "category_id": "mixers",
                "name": "Rainfall", "image_url": "https://images.example/rainfall.png",
                "must_buy_groups": [{"label": "Concealed", "skus": ["RAINFALL"]},
                                    {"label": "Cover plates", "skus": ["COVER", "MISSING"]}]}
    trim = product("trim", "TRIM", must_buy_skus=["CASCADE"], catalog_entries=[cascade, rainfall])
    snapshot = _build_snapshot([trim, product("rough-in", "RAINFALL"), product("cover", "COVER"),
                                product("other-brand", "MISSING", brand="other")], [], [], [], [])
    placements = _unique_listings(_listing_products(snapshot, (trim,)))
    assert [item["listing_id"] for item in placements] == ["cascade", "rainfall"]
    assert len({_family_card_key(item) for item in placements}) == 2
    selected = hydrate_product(placements[1], snapshot)
    assert selected["hero_image_url"] == rainfall["image_url"]
    assert [group["label"] for group in selected["must_buy_groups"]] == ["Concealed", "Cover plates"]
    assert [[option["sku"] for option in group["options"]] for group in selected["must_buy_groups"]] == [
        ["RAINFALL"], ["COVER"],
    ]
    assert selected["must_buy_groups"][1]["unresolved"] == ["MISSING"]
