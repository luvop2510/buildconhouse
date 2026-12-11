"""Exercise the actual Kitchen reminder router with its safe local Mongo harness."""
import asyncio
from calendar import monthrange
from datetime import date, datetime, timedelta
from uuid import uuid4

import pytest

from models_kitchen import STAGES
from services.kitchen_reminders import IST, reminder_bucket_expression
from tests.integration.test_kitchen_projects_mongo import accepted, command, create_project, environment, headers

ROOT = "/api/kitchen-projects/crm/reminders"


def reminder(env, next_action, due_date=None, due_time=None, **other):
    return {"notes": "Customer asked about the showroom.\nCall before visiting.", "next_action": next_action,
            "assigned_to": env["ids"]["worker"], "idempotency_key": str(uuid4()), "due_date": due_date,
            "due_time": due_time, **other}


@pytest.mark.asyncio
async def test_stage_reminders_and_legacy_interactions_share_workspace_and_history():
    async with environment() as env:
        project, _ = await create_project(env)
        project = await accepted(env, project, "convert")
        assert project["stage"] == "visit"
        project_id = project["id"]
        api, db = env["api"], env["db"]
        owner = headers(env)
        history_path = f"/api/kitchen-projects/{project_id}/follow-ups"
        reminder_path = f"{ROOT}/{project_id}"
        today = datetime.now(IST).date()
        due_year, due_month = divmod(today.year * 12 + today.month - 1 + 3, 12)
        due_month += 1
        due_date = date(due_year, due_month, min(today.day, monthrange(due_year, due_month)[1])).isoformat()
        discussion_date = (today - timedelta(days=1)).isoformat()

        legacy = await api.post(history_path, headers=owner, json={"stage": "visit", "date": today.isoformat(),
            "notes": "Earlier discussion with no scheduled date", "interaction_type": "Visit", "idempotency_key": str(uuid4())})
        assert legacy.status_code == 200, legacy.text
        legacy_id = legacy.json()["id"]
        scheduled = await api.patch(reminder_path, headers=owner, json=reminder(env, "Call about kitchen requirements", due_date,
            "09:15", stage="visit", discussion_date=discussion_date, interaction_type="Call"))
        assert scheduled.status_code == 200, scheduled.text
        callback = scheduled.json()
        assert callback["date"] == discussion_date
        assert datetime.fromisoformat(callback["due_at"]).astimezone(IST).isoformat() == f"{due_date}T09:15:00+05:30"

        for stage in STAGES:
            if stage == "visit":
                continue
            # Use project fixtures for other stage states. The Visit case above exercises a real transition.
            await db.kitchen_projects.update_one({"id": project_id}, {"$set": {"stage": stage}})
            response = await api.patch(reminder_path, headers=owner, json=reminder(env, f"Discuss {stage}", due_date, stage=stage))
            assert response.status_code == 200, response.text
            assert response.json()["stage"] == stage

        upcoming = (await api.get(ROOT, headers=owner, params={"tab": "upcoming"})).json()
        assert upcoming["total"] == len(STAGES)
        visible = next(row for row in upcoming["rows"] if row["id"] == callback["id"])
        assert visible["stage"] == "completed"  # The card uses the project's current stage.
        assert visible["next_action"] == callback["next_action"] and visible["notes"] == callback["notes"]
        assert visible["customer_phone"] == "9900000031"
        assert visible["due_at"] == callback["due_at"]

        undated = (await api.get(ROOT, headers=owner, params={"tab": "no_date"})).json()
        assert undated["total"] == 1 and undated["counts"]["today"] == 0
        assert undated["rows"][0]["id"] == legacy_id and undated["rows"][0]["due_at"] is None
        assert undated["rows"][0]["next_action"] == "Follow up after the visit"
        assert undated["rows"][0]["notes"] == legacy.json()["notes"]
        assert (await api.get(f"{ROOT}/pending", headers=owner)).json() == {"pending": len(STAGES) + 1}
        history = (await api.get(history_path, headers=owner, params={"stage": "visit"})).json()
        assert [row["id"] for row in history["rows"]] == [callback["id"], legacy_id]
        drawer_path = f"/api/kitchen-projects/crm/projects/{project_id}"
        timeline = (await api.get(drawer_path, headers=owner)).json()["history"]
        saved = [event for event in timeline if event["id"] == f"{callback['id']}:recorded"]
        assert len(saved) == 1 and saved[0]["discussion_date"] == discussion_date
        assert callback["notes"] in saved[0]["note"] and callback["next_action"] in saved[0]["note"]

        # An imported, explicit date belongs in Upcoming. The conversation date above stays untouched.
        await db.kitchen_stage_followups.update_one({"id": legacy_id}, {"$set": {"due_at": due_date}})
        rows = (await api.get(ROOT, headers=owner, params={"tab": "upcoming", "search": "after the visit"})).json()["rows"]
        assert len(rows) == 1 and rows[0]["id"] == legacy_id and rows[0]["date_only_due"]
        scheduled_time = {"due_date": due_date, "due_time": "01:00", "reason": "Client requested a time", "expected_due_at": due_date,
                          "idempotency_key": str(uuid4())}
        postponed = await api.patch(f"{reminder_path}/{legacy_id}/postpone", headers=owner, json=scheduled_time)
        assert postponed.status_code == 200, postponed.text
        history = (await api.get(drawer_path, headers=owner)).json()["history"]
        event = next(event for event in history if event["id"] == f"{legacy_id}:rescheduled:0")
        assert event["note"].startswith(f"{date.fromisoformat(due_date):%d %b %Y} → ")
        assert event["note"].endswith("Client requested a time")

        completed = await api.patch(f"{reminder_path}/{legacy_id}/complete", headers=owner)
        assert completed.status_code == 200, completed.text
        counts = (await api.get(f"{ROOT}/summary", headers=owner)).json()["counts"]
        assert counts["upcoming"] == len(STAGES) and counts["completed"] == 1
        assert await db.kitchen_stage_followups.count_documents({"project_id": project_id}) == len(STAGES) + 1

        await db.kitchen_projects.update_one({"id": project_id}, {"$set": {"lifecycle_status": "Lost"}})
        paused = (await api.get(ROOT, headers=owner)).json()
        assert paused["total"] == 1 and paused["rows"][0]["id"] == legacy_id and not paused["rows"][0]["can_update"]
        denied = await api.patch(reminder_path, headers=owner, json=reminder(env, "Call a Lost account", due_date))
        assert denied.status_code == 409, denied.text


