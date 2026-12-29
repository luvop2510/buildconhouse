"""Read models for the Kitchen CRM, over the existing project and interaction stores."""
from __future__ import annotations

import asyncio
import re
from datetime import datetime, timezone

from models_kitchen import INTEREST_STATUSES
from services import kitchen_access as access
from services.kitchen_projects import (
    KitchenProjectService, READ_MAX_TIME_MS, bounded_read, lost, restoration_fields, valid_interest,
)
from services.referrer_identity import hydrate_referrers

STAGE_LABELS = {
    "lead": "Lead", "visit": "Visit", "cad": "Plans (CAD File)", "design": "Design",
    "quotation": "Quotation", "order": "Production", "production": "Production",
    "installation": "Installation", "completed": "Completed",
}
DATE_LABELS = {
    "lead": "Lead date", "visit": "Showroom visit date", "cad": "CAD stage entry date",
    "design": "Design presentation date", "quotation": "Quotation received date",
    "order": "Order date", "production": "Order date", "installation": "Installation start date",
    "completed": "Completion date",
}
FOLLOWUP_TABS = ("today", "overdue", "upcoming", "no_date", "completed")
ACTIVE = {"status": {"$ne": "Lost"}, "lifecycle_status": {"$ne": "Lost"}}
LOST = {"$or": [{"status": "Lost"}, {"lifecycle_status": "Lost"}]}
LOST_EXPRESSION = {"$or": [{"$eq": ["$status", "Lost"]}, {"$eq": ["$lifecycle_status", "Lost"]}]}
IDENTITY_PROJECTION = {field: 1 for field in (
    "id", "customer_id", "reference", "project_reference", "stage", "status", "lifecycle_status",
    "version", "lost_customer", "interest_status", "customer", "project_name", "project_type",
    "referrer_id", "referrer_name", "lead.referrer_id", "lead.referrer_name", "lead.kitchen_type",
    "lead.site_location", "crm_details", "duplicate_review.status", "intake_stage",
)}


def last_activity(predicate):
    return {"$arrayElemAt": [{"$filter": {"input": {"$ifNull": ["$activity", []]},
        "cond": predicate}}, -1]}


def business_timestamp(expression):
    return {"$dateToString": {"format": "%Y-%m-%d", "timezone": "Asia/Kolkata",
        "date": {"$convert": {"input": expression, "to": "date", "onNull": None, "onError": None}}}}


def business_date():
    cad_entry = last_activity({"$and": [
        {"$eq": ["$$this.payload.to_stage", "cad"]}, {"$ne": ["$$this.payload.from_stage", "cad"]},
    ]})
    dates = {
        "lead": "$lead.lead_date", "visit": "$visit.visit_date",
        "cad": {"$let": {"vars": {"entry": cad_entry}, "in": business_timestamp("$$entry.at")}},
        "design": {"$arrayElemAt": ["$design_versions.presentation_date", -1]},
        "quotation": {"$arrayElemAt": ["$quotation_versions.received_date", -1]},
        "order": {"$arrayElemAt": ["$orders.order_date", -1]},
        "production": {"$arrayElemAt": ["$orders.order_date", -1]},
        "installation": "$installation.start_date", "completed": "$completion_date",
    }
    loss_entry = last_activity({"$or": [{"$eq": ["$$this.type", "mark_lost"]},
        {"$eq": ["$$this.payload.changes.lead.after.status", "Lost"]}]})
    loss_date = {"$let": {"vars": {"entry": loss_entry},
        "in": business_timestamp({"$ifNull": ["$lost_customer.at", "$$entry.at"]})}}
    return {"$switch": {"branches": [{"case": LOST_EXPRESSION, "then": loss_date}] + [
        {"case": {"$eq": ["$stage", stage]}, "then": value} for stage, value in dates.items()],
        "default": None}}


