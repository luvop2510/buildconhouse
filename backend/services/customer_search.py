"""Home customer discovery with independently authorized source records.

Identity is the stored customer link, never a matching name/phone: relatives and
separate projects can legitimately share a contact number.
"""
from __future__ import annotations

import asyncio
from collections import defaultdict
import os
import re
from typing import get_args, get_origin
from fastapi import HTTPException
from pydantic import BaseModel
from auth import accessible_floor_ids, authorize_staff_resource
from models import Followup, Quotation
from models_walkins import WalkIn
from models_tile_orders import TileCustomerOrder
from services import kitchen_access
from services.floor_data_reset import VISIBLE_CUSTOMER
from services.canonical_customers import canonical_customer_ids, linked_customer_scope, normalized_phone
from services.today_dashboard import access_for
from services.lead_scope import POST_ORDER_CATEGORIES, POST_ORDER_RULES
from services.kitchen_projects import KitchenProjectService
from services.kitchen_projects import current_status
from services.kitchen_workflow import current as kitchen_current
from services.purchase_stages import active_quantity, normalized_stage
from services.referrer_identity import hydrate_referrers, referrer_query, referrer_visible_on_floor

SOURCES = {
    "customer": ("customers", "/api/customers", ("name",), ("phone",)),
    "kitchen": ("kitchen_projects", "/api/kitchen-projects", ("customer.name", "reference", "project_reference"), ("customer.phone", "customer_phone_normalized")),
    "walkin": ("walkins", "/api/walkins", ("customer_name",), ("customer_phone",)),
    "followup": ("followups", "/api/followups", ("customer_name",), ("customer_phone",)),
    "quotation": ("quotations", "/api/quotations", ("customer_name", "customer_name_snapshot", "number", "project_name"), ("customer_phone", "phone_snapshot")),
    "furniture": ("furniture_quotations", "/api/furniture-quotations", ("customer_name", "number"), ("customer_phone",)),
    "order": ("customer_orders", "/api/tile-orders/customer-orders", ("customer_name", "number"), ("customer_phone",)),
}
# Public stored business fields only. Credentials, receipts, bucket/object keys,
# command fingerprints and admission tokens never enter this read model.
PUBLIC_FIELDS = frozenset("id floor_id customer_id name customer_name customer_name_snapshot phone customer_phone phone_snapshot address email property_name city reference project_reference number project_name status stage created_at updated_at completion_date completed_at target_completion_date assigned_to assigned_to_name salesperson_name notes history activity items lines products total subtotal grand_total amount currency order_date delivery_date selection_date quotation_date design_date installation_date attachments document_ids pdf_url referrer_name referrer_company company lead_temperature preferred_contact_method preferred_contact_time followup_date next_followup_at due_at type interaction_type contact_history deposits charges balance delivery_status dispatch_status quantity delivered_qty ordered_qty doc_type doc_date doc_number attended_by prepared_by address_snapshot ordered_at customer_outcome outcome_reason revision revisions revision_history rooms site_visits design_versions quotation_versions payments documents events contact_attempts last_contacted_at latest_response next_action completed_outcome lost_reason notebook_status is_converted quotation_price quotation_number quotation_date source_status line_items totals order_status installation production deadline".split())
PRIVATE_FIELDS = frozenset("_id storage_key bucket password_hash password password_encrypted token secret command_receipts creation_fingerprint idempotency_key fingerprint client_draft_id".split())
MAX_ROWS = 1000
SOURCE_MODELS = {"quotation": Quotation, "walkin": WalkIn, "followup": Followup, "order": TileCustomerOrder}
FURNITURE_FIELDS = frozenset("id floor_id customer_id customer_name customer_phone number status created_at updated_at finalized_at referrer_id referrer_name referrer_type referrer_company charges deposits total_payable_rmb total_received_rmb balance_rmb created_by created_by_name".split())
SNAPSHOT_FIELDS = PUBLIC_FIELDS | frozenset("description amount_rmb rate product_id sku brand_id brand_name category_id category_name name_snapshot unit unit_price mrp qty quantity discount_pct net_price line_total floor_id created_by created_by_name changed_by changed_by_name recorded_by recorded_by_name actor_id actor_name at date type action summary payload changes from_stage to_stage before after snapshot revision_id reason note source channel outcome amount_paise event_type label value status response timestamp".split())


