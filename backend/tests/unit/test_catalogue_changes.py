from types import SimpleNamespace

import pytest

from services.catalogue_changes import effective_mrp, new_product, preview_rows, resolve_reviewed_tile_identities, resolve_supplier_identities
from services.catalog_service import _product_listing


def source(sku, fields, *, image_hashes=None, row=2):
    return {"sku": sku, "fields": fields, "row": row, "sheet": "Products", "errors": [],
            "image_hashes": image_hashes or []}


def current(sku, **fields):
    return {"id": f"product:{sku}", "sku": sku, "updated_at": "saved", "category_id": "cat",
            "name": "Original", "mrp": 140, "price": 95, "images": ["legacy"], **fields}


def test_price_preview_and_listing_preserve_offer_on_supplier_placement():
    job = {"_id": "price-job", "operation": "prices", "floor_id": "first-floor"}
    entries = [{"entry_id": "one", "mrp": 130}, {"entry_id": "two", "mrp": 130}]
    product = current("001", catalog_entries=entries)
    valid, missing, stale, ambiguous, unchanged = preview_rows(
        job, [
            source("001", {"current_mrp": 130, "new_mrp": 165, "price": 12, "name": "Other"}, image_hashes=["rejected-image"]),
            source("01", {"new_mrp": 25}, row=3),
            source("STALE", {"current_mrp": 139, "new_mrp": 150}, row=4),
            source("AMBIGUOUS", {"new_mrp": 150}, row=5),
            source("BLANK", {"current_mrp": 140}, row=6),
        ], {"001": product, "STALE": current("STALE"), "BLANK": current("BLANK"),
            "AMBIGUOUS": current("AMBIGUOUS", catalog_entries=[{"mrp": 140}, {"mrp": 170}])},
        {}, {"catalogue_prices"},
    )
    assert valid["action"] == "price" and valid["previous_mrp"] == 130
    assert valid["delta"] == {"mrp": 165, "catalog_mrp_only_override": True}
    assert valid["image_hashes"] == []
    patched = {**product, **valid["delta"]}
    assert effective_mrp(patched) == 165
    assert patched["price"] == 95 and patched["name"] == "Original" and patched["images"] == ["legacy"]
    for entry in entries:
        before, after = _product_listing(product, entry), _product_listing(patched, entry)
        assert before["price"] == after["price"] == 130
        assert before["mrp"] == 130 and after["mrp"] == 165
    assert missing["action"] == stale["action"] == ambiguous["action"] == "rejected"
    assert "no matching product" in missing["errors"][0]
    assert "changed" in stale["errors"][0]
    assert "conflicting" in ambiguous["errors"][0]
    assert unchanged["action"] == "unchanged"


def test_add_ignores_existing_and_rejects_conflicting_duplicate_source_rows():
    job = {"_id": "add-job", "operation": "add", "floor_id": "first-floor"}
    fields = {"name": "Basin", "category": "Basins", "mrp": 100}
    existing, new, duplicate, conflict = preview_rows(
        job, [source("001", fields), source("002", fields, row=3), source("003", fields, row=4),
              source("003", {**fields, "mrp": 300}, row=5)],
        {"001": current("001")}, {"basins": {"id": "cat", "name": "Basins"}},
        {"catalogue_products_add"},
    )
    assert existing["action"] == "unchanged" and existing["delta"] == {}
    assert new["action"] == "add" and new["sku"] == "002"
    assert new["category"]["id"] == "cat"
    assert duplicate["action"] == conflict["action"] == "rejected"
    assert "Duplicate article" in duplicate["errors"][0]
    assert "Duplicate article" in conflict["errors"][0]


def test_sync_checks_new_tile_measurements_and_preserves_existing_specs():
    job = {"_id": "tile-job", "operation": "sync", "floor_id": "ground-floor", "create_categories": True}
    existing, new = preview_rows(
        job, [source("OLD", {"specs": {"pcs_per_box": "3"}, "price": 100}), source("NEW", {
            "name": "New", "category": "Tile", "mrp": 100, "size": "600x600",
            "specs": {"price_unit": "sqft", "sqft_per_box": 15},
        }, row=3)],
        {"OLD": current("OLD", specs={"direction": "long", "pcs_per_box": "5"})}, {},
        {"catalogue_categories", "catalogue_products_add", "catalogue_products_edit"},
    )
    assert existing["action"] == "rejected"
    assert "permission" in existing["errors"][0]
    assert existing["delta"]["specs"] == {"direction": "long", "pcs_per_box": "3"}
    assert new["action"] == "rejected"
    assert new["errors"] == ["Pieces per Box is required for a new product."]


