"""Disposable real replica-set tests for the Settings floor reset."""
import asyncio
import gzip
import os
from uuid import uuid4

import httpx
import pytest
from bson.json_util import loads
from fastapi import FastAPI, HTTPException
from motor.motor_asyncio import AsyncIOMotorClient

from media_storage.base import StorageError
from models import UserPublic
from services.floor_data_reset import FLOORS, VISIBLE_CUSTOMER
from services.mutation_admission import MutationAdmissionMiddleware, admission

URL = os.environ.get("FLOOR_RESET_TEST_MONGO_URL", "")
pytestmark = pytest.mark.skipif(not URL.startswith("mongodb://127.0.0.1:"),
                                reason="requires a disposable local MongoDB replica set")


class VerifiedStore:
    def __init__(self):
        self.objects = {}
        self.private_check = False

    async def require_private_bucket(self, bucket):
        assert bucket == "fixture-private"
        self.private_check = True

    async def upload(self, *, bucket, key, data, content_type, upsert, cache_control):
        assert self.private_check and bucket == "fixture-private" and key not in self.objects
        assert not upsert and cache_control == "private, no-store" and content_type == "application/gzip"
        self.objects[key] = data

    async def download(self, *, bucket, key):
        if key not in self.objects:
            raise StorageError("fixture missing")
        return self.objects[key]


def setup(monkeypatch, database, floor):
    import db as database_module
    from media_storage import factory
    from routes import customer_routes, settings_routes
    from services.analytics import cache

    actor = UserPublic(id="owner", email="owner@example.test", full_name="Owner",
                       role="owner", active_floor_id=floor)
    store = VerifiedStore()
    monkeypatch.setattr(database_module, "db", database)
    monkeypatch.setattr(settings_routes, "db", database)
    monkeypatch.setattr(customer_routes, "db", database)
    monkeypatch.setattr(factory, "get_media_storage", lambda: store)
    monkeypatch.setattr(factory, "private_bucket", lambda: "fixture-private")
    monkeypatch.setattr(cache, "_redis", lambda: None)
    app = FastAPI()
    app.add_middleware(MutationAdmissionMiddleware)
    app.include_router(settings_routes.router, prefix="/api")
    app.include_router(customer_routes.router, prefix="/api")
    app.dependency_overrides[settings_routes.get_current_user] = lambda: actor
    return actor, store, httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


