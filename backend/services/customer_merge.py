"""Explicit customer merges. Preserve documents and update only reviewed identity links."""
import asyncio
import hmac
import json
from collections import defaultdict
from hashlib import sha256

from fastapi import HTTPException
from pymongo.read_concern import ReadConcern
from pymongo.write_concern import WriteConcern

from models import now_iso
from services.canonical_customers import LIVE_CUSTOMER, canonical_mapping, identity_documents
from services.customer_delete_access import require_customer_merge
from services.floor_data_reset import VISIBLE_CUSTOMER
from settings import settings

# The exact operational foreign keys. Customer names, document snapshots, keys
# derived from existing commands and financial values remain historical.
LINKS = {name: ("customer_id",) for name in (
    "quotations", "customer_orders", "furniture_quotations", "payments", "followups",
    "walkins", "ready_batches", "dispatches", "chalans", "material_movements",
    "quotation_shares", "activity_events", "notifications",
)}
LINKS.update({
    "kitchen_projects": ("customer_id", "customer.id"),
    "purchase_orders": ("customer_id", "items.customer_id", "items.borrowed_from_customer_id",
                        "items.transferred_from_customer_id", "items.customer_loan_history.source_customer_id",
                        "items.customer_loan_history.destination_customer_id"),
    "purchase_shortages": ("customer_id", "transferred_to_customer_id"),
    "godown_stock": ("source_customer_id", "allocations.customer_id"),
    "godown_customer_transfers": ("source_customer_id", "destination_customer_id", "recipient_customer_id"),
    "followup_saved_views": ("filters.customer_id",),
    "event_outbox": ("payload.customer_id",),
})
PREVIEW_FIELDS = ("id", "name", "phone", "address", "city", "property_name", "referrer_name", "referrer_company",
                  "floor_id", "portal_enabled")
ADOPT_FIELDS = ("phone", "address", "property_name", "city")
MAX_ROWS = 2500


def link_paths(value, path, identity):
    """Resolve indexed paths so one update won't touch unrelated array entries."""
    if not path:
        if value == identity:
            yield ()
    elif isinstance(value, list):
        for index, item in enumerate(value):
            for suffix in link_paths(item, path, identity):
                yield (str(index), *suffix)
    elif isinstance(value, dict) and path[0] in value:
        for suffix in link_paths(value[path[0]], path[1:], identity):
            yield (path[0], *suffix)


def token_for(actor, keep, duplicate, profiles, memberships, retain_values, plan):
    packed = json.dumps([actor.id, actor.active_floor_id, keep, duplicate, profiles, memberships, retain_values, plan],
                        default=str, sort_keys=True, separators=(",", ":")).encode()
    return hmac.new(settings.jwt_secret.encode(), packed, sha256).hexdigest()