@pytest.mark.asyncio
async def test_mixed_tile_import_reuses_unique_legacy_identity_and_rejects_ambiguous_matches():
    saved = [
        {"sku": "ORIGINAL", "name": "DECOR A (600x600)", "size": "600 × 600 mm"},
        {"sku": "NESTED", "name": "B (600x600)", "size": "600X600",
         "variants": [{"sku": "VARIANT", "name": "F"}]},
        {"sku": "DUPLICATE-1", "name": "C", "size": "600X600"},
        {"sku": "DUPLICATE-2", "name": "C", "size": "600X600"},
        {"sku": "COLLISION", "name": "Other", "size": "600X600"},
    ]

    async def find(selector, projection):
        assert selector == {"floor_id": "ground-floor", "brand_id": "brand"}
        for product in saved:
            yield product

    rows = [source(sku, {"name": name, "size": "600X600", "category": "Tiles"}) for sku, name in (
        ("NEW-A", "DÉCOR A"), ("NEW-B", "B"), ("NEW-C", "C"), ("COLLISION", "D"), ("NEW-E", "E"), ("NEW-F", "F"),
    )]
    for row in rows:
        row["legacy_identity"] = {key: row["fields"][key] for key in ("name", "size")}
    await resolve_reviewed_tile_identities(SimpleNamespace(products=SimpleNamespace(find=find)),
                                           "ground-floor", "brand", rows)
    assert rows[0]["sku"] == "ORIGINAL" and not rows[0]["errors"]
    assert "category" not in rows[0]["fields"]
    assert all("ambiguous" in row["errors"][0] for row in rows[1:4])
    assert rows[4]["sku"] == "NEW-E" and not rows[4]["errors"]
    assert "ambiguous" in rows[5]["errors"][0]


@pytest.mark.asyncio
async def test_granoland_sync_matches_legacy_variant_and_preserves_a_confirmed_rate():
    fields = {"name": "RIGATO MOCHA STONA", "size": "600 × 1200", "finish": "MATT", "category": "Tiles",
              "mrp": 0, "price": 0, "price_status": "unspecified", "specs": {
                  "price_unit": None, "source_rate": "85P", "needs_pricing": True, "pcs_per_box": "2", "sqft_per_box": 15.5,
              }}
    row = {**source("NEW", fields), "reviewed_source": "granoland",
           "legacy_identity": {key: fields[key] for key in ("name", "size", "finish")}}
    job = {"_id": "granoland-job", "operation": "sync", "floor_id": "ground-floor", "create_categories": True}
    categories = {"tiles": {"id": "cat", "name": "Tiles"}}
    grants = {"catalogue_prices", "catalogue_categories"}
    preview, = preview_rows(job, [row], {}, categories, grants)
    assert preview["action"] == "add"
    assert new_product("ground-floor", "granoland", "cat", "NEW", preview["delta"])["price_status"] == "unspecified"
    unsupported, = preview_rows(job, [source("UPLOADED", fields)], {}, categories, grants)
    assert unsupported["errors"] == ["Price Unit is required for a new product."]
    missing_category, = preview_rows(job, [row], {}, {}, grants)
    assert missing_category["errors"] == ["Category does not exist for this brand."]

    async def find(selector, projection):
        assert selector == {"floor_id": "ground-floor", "brand_id": "granoland"}
        yield {"sku": "LEGACY", "name": "RIGATO MOCHA STONA (600X1200)", "size": "600x1200 mm", "finish": "MATT"}

    await resolve_reviewed_tile_identities(SimpleNamespace(products=SimpleNamespace(find=find)),
                                           "ground-floor", "granoland", [row])
    assert row["sku"] == "LEGACY" and not row["errors"]
    guessed = current("LEGACY", specs={"price_unit": "sqft"})
    rejected, = preview_rows(job, [row], {"LEGACY": guessed}, categories, set())
    assert rejected["errors"] == ["Updating prices requires Update Prices permission."]
    held, = preview_rows(job, [row], {"LEGACY": guessed}, categories, grants)
    assert held["delta"]["price_status"] == "unspecified" and held["delta"]["specs"]["price_unit"] is None
    verified = current("LEGACY", price_status="known", specs={"price_unit": "piece", "staff_note": "confirmed"})
    refreshed, = preview_rows(job, [row], {"LEGACY": verified}, categories, grants)
    assert refreshed["product_id"] == verified["id"]
    assert not {"price_status", "price", "mrp"} & refreshed["delta"].keys()
    assert refreshed["delta"]["specs"] == {**fields["specs"], "needs_pricing": False, "price_unit": "piece", "staff_note": "confirmed"}