def customer_lookup():
    return {"$lookup": {"from": "customers", "let": {"customer_id": "$customer_id"}, "as": "current_customer",
        "pipeline": [{"$match": {"floor_id": access.KITCHEN_FLOOR, "deleted_at": {"$exists": False},
            "$expr": {"$eq": ["$id", "$$customer_id"]}}}, {"$limit": 1},
            {"$project": {"_id": 0, "id": 1, "name": 1, "phone": 1, "city": 1, "property_name": 1, "address": 1,
                          "referrer_id": 1, "referrer_name": 1}}]}}


def referrer_value(project, field):
    return project.get(field, (project.get("lead") or {}).get(field, (project.get("customer") or {}).get(field)))


def stored_referrer(field):
    lead_path = f"$lead.{field}"
    return {"$switch": {"branches": [
        {"case": {"$ne": [{"$type": f"${field}"}, "missing"]}, "then": f"${field}"},
        {"case": {"$ne": [{"$type": lead_path}, "missing"]}, "then": lead_path}],
        "default": f"$customer.{field}"}}


def project_row(project, user, can_update):
    customer = project.get("customer") or {}
    lead = project.get("lead") or {}
    overrides = project.get("crm_details") or {}
    allowed = can_update and project["stage"] in access.allowed_stages(user, "update")
    restoration = restoration_fields(project, user, allowed)
    can_read_enquiry = access.can_read_enquiry(project, user)
    return {
        "id": project["id"], "reference": project.get("project_reference") or project["reference"],
        "customer_id": project["customer_id"],
        "customer": {**{key: customer.get(key) for key in ("name", "phone", "property_name")},
            "id": project["customer_id"], "city": overrides.get("city", customer.get("city"))},
        "project_name": project.get("project_name") or (lead.get("site_location") if can_read_enquiry else None) or customer.get("property_name"),
        "project_type": project.get("project_type") or (lead.get("kitchen_type") if can_read_enquiry else None),
        "interior_name": referrer_value(project, "referrer_name"),
        "interest_status": valid_interest(project.get("interest_status")),
        "stage": project["stage"], "status": project.get("status"),
        "lifecycle_status": "Lost" if lost(project) else project.get("lifecycle_status"),
        "version": project["version"], "previous_active_stage": restoration["previous_active_stage"],
        "restore_stages": restoration["restore_stages"],
        "permissions": {"can_update": allowed, "can_restore": restoration["can_restore"]},
    }


def sortable_datetime(value):
    try:
        result = value if isinstance(value, datetime) else datetime.fromisoformat(value)
        return result if result.tzinfo else result.replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return datetime.min.replace(tzinfo=timezone.utc)


def crm_event(row, *, event_type, title, note=None):
    return {"id": row["id"], "type": event_type, "title": title, "note": note,
        "at": row.get("at"), "actor_name": row.get("actor_name")}


def contact_note(fields, keys, note_key="notes"):
    parts = [f"{label}: {fields[key]}" for key, label in keys if fields.get(key)]
    if fields.get(note_key):
        parts.append(fields[note_key])
    return "\n".join(parts) or None


def recorded_lead(project):
    if project.get("intake_stage") == "visit":
        return None, {}
    activity = project.get("activity") or []
    creation = next((row for row in activity if row.get("type") == "project.created"), None)
    for row in activity:
        before = ((row.get("payload") or {}).get("changes", {}).get("lead") or {}).get("before")
        if before:
            break
    else:
        before = project.get("lead") or {}
    lead = ((creation or {}).get("payload") or {}).get("lead") or before
    if not creation:
        if not (project.get("created_at") or lead.get("lead_date")):
            return None, lead
        creation = {"id": f"{project['id']}:lead", "at": project.get("created_at") or lead.get("lead_date")}
    return crm_event(creation, event_type="lead_recorded", title="Lead recorded",
        note=contact_note(lead, (("lead_date", "Lead date"), ("lead_source", "Source"), ("site_location", "Project/site"),
                                 ("kitchen_type", "Kitchen preference")))), lead


