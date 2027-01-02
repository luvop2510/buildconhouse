"""Verify Grohe's saved catalogue against both indexed and in-memory reads."""
from importlib import import_module
from uuid import uuid4

from motor.motor_asyncio import AsyncIOMotorClient
import pytest

from services import catalog_service as catalog
from tests.integration.test_catalog_database_scale import product, setup
from tests.integration.test_tile_release_godown_mongo import tile_replica  # noqa: F401


def placement(entry_id, category, name, order, price, **extra):
    return {"entry_id": entry_id, "source_catalog": "grohe_mrp_2026_27", "category_id": category,
            "name": name, "source_order": order, "grohe_source_order": order, "mrp": price,
            "image_url": f"https://example.test/{entry_id}.webp", **extra}


@pytest.mark.asyncio
async def test_grohe_migration_groups_old_articles_and_preserves_exact_listing_selection(tile_replica, monkeypatch):
    client = AsyncIOMotorClient(tile_replica)
    db = client[f"grohe_finishes_{uuid4().hex}"]
    setup(monkeypatch, db)
    try:
        await db.brands.insert_many([
            {"id": "grohe", "name": "Grohe", "floor_id": "first-floor"},
            {"id": "another", "name": "Hansgrohe", "floor_id": "first-floor"},
        ])
        scope = {"brand_id": "grohe", "family_key": None, "family_name": None, "category_id": "primary"}
        chrome_entries = [
            placement("chrome-primary", "primary", "Chrome in primary", 1, 125),
            placement("chrome-other", "other", "Chrome in other", 2, 250),
            placement("chrome-special", "other", "Different use", 4, 400, listing_variant="Different use"),
        ]
        await db.products.insert_many([
            product(1, **scope, sku="1046440000", finish="Chrome", catalog_entries=chrome_entries),
            product(2, **{**scope, "category_id": "separate"}, sku="104644AL00", finish="AL00", variant_label="AL00", catalog_entries=[
                placement("graphite-primary", "separate", "Graphite in primary", 0, 140),
                placement("graphite-other", "other", "Graphite in other", 3, 350),
            ]),
            product(3, **{**scope, "category_id": "other"}, sku="104644GL00", finish="Glossy Gold"),
            product(4, **scope, sku="104644DC00", finish="DC00", active=False),
            product(5, **{**scope, "brand_id": "another"}, sku="104644AL00", finish="AL00"),
            product(6, **scope, floor_id="ground-floor", sku="104644AL00", finish="AL00"),
            product(7, **scope, sku="104644KF00", finish="KF00", is_custom=True),
            product(8, **{**scope, "category_id": "separate"}, sku="1046440001", finish="Chrome", catalog_entries=[
                placement("chrome-separate", "separate", "Chrome in separate", 5, 140),
            ]),
            product(9, **{**scope, "category_id": "other"}, sku="104644A000", finish="Glossy Hard Graphite", catalog_entries=[
                placement("glossy-other", "other", "Glossy in other", 6, 300),
            ]),
            product(10, **scope, sku="104644LS00", finish="Midnight Blue Glossy"),
        ])
        await db.product_media.insert_one({
            "id": "graphite-photo", "brand_id": "grohe", "floor_id": "first-floor", "product_id": "p2",
            "role": "hero", "source_type": "supplier", "bucket": "test", "storage_key": "graphite.webp",
            "sha1": "graphite", "public_url": "https://example.test/graphite.webp",
        })
        migrate = import_module("migrations.0049_grohe_finish_families").up
        await migrate(db)
        checkpoint = await db.products.find_one({"id": "p2"})
        await migrate(db)
        assert await db.products.find_one({"id": "p2"}) == checkpoint
        assert checkpoint["sku"] == "104644AL00" and checkpoint["finish"] == checkpoint["variant_label"] == "Hard Graphite Matte"
        assert checkpoint["price"] == 3 and checkpoint["catalog_entries"][1]["mrp"] == 350
        assert "family_key" not in await db.product_media.find_one({"id": "graphite-photo"})
        assert await db.products.count_documents({"id": {"$in": ["p4", "p5", "p6", "p7"]}, "family_key": None}) == 4

        for cutoff in (100, 1):
            monkeypatch.setattr(catalog, "_SNAPSHOT_ROW_LIMITS", {**catalog._SNAPSHOT_ROW_LIMITS, "products": cutoff})
            snapshot = await catalog.refresh_catalog_snapshot()
            assert snapshot.database_backed == (cutoff == 1)
            primary = await catalog.list_family_groups(
                brand_id="grohe", category_id="primary", subcategory=None, series=None, q=None,
                limit=10, skip=0, floor_ids=["first-floor"], sort="source",
            )
            assert primary["items"][0]["sample_product_id"] == "p10"
            assert primary["items"][0]["variants"][0]["finish"] == "Midnight Blue Glossy"
            groups = await catalog.list_family_groups(
                brand_id="grohe", category_id="other", subcategory=None, series=None, q=None,
                limit=10, skip=0, floor_ids=["first-floor"], sort="source",
            )
            assert groups["total"] == 2
            normal, alternate = groups["items"]
            assert normal["listing_id"] == "glossy-other"
            assert normal["product_count"] == 4
            assert alternate["listing_id"] == "chrome-special"
            assert [item["id"] for item in alternate["variants"]] == ["p1"]
            selected = await catalog.product_by_id("p1", ["first-floor"], "chrome-other")
            siblings = {row["id"]: row for row in selected["family_variants"]}
            assert set(siblings) == {"p1", "p2", "p3", "p9"}
            graphite = siblings["p2"]
            assert (graphite["name"], graphite["listing_id"], graphite["price"], graphite["image"]) == (
                "Graphite in other", "graphite-other", 350, "https://example.test/graphite-other.webp",
            )
            manual = await catalog.product_by_id("p3", ["first-floor"])
            assert {row["id"] for row in manual["family_variants"]} == {"p1", "p2", "p3", "p9"}
            exact = await catalog.list_family_groups(
                brand_id="grohe", category_id="other", subcategory=None, series=None, q="1046440000",
                limit=10, skip=0, floor_ids=["first-floor"], sort="source",
            )
            assert exact["items"][0]["listing_id"] == "chrome-other"
    finally:
        await client.drop_database(db)
        client.close()