@pytest.mark.asyncio
async def test_stage_reminder_assignees_require_access_to_the_project_and_selected_stage():
    import auth
    from services.access_grants import build_grant

    async with environment() as env:
        project, _ = await create_project(env)
        project = await accepted(env, project, "convert")
        api = env["api"]
        owner, worker = headers(env), headers(env, "worker")
        worker_id = env["ids"]["worker"]
        grant = build_grant(user_id=worker_id, resource="kitchen_visit", actions=["view", "update"], floor_id="second-floor",
                            expires_at=None, actor_id=env["ids"]["owner"], actor_name="Owner")
        await env["db"].users.update_one({"id": worker_id}, {"$set": {"delegation_grants": [grant]}})
        auth.invalidate_principal_cache("staff", worker_id)

        for stage, eligible in [("visit", True), ("lead", False)]:
            response = await api.get(f"{ROOT}/members", headers=owner, params={"project_id": project["id"], "stage": stage})
            assert response.status_code == 200, response.text
            assert (worker_id in {row["id"] for row in response.json()["rows"]}) == eligible

        path = f"{ROOT}/{project['id']}"
        for actor, stage, status in [(worker, "lead", 403), (owner, "lead", 422), (worker, "visit", 200)]:
            result = await api.patch(path, headers=actor, json=reminder(env, "Call back", stage=stage))
            assert result.status_code == status, result.text