def test_kitchen_reset_preview_permissions_backup_replay_and_cross_floor_isolation(monkeypatch):
    from services.canonical_customers import reuse_customer_for_floor
    from services.customer_search import CustomerSearchService
    from services.kitchen_projects import KitchenProjectService

    async def run():
        client = AsyncIOMotorClient(URL, serverSelectionTimeoutMS=5000)
        db = client["floor_reset_fixture_" + uuid4().hex]
        floor = "second-floor"
        other = "ground-floor"
        endpoint = f"/api/settings/floor-reset/{floor}"
        actor, store, http = setup(monkeypatch, db, floor)
        stage_names = ["lead", "visit", "cad", "design", "quotation", "production", "installation", "completed", "lost"]
        try:
            await db.users.insert_one({"id": actor.id, "role": "owner", "active": True})
            await db.customers.insert_many([
                {"id": "shared", "name": "Shared Customer", "floor_id": floor, "portal_enabled": True},
                {"id": "tiles", "name": "Shared Customer", "floor_id": other, "imported_from_customer_id": "shared"},
                {"id": "old-archived", "name": "Archived Kitchen Customer", "floor_id": floor, "is_deleted": True},
                {"id": "old-deleted", "name": "Deleted Kitchen Customer", "floor_id": floor, "deleted_at": "2026-01-01"},
            ])
            await db.kitchen_projects.insert_many([{"id": stage, "stage": stage, "customer_id": "shared",
                "floor_id": floor, "version": 7, **({"orders": [{"advance": {"amount": 10},
                    "installments": [{"amount": 20}]}], "attachments": [{"storage_key": "shared/file.pdf"}],
                    "quotation_versions": [{"id": "v1"}]} if stage == "production" else {})}
                for stage in stage_names])
            await db.kitchen_stage_followups.insert_one({"id": "stage-follow", "project_id": "design", "floor_id": floor})
            await db.walkins.insert_one({"id": "walk", "customer_id": "shared", "floor_id": floor})
            await db.followups.insert_many([{"id": "local-follow", "customer_id": "shared", "floor_id": floor},
                {"id": "foreign-follow", "customer_id": "shared", "floor_id": other}])
            await db.quotations.insert_many([{"id": "draft", "status": "draft", "floor_id": floor},
                {"id": "ordered", "status": "draft", "floor_id": floor},
                {"id": "foreign-quote", "status": "draft", "customer_id": "shared", "floor_id": other}])
            await db.payments.insert_one({"id": "cash", "floor_id": floor, "quotation_id": "ordered"})
            await db.godown_stock.insert_one({"id": "stock", "floor_id": floor, "qty_on_hand": 14})
            await db.quotation_shares.insert_one({"id": "share", "floor_id": floor, "quotation_id": "draft",
                "storage_key": "shared/file.pdf"})
            await db.activity_events.insert_many([{"id": "crm-history", "floor_id": floor,
                "entity_type": "customer", "customer_id": "shared"},
                {"id": "foreign-history", "floor_id": other, "entity_type": "customer", "customer_id": "shared"}])
            await db.products.insert_one({"id": "preserved-product", "floor_id": floor})
            await db.referrers.insert_one({"id": "architect", "floor_id": floor})
            await db.settings.insert_one({"id": "protected-setting", "value": 20})

            async with http:
                actor.role = "admin"
                denied = await http.post(endpoint + "/backup")
                assert denied.status_code == 403, denied.text
                actor.role = "owner"
                actor.active_floor_id = other
                assert (await http.post(endpoint + "/backup")).status_code == 409
                actor.active_floor_id = floor

                response = await http.post(endpoint + "/backup")
                assert response.status_code == 200, response.text
                review = response.json()
                assert review["backup_verified"]
                assert review["counts"] == {
                    "Customer floor associations": 1, "Projects": 9, "Quotations": 2, "Follow-ups": 2,
                    "Leads and visits": 1, "Activity and conversation records": 1,
                    "Document references (file bytes retained)": 2,
                }
                assert review["protected"]["Payment records"] == 1
                assert review["protected"]["Kitchen advance and payment entries retained"] == 2
                key, archive = next(iter(store.objects.items()))
                backed_up = loads(gzip.decompress(archive))
                assert backed_up["floor_id"] == floor
                assert backed_up["records"]["quotations"][0]["id"] == "draft"
                assert backed_up["records"]["customers"][0]["id"] == "shared"
                assert await db.kitchen_projects.count_documents({"deleted_at": {"$exists": False}}) == 9

                body = {"backup_id": review["backup_id"], "confirmation": review["confirmation_phrase"]}
                assert (await http.post(endpoint, json={**body, "confirmation": "RESET"})).status_code == 422
                store.objects[key] = b"corrupt"
                assert (await http.post(endpoint, json=body)).status_code == 503
                store.objects[key] = archive
                await db.walkins.update_one({"id": "walk"}, {"$set": {"notes": "after review"}})
                assert (await http.post(endpoint, json=body)).status_code == 409
                assert await db.kitchen_projects.count_documents({"deleted_at": {"$exists": False}}) == 9

                response = await http.post(endpoint + "/backup")
                assert response.status_code == 200, response.text
                body["backup_id"] = response.json()["backup_id"]
                # An admitted customer writer must finish before the reset can proceed.
                async with admission(db, operation="fixture:kitchen", scope={"kitchen": None}):
                    guarded = await http.post(endpoint, json=body)
                    assert guarded.status_code == 409, guarded.text
                response = await http.post(endpoint, json=body)
                assert response.status_code == 200, response.text
                assert response.json()["completed_at"]
                assert not response.json()["already_applied"]
                await db.walkins.insert_one({"id": "new-visit", "floor_id": floor})
                assert (await http.post(endpoint, json=body)).json()["already_applied"]
                assert await db.walkins.count_documents({"id": "new-visit"}) == 1

            archived = await db.kitchen_projects.find_one({"id": "production"})
            assert archived["version"] == 8 and archived["orders"][0]["advance"]["amount"] == 10
            assert archived["attachments"][0]["storage_key"] == "shared/file.pdf"
            assert await db.kitchen_projects.count_documents({"deleted_at": {"$exists": True}}) == 9
            assert (await KitchenProjectService(db).customers(actor))["total"] == 0
            assert await db.customers.count_documents({"id": {"$in": ["old-archived", "old-deleted"]}, **VISIBLE_CUSTOMER}) == 2
            assert (await db.customers.find_one({"id": "shared"}))["portal_enabled"]
            assert (await db.customers.find_one({"id": "tiles"}))["imported_from_customer_id"] == "shared"
            assert await db.followups.count_documents({"floor_id": floor}) == 0
            assert await db.quotations.count_documents({"id": {"$in": ["ordered", "foreign-quote"]}}) == 2
            assert await db.followups.count_documents({"id": "foreign-follow"}) == 1
            assert await db.activity_events.count_documents({"id": "foreign-history"}) == 1
            assert await db.products.count_documents({"id": "preserved-product"}) == 1
            assert await db.referrers.count_documents({"id": "architect"}) == 1
            assert await db.settings.count_documents({"id": "protected-setting"}) == 1
            assert await db.payments.count_documents({"id": "cash"}) == 1
            assert await db.godown_stock.count_documents({"id": "stock", "qty_on_hand": 14}) == 1
            assert await db.settings.count_documents({"_id": "floor-reset:" + body["backup_id"],
                "actor_id": actor.id, "floor_id": floor, "completed_at": {"$exists": True}}) == 1
            assert (await KitchenProjectService(db).dashboard(actor))["total_projects"] == 0
            search = CustomerSearchService(db)
            assert await search.rows("customer", floor, actor, {}) == []
            assert await search.rows("kitchen", floor, actor, {}) == []
            assert len(await search.rows("customer", other, actor, {})) == 1
            with pytest.raises(HTTPException) as inactive:
                await reuse_customer_for_floor(db, actor, "shared", floor, floor)
            assert inactive.value.status_code == 404
            reattached, created = await reuse_customer_for_floor(db, actor, "tiles", other, floor)
            assert reattached["id"] == "shared" and not created
            assert await db.customers.count_documents({"id": "shared", **VISIBLE_CUSTOMER}) == 1
        finally:
            await client.drop_database(db.name)
            client.close()

    asyncio.run(run())


@pytest.mark.parametrize("floor", [name for name in FLOORS if name != "second-floor"])
def test_other_floor_options_reset_only_the_selected_fixture(monkeypatch, floor):
    async def run():
        from services.floor_data_reset import execute, prepare
        client = AsyncIOMotorClient(URL, serverSelectionTimeoutMS=5000)
        db = client["floor_reset_fixture_" + uuid4().hex]
        actor, store, http = setup(monkeypatch, db, floor)
        try:
            await db.users.insert_one({"id": actor.id, "role": "owner", "active": True})
            await db.walkins.insert_many([{"id": name, "floor_id": name} for name in FLOORS])
            review = await prepare(db, store, "fixture-private", actor, floor)
            assert review["counts"]["Leads and visits"] == 1
            result = await execute(db, store, actor, floor, review["backup_id"], review["confirmation_phrase"])
            assert result["completed_at"]
            active = await db.walkins.distinct("floor_id")
            assert set(active) == set(FLOORS) - {floor}
        finally:
            await http.aclose()
            await client.drop_database(db.name)
            client.close()
    asyncio.run(run())
