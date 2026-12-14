"""Customer merge and address acceptance against an isolated loopback replica."""
import importlib

import pytest

from tests.integration.test_kitchen_projects_mongo import environment, headers
from tests.integration.test_tile_release_godown_mongo import tile_replica  # noqa: F401
from services.access_grants import build_grant


@pytest.fixture(autouse=True)
def owned_replica(tile_replica, monkeypatch):
    monkeypatch.setenv("KITCHEN_TEST_MONGO_URL", tile_replica.split("?")[0])
    monkeypatch.setenv("PYTHON_DOTENV_DISABLED", "1")


@pytest.mark.asyncio
async def test_retain_verified_identity_and_preserve_linked_records():
    async with environment() as env:
        database, api, floor = env["db"], env["api"], "ground-floor"
        migration = importlib.import_module("migrations.0048_customer_merge_links")
        await migration.up(database)
        await migration.up(database)
        await database.floors.insert_one({"id": floor, "name": "Ground Floor", "active": True})
        await database.customers.insert_many([
            {"id": "keep", "name": "Synthetic Customer Jewellers", "phone": "9000000011", "floor_id": floor},
            {"id": "duplicate", "name": "Synthetic Customer", "floor_id": floor, "address": "Saved profile address"},
            {"id": "other-floor", "name": "Synthetic Customer", "floor_id": "first-floor", "identity_source_customer_id": "duplicate"},
        ])
        original_quote = {"id": "quote", "number": "Q-QA-42", "customer_id": "duplicate", "floor_id": floor,
                          "customer_name": "Historical Name", "address_snapshot": "Verified historical jobsite", "grand_total": 1250}
        await database.quotations.insert_one(dict(original_quote))
        await database.payments.insert_one({"id": "payment", "customer_id": "duplicate", "floor_id": floor, "amount": 250})
        await database.followups.insert_one({"id": "followup", "customer_id": "duplicate", "floor_id": floor})
        await database.activity_events.insert_one({"id": "history", "customer_id": "duplicate", "floor_id": floor, "summary": "Preserve this note"})
        await database.quotations.insert_one({"id": "foreign-quote", "customer_id": "other-floor", "floor_id": "first-floor", "grand_total": 500})
        await database.purchase_orders.insert_one({"id": "mixed", "floor_id": floor, "items": [
            {"customer_id": "duplicate", "quantity": 4}, {"customer_id": "keep", "quantity": 3},
        ]})
        staff = env["ids"]["worker"]
        await database.users.update_one({"id": staff}, {"$set": {"floor_ids": [floor]}})
        employee_headers = headers(env, "worker", floor)
        owner_headers = headers(env, floor=floor)
        path = "/api/customers/keep"
        params = {"duplicate_id": "duplicate"}
        assert (await api.get(path + "/merge-preview", headers=employee_headers, params=params)).status_code == 403
        delete_grant = build_grant(user_id=staff, resource="customer_delete", actions=["view", "delete"],
            floor_id=floor, expires_at=None, actor_id=env["ids"]["owner"], actor_name="Owner")
        await database.users.update_one({"id": staff}, {"$set": {"delegation_grants": [delete_grant]}})
        assert (await api.get(path + "/merge-preview", headers=employee_headers, params=params)).status_code == 403
        merge_grant = build_grant(user_id=staff, resource="customer_merge", actions=["view", "update"],
            floor_id=floor, expires_at=None, actor_id=env["ids"]["owner"], actor_name="Owner")
        await database.users.update_one({"id": staff}, {"$set": {"delegation_grants": [merge_grant]}})
        response = await api.get(path + "/merge-preview", headers=employee_headers, params=params)
        assert response.status_code == 200, response.text
        preview = response.json()
        assert preview["profiles"][1]["associated_floors"] == ["first-floor", "ground-floor"]
        assert preview["profiles"][1]["records"]["quotations"]["count"] == 1
        assert preview["profiles"][1]["records"]["payments"]["count"] == 1

        body = {**params, "confirmation": preview["confirmation"]}
        # An intervening child record invalidates the confirmation.
        await database.customer_orders.insert_one({"id": "order", "customer_id": "duplicate", "floor_id": floor, "grand_total": 350})
        stale = await api.post(path + "/merge", headers=employee_headers, json=body)
        assert stale.status_code == 409, stale.text
        assert await database.quotations.count_documents({"customer_id": "duplicate"}) == 1
        fresh = await api.get(path + "/merge-preview", headers=employee_headers, params=params)
        body["confirmation"] = fresh.json()["confirmation"]
        merged = await api.post(path + "/merge", headers=employee_headers, json=body)
        assert merged.status_code == 200, merged.text
        assert (await api.post(path + "/merge", headers=employee_headers, json=body)).json()["already_merged"]
        await database.users.update_one({"id": staff}, {"$set": {"delegation_grants": []}})
        assert (await api.post(path + "/merge", headers=employee_headers, json=body)).status_code == 403
        duplicate = await database.customers.find_one({"id": "duplicate"})
        assert duplicate["is_deleted"] and duplicate["merged_into_customer_id"] == "keep"
        retained = await database.customers.find_one({"id": "keep"})
        assert retained["address"] == "Saved profile address" and retained["phone"] == "9000000011"
        quote = await database.quotations.find_one({"id": "quote"}, {"_id": 0})
        assert {key: quote[key] for key in original_quote} == {**original_quote, "customer_id": "keep"}
        assert await database.payments.count_documents({"customer_id": "keep", "amount": 250}) == 1
        assert await database.customer_orders.count_documents({"customer_id": "keep", "grand_total": 350}) == 1
        assert await database.followups.count_documents({"customer_id": "keep"}) == 1
        assert await database.activity_events.count_documents({"customer_id": "keep", "summary": "Preserve this note"}) == 1
        assert await database.quotations.count_documents({"id": "foreign-quote", "customer_id": "other-floor", "grand_total": 500}) == 1
        po = await database.purchase_orders.find_one({"id": "mixed"})
        assert po["items"] == [{"customer_id": "keep", "quantity": 4}, {"customer_id": "keep", "quantity": 3}]
        audit = await database.settings.find_one({"_id": "customer-merge:duplicate"})
        assert audit["actor_id"] == staff and audit["moved_links"]["payments"]
        listing = await api.get("/api/customers?search=Synthetic Customer", headers=owner_headers)
        assert [row["id"] for row in listing.json()] == ["keep"]
        address = await api.get(path + "/quotation-profile", headers=owner_headers)
        assert address.status_code == 200, address.text
        assert address.json()["default_address"] is None
        assert {option["address"] for option in address.json()["addresses"]} == {
            "Saved profile address", "Verified historical jobsite",
        }
        deletion = await api.get(path + "/deletion-preview", headers=owner_headers)
        assert deletion.status_code == 200, deletion.text
        assert deletion.json()["has_business_history"]
        refused = await api.delete(path, params={"confirmation": deletion.json()["confirmation"]}, headers=owner_headers)
        assert refused.status_code == 409, refused.text
        assert await database.payments.count_documents({"customer_id": "keep", "amount": 250}) == 1