@pytest.mark.asyncio
async def test_supplier_family_blocks_archived_match_without_blocking_unrelated_rows():
    saved = [
        {"sku": "ARCHIVED", "name": "FIOR DI PESCO", "size": "1200X1800", "finish": "OPACO NATURAL",
         "category_id": "tiles", "active": False, "catalog_deleted_at": "fixture"},
    ]

    async def find(selector, projection):
        assert selector == {"floor_id": "ground-floor", "brand_id": "dimore"}
        for product in saved:
            yield product

    def supplier(sku, name, size, finish):
        identity = {"name": name, "size": size, "finish": finish}
        return {**source(sku, {**identity, "category": "Tiles", "price": 100, "specs": {"price_unit": "sqft"}}),
                "supplier_identity": identity, "derived_category": True}

    scope = SimpleNamespace(products=SimpleNamespace(find=find))
    brand = {"id": "dimore", "slug": "dimore"}
    rows = [
        supplier("OPACO", "FIOR DI PESCO", "1200 × 1800", "OPACO NATURAL"),
        supplier("LUMI", "FIOR DI PESCO", "1200 × 1800", "LUMINOSO"),
        supplier("OTHER", "Other", "1200 × 2400", "LUMINOSO"),
    ]
    await resolve_supplier_identities(scope, "ground-floor", brand, rows, "sync")
    assert all("Restore archived catalogue article ARCHIVED" in row["errors"][0] for row in rows[:2])
    assert not rows[2]["errors"]

    saved[0].update(active=True, catalog_deleted_at=None)
    for row in rows:
        row["errors"].clear()
    await resolve_supplier_identities(scope, "ground-floor", brand, rows, "sync")
    assert [row["sku"] for row in rows] == ["ARCHIVED", "LUMI", "OTHER"]
    assert rows[0]["family_category_id"] == rows[1]["family_category_id"] == "tiles"
    assert rows[0]["fields"]["family_key"] == rows[1]["fields"]["family_key"] == "dimore:fior-di-pesco"


def test_reviewed_grohe_catalogue_keeps_repeat_article_placements_and_category_order():
    from services.catalogue_changes import prepare_grohe_rows

    def grohe(sku, category, name, article=None, row=3):
        fields = {"name": name, "category": category, "mrp": 190, "finish": "Chrome"}
        if article:
            fields.update(must_buy_skus=[article], must_buy_groups=[{"label": "Concealed", "skus": [article]}])
        return {**source(sku, fields, row=row), "sheet": category, "reviewed_source": "grohe_mrp_2026_27"}

    rows = prepare_grohe_rows([
        grohe("B", "BAU LINE", "B"), grohe("1", "SHOWERS", "Cascade", "CASCADE"),
        grohe("1", "SHOWERS", "Rainfall", "RAINFALL", row=4),
        grohe("R", "CONCEALED BODY", "Rough-in"),
        grohe("R", "WALL MOUNTED", "Rough-in"),
    ])
    assert [row["sku"] for row in rows] == ["R", "1", "B"]
    job = {"_id": "grohe", "operation": "add", "floor_id": "first-floor", "brand_name": "Grohe",
           "create_categories": True}
    plans = preview_rows(job, rows, {}, {}, {"catalogue_categories"})
    assert [plan["action"] for plan in plans] == ["add"] * 3
    assert [placement["category"]["name"] for placement in plans[0]["placements"]] == [
        "CONCEALED BODY", "WALL MOUNTED",
    ]
    assert [placement["entry"]["must_buy_groups"][0]["skus"] for placement in plans[1]["placements"]] == [
        ["CASCADE"], ["RAINFALL"],
    ]


def test_reviewed_grohe_add_extends_existing_sku_with_new_placement_and_leaves_current_fields():
    from services.catalogue_changes import prepare_grohe_rows

    row = {
        **source("R", {"name": "Rough-in", "category": "WALL MOUNTED", "mrp": 140, "finish": "Chrome"}),
        "reviewed_source": "grohe_mrp_2026_27",
    }
    rows = prepare_grohe_rows([row])
    job = {"_id": "grohe", "operation": "add", "floor_id": "first-floor", "brand_name": "Grohe"}
    old = current("R", finish="Chrome")
    existing = {"concealed body": {"id": "cat", "name": "CONCEALED BODY"},
                "wall mounted": {"id": "wall", "name": "WALL MOUNTED"}}
    plan, = preview_rows(job, rows, {"R": old}, existing, set())
    assert plan["action"] == "update"
    assert plan["delta"] == {}
    assert plan["placements"][0]["category"]["id"] == "wall"