@pytest.mark.asyncio
async def test_same_reminders_drive_dashboard_tabs_badge_and_history():
    async with environment() as env:
        project, _ = await create_project(env)
        api = env["api"]
        owner = headers(env)
        worker = headers(env, "worker")
        path = f"{ROOT}/{project['id']}"
        today = datetime.now(IST).date()
        yesterday_date = (today - timedelta(days=1)).isoformat()
        future_date = (today + timedelta(days=4)).isoformat()
        create = reminder(env, "Call for measurements", yesterday_date, "11:45")
        replay = await asyncio.gather(*(api.patch(path, headers=worker, json=create) for _ in range(3)))
        assert all(response.status_code == 200 for response in replay), [response.text for response in replay]
        assert len({response.json()["id"] for response in replay}) == 1
        overdue_row = replay[0].json()
        for data in [reminder(env, "Confirm layout", today.isoformat(), "00:01"),
                     reminder(env, "Call about interiors", future_date),
                     reminder(env, "Discuss quote")]:
            response = await api.patch(path, headers=owner, json=data)
            assert response.status_code == 200, response.text

        invalid = await api.patch(path, headers=owner, json=reminder(env, "Missing date", None, "09:00"))
        assert invalid.status_code == 422
        denied = await api.get(ROOT, headers=headers(env, "denied"))
        assert denied.status_code in {403, 404}
        foreign_floor = await api.get(ROOT, headers=headers(env, floor="first-floor"))
        assert foreign_floor.status_code in {403, 404}
        for name, payload in [
            ("search", {"tab": "today", "search": "customer asked", "assignee": env["ids"]["worker"]}),
            ("id", {"tab": "overdue", "search": "measurements", "project_id": project["id"]}),
        ]:
            response = await api.get(ROOT, headers=worker, params=payload)
            assert response.status_code == 200, (name, response.text)
            row = response.json()["rows"]
            assert len(row) == 1 and row[0]["project_id"] == project["id"]

        summary = await api.get(f"{ROOT}/summary", headers=owner)
        assert summary.status_code == 200, summary.text
        data = summary.json()
        assert data["counts"] == {"all": 4, "today": 1, "overdue": 1, "upcoming": 1, "no_date": 1, "completed": 0}
        assert [row["next_action"] for row in data["attention"]] == ["Call for measurements", "Confirm layout"]
        assert data["pending"] == 4

        date_edit = {"reason": "Client hasn't reviewed the sample", "expected_due_at": overdue_row["due_at"],
                     "due_date": future_date, "due_time": "10:15", "idempotency_key": str(uuid4())}
        reminder_path = f"{path}/{overdue_row['id']}"
        invalid = await api.patch(f"{reminder_path}/postpone", headers=worker, json={**date_edit, "reason": " "})
        assert invalid.status_code == 422
        for response in await asyncio.gather(*(
            api.patch(f"{reminder_path}/postpone", headers=worker, json=date_edit) for _ in range(3))):
            assert response.status_code == 200, response.text
        for response in await asyncio.gather(*(api.patch(f"{reminder_path}/complete", headers=worker) for _ in range(3))):
            assert response.status_code == 200, response.text

        after = (await api.get(f"{ROOT}/summary", headers=owner)).json()
        assert after["counts"] == {"all": 4, "today": 1, "overdue": 0, "upcoming": 1, "no_date": 1, "completed": 1}
        assert len([event for event in after["recent"] if event["title"] == "Task completed"]) == 1
        assert len([event for event in after["recent"] if event["title"] == "Follow-up rescheduled"]) == 1
        assert (await api.get(f"{ROOT}/pending", headers=owner)).json() == {"pending": 3}
        next_row = (await api.get(f"{path}/next", headers=owner)).json()
        assert next_row["next_action"] == "Confirm layout"
        saved = await env["db"].kitchen_stage_followups.find_one({"id": overdue_row["id"]})
        assert saved["notes"] == create["notes"] and len(saved["postponement_history"]) == 1
        assert saved["completion_actor_id"] == env["ids"]["worker"]