def account_scope(user, floor=None):
    account = user.model_copy(deep=True)
    account.active_floor_id = floor
    for field in ("_custom_grant_floor_ids", "_module_floor_ids", "_kitchen_stage_actions", "_kitchen_semantic_actions", "_kitchen_restricted", "_kitchen_pdf_actions"):
        account.__dict__.pop(field, None)
    return account


def search_clause(term, names, phones):
    parts = [{field: {"$regex": re.escape(term), "$options": "i"}} for field in names]
    parts.extend({field: {"$regex": re.escape(term), "$options": "i"}} for field in phones)
    digits = re.sub(r"\D", "", term)
    if digits and re.fullmatch(r"[\d\s+().-]+", term):
        pattern = r"\D*".join(re.escape(digit) for digit in digits)
        parts.extend({field: {"$regex": pattern}} for field in phones)
    return {"$or": parts}


def public_fields(row):
    def clean(value):
        if isinstance(value, dict):
            return {key: clean(item) for key, item in value.items() if key not in PRIVATE_FIELDS and not key.startswith("_") and not any(word in key.lower() for word in ("password", "token", "secret", "fingerprint", "receipt"))}
        if isinstance(value, list):
            return [clean(item) for item in value]
        return value
    return {key: clean(value) for key, value in row.items() if key in PUBLIC_FIELDS}


def public_source(kind, row):
    """Reuse response field contracts without inventing defaults for legacy rows.

    Nested typed lines are projected through their own models. Unstructured
    historical snapshots have a bounded business-field vocabulary, rather than
    copying arbitrary keys from raw Mongo documents into a new endpoint.
    """
    def clean(value, annotation=None):
        if isinstance(annotation, type) and issubclass(annotation, BaseModel) and isinstance(value, dict):
            return {key: clean(item, Quotation if kind == "quotation" and key == "snapshot" else annotation.model_fields[key].annotation) for key, item in value.items()
                    if key in annotation.model_fields and key != "ui_state"}
        args = get_args(annotation)
        if args and type(None) in args:
            return clean(value, next((arg for arg in args if arg is not type(None)), None))
        if isinstance(value, list):
            child = args[0] if get_origin(annotation) in {list, tuple} and args else None
            return [clean(item, child) for item in value]
        if isinstance(value, dict):
            if get_origin(annotation) is dict and len(args) == 2:
                return {key: clean(item, args[1]) for key, item in value.items() if key not in PRIVATE_FIELDS}
            return {key: clean(item) for key, item in value.items() if key in SNAPSHOT_FIELDS and key not in PRIVATE_FIELDS}
        return value
    if kind in SOURCE_MODELS:
        return clean(row, SOURCE_MODELS[kind])
    if kind == "furniture":
        return {key: clean(value) for key, value in row.items() if key in FURNITURE_FIELDS}
    return public_fields(row)


def summary(kind, row):
    contact = row.get("customer") or {}
    return {"kind": kind, "id": row["id"], "floor_id": row["floor_id"],
            "customer_id": row.get("customer_id") or (row["id"] if kind == "customer" else None),
            "name": contact.get("name") or row.get("name") or row.get("customer_name") or row.get("customer_name_snapshot") or "Customer",
            "phone": contact.get("phone") or row.get("phone") or row.get("customer_phone") or row.get("phone_snapshot"),
            "reference": display_reference(row.get("project_reference") or row.get("reference") or row.get("number")),
            "address": contact.get("address") or row.get("address") or row.get("address_snapshot"),
            "stage": row.get("stage"), "status": row.get("status"), "doc_type": row.get("doc_type"), "updated_at": row.get("updated_at")}


