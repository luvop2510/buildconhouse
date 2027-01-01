"""Cover the workbook and retirement paths against a disposable Mongo replica."""
from pathlib import Path
from uuid import uuid4
import json

from bson import json_util
from motor.motor_asyncio import AsyncIOMotorClient
from openpyxl import Workbook, load_workbook
import pytest

from scripts.retire_grohe_catalogue import run as retire_grohe
from services import catalog_service
from services.catalog_product_order import (
    CatalogCategoryOrderUpdate, category_order_scope, order_categories, read_category_order, save_category_order,
)
from tests.integration.test_catalogue_management_mongo import cli, local_api
from tests.integration.test_tile_release_godown_mongo import tile_replica  # noqa: F401


FLOOR = "first-floor"


def product(product_id, sku, *, floor=FLOOR, brand="grohe", category="old"):
    return {"id": product_id, "sku": sku, "floor_id": floor, "brand_id": brand, "category_id": category,
            "name": f"Original {sku}", "active": True, "mrp": 100, "price": 90, "updated_at": "before"}


@pytest.mark.asyncio
async def test_scoped_retirement_and_excel_replacement(tile_replica, monkeypatch, tmp_path):
    client = AsyncIOMotorClient(tile_replica)
    database = client[f"grohe_replacement_{uuid4().hex}"]
    workbook_path = tmp_path / "new-catalogue.xlsx"
    errors_path = tmp_path / "preview.xlsx"
    try:
        async with local_api(database, monkeypatch) as origin:
            await database.brands.insert_many([
                {"id": "grohe", "name": "Grohe", "slug": "grohe", "floor_id": FLOOR},
                {"id": "other", "name": "Hansgrohe", "slug": "hansgrohe", "floor_id": FLOOR},
            ])
            await database.categories.insert_many([
                {"id": category, "slug": category, "name": label, "floor_id": FLOOR, "brand_id": "grohe"}
                for category, label in [("old", "Old"), ("showers", "Showers"), ("accessories", "Accessories")]
            ])
            await database.products.insert_many([
                product("old-chrome", "24500000"), {**product("old-unused", "24501000"), "is_custom": True},
                product("other-floor", "24500000", floor="ground-floor"),
                product("other-brand", "24500000", brand="other"),
            ])
            line = {"product_id": "old-chrome", "sku": "24500000", "qty": 2, "unit_price": 90,
                    "finish": "Chrome", "image": "https://example.test/original.webp"}
            quotation = {"id": "quote", "status": "draft", "floor_id": FLOOR, "items": [line]}
            order = {"id": "purchase", "status": "ordered", "floor_id": FLOOR, "items": [line]}
            await database.quotations.insert_one(dict(quotation))
            await database.purchase_orders.insert_one(dict(order))
            await database.product_media.insert_one({
                "id": "original-image", "product_id": "old-chrome", "floor_id": FLOOR, "brand_id": "grohe",
                "role": "hero", "source_type": "supplier", "bucket": "photos", "storage_key": "chrome.webp",
                "public_url": "https://example.test/original.webp", "sha1": "fixture-sha1",
            })
            preview = await retire_grohe(database)
            assert preview["active_products"] == 2 and preview["editable_quotations"] == 1
            assert preview["purchase_orders"] == 1
            await database.products.update_one({"id": "old-unused"}, {"$set": {"stock": 5}})
            with pytest.raises(ValueError, match="changed since"):
                await retire_grohe(database, preview["revision"], tmp_path / "backup")
            preview = await retire_grohe(database)
            cleared = await retire_grohe(database, preview["revision"], tmp_path / "backup")
            assert cleared["retired"] == 2 and cleared["remaining_active"] == 0
            backup = Path(cleared["backup"])
            assert backup.stat().st_mode & 0o777 == 0o600
            before = json_util.loads(backup.read_text())
            assert {row["id"] for row in before["products"]} == {"old-chrome", "old-unused"}
            assert before["product_media"][0]["id"] == "original-image"
            assert await database.products.count_documents({"active": True}) == 2
            assert (await database.products.find_one({"id": "old-unused"}))["catalog_deleted_at"]
            assert "catalog_deleted_at" not in await database.products.find_one({"id": "old-chrome"})
            assert await database.product_media.count_documents({"id": "original-image"}) == 1

            workbook = Workbook()
            sheet = workbook.active
            sheet.append(["Article No.", "Product Name", "Category", "Series", "Finish", "Family Key", "MRP", "Must Buy"])
            sheet.append(["24500AL0", "Shower graphite", "Showers", "Rainshower", "Hard Graphite Matte", "shower-1", 220, "Must Buy Conceal 35500000"])
            sheet.append(["25500000", "A second shower", "Showers", "", "Chrome", "", 140, ""])
            sheet.append(["24500000", "Shower chrome", "Showers", "Rainshower", "Chrome", "shower-1", 150, "35500000 / 35501000"])
            sheet.append(["25502000", "Matte-only shower", "Showers", "", "Matte Black", "", 160, ""])
            sheet.append(["35500000", "Z concealed body", "Accessories", "", "Chrome", "", 50, ""])
            sheet.append(["35501000", "A concealed body", "Accessories", "", "", "", 70, ""])
            sheet.append(["25501000", "Unresolved shower", "Showers", "", "Chrome", "", 100, "Must Buy Conceal 99999999"])
            workbook.save(workbook_path)
            args = ("import", "--floor", "sanitary", "--brand", "grohe", "--operation", "sync", str(workbook_path))
            code, output, error = await cli(origin, *args, "--errors", str(errors_path))
            assert code == 0, error
            assert json.loads(output)["summary"] == {"add": 5, "update": 1, "rejected": 1}
            errors = load_workbook(errors_path, read_only=True)
            assert "Unresolved Must Buy article(s): 99999999" in list(errors.active.values)[1][-1]
            errors.close()
            code, output, error = await cli(origin, *args, "--apply")
            assert code == 0, error
            assert json.loads(output)["result"]["applied"] == 6

            async def assert_catalogue(category_ids, all_articles, sort):
                categories = await catalog_service.list_categories_with_counts("grohe", [FLOOR])
                ordering = await read_category_order(database, category_order_scope(FLOOR, "grohe"))
                assert [category["id"] for category in order_categories(categories, ordering)] == category_ids
                result = await catalog_service.list_family_groups(
                    brand_id="grohe", category_id="showers", subcategory=None, series=None, q=None,
                    limit=10, skip=0, floor_ids=[FLOOR], sort="source",
                )
                assert [item["variants"][0]["sku"] for item in result["items"]] == ["24500000", "25500000", "25502000"]
                across_categories = await catalog_service.list_family_groups(
                    brand_id="grohe", category_id=None, subcategory=None, series=None, q=None,
                    limit=10, skip=0, floor_ids=[FLOOR], sort=sort,
                )
                assert [item["variants"][0]["sku"] for item in across_categories["items"]] == all_articles
                chrome, graphite = result["items"][0]["variants"]
                assert chrome["id"] == "old-chrome" and chrome["image"] == line["image"]
                assert chrome["price"] == 150 and chrome["series"] == "Rainshower"
                assert [part["sku"] for part in chrome["concealed_part_options"]] == ["35500000", "35501000"]
                assert chrome["must_buy_unresolved"] == []
                assert [part["unit_price"] for part in graphite["concealed_part_options"]] == [50]

            initial_categories = ["showers", "accessories"]
            initial_articles = ["24500000", "25500000", "25502000", "35500000", "35501000"]
            await assert_catalogue(initial_categories, initial_articles, "default")
            await database.product_usage.insert_one({
                "product_id": (await database.products.find_one({"sku": "35500000", "brand_id": "grohe"}))["id"],
                "user_id": "viewer", "count": 300,
            })
            monkeypatch.setattr(catalog_service, "_SNAPSHOT_ROW_LIMITS", {**catalog_service._SNAPSHOT_ROW_LIMITS, "products": 1})
            assert (await catalog_service.refresh_catalog_snapshot()).database_backed
            await assert_catalogue(initial_categories, initial_articles, "default")
            category_ids = ["accessories", "showers"]
            body = CatalogCategoryOrderUpdate(expected_version=0, category_ids=category_ids)
            scope = category_order_scope(FLOOR, "grohe")
            assert await save_category_order(database, scope, body, "owner", initial_categories) == 1
            assert await save_category_order(database, scope, body, "owner", initial_categories) == 1
            reordered_articles = ["35500000", "35501000", "24500000", "25500000", "25502000"]
            await assert_catalogue(category_ids, reordered_articles, "default")
            monkeypatch.setattr(catalog_service, "_SNAPSHOT_ROW_LIMITS", {**catalog_service._SNAPSHOT_ROW_LIMITS, "products": 1000})
            assert not (await catalog_service.refresh_catalog_snapshot()).database_backed
            await assert_catalogue(category_ids, reordered_articles, "default")

            annual = tmp_path / "annual-catalogue.csv"
            annual.write_text("Article No.,Product Name,Category,MRP,Availability\n"
                              "25502000,,,,Discontinued\n"
                              "25503000,Updated shower,Showers,180,In Stock\n", encoding="utf-8")
            code, output, error = await cli(origin, "import", "--floor", "sanitary", "--brand", "grohe",
                                            "--operation", "sync", str(annual), "--apply")
            assert code == 0, error
            assert json.loads(output)["result"]["applied"] == 2
            assert await database.products.count_documents({
                "floor_id": FLOOR, "brand_id": "grohe", "sku": "25502000", "active": False,
                "grohe_catalogue_retired_at": {"$ne": None},
            }) == 1
            assert await database.products.count_documents({"floor_id": FLOOR, "brand_id": "grohe",
                                                            "sku": "25503000", "active": True, "mrp": 180}) == 1
            assert await database.products.count_documents({"id": "old-unused", "active": False}) == 1
            assert await database.quotations.find_one({"id": "quote"}, {"_id": 0}) == quotation
            assert await database.purchase_orders.find_one({"id": "purchase"}, {"_id": 0}) == order
    finally:
        await client.drop_database(database.name)
        client.close()
