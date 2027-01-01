"""Exercise Sanitary quotation identity changes on the isolated Mongo replica."""
import asyncio
from uuid import uuid4

from tests.integration.test_kitchen_projects_mongo import environment, headers


def test_customer_choice_keeps_history_and_updates_the_new_customer_timeline(monkeypatch):
    async def exercise():
        import db as connection
        from routes import activity_routes, quotation_routes
        from services import catalog_database, sequence

        async with environment() as fixture:
            database, app, api = fixture["db"], fixture["app"], fixture["api"]
            for module in (activity_routes, catalog_database, quotation_routes, sequence):
                monkeypatch.setattr(module, "db", database)
            monkeypatch.setattr(connection, "client", database.client)
            for name in ("settings", "activity_events", "followups", "quotation_shares"):
                await database.create_collection(name)
            for router in (quotation_routes.router, activity_routes.router):
                app.include_router(router, prefix="/api")

            customer_id = fixture["ids"]["other_customer"]
            phone = "9909955755"
            await database.customers.update_one({"id": customer_id}, {"$set": {"name": "First brother", "phone": phone}})
            source_profile = await database.customers.find_one({"id": customer_id})
            customer_new = {"id": str(uuid4()), "floor_id": "first-floor", "name": "Third brother", "phone": "9876543210"}
            await database.customers.insert_one(dict(customer_new))
            await database.products.insert_one({
                "id": "retired-article", "floor_id": "first-floor", "sku": "WC-01", "active": False,
                "grohe_catalogue_retired_at": "2026-12-19T00:00:00+00:00", "price": 1000,
            })
            source = {
                "id": str(uuid4()), "floor_id": "first-floor", "number": "FQ-2026-0001",
                "status": "draft", "customer_id": customer_id, "customer_name": "First brother",
                "created_by": fixture["ids"]["owner"], "created_by_name": "Owner",
                "created_at": "2026-12-15T00:00:00+00:00", "updated_at": "2026-12-15T00:00:00+00:00",
                "phone_snapshot": phone, "address_snapshot": "Former customer's private address",
                "items": [
                    {"id": "fixture", "product_id": "retired-article", "sku": "WC-01", "name": "Fixture",
                     "finish": "Hard Graphite Matte", "qty": 2, "unit_price": 100, "discount_pct": 10,
                     "image": "https://cdn.example.test/old.jpg", "room": "Main"},
                    {"id": "seat", "product_id": "retired-seat", "sku": "SEAT-01", "name": "Seat",
                     "qty": 2, "unit_price": 20, "included_for_line_id": "fixture", "room": "Main"},
                ],
                "rooms": ["Main", "Guest"], "room_discounts": {"Guest": {"type": "percent", "value": 5}},
                "project_discount_pct": 5, "subtotal": 240, "discount_total": 22, "grand_total": 218,
                "revisions": [{"revision_no": 1, "created_at": "2026-12-17T00:00:00+00:00",
                               "created_by": fixture["ids"]["owner"], "snapshot": {"customer_id": customer_id}}],
            }
            await database.quotations.insert_one(dict(source))
            await database.quotations.create_index("number", unique=True)
            await database.purchase_orders.insert_one({"id": "legacy-placed", "quotation_id": "legacy-ordered"})
            legacy_order = {**source, "id": "legacy-ordered", "number": "FQ-2026-0002"}
            await database.quotations.insert_one(dict(legacy_order))
            auth = headers(fixture, floor="first-floor")
            path = f"/api/quotations/{source['id']}"
            command = path + "/change-customer"
            copy = {"action": "copy", "new_customer": {"name": "Second brother"}, "phone_mode": "keep",
                    "request_key": "copy-first", "expected_updated_at": source["updated_at"]}
            assert (await api.post(command, json={**copy, "phone": "bogus"}, headers=auth)).status_code == 422
            assert (await api.post(command, json=copy, headers=headers(fixture))).status_code == 404
            duplicate = {**copy, "new_customer": {"name": " first   BROTHER "}, "request_key": "already-saved"}
            assert (await api.post(command, json=duplicate, headers=auth)).status_code == 409
            responses = await asyncio.gather(*(api.post(command, json=copy, headers=auth) for _ in range(2)))
            assert all(response.status_code == 200 for response in responses), [r.text for r in responses]
            result = responses[0].json()
            assert result["id"] == responses[1].json()["id"] != source["id"]
            assert result["number"] != source["number"]
            assert result["customer_id"] != customer_id and result["phone_snapshot"] == phone
            assert result["address_snapshot"] is None and result["revisions"] == []
            assert result["rooms"] == source["rooms"] and result["grand_total"] == source["grand_total"]
            assert result["items"][1]["included_for_line_id"] == result["items"][0]["id"] != "fixture"
            for field in ("sku", "image", "finish", "unit_price", "qty", "discount_pct"):
                assert result["items"][0][field] == source["items"][0][field]
            assert await database.customers.count_documents({"phone": phone, "floor_id": "first-floor"}) == 2
            assert await database.customers.find_one({"id": customer_id}) == source_profile
            assert await database.quotations.find_one({"id": source["id"]}, {"_id": 0}) == source
            changed_body = {**copy, "new_customer": {"name": "Another brother"}}
            assert (await api.post(command, json=changed_body, headers=auth)).status_code == 409
            assert (await api.patch(path, json={"customer_id": customer_new["id"]}, headers=auth)).status_code == 409

            replace = {"action": "replace", "customer_id": customer_new["id"], "phone_mode": "different",
                       "phone": "9988776655", "request_key": "replace-first", "expected_updated_at": source["updated_at"]}
            assert (await api.post(command, json=replace, headers=auth)).status_code == 422
            assert (await api.patch(command, json={**replace, "phone": "+91 99099 55755"}, headers=auth)).status_code == 422
            assert (await api.patch(command, json={**replace, "expected_updated_at": "stale"}, headers=auth)).status_code == 409
            assert (await api.patch("/api/quotations/legacy-ordered/change-customer", json=replace, headers=auth)).status_code == 409
            assert await database.quotations.find_one({"id": "legacy-ordered"}, {"_id": 0}) == legacy_order
            assert (await database.purchase_orders.find_one({"id": "legacy-placed"}))["quotation_id"] == "legacy-ordered"
            await database.followups.insert_one({
                "id": "old-reminder", "floor_id": "first-floor", "status": "open", "quotation_id": source["id"],
                "customer_id": customer_id, "notes": "Historical notes",
            })
            await database.quotation_shares.insert_many([
                {"id": "manually-shared", "floor_id": "first-floor", "quotation_id": source["id"], "customer_id": customer_id},
                {"id": "staff-archive", "kind": "sanitary_staff_pdf", "floor_id": "first-floor", "quotation_id": source["id"],
                 "customer_id": customer_id},
            ])
            replacement = await api.patch(command, json=replace, headers=auth)
            assert replacement.status_code == 200, replacement.text
            replaced = replacement.json()
            assert replaced["id"] == source["id"] and replaced["number"] == source["number"]
            assert replaced["created_at"] == source["created_at"] and replaced["updated_at"] > source["updated_at"]
            assert replaced["customer_id"] == customer_new["id"] and replaced["phone_snapshot"] == replace["phone"]
            assert await database.customers.find_one({"id": customer_new["id"]}, {"_id": 0}) == customer_new
            stored = await database.quotations.find_one({"id": source["id"]}, {"_id": 0})
            assert stored["items"] == source["items"] and stored["revisions"] == source["revisions"]
            assert "quotation_id" not in await database.followups.find_one({"id": "old-reminder"})
            assert (await database.quotation_shares.find_one({"id": "manually-shared"}))["revoked"] is True
            assert "revoked" not in await database.quotation_shares.find_one({"id": "staff-archive"})
            assert (await api.patch(command, json=replace, headers=auth)).json()["id"] == replaced["id"]
            assert await database.quotations.count_documents({}) == 3

            for notes in ("First edit", "Latest edit"):
                response = await api.patch(path, json={"notes": notes, "silent": True, "expected_updated_at": replaced["updated_at"]}, headers=auth)
                assert response.status_code == 200, response.text
                replaced = response.json()
            assert replaced["created_at"] == source["created_at"]
            events = await database.activity_events.find({"customer_id": customer_new["id"]}).sort("created_at", -1).to_list(10)
            assert [event["event_type"] for event in events] == ["quotation.saved", "quotation.customer_changed"]
            assert events[0]["created_at"] == replaced["updated_at"]
            activity = await api.get(f"/api/activity/customer/{customer_new['id']}", headers=auth)
            assert activity.status_code == 200, activity.text
            assert activity.json()[0]["created_at"] == replaced["updated_at"]

            listed = await api.get("/api/quotations?doc_type=standard&summary=true", headers=auth)
            assert listed.status_code == 200, listed.text
            assert listed.json()[0]["id"] == source["id"] and listed.json()[0]["updated_at"] == replaced["updated_at"]
            original_customer_quotes = await api.get(f"/api/quotations?customer_id={customer_id}&summary=true", headers=auth)
            assert [row["id"] for row in original_customer_quotes.json()] == ["legacy-ordered"]
            copied_path = f"/api/quotations/{result['id']}"
            copied = (await api.get(f"{copied_path}?view=editor", headers=auth)).json()
            assert copied["notes"] != replaced["notes"]
            copied["items"][0]["qty"] = 3
            # Retired and missing product documents can both coexist with a
            # saved snapshot. A new line may not bypass catalogue retirement.
            edit = {"items": copied["items"], "silent": True, "expected_updated_at": copied["updated_at"]}
            edited = await api.patch(copied_path, json=edit, headers=auth)
            assert edited.status_code == 200, edited.text
            assert edited.json()["items"][0]["image"] == source["items"][0]["image"]
            assert edited.json()["items"][0]["unit_price"] == source["items"][0]["unit_price"]
            assert edited.json()["items"][0]["qty"] == 3
            new_retired = {**copied["items"][0], "id": "new-line"}
            added = await api.patch(copied_path, json={**edit, "expected_updated_at": edited.json()["updated_at"],
                                                    "items": [*edit["items"], new_retired]}, headers=auth)
            assert added.status_code == 409, added.text
            fresh = await api.post("/api/quotations", json={"customer_id": customer_new["id"], "items": [new_retired]},
                                   headers=auth)
            assert fresh.status_code == 409, fresh.text

    asyncio.run(exercise())