def operational_visit(project):
    activity = project.get("activity") or []
    snapshots = [(row, ((row.get("payload") or {}).get("changes", {}).get("visit") or {})) for row in activity]
    confirmations = [(row, saved) for row, change in snapshots
        if (saved := change.get("after") or {}).get("status") == "Visited"]
    visit = project.get("visit") or {}
    if visit.get("status") != "Visited":
        if not confirmations:
            return None, None
        visit = confirmations[-1][1]
    first = confirmations[0][0] if confirmations else {"id": f"{project['id']}:visit", "at": visit.get("visit_date")}
    # The stage form owns one visit record. Editing it retains one history identity.
    return crm_event(first, event_type="showroom_visit", title="Showroom visit recorded",
        note=contact_note(visit, (("visit_date", "Visit date"), ("display_model", "Display/model"),
                                 ("requirements", "Requirements"), ("budget_discussion", "Budget discussion")))), visit.get("visit_date")


def project_history(project, user):
    """Translate saved operational records without rewriting their original ledger."""
    timeline = []
    stages = access.semantic_stages(user)
    restricted = access.restricted(user)
    if "lead" in stages:
        lead, _fields = recorded_lead(project)
        if lead:
            timeline.append(lead)
    if "visit" in stages:
        visit, _day = operational_visit(project)
        if visit:
            timeline.append(visit)
    for row in project.get("activity") or []:
        entry = row.get("payload") or {}
        previous, target = entry.get("from_stage"), entry.get("to_stage")
        if previous not in stages or target not in stages:
            continue
        if row["type"] == "set_interest":
            values = entry.get("changes", {}).get("interest_status") or {}
            before = valid_interest(values.get("before")) or "Unrated"
            after = valid_interest(values.get("after"))
            if after and before != after:
                timeline.append(crm_event(row, event_type="interest_changed", title=f"Interest updated: {before} → {after}"))
        elif row["type"] == "restore_lost":
            timeline.append(crm_event(row, event_type="project_restored", title="Project restored to Ongoing",
                note=f"Restored to {STAGE_LABELS[target]}"))
        elif row["type"] == "mark_lost":
            loss = (entry.get("changes", {}).get("lost_customer") or {}).get("after") or {}
            timeline.append(crm_event(row, event_type="project_lost", title="Project marked lost", note=loss.get("reason")))
        elif previous != target and STAGE_LABELS[previous] != STAGE_LABELS[target]:
            timeline.append(crm_event(row, event_type="stage_changed",
                title=f"Stage changed: {STAGE_LABELS[previous]} → {STAGE_LABELS[target]}"))
    if restricted:
        for row in timeline:
            row["note"] = None
    return timeline