def test_grohe_import_groups_article_formats_and_prefers_named_chrome():
    from services.catalogue_changes import prepare_grohe_rows

    rows = prepare_grohe_rows([
        source("104644AL00", {"name": "Square Flush Plate", "category": "TANK & PLATE", "finish": "AL00"}),
        source("1046440000", {"name": "Square SilkMotion Flush Plate", "category": "TANK & PLATE", "finish": "Chrome"}),
        source("104645AL00", {"name": "Round Flush Plate", "category": "TANK & PLATE", "finish": "Matte Hard Graphite"}),
        source("194502433", {"name": "Bath/Shower Mixer", "category": "SINGLE LEVER", "finish": "2433"}),
        source("19450003", {"name": "Bath/Shower Mixer", "category": "SINGLE LEVER", "finish": "Chrome"}),
    ])
    graphite, chrome, round_plate, black, mixer = [row["fields"] for row in rows]
    assert graphite["family_key"] == chrome["family_key"] == "grohe:sku:104644"
    assert graphite["grohe_group_order"] == chrome["grohe_group_order"]
    assert graphite["grohe_finish_order"] > chrome["grohe_finish_order"]
    assert chrome["grohe_chrome_group"] == graphite["grohe_chrome_group"] is True
    assert graphite["finish"] == "Hard Graphite Matte"
    assert graphite["finish_code"] == "AL00"
    assert round_plate["family_key"] == "grohe:sku:104645"
    assert black["family_key"] == mixer["family_key"] == "grohe:sku:19450"
    assert black["finish"] == "Matte Black"


def test_grohe_finish_preserves_source_name_for_a_shared_code():
    from services.catalogue_changes import prepare_grohe_rows

    rows = prepare_grohe_rows([
        source("24260DA0", {"name": "Grandera mixer", "finish": "Matte Rose Gold"}),
        source("24261DA0", {"name": "Different mixer", "finish": "DA0"}),
        source("24262IG0", {"name": "Another mixer", "finish": "IG0"}),
        source("24263ZZ0", {"name": "Unknown finish mixer", "finish": "ZZ0"}),
    ])
    assert [row["fields"].get("finish") for row in rows] == [
        "Rose Gold Matte", "Rose Gold Glossy", "Chrome / Gold", None,
    ]


def test_grohe_variant_fields_keep_known_model_revisions_and_explicit_families_separate():
    from services.grohe_finishes import grohe_variant_fields

    old = grohe_variant_fields("27922000", finish="Chrome")
    new = grohe_variant_fields("27922001", finish="Chrome")
    assert old["family_key"] != new["family_key"]
    assert grohe_variant_fields("194502433", family_key="reviewed")["family_key"] == "reviewed"
    assert grohe_variant_fields("104644AL00", finish="AL")["finish"] == "Hard Graphite Matte"
    assert grohe_variant_fields("104644SD00", finish="Flushing System")["finish"] == "Stainless Steel"
    assert grohe_variant_fields("104644AU00", finish="Matte Hard Graphite", reviewed_source=True)["finish"] == "Vanilla Noir Caesarstone"
    assert grohe_variant_fields("104644AU00", finish="Matte Hard Graphite")["finish"] == "Hard Graphite Matte"
    assert grohe_variant_fields("107061KI00", finish="Accessories")["finish"] == "Chrome / Black"
    assert grohe_variant_fields("38845MF0", finish="Flushing System")["finish"] == "Mirror Glass"


@pytest.mark.parametrize(("sku", "source_finish", "legacy_label", "finish_code"), [
    ("28628001", "Accessories", "Code 8001", "001"),
    ("30274000", "Kitchen", "Code 4000", "000"),
    ("31375000", "Kitchen", "Code 5000", "000"),
    ("31615000", "Kitchen", "Code 5000", "000"),
])
def test_grohe_repairs_legacy_four_character_codes(sku, source_finish, legacy_label, finish_code):
    from services.grohe_finishes import grohe_variant_fields

    fields = grohe_variant_fields(sku, finish=source_finish, variant_label=legacy_label)
    assert fields["finish"] == fields["variant_label"] == "Chrome"
    assert fields["finish_code"] == finish_code


def test_grohe_glossy_labels_appear_before_chrome_and_matte():
    from services.grohe_finishes import grohe_finish_rank

    labels = ["Hard Graphite Matte", "Chrome", "Glossy Gold", "Midnight Blue Glossy", "Rose Gold Glossy"]
    assert sorted(labels, key=grohe_finish_rank) == [
        "Rose Gold Glossy", "Glossy Gold", "Midnight Blue Glossy", "Chrome", "Hard Graphite Matte",
    ]
