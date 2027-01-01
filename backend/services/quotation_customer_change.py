"""Copy a quotation's commercial snapshot or change its customer atomically."""
from datetime import datetime, timezone
from hashlib import sha256
import re
from typing import Annotated, Literal
from uuid import NAMESPACE_URL, uuid4, uuid5

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator
from pymongo.errors import DuplicateKeyError

from models import CustomerPublic, Quotation, now_iso
from services.canonical_customers import (
    LIVE_CUSTOMER, authorize_customer_floor_reuse, normalized_name, normalized_phone, reuse_customer_for_floor,
)
from services.floor_data_reset import QUOTE_REFERENCE_FIELDS, VISIBLE_CUSTOMER
from services.quotation_shares import whatsapp_phone
from services.sequence import next_number

SANITARY_FLOOR = "first-floor"
EDITABLE_STATUSES = {"draft", "pending_approval", "sent"}
LIVE_QUOTATION = {
    "floor_id": SANITARY_FLOOR, "doc_type": {"$in": ["standard", None]},
    "is_deleted": {"$ne": True}, "deleted_at": None,
}
LIVE_SANITARY_CUSTOMER = {"floor_id": SANITARY_FLOOR, **LIVE_CUSTOMER, **VISIBLE_CUSTOMER}

COPY_FIELDS = (
    "project_name", "reference_source", "attended_by", "prepared_by",
    "rooms", "collapsed_rooms", "ui_state", "notes", "valid_until", "project_discount_pct",
    "category_discounts", "room_discounts", "subtotal", "discount_total", "grand_total",
)


class NewQuotationCustomer(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
    address: Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)] | None = None