def test_replace_sent_quote_guards_stale_edits_and_reschedules_for_new_recipient(monkeypatch):
    async def exercise():
        import db as connection
        from routes import quotation_routes
        from services import followup_engine

        async with environment() as fixture:
            database, app, api = fixture["db"], fixture["app"], fixture["api"]
            for module in (quotation_routes, followup_engine):
                monkeypatch.setattr(module, "db", database)
            monkeypatch.setattr(connection, "client", database.client)
            for name in ("settings", "activity_events", "followups", "quotation_shares"):
                await database.create_collection(name)
            app.include_router(quotation_routes.router, prefix="/api")

            original_customer = fixture["ids"]["other_customer"]
            target_customer = str(uuid4())
            await database.customers.insert_one({
                "id": target_customer, "floor_id": "first-floor", "name": "New recipient", "phone": "9876543210",
            })
            source_id = str(uuid4())
            stamp = "2026-12-15T00:00:00+00:00"
            await database.quotations.insert_one({
                "id": source_id, "floor_id": "first-floor", "number": "FQ-2026-0001", "status": "draft",
                "customer_id": original_customer, "customer_name": "Original recipient",
                "created_at": stamp, "updated_at": stamp, "created_by": fixture["ids"]["owner"], "created_by_name": "Owner",
                "notes": "Keep the quote terms", "grand_total": 500,
                "items": [{"id": "line", "product_id": "p", "name": "Basin", "qty": 1, "unit_price": 500, "sku": "ABC"}],
                "revisions": [{
                    "revision_no": 1, "created_at": stamp, "created_by": fixture["ids"]["owner"],
                    "snapshot": {"customer_id": original_customer},
                }],
            })
            auth = headers(fixture, floor="first-floor")
            path = f"/api/quotations/{source_id}"
            sent = await api.post(path + "/mark-sent", json={"expected_updated_at": stamp, "followup_days": 3}, headers=auth)
            assert sent.status_code == 200, sent.text
            sent = sent.json()
            old_reminder_key = f"quotation_sent:{source_id}"
            old_reminder = await database.followups.find_one({"_id": old_reminder_key})
            assert old_reminder["customer_id"] == original_customer

            race_read = asyncio.Event()
            release = asyncio.Event()
            paused = set()
            original_lookup = quotation_routes.get_floor_scoped_or_404

            async def pause_after_read(*args, **kwargs):
                doc = await original_lookup(*args, **kwargs)
                task = asyncio.current_task().get_name()
                if task in {"legacy-save", "legacy-send"} and task not in paused:
                    paused.add(task)
                    if len(paused) == 2:
                        race_read.set()
                    await release.wait()
                return doc

            monkeypatch.setattr(quotation_routes, "get_floor_scoped_or_404", pause_after_read)
            attempts = (
                asyncio.create_task(api.patch(path, json={
                    "customer_id": original_customer, "notes": "Outdated notes", "silent": True,
                }, headers=auth), name="legacy-save"),
                asyncio.create_task(api.patch(path, json={"status": "sent"}, headers=auth), name="legacy-send"),
            )
            try:
                await asyncio.wait_for(race_read.wait(), timeout=5)
                replacement = await api.patch(path + "/change-customer", json={
                    "action": "replace", "customer_id": target_customer, "phone_mode": "different",
                    "phone": "9988776655", "expected_updated_at": sent["updated_at"], "request_key": "replace-sent",
                }, headers=auth)
            finally:
                release.set()
            results = await asyncio.gather(*attempts)
            assert [response.status_code for response in results] == [409, 409]
            assert replacement.status_code == 200, replacement.text
            draft = replacement.json()
            assert draft["id"] == source_id and draft["created_at"] == stamp
            assert draft["status"] == "draft" and draft["customer_id"] == target_customer
            for field in ("sent_at", "sent_by", "sent_by_name", "first_followup_due_date", "first_followup_interval_days"):
                assert draft[field] is None
            assert draft["notes"] == sent["notes"] and draft["items"] == sent["items"]
            assert draft["grand_total"] == sent["grand_total"]
            assert draft["revisions"][0]["snapshot"] == sent["revisions"][0]["snapshot"]
            old_reminder_after = await database.followups.find_one({"_id": old_reminder_key})
            assert old_reminder_after["status"] == "done" and old_reminder_after["customer_id"] == original_customer
            assert old_reminder_after["due_at"] == old_reminder["due_at"]

            whatsapp = await api.post(path + "/whatsapp-draft", headers=auth)
            assert whatsapp.status_code == 200, whatsapp.text
            assert whatsapp.json()["needs_followup_schedule"] is True
            assert whatsapp.json()["phone"] == "919988776655"

            command = {"expected_updated_at": draft["updated_at"], "followup_days": 7}
            for _ in range(2):
                resent = await api.post(path + "/mark-sent", json=command, headers=auth)
                assert resent.status_code == 200, resent.text
                assert resent.json()["status"] == "sent"
                assert resent.json()["first_followup_interval_days"] == 7
            new_reminders = await database.followups.find({"quotation_id": source_id}).to_list(2)
            assert len(new_reminders) == 1
            assert new_reminders[0]["_id"] != old_reminder_key
            assert new_reminders[0]["customer_id"] == target_customer
            assert new_reminders[0]["customer_phone"] == draft["phone_snapshot"]
            assert new_reminders[0]["status"] == "open"
            send_events = await database.activity_events.find({
                "quotation_id": source_id, "event_type": "quotation.status_changed",
            }).to_list(2)
            assert {event["customer_id"] for event in send_events} == {original_customer, target_customer}

    asyncio.run(exercise())