def display_reference(value):
    """Only business references belong in the employee view, never UUID fallbacks."""
    if (not value or re.search(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", str(value), re.I)
            or re.fullmatch(r"KIT-[0-9A-F]{16}", str(value), re.I)):
        return None
    return str(value)


def current_stage(kind, row):
    """Read workflow state, not edit time. Terminal records never become active."""
    status = str(row.get("lifecycle_status") or row.get("status") or "").lower()
    if kind == "kitchen":
        return None if row.get("stage") == "completed" or str(row.get("lifecycle_status") or "").lower() in {"cancelled", "lost"} else row.get("stage")
    if status in {"cancelled", "canceled", "lost", "completed", "expired", "rejected", "dismissed"} or row.get("customer_outcome"):
        return None
    if kind == "order":
        return None if row.get("overall_status") == "Delivered" else "order"
    if kind == "quotation":
        if row.get("purchase_completion_status") == "completed":
            return None
        if status == "ordered":
            return "order"
        # Historical won classification is not an actual confirmed order.
        if status == "won":
            return None
        return "selection" if row.get("doc_type") == "tiles_selection" else "quotation"
    if kind == "furniture":
        return "quotation"
    if kind == "walkin":
        return "lead" if status in {"new", "contacted", "selection_scheduled", ""} else None
    if kind == "followup":
        return "followup" if status in {"open", "pending", "snoozed", ""} and row.get("notebook_status") not in {"won", "lost"} else None
    return None


def current_data(kind, row, stage):
    """Small explicit presentation contract; no recursive record/history dumps."""
    fields = {"number", "doc_number", "status", "doc_date", "order_date", "grand_total", "currency"}
    data = {key: row[key] for key in fields if row.get(key) is not None}
    if kind == "kitchen":
        cycle = row.get("workflow_cycle", 1)
        if stage in {"design", "quotation", "order"}:
            key = {"design": "design_versions", "quotation": "quotation_versions", "order": "orders"}[stage]
            versions = row.get(key, [])
            selected = kitchen_current(row, key) if versions else {}
            if stage == "design" and row.get("final_design_version_id"):
                selected = next((item for item in versions if item.get("id") == row["final_design_version_id"]), {})
            basis = next((item for item in row.get("design_versions", []) if item.get("id") == selected.get("design_version_id")), None)
            if (stage == "design" and selected.get("workflow_cycle", 1) != cycle
                    or stage == "quotation" and basis and basis.get("workflow_cycle", 1) != cycle
                    or stage == "order" and selected.get("workflow_cycle", 1) != cycle):
                selected = {}
            data = {key: value for key, value in selected.items() if key in {
                "number", "response", "received_status", "sent_status", "received_date", "shared_date", "kitchen_type",
                "confirmed", "status", "order_date", "final_amount", "amount", "handoff_status"} and value is not None}
        else:
            data = {key: value for key, value in (row.get(stage) or {}).items() if key in {
                "status", "site_location", "scheduled_date", "visit_date", "percentage", "start_date", "completed_date", "notes"} and value is not None}
        if row.get("status"):
            data["status"] = row["status"]
    elif kind == "quotation":
        data["products"] = [{key: value for key, value in item.items() if key in {
            "name", "size", "finish", "colour", "qty", "unit_price", "room"} | ({"quantity_unit"} if row.get("floor_id") == "ground-floor" else set())}
            for item in row.get("items", []) if not item.get("cancelled")]
    elif kind == "order":
        data.update({key: row[key] for key in ("overall_status", "total_products", "total_boxes", "total_value") if row.get(key) is not None})
    elif kind == "walkin":
        data.update({key: row[key] for key in ("interested_products", "next_followup_at") if row.get(key)})
    elif kind == "followup":
        data.update({key: row[key] for key in ("due_at", "snoozed_until", "followup_date", "next_followup_at", "notebook_status", "next_action") if row.get(key)})
    elif kind == "furniture":
        data.update({key: row[key] for key in ("total_payable_rmb", "balance_rmb") if row.get(key) is not None})
    reference = (row.get("lead") or {}) if kind == "kitchen" and not row.get("referrer_id") else row
    for field in ("referrer_name", "referrer_company"):
        value = reference.get(field)
        if value:
            data[field] = value
    return data


class CustomerSearchService:
    def __init__(self, database):
        self.db = database

    async def intake_candidates(self, user, name, phone):
        name, phone = name.strip(), normalized_phone(phone)
        clauses = []
        if len(name) >= 3:
            clauses.append({"name": {"$regex": f"^{re.escape(name)}$", "$options": "i"}})
        if phone:
            suffix = r"[^0-9]*".join(phone) + r"[^0-9]*$"
            clauses.extend({field: {"$regex": suffix}} for field in ("phone", "alternate_phone"))
        if not clauses:
            return []
        scopes = [(floor, actor) for kind, floor, actor in await self.scopes(user) if kind == "customer"]
        batches = await asyncio.gather(*(self.rows("customer", floor, actor, {"$or": clauses}, summary_only=True)
                                         for floor, actor in scopes))
        rows = [summary("customer", row) for batch in batches for row in batch]
        identities = await canonical_customer_ids(self.db, (row["id"] for row in rows))
        grouped = {}
        for row in sorted(rows, key=lambda row: (row["floor_id"] != user.active_floor_id, row["name"].casefold(), row["id"])):
            grouped.setdefault(identities[row["id"]], row)
        return list(grouped.values())[:20]

    async def scopes(self, user):
        account = account_scope(user)
        floors = accessible_floor_ids(account)
        if floors is None:
            floors = [row["id"] for row in await self.db.floors.find({"active": {"$ne": False}}, {"_id": 0, "id": 1}).limit(100).to_list(100)]
        deleted_ids = []
        if kitchen_access.KITCHEN_FLOOR in floors:
            deleted = await self.db.customers.find({"floor_id": kitchen_access.KITCHEN_FLOOR,
                "$or": [{"deleted_at": {"$exists": True, "$nin": [None, ""]}}, {"is_deleted": True}]}, {"_id": 0, "id": 1}).limit(10001).to_list(10001)
            if len(deleted) > 10000:
                raise HTTPException(422, "Archived customer scope exceeds the search bound")
            deleted_ids = [row["id"] for row in deleted]
        async def permit(kind, floor):
            if (kind == "kitchen" and floor != kitchen_access.KITCHEN_FLOOR
                    or kind == "furniture" and floor != "third-floor"
                    or kind == "order" and floor != "ground-floor"):
                return None
            actor = account_scope(account, floor)
            object.__setattr__(actor, "_customer_search_deleted_ids", deleted_ids if floor == kitchen_access.KITCHEN_FLOOR else [])
            try:
                await authorize_staff_resource(actor, method="GET", path=SOURCES[kind][1], floor_id=floor)
                if kind == "kitchen":
                    if os.environ.get("FORGE_KITCHEN_OWNER_ONLY", "false").lower() == "true" and actor.role != "owner" and not actor.custom_access:
                        return None
                    await kitchen_access.require_capability(self.db, actor, "view")
            except HTTPException as exc:
                if exc.status_code in (403, 404):
                    return None
                raise
            return kind, floor, actor
        result = await asyncio.gather(*(permit(kind, floor) for floor in floors for kind in SOURCES))
        return [scope for scope in result if scope is not None]

    async def rows(self, kind, floor, actor, extra, cap=MAX_ROWS, *, summary_only=False):
        collection = SOURCES[kind][0]
        query = {"floor_id": floor, "is_deleted": {"$ne": True}, "deleted_at": {"$in": [None, ""]}, **extra}
        if kind == "customer":
            query.update(VISIBLE_CUSTOMER)
        if kind == "followup":
            query = {"$and": [query, {"category": {"$nin": sorted(POST_ORDER_CATEGORIES)},
                "rule_type": {"$nin": sorted(POST_ORDER_RULES)}, "purchase_id": {"$in": [None, ""]}}]}
        deleted_ids = getattr(actor, "_customer_search_deleted_ids", [])
        if deleted_ids and kind != "customer":
            query = {"$and": [query, {"customer_id": {"$nin": deleted_ids}}]}
        if kind == "kitchen":
            query = {"$and": [query, kitchen_access.scope_query(actor, {})]}
        if kind == "furniture":
            query.update({"is_archived": {"$ne": True}, "archived_at": {"$in": [None, ""]}})
        projection = {"_id": 0, **{field: 1 for field in ("id", "floor_id", "customer_id", "customer", "name", "customer_name", "customer_name_snapshot", "phone", "customer_phone", "phone_snapshot", "project_reference", "reference", "number", "stage", "status", "updated_at", "doc_type")}} if summary_only else {"_id": 0}
        result = await getattr(self.db, collection).find(query, projection).max_time_ms(5000).sort([("updated_at", -1), ("id", 1)]).limit(cap + 1).to_list(cap + 1)
        if len(result) > cap:
            raise HTTPException(422, "Too many matching records. Refine the customer search.")
        return result

    async def search(self, user, term, page=1, limit=20):
        term = term.strip()
        if not term:
            return {"rows": [], "total": 0, "page": page, "limit": limit}
        scopes = await self.scopes(user)
        floors = sorted({floor for _, floor, _ in scopes})
        partners = []
        if floors:
            partners = await self.db.referrers.find(
                {"$and": [referrer_query({"floor_id": {"$in": floors}}),
                          search_clause(term, ("name", "company"), ())]},
                {"_id": 0, "id": 1, "floor_id": 1, "shared_across_floors": 1, "excluded_floor_ids": 1},
            ).max_time_ms(5000).limit(MAX_ROWS + 1).to_list(MAX_ROWS + 1)
            if len(partners) > MAX_ROWS:
                raise HTTPException(422, "Too many matching references. Refine the customer search.")
        partners_by_floor = {
            floor: [partner["id"] for partner in partners if referrer_visible_on_floor(partner, floor)]
            for floor in floors
        }

        async def matching_rows(kind, floor, actor):
            clause = search_clause(term, SOURCES[kind][2], SOURCES[kind][3])
            partners = partners_by_floor[floor]
            if partners and kind != "order":
                clause["$or"].append({"referrer_id": {"$in": partners}})
                if kind == "kitchen":
                    clause["$or"].append({"lead.referrer_id": {"$in": partners}})
            if kind == "kitchen":
                # Kitchen's customer contact snapshot can predate an explicit
                # customer edit. Search/hydrate the canonical contact while the
                # project query still enforces its current-stage grant.
                contacts = await self.rows("customer", floor, actor,
                    search_clause(term, ("name",), ("phone",)), summary_only=True)
                if contacts:
                    clause = {"$or": [clause, {"customer_id": {"$in": [row["id"] for row in contacts]}}]}
            found = await self.rows(kind, floor, actor, clause, summary_only=True)
            if kind == "kitchen" and found:
                contacts = await self.rows("customer", floor, actor,
                    {"id": {"$in": list({row["customer_id"] for row in found})}}, summary_only=True)
                by_id = {row["id"]: row for row in contacts}
                found = [{**row, "customer": by_id.get(row["customer_id"], row.get("customer", {}))} for row in found]
            return found
        batches = await asyncio.gather(*(matching_rows(kind, floor, actor) for kind, floor, actor in scopes))
        rows = [summary(kind, row) for (kind, _, _), batch in zip(scopes, batches) for row in batch]
        priority = {"kitchen": 0, "order": 1, "quotation": 2, "furniture": 3, "walkin": 4, "followup": 5, "customer": 6}
        identities = await canonical_customer_ids(self.db, (row.get("customer_id") for row in rows))
        grouped = defaultdict(list)
        for row in sorted(rows, key=lambda row: (priority[row["kind"]], row["id"])):
            customer_id = identities.get(row.get("customer_id"))
            key = ("customer", customer_id) if customer_id else (row["kind"], row["floor_id"], row["id"])
            grouped[key].append(row)
        rows = [{**matches[0], "floor_ids": sorted({row["floor_id"] for row in matches})} for matches in grouped.values()]
        rows.sort(key=lambda row: (row["name"].casefold(), row["floor_id"], row["kind"], row["id"]))
        return {"rows": rows[(page - 1) * limit:page * limit], "total": len(rows), "page": page, "limit": limit}

    async def profile(self, user, kind, identity, floor):
        scopes = await self.scopes(user)
        actor = next((actor for candidate, scope, actor in scopes if candidate == kind and scope == floor), None)
        if actor is None:
            raise HTTPException(404, "Customer record is unavailable")
        rows = await self.rows(kind, floor, actor, {"id": identity}, cap=1)
        if not rows:
            raise HTTPException(404, "Customer record is unavailable")
        source = rows[0]
        customer_id = source.get("customer_id") or (identity if kind == "customer" else None)
        linked = [(kind, source, actor)]
        canonical = None
        if customer_id:
            canonical, identities = await linked_customer_scope(self.db, customer_id)
            batches = await asyncio.gather(*(self.rows(candidate, scope, source_actor,
                {"id": {"$in": identities}} if candidate == "customer" else {"customer_id": {"$in": identities}})
                for candidate, scope, source_actor in scopes))
            for (candidate, _, source_actor), batch in zip(scopes, batches):
                linked.extend((candidate, row, source_actor) for row in batch if candidate != kind or row["id"] != identity)

        # Order → quotation is the persisted Ground relationship. Even a completed
        # order supersedes its quote; do not resurrect it as an active quotation.
        ordered_quotes = {row.get("quotation_id") for candidate, row, _ in linked if candidate == "order"}
        tile_orders = [row for candidate, row, _ in linked if candidate == "order"]
        completed_orders = set()
        if tile_orders:
            # Use the Completed register's quantity contract. Parent status can
            # lag the last partial dispatch and is not completion evidence.
            from routes.tile_orders import _is_fully_dispatched
            order_ids = [row["id"] for row in tile_orders]
            order_scope = {"floor_id": "ground-floor", "customer_order_id": {"$in": order_ids}, "is_deleted": {"$ne": True}}
            pos, dispatches = await asyncio.gather(*(
                getattr(self.db, collection).find(order_scope, {"_id": 0}).max_time_ms(5000).limit(MAX_ROWS + 1).to_list(MAX_ROWS + 1)
                for collection in ("purchase_orders", "dispatches")))
            if len(pos) > MAX_ROWS or len(dispatches) > MAX_ROWS:
                raise HTTPException(422, "Too many fulfillment records. Open the order directly.")
            completed_orders = {identity for identity in order_ids if _is_fully_dispatched(
                [po for po in pos if po.get("customer_order_id") == identity],
                [dispatch for dispatch in dispatches if dispatch.get("customer_order_id") == identity])}
        # Sanitary fulfillment shares the existing authoritative quantity/stage
        # rules. A latest edited quotation or PO status cannot prove completion.
        sanitary_orders = {row["id"] for candidate, row, _ in linked
            if candidate == "quotation" and row.get("floor_id") == "first-floor" and row.get("status") == "ordered"}
        completed_quotes = set()
        if sanitary_orders:
            purchases = await self.db.purchase_orders.find({"floor_id": "first-floor", "quotation_id": {"$in": sorted(sanitary_orders)},
                "status": {"$ne": "cancelled"}}, {"_id": 0}).max_time_ms(5000).limit(MAX_ROWS + 1).to_list(MAX_ROWS + 1)
            if len(purchases) > MAX_ROWS:
                raise HTTPException(422, "Too many order records. Open the order directly.")
            by_quote = {}
            for purchase in purchases:
                active = [item for item in purchase.get("items", []) if not item.get("cancelled") and active_quantity(item) > 0]
                by_quote.setdefault(purchase["quotation_id"], []).extend(normalized_stage(item, purchase) == "dispatched" for item in active)
            completed_quotes = {quote for quote, states in by_quote.items() if states and all(states)}

        kitchen_customer_ids = {row.get("customer_id") for candidate, row, _ in linked if candidate == "kitchen"}
        # Shared pre-project leads are not separate Kitchen workflows. Their
        # old stage must not appear beside (or resurrect) a project aggregate.
        if customer_id and any(scope == kitchen_access.KITCHEN_FLOOR for _, scope, _ in scopes):
            kitchen_links = await self.db.kitchen_projects.find({"floor_id": kitchen_access.KITCHEN_FLOOR,
                "customer_id": {"$in": identities}, "deleted_at": {"$in": [None, ""]}, "is_deleted": {"$ne": True}},
                {"_id": 0, "customer_id": 1}).max_time_ms(5000).limit(MAX_ROWS + 1).to_list(MAX_ROWS + 1)
            if len(kitchen_links) > MAX_ROWS:
                raise HTTPException(422, "Too many project records. Open the Kitchen workspace.")
            kitchen_customer_ids.update(row["customer_id"] for row in kitchen_links)
        candidates = []
        for candidate, row, source_actor in linked:
            if candidate == "order" and row["id"] in completed_orders:
                continue
            if candidate != "kitchen" and row.get("floor_id") == kitchen_access.KITCHEN_FLOOR and row.get("customer_id") in kitchen_customer_ids:
                continue
            if candidate == "quotation" and (row["id"] in ordered_quotes or row["id"] in completed_quotes):
                continue
            stage = current_stage(candidate, row)
            if stage:
                candidates.append((candidate, row, source_actor, stage))
        # Kitchen stage belongs to each persisted project. Catalog floors have
        # one pipeline: actual Order, then Quotation, Selection, Lead. Retain all
        # independent records at that stage rather than guessing by timestamp.
        rank = {"order": 4, "quotation": 3, "selection": 2, "lead": 1}
        highest = {}
        for candidate, row, _, stage in candidates:
            if candidate not in {"kitchen", "followup"}:
                highest[row["floor_id"]] = max(highest.get(row["floor_id"], 0), rank.get(stage, 0))
        candidates = [entry for entry in candidates if entry[0] in {"kitchen", "followup"} or rank.get(entry[3], 0) == highest[entry[1]["floor_id"]]]

        quotes = {(row["floor_id"], row["id"]): row for candidate, row, _ in linked if candidate == "quotation"}
        await hydrate_referrers(self.db, [row for candidate, row, _ in linked if candidate != "kitchen"])

        async def record(source_kind, row, source_actor, stage):
            # Reuse Kitchen's own canonical-contact and stage/financial redaction.
            value = await KitchenProjectService(self.db).get(source_actor, row["id"]) if source_kind == "kitchen" else row
            if source_kind == "order" and not value.get("referrer_id"):
                quote = quotes.get((row["floor_id"], row.get("quotation_id")), {})
                value = {**value, **{key: quote[key] for key in ("referrer_name", "referrer_company") if key in quote}}
            contact_row = {**row, "customer": value.get("customer", row.get("customer", {}))} if source_kind == "kitchen" else row
            source_summary = {**summary(source_kind, contact_row), "stage": stage}
            if source_kind == "kitchen":
                source_summary["status"] = row.get("status") or current_status({"design_versions": [], "quotation_versions": [], "orders": [], **row})
            return {"kind": source_kind, "summary": source_summary, "data": current_data(source_kind, value, stage)}
        records = await asyncio.gather(*(record(*entry) for entry in candidates))
        contacts = [row for candidate, row, _ in linked if candidate == "customer"]
        contact = next((row for row in contacts if row["id"] == canonical), None) or next((row for row in contacts if row["id"] == customer_id), None)
        customer = summary("customer", contact) if contact else summary(kind, source)
        if contact and contact.get("referrer_name"):
            customer["referrer_name"] = contact["referrer_name"]
        if not contact and kind == "kitchen":
            project_record = next((record for record in records if record["kind"] == kind and record["summary"]["id"] == identity), None)
            if project_record:
                customer = project_record["summary"]
        workflows = []
        for scope in sorted({record["summary"]["floor_id"] for record in records}):
            department = [record for record in records if record["summary"]["floor_id"] == scope]
            workflows.append({"floor_id": scope, "records": department})
        active = {(record["kind"], record["summary"]["floor_id"], record["summary"]["id"]) for record in records}
        authorized_history = []
        for candidate, row, _ in linked:
            if candidate == "customer" or (candidate, row["floor_id"], row["id"]) in active:
                continue
            if (candidate != "kitchen" and row["floor_id"] == kitchen_access.KITCHEN_FLOOR
                    and row.get("customer_id") in kitchen_customer_ids):
                continue
            historical_stage = row.get("stage") if candidate == "kitchen" else current_stage(candidate, row)
            authorized_history.append({"kind": candidate, "summary": {
                **summary(candidate, row), "stage": historical_stage,
            }, "data": {}})
        departments = sorted({row["floor_id"] for candidate, row, _ in linked
                              if candidate == "customer" or row["floor_id"] != kitchen_access.KITCHEN_FLOOR
                              or candidate == "kitchen" or row.get("customer_id") not in kitchen_customer_ids})
        payments = await self.payment_summary(user, linked)
        return {"customer": customer, "records": records, "workflows": workflows,
                "departments": departments, "history": authorized_history, "payments": payments}

    async def payment_summary(self, user, linked):
        checks = defaultdict(list)
        for kind, row, _ in linked:
            if kind == "quotation" and row.get("status") == "ordered" and not row.get("customer_outcome"):
                checks[row["floor_id"]].append(row)
        results = []
        for floor, orders in checks.items():
            actor = account_scope(user, floor)
            resources, _ = await access_for(self.db, actor, floor)
            if "payments" not in resources:
                continue
            try:
                await authorize_staff_resource(actor, method="GET", path="/api/payments/orders", floor_id=floor)
            except HTTPException as error:
                if error.status_code in {403, 404}:
                    continue
                raise
            from decimal import Decimal
            from services.payment_totals import completed_payment_totals, recorded_collection_total
            balances = await completed_payment_totals(self.db, [row["id"] for row in orders], floor_id=floor, include_cash=True)
            for row in orders:
                total = recorded_collection_total(row)
                paid = balances.get(row["id"], {})
                recorded = Decimal(str(paid.get("total", 0)))
                outstanding = float(max(Decimal(0), total - recorded)) if total is not None and not paid.get("invalid_count") else None
                if outstanding is None or outstanding > 0:
                    results.append({"id": row["id"], "floor_id": floor, "number": display_reference(row.get("number")),
                                    "outstanding": outstanding, "currency": "INR"})
        return results
