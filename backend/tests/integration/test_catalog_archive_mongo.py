"""Archive catalogue references through HTTP without rewriting saved documents."""
from uuid import uuid4

from fastapi import FastAPI, Request
import httpx
from motor.motor_asyncio import AsyncIOMotorClient
import pytest

import db as connection
from auth import get_current_user
from models import UserPublic
from routes import catalog_routes
from services import catalog_database, catalog_service
from services.mutation_admission import MutationAdmissionMiddleware, admission
from services.mutation_scopes import CATALOG
from tests.integration.test_tile_release_godown_mongo import tile_replica  # noqa: F401


@pytest.mark.asyncio
async def test_delete_brand_and_empty_category_preserve_history_and_other_floors(tile_replica, monkeypatch):
    client = AsyncIOMotorClient(tile_replica)
    database = client[f"catalogue_archive_{uuid4().hex}"]
    try:
        for module in (connection, catalog_routes, catalog_database, catalog_service):
            monkeypatch.setattr(module, "db", database)
        monkeypatch.setattr(catalog_service, "_snapshot", None)
        floor = "first-floor"
        other_floor = "ground-floor"
        brand = {"id": "target", "name": "A & B", "slug": "a-b", "floor_id": floor}
        retained_brand = {"id": "other", "name": "Other", "slug": "other", "floor_id": floor}
        await database.brands.insert_many([brand, retained_brand, {**brand, "_id": "other-floor", "floor_id": other_floor}])
        category = {"id": "brand-category", "name": "Brand Category", "slug": "brand-category", "floor_id": floor, "brand_id": brand["id"]}
        parent = {"id": "parent", "name": "Parent", "slug": "parent", "floor_id": floor}
        child = {"id": "child", "name": "Child", "slug": "child", "floor_id": floor, "parent_id": parent["id"]}
        await database.categories.insert_many([category, parent, child, {**child, "_id": "other-floor-child", "floor_id": other_floor}])
        active = {"id": "active", "sku": "24500000", "name": "Shower", "floor_id": floor, "brand_id": brand["id"],
                  "category_id": category["id"], "active": True, "price": 300, "catalog_version": 4}
        old = {**active, "id": "historical", "sku": "24501000", "active": False, "category_id": child["id"]}
        other = {**active, "id": "other-active", "brand_id": retained_brand["id"], "category_id": parent["id"],
                 "accessory_ids": [active["id"]]}
        await database.products.insert_many([active, old, other, {**active, "_id": "other-active-floor", "floor_id": other_floor}])
        line = {"product_id": active["id"], "sku": active["sku"], "unit_price": 150, "qty": 2, "image": "https://example.test/photo"}
        quote = {"id": "quote", "floor_id": floor, "items": [line]}
        purchase = {"id": "purchase", "floor_id": floor, "brand_id": brand["id"], "items": [line]}
        await database.quotations.insert_one(dict(quote))
        await database.purchase_orders.insert_one(dict(purchase))
        await database.product_media.insert_one({
            "id": "photo", "floor_id": floor, "product_id": active["id"], "brand_id": brand["id"],
            "bucket": "test", "storage_key": "photo", "public_url": line["image"], "sha1": "test",
        })
        stock = {"id": "current-stock", "floor_id": floor, "brand_id": brand["id"], "product_id": active["id"],
                 "available_qty": 0, "loaned_out_qty": 1}
        await database.godown_stock.insert_one(stock)

        app = FastAPI()
        app.include_router(catalog_routes.router, prefix="/api")
        app.add_middleware(MutationAdmissionMiddleware)

        async def identity(request: Request):
            return UserPublic(id="test-owner", email="owner@example.test", full_name="Owner",
                              role=request.headers.get("x-test-role", "owner"),
                              active_floor_id=request.headers.get("x-floor-id", floor), floor_ids=[floor])

        app.dependency_overrides[get_current_user] = identity
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://fixture") as http:
            async def delete_brand(confirmation=brand["name"], headers=None):
                return await http.delete("/api/brands/target", params={"confirmation": confirmation}, headers=headers)

            assert (await delete_brand(headers={"x-test-role": "purchase"})).status_code == 403
            assert (await delete_brand(headers={"x-floor-id": "second-floor"})).status_code == 403
            assert (await delete_brand("Another name")).status_code == 422
            assert (await delete_brand()).status_code == 409
            await database.godown_stock.update_one({"id": stock["id"]}, {"$set": {"loaned_out_qty": 0}})
            assert (await delete_brand()).status_code == 409
            await database.products.update_one({"id": other["id"]}, {"$set": {"accessory_ids": []}})
            async with admission(database, operation="fixture-writer", scope=CATALOG):
                assert (await delete_brand()).status_code == 409
            assert (await http.delete("/api/categories/parent")).status_code == 409
            assert (await http.delete("/api/categories/brand-category")).status_code == 409
            assert (await http.delete("/api/categories/child")).json() == {"ok": True}
            assert (await http.delete("/api/categories/child")).json() == {"ok": True}
            assert await database.categories.count_documents({"id": child["id"], "floor_id": floor, "catalog_archived_at": {"$ne": None}}) == 1
            archived = await delete_brand()
            assert archived.status_code == 200, archived.text
            assert archived.json() == {"ok": True, "retired_products": 1}
            assert (await delete_brand()).json() == archived.json()

            async def assert_catalogue_hidden():
                assert [row["id"] for row in (await http.get("/api/brands")).json()] == ["other"]
                assert [row["id"] for row in (await http.get("/api/categories")).json()] == ["parent"]
                assert (await http.get("/api/products/active")).status_code == 404

            await assert_catalogue_hidden()
            monkeypatch.setattr(catalog_service, "_SNAPSHOT_ROW_LIMITS", {**catalog_service._SNAPSHOT_ROW_LIMITS, "products": 0})
            assert (await catalog_service.refresh_catalog_snapshot()).database_backed
            await assert_catalogue_hidden()
            assert await database.products.count_documents({"id": active["id"], "floor_id": floor,
                                                            "active": False, "catalog_version": 5}) == 1
            assert await database.products.count_documents({"id": active["id"], "floor_id": other_floor, "active": True}) == 1
            assert await database.products.count_documents({"id": old["id"], "category_id": child["id"]}) == 1
            assert await database.brands.count_documents({"id": brand["id"], "floor_id": other_floor, "catalog_archived_at": None}) == 1
            assert await database.quotations.find_one({"id": quote["id"]}, {"_id": 0}) == quote
            assert await database.purchase_orders.find_one({"id": purchase["id"]}, {"_id": 0}) == purchase
            assert await database.product_media.count_documents({"id": "photo"}) == 1
    finally:
        await client.drop_database(database.name)
        client.close()