class KitchenCrm:
    def __init__(self, database):
        self.db = database

    async def list(self, user, *, stage=None, lost_only=None, search="", city=None, interior=None, interest=None,
                   date_from=None, date_to=None, direction="asc", page=1, limit=25, followup=None,
                   duplicate_review=None, stages_to_confirm=False):
        async with bounded_read():
            await access.require_capability(self.db, user, "view")
            if stage:
                await access.require_capability(self.db, user, "view", stage=stage)
            scope = [access.scope_query(user, {})]
            if stage:
                scope.append({"stage": {"$in": ["order", "production"]} if stage == "order" else stage})
            if lost_only is True:
                scope.append(LOST)
            if lost_only is False or (stage and lost_only is None):
                scope.append(ACTIVE)
            if duplicate_review:
                scope.append({"duplicate_review.status": duplicate_review})
            if stages_to_confirm:
                scope.append({"stage_confirmation_required": True})
            fields = {"customer": {"$ifNull": [{"$arrayElemAt": ["$current_customer", 0]}, "$customer"]},
                "crm_date": business_date() if date_from or date_to else None,
                "last_loss": last_activity({"$eq": ["$$this.type", "mark_lost"]})}
            effective_city = {"$cond": [{"$ne": [{"$type": "$crm_details.city"}, "missing"]}, "$crm_details.city", "$customer.city"]}
            fields_project = {**IDENTITY_PROJECTION, "_id": 0, "crm_date": 1,
                "activity": {"$cond": ["$last_loss", ["$last_loss"], []]},
                "crm_city": effective_city, "crm_name": {"$toLower": {"$ifNull": ["$customer.name", ""]}},
                "crm_interior_id": {"$ifNull": [stored_referrer("referrer_id"), {"$cond": [
                    {"$eq": [{"$ifNull": [stored_referrer("referrer_name"), ""]}, ""]}, "direct", None]}]},
                "crm_interior_name": stored_referrer("referrer_name")}
            pipeline = [{"$match": {"$and": scope}}, customer_lookup(), {"$set": fields}, {"$project": fields_project}]
            filtering = {}
            if search.strip():
                term = {"$regex": re.escape(search.strip()), "$options": "i"}
                search_fields = ["customer.name", "customer.property_name", "customer.phone", "project_name",
                                 "project_type", "reference", "project_reference"]
                if "lead" in access.semantic_stages(user):
                    search_fields.append("lead.site_location")
                alternatives = [{name: term} for name in search_fields]
                digits = re.sub(r"[^0-9]", "", search)
                if digits and not re.search(r"[^0-9+().\s-]", search):
                    digits_in_phone = {"$reduce": {"input": {"$regexFindAll": {
                        "input": {"$ifNull": ["$customer.phone", ""]}, "regex": "[0-9]+"}},
                        "initialValue": "", "in": {"$concat": ["$$value", "$$this.match"]}}}
                    alternatives.append({"$expr": {"$regexMatch": {"input": digits_in_phone, "regex": digits}}})
                filtering["$or"] = alternatives
            if city:
                filtering["crm_city"] = city
            if interior:
                filtering["crm_interior_id"] = interior
            if interest:
                filtering["interest_status"] = interest
            if date_from or date_to:
                filtering["crm_date"] = {"$type": "string", **({"$gte": date_from} if date_from else {}),
                    **({"$lte": date_to} if date_to else {})}
            matched = [{"$match": filtering}] if filtering else []
            counted = {}
            selection = []
            if followup:
                from services.kitchen_reminders import reminder_bucket_expression, reminder_selector
                matched.extend([
                    {"$lookup": {"from": "kitchen_stage_followups", "localField": "id", "foreignField": "project_id",
                        "let": {"contact_id": "$customer_id"},
                        "pipeline": [{"$match": {**reminder_selector(access.semantic_stages(user)),
                            "$expr": {"$eq": ["$customer_id", "$$contact_id"]}}},
                            {"$group": {"_id": reminder_bucket_expression()}}], "as": "reminder_tabs"}},
                    {"$set": {"reminder_tabs": {"$cond": [
                        {"$or": [LOST_EXPRESSION, {"$eq": ["$lifecycle_status", "Cancelled"]}, {"$eq": ["$status", "Cancelled"]}]},
                        {"$setIntersection": ["$reminder_tabs._id", ["completed"]]}, "$reminder_tabs._id"]}}},
                ])
                counted = {"followup_counts": [{"$group": {"_id": None, "all": {"$sum": 1}, **{
                    key: {"$sum": {"$cond": [{"$in": [key, "$reminder_tabs"]}, 1, 0]}}
                    for key in FOLLOWUP_TABS}}}]}
                if followup != "all":
                    selection = [{"$match": {"reminder_tabs": followup}}]
            option_pipeline = [*pipeline, {"$facet": {
                "cities": [{"$match": {"crm_city": {"$type": "string", "$ne": ""}}},
                    {"$group": {"_id": "$crm_city"}}, {"$sort": {"_id": 1}}],
                "interiors": [{"$match": {"crm_interior_id": {"$type": "string", "$nin": ["", "direct"]},
                    "crm_interior_name": {"$type": "string", "$ne": ""}}},
                    {"$group": {"_id": "$crm_interior_id", "name": {"$min": "$crm_interior_name"}}},
                    {"$sort": {"name": 1, "_id": 1}}],
            }}]
            item_pipeline = [*pipeline, *matched, {"$facet": {
                **counted,
                "total": [*selection, {"$count": "count"}],
                "rows": [*selection, {"$sort": {"crm_name": 1 if direction == "asc" else -1, "id": 1}},
                         {"$skip": (page - 1) * limit}, {"$limit": limit}],
            }}]
            options, data, can_update = await asyncio.gather(
                self.db.kitchen_projects.aggregate(option_pipeline, maxTimeMS=READ_MAX_TIME_MS).to_list(1),
                self.db.kitchen_projects.aggregate(item_pipeline, maxTimeMS=READ_MAX_TIME_MS).to_list(1),
                access.capability(self.db, user, "update"))
            options = options[0]
            data = data[0]
            rows = data["rows"]
            for row in rows:
                row.update(referrer_id=referrer_value(row, "referrer_id"), referrer_name=referrer_value(row, "referrer_name"))
            interiors = [{"referrer_id": row["_id"], "referrer_name": row["name"]} for row in options["interiors"]]
            await hydrate_referrers(self.db, [*rows, *interiors], floor_id=access.KITCHEN_FLOOR)
            interiors.sort(key=lambda row: (row["referrer_name"], row["referrer_id"]))
            result = {"rows": [project_row(row, user, can_update) for row in rows],
                "total": data["total"][0]["count"] if data["total"] else 0,
                "page": page, "limit": limit, "date_label": "Lost date" if lost_only is True else DATE_LABELS.get(stage, "Current stage date"),
                "cities": [row["_id"] for row in options["cities"]],
                "interiors": [{"id": row["referrer_id"], "name": row["referrer_name"]} for row in interiors]}
            if followup:
                counts = (data["followup_counts"] or [{}])[0]
                result["followup_counts"] = {key: counts.get(key, 0) for key in (*FOLLOWUP_TABS, "all")}
            return result

    async def detail(self, user, project_id):
        from services.kitchen_reminders import followup_history_events
        async with bounded_read():
            project = await self.db.kitchen_projects.find_one({"id": project_id, "floor_id": access.KITCHEN_FLOOR})
            await access.require_project(self.db, user, project, {})
            stages = access.semantic_stages(user)
            scope = {"project_id": project_id, "floor_id": access.KITCHEN_FLOOR,
                "customer_id": project["customer_id"], "stage": {"$in": stages}}
            customers, interactions, can_update = await asyncio.gather(
                KitchenProjectService(self.db)._current_customers([project["customer_id"]]),
                self.db.kitchen_stage_followups.find(scope, {"_id": 0, "request_fingerprint": 0})
                    .max_time_ms(READ_MAX_TIME_MS).to_list(None),
                access.capability(self.db, user, "update"))
            project["customer"] = customers.get(project["customer_id"], project.get("customer") or {})
            references = {field: referrer_value(project, field)
                          for field in ("referrer_id", "referrer_name", "referrer_type", "referrer_company")}
            await hydrate_referrers(self.db, [references], floor_id=access.KITCHEN_FLOOR)
            row = project_row(project, user, can_update)
            row.update(references, interior_name=references["referrer_name"])
            history = project_history(project, user)
            visit, visit_date = operational_visit(project) if "visit" in stages else (None, None)
            visit_count = int(bool(visit))
            visit_days = [visit_date] if visit_date else []
            for saved in interactions:
                history.extend(followup_history_events(saved, restricted=access.restricted(user)))
                if saved.get("stage") == "visit" and saved.get("interaction_type") == "Visit" and saved.get("date"):
                    visit_count += 1
                    visit_days.append(saved["date"])
            row["history"] = sorted({event["id"]: event for event in history}.values(),
                key=lambda item: (sortable_datetime(item["at"]), item["id"]), reverse=True)
            row["showroom_visits"] = visit_count
            customer = project["customer"]
            lead = (project.get("lead") or {}) if access.can_read_enquiry(project, user) else {}
            _event, original_lead = recorded_lead(project) if "lead" in stages else (None, {})
            overrides = project.get("crm_details") or {}
            row["details"] = {
                "project_site": lead.get("site_location") or customer.get("property_name"),
                "city": row["customer"]["city"],
                "lead_date": lead.get("lead_date"),
                "first_showroom_visit": min(visit_days, default=None),
                "source": lead.get("lead_source"),
                "interior": row["interior_name"],
                "referrer_id": row["referrer_id"],
                "budget": None if access.restricted(user) else lead.get("budget"),
                "kitchen_preference": lead.get("kitchen_type"),
                "site_address": overrides.get("site_address", customer.get("address")),
                "original_lead_status": (project.get("original_lead_status") or original_lead.get("status")) if "lead" in stages else None,
                "stage_basis": project.get("stage_basis") if "lead" in stages else None,
            }
            if project.get("intake_stage") == "visit" and not access.restricted(user):
                row["details"]["enquiry_notes"] = lead.get("notes")
            editable = row["permissions"]["can_update"] and not lost(project) and project.get("lifecycle_status") not in {"On Hold", "Cancelled"}
            row["permissions"]["can_edit_details"] = editable
            row["permissions"]["can_edit_lead"] = editable and "lead" in access.semantic_stages(user, "update")
            row["permissions"]["can_edit_budget"] = row["permissions"]["can_edit_lead"] and not access.restricted(user)
            return row

    async def overview(self, user):
        async with bounded_read():
            await access.require_capability(self.db, user, "view")
            scoped = access.scope_query(user, {})
            stages = access.semantic_stages(user)
            overview = [{"$match": scoped}, {"$facet": {
                "pipeline": [{"$match": {"$and": [ACTIVE, {"stage": {"$in": ["lead", "visit"]}}]}},
                    {"$group": {"_id": {"stage": "$stage", "status": {"$cond": [
                        {"$in": [{"$ifNull": ["$interest_status", None]}, list(INTEREST_STATUSES)]},
                        "$interest_status", "Unrated"]}}, "count": {"$sum": 1}}}],
                "confirmation": [{"$match": {"stage_confirmation_required": True}}, {"$count": "count"}],
            }}]
            recent = []
            if "visit" in stages:
                visit_events = {"$filter": {"input": {"$ifNull": ["$activity", []]}, "cond": {
                    "$eq": ["$$this.payload.changes.visit.after.status", "Visited"]}}}
                visits = [{"$match": scoped}, {"$match": {"$or": [
                    {"visit.status": "Visited"}, {"activity.payload.changes.visit.after.status": "Visited"}]}},
                    {"$set": {"visit_dates": visit_events}}, {"$set": {"recent_at": {"$ifNull": [
                        {"$arrayElemAt": ["$visit_dates.at", 0]}, "$visit.visit_date"]}}},
                    {"$match": {"recent_at": {"$type": "string"}}}, {"$sort": {"recent_at": -1, "id": 1}}, {"$limit": 8},
                    customer_lookup(), {"$project": {"_id": 0, "id": 1, "visit": 1, "activity": "$visit_dates",
                        "customer_name": {"$ifNull": [{"$arrayElemAt": ["$current_customer.name", 0]}, "$customer.name"]}}}]
                snapshots, data = await asyncio.gather(
                    self.db.kitchen_projects.aggregate(visits, maxTimeMS=READ_MAX_TIME_MS).to_list(8),
                    self.db.kitchen_projects.aggregate(overview, maxTimeMS=READ_MAX_TIME_MS).to_list(1))
                for project in snapshots:
                    event, _date = operational_visit(project)
                    if event and event.get("at"):
                        recent.append({**event, "note": None, "project_id": project["id"], "customer_name": project["customer_name"]})
            else:
                data = await self.db.kitchen_projects.aggregate(overview, maxTimeMS=READ_MAX_TIME_MS).to_list(1)
            result = data[0]
            pipelines = {stage: dict.fromkeys((*INTEREST_STATUSES, "Unrated"), 0) for stage in ("lead", "visit")}
            for entry in result["pipeline"]:
                fields = entry["_id"]
                pipelines[fields["stage"]][fields["status"]] = entry["count"]
            # Only persisted import evidence can establish historical workbook totals.
            return {"pipelines": pipelines, "allowed_stages": access.allowed_stages(user),
                "recent": recent, "import_summary": None,
                "stages_to_confirm": result["confirmation"][0]["count"] if result["confirmation"] else 0}