async def plan_merge(database, actor, keep, duplicate, *, session=None):
    if duplicate == keep:
        raise HTTPException(422, "Select two different customers.")
    floor = actor.active_floor_id
    scope = {"floor_id": floor, **LIVE_CUSTOMER, **VISIBLE_CUSTOMER}
    profiles = {}
    memberships = {}
    for identity in (keep, duplicate):
        row = await database.customers.find_one({"id": identity, **scope}, {"password_hash": 0}, session=session)
        if not row:
            raise HTTPException(404, "Both profiles must be active on the selected department.")
        profiles[identity] = row
    if actor.role != "owner" and any(row.get("portal_enabled") for row in profiles.values()):
        raise HTTPException(403, "The owner must review a merge involving customer portal access.")

    documents, decisions = await identity_documents(database, [keep, duplicate], session=session)
    mapping = canonical_mapping(documents, decisions)
    groups = {identity: {member for member, canonical in mapping.items()
                        if canonical == mapping.get(identity)} | {identity} for identity in (keep, duplicate)}
    joined = groups[keep] | groups[duplicate]
    if any(item["decision"] == "distinct" and set(item["customer_ids"]) <= joined for item in decisions):
        raise HTTPException(409, "An identity review marked these profiles as distinct. Ask the owner to review that decision.")
    known_floors = await database.customers.find({"id": {"$in": sorted(joined)}, **LIVE_CUSTOMER, **VISIBLE_CUSTOMER},
        {"_id": 0, "id": 1, "floor_id": 1}, session=session).to_list(len(joined) + 1)
    for identity, group in groups.items():
        memberships[identity] = sorted({str(row["floor_id"]) for row in known_floors if row["id"] in group and row.get("floor_id")})

    if floor == "second-floor":
        from auth import authorize_staff_resource
        from services import kitchen_access
        from services.customer_search import account_scope
        kitchen_actor = account_scope(actor, floor)
        await authorize_staff_resource(kitchen_actor, method="GET", path="/api/kitchen-projects", floor_id=floor)
        await kitchen_access.require_capability(database, kitchen_actor, "view")

    plan = {}
    by_identity = {keep: defaultdict(list), duplicate: defaultdict(list)}
    scanned = 0
    async def read(collection, fields):
        selectors = [{key: {"$in": [keep, duplicate]}} for key in fields]
        return await database[collection].find({"$or": selectors}, session=session).limit(MAX_ROWS + 1).to_list(MAX_ROWS + 1)

    # Preview can overlap network reads. Motor sessions must be sequential.
    preview_rows = dict(zip(LINKS, await asyncio.gather(*(read(collection, fields)
        for collection, fields in LINKS.items())))) if session is None else None
    for collection, fields in LINKS.items():
        found = preview_rows[collection] if preview_rows is not None else await read(collection, fields)
        scanned += len(found)
        if scanned > MAX_ROWS:
            raise HTTPException(409, "This customer has too many records for one merge. Contact support.")
        for row in sorted(found, key=lambda item: str(item["_id"])):
            row_floor = row.get("floor_id") or (row.get("payload") or {}).get("floor_id")
            if row_floor not in (None, floor):
                # Never change another department's direct records. A retained
                # floor profile from the identity graph remains independently usable.
                raise HTTPException(409, "A record uses this profile directly on another department. Ask the owner to review the link.")
            if floor == "second-floor" and collection == "kitchen_projects" and not (
                    row.get("deleted_at") or row.get("is_deleted") or kitchen_access.project_visible(row, kitchen_actor, {})):
                raise HTTPException(403, "Merge requires access to every affected Kitchen stage.")
            for identity in (keep, duplicate):
                paths = tuple(".".join(path) for field in fields for path in link_paths(row, field.split("."), identity))
                if not paths:
                    continue
                kind = collection
                reference = row.get("doc_number") or row.get("quotation_number") or row.get("number")
                if collection == "kitchen_projects":
                    reference = row.get("project_reference") or row.get("reference")
                by_identity[identity][kind].append({"id": row.get("id"), "reference": reference,
                                                     "status": row.get("stage") or row.get("status")})
                # Keep the precise field paths and revision in the confirmation
                # snapshot and receipt. No document, amount, or attachment is moved.
                if identity == duplicate:
                    plan.setdefault(collection, []).append({"_id": row["_id"], "paths": paths,
                        "updated_at": row.get("updated_at"), "version": row.get("version"),
                        "revision": row.get("revision")})

    fields_to_fill = {}
    retained, removed = profiles[keep], profiles[duplicate]
    for key in ADOPT_FIELDS:
        if not retained.get(key) and removed.get(key):
            fields_to_fill[key] = removed[key]
    if not retained.get("referrer_id") and not retained.get("referrer_name") and removed.get("referrer_name"):
        fields_to_fill.update({key: removed[key] for key in ("referrer_id", "referrer_name", "referrer_type", "referrer_company") if key in removed})
    for key in ("borrowed_stock_transfer_ids", "lent_stock_transfer_ids"):
        ids = list(dict.fromkeys([*(retained.get(key) or []), *(removed.get(key) or [])]))
        if ids != (retained.get(key) or []):
            fields_to_fill[key] = ids
    token = token_for(actor, keep, duplicate, profiles, memberships, fields_to_fill, {"changes": plan, "records": by_identity})
    summary = [
        {**{key: profile.get(key) for key in PREVIEW_FIELDS},
         "associated_floors": memberships[identity],
         "records": {key: {"count": len(rows), "examples": rows[:4]} for key, rows in by_identity[identity].items()}}
        for identity, profile in profiles.items()
    ]
    return token, summary, fields_to_fill, profiles, plan