def test_cross_floor_selection_links_customer_in_quotation_transaction(monkeypatch):
    async def exercise():
        import db as connection
        from fastapi import HTTPException
        from routes import quotation_routes
        from services import quotation_customer_change, sequence
        from services.access_grants import build_grant
        from services.canonical_customers import linked_customer_ids
        from services.mutation_admission import MutationAdmissionMiddleware, admission
        from services.mutation_scopes import classify_http_mutation, customer_record_scope

        async with environment() as fixture:
            database, app, api = fixture["db"], fixture["app"], fixture["api"]
            for module in (quotation_routes, sequence):
                monkeypatch.setattr(module, "db", database)
            monkeypatch.setattr(connection, "client", database.client)
            for name in ("settings", "activity_events", "followups", "quotation_shares"):
                await database.create_collection(name)
            app.add_middleware(MutationAdmissionMiddleware)
            app.include_router(quotation_routes.router, prefix="/api")

            owner_id = fixture["ids"]["owner"]
            original_customer = fixture["ids"]["other_customer"]
            kitchen_customer = fixture["ids"]["customer"]
            kitchen = await database.customers.find_one({"id": kitchen_customer})
            quote_id = str(uuid4())
            stamp = "2026-12-15T00:00:00+00:00"
            source = {
                "id": quote_id, "floor_id": "first-floor", "number": "FQ-2026-0010", "status": "draft",
                "customer_id": original_customer, "customer_name": "First customer", "phone_snapshot": "9900000032",
                "created_at": stamp, "updated_at": stamp, "created_by": owner_id, "created_by_name": "Owner",
                "items": [{"id": "line", "product_id": "historical", "sku": "ABC", "name": "Basin",
                           "qty": 2, "unit_price": 500, "image": "https://cdn.example.test/saved.jpg", "finish": "Chrome"}],
                "grand_total": 1000,
            }
            await database.quotations.insert_one(dict(source))
            await database.quotations.create_index("number", unique=True)
            staff = fixture["ids"]["manager"]
            grants = [build_grant(user_id=staff, resource=resource, actions=actions, floor_id=floor,
                                  expires_at=None, actor_id=owner_id, actor_name="Owner")
                      for resource, actions, floor in (
                          ("quotations", ["view", "create"], "first-floor"),
                          ("customers", ["view", "create"], "first-floor"),
                      )]
            await database.users.update_one({"id": staff}, {"$set": {
                "floor_ids": ["first-floor", "second-floor"], "delegation_grants": grants,
            }})
            auth = headers(fixture, floor="first-floor")
            path = f"/api/quotations/{quote_id}/change-customer"
            body = {"action": "copy", "customer_id": kitchen_customer, "customer_floor_id": "second-floor",
                    "phone_mode": "different", "phone": "9988776655", "expected_updated_at": stamp,
                    "request_key": "link-and-copy"}
            link_query = {"floor_id": "first-floor", "identity_source_customer_id": kitchen_customer}

            staff_headers = headers(fixture, actor="manager", floor="first-floor")
            forbidden = await api.post(path, json=body, headers=staff_headers)
            assert forbidden.status_code == 403, forbidden.text
            stale = await api.post(path, json={**body, "expected_updated_at": "stale"}, headers=auth)
            assert stale.status_code == 409, stale.text
            assert await database.customers.count_documents(link_query) == 0
            exclusive, deletion_scope = classify_http_mutation({
                "method": "DELETE", "path": f"/api/kitchen-customer-deletion/{kitchen_customer}",
            })
            async with admission(database, exclusive=exclusive, scope=deletion_scope):
                blocked = await api.post(path, json=body, headers=auth)
                assert blocked.status_code == 409 and blocked.json()["code"] == "mutation_admission_busy"
            await database.customers.update_one({"id": kitchen_customer}, {"$set": {"floor_reset_id": "archived"}})
            archived = await api.post(path, json=body, headers=auth)
            assert archived.status_code == 404, archived.text
            await database.customers.update_one({"id": kitchen_customer}, {"$unset": {"floor_reset_id": ""}})
            assert await database.activity_events.count_documents({"event_type": "customer.identity_linked"}) == 0

            # A conflict after the target and audit inserts rolls both back.
            original_replace = quotation_customer_change._replace

            async def conflict(*args, **kwargs):
                assert await database.customers.count_documents(link_query, session=args[-1]) == 1
                raise HTTPException(409, "Simulated concurrent quote edit")

            monkeypatch.setattr(quotation_customer_change, "_replace", conflict)
            replace = {**body, "action": "replace", "request_key": "link-conflict"}
            failed = await api.patch(path, json=replace, headers=auth)
            assert failed.status_code == 409 and failed.json()["detail"] == "Simulated concurrent quote edit"
            assert await database.customers.count_documents(link_query) == 0
            assert await database.activity_events.count_documents({"event_type": "customer.identity_linked"}) == 0
            monkeypatch.setattr(quotation_customer_change, "_replace", original_replace)

            async with admission(database, scope=customer_record_scope("unrelated-customer")):
                copied = await api.post(path, json=body, headers=auth)
                assert copied.status_code == 200, copied.text
            replayed = await api.post(path, json=body, headers=auth)
            copy = copied.json()
            assert copy["id"] == replayed.json()["id"] != quote_id
            assert copy["customer_id"] != kitchen_customer and copy["phone_snapshot"] == body["phone"]
            assert copy["grand_total"] == source["grand_total"]
            for field in ("sku", "finish", "image", "unit_price", "qty"):
                assert copy["items"][0][field] == source["items"][0][field]
            linked = await database.customers.find_one(link_query)
            assert linked["id"] == copy["customer_id"] and linked["phone"] == kitchen["phone"]
            assert kitchen_customer in await linked_customer_ids(database, linked["id"])
            assert await database.customers.find_one({"id": kitchen_customer}) == kitchen
            assert await database.quotations.find_one({"id": quote_id}, {"_id": 0}) == source
            assert await database.customers.count_documents(link_query) == 1
            assert await database.activity_events.count_documents({
                "event_type": "customer.identity_linked", "customer_id": linked["id"],
            }) == 1

            moved = await api.patch(path, json=replace, headers=auth)
            assert moved.status_code == 200, moved.text
            assert moved.json()["customer_id"] == linked["id"]
            assert moved.json()["id"] == quote_id
            same = await api.patch(path, json={**replace, "expected_updated_at": moved.json()["updated_at"],
                                              "request_key": "same-link"}, headers=auth)
            assert same.status_code == 422, same.text
            assert await database.customers.count_documents(link_query) == 1

    asyncio.run(exercise())