@pytest.mark.asyncio
async def test_ist_day_boundaries_and_completed_precedence():
    async with environment() as env:
        # 18:30 UTC is midnight at the start of January 11 in India.
        rows = [("previous", "2026-01-10T18:29:59Z", None),
                ("midnight", "2026-01-10T18:30:00Z", None),
                ("last", "2026-01-11T18:29:59Z", None),
                ("next", "2026-01-11T18:30:00Z", None),
                ("undated", None, None), ("done", "2026-01-10T18:00:00Z", "2026-01-10T18:00:01Z")]
        await env["db"].kitchen_stage_followups.insert_many(
            [{"id": key, "project_id": key, "due_at": due_at, "completed_at": completed_at} for key, due_at, completed_at in rows])
        now = await env["db"].kitchen_stage_followups.aggregate(
            [{"$project": {"id": 1, "bucket": reminder_bucket_expression(date(2026, 1, 11))}}]).to_list(10)
        assert {row["id"]: row["bucket"] for row in now} == {
            "previous": "overdue", "midnight": "today", "last": "today", "next": "upcoming", "undated": "no_date", "done": "completed"}
        tomorrow = await env["db"].kitchen_stage_followups.aggregate(
            [{"$match": {"id": "midnight"}}, {"$project": {"bucket": reminder_bucket_expression(date(2026, 1, 12))}}]).to_list(1)
        assert tomorrow[0]["bucket"] == "overdue"


@pytest.mark.asyncio
async def test_project_followup_tabs_count_distinct_projects_with_the_same_customer():
    async with environment() as env:
        first, _ = await create_project(env)
        second, _ = await create_project(env, lead={"site_location": "Separate site", "lead_date": "2026-10-20"})
        assert first["customer_id"] == second["customer_id"]
        assert first["id"] != second["id"]
        api = env["api"]
        owner = headers(env)
        overview = await api.get("/api/kitchen-projects/crm/overview", headers=owner)
        assert overview.status_code == 200, overview.text
        assert overview.json()["stages_to_confirm"] == 0
        changed = await command(env, first, "set_interest", {"status": "Hot"})
        assert changed.status_code == 200, changed.text
        await env["db"].kitchen_projects.update_one({"id": second["id"]}, {"$set": {"stage_confirmation_required": True}})

        day = datetime.now(IST).date().isoformat()
        for row, detail in [(first, reminder(env, "First call", day)),
                            (first, reminder(env, "Second call", day)),
                            (second, reminder(env, "Third call"))]:
            added = await api.patch(f"{ROOT}/{row['id']}", headers=owner, json=detail)
            assert added.status_code == 200, added.text

        projects = "/api/kitchen-projects/crm/projects"
        response = await api.get(projects, headers=owner, params={"followup": "today", "interest": "Hot", "interior": "direct"})
        assert response.status_code == 200, response.text
        page = response.json()
        assert [row["id"] for row in page["rows"]] == [first["id"]]
        assert page["total"] == page["followup_counts"]["today"] == 1

        response = await api.get(projects, headers=owner, params={"followup": "all"})
        assert response.status_code == 200, response.text
        consolidated = response.json()
        assert {row["id"] for row in consolidated["rows"]} == {first["id"], second["id"]}
        assert consolidated["followup_counts"]["today"] == consolidated["followup_counts"]["no_date"] == 1

        response = await api.get("/api/kitchen-projects/crm/overview", headers=owner)
        assert response.status_code == 200, response.text
        overview = response.json()
        assert overview["pipelines"]["lead"]["Hot"] == overview["pipelines"]["lead"]["Unrated"] == 1
        assert overview["stages_to_confirm"] == 1
        confirmations = await api.get(projects, headers=owner, params={"stages_to_confirm": True})
        assert confirmations.status_code == 200, confirmations.text
        assert [row["id"] for row in confirmations.json()["rows"]] == [second["id"]]

        rejected = await api.get(projects, headers=headers(env, "denied"))
        assert rejected.status_code == 403
