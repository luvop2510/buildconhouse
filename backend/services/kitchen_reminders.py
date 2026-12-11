"""Scheduling fields and read views over the existing Kitchen follow-up log."""
from __future__ import annotations

import re
from datetime import date, datetime, time, timedelta, timezone
from typing import Literal
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from pydantic import Field, field_validator, model_validator
from pymongo import ReturnDocument

from models import UserPublic
from models_kitchen import CommandKey, Stage, StrictModel, date_only
from services import kitchen_access as access
from services.kitchen_projects import KitchenProjectService, READ_MAX_TIME_MS, bounded_read
from services.kitchen_stage_followups import KitchenStageFollowups
from services.followup_engine import parse_iso

IST = ZoneInfo("Asia/Kolkata")
ReminderTab = Literal["today", "overdue", "upcoming", "no_date", "completed", "all"]
ACTIVE_TABS = ("today", "overdue", "upcoming", "no_date")
TABS = (*ACTIVE_TABS, "completed", "all")
INACTIVE_PROJECTS = ["Lost", "Cancelled"]


def required_text(value: str) -> str:
    if not value.strip():
        raise ValueError("Enter text for this field")
    return value


class ReminderSchedule(StrictModel):
    due_date: date | None = None
    due_time: str | None = Field(default=None, pattern=r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$")

    @model_validator(mode="after")
    def time_requires_date(self):
        if self.due_time and not self.due_date:
            raise ValueError("Choose a date for the scheduled time")
        return self

    def due_at(self):
        if not self.due_date:
            return None
        local = datetime.combine(self.due_date, time.fromisoformat(self.due_time) if self.due_time else time.min, IST)
        return local.astimezone(timezone.utc).isoformat()


class CreateReminder(ReminderSchedule):
    notes: str = Field(default="", max_length=10000)
    next_action: str = Field(min_length=1, max_length=2000)
    assigned_to: str = Field(min_length=1, max_length=128)
    completed: bool = False
    idempotency_key: CommandKey
    stage: Stage | None = None
    discussion_date: str | None = None
    interaction_type: Literal["Visit", "Call"] | None = None

    _action = field_validator("next_action")(required_text)
    _discussion_date = field_validator("discussion_date", mode="before")(date_only)


class PostponeReminder(ReminderSchedule):
    due_date: date
    reason: str = Field(min_length=1, max_length=2000)
    expected_due_at: str | None
    idempotency_key: CommandKey

    _reason = field_validator("reason")(required_text)


def reminder_selector(stages):
    # Older stage entries share this collection and have no next_action or due_at.
    return {"floor_id": access.KITCHEN_FLOOR, "stage": {"$in": stages}}


def date_only_due(row):
    due_at = row.get("due_at")
    return bool(row.get("date_only_due") or isinstance(due_at, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", due_at))


def reminder_bucket_expression(today: date | None = None):
    # Mongo compares UTC dates against the two IST day boundaries. Date strings
    # from older imports are normalized by the conversion before comparison.
    day = today or datetime.now(IST).date()
    start = datetime.combine(day, time.min, IST).astimezone(timezone.utc)
    end = start + timedelta(days=1)
    return {"$let": {"vars": {"due": {"$convert": {"input": "$due_at", "to": "date", "onError": None, "onNull": None}}},
        "in": {"$switch": {"branches": [
            {"case": {"$ne": [{"$ifNull": ["$completed_at", None]}, None]}, "then": "completed"},
            {"case": {"$eq": ["$$due", None]}, "then": "no_date"},
            {"case": {"$lt": ["$$due", start]}, "then": "overdue"},
            {"case": {"$lt": ["$$due", end]}, "then": "today"},
        ], "default": "upcoming"}}}}


def followup_history_events(row, *, restricted=False):
    def event(kind, title, at, note, actor, suffix):
        return {"id": f"{row['id']}:{suffix}", "type": kind, "title": title, "at": at,
                "note": None if restricted else note, "actor_name": actor}

    events = []
    if row.get("created_at"):
        note = row.get("notes")
        if row.get("next_action"):
            note = "\n\n".join(filter(None, (note, f"Next step: {row['next_action']}")))
        events.append({**event("followup.recorded", "Follow-up recorded", row["created_at"],
                               note, row.get("actor_name"), "recorded"), "discussion_date": row.get("date")})
    if row.get("completed_at"):
        events.append(event("followup.completed", "Task completed", row["completed_at"],
                            row.get("next_action"), row.get("completion_actor_name"), "completed"))
    for index, entry in enumerate(row.get("postponement_history") or []):
        if entry.get("at"):
            def local_schedule(value, date_only):
                parsed = parse_iso(value)
                if not parsed:
                    return "No date set"
                return parsed.astimezone(IST).strftime("%d %b %Y" if date_only else "%d %b %Y, %H:%M IST")
            previous = local_schedule(entry.get("previous_due_at"), entry.get("previous_date_only"))
            new = local_schedule(entry.get("new_due_at"), entry.get("new_date_only"))
            note = f"{previous} → {new}\n{entry.get('reason') or ''}"
            events.append(event("followup.rescheduled", "Follow-up rescheduled", entry["at"],
                                note, entry.get("actor_name"), f"rescheduled:{index}"))
    return events


class KitchenReminders(KitchenStageFollowups):
    def _workspace(self, user, *, project_id=None):
        selector = reminder_selector(access.semantic_stages(user))
        if project_id:
            selector["project_id"] = project_id
        return [
            {"$match": selector},
            {"$lookup": {"from": "kitchen_projects", "localField": "project_id", "foreignField": "id",
                "pipeline": [{"$match": access.scope_query(user, {})},
                            {"$project": {"_id": 0, "stage": 1, "status": 1, "lifecycle_status": 1, "version": 1,
                                          "interest_status": 1, "customer": 1, "customer_id": 1}}],
                "as": "project"}},
            {"$unwind": "$project"},
            {"$match": {"$expr": {"$eq": ["$customer_id", "$project.customer_id"]}}},
            {"$lookup": {"from": "customers", "localField": "customer_id", "foreignField": "id",
                "pipeline": [{"$match": {"floor_id": access.KITCHEN_FLOOR, "deleted_at": {"$exists": False}}},
                            {"$project": {"_id": 0, "name": 1, "phone": 1}}, {"$limit": 1}],
                "as": "contact"}},
            {"$set": {"contact": {"$ifNull": [{"$arrayElemAt": ["$contact", 0]}, "$project.customer"]}}},
        ]

    def _reminders(self, user, project_id=None):
        return [
            *self._workspace(user, project_id=project_id),
            # Historical tasks stay accessible. Unresolved tasks on a Lost or
            # Cancelled project stay paused until the same project is restored.
            {"$match": {"$or": [{"completed_at": {"$ne": None}},
                {"project.lifecycle_status": {"$nin": INACTIVE_PROJECTS}, "project.status": {"$nin": INACTIVE_PROJECTS}}]}},
            {"$set": {"category": reminder_bucket_expression(),
                      "next_action": {"$cond": [{"$ne": [{"$ifNull": ["$next_action", ""]}, ""]}, "$next_action",
                          {"$switch": {"branches": [
                              {"case": {"$eq": ["$interaction_type", "Call"]}, "then": "Follow up after the call"},
                              {"case": {"$eq": ["$interaction_type", "Visit"]}, "then": "Follow up after the visit"},
                          ], "default": "Follow up with the customer"}}]}}},
        ]

    def _row(self, row, user):
        project = row["project"]
        can_update = (project["stage"] in access.semantic_stages(user, "update")
            and project.get("lifecycle_status") not in INACTIVE_PROJECTS and project.get("status") not in INACTIVE_PROJECTS
            and (access.owner(user) or user.custom_access
                 or user.role in {"admin", "manager", "sales", "purchase", "warehouse", "accounts"}))
        return {**{key: row.get(key) for key in ("id", "project_id", "due_at", "category",
                    "assigned_to", "assigned_to_name", "created_at", "completed_at")},
                "date_only_due": date_only_due(row),
                "customer_name": (row.get("contact") or {}).get("name"),
                "customer_phone": (row.get("contact") or {}).get("phone"), "stage": project["stage"],
                "interest": project.get("interest_status"), "version": project.get("version"), "can_update": can_update,
                "notes": None if access.restricted(user) else row.get("notes"),
                "next_action": None if access.restricted(user) else row.get("next_action")}

    async def view(self, user, *, tab="all", search="", assignee=None, project_id=None, page=1, limit=30):
        async with bounded_read():
            await access.require_capability(self.db, user, "view")
            if project_id:
                await self.project(user, project_id)
            pipeline = self._reminders(user, project_id)
            if assignee:
                pipeline.append({"$match": {"assigned_to": assignee}})
            if search.strip():
                term = {"$regex": re.escape(search.strip()), "$options": "i"}
                fields = ["contact.name"] if access.restricted(user) else ["contact.name", "next_action", "notes"]
                pipeline.append({"$match": {"$or": [{field: term} for field in fields]}})
            criteria = {"category": tab} if tab != "all" else {}
            pipeline.append({"$facet": {
                "counts": [{"$group": {"_id": "$category", "count": {"$sum": 1}}}],
                "rows": [{"$match": criteria}, {"$sort": {"due_at": 1, "created_at": -1, "id": 1}},
                         {"$skip": (page - 1) * limit}, {"$limit": limit}],
            }})
            rows = await self.db.kitchen_stage_followups.aggregate(pipeline, maxTimeMS=READ_MAX_TIME_MS).to_list(1)
            data = rows[0] if rows else {"counts": [], "rows": []}
            counts = self._counts(data["counts"])
            return {"rows": [self._row(row, user) for row in data["rows"]], "counts": counts,
                    "total": counts[tab], "page": page, "limit": limit}

    @staticmethod
    def _counts(rows):
        by_category = {row["_id"]: row["count"] for row in rows}
        return {tab: by_category.get(tab, 0) for tab in (*ACTIVE_TABS, "completed")} | {"all": sum(by_category.values())}

    async def summary(self, user, *, include_rows=True):
        async with bounded_read():
            await access.require_capability(self.db, user, "view")
            facets = {"counts": [{"$group": {"_id": "$category", "count": {"$sum": 1}}}]}
            if include_rows:
                facets["attention"] = [{"$match": {"category": {"$in": ["overdue", "today"]}}},
                                       {"$sort": {"due_at": 1, "id": 1}}, {"$limit": 8}]
            data = await self.db.kitchen_stage_followups.aggregate(
                [*self._reminders(user), {"$facet": facets}], maxTimeMS=READ_MAX_TIME_MS).to_list(1)
            result = data[0] if data else {"counts": [], "attention": []}
            counts = self._counts(result["counts"])
            recent = await self.recent(user) if include_rows else []
            return {"counts": counts, "pending": sum(counts[tab] for tab in ACTIVE_TABS),
                    "attention": [self._row(row, user) for row in result.get("attention", [])], "recent": recent}

    async def recent(self, user):
        order = [
            {"$ifNull": ["$created_at", ""]}, {"$ifNull": ["$completed_at", ""]},
            {"$ifNull": [{"$arrayElemAt": ["$postponement_history.at", -1]}, ""]},
        ]
        rows = await self.db.kitchen_stage_followups.aggregate([
            *self._workspace(user),
            {"$set": {"latest_at": {"$max": order}}},
            {"$sort": {"latest_at": -1, "id": 1}}, {"$limit": 8},
        ], maxTimeMS=READ_MAX_TIME_MS).to_list(8)
        recent = [{**event, "project_id": row["project_id"], "customer_name": (row.get("contact") or {}).get("name")}
                  for row in rows for event in followup_history_events(row, restricted=access.restricted(user))]
        return sorted(recent, key=lambda event: (event["at"], event["id"]), reverse=True)[:8]

    async def next(self, user, project_id):
        async with bounded_read():
            await self.project(user, project_id)
            rows = await self.db.kitchen_stage_followups.aggregate([
                *self._reminders(user, project_id), {"$match": {"category": {"$ne": "completed"}}},
                {"$set": {"undated": {"$eq": ["$category", "no_date"]}}},
                {"$sort": {"undated": 1, "due_at": 1, "created_at": -1, "id": 1}}, {"$limit": 1},
            ], maxTimeMS=READ_MAX_TIME_MS).to_list(1)
            return self._row(rows[0], user) if rows else None

    async def members(self, user, project_id=None, stage=None):
        await access.require_capability(self.db, user, "view")
        staff = await access.eligible_staff(self.db)
        if access.owner(user):
            staff.insert(0, {"id": user.id, "full_name": user.full_name, "role": user.role})
        if project_id:
            project = await self.project(user, project_id)
            if stage and stage not in access.semantic_stages(user):
                raise HTTPException(403, "Kitchen stage history is not permitted")
            identities = {row["id"] for row in staff}
            candidates = await self.db.users.find(
                {"id": {"$in": list(identities - {user.id} if access.owner(user) else identities)}},
                {"_id": 0},).to_list(len(identities))
            eligible = {row["id"] for row in candidates if await self._eligible(row, project["stage"], stage)}
            if access.owner(user):
                eligible.add(user.id)
            staff = [row for row in staff if row["id"] in eligible]
        return [{"id": row["id"], "name": row["full_name"]} for row in staff]

    async def _eligible(self, row, current_stage, stage=None):
        if not row or row.get("is_deleted") or row.get("deleted_at"):
            return False
        member = UserPublic(**row)
        stages = {current_stage, stage or current_stage}
        return (await access.capability(self.db, member, "view") and await access.capability(self.db, member, "update")
                and stages.issubset(access.semantic_stages(member)) and stages.issubset(access.semantic_stages(member, "update")))

    async def _writable(self, user, project_id):
        project = await self.project(user, project_id, "update")
        stage = project["stage"]
        if stage not in access.semantic_stages(user, "update") or stage not in access.semantic_stages(user):
            raise HTTPException(403, "Kitchen stage follow-up changes are not permitted")
        if project.get("lifecycle_status") in INACTIVE_PROJECTS or project.get("status") in INACTIVE_PROJECTS:
            raise HTTPException(409, "Restore this project before updating its follow-ups")
        return project

    async def schedule(self, user, project_id, body: CreateReminder):
        async with KitchenProjectService(self.db).admission(user, "update", scope={"project_id": project_id}):
            project = await self._writable(user, project_id)
            stage = body.stage or project["stage"]
            if stage not in access.semantic_stages(user, "update") or stage not in access.semantic_stages(user):
                raise HTTPException(403, "Kitchen stage follow-up changes are not permitted")
            assigned = user.full_name if access.owner(user) and body.assigned_to == user.id else None
            if not assigned:
                candidate = await self.db.users.find_one({"id": body.assigned_to, "active": True})
                if not await self._eligible(candidate, project["stage"], stage):
                    raise HTTPException(422, "Select a team member who can update this Kitchen stage")
                assigned = candidate["full_name"]
            now = datetime.now(timezone.utc)
            fields = {"date": body.discussion_date or now.astimezone(IST).date().isoformat(),
                      "interaction_type": body.interaction_type or "Follow-up",
                      "notes": body.notes, "next_action": body.next_action, "due_at": body.due_at(),
                      "date_only_due": bool(body.due_date and not body.due_time),
                      "assigned_to": body.assigned_to, "assigned_to_name": assigned}
            if body.completed:
                fields.update(completed_at=now.isoformat(), completion_actor_id=user.id, completion_actor_name=user.full_name)
            # Keep receipts for existing scheduling requests valid across this rollout.
            added_defaults = {key for key in ("stage", "discussion_date", "interaction_type") if getattr(body, key) is None}
            return await self.create_numbered(user, project, stage, body.idempotency_key,
                                              body.model_dump(mode="json", exclude=added_defaults), fields)

    async def _mutation_selector(self, user, project_id, id):
        project = await self._writable(user, project_id)
        selector = {"_id": id, "project_id": project_id, "customer_id": project["customer_id"],
                    **reminder_selector(access.semantic_stages(user))}
        row = await self.db.kitchen_stage_followups.find_one(selector)
        if not row:
            raise HTTPException(404, "Kitchen follow-up not found")
        return selector, row

    async def complete(self, user, project_id, id):
        async with KitchenProjectService(self.db).admission(user, "update", scope={"project_id": project_id}):
            selector, row = await self._mutation_selector(user, project_id, id)
            if not row.get("completed_at"):
                await self.db.kitchen_stage_followups.update_one({**selector, "completed_at": None}, {"$set": {
                    "completed_at": datetime.now(timezone.utc).isoformat(), "completion_actor_id": user.id,
                    "completion_actor_name": user.full_name}})
            return {"completed": True}

    async def postpone(self, user, project_id, id, body: PostponeReminder):
        async with KitchenProjectService(self.db).admission(user, "update", scope={"project_id": project_id}):
            selector, row = await self._mutation_selector(user, project_id, id)
            due_at = body.due_at()
            history = {"key": body.idempotency_key, "reason": body.reason, "previous_due_at": body.expected_due_at,
                       "new_due_at": due_at, "new_date_only": not bool(body.due_time), "actor_id": user.id}
            entries = row.get("postponement_history") or []
            receipt = next((entry for entry in entries if entry["key"] == body.idempotency_key), None)
            if receipt:
                if any(receipt.get(field) != value for field, value in history.items()):
                    raise HTTPException(409, "This reschedule request was already used with different details")
                return {"rescheduled": True}
            if row.get("completed_at"):
                raise HTTPException(409, "This follow-up is completed")
            if row.get("due_at") != body.expected_due_at:
                raise HTTPException(409, "The due date changed. Reopen this reminder to see its current date.")
            now = datetime.now(timezone.utc)
            previous = parse_iso(body.expected_due_at)
            if previous and len(body.expected_due_at) == 10 and date_only_due(row):
                previous = previous.replace(tzinfo=IST)
            if body.due_date < now.astimezone(IST).date() or previous and parse_iso(due_at) <= previous:
                raise HTTPException(422, "Choose an upcoming date and time after the current due date")
            confirmed = await self.db.kitchen_stage_followups.find_one_and_update(
                {**selector, "completed_at": None, "due_at": body.expected_due_at,
                 "postponement_history.key": {"$ne": body.idempotency_key}},
                {"$set": {"due_at": due_at, "date_only_due": not bool(body.due_time)},
                 "$push": {"postponement_history": {**history, "at": now.isoformat(), "actor_name": user.full_name,
                                                   "previous_date_only": date_only_due(row)}}},
                projection={"_id": 1}, return_document=ReturnDocument.AFTER)
            if confirmed is None:
                retry = await self.db.kitchen_stage_followups.find_one(selector)
                if not retry or not any(all(entry.get(field) == value for field, value in history.items())
                                        for entry in retry.get("postponement_history", [])):
                    raise HTTPException(409, "The follow-up changed. Reopen it to continue.")
            return {"rescheduled": True}