async def preview_merge(database, actor, keep, duplicate):
    await require_customer_merge(database, actor, actor.active_floor_id)
    token, profiles, fields, _, _ = await plan_merge(database, actor, keep, duplicate)
    return {"keep_id": keep, "duplicate_id": duplicate, "profiles": profiles, "confirmation": token,
            "adopted_fields": {key: value for key, value in fields.items() if key in PREVIEW_FIELDS}}


async def merge(database, actor, keep, duplicate, confirmation):
    receipt_id = f"customer-merge:{duplicate}"

    async def commit(session):
        await require_customer_merge(database, actor, actor.active_floor_id)
        previous = await database.settings.find_one({"_id": receipt_id}, session=session)
        if previous:
            if (previous["retained_id"] == keep and previous["actor_id"] == actor.id
                    and previous["floor_id"] == actor.active_floor_id
                    and hmac.compare_digest(previous["confirmation"], confirmation)):
                return {"ok": True, "retained_id": keep, "duplicate_id": duplicate, "already_merged": True}
            raise HTTPException(409, "This merge changed. Reopen the customer before trying again.")
        token, _, profile_patch, profiles, plan = await plan_merge(database, actor, keep, duplicate, session=session)
        if not hmac.compare_digest(token, confirmation):
            raise HTTPException(409, "Customer data changed. Review both profiles again.")
        at = now_iso()
        for collection, records in plan.items():
            for record in records:
                query = {"_id": record["_id"], **dict.fromkeys(record["paths"], duplicate)}
                update = {"$set": dict.fromkeys(record["paths"], keep)}
                # Invalidate editors holding a version from before the link moved.
                if collection in {"quotations", "kitchen_projects", "furniture_quotations"}:
                    update["$set"]["updated_at"] = at
                    version = "version" if collection == "kitchen_projects" else "revision"
                    if isinstance(record.get(version), int):
                        update["$inc"] = {version: 1}
                result = await database[collection].update_one(query, update, session=session)
                if result.matched_count != 1:
                    raise HTTPException(409, "A linked record changed. Review both profiles again.")
        await database.customers.update_one({"_id": profiles[keep]["_id"]}, {"$set": {**profile_patch, "updated_at": at}}, session=session)
        await database.customers.update_one({"_id": profiles[duplicate]["_id"]}, {"$set": {
            "deleted_at": at, "is_deleted": True, "portal_enabled": False, "merged_into_customer_id": keep,
            "merged_by": actor.id, "updated_at": at,
        }}, session=session)
        await database.user_sessions.update_many({"user_id": duplicate, "user_type": "customer"},
            {"$set": {"revoked": True}}, session=session)
        await database.download_tokens.update_many({"user_id": duplicate, "kind": "customer"},
            {"$set": {"used": True}}, session=session)
        await database.settings.insert_one({"_id": receipt_id, "kind": "customer_merge_receipt", "actor_id": actor.id,
            "floor_id": actor.active_floor_id, "retained_id": keep, "duplicate_id": duplicate, "confirmation": confirmation,
            "at": at, "prior_retained": {key: profiles[keep].get(key) for key in profile_patch},
            "removed_portal_was_enabled": bool(profiles[duplicate].get("portal_enabled")), "moved_links": plan}, session=session)
        return {"ok": True, "retained_id": keep, "duplicate_id": duplicate}
    async with await database.client.start_session() as session:
        return await session.with_transaction(commit, read_concern=ReadConcern("snapshot"), write_concern=WriteConcern("majority"))