class ChangeQuotationCustomer(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["replace", "copy"]
    customer_id: str | None = Field(default=None, min_length=1, max_length=128)
    customer_floor_id: str | None = Field(default=None, min_length=1, max_length=128)
    new_customer: NewQuotationCustomer | None = None
    phone_mode: Literal["keep", "different"]
    phone: Annotated[str, StringConstraints(strip_whitespace=True, max_length=48)] | None = None
    expected_updated_at: str = Field(max_length=100)
    request_key: str = Field(min_length=1, max_length=100)

    @model_validator(mode="after")
    def validate_target(self):
        if bool(self.customer_id) == bool(self.new_customer):
            raise ValueError("Choose one existing customer or enter a new customer")
        if self.customer_floor_id and not self.customer_id:
            raise ValueError("Select an existing customer to specify their department")
        if self.phone_mode == "different" and not whatsapp_phone(self.phone):
            raise ValueError("Enter a valid mobile number")
        if self.phone_mode == "keep" and self.phone is not None:
            raise ValueError("Enter a mobile number only when changing the number")
        return self


def _copy_lines(items):
    ids = {item["id"]: str(uuid4()) for item in items if item.get("id")}
    result = []
    for item in items:
        # A fresh quote has no stock reservations or previous customer's
        # fulfillment provenance. Keep all commercial fields verbatim.
        line = {key: value for key, value in item.items() if not key.startswith("godown_")}
        line["id"] = ids.get(item.get("id")) or str(uuid4())
        if item.get("included_for_line_id"):
            line["included_for_line_id"] = ids.get(item["included_for_line_id"])
        result.append(line)
    return result


async def _require_replaceable(database, source, session):
    if (source.get("status", "draft") not in EDITABLE_STATUSES or source.get("customer_outcome")
            or source.get("ordered_at") or source.get("source") == "transfer"
            or source.get("payment_extra_history") or any(
                line.get("godown_stock_id") or line.get("godown_allocation_id")
                for line in source.get("items", [])
            )):
        raise HTTPException(409, "This quotation cannot be reassigned. Create a new copy instead.")
    for name, fields in QUOTE_REFERENCE_FIELDS.items():
        query = {"$or": [{field: source["id"]} for field in fields]}
        if name == "event_outbox":
            query["event_type"] = "OrderPlaced"
        if await database[name].find_one(query, {"_id": 1}, session=session):
            raise HTTPException(409, "This quotation is linked to orders, payments or stock. Create a new copy instead.")


async def _replace(database, source, customer_patch, stamp, session):
    patch = {**customer_patch, "updated_at": stamp, "customer_reassigned_at": stamp}
    if source.get("status") == "sent" or source.get("sent_at"):
        # The previous delivery and reminder remain in history. The new
        # customer has not received this quotation yet.
        patch.update(status="draft", sent_at=None, sent_by=None, sent_by_name=None,
                     first_followup_due_date=None, first_followup_interval_days=None)
    selector = {"id": source["id"], **LIVE_QUOTATION, "customer_id": source["customer_id"],
                "updated_at": source.get("updated_at")}
    result = await database.quotations.update_one(selector, {"$set": patch}, session=session)
    if result.matched_count != 1:
        raise HTTPException(409, "This quotation changed. Reopen it before changing its customer.")

    # Past customer contacts and staff PDF archives stay with their original
    # customer. Close the old active work so it cannot claim the new quote.
    await database.followups.update_many({
        "floor_id": SANITARY_FLOOR, "quotation_id": source["id"], "customer_id": source["customer_id"],
        "status": {"$in": ["open", "snoozed"]},
    }, {"$set": {"updated_at": stamp, "status": "done", "completed_at": stamp, "snoozed_until": None,
                   "auto_resolved": True, "resolution_note": "Quotation reassigned to a different customer."},
        "$unset": {"quotation_id": "", "quotation_number": ""}}, session=session)
    # Revocation prevents a previously shared PDF from becoming accessible
    # again if someone later assigns the quote back to its original customer.
    await database.quotation_shares.update_many({
        "floor_id": SANITARY_FLOOR, "quotation_id": source["id"], "kind": {"$ne": "sanitary_staff_pdf"},
    }, {"$set": {"revoked": True}}, session=session)
    return {**source, **patch}


async def change_quotation_customer(database, client, quotation_id, body, user):
    source_floor = body.customer_floor_id or SANITARY_FLOOR
    cross_floor = source_floor != SANITARY_FLOOR
    receipt_id = "quotation-customer-change:" + str(uuid5(
        NAMESPACE_URL, f"{user.id}:{quotation_id}:{body.request_key}",
    ))
    receipt_exclusions = {"request_key"} if cross_floor else {"request_key", "customer_floor_id"}
    fingerprint = sha256(body.model_dump_json(exclude=receipt_exclusions).encode()).hexdigest()

    async def replay(session=None):
        receipt = await database.settings.find_one({"_id": receipt_id}, session=session)
        if not receipt:
            return None
        if receipt["fingerprint"] != fingerprint:
            raise HTTPException(409, "This request was already used with different details.")
        if cross_floor:
            await authorize_customer_floor_reuse(user, source_floor, SANITARY_FLOOR)
        result = await database.quotations.find_one({
            **LIVE_QUOTATION, "id": receipt["result_id"], "customer_id": receipt["customer_id"],
        }, {"_id": 0}, session=session)
        if not result:
            raise HTTPException(409, "The quotation from this request was removed or reassigned.")
        return Quotation(**result), False

    number = None

    async def operation(session):
        nonlocal number
        if previous := await replay(session):
            return previous
        source = await database.quotations.find_one(
            {"id": quotation_id, **LIVE_QUOTATION}, {"_id": 0}, session=session,
        )
        if not source:
            raise HTTPException(404, "Quotation not found")
        if body.expected_updated_at != (source.get("updated_at") or ""):
            raise HTTPException(409, "This quotation changed. Reopen it before changing its customer.")
        if body.action == "replace":
            await _require_replaceable(database, source, session)

        original_phone = source.get("phone_snapshot")
        if original_phone is None:
            profile = await database.customers.find_one(
                {"id": source["customer_id"], **LIVE_SANITARY_CUSTOMER}, {"phone": 1}, session=session,
            )
            original_phone = (profile or {}).get("phone")
        if body.phone_mode == "different" and whatsapp_phone(body.phone) == whatsapp_phone(original_phone):
            raise HTTPException(422, "Choose Keep existing mobile number or enter a different number.")
        phone = body.phone if body.phone_mode == "different" else original_phone

        if body.new_customer:
            normalized = normalized_phone(phone)
            if normalized:
                name = r"\s+".join(re.escape(word) for word in body.new_customer.name.split())
                matches = database.customers.find({
                    **LIVE_SANITARY_CUSTOMER, "name": {"$regex": rf"^\s*{name}\s*$", "$options": "i"},
                }, {"name": 1, "phone": 1}, session=session)
                async for match in matches:
                    if (normalized_phone(match.get("phone")) == normalized
                            and normalized_name(match["name"]) == normalized_name(body.new_customer.name)):
                        raise HTTPException(409, "A customer already has this name and mobile number. Select their existing profile.")
            customer = CustomerPublic(
                floor_id=SANITARY_FLOOR, name=body.new_customer.name,
                address=body.new_customer.address or None, phone=phone,
            ).model_dump(exclude_none=True)
            await database.customers.insert_one(dict(customer), session=session)
        elif cross_floor:
            customer, _ = await reuse_customer_for_floor(
                database, user, body.customer_id, source_floor, SANITARY_FLOOR, session=session,
            )
        else:
            customer = await database.customers.find_one(
                {"id": body.customer_id, **LIVE_SANITARY_CUSTOMER}, {"_id": 0}, session=session,
            )
            if not customer:
                raise HTTPException(404, "Customer not found")
        if customer["id"] == source["customer_id"]:
            raise HTTPException(422, "Choose a different customer profile.")

        stamp = now_iso()
        customer_patch = {
            "customer_id": customer["id"], "customer_name": customer["name"],
            "phone_snapshot": phone or "", "customer_change_phone": True, "address_snapshot": customer.get("address") or None,
            **{key: customer.get(key) for key in ("referrer_id", "referrer_name", "referrer_type", "referrer_company")},
        }
        if body.action == "replace":
            doc = await _replace(database, source, customer_patch, stamp, session)
        else:
            if number is None:
                prefix = f"FQ-{datetime.now(timezone.utc).year}-"
                number = await next_number("quotation", prefix, collection="quotations")
            doc = {key: source[key] for key in COPY_FIELDS if key in source}
            doc.update(customer_patch)
            doc.update(id=str(uuid4()), number=number, floor_id=SANITARY_FLOOR, doc_type="standard",
                       status="draft", created_at=stamp, updated_at=stamp,
                       created_by=user.id, created_by_name=user.full_name, items=_copy_lines(source.get("items", [])))
            await database.quotations.insert_one(dict(doc), session=session)
        result = Quotation(**doc)
        await database.settings.insert_one({
            "_id": receipt_id, "kind": "quotation_customer_change_receipt", "fingerprint": fingerprint,
            "customer_id": result.customer_id, "result_id": result.id, "floor_id": SANITARY_FLOOR,
        }, session=session)
        return result, True

    for attempt in range(2):
        try:
            async with await client.start_session() as session:
                return await session.with_transaction(operation)
        except DuplicateKeyError as exc:
            if previous := await replay():
                return previous
            if not cross_floor:
                raise
            if attempt:
                raise HTTPException(409, "The customer link changed. Reopen the quotation and try again.") from exc


def portal_revisions(doc):
    revisions = doc.get("revisions") or []
    since = doc.get("customer_reassigned_at")
    if not since:
        return revisions
    # Old snapshots stay available to staff. A new portal customer sees
    # revisions from its own tenure only, including for repeated reassignments.
    return [revision for revision in revisions if (revision.get("created_at") or "") >= since
            and (revision.get("snapshot") or {}).get("customer_id") == doc["customer_id"]]
