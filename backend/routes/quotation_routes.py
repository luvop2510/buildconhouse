from services.followup_engine import reconcile_followups_admitted
"""Quotation Builder API — v2 with multi-level discounts, autosave, duplicate."""
import asyncio
import logging
from math import isfinite
from typing import Annotated, Literal
from datetime import date, datetime, timezone
from urllib.parse import quote
from uuid import UUID, NAMESPACE_URL, uuid4, uuid5

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator
from pymongo import ReturnDocument, UpdateOne
from pymongo.errors import DuplicateKeyError
from starlette.concurrency import run_in_threadpool

from services.referrer_identity import hydrate_referrers, resolve_referrer
from auth import (
    TILES_FLOOR_ID, accessible_floor_ids, authorize_staff_resource, floor_for_write, floor_inherit, floor_query, floor_scope_ids,
    get_current_customer,
    get_current_user, get_floor_scoped_or_404, require_floor_access, require_min_role,
    tiles_floor_query,
)
from db import db
from models import (
    CustomerPublic,
    Quotation, QuotationCreate, QuotationLineItem, QuotationRevision,
    QuotationUpdate, RoomDiscountCfg, TileTransportation, UserPublic, now_iso,
)
from pdf_generator import build_quotation_pdf, quotation_pdf_filename
from pdf_tiles import build_tiles_quotation_pdf, build_tiles_selection_pdf, tiles_pdf_filename
from services.quotation_catalog_prices import price_review, apply_price_choice, line_catalog_snapshot
from services.quotation_ppt import build_product_ppt, presentation_filename
from services.quotation_excel import build_quotation_excel, quotation_excel_filename
from services.tiles_quotation_excel import build_tiles_quotation_excel
from services.quotation_list import list_projection, list_search
from services.quotation_customer_change import (
    SANITARY_FLOOR, ChangeQuotationCustomer, change_quotation_customer, portal_revisions,
)
from services.quotation_media import canonicalize_item_images as _canonicalize_item_images
from services import catalog_service
from services.customer_completion import completed_customer_ids
from services.activity_log import log_event
from services.domain_outbox import (
    EVENT_ORDER_PLACED,
    EVENT_QUOTATION_GENERATED,
    dispatch_event,
    enqueue_after_primary_commit,
)
from services.followup_engine import quotation_send_schedule, reconcile_followups
from services.mutation_admission import AdmissionBusy, admission, admission_busy_response
from services.mutation_scopes import customer_record_scope, quotation_deletion_scope
from services.pricing import _resolve_line_rows, chemical_base_rate, net_amount_list, normalize_tile_line_item, per_line_net_amounts, saved_tile_unit_price, stamp_net_amounts
from services.pagination import normalize_pagination
from services.multi_filters import filter_values
from services.pricing import recalc_quotation_totals as _recalc
from services.sequence import next_number
from services.po_final import _line_changes
from services.tiles_stage import can_move_to_quotation, can_place_order

router = APIRouter(prefix="/quotations", tags=["quotations"])
logger = logging.getLogger("forge.quotations")


@router.get("/staff-names")
async def quotation_staff_names(user: UserPublic = Depends(get_current_user)):
    """Minimal staff directory for document attribution."""
    require_floor_access(TILES_FLOOR_ID, user)
    return await db.users.find(
        {"deleted_at": {"$exists": False}},
        {"_id": 0, "id": 1, "full_name": 1},
    ).sort("full_name", 1).to_list(None)


class QuotationLineMutation(BaseModel):
    """A focused product edit used by the customer/order-management UI.

    The full-quotation PATCH remains supported for the builder's autosave,
    while these commands give customer support an auditable distinction
    between adding, swapping, deleting and cancelling an ordered product.
    """
    item: QuotationLineItem
    reason: str | None = None
    silent: bool = False

    @field_validator("item")
    @classmethod
    def validate_financial_input(cls, value):
        # Focused item commands use the same financial-input boundary as the
        # full builder PATCH, while historical line reads remain compatible.
        return QuotationUpdate(items=[value]).items[0]


class QuotationLineRemoval(BaseModel):
    reason: str | None = None
    silent: bool = False
    expected_updated_at: str | None = Field(default=None, max_length=100)


_pdf_render_slot = asyncio.Semaphore(1)


async def _render_pdf(builder, *args) -> bytes:
    """Bound concurrent ReportLab/Pillow jobs on the web process."""
    if _pdf_render_slot.locked():
        raise HTTPException(503, "A quotation PDF is being generated. Please try again shortly.", headers={"Retry-After": "2"})
    async with _pdf_render_slot:
        return await run_in_threadpool(builder, *args)


async def _next_number() -> str:
    year = datetime.now(timezone.utc).year
    return await next_number("quotation", f"FQ-{year}-", collection="quotations")


TILES_DOC_TYPES = ("tiles_selection", "tiles_quotation")

# A document stops being actionable in the main workspace as soon as it has
# been approved or an order has been placed.  ``won`` is the legacy standard
# quotation spelling for approved, so keep it with the completed records
# while older live documents are gradually normalised.
PENDING_QUOTATION_STATUSES = ("draft", "pending_approval", "sent")
COMPLETED_QUOTATION_STATUSES = ("approved", "ordered", "won")


def _quotation_view_query(view: str | None) -> dict:
    """Keep historical sales outcomes separate from operational orders."""
    if view == "pending":
        return {
            "status": {"$in": list(PENDING_QUOTATION_STATUSES)},
            "customer_outcome": {"$nin": ["won", "lost"]},
        }
    if view == "completed":
        return {"status": {"$in": list(COMPLETED_QUOTATION_STATUSES)}, "customer_outcome": {"$ne": "lost"}}
    if view == "won":
        return {"$or": [
            {"customer_outcome": "won"},
            {"status": {"$in": ["ordered", "won"]}, "customer_outcome": {"$ne": "lost"}},
        ]}
    if view == "lost":
        return {"$or": [
            {"customer_outcome": "lost"},
            {"status": {"$in": ["lost", "rejected"]}, "customer_outcome": {"$ne": "won"}},
        ]}
    return {}


def _require_tiles_quotation_address(doc_type: str, address: str | None, *, historical_source: bool = False) -> None:
    """Require new tile quotations to have an address, while retaining truthful
    headers on historical source documents that were issued without one."""
    if doc_type == "tiles_quotation" and not historical_source and not str(address or "").strip():
        raise HTTPException(
            status_code=400,
            detail="An address is required before a tile quotation can be generated.",
        )


def _require_tile_item_images(items: list[dict]) -> None:
    """Require a product image on every tile-document PDF line."""
    missing = [
        str(item.get("sku") or item.get("name") or index + 1)
        for index, item in enumerate(items)
        if not str(item.get("image") or "").strip()
    ]
    if missing:
        raise HTTPException(
            status_code=400,
            detail=f"Every tile product requires an image before generating a PDF. Missing image: {', '.join(missing[:3])}.",
        )


def _normalize_tile_items(items: list[QuotationLineItem], doc_type: str) -> list[QuotationLineItem]:
    """Apply tile-only defaults before totals and downstream reads."""
    if doc_type not in TILES_DOC_TYPES:
        return items
    for item in items:
        normalize_tile_line_item(item, keep_box_coverage=doc_type == "tiles_quotation")
    return items


def _with_saved_tile_unit_price(item: dict) -> dict:
    if item.get("unit_price") is not None:
        return item
    rate = saved_tile_unit_price(item, per_piece=item.get("quantity_unit") == "Pieces")
    return {**item, "unit_price": rate} if rate is not None else item


def _normalize_tiles_quotation_update(items: list[dict], saved_items: list[dict], *, keep_box_coverage: bool = False) -> list[QuotationLineItem]:
    saved_by_id = {item["id"]: QuotationLineItem(**_with_saved_tile_unit_price(item)) for item in saved_items}
    pricing_fields = ("product_id", "unit_price", "rate_box", "rate_sqft", "offer_rate", "price_basis", "quantity_unit")
    normalized = [QuotationLineItem(**_with_saved_tile_unit_price(item)) for item in items]
    for item in normalized:
        saved = saved_by_id.get(item.id)
        coverage_drives_price = item.quantity_unit != "Bag" and (
            not keep_box_coverage or (item.quantity_unit == "Box" and item.price_basis != "box")
        )
        if (saved is None or any(getattr(item, key) != getattr(saved, key) for key in pricing_fields)
                or (coverage_drives_price and item.box_sqft != saved.box_sqft)):
            normalize_tile_line_item(item, keep_box_coverage=keep_box_coverage)
    return normalized


def _require_finite_nonnegative_amount(value) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError) as exc:
        raise HTTPException(status_code=422, detail="Quotation amounts must be finite and nonnegative") from exc
    if not isfinite(number) or number < 0:
        raise HTTPException(status_code=422, detail="Quotation amounts must be finite and nonnegative")
    return number


def _require_valid_quotation_financials(document: dict) -> None:
    """Reject invalid candidate state before any quotation/stock/order write.

    Payload validation catches new bad values. This final boundary also checks
    stored inputs reused by commands and overflow from finite operands without
    imposing new constraints on the historical Quotation read model.
    """
    try:
        financial = QuotationUpdate(**{key: document[key] for key in (
            "items", "project_discount_pct", "category_discounts", "room_discounts", "transportation_fee",
        ) if key in document})
    except ValidationError as exc:
        raise HTTPException(status_code=422, detail="Quotation financial inputs are outside their permitted bounds") from exc
    for key in ("subtotal", "discount_total", "grand_total", "payment_extra_amount"):
        if key in document:
            _require_finite_nonnegative_amount(document[key])
    gross_total = 0.0
    for item in financial.items or []:
        gross = _require_finite_nonnegative_amount(item.qty * item.unit_price)
        gross_total = _require_finite_nonnegative_amount(gross_total + gross)
        if item.net_amount is not None:
            _require_finite_nonnegative_amount(item.net_amount)


def _tile_totals(totals: dict, transportation_fee: float, doc_type: str) -> dict:
    if doc_type not in TILES_DOC_TYPES:
        return totals
    fee = round(float(transportation_fee or 0), 2)
    return {
        **totals,
        "grand_total": round(float(totals.get("grand_total") or 0) + fee, 2),
    }


def _floor_for_tiles_document(user: UserPublic, item_floor_ids: set[str]) -> str:
    """Tile documents belong to Ground Floor, always.

    Deriving their floor from the line items (see
    `_floor_id_for_new_quotation`) is right for standard quotations but
    wrong here: a Tiles builder opened against Sanitary-Bathroom products
    used to save a tiles_quotation stamped `first-floor`, which then
    produced a first-floor TileCustomerOrder and made Sanitary Bathroom
    grow a Tile Orders workflow it must never have. Reject the mixed case
    outright instead of silently restamping the products' own floor.
    """
    require_floor_access(TILES_FLOOR_ID, user)
    foreign = item_floor_ids - {TILES_FLOOR_ID}
    if foreign:
        raise HTTPException(
            status_code=400,
            detail="Tile documents can only contain Ground Floor tile products.",
        )
    return TILES_FLOOR_ID


def _floor_id_for_new_quotation(user: UserPublic, item_floor_ids: set[str]) -> str:
    """The ground truth for a new quotation's floor is the floor its own
    product line items actually belong to, not the caller's ambient
    active-floor request state — that state can lag behind for an
    all-floors (owner/manager) user who reaches a floor-specific screen
    (e.g. the Ground Floor Tiles builders) by direct URL/refresh/bookmark
    instead of the sidebar link that explicitly switches it first. Falls
    back to the previous `floor_for_write(user)` behavior when the items
    don't agree on exactly one floor (no items yet, or a genuinely mixed
    set), and never stamps a floor the caller isn't allowed to write to."""
    if len(item_floor_ids) == 1:
        candidate = next(iter(item_floor_ids))
        allowed = accessible_floor_ids(user)
        if allowed is None or candidate in allowed:
            return candidate
    return floor_for_write(user)


async def _track_product_usage(user_id: str, product_ids: list[str]):
    """Bump usage counters for the picker's Recent/Frequent tabs."""
    now = datetime.now(timezone.utc).isoformat()
    ids = list(dict.fromkeys(product_ids))
    # These independent telemetry counters need only per-document atomicity.
    # Bounded commands avoid one round trip/connection per quotation line.
    for offset in range(0, len(ids), 500):
        await db.product_usage.bulk_write([
            UpdateOne({"user_id": user_id, "product_id": pid},
                      {"$inc": {"count": 1}, "$set": {"last_used_at": now}}, upsert=True)
            for pid in ids[offset:offset + 500]
        ], ordered=True)
    await catalog_service.note_product_usage(user_id, product_ids, now)


def _customer_referrer_fields(customer: dict) -> dict:
    """Freeze customer-owned referral attribution onto a quotation."""
    if not customer.get("referrer_id"):
        return {"referrer_type": None, "referrer_id": None, "referrer_name": None}
    return {
        "referrer_type": customer.get("referrer_type"),
        "referrer_id": customer["referrer_id"],
        "referrer_name": customer.get("referrer_name"),
    }


# Compatibility helper retained for historical unit coverage and legacy data
# repair scripts. New quotation writes must use _customer_referrer_fields.
def _referrer_fields(referrer_type: str | None, referrer_doc: dict | None) -> dict:
    if not referrer_doc:
        return {"referrer_type": None, "referrer_id": None, "referrer_name": None}
    return {"referrer_type": referrer_type, "referrer_id": referrer_doc["id"], "referrer_name": referrer_doc["name"]}


@router.get("")
async def list_quotations(
    doc_type: str | None = None,
    view: str | None = Query(None, pattern="^(pending|completed|won|lost)$"),
    completion: str | None = Query(None, pattern="^(active|completed)$"),
    status: str | None = None,
    customer_id: str | None = None,
    summary: bool = False,
    q: str | None = None,
    skip: int = Query(0, ge=0),
    limit: int = Query(100, ge=1),
    user: UserPublic = Depends(get_current_user),
):
    skip, limit = normalize_pagination(skip, limit)
    query: dict = {}
    if customer_id:
        query["customer_id"] = customer_id
    if doc_type == "standard":
        # `doc_type` was added with the Tiles module; every quotation created
        # before that has no such field at all. `{"doc_type": "standard"}`
        # does not match a missing key, so filtering on it hid every legacy
        # quotation from the Quotations list (6 of 49 visible on the live
        # database). Null matches missing in Mongo, which is what makes this
        # cover both shapes.
        query["doc_type"] = {"$in": ["standard", None]}
    elif doc_type:
        query["doc_type"] = doc_type
    query.update(_quotation_view_query(view))
    selected_statuses = filter_values(status)
    if selected_statuses:
        allowed_statuses = query.get("status", {}).get("$in")
        if allowed_statuses is not None:
            selected_statuses = [value for value in selected_statuses if value in allowed_statuses]
        query["status"] = {"$in": selected_statuses}
    # Asking for a tile document type is a Ground Floor request by
    # definition — never scope those by the caller's ambient floor.
    scoped = tiles_floor_query(user, query) if doc_type in TILES_DOC_TYPES else floor_query(user, query)
    complete_ids = None
    if completion in ("active", "completed"):
        completion_user = user.model_copy(update={"active_floor_id": TILES_FLOOR_ID}) if doc_type in TILES_DOC_TYPES else user
        complete_ids = await completed_customer_ids(db, completion_user)
        scoped = {"$and": [scoped, {"customer_id": {"$in" if completion == "completed" else "$nin": sorted(complete_ids)}}]}
    scoped = list_search(scoped, q)
    date_field = "updated_at" if doc_type not in TILES_DOC_TYPES and floor_scope_ids(user) == [SANITARY_FLOOR] else "created_at"
    docs = await db.quotations.find(scoped, list_projection(summary)).sort([(date_field, -1), ("id", -1)]).skip(skip).limit(limit).to_list(limit)
    if summary:
        return [{**doc, **({"purchase_completion_status": "completed" if doc.get("customer_id") in complete_ids else "active"} if complete_ids is not None else {})} for doc in docs]
    await hydrate_referrers(db, docs)
    # Resolve each floor's entire page together. List responses must obey the
    # same image ownership contract as detail/export without one lookup per
    # quotation or an additional Atlas call.
    by_floor: dict[str, list[tuple[int, dict]]] = {}
    for index, doc in enumerate(docs):
        by_floor.setdefault(floor_inherit(doc), []).append((index, doc))
    result = list(docs)
    for document_floor, entries in by_floor.items():
        items = await _canonicalize_item_images(
            [item for _, doc in entries for item in doc.get("items") or []], document_floor,
        )
        offset = 0
        for index, doc in entries:
            count = len(doc.get("items") or [])
            result[index] = {**doc, "items": items[offset:offset + count], **({"purchase_completion_status": "completed" if doc.get("customer_id") in complete_ids else "active"} if complete_ids is not None else {})}
            offset += count
    return result


@router.get("/recent")
async def recent_quotations(
    limit: int = Query(8, ge=1),
    view: str | None = Query(None, pattern="^(pending|completed|won|lost)$"),
    user: UserPublic = Depends(get_current_user),
):
    """Compact list of recent quotations for the Builder V4 left-rail panel.

    Returns just the fields the mini-list card needs — number, customer,
    project, amount, updated_at, status, revision count. Ordered by
    updated_at DESC so the most-recently-touched quote sits on top.
    """
    # Standard quotations only — this list feeds the Quotation Builder's
    # left rail and the dashboard, neither of which can open a tile
    # document. Tile documents have their own Ground Floor screens.
    _, limit = normalize_pagination(0, limit)
    docs = await db.quotations.find(
        floor_query(user, {"doc_type": {"$nin": list(TILES_DOC_TYPES)}, **_quotation_view_query(view)}),
        {
            "_id": 0, "id": 1, "number": 1, "customer_id": 1, "customer_name": 1,
            "project_name": 1, "phone_snapshot": 1, "grand_total": 1, "status": 1,
            "revisions": 1, "updated_at": 1, "created_at": 1,
            "customer_outcome": 1, "outcome_reason": 1,
        },
    ).sort("updated_at", -1).limit(limit).to_list(limit)
    out = []
    for d in docs:
        out.append({
            "id": d.get("id"),
            "number": d.get("number"),
            "customer_id": d.get("customer_id"),
            "customer_name": d.get("customer_name"),
            "project_name": d.get("project_name"),
            "phone": d.get("phone_snapshot"),
            "grand_total": d.get("grand_total") or 0,
            "status": d.get("status") or "draft",
            "customer_outcome": d.get("customer_outcome"),
            "outcome_reason": d.get("outcome_reason"),
            "revision_count": len(d.get("revisions") or []),
            "updated_at": d.get("updated_at"),
            "created_at": d.get("created_at"),
        })
    return out


async def _manual_stock_line(item: QuotationLineItem, user: UserPublic, *, floor_id: str | None = None) -> dict | None:
    """Allow a stock-only product only when its actual godown lot backs the line.

    Synthetic ids cannot be used to invent catalog products or cross floors.
    The ordinary stock allocation path still reserves quantity atomically.
    """
    if not item.godown_stock_id or item.product_id != f"godown:{item.godown_stock_id}":
        return None
    query = {"id": item.godown_stock_id, "product_id": item.product_id,
             "source_type": {"$in": ["manual", "warehouse_import"]}}
    if floor_id:
        query["floor_id"] = floor_id
    return await db.godown_stock.find_one(floor_query(user, query), {"_id": 0, "floor_id": 1, "category_id": 1})


async def _quotation_catalog_products(items: list[QuotationLineItem], user: UserPublic, *, floor_id: str | None = None) -> list:
    # Validation needs current prices; batch exact IDs without caching or
    # launching one remote read per line (including repeated products).
    product_ids = list(dict.fromkeys(item.product_id for item in items))
    products_by_id = {}
    for offset in range(0, len(product_ids), 500):
        batch = product_ids[offset:offset + 500]
        query = {"id": {"$in": batch}}
        if floor_id:
            query["floor_id"] = floor_id
        products = await db.products.find(floor_query(user, query),
            {"_id": 0, "id": 1, "sku": 1, "category_id": 1, "floor_id": 1, "specs": 1, "price": 1, "mrp": 1,
             "price_status": 1, "price_unknown": 1, "catalog_version": 1, "active": 1,
             "grohe_catalogue_retired_at": 1, "catalog_brand_retired_at": 1, "variants.sku": 1, "catalog_archived_variants.sku": 1}).to_list(len(batch))
        products_by_id.update((product["id"], product) for product in products)
    return [products_by_id.get(item.product_id) for item in items]


def _apply_chemical_line_snapshot(item: QuotationLineItem, product: dict, doc_type: str, previous: dict | None = None) -> None:
    # Package and price snapshots stay with the quotation independently of
    # later supplier catalogue changes.
    specs = (previous if previous is not None else product.get("specs")) or {}
    if specs.get("product_type") != "tiles_chemicals":
        if item.quantity_unit == "Bag" or item.price_basis == "bag" or item.product_type == "tiles_chemicals":
            raise HTTPException(422, "Bag pricing is only available for Tiles Chemicals.")
        return
    if doc_type != "tiles_quotation":
        raise HTTPException(422, "Add Tiles Chemicals directly to a Tiles quotation.")
    if previous is None and (specs.get("price_unit") != "bag" or product.get("price") is None
                             or product.get("price_unknown") or product.get("price_status") in {"unspecified", "unknown"}):
        raise HTTPException(409, f"Verify the per-bag supplier rate for {item.name} before quoting.")
    if not isfinite(item.qty) or item.qty <= 0 or not item.qty.is_integer():
        raise HTTPException(422, f"Enter a whole number of bags for {item.name}.")
    item.product_type = "tiles_chemicals"
    item.quantity_unit = "Bag"
    item.price_basis = "bag"
    item.size = item.dimension = item.finish = None
    item.package_weight_kg = specs.get("package_weight_kg")
    item.packaging_unit = specs.get("packaging_unit") or "Bag"
    if item.base_rate_per_bag is None:
        item.base_rate_per_bag = chemical_base_rate(previous) if previous is not None else product.get("price")
    if item.offer_rate is None:
        rate = specs.get("offer_rate")
        item.offer_rate = rate if rate is not None else (
            previous.get("unit_price") if previous is not None else product.get("price")
        )
    prior_offer = previous.get("offer_rate") if previous is not None else None
    if previous is not None and prior_offer is None:
        prior_offer = previous.get("unit_price")
    # Price new or revised quantities at the explicit per-bag offer. Leave
    # older snapshots' discount terms intact when unrelated details change.
    if (previous is None or item.offer_rate != prior_offer
            or item.base_rate_per_bag != chemical_base_rate(previous) or item.qty != previous.get("qty")):
        item.discount_pct = 0
    else:
        item.discount_pct = previous.get("discount_pct")



def _require_active_catalogue_brand(product: dict) -> None:
    if product.get("active") is not False:
        return
    if product.get("catalog_brand_retired_at"):
        raise HTTPException(409, "This product’s brand is archived. Choose an active product.")
    if product.get("floor_id") == SANITARY_FLOOR and product.get("grohe_catalogue_retired_at"):
        raise HTTPException(409, "This Grohe article has been retired from the catalogue.")


def _require_new_tile_line(item: QuotationLineItem, product: dict) -> None:
    if product.get("active") is False or any(
        variant.get("sku") == item.sku for variant in product.get("catalog_archived_variants") or []
    ):
        raise HTTPException(409, f"{item.name} is discontinued. Choose an active tile.")
    if product.get("sku") and item.sku != product["sku"] and not any(
        variant.get("sku") == item.sku for variant in product.get("variants") or []
    ):
        raise HTTPException(422, "The selected tile and SKU do not match. Choose the tile again.")
    _require_verified_tile_price(item, product)
    _require_tile_box_coverage(item)


def _require_verified_tile_price(item: QuotationLineItem, product: dict) -> None:
    if product.get("price_status") == "unspecified":
        raise HTTPException(409, f"Verify the supplier rate for {item.name} in the catalogue before quoting this tile.")


def _require_tile_box_coverage(item: QuotationLineItem) -> None:
    if item.quantity_unit == "Box" and item.price_basis == "sqft" and not (item.box_sqft and item.box_sqft > 0):
        raise HTTPException(422, f"Enter verified square feet per box for {item.name}, or quote it in square feet.")


async def _replay_tile_draft(receipt_id: str, user: UserPublic, floor_id: str = TILES_FLOOR_ID) -> Quotation | None:
    receipt = await db.settings.find_one({"_id": receipt_id}, {"_id": 0})
    if not receipt:
        return None
    if receipt.get("cancelled"):
        raise HTTPException(status_code=410, detail="This draft was discarded. Start a new quotation or selection.")
    # Receipts contain identity only and survive document/customer deletion.
    # A lost create response must recover its original record, never recreate
    # a record the user subsequently deleted.
    doc = await db.quotations.find_one({"id": receipt["quotation_id"], "floor_id": floor_id,
                                        "created_by": user.id}, {"_id": 0})
    if not doc:
        raise HTTPException(status_code=410, detail="This draft was deleted. Start a new quotation or selection.")
    return Quotation(**doc).model_copy(update={"create_replayed": True,
        "create_original_updated_at": receipt.get("source_updated_at")})


def _tile_draft_receipt_id(client_draft_id: str, doc_type: str, user: UserPublic) -> str:
    require_floor_access(TILES_FLOOR_ID, user)
    if doc_type not in TILES_DOC_TYPES:
        raise HTTPException(422, "Only tile drafts can be discarded through this route.")
    return _draft_receipt_id(client_draft_id, doc_type, user.id, TILES_FLOOR_ID)


def _draft_receipt_id(client_draft_id: str, doc_type: str, actor_id: str, floor_id: str) -> str:
    try:
        draft_key = str(UUID(client_draft_id))
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="Invalid draft recovery key") from exc
    prefix = "tile-draft:" if doc_type in TILES_DOC_TYPES else "standard-draft:"
    return prefix + str(uuid5(NAMESPACE_URL, f"{actor_id}:{floor_id}:{doc_type}:{draft_key}"))


@router.get("/client-draft/{client_draft_id}", response_model=Quotation)
async def get_client_tile_draft(client_draft_id: str, doc_type: Literal["standard", "tiles_selection", "tiles_quotation"],
                                user: UserPublic = Depends(require_min_role("sales"))):
    floor_id = "first-floor" if doc_type == "standard" else TILES_FLOOR_ID
    require_floor_access(floor_id, user)
    replay = await _replay_tile_draft(_draft_receipt_id(client_draft_id, doc_type, user.id, floor_id), user, floor_id)
    if not replay:
        raise HTTPException(status_code=404, detail="No saved quotation exists for this draft")
    return replay


@router.delete("/client-draft/{client_draft_id}")
async def cancel_client_tile_draft(client_draft_id: str, doc_type: Literal["tiles_selection", "tiles_quotation"],
                                   user: UserPublic = Depends(require_min_role("manager"))):
    receipt_id = _tile_draft_receipt_id(client_draft_id, doc_type, user)
    receipt = await db.settings.find_one({"_id": receipt_id}, {"_id": 0})
    if not receipt:
        from db import client

        async def cancel(session):
            await db.settings.insert_one({"_id": receipt_id, "id": receipt_id, "kind": "tile_draft_receipt",
                "cancelled": True, "floor_id": TILES_FLOOR_ID, "created_by": user.id,
                "source_doc_type": doc_type}, session=session)

        try:
            async with await client.start_session() as session:
                await session.with_transaction(cancel)
            return {"ok": True, "quotation_id": None, "cancelled": True}
        except DuplicateKeyError:
            # Create and discard compete on the same immutable receipt ID.
            receipt = await db.settings.find_one({"_id": receipt_id}, {"_id": 0})
            if not receipt:
                raise

    if receipt.get("cancelled"):
        return {"ok": True, "quotation_id": None, "cancelled": True}

    quotation_id = receipt["quotation_id"]
    operation = "http:DELETE:quotations"
    try:
        async with admission(db, exclusive=True, operation=operation, scope=quotation_deletion_scope(quotation_id)):
            return await delete_quotation(quotation_id, user=user)
    except AdmissionBusy as error:
        return await admission_busy_response(db, error, operation=operation, exclusive=True)
    except HTTPException as exc:
        if exc.status_code != 404:
            raise
        return {"ok": True, "quotation_id": quotation_id, "cancelled": True}


@router.post("", response_model=Quotation)
async def create_quotation(
    body: QuotationCreate,
    user: UserPublic = Depends(require_min_role("sales")),
):
    # Incomplete details are valid drafts. Address validation belongs to PDF/order actions.
    transportation = body.transportation
    if transportation is not None and body.doc_type != "tiles_quotation":
        raise HTTPException(status_code=400, detail="Transportation arrangements are only supported for Ground Floor Tiles quotations")
    transportation_fee = (transportation.amount or 0) if transportation is not None else body.transportation_fee
    draft_receipt_id = None
    receipt_floor = "first-floor" if body.doc_type == "standard" else TILES_FLOOR_ID
    if body.client_draft_id:
        require_floor_access(receipt_floor, user)
        draft_receipt_id = _draft_receipt_id(body.client_draft_id, body.doc_type, user.id, receipt_floor)
        replay = await _replay_tile_draft(draft_receipt_id, user, receipt_floor)
        if replay:
            return replay
        if any(line.godown_stock_id for line in body.items or []):
            raise HTTPException(status_code=422, detail="Save the quotation draft before reserving godown stock")
    customer = await get_floor_scoped_or_404(
        db.customers, body.customer_id, user, not_found="Customer not found", projection={"_id": 0},
    )

    # Fill category_id on items so category discounts can resolve later, and
    # collect each item's own product floor_id (see `_floor_id_for_new_quotation`).
    items = body.items or []
    # Client image URLs are only a convenience for the picker. Persist the
    # current canonical media URL so newly-created quotations cannot capture a
    # stale/portrait snapshot.
    item_floor_ids: set[str] = set()
    # Creation and autosaves share bounded reads of current catalog rows.
    products = await _quotation_catalog_products(items, user)
    for it, p in zip(items, products, strict=True):
        if not p:
            p = await _manual_stock_line(it, user)
        if not p:
            raise HTTPException(status_code=400, detail="One or more quotation products are unavailable on this floor.")
        _require_active_catalogue_brand(p)
        _apply_chemical_line_snapshot(it, p, body.doc_type)
        if body.doc_type in TILES_DOC_TYPES:
            _require_new_tile_line(it, p)
        elif p.get("floor_id") == TILES_FLOOR_ID:
            _require_verified_tile_price(it, p)
        for key, value in line_catalog_snapshot(p).items():
            setattr(it, key, value)
        if not it.category_id:
            it.category_id = p.get("category_id")
        if p.get("floor_id"):
            item_floor_ids.add(p["floor_id"])

    items = _normalize_tile_items(items, body.doc_type)

    # A standard quotation must never mix catalog floors. This makes the
    # document's business unit a server-enforced invariant rather than a
    # best-effort inference from client-supplied item data.
    if body.doc_type not in TILES_DOC_TYPES and len(item_floor_ids) > 1:
        raise HTTPException(status_code=400, detail="A quotation can only contain products from one floor.")

    quotation_floor_id = (
        _floor_for_tiles_document(user, item_floor_ids)
        if body.doc_type in TILES_DOC_TYPES else _floor_id_for_new_quotation(user, item_floor_ids)
    )
    if draft_receipt_id and quotation_floor_id != receipt_floor:
        raise HTTPException(status_code=422, detail="This draft recovery key belongs to a different department.")
    items = [QuotationLineItem(**item) for item in await _canonicalize_item_images(items, quotation_floor_id)]

    totals = _tile_totals(
        _recalc(items, body.project_discount_pct or 0, body.category_discounts or {}, body.room_discounts or {}),
        transportation_fee, body.doc_type,
    )
    # Denormalize each line's post-discount total so analytics can sum one
    # field instead of re-deriving the discount cascade per report.
    # Positional, not id-keyed: line ids are client-supplied and a duplicate
    # would silently collapse two lines onto one value.
    for _it, _net in zip(items, net_amount_list(items, body.project_discount_pct or 0, body.category_discounts or {}, body.room_discounts or {}), strict=True):
        _it.net_amount = _net
    _require_valid_quotation_financials({
        "items": [item.model_dump() for item in items],
        "project_discount_pct": body.project_discount_pct,
        "category_discounts": body.category_discounts,
        "room_discounts": body.room_discounts,
        "transportation_fee": transportation_fee,
        **totals,
    })
    quot = Quotation(
        number=await _next_number(),
        customer_id=customer["id"],
        customer_name=customer["name"],
        project_name=body.project_name,
        phone_snapshot=body.phone_snapshot or customer.get("phone"),
        reference_source=body.reference_source,
        **_customer_referrer_fields(customer),
        items=items,
        rooms=body.rooms or [],
        project_discount_pct=body.project_discount_pct or 0,
        category_discounts=body.category_discounts or {},
        ui_state=body.ui_state,
        room_discounts=body.room_discounts or {},
        notes=body.notes,
        valid_until=body.valid_until,
        doc_type=body.doc_type,
        attended_by=body.attended_by,
        prepared_by=body.prepared_by,
        address_snapshot=body.address_snapshot,
        doc_date=body.doc_date,
        doc_number=body.doc_number,
        transportation_fee=transportation_fee if body.doc_type in TILES_DOC_TYPES else 0,
        transportation=transportation,
        created_by=user.id,
        created_by_name=user.full_name,
        floor_id=quotation_floor_id,
        **totals,
    )
    if quot.doc_type == "tiles_quotation":
        quot.quotation_created_at = quot.created_at
    # A builder can be opened from a godown-stock card.  Claim the requested
    # lot exactly once, at the same boundary that creates the quotation; the
    # resulting allocation id comes back with later autosaves and therefore
    # cannot be claimed twice.
    for line in quot.items:
        if not line.godown_stock_id or line.godown_allocation_id:
            continue
        allocation_at = now_iso()
        allocation = {
            "id": str(__import__("uuid").uuid4()), "quotation_id": quot.id,
            "quotation_number": quot.number, "customer_id": quot.customer_id,
            "customer_name": quot.customer_name, "qty": line.qty,
            "allocated_at": allocation_at, "allocated_by": user.id,
            "allocated_by_name": user.full_name,
        }
        lot = await db.godown_stock.find_one_and_update(
            floor_query(user, {"id": line.godown_stock_id, "product_id": line.product_id,
                              "archived": {"$ne": True}, "quantity_missing": {"$ne": True}, "$expr": {"$gte": [
                {"$subtract": [{"$ifNull": ["$available_qty", 0]}, {"$ifNull": ["$loaned_out_qty", 0]}]}, line.qty,
            ]}}),
            {"$inc": {"available_qty": -line.qty}, "$push": {"allocations": allocation}, "$set": {"updated_at": allocation_at}},
            return_document=ReturnDocument.AFTER,
        )
        if not lot:
            raise HTTPException(status_code=409, detail=f"Godown stock for {line.name} is no longer available in the requested quantity.")
        line.godown_allocation_id = allocation["id"]
        line.godown_source_customer_name = lot.get("source_customer_name")
        line.godown_source_purchased_at = lot.get("source_purchased_at")
        line.godown_transferred_at = lot.get("transferred_at")
        line.godown_allocated_at = allocation_at
    if draft_receipt_id:
        from db import client
        # No new index/migration: Mongo's immutable _id makes the receipt
        # unique. Commit the receipt and quotation together so interruption
        # cannot strand a key or resurrect a deleted quotation on replay.
        quot.id = str(uuid5(NAMESPACE_URL, draft_receipt_id))
        async def insert_draft(session):
            await db.settings.insert_one({"_id": draft_receipt_id, "id": draft_receipt_id,
                "kind": "tile_draft_receipt" if body.doc_type in TILES_DOC_TYPES else "standard_draft_receipt",
                "quotation_id": quot.id, "floor_id": receipt_floor, "created_by": user.id,
                "source_doc_type": body.doc_type, "source_updated_at": quot.updated_at}, session=session)
            await db.quotations.insert_one(quot.model_dump(exclude={"create_replayed", "create_original_updated_at"}), session=session)
        try:
            async with await client.start_session() as session:
                await session.with_transaction(insert_draft)
        except DuplicateKeyError:
            replay = await _replay_tile_draft(draft_receipt_id, user, receipt_floor)
            if replay:
                return replay
            raise
    else:
        await db.quotations.insert_one(quot.model_dump(exclude={"create_replayed", "create_original_updated_at"}))
    for line in quot.items:
        if line.godown_allocation_id:
            await log_event(
                event_type="godown_stock.allocated", entity_type="quotation", entity_id=quot.id,
                actor=user, floor_id=quot.floor_id, customer_id=quot.customer_id, quotation_id=quot.id,
                summary=f"Added {line.qty:g} × {line.name} from godown stock",
                payload={"stock_id": line.godown_stock_id, "allocation_id": line.godown_allocation_id,
                         "source_customer": line.godown_source_customer_name,
                         "source_purchased_at": line.godown_source_purchased_at,
                         "allocated_at": line.godown_allocated_at},
            )
    # Usage ranking is helpful to the picker, but it is not part of creating
    # the commercial document.  In particular, a slow catalog analytics
    # write must not make the customer-facing quotation request time out.
    if items:
        asyncio.create_task(_track_product_usage(user.id, [it.product_id for it in items]))
    await log_event(
        event_type="quotation.created",
        entity_type="quotation",
        entity_id=quot.id,
        actor=user,
        # From the document, not the request header: a Tiles document reached
        # by direct URL/refresh carries a stale ambient floor, and the floor
        # resolved above is the one the document is actually filed under.
        floor_id=quot.floor_id,
        customer_id=customer["id"],
        quotation_id=quot.id,
        summary=f"{quot.number} · {quot.customer_name} · {len(items)} items",
        payload={"items": len(items), "grand_total": quot.grand_total},
    )
    if quot.doc_type == "tiles_selection":
        from services.walkin_service import on_selection_created
        await on_selection_created(customer["id"], quot.id, quot.number)
    # Reconcile other business reminders without starting a draft's customer
    # quotation countdown. The send command schedules that follow-up.
    asyncio.create_task(reconcile_followups_admitted())
    return quot


@router.get("/floor-reset-generation")
async def floor_reset_generation(user: UserPublic = Depends(get_current_user)):
    from auth import floor_scope_ids
    floors = floor_scope_ids(user)
    if len(floors) != 1 or floors[0] not in {"first-floor", "ground-floor"}:
        raise HTTPException(403, "Ground or Sanitary floor access required")
    row = await db.settings.find_one({"id": "customer-reset-generation:" + floors[0]}, {"_id": 0, "generation": 1})
    return {"generation": (row or {}).get("generation", "")}


class QuotationLineItemWithMedia(QuotationLineItem):
    image_candidates: list[str] = []


class QuotationWithMedia(Quotation):
    items: list[QuotationLineItemWithMedia] = []


@router.get("/{quotation_id}", response_model=QuotationWithMedia)
async def get_quotation(
    quotation_id: str,
    with_completion: bool = False,
    user: UserPublic = Depends(get_current_user),
    *,
    view: Literal["full", "editor"] = "full",
):
    projection = {"_id": 0}
    if view == "editor":
        projection["revisions"] = 0
    doc = await get_floor_scoped_or_404(db.quotations, quotation_id, user, not_found="Quotation not found", projection=projection)
    await hydrate_referrers(db, [doc])
    if view == "full":
        doc["items"] = await _canonicalize_item_images(doc.get("items", []), floor_inherit(doc), include_candidates=True)
    if doc.get("doc_type") == "tiles_quotation" and doc.get("floor_id") == TILES_FLOOR_ID:
        doc["items"] = [_with_saved_tile_unit_price(item) for item in doc.get("items", [])]
    if with_completion:
        doc["purchase_completion_status"] = await _quotation_completion(doc, user)
    return QuotationWithMedia(**doc)


async def _quotation_completion(doc: dict, user: UserPublic) -> Literal["active", "completed"]:
    completion_user = user.model_copy(update={"active_floor_id": doc["floor_id"]})
    customer_id = doc.get("customer_id")
    complete_ids = await completed_customer_ids(db, completion_user, [customer_id])
    return "completed" if customer_id in complete_ids else "active"


@router.get("/{quotation_id}/completion")
async def quotation_completion(quotation_id: str, user: UserPublic = Depends(get_current_user)):
    doc = await get_floor_scoped_or_404(db.quotations, quotation_id, user, not_found="Quotation not found",
        projection={"_id": 0, "floor_id": 1, "customer_id": 1, "deleted_at": 1})
    return {"purchase_completion_status": await _quotation_completion(doc, user)}


@router.get("/{quotation_id}/media")
async def quotation_media(quotation_id: str, user: UserPublic = Depends(get_current_user)):
    doc = await get_floor_scoped_or_404(db.quotations, quotation_id, user, not_found="Quotation not found",
        projection={"_id": 0, "floor_id": 1, "deleted_at": 1, "updated_at": 1, "items.id": 1, "items.product_id": 1,
                    "items.sku": 1, "items.image": 1, "items.size": 1, "items.finish": 1})
    items = await _canonicalize_item_images(doc.get("items", []), floor_inherit(doc), include_candidates=True)
    return {"updated_at": doc.get("updated_at"), "items": [
        {"id": item["id"], "image": item.get("image"), "image_candidates": item.get("image_candidates", [])}
        for item in items if item.get("id")
    ]}


def _ordered_at_patch(doc: dict, new_status: str) -> dict:
    """Return the ordered_at fragment for a status transition, or {}.

    Write-once by design — an order confirmed in June must keep dating to
    June no matter how many times it is edited afterwards.
    """
    if new_status == "ordered" and not doc.get("ordered_at"):
        return {"ordered_at": now_iso()}
    return {}


async def _complete_pre_confirmation_followups(
    quotation_id: str,
    quotation_number: str | None,
    *,
    session=None,
    floor_id: str | None = None,
    creator_id: str | None = None,
    creator_name: str | None = None,
    customer_id: str | None = None,
) -> int:
    """Consolidate the customer's pre-order reminders into its committed order.

    Grouped floor records close in the same Mongo transaction. Lead assignments
    remain as historical work; sales revenue still credits the quotation creator.
    """
    completed_at = now_iso()
    query = {
        "quotation_id": quotation_id,
        "status": {"$in": ["open", "snoozed"]},
        "rule_type": {"$ne": "order_confirmed_ops"},
        "purchase_id": None,
        "category": {"$nin": ["payment", "purchase", "operations"]},
        "$or": [{"notebook_key": None}, {"notebook_key": ""}],
    }
    if floor_id:
        query["floor_id"] = floor_id
    if customer_id and floor_id:
        # Showroom leads exist before a quotation and carry no quotation id.
        # Only this customer's walk-in sales rows can join the confirmed sale.
        query.pop("quotation_id")
        notebook_scope = query.pop("$or")
        query["$and"] = [
            {"$or": notebook_scope},
            {"$or": [
                {"quotation_id": quotation_id},
                {"customer_id": customer_id, "quotation_id": None},
                {"customer_id": customer_id, "quotation_id": ""},
            ]},
        ]
    # A customer may have one floor-local lead per selected department. Only
    # groups linked to this order/customer join its transaction; unrelated
    # leads remain scoped. Group metadata records the one consolidated order.
    if floor_id and customer_id:
        seeds_query = {"floor_id": floor_id, "$or": [{"quotation_id": quotation_id}, {"customer_id": customer_id, "quotation_id": {"$in": [None, ""]}}], "lead_group_id": {"$type": "string"}}
        seeds = await db.followups.find(seeds_query, {"_id": 0, "lead_group_id": 1}, session=session).to_list(1000)
        groups = list({row["lead_group_id"] for row in seeds})
        if groups:
            await db.followups.update_many({"lead_group_id": {"$in": groups}, "status": {"$in": ["open", "snoozed"]}}, {"$set": {
                "status": "done", "notebook_status": "won", "completed_outcome": "won", "auto_resolved": True,
                "completed_at": completed_at, "updated_at": completed_at, "snoozed_until": None,
                "consolidated_order_id": quotation_id, "consolidated_order_floor_id": floor_id,
                "resolution_note": f"Consolidated into order {quotation_number or quotation_id}",
            }}, session=session)
            # Group closure runs before the legacy open-row query below.
            # Link this order's own floor rows and credit its creator here,
            # while keeping each sibling's floor-local quotation identity.
            await db.followups.update_many({"lead_group_id": {"$in": groups}, "floor_id": floor_id,
                "consolidated_order_id": quotation_id, "completed_at": completed_at}, {"$set": {
                "quotation_id": quotation_id, "quotation_number": quotation_number,
                **({"assigned_to": creator_id, "assigned_to_name": creator_name} if creator_id else {}),
            }}, session=session)
    result = await db.followups.update_many(
        query,
        {"$set": {
            "status": "done",
            "auto_resolved": True,
            "completed_at": completed_at,
            # An order placed from a quotation is a won sale, not merely a
            # converted task. This outcome powers the dedicated Won orders
            # view in Follow-ups and is written only by the order transition.
            "completed_outcome": "won",
            "quotation_id": quotation_id, "quotation_number": quotation_number,
            "consolidated_order_id": quotation_id, "consolidated_order_floor_id": floor_id,
            **({"assigned_to": creator_id, "assigned_to_name": creator_name} if creator_id else {}),
            "snoozed_until": None,
            "resolution_note": (
                f"Completed automatically — order {quotation_number or quotation_id} was confirmed."
            ),
            "updated_at": completed_at,
        }},
        session=session,
    )
    return int(result.modified_count)


async def _complete_order_notebook_followups(doc: dict, *, session=None) -> int:
    """Derive notebook Won only from this customer's committed order.

    Unlinked notebook leads belong to the customer on this floor; a linked
    notebook remains tied to its specific quotation. Operational handoffs and
    already closed rows are never changed, including on confirmation retries.
    """
    if not doc.get("customer_id") or not doc.get("floor_id"):
        return 0
    now = now_iso()
    result = await db.followups.update_many(
        {
            "floor_id": doc["floor_id"], "customer_id": doc["customer_id"],
            "notebook_key": {"$type": "string", "$ne": ""},
            "notebook_status": {"$in": ["new", "pending"]},
            "status": {"$in": ["open", "snoozed"]},
            "rule_type": {"$ne": "order_confirmed_ops"},
            "purchase_id": None,
            "$or": [{"quotation_id": doc["id"]}, {"quotation_id": None}, {"quotation_id": ""}],
        },
        {"$set": {
            **({"assigned_to": doc["created_by"], "assigned_to_name": doc.get("created_by_name")} if doc.get("created_by") else {}),
            "notebook_status": "won", "status": "done", "completed_outcome": "won",
            "auto_resolved": True, "completed_at": now, "updated_at": now,
            "snoozed_until": None,
            "quotation_id": doc["id"], "quotation_number": doc.get("number"),
            "resolution_note": f"Completed automatically — order {doc.get('number') or doc['id']} was confirmed.",
        }}, session=session,
    )
    return int(result.modified_count)


def _stamped_items_for_update(
    update: dict,
    doc: dict,
    project_discount_pct: float,
    category_discounts: dict,
    room_discounts: dict,
) -> list[dict]:
    """Re-stamp net_amount on the items about to be persisted.

    Takes the SAME resolved pricing inputs the caller passed to _recalc, so
    grand_total and the per-line net_amounts cannot be computed from
    different values. A discount-only edit carries no items in the body but
    still re-prices every line, so the stored items are re-stamped too.
    """
    items = update.get("items", doc.get("items", []) or [])
    return stamp_net_amounts(
        [dict(raw) for raw in items], project_discount_pct, category_discounts, room_discounts,
    )


FollowupDays = Annotated[int, Field(strict=True, gt=0)]


class MarkQuotationSentInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_updated_at: str | None = Field(default=None, max_length=100)
    followup_days: FollowupDays | None = None
    # Compatibility for browser sessions opened before the interval picker shipped.
    followup_date: date | None = None


async def _record_quotation_sent(
    quotation_id: str, body: MarkQuotationSentInput, user: UserPublic, *, sent_at: datetime | None = None,
    expected_source: tuple[str, str | None] | None = None,
) -> Quotation:
    from db import client
    from services.followup_engine import schedule_sent_quotation_followup

    sent_at = sent_at or datetime.now(timezone.utc)

    async def operation(session):
        doc = await get_floor_scoped_or_404(
            db.quotations, quotation_id, user, not_found="Quotation not found",
            projection={"_id": 0}, session=session,
        )
        doc_type = doc.get("doc_type") or "standard"
        if doc_type == "tiles_selection":
            raise HTTPException(409, "Move this selection to a quotation before marking it as sent.")
        if expected_source is not None and expected_source != (doc.get("customer_id"), doc.get("updated_at")):
            raise HTTPException(409, "This quotation changed. Reopen it before marking it as sent.")
        if doc.get("status") == "sent" or doc.get("sent_at"):
            return doc, False
        if doc.get("customer_outcome") or doc.get("status", "draft") not in {"draft", "pending_approval"}:
            raise HTTPException(409, "Only an open draft quotation can be marked as sent.")
        if body.expected_updated_at is not None and body.expected_updated_at != doc.get("updated_at"):
            raise HTTPException(409, "This quotation changed. Reopen it before marking it as sent.")
        if not doc.get("items"):
            raise HTTPException(422, "Add at least one product before marking this quotation as sent.")
        _require_tiles_quotation_address(doc_type, doc.get("address_snapshot"))
        customer = await db.customers.find_one(
            {"id": doc["customer_id"], "floor_id": doc["floor_id"], "deleted_at": None},
            {"_id": 0, "id": 1}, session=session,
        )
        if not customer:
            raise HTTPException(422, "Select a saved customer before marking this quotation as sent.")
        try:
            due_date, interval_days = quotation_send_schedule(sent_at, body.followup_days, body.followup_date)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        await schedule_sent_quotation_followup(doc, sent_at=sent_at, actor=user, due_date=due_date, session=session)
        update = {
            "status": "sent", "sent_at": sent_at.isoformat(),
            "sent_by": user.id, "sent_by_name": user.full_name,
            "first_followup_due_date": due_date.isoformat(),
            "first_followup_interval_days": interval_days,
            "updated_at": now_iso(),
        }
        await db.quotations.update_one({"id": doc["id"], "floor_id": doc["floor_id"]},
                                       {"$set": update}, session=session)
        return {**doc, **update}, True

    async with await client.start_session() as session:
        doc, changed = await session.with_transaction(operation)
    if changed:
        await log_event(
            event_type="quotation.status_changed", entity_type="quotation", entity_id=quotation_id,
            actor=user, floor_id=doc["floor_id"], customer_id=doc["customer_id"], quotation_id=quotation_id,
            summary=f"{doc['number']} marked as sent", payload={
                "to": "sent", "first_followup_due_date": doc["first_followup_due_date"],
                "first_followup_interval_days": doc["first_followup_interval_days"],
            },
        )
    return Quotation(**doc)


@router.post("/{quotation_id}/mark-sent", response_model=Quotation)
async def mark_quotation_sent(
    quotation_id: str, body: MarkQuotationSentInput, user: UserPublic = Depends(require_min_role("sales")),
):
    return await _record_quotation_sent(quotation_id, body, user)


@router.patch("/{quotation_id}", response_model=Quotation)
async def update_quotation(
    quotation_id: str,
    body: QuotationUpdate,
    user: UserPublic = Depends(require_min_role("sales")),
):
    doc = await get_floor_scoped_or_404(db.quotations, quotation_id, user, not_found="Quotation not found", projection={"_id": 0})
    is_sanitary = doc.get("floor_id") == SANITARY_FLOOR and (doc.get("doc_type") or "standard") == "standard"
    if is_sanitary and body.customer_id is not None and body.customer_id != doc.get("customer_id"):
        raise HTTPException(409, "Choose Replace Customer or Create New Copy to change this quotation's customer.")
    is_ground_tiles_doc = doc.get("doc_type") in TILES_DOC_TYPES and doc.get("floor_id") == TILES_FLOOR_ID
    is_ground_tiles_quote = is_ground_tiles_doc and doc.get("doc_type") == "tiles_quotation"

    if body.status == "sent":
        if body.model_fields_set - {"status", "reason", "silent", "expected_updated_at"}:
            raise HTTPException(409, "Save quotation changes before marking it as sent.")
        return await _record_quotation_sent(
            quotation_id, MarkQuotationSentInput(expected_updated_at=body.expected_updated_at), user,
            expected_source=(doc["customer_id"], doc.get("updated_at")) if is_sanitary else None,
        )
    if body.status == "draft" and (doc.get("sent_at") or doc.get("status") == "sent"):
        raise HTTPException(409, "A sent quotation cannot return to draft.")
    if body.expected_updated_at is not None and body.expected_updated_at != doc.get("updated_at"):
        raise HTTPException(status_code=409, detail="This quotation changed elsewhere. Reopen the saved quotation before applying your draft.")
    update: dict = {}
    customer_changed_from: str | None = None
    if body.customer_id is not None:
        # Re-sending the SAME customer_id is a legal snapshot refresh — the
        # tiles builders PATCH the customer record (name/phone corrections)
        # and then re-send the id so customer_name here follows suit.
        new_customer = await get_floor_scoped_or_404(
            db.customers, body.customer_id, user, not_found="Customer not found", projection={"_id": 0},
        )
        if body.customer_id != doc.get("customer_id"):
            customer_changed_from = doc.get("customer_name")
            # Refreshing the same contact must preserve the document's chosen
            # or historical referral; explicit reference edits are handled below.
            update.update(_customer_referrer_fields(new_customer))
        update["customer_id"] = new_customer["id"]
        update["customer_name"] = new_customer["name"]
        # Refresh the frozen phone snapshot to the new customer's phone unless
        # this same request is also explicitly setting one.
        if body.phone_snapshot is None and not doc.get("customer_change_phone"):
            update["phone_snapshot"] = new_customer.get("phone")

    usage_product_ids: list[str] = []
    if body.items is not None:
        items_typed = [
            QuotationLineItem(**i.model_dump()) if not isinstance(i, dict) else QuotationLineItem(**i)
            for i in body.items
        ]
        # Backfill category_id and ensure replacement lines stay in the
        # quotation's established floor. Product ids are client-controlled,
        # so an unscoped lookup here would let a caller splice a foreign-floor
        # catalog item into an otherwise valid quotation.
        # This endpoint receives the complete builder state on autosave. A
        # sequential product lookup made a moderately sized quotation take
        # longer than the request proxy timeout. Resolve the independent
        # catalog rows in batches, while keeping the validation and item
        # order exactly the same.
        products = await _quotation_catalog_products(items_typed, user, floor_id=doc.get("floor_id"))
        previous_by_id = {raw["id"]: raw for raw in doc.get("items", [])}
        retained_line_ids: set[str] = set()
        for it, p in zip(items_typed, products, strict=True):
            old = previous_by_id.get(it.id)
            same_line = bool(old and it.id not in retained_line_ids and old.get("product_id") == it.product_id
                             and old.get("sku") == it.sku)
            if same_line:
                retained_line_ids.add(it.id)
            if not p:
                p = await _manual_stock_line(it, user, floor_id=doc.get("floor_id"))
            if not p and is_sanitary and same_line:
                # A saved or copied snapshot remains editable after its
                # catalog or manual-stock source is no longer available.
                it.category_id = old.get("category_id")
                continue
            if not p:
                raise HTTPException(status_code=400, detail="One or more quotation products are unavailable on this quotation's floor.")
            if not same_line:
                _require_active_catalogue_brand(p)
            _apply_chemical_line_snapshot(it, p, doc.get("doc_type", "standard"), old if same_line else None)
            if is_ground_tiles_doc or p.get("floor_id") == TILES_FLOOR_ID:
                if not same_line:
                    if is_ground_tiles_doc:
                        _require_new_tile_line(it, p)
                    else:
                        _require_verified_tile_price(it, p)
                elif is_ground_tiles_doc and old.get("quantity_unit") == "Sq. Ft.":
                    _require_tile_box_coverage(it)
            if not it.category_id:
                it.category_id = p.get("category_id")
        for it, p in zip(items_typed, products, strict=True):
            old = previous_by_id.get(it.id)
            snapshot = old if old and old.get("product_id") == it.product_id else line_catalog_snapshot(p or {})
            for key in ("catalog_price", "catalog_mrp", "catalog_version"):
                setattr(it, key, snapshot.get(key))
        canonical_items = await _canonicalize_item_images(items_typed, floor_inherit(doc))
        if not is_ground_tiles_doc:
            for item in canonical_items:
                old = previous_by_id.get(item["id"])
                if old and old.get("image") and item.get("image") and old.get("product_id") == item.get("product_id") and old.get("sku") == item.get("sku"):
                    item["image"] = old["image"]
        update["items"] = canonical_items if is_ground_tiles_doc else [i.model_dump() for i in _normalize_tile_items(
            [QuotationLineItem(**item) for item in canonical_items], doc.get("doc_type", "standard")
        )]
        usage_product_ids = [it.product_id for it in items_typed if not it.product_id.startswith("godown:")]

    if body.rooms is not None:
        update["rooms"] = body.rooms
    if body.collapsed_rooms is not None:
        update["collapsed_rooms"] = body.collapsed_rooms
    if body.notes is not None:
        update["notes"] = body.notes
    if body.valid_until is not None:
        update["valid_until"] = body.valid_until
    if body.project_discount_pct is not None:
        update["project_discount_pct"] = float(body.project_discount_pct)
    if body.category_discounts is not None:
        update["category_discounts"] = body.category_discounts
    if body.room_discounts is not None:
        update["room_discounts"] = {k: v.model_dump() for k, v in body.room_discounts.items()}
    if body.status is not None:
        requested_status = body.status
        doc_type = doc.get("doc_type", "standard")
        current_status = doc.get("status", "draft")
        if requested_status in {"won", "ordered"} and requested_status != current_status:
            raise HTTPException(status_code=409, detail="Use Place Order to confirm this sale; Won is recorded only after an order is placed")
        if doc_type in TILES_DOC_TYPES and requested_status != current_status:
            raise HTTPException(status_code=409, detail="Tile approvals are no longer used. Move the selection to a quotation or use Place Order.")
        update["status"] = requested_status
        if requested_status == "approved":
            update["approved_by"] = user.id
        update.update(_ordered_at_patch(doc, requested_status))
    if body.project_name is not None:
        update["project_name"] = body.project_name
    if body.phone_snapshot is not None:
        update["phone_snapshot"] = body.phone_snapshot
    if body.reference_source is not None:
        update["reference_source"] = body.reference_source
    # The builder's Architect / Interior Designer picker supplies an id and
    # may include a stale display type. Resolve the directory row here rather
    # than trusting either client field; this is what makes the attribution
    # durable for the Sales Data architect/interior-designer workspaces.
    if "referrer_id" in body.model_fields_set:
        if not body.referrer_id:
            update.update({"referrer_id": None, "referrer_name": None, "referrer_type": None})
        else:
            referrer = await resolve_referrer(db, body.referrer_id, user)
            if referrer.get("active") is False:
                raise HTTPException(status_code=400, detail="This referrer is archived")
            update.update({
                "referrer_id": referrer["id"], "referrer_name": referrer["name"],
                "referrer_type": referrer["type"],
            })
    elif "referrer_type" in body.model_fields_set:
        raise HTTPException(status_code=422, detail="Select an architect or interior designer from the directory")
    for field in ("attended_by", "prepared_by"):
        name = getattr(body, field)
        if is_ground_tiles_doc and field in body.model_fields_set:
            update[field] = (name or "").strip() or None
        elif name is not None:
            update[field] = name
    if body.address_snapshot is not None:
        update["address_snapshot"] = body.address_snapshot
    if body.doc_date is not None:
        update["doc_date"] = body.doc_date
    if body.doc_number is not None:
        update["doc_number"] = body.doc_number
    if is_ground_tiles_quote and "transportation" in body.model_fields_set:
        transportation = body.transportation
        update["transportation"] = transportation.model_dump() if transportation is not None else None
        update["transportation_fee"] = (transportation.amount or 0) if transportation is not None else 0
    elif body.transportation is not None:
        raise HTTPException(status_code=400, detail="Transportation arrangements are only supported for Ground Floor Tiles quotations")
    elif body.transportation_fee is not None:
        if doc.get("doc_type") not in TILES_DOC_TYPES:
            raise HTTPException(status_code=400, detail="Transportation Fee is only supported for Ground Floor tile documents")
        update["transportation_fee"] = float(body.transportation_fee)
        existing_transportation = doc.get("transportation")
        if is_ground_tiles_quote and existing_transportation is not None and body.transportation_fee != doc.get("transportation_fee", 0):
            # Older clients can edit the fee without replacing saved terms.
            transportation = TileTransportation(**{**existing_transportation, "amount": body.transportation_fee or None})
            update["transportation"] = transportation.model_dump()
            update["transportation_fee"] = transportation.amount or 0
    if body.ui_state is not None:
        update["ui_state"] = body.ui_state

    # Recalc totals if anything pricing-related changed
    line_pricing_changed = any(k in update for k in ("items", "project_discount_pct", "category_discounts", "room_discounts"))
    if (
        is_ground_tiles_quote and "transportation_fee" in update
        and not line_pricing_changed and doc.get("grand_total") is not None
    ):
        previous_fee = round(float(doc.get("transportation_fee") or 0), 2)
        update["grand_total"] = round(float(doc["grand_total"]) - previous_fee + round(update["transportation_fee"], 2), 2)
    elif line_pricing_changed or "transportation_fee" in update:
        saved_items = doc.get("items", [])
        items_to_price = update.get("items", saved_items)
        if is_ground_tiles_doc:
            items_for_calc = _normalize_tiles_quotation_update(items_to_price, saved_items, keep_box_coverage=is_ground_tiles_quote)
        else:
            items_for_calc = _normalize_tile_items([QuotationLineItem(**item) for item in items_to_price], doc.get("doc_type", "standard"))
        update["items"] = [i.model_dump() for i in items_for_calc]
        project_discount_pct_for_calc = update.get("project_discount_pct", doc.get("project_discount_pct", 0))
        category_discounts_for_calc = update.get("category_discounts", doc.get("category_discounts", {}))
        room_discounts_for_calc = {
            k: RoomDiscountCfg(**v) for k, v in update.get("room_discounts", doc.get("room_discounts", {}) or {}).items()
        }
        totals = _tile_totals(_recalc(
            items_for_calc,
            project_discount_pct_for_calc,
            category_discounts_for_calc,
            room_discounts_for_calc,
        ), update.get("transportation_fee", doc.get("transportation_fee", 0)), doc.get("doc_type", "standard"))
        update.update(totals)
        update["items"] = _stamped_items_for_update(
            update, doc,
            project_discount_pct_for_calc, category_discounts_for_calc, room_discounts_for_calc,
        )

    if not update:
        return Quotation(**doc)

    _require_valid_quotation_financials({**doc, **update})

    # Builder autosaves intentionally skip public quotation revisions, but
    # PO Final must still retain material product and amount edits. Record a
    # compact audit delta only when the sale itself changed.
    if body.silent:
        at = datetime.now(timezone.utc).isoformat()
        material = _line_changes(doc, {**doc, **update}, at, str(uuid4()))
        if material:
            update["po_final_changes"] = [*(doc.get("po_final_changes") or []), *material]

    # revision snapshot (unless silent autosave)
    if not body.silent:
        revisions = doc.get("revisions", [])
        rev = QuotationRevision(
            revision_no=len(revisions) + 1,
            created_by=user.id,
            reason=body.reason,
            snapshot={k: doc.get(k) for k in (
                "items", "rooms", "notes", "status", "grand_total", "project_discount_pct",
                "category_discounts", "room_discounts", "customer_id", "customer_name", "transportation_fee", "transportation",
            )},
        )
        if is_ground_tiles_doc:
            for key in ("attended_by", "prepared_by", "address_snapshot", "phone_snapshot",
                        "doc_date", "doc_number", "reference_source", "referrer_name", "referrer_company", "referrer_type"):
                rev.snapshot[key] = doc.get(key)
        update["revisions"] = revisions + [rev.model_dump()]

    report_autosave = is_sanitary and body.silent and any(
        doc.get(field) != value for field, value in update.items() if field not in {"ui_state", "collapsed_rooms"}
    )
    update["updated_at"] = now_iso()
    selector = {"id": quotation_id}
    if is_sanitary:
        # Even legacy saves without a version must belong to the customer
        # and quotation version read before validating the edit.
        selector.update(floor_id=SANITARY_FLOOR, customer_id=doc["customer_id"], updated_at=doc.get("updated_at"))
    elif body.expected_updated_at is not None:
        selector["updated_at"] = body.expected_updated_at
    result = await db.quotations.update_one(selector, {"$set": update})
    if (is_sanitary or body.expected_updated_at is not None) and result.matched_count != 1:
        raise HTTPException(status_code=409, detail="This quotation changed elsewhere. Reopen the saved quotation before applying your draft.")

    fresh = await db.quotations.find_one({"id": quotation_id}, {"_id": 0})
    # Editing a quotation is intentionally document-local, including after
    # its order has been placed. Purchase orders, payments and follow-ups are
    # immutable operational records created at order confirmation; revising a
    # quote must never rewrite those records or delay this request waiting on
    # their reconciliation.
    if usage_product_ids:
        asyncio.create_task(_track_product_usage(user.id, usage_product_ids))

    if report_autosave:
        await log_event(
            event_type="quotation.saved", entity_type="quotation", entity_id=quotation_id,
            actor=user, floor_id=SANITARY_FLOOR, customer_id=doc.get("customer_id"), quotation_id=quotation_id,
            summary="Quotation updated", created_at=update["updated_at"], latest=True,
        )

    # Explicit saves retain the existing detailed event and revision history.
    if not body.silent:
        events: list[tuple[str, str, dict]] = []
        prev_items = doc.get("items", [])
        new_items = update.get("items", prev_items)
        if "items" in update:
            prev_ids = {i["product_id"] for i in prev_items}
            new_ids = {i["product_id"] for i in new_items}
            added = new_ids - prev_ids
            removed = prev_ids - new_ids
            for pid in added:
                match = next((i for i in new_items if i["product_id"] == pid), None)
                if match:
                    events.append(("quotation.product_added", f"Added {match.get('name', 'product')}", {"sku": match.get("sku")}))
            for pid in removed:
                match = next((i for i in prev_items if i["product_id"] == pid), None)
                if match:
                    events.append(("quotation.product_removed", f"Removed {match.get('name', 'product')}", {"sku": match.get("sku")}))
            if not added and not removed and prev_items != new_items:
                events.append(("quotation.product_reordered", "Line items updated", {}))
        if "project_discount_pct" in update or "category_discounts" in update:
            events.append(("quotation.discount_changed", "Discount changed", {
                "project": update.get("project_discount_pct", doc.get("project_discount_pct")),
                "categories": update.get("category_discounts", doc.get("category_discounts")),
            }))
        if "rooms" in update:
            prev = doc.get("rooms", [])
            new = update["rooms"]
            added = [r for r in new if r not in prev]
            removed = [r for r in prev if r not in new]
            for r in added:
                events.append(("quotation.room_created", f"Room '{r}' added", {"room": r}))
            for r in removed:
                events.append(("quotation.room_deleted", f"Room '{r}' removed", {"room": r}))
        if "status" in update:
            events.append((
                "quotation.status_changed",
                f"Status changed to {update['status'].replace('_', ' ')}",
                {"from": doc.get("status"), "to": update["status"]},
            ))
        if "notes" in update:
            events.append(("quotation.saved", "Notes updated", {}))
        if customer_changed_from is not None:
            events.append((
                "quotation.customer_changed",
                f"Customer changed from {customer_changed_from} to {update.get('customer_name')}",
                {"from": customer_changed_from, "to": update.get("customer_name"), "to_customer_id": update.get("customer_id")},
            ))
        if "room_discounts" in update and update["room_discounts"] != (doc.get("room_discounts") or {}):
            events.append(("quotation.discount_changed", "Room discount changed", {"room_discounts": update["room_discounts"]}))
        # revision event captured separately below (already appended to revisions)
        events.append(("quotation.revision_created", f"Revision {len(revisions) + 1} saved", {"reason": body.reason}))

        for etype, summary, payload in events:
            await log_event(
                event_type=etype, entity_type="quotation", entity_id=quotation_id,
                actor=user, floor_id=floor_inherit(doc),
                customer_id=doc.get("customer_id"), quotation_id=quotation_id,
                summary=summary, payload=payload,
            )

    if "status" in update:
        # Event-triggered (not cron) reconciliation — a status change is
        # exactly the moment quotation-stage follow-ups should refresh/close.
        asyncio.create_task(reconcile_followups_admitted())
    return Quotation(**fresh)


async def _apply_line_items_command(
    quotation_id: str,
    items: list[dict],
    *,
    reason: str | None,
    silent: bool,
    user: UserPublic,
    expected_updated_at: str | None = None,
) -> Quotation:
    """Route focused product commands through the canonical PATCH workflow."""
    return await update_quotation(
        quotation_id,
        QuotationUpdate(
            items=[QuotationLineItem(**item) for item in items], reason=reason, silent=silent,
            expected_updated_at=expected_updated_at,
        ),
        user,
    )


@router.post("/{quotation_id}/items", response_model=Quotation)
async def add_quotation_item(
    quotation_id: str,
    body: QuotationLineMutation,
    user: UserPublic = Depends(require_min_role("sales")),
):
    """Add a product to a draft or a still-unfulfilled confirmed order."""
    doc = await get_floor_scoped_or_404(
        db.quotations, quotation_id, user, not_found="Quotation not found", projection={"_id": 0},
    )
    if any(item.get("id") == body.item.id for item in doc.get("items") or []):
        raise HTTPException(status_code=409, detail="This product line already exists on the quotation.")
    updated = await _apply_line_items_command(
        quotation_id, [*doc.get("items", []), body.item.model_dump()],
        reason=body.reason or "Product added", silent=body.silent, user=user,
    )
    await log_event(
        event_type="quotation.product_added", entity_type="quotation", entity_id=quotation_id, actor=user,
        floor_id=floor_inherit(doc), customer_id=doc.get("customer_id"), quotation_id=quotation_id,
        summary=f"Added {body.item.name}", payload={"line_id": body.item.id, "sku": body.item.sku, "source": "product_command"},
    )
    return updated


@router.patch("/{quotation_id}/items/{line_id}", response_model=Quotation)
async def edit_or_swap_quotation_item(
    quotation_id: str,
    line_id: str,
    body: QuotationLineMutation,
    user: UserPublic = Depends(require_min_role("sales")),
):
    """Edit a line or swap it by changing ``item.product_id``.

    Keeping the line id lets the UI retain selection state; the ordered-line
    reconciler preserves the old PO item as cancelled and creates a new PO
    item whenever the product changes.
    """
    doc = await get_floor_scoped_or_404(
        db.quotations, quotation_id, user, not_found="Quotation not found", projection={"_id": 0},
    )
    old = next((item for item in doc.get("items") or [] if item.get("id") == line_id), None)
    if not old:
        raise HTTPException(status_code=404, detail="Quotation product line not found")
    replacement = {**body.item.model_dump(), "id": line_id}
    items = [replacement if item.get("id") == line_id else item for item in doc.get("items") or []]
    action = "swapped" if old.get("product_id") != replacement.get("product_id") else "updated"
    updated = await _apply_line_items_command(
        quotation_id, items, reason=body.reason or f"Product {action}", silent=body.silent, user=user,
    )
    await log_event(
        event_type="quotation.product_swapped" if action == "swapped" else "quotation.product_updated",
        entity_type="quotation", entity_id=quotation_id, actor=user, floor_id=floor_inherit(doc),
        customer_id=doc.get("customer_id"), quotation_id=quotation_id,
        summary=f"{old.get('name')} {action}" if action == "swapped" else f"Updated {replacement.get('name')}",
        payload={"line_id": line_id, "from_product_id": old.get("product_id"), "to_product_id": replacement.get("product_id"), "reason": body.reason},
    )
    return updated


async def _remove_quotation_item(
    quotation_id: str,
    line_id: str,
    body: QuotationLineRemoval,
    user: UserPublic,
    *,
    cancellation: bool,
    document: dict | None = None,
) -> Quotation:
    doc = document or await get_floor_scoped_or_404(
        db.quotations, quotation_id, user, not_found="Quotation not found", projection={"_id": 0},
    )
    removed = next((item for item in doc.get("items") or [] if item.get("id") == line_id), None)
    if not removed:
        raise HTTPException(status_code=404, detail="Quotation product line not found")
    snapshot_version = doc.get("updated_at")
    if not isinstance(snapshot_version, str) or not snapshot_version:
        raise HTTPException(status_code=409, detail="Reopen the saved quotation before removing a product.")
    if body.expected_updated_at is not None and body.expected_updated_at != snapshot_version:
        raise HTTPException(status_code=409, detail="This quotation changed elsewhere. Reopen it before removing a product.")
    if removed.get("included_part_role") == "seat_cover" and removed.get("included_for_line_id"):
        raise HTTPException(status_code=409, detail="Remove the WC to remove its linked seat cover.")
    items = [item for item in doc.get("items") or []
             if item.get("id") != line_id and item.get("included_for_line_id") != line_id]
    action = "Product cancelled" if cancellation else "Product deleted"
    updated = await _apply_line_items_command(
        quotation_id, items, reason=body.reason or action, silent=body.silent, user=user,
        expected_updated_at=snapshot_version,
    )
    await log_event(
        event_type="quotation.product_cancelled" if cancellation else "quotation.product_deleted",
        entity_type="quotation", entity_id=quotation_id, actor=user, floor_id=floor_inherit(doc),
        customer_id=doc.get("customer_id"), quotation_id=quotation_id,
        summary=f"{action}: {removed.get('name')}",
        payload={"line_id": line_id, "product_id": removed.get("product_id"), "sku": removed.get("sku"), "reason": body.reason},
    )
    return updated


@router.post("/{quotation_id}/items/{line_id}/cancel", response_model=Quotation)
async def cancel_quotation_item(
    quotation_id: str,
    line_id: str,
    body: QuotationLineRemoval,
    user: UserPublic = Depends(require_min_role("sales")),
):
    """Cancel a customer product while retaining the linked PO audit line."""
    document = await get_floor_scoped_or_404(
        db.quotations, quotation_id, user, not_found="Quotation not found", projection={"_id": 0},
    )
    return await _remove_quotation_item(quotation_id, line_id, body, user, cancellation=True, document=document)


@router.delete("/{quotation_id}/items/{line_id}", response_model=Quotation)
async def delete_quotation_item(
    quotation_id: str,
    line_id: str,
    body: QuotationLineRemoval,
    user: UserPublic = Depends(require_min_role("sales")),
):
    """Delete a product line; post-order deletes remain auditable in PO history."""
    document = await get_floor_scoped_or_404(
        db.quotations, quotation_id, user, not_found="Quotation not found", projection={"_id": 0},
    )
    return await _remove_quotation_item(quotation_id, line_id, body, user, cancellation=False, document=document)


@router.delete("/{quotation_id}")
async def delete_quotation(
    quotation_id: str,
    user: UserPublic = Depends(require_min_role("manager")),
):
    # A quotation deletion never removes the customer or another quotation.
    from db import client
    from services.customer_deletion import plan_deletion, apply_plan
    from pymongo.read_concern import ReadConcern
    from pymongo.write_concern import WriteConcern
    receipt_id = "quotation-deletion:" + quotation_id

    async def operation(session):
        receipt = await db.settings.find_one({"_id": receipt_id}, session=session)
        if receipt:
            allowed = accessible_floor_ids(user)
            if (receipt.get("actor_id") != user.id or receipt.get("request_floor_id") != user.active_floor_id
                    or (allowed is not None and receipt.get("floor_id") not in allowed)):
                raise HTTPException(404, "Quotation not found")
            return receipt["result"]
        current = await get_floor_scoped_or_404(db.quotations, quotation_id, user,
            not_found="Quotation not found", session=session)
        po_count = await db.purchase_orders.count_documents({"quotation_id": quotation_id, "floor_id": current["floor_id"]}, session=session)
        paid_count = await db.payments.count_documents({"quotation_id": quotation_id, "floor_id": current["floor_id"], "status": "completed"}, session=session)
        if po_count or paid_count or current.get("status") in {"ordered", "won"}:
            raise HTTPException(409, "This quotation has an order or completed payment. To remove all of this customer's data, the owner can use Delete customer data on the Customers page.")
        plan = await plan_deletion(db, quotation=current, session=session)
        deleted = await apply_plan(db, plan, session)
        result = {"ok": True, "quotation_id": quotation_id, "doc_type": current.get("doc_type", "standard"),
                  "deleted": {**deleted, "pending_payments": deleted.get("payments", 0)}}
        # A retry after a lost response can replay the same acknowledgement.
        # Retain owned file references until background cleanup succeeds.
        await db.settings.insert_one({"_id": receipt_id, "id": receipt_id,
            "kind": "customer_deletion_receipt", "completed_at": now_iso(), "actor_id": user.id,
            "floor_id": current["floor_id"], "request_floor_id": user.active_floor_id,
            "pending_private_files": plan["files"], "result": result}, session=session)
        return result

    async with await client.start_session() as session:
        return await session.with_transaction(operation, read_concern=ReadConcern("snapshot"), write_concern=WriteConcern("majority"))


async def _change_quotation_customer(
    quotation_id: str, body: ChangeQuotationCustomer, user: UserPublic, *, action: Literal["replace", "copy"],
) -> Quotation | JSONResponse:
    from db import client

    if body.action != action:
        raise HTTPException(422, "Choose the intended quotation action.")
    if floor_scope_ids(user) != [SANITARY_FLOOR]:
        raise HTTPException(404, "Quotation not found")
    if action == "copy":
        await authorize_staff_resource(user, method="GET", path=f"/api/quotations/{quotation_id}", floor_id=SANITARY_FLOOR)
    cross_floor = body.customer_floor_id is not None and body.customer_floor_id != SANITARY_FLOOR
    contact_method = "POST" if body.new_customer or cross_floor else "GET"
    await authorize_staff_resource(user, method=contact_method, path="/api/customers", floor_id=SANITARY_FLOOR)
    if cross_floor:
        operation = "quotation-cross-floor-customer-link"
        try:
            async with admission(db, exclusive=True, operation=operation, scope=customer_record_scope(body.customer_id)):
                result, changed = await change_quotation_customer(db, client, quotation_id, body, user)
        except AdmissionBusy as error:
            return await admission_busy_response(db, error, operation=operation, exclusive=True)
    else:
        result, changed = await change_quotation_customer(db, client, quotation_id, body, user)
    if changed:
        event_type = "quotation.duplicated" if action == "copy" else "quotation.customer_changed"
        summary = "Quotation copied" if action == "copy" else "Quotation customer replaced"
        await log_event(event_type=event_type, entity_type="quotation", entity_id=result.id,
                        actor=user, floor_id=SANITARY_FLOOR, customer_id=result.customer_id, quotation_id=result.id,
                        summary=summary, created_at=result.updated_at)
    return result


@router.post("/{quotation_id}/change-customer", response_model=Quotation)
async def copy_quotation_for_customer(
    quotation_id: str, body: ChangeQuotationCustomer, user: UserPublic = Depends(require_min_role("sales")),
):
    return await _change_quotation_customer(quotation_id, body, user, action="copy")


@router.patch("/{quotation_id}/change-customer", response_model=Quotation)
async def replace_quotation_customer(
    quotation_id: str, body: ChangeQuotationCustomer, user: UserPublic = Depends(require_min_role("sales")),
):
    return await _change_quotation_customer(quotation_id, body, user, action="replace")


@router.post("/{quotation_id}/duplicate", response_model=Quotation)
async def duplicate_quotation(
    quotation_id: str,
    user: UserPublic = Depends(require_min_role("sales")),
):
    src = await db.quotations.find_one(floor_query(user, {"id": quotation_id}), {"_id": 0})
    if not src:
        raise HTTPException(status_code=404, detail="Quotation not found")

    body = QuotationCreate(
        customer_id=src["customer_id"],
        items=[],
        rooms=src.get("rooms", []),
        notes=src.get("notes"),
        valid_until=src.get("valid_until"),
        project_name=src.get("project_name"),
        phone_snapshot=src.get("phone_snapshot"),
        reference_source=src.get("reference_source"),
        project_discount_pct=src.get("project_discount_pct", 0),
        category_discounts=src.get("category_discounts", {}),
        room_discounts=src.get("room_discounts", {}),
        # A duplicate remains the same document family, but starts a fresh
        # lifecycle as QuotationCreate's default draft status. Losing this
        # field used to turn a copied tile selection/quotation into a
        # standard quotation with the wrong PDF and workflow.
        doc_type=src.get("doc_type") or "standard",
        attended_by=src.get("attended_by"),
        prepared_by=src.get("prepared_by"),
        address_snapshot=src.get("address_snapshot"),
        transportation_fee=src.get("transportation_fee", 0),
        transportation=src.get("transportation"),
    )
    # A copied WC must link to the copied seat cover within the new quotation.
    ids = {i["id"]: str(uuid4()) for i in src.get("items", []) if i.get("id")}
    body.items = [
        QuotationLineItem(
            **({"id": ids[i["id"]]} if i.get("id") else {}),
            product_id=i["product_id"], sku=i["sku"], name=i["name"], image=i.get("image"),
            category_id=i.get("category_id"), room=i.get("room"), area=i.get("area"),
            qty=i["qty"], unit_price=i["unit_price"], mrp=i.get("mrp"),
            finish=i.get("finish"), colour=i.get("colour"),
            included_for_line_id=ids.get(i.get("included_for_line_id")),
            included_qty_per_parent=i.get("included_qty_per_parent"),
            included_part_role=i.get("included_part_role"), availability=i.get("availability"),
            offer_rate=i.get("offer_rate"), rate_box=i.get("rate_box"), quantity_unit=i.get("quantity_unit") or "Box",
            price_basis=i.get("price_basis"),
            size=i.get("size"), rate_sqft=i.get("rate_sqft"), box_sqft=i.get("box_sqft"), pcs_per_box=i.get("pcs_per_box"),
            discount_pct=i.get("discount_pct"),
            notes=i.get("notes"), description=i.get("description"),
            sort_order=i.get("sort_order", 0),
        )
        for i in src.get("items", [])
    ]
    return await create_quotation(body, user)


@router.post("/{quotation_id}/move-to-quotation", response_model=Quotation)
async def move_to_quotation(
    quotation_id: str,
    user: UserPublic = Depends(require_min_role("sales")),
):
    """Move a saved Tiles Selection directly into the Quotation stage.
    Metadata-only: doc_type flips, status resets to draft for a fresh
    pricing pass. `items` (products/area/size/rate_sqft already entered) is
    left completely untouched so everything already filled in at Selection
    carries over automatically — there is nothing to copy, it's the same
    array on the same document."""
    doc = await get_floor_scoped_or_404(
        db.quotations, quotation_id, user, not_found="Quotation not found", projection={"_id": 0},
    )
    require_floor_access(TILES_FLOOR_ID, user)
    if doc.get("floor_id") != TILES_FLOOR_ID:
        raise HTTPException(status_code=400, detail="Tile documents live on Ground Floor only")
    if not can_move_to_quotation(doc.get("doc_type", ""), doc.get("status", "")):
        raise HTTPException(
            status_code=400,
            detail="Only an editable Tiles Selection can be moved to the Quotation stage",
        )
    _require_valid_quotation_financials(doc)
    items = [QuotationLineItem.model_validate(item) for item in doc.get("items") or []]
    products = await _quotation_catalog_products(items, user, floor_id=TILES_FLOOR_ID)
    for item, product in zip(items, products, strict=True):
        if product:
            _require_verified_tile_price(item, product)
    created_at = now_iso()
    result = await db.quotations.update_one(
        {"id": quotation_id, "floor_id": TILES_FLOOR_ID, "doc_type": "tiles_selection",
         "status": doc.get("status"), "updated_at": doc.get("updated_at")},
        {"$set": {"doc_type": "tiles_quotation", "status": "draft", "updated_at": created_at,
                  "quotation_created_at": created_at}},
    )
    if result.matched_count != 1:
        raise HTTPException(409, "This selection changed. Reopen it before moving it to quotation.")
    from services.walkin_service import on_moved_to_quotation
    await on_moved_to_quotation(quotation_id, doc.get("number"))
    asyncio.create_task(reconcile_followups_admitted())
    fresh = await db.quotations.find_one({"id": quotation_id}, {"_id": 0})
    return fresh


@router.get("/tiles/product-history")
async def tiles_product_history(
    customer_id: str, product_id: str,
    user: UserPublic = Depends(get_current_user),
):
    """Most recent tiles line item this customer had for this exact
    product, across any Selection/Quotation (any stage) — powers the
    product picker's "used last time" hint."""
    docs = await db.quotations.find(
        tiles_floor_query(user, {
            "customer_id": customer_id,
            "doc_type": {"$in": list(TILES_DOC_TYPES)},
            "items.product_id": product_id,
        }),
        {"_id": 0, "number": 1, "doc_date": 1, "created_at": 1, "items": 1},
    ).sort("created_at", -1).to_list(20)
    for doc in docs:
        for item in doc.get("items", []):
            if item.get("product_id") == product_id:
                return {
                    "found": True,
                    "quotation_number": doc.get("number"),
                    "doc_date": doc.get("doc_date") or doc.get("created_at"),
                    "size": item.get("size"),
                    "rate_sqft": item.get("rate_sqft"),
                    "rate_box": item.get("rate_box") if item.get("rate_box") is not None else item.get("unit_price"),
                    "price_basis": item.get("price_basis") or ("piece" if str(item.get("quantity_unit") or "").lower() in {"piece", "pieces", "pcs", "pc"} else "sqft"),
                    "pcs_per_box": item.get("pcs_per_box"),
                    "box_sqft": item.get("box_sqft"),
                }
    return {"found": False}


# --- Breakdown (for line + totals transparency) ---
def _breakdown_lines(doc: dict) -> list[dict]:
    """Per-line transparency rows: gross, the effective discount and where it
    came from, and the resulting net."""
    items = [QuotationLineItem(**raw) for raw in doc.get("items", [])]
    rows = _resolve_line_rows(
        items,
        doc.get("project_discount_pct", 0),
        doc.get("category_discounts", {}) or {},
        {k: RoomDiscountCfg(**v) for k, v in (doc.get("room_discounts") or {}).items()},
    )

    lines_out = []
    for it, row in zip(items, rows, strict=True):
        gross, disc = row["gross"], row["disc"]
        net = gross - disc
        # A room-amount line's pct is back-derived from an allocated rupee
        # figure, so it is quantized to 4dp before the display round — the
        # behaviour this endpoint has always had.
        row_pct = round(row["pct"], 4) if row["source"] == "room_amount" else row["pct"]
        lines_out.append({
            "line_id": it.id, "product_id": it.product_id, "sku": it.sku, "name": it.name,
            "room": it.room, "qty": it.qty, "unit_price": it.unit_price, "gross": round(gross, 2),
            "discount_pct": round(row_pct, 2), "discount_source": row["source"].replace("room_amount", "room"),
            "discount_amount": round(disc, 2),
            "net": round(net, 2),
            "total": round(net, 2),
        })
    return lines_out


@router.get("/{quotation_id}/breakdown")
async def quotation_breakdown(quotation_id: str, user: UserPublic = Depends(get_current_user)):
    """How the final numbers were calculated — per line + summary."""
    doc = await get_floor_scoped_or_404(db.quotations, quotation_id, user, not_found="Quotation not found",
        projection={"_id": 0, "floor_id": 1, "deleted_at": 1, "items": 1, "project_discount_pct": 1,
                    "category_discounts": 1, "room_discounts": 1, "transportation_fee": 1, "doc_type": 1})

    project_pct = doc.get("project_discount_pct", 0)
    cat_discs = doc.get("category_discounts", {}) or {}
    room_discs_raw = doc.get("room_discounts", {}) or {}
    room_discs = {k: RoomDiscountCfg(**v) for k, v in room_discs_raw.items()}

    lines_out = _breakdown_lines(doc)
    totals = _tile_totals(
        _recalc([QuotationLineItem(**i) for i in doc.get("items", [])], project_pct, cat_discs, room_discs),
        doc.get("transportation_fee", 0), doc.get("doc_type", "standard"),
    )
    return {
        "lines": lines_out,
        "totals": totals,
        "project_discount_pct": project_pct,
        "category_discounts": cat_discs,
        "room_discounts": room_discs_raw,
        "transportation_fee": doc.get("transportation_fee", 0),
        "transportation": doc.get("transportation"),
    }


def _enriched_items_for_pdf(doc: dict) -> list[dict]:
    """Line items with `discount_pct` overridden to the EFFECTIVE resolved
    pct (product/room/category/project), so the PDF's per-line Disc% column
    always matches the grand total — instead of only ever showing product-
    level overrides and leaving inherited discounts blank."""
    raws = doc.get("items", [])
    rows = _resolve_line_rows(
        [QuotationLineItem(**raw) for raw in raws],
        doc.get("project_discount_pct", 0),
        doc.get("category_discounts", {}) or {},
        {k: RoomDiscountCfg(**v) for k, v in (doc.get("room_discounts") or {}).items()},
    )
    items = [{**raw, "discount_pct": round(row["pct"], 2)} for raw, row in zip(raws, rows, strict=True)]
    if doc.get("floor_id") == "first-floor" and (doc.get("doc_type") or "standard") == "standard":
        # The commercial summary sums unrounded discounts, including flat-room
        # allocations. Carry those amounts through PDF rendering as well.
        for item, row in zip(items, rows, strict=True):
            item.update(discount_pct=row["pct"], _pdf_discount_amount=row["disc"])
    if doc.get("doc_type") != "tiles_quotation":
        for item in items:
            if item.get("offer_rate") is None:
                item["offer_rate"] = item.get("rate_sqft") if item.get("rate_sqft") is not None else item.get("unit_price")
    return items


async def _pdf_items(doc: dict) -> list[dict]:
    """Return discount-enriched rows with current media and legacy tile finishes."""
    items = await _canonicalize_item_images(
        doc.get("items", []), floor_inherit(doc), include_candidates=True,
        include_tile_finishes=doc.get("doc_type") in TILES_DOC_TYPES,
    )
    return _enriched_items_for_pdf({**doc, "items": items})


async def _diagram_items(items: list[dict], floor_id: str) -> list[dict]:
    """Attach diagrams from the current product whose SKU still matches the line."""
    ids = {item.get("product_id") for item in items if item.get("product_id")}
    if not ids:
        return items
    products = await db.products.find(
        {"id": {"$in": list(ids)}, "floor_id": floor_id},
        {"_id": 0, "id": 1, "sku": 1, "images": 1, "dimension_image_urls": 1, "seat_cover_image_urls": 1},
    ).to_list(len(ids))
    by_id = {product["id"]: product for product in products}
    result = []
    for item in items:
        product = by_id.get(item.get("product_id"))
        if product and str(product.get("sku") or "").strip() == str(item.get("sku") or "").strip():
            # Older concealed articles can carry images on the product itself
            # without product_media rows. Keep their exact SKU visible in both
            # PDF and PPT; never substitute a family representative's picture.
            fallback_image = next((url for url in product.get("images") or [] if str(url or "").strip()), None)
            result.append({**item,
                "image": item.get("image") or fallback_image,
                "dimension_image_urls": product.get("dimension_image_urls") or [],
                "seat_cover_image_urls": product.get("seat_cover_image_urls") or [],
            })
        else:
            result.append({**item, "dimension_image_urls": [], "seat_cover_image_urls": []})
    return result


# --- PDF branding (Settings > Company + Settings > PDF, merged) -----------
async def _pdf_branding() -> dict:
    """Merge Settings > Company + Settings > PDF into the flat dict
    pdf_generator.build_quotation_pdf expects. Every key falls back to the
    same value that used to be hardcoded in pdf_generator.py, so a quotation
    PDF renders identically until someone actually edits these in Settings."""
    company = await db.settings.find_one({"key": "company"}, {"_id": 0}) or {}
    pdf = await db.settings.find_one({"key": "pdf"}, {"_id": 0}) or {}
    return {
        "footer_company_name": pdf.get("footer_company_name") or company.get("name") or "Buildcon House",
        "footer_phone": pdf.get("footer_phone") or company.get("phone") or "+91 99099 06652",
        "footer_email": pdf.get("footer_email") or company.get("email") or "buildconhouse10@gmail.com",
        "footer_tagline": pdf.get("footer_tagline") or company.get("tagline") or "One Destination. Infinite Possibilities.",
        "terms_text": pdf.get("terms_text"),
        "signature_name": pdf.get("signature_name"),
        "signature_title": pdf.get("signature_title"),
        "show_watermark": pdf.get("show_watermark", True),
        "company_address": company.get("address"),
    }


def _pdf_content_disposition(filename: str) -> str:
    # Starlette encodes headers as Latin-1; RFC 5987 retains Unicode names.
    return f"attachment; filename=\"quotation.pdf\"; filename*=UTF-8''{quote(filename, safe='')}"


# --- Official PDF command (staff) ---
@router.get("/{quotation_id}/pptx")
async def quotation_pptx(quotation_id: str, user: UserPublic = Depends(get_current_user)):
    """Download the customer's image-only room and area presentation."""
    doc = await get_floor_scoped_or_404(db.quotations, quotation_id, user, not_found="Quotation not found", projection={"_id": 0})
    if (doc.get("doc_type") or "standard") != "standard":
        raise HTTPException(status_code=400, detail="Product PPT is available for sanitary quotations")
    items = await _diagram_items(await _canonicalize_item_images(doc.get("items", []), floor_inherit(doc)), floor_inherit(doc))
    try:
        ppt = await run_in_threadpool(build_product_ppt, {**doc, "items": items})
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    filename = presentation_filename(doc.get("customer_name") or "Customer")
    return StreamingResponse(
        iter([ppt]),
        media_type="application/vnd.openxmlformats-officedocument.presentationml.presentation",
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename)}"},
    )


async def _build_quotation_file(
    doc: dict, customer: dict, include_dimensions: bool = False, *, validate_tile_document: bool = True,
) -> tuple[bytes, str]:
    """Use the same PDF render contract for downloads and customer snapshots."""
    doc_type = doc.get("doc_type") or "standard"
    if validate_tile_document:
        _require_tiles_quotation_address(
            doc_type, doc.get("address_snapshot"),
            historical_source=bool((doc.get("quotation_import") or {}).get("source_type") == "provided_pdf"),
        )
    doc = dict(doc)
    await hydrate_referrers(db, [doc])
    branding = await _pdf_branding()
    pdf_items = await _pdf_items(doc)
    if doc_type not in TILES_DOC_TYPES:
        pdf_items = await _diagram_items(pdf_items, doc.get("floor_id"))
    if doc_type == "tiles_selection" and validate_tile_document:
        _require_tile_item_images(pdf_items)
    if doc_type == "tiles_selection":
        pdf_bytes = await _render_pdf(build_tiles_selection_pdf, {**doc, "items": pdf_items}, customer, branding)
        filename = tiles_pdf_filename(doc)
    elif doc_type == "tiles_quotation":
        pdf_bytes = await _render_pdf(build_tiles_quotation_pdf, {**doc, "items": pdf_items}, customer, branding)
        filename = tiles_pdf_filename(doc)
    else:
        pdf_doc = {**doc, "items": pdf_items, "include_dimensions": include_dimensions}
        pdf_bytes = await _render_pdf(build_quotation_pdf, pdf_doc, customer, branding)
        filename = quotation_pdf_filename(doc.get("customer_name") or customer.get("name"), doc)
    return pdf_bytes, filename


async def _build_quotation_excel_file(doc: dict, customer: dict) -> tuple[bytes, str]:
    """Share the template renderer between builder and customer PO Final."""
    if (doc.get("doc_type") or "standard") != "standard":
        raise HTTPException(status_code=400, detail="Quotation Excel is available for sanitary quotations")
    document = {**doc, "items": await _canonicalize_item_images(doc.get("items", []), floor_inherit(doc))}
    await hydrate_referrers(db, [document])
    try:
        data = await run_in_threadpool(build_quotation_excel, document, customer)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return data, quotation_excel_filename(doc.get("customer_name") or customer.get("name"))


def _excel_response(data: bytes, filename: str) -> StreamingResponse:
    return StreamingResponse(iter([data]), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename)}", "Cache-Control": "private, no-store"})


@router.get("/{quotation_id}/xlsx")
async def quotation_xlsx(quotation_id: str, user: UserPublic = Depends(get_current_user)):
    doc = await get_floor_scoped_or_404(db.quotations, quotation_id, user, not_found="Quotation not found", projection={"_id": 0})
    customer = await db.customers.find_one({"id": doc["customer_id"], "floor_id": floor_inherit(doc)}, {"_id": 0, "password_hash": 0}) or {}
    if doc.get("doc_type") == "tiles_quotation" and doc.get("floor_id") == TILES_FLOOR_ID:
        items = await _canonicalize_item_images(doc.get("items", []), floor_inherit(doc), include_candidates=True)
        try:
            data = await run_in_threadpool(build_tiles_quotation_excel, {**doc, "items": items}, customer)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return _excel_response(data, quotation_excel_filename(doc.get("customer_name") or customer.get("name")))
    return _excel_response(*await _build_quotation_excel_file(doc, customer))


@router.get("/{quotation_id}/portal-xlsx")
async def portal_xlsx(quotation_id: str, cust: CustomerPublic = Depends(get_current_customer)):
    doc = await db.quotations.find_one({"id": quotation_id, "customer_id": cust.id}, {"_id": 0})
    if not doc:
        raise HTTPException(status_code=404, detail="Quotation not found")
    return _excel_response(*await _build_quotation_excel_file(doc, cust.model_dump()))


@router.get("/{quotation_id}/pdf")
async def quotation_pdf(quotation_id: str, include_dimensions: bool = False, user: UserPublic = Depends(get_current_user)):
    """Build the PDF, then journal QuotationGenerated before dispatching automation.

    The PDF is the primary output. Its outbox record is committed first; timeline
    and follow-up handlers only run after that commit succeeds.
    """
    doc = await get_floor_scoped_or_404(db.quotations, quotation_id, user, not_found="Quotation not found", projection={"_id": 0})
    customer = await db.customers.find_one(
        {"id": doc["customer_id"], "floor_id": doc.get("floor_id")}, {"_id": 0, "password_hash": 0},
    ) or {}
    doc_type = doc.get("doc_type") or "standard"
    _require_tiles_quotation_address(
        doc_type, doc.get("address_snapshot"),
        historical_source=bool((doc.get("quotation_import") or {}).get("source_type") == "provided_pdf"),
    )
    pdf_bytes, filename = await _build_quotation_file(doc, customer, include_dimensions)
    revision = len(doc.get("revisions") or [])
    key = f"quotation-generated:{quotation_id}:revision:{revision}"
    event = await db.event_outbox.find_one({"idempotency_key": key}, {"_id": 0})
    if not event:
        from db import client
        try:
            async with await client.start_session() as session:
                async with session.start_transaction():
                    event = await enqueue_after_primary_commit(
                        event_type=EVENT_QUOTATION_GENERATED,
                        idempotency_key=key,
                        payload={"quotation_id": quotation_id, "revision": revision},
                        actor=user,
                        session=session,
                    )
        except Exception as exc:
            # A unique-index collision is an idempotent duplicate request.
            event = await db.event_outbox.find_one({"idempotency_key": key}, {"_id": 0})
            if not event:
                raise HTTPException(status_code=500, detail=f"Could not journal quotation generation: {exc}") from exc
    try:
        await dispatch_event(event["id"])
    except Exception:
        # The outbox row is already durable. Its worker will retry follow-up
        # automation; a transient dispatcher failure must not discard the PDF.
        logger.exception("Quotation PDF outbox dispatch deferred: quotation_id=%s", quotation_id)
    async def sanitary_file():
        # Deliver the known-length response before the optional storage copy.
        # Archiving remains inside the same ASGI request and admission token.
        yield pdf_bytes
        from services.mutation_admission import finish_on_cancel
        from services.sanitary_sales_pdf import save_quotation_pdf

        try:
            await finish_on_cancel(save_quotation_pdf(db, doc, pdf_bytes, filename))
        except Exception as exc:
            logger.warning("Sanitary staff PDF archive unavailable (%s)", type(exc).__name__)

    headers = {"Content-Disposition": _pdf_content_disposition(filename)}
    if doc.get("floor_id") == "first-floor" and doc_type == "standard":
        headers.update({
            "Content-Length": str(len(pdf_bytes)),
            "Content-Encoding": "identity",
            "Cache-Control": "private, no-store",
        })
        return StreamingResponse(sanitary_file(), media_type="application/pdf", headers=headers)
    return StreamingResponse(
        iter([pdf_bytes]),
        media_type="application/pdf",
        headers=headers,
    )


# --- PDF (customer portal; intentionally read-only) ---
@router.get("/{quotation_id}/portal-pdf")
async def portal_pdf(quotation_id: str, cust: CustomerPublic = Depends(get_current_customer)):
    doc = await db.quotations.find_one({"id": quotation_id, "customer_id": cust.id}, {"_id": 0})
    if not doc:
        raise HTTPException(status_code=404, detail="Quotation not found")
    pdf_bytes, filename = await _build_quotation_file(doc, cust.model_dump(), validate_tile_document=False)
    return StreamingResponse(iter([pdf_bytes]), media_type="application/pdf", headers={"Content-Disposition": _pdf_content_disposition(filename)})


# --- PDF of a previous revision snapshot (customer portal; read-only) ---
@router.get("/{quotation_id}/portal-pdf/revision/{revision_no}")
async def portal_pdf_revision(
    quotation_id: str, revision_no: int, cust: CustomerPublic = Depends(get_current_customer),
):
    doc = await db.quotations.find_one({"id": quotation_id, "customer_id": cust.id}, {"_id": 0})
    if not doc:
        raise HTTPException(status_code=404, detail="Quotation not found")
    rev = next((r for r in portal_revisions(doc) if r.get("revision_no") == revision_no), None)
    if not rev:
        raise HTTPException(status_code=404, detail="Revision not found")
    snapshot = rev.get("snapshot") or {}
    # The snapshot only carries items/discounts/totals — NOT a timestamp —
    # so without this override every revision PDF silently showed the
    # CURRENT quotation's created_at (i.e. every revision looked dated the
    # same day the quote was first created, not the day that revision was
    # actually generated).
    merged = {**doc, **snapshot, "created_at": rev.get("created_at") or doc.get("created_at")}
    room_discs = {k: RoomDiscountCfg(**v) for k, v in (merged.get("room_discounts") or {}).items()}
    totals = _recalc(
        [QuotationLineItem(**i) for i in merged.get("items", [])],
        merged.get("project_discount_pct", 0),
        merged.get("category_discounts", {}) or {},
        room_discs,
    )
    if merged.get("doc_type") in TILES_DOC_TYPES:
        totals = _tile_totals(totals, merged.get("transportation_fee") or 0, merged["doc_type"])
    pdf_bytes, filename = await _build_quotation_file({**merged, **totals}, cust.model_dump(), validate_tile_document=False)
    return StreamingResponse(iter([pdf_bytes]), media_type="application/pdf", headers={"Content-Disposition": _pdf_content_disposition(filename)})


# --- Brand-filtered PDF (customer portal; read-only) ---
@router.get("/{quotation_id}/portal-pdf/brand/{brand_id}")
async def portal_pdf_brand(
    quotation_id: str, brand_id: str, cust: CustomerPublic = Depends(get_current_customer),
):
    doc = await db.quotations.find_one({"id": quotation_id, "customer_id": cust.id}, {"_id": 0})
    if not doc:
        raise HTTPException(status_code=404, detail="Quotation not found")
    items = doc.get("items", [])
    product_ids = list({item["product_id"] for item in items})
    products = await db.products.find(
        {"id": {"$in": product_ids}}, {"_id": 0, "id": 1, "brand_id": 1},
    ).to_list(len(product_ids) + 5)
    brand_by_product = {p["id"]: p.get("brand_id") for p in products}
    is_unassigned = brand_id == "unassigned"
    filtered = [
        it for it in items
        if (
            brand_by_product.get(it["product_id"]) is None
            if is_unassigned
            else brand_by_product.get(it["product_id"]) == brand_id
        )
    ]
    if not filtered:
        raise HTTPException(status_code=404, detail="No items for this brand on this quotation")
    room_discs = {k: RoomDiscountCfg(**v) for k, v in (doc.get("room_discounts") or {}).items()}
    totals = _recalc(
        [QuotationLineItem(**i) for i in filtered],
        doc.get("project_discount_pct", 0),
        doc.get("category_discounts", {}) or {},
        room_discs,
    )
    filtered_doc = {**doc, **totals, "items": filtered}
    if doc.get("doc_type") in TILES_DOC_TYPES:
        filtered_doc.update(transportation_fee=None, transportation=None)
    pdf_bytes, filename = await _build_quotation_file(filtered_doc, cust.model_dump(), validate_tile_document=False)
    return StreamingResponse(iter([pdf_bytes]), media_type="application/pdf", headers={"Content-Disposition": _pdf_content_disposition(filename)})


# =============================================================================
# Place Order command — primary quotation state + EventOutbox; no side effects.
# =============================================================================
class PlaceOrderConfirmPayload(BaseModel):
    """Retained API shape; downstream defaults are selected by the OrderPlaced handler."""
    supplier_by_brand: dict[str, str] = {}
    notes_by_brand: dict[str, str] = {}
    expected_delivery_at: str | None = None
    project_name: str | None = None
    catalog_price_choice: Literal["keep", "latest"] | None = None
    catalog_price_token: str | None = None


def _require_active_sales_quotation(doc: dict) -> None:
    if doc.get("status") in {"lost", "rejected", "cancelled"}:
        raise HTTPException(status_code=409, detail="This quotation is closed. Duplicate it to start a new quotation before placing an order.")
    if doc.get("customer_outcome") in {"won", "lost"}:
        raise HTTPException(
            status_code=409,
            detail="This quotation has a recorded customer outcome. Duplicate it to start a new quotation before placing an order.",
        )


async def _godown_matches(doc: dict) -> list[dict]:
    """Return reusable sanitary stock for otherwise-to-be-produced lines."""
    # Returned sanitary material is deliberately isolated from Ground Floor
    # tile documents (which have their own logistics godown workflow).
    if doc.get("floor_id") != "first-floor":
        return []
    wanted = [line for line in doc.get("items", []) if not line.get("godown_stock_id")]
    product_ids = list({line.get("product_id") for line in wanted if line.get("product_id")})
    if not product_ids:
        return []
    lots = await db.godown_stock.find(
        {"floor_id": doc.get("floor_id"), "product_id": {"$in": product_ids}, "available_qty": {"$gt": 0},
         "archived": {"$ne": True}, "quantity_missing": {"$ne": True}},
        {"_id": 0, "id": 1, "product_id": 1, "available_qty": 1, "loaned_out_qty": 1, "source_customer_name": 1, "transferred_at": 1},
    ).sort("transferred_at", 1).to_list(500)
    available: dict[str, float] = {}
    sources: dict[str, list[dict]] = {}
    for lot in lots:
        product_id = str(lot["product_id"])
        free_qty = max(0.0, float(lot.get("available_qty") or 0) - float(lot.get("loaned_out_qty") or 0))
        available[product_id] = available.get(product_id, 0.0) + free_qty
        sources.setdefault(product_id, []).append(lot)
    return [{
        "line_id": line.get("id"), "product_id": line.get("product_id"), "sku": line.get("sku"), "name": line.get("name"),
        "requested_qty": float(line.get("qty") or 0), "available_qty": available.get(str(line.get("product_id")), 0.0),
        "replaceable_qty": min(float(line.get("qty") or 0), available.get(str(line.get("product_id")), 0.0)),
        "source_customers": list(dict.fromkeys(lot.get("source_customer_name") or "Unknown customer" for lot in sources.get(str(line.get("product_id")), []))),
    } for line in wanted if available.get(str(line.get("product_id")), 0.0) > 0]


async def _brand_grouped_preview(doc: dict) -> dict:
    items = doc.get("items", [])
    if not items:
        return {"quotation_id": doc["id"], "quotation_number": doc.get("number"), "brands": []}
    product_ids = list({item["product_id"] for item in items})
    products = await db.products.find({"id": {"$in": product_ids}}, {"_id": 0, "id": 1, "brand_id": 1}).to_list(len(product_ids) + 5)
    product_map = {product["id"]: product for product in products}
    brand_ids = list({product.get("brand_id") for product in products if product.get("brand_id")})
    brands = await db.brands.find({"id": {"$in": brand_ids}}, {"_id": 0}).to_list(len(brand_ids) + 5)
    brand_map = {brand["id"]: brand for brand in brands}
    # Resolve the SAME effective (post product/room/category/project
    # discount) per-line total that the OrderPlaced automation will use for
    # the real Purchase Order's unit_cost — so this review screen never
    # shows a different number than what actually gets created.
    net_by_line = per_line_net_amounts(doc)
    grouped: dict[str, dict] = {}
    for item in items:
        brand_id = product_map.get(item["product_id"], {}).get("brand_id") or "__unassigned__"
        group = grouped.setdefault(brand_id, {"brand_id": None if brand_id == "__unassigned__" else brand_id, "brand_name": brand_map.get(brand_id, {}).get("name", "Unassigned"), "items": [], "subtotal": 0.0})
        qty = float(item.get("qty") or 0)
        net_total = net_by_line.get(item.get("id"))
        unit_cost = round(net_total / qty, 2) if net_total is not None and qty else float(item.get("unit_price") or 0)
        group["items"].append({**item, "unit_cost": unit_cost})
        group["subtotal"] += qty * unit_cost
    cards = [{**group, "subtotal": round(group["subtotal"], 2), "item_count": len(group["items"])} for group in grouped.values()]
    # Purchase-order cards represent material subtotals, while the customer
    # quotation total also includes transport. The review screen must show
    # the same grand total that will be journaled as the payment/customer-order
    # amount; otherwise Place Order appears to change the price by freight.
    return {"quotation_id": doc["id"], "quotation_number": doc.get("number"), "doc_type": doc.get("doc_type", "standard"), "customer_id": doc.get("customer_id"), "customer_name": doc.get("customer_name"), "brands": sorted(cards, key=lambda card: card["brand_name"]), "total_value": round(float(doc.get("grand_total") or sum(card["subtotal"] for card in cards)), 2), "godown_matches": await _godown_matches(doc)}


@router.post("/{quotation_id}/use-godown-stock")
async def use_godown_stock(quotation_id: str, user: UserPublic = Depends(require_min_role("sales"))):
    """Replace matching open-quotation quantities with reserved godown lots.

    The customer-facing price and room stay unchanged; only fulfilment changes.
    A partial match splits the original line so the unmatched remainder still
    creates a supplier PO, while each reserved part becomes an In Box item.
    """
    doc = await get_floor_scoped_or_404(db.quotations, quotation_id, user, not_found="Quotation not found", projection={"_id": 0})
    if doc.get("floor_id") != "first-floor":
        raise HTTPException(status_code=404, detail="Godown stock replacement is only available for sanitary quotations")
    if doc.get("status") not in {"draft", "sent", "approved"}:
        raise HTTPException(status_code=409, detail="Godown stock can only replace products on an open quotation")
    _require_valid_quotation_financials(doc)
    output: list[dict] = []
    replacements = 0
    for raw in doc.get("items", []):
        remaining = float(raw.get("qty") or 0)
        if raw.get("godown_stock_id") or remaining <= 0:
            output.append(raw); continue
        lots = await db.godown_stock.find({"floor_id": doc.get("floor_id"), "product_id": raw.get("product_id"), "available_qty": {"$gt": 0}, "archived": {"$ne": True}, "quantity_missing": {"$ne": True}}, {"_id": 0}).sort("transferred_at", 1).to_list(100)
        for lot in lots:
            if remaining <= 1e-6: break
            qty = min(remaining, max(0.0, float(lot.get("available_qty") or 0) - float(lot.get("loaned_out_qty") or 0)))
            if qty <= 0:
                continue
            at = now_iso()
            allocation = {"id": str(uuid4()), "quotation_id": doc["id"], "quotation_number": doc.get("number"), "customer_id": doc.get("customer_id"), "customer_name": doc.get("customer_name"), "qty": qty, "allocated_at": at, "allocated_by": user.id, "allocated_by_name": user.full_name}
            claimed = await db.godown_stock.find_one_and_update({"id": lot["id"], "floor_id": doc.get("floor_id"), "archived": {"$ne": True}, "quantity_missing": {"$ne": True}, "$expr": {"$gte": [
                {"$subtract": [{"$ifNull": ["$available_qty", 0]}, {"$ifNull": ["$loaned_out_qty", 0]}]}, qty,
            ]}}, {"$inc": {"available_qty": -qty}, "$push": {"allocations": allocation}, "$set": {"updated_at": at}}, return_document=ReturnDocument.AFTER)
            if not claimed:
                continue
            replacement = {**raw, "id": str(uuid4()), "qty": qty, "godown_stock_id": lot["id"], "godown_allocation_id": allocation["id"], "godown_source_customer_name": lot.get("source_customer_name"), "godown_source_purchased_at": lot.get("source_purchased_at"), "godown_transferred_at": lot.get("transferred_at"), "godown_allocated_at": at}
            output.append(replacement)
            remaining = round(remaining - qty, 4); replacements += 1
        if remaining > 1e-6:
            output.append({**raw, "qty": remaining})
    if not replacements:
        raise HTTPException(status_code=409, detail="Matching godown stock is no longer available")
    # Splitting one quoted line into a godown line plus a supplier remainder
    # changes line ids and quantities. Re-stamp the denormalized analytics
    # values so their sum still equals the quotation total.
    output = stamp_net_amounts(
        output,
        doc.get("project_discount_pct", 0) or 0,
        doc.get("category_discounts", {}) or {},
        doc.get("room_discounts", {}) or {},
    )
    _require_valid_quotation_financials({**doc, "items": output})
    await db.quotations.update_one({"id": quotation_id}, {"$set": {"items": output, "updated_at": now_iso()}})
    await log_event(event_type="godown_stock.replaced_on_quotation", entity_type="quotation", entity_id=quotation_id, actor=user, floor_id=doc.get("floor_id"), customer_id=doc.get("customer_id"), quotation_id=quotation_id, summary=f"Reserved {replacements} godown stock lot(s) for {doc.get('customer_name')}", payload={"replacements": replacements})
    return {"replacements": replacements, "godown_matches": await _godown_matches({**doc, "items": output})}


@router.get("/{quotation_id}/place-order/preview")
async def place_order_preview(quotation_id: str, user: UserPublic = Depends(require_min_role("sales"))):
    doc = await get_floor_scoped_or_404(db.quotations, quotation_id, user, not_found="Quotation not found", projection={"_id": 0})
    _require_active_sales_quotation(doc)
    if not can_place_order(doc.get("doc_type", "standard"), doc.get("status", "draft")):
        raise HTTPException(status_code=400, detail="Move the selection to a quotation before placing the order")
    if not doc.get("items"):
        raise HTTPException(status_code=400, detail="Cannot place order — quotation has no items")
    _require_tiles_quotation_address(doc.get("doc_type", "standard"), doc.get("address_snapshot"))
    return {**await _brand_grouped_preview(doc), "price_review": await price_review(doc, db.products)}


@router.post("/{quotation_id}/place-order/confirm")
async def place_order_confirm(quotation_id: str, body: PlaceOrderConfirmPayload, user: UserPublic = Depends(require_min_role("sales"))):
    """Commit OrderPlaced once, then dispatch idempotent secondary automation."""
    # Authorize retries as well: an existing outbox row must not bypass floor access.
    initial = await get_floor_scoped_or_404(db.quotations, quotation_id, user, not_found="Quotation not found", projection={"_id": 0, "id": 1, "floor_id": 1, "customer_outcome": 1})
    _require_active_sales_quotation(initial)
    key = f"order-placed:{quotation_id}"
    event = await db.event_outbox.find_one({"idempotency_key": key}, {"_id": 0})
    if not event:
        from db import client
        try:
            async with await client.start_session() as session:
                async with session.start_transaction():
                    doc = await get_floor_scoped_or_404(
                        db.quotations, quotation_id, user, not_found="Quotation not found",
                        projection={"_id": 0}, session=session,
                    )
                    _require_active_sales_quotation(doc)
                    if not can_place_order(doc.get("doc_type", "standard"), doc.get("status", "draft")):
                        raise HTTPException(status_code=400, detail="Move the selection to a quotation before placing the order")
                    if not doc.get("items"):
                        raise HTTPException(status_code=400, detail="Cannot place order — quotation has no items")
                    _require_tiles_quotation_address(doc.get("doc_type", "standard"), doc.get("address_snapshot"))
                    if doc.get("doc_type") in TILES_DOC_TYPES and any(
                        item.get("quantity_unit") == "Sq. Ft." for item in doc["items"]
                    ):
                        raise HTTPException(422, "This quotation is saved in square feet. Before placing the order, confirm the supplier’s box coverage and update the affected quotation lines with the required boxes.")
                    _require_valid_quotation_financials(doc)
                    review = await price_review(doc, db.products, session=session)
                    items = apply_price_choice(doc, review, body.catalog_price_choice, body.catalog_price_token)
                    price_patch = {}
                    if review["changes"]:
                        if body.catalog_price_choice == "latest":
                            typed_items = _normalize_tile_items([QuotationLineItem(**raw) for raw in items], doc.get("doc_type", "standard"))
                            room_discounts = {key: RoomDiscountCfg(**value) for key, value in (doc.get("room_discounts") or {}).items()}
                            price_patch = _tile_totals(_recalc(typed_items, doc.get("project_discount_pct") or 0, doc.get("category_discounts") or {}, room_discounts), doc.get("transportation_fee") or 0, doc.get("doc_type", "standard"))
                            price_patch["items"] = stamp_net_amounts([item.model_dump() for item in typed_items], doc.get("project_discount_pct") or 0, doc.get("category_discounts") or {}, doc.get("room_discounts") or {})
                        price_patch["catalog_price_decision"] = {"choice": body.catalog_price_choice, "at": now_iso(), "by": user.id, "changes": review["changes"]}
                    _require_valid_quotation_financials({**doc, **price_patch})
                    await db.quotations.update_one(
                        {"id": quotation_id, "floor_id": doc.get("floor_id")},
                        {"$set": {**price_patch, "status": "ordered", "updated_at": now_iso(), **_ordered_at_patch(doc, "ordered")}},
                        session=session,
                    )
                    await _complete_order_notebook_followups(doc, session=session)
                    await _complete_pre_confirmation_followups(
                        quotation_id, doc.get("number"), session=session, floor_id=doc.get("floor_id"),
                        creator_id=doc.get("created_by"), creator_name=doc.get("created_by_name"),
                        customer_id=doc.get("customer_id"),
                    )
                    event = await enqueue_after_primary_commit(
                        event_type=EVENT_ORDER_PLACED,
                        idempotency_key=key,
                        payload={"quotation_id": quotation_id, "project_name": body.project_name, "expected_delivery_at": body.expected_delivery_at},
                        actor=user,
                        session=session,
                    )
        except HTTPException:
            raise
        except Exception as exc:
            event = await db.event_outbox.find_one({"idempotency_key": key}, {"_id": 0})
            if not event:
                raise HTTPException(status_code=500, detail=f"Could not journal order placement: {exc}") from exc
    try:
        result = await dispatch_event(event["id"])
    except Exception as exc:
        # The order itself is already journaled (event_outbox row committed
        # above) — a handler failure here is a retryable automation error,
        # not a failed order. Without this, an unhandled exception (e.g. the
        # DuplicateKeyError this exact endpoint hit in production) propagates
        # past FastAPI's normal error handling and can surface to the browser
        # as a raw connection failure instead of a JSON body the frontend's
        # `toast.error(e?.detail || ...)` can read — i.e. no visible message
        # at all, not even the "Could not place order" fallback.
        raise HTTPException(status_code=500, detail=f"Order was placed but automation failed: {exc}") from exc
    asyncio.create_task(reconcile_followups_admitted())
    return {"quotation_id": quotation_id, "idempotent": event.get("status") == "completed", **result}


@router.get("/{quotation_id}/workflow-status")
async def workflow_status(
    quotation_id: str,
    user: UserPublic = Depends(require_min_role("sales")),
):
    """Read-only audit projection for the transactional quotation workflow."""
    quotation = await db.quotations.find_one(floor_query(user, {"id": quotation_id}), {"_id": 0})
    if not quotation:
        raise HTTPException(status_code=404, detail="Quotation not found")
    floor_id = quotation.get("floor_id")
    events = await db.event_outbox.find({"payload.quotation_id": quotation_id, "floor_id": floor_id}, {"_id": 0}).sort("created_at", 1).to_list(50)
    purchase_orders = await db.purchase_orders.find({"quotation_id": quotation_id, "floor_id": floor_id}, {"_id": 0}).sort("created_at", 1).to_list(100)
    payments = await db.payments.find({"quotation_id": quotation_id, "floor_id": floor_id}, {"_id": 0}).sort("created_at", 1).to_list(100)
    timeline = await db.activity_events.find({"quotation_id": quotation_id, "floor_id": floor_id, "automation_key": {"$exists": True}}, {"_id": 0}).sort("created_at", 1).to_list(100)
    followups = await db.followups.find({"quotation_id": quotation_id, "floor_id": floor_id, "automation_key": {"$exists": True}}, {"_id": 0}).sort("created_at", 1).to_list(100)
    return {"quotation_id": quotation_id, "quotation_total": round(float(quotation.get("grand_total") or 0), 2), "events": events, "purchase_orders": purchase_orders, "payments": payments, "timeline": timeline, "followups": followups}


class QuotationWhatsAppSendInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    message: str = Field(min_length=1, max_length=1024)
    expected_updated_at: str = Field(max_length=64)
    idempotency_key: str = Field(min_length=16, max_length=100)
    include_dimensions: bool = False
    followup_days: FollowupDays | None = None


def _needs_quotation_send_schedule(doc: dict) -> bool:
    return (
        doc.get("status", "draft") in {"draft", "pending_approval"}
        and doc.get("doc_type") != "tiles_selection"
        and not doc.get("customer_outcome")
        and not doc.get("sent_at")
    )


async def _quotation_recipient(doc: dict):
    from services.quotation_shares import whatsapp_phone
    customer = await db.customers.find_one(
        {"id": doc["customer_id"], "floor_id": doc.get("floor_id")}, {"_id": 0, "password_hash": 0},
    )
    if not customer:
        raise HTTPException(status_code=404, detail="Customer not found")
    return doc, customer, whatsapp_phone(doc.get("phone_snapshot") if doc.get("customer_change_phone") else customer.get("phone"))


@router.post("/{quotation_id}/whatsapp-draft")
async def quotation_whatsapp_draft(quotation_id: str, include_dimensions: bool = False,
                                   user: UserPublic = Depends(get_current_user)):
    """Prepare file delivery metadata; never mint a customer-facing link."""
    from services.whatsapp_delivery import configured
    doc = await get_floor_scoped_or_404(db.quotations, quotation_id, user,
                                      not_found="Quotation not found", projection={"_id": 0})
    doc, customer, phone = await _quotation_recipient(doc)
    # Sharing a local PDF remains available when a contact number/provider is absent.
    filename = (tiles_pdf_filename(doc) if doc.get("doc_type") in TILES_DOC_TYPES
                else quotation_pdf_filename(doc.get("customer_name") or customer.get("name"), doc))
    return {"id": doc["id"], "floor_id": doc.get("floor_id"), "phone": phone,
            "customer_name": customer.get("name") or doc.get("customer_name") or "Customer",
            "filename": filename, "expected_updated_at": doc.get("updated_at", ""),
            "include_dimensions": include_dimensions, "direct_send_configured": configured(),
            "needs_followup_schedule": _needs_quotation_send_schedule(doc)}


@router.post("/{quotation_id}/whatsapp-send")
async def send_quotation_whatsapp(quotation_id: str, body: QuotationWhatsAppSendInput,
                                 user: UserPublic = Depends(get_current_user)):
    from services.whatsapp_delivery import send_document
    doc = await get_floor_scoped_or_404(db.quotations, quotation_id, user,
                                      not_found="Quotation not found", projection={"_id": 0})
    doc, customer, phone = await _quotation_recipient(doc)
    if body.expected_updated_at != doc.get("updated_at", ""):
        raise HTTPException(409, "This quotation changed. Close sharing and prepare the PDF again.")
    if not phone:
        raise HTTPException(422, "Add a valid WhatsApp phone number to the customer's contact details first")
    needs_schedule = _needs_quotation_send_schedule(doc)
    if needs_schedule:
        try:
            quotation_send_schedule(datetime.now(timezone.utc), body.followup_days)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
    data, filename = await _build_quotation_file(doc, customer, body.include_dimensions)
    receipt = await send_document(pdf_bytes=data, filename=filename, recipient_phone=phone,
                                  message=body.message, idempotency_key=body.idempotency_key,
                                  floor_id=doc["floor_id"], source_id=doc["id"], actor_id=user.id)
    if (
        receipt.get("status") in {"accepted", "sent", "delivered", "read"}
        and needs_schedule
    ):
        # Delivery authorizes export only. Enforce update separately and keep
        # a provider-accepted receipt visible if the status write cannot finish.
        from auth import authorize_staff_resource
        try:
            await require_min_role("sales")(user)
            await authorize_staff_resource(
                user, method="POST", path=f"/api/quotations/{quotation_id}/mark-sent", floor_id=doc["floor_id"],
            )
            submitted_at = receipt.get("submitted_at") or receipt.get("updated_at")
            await _record_quotation_sent(
                quotation_id, MarkQuotationSentInput(
                    expected_updated_at=body.expected_updated_at, followup_days=body.followup_days,
                ), user,
                sent_at=datetime.fromisoformat(submitted_at) if submitted_at else None,
            )
        except Exception as exc:
            logger.warning("Quotation delivery accepted but send state could not be recorded: %s", type(exc).__name__)
            receipt["quotation_mark_pending_error"] = "WhatsApp accepted the PDF. Check the saved quotation status and mark it as sent if it is still a draft."
    return receipt


# Existing expiring capabilities remain readable for compatibility; new sharing
# actions above deliver PDF files and do not create public capability URLs.
@router.api_route("/shared-pdf/{token}", methods=["GET", "HEAD"])
async def shared_quotation_pdf(token: str):
    from services.quotation_shares import read_share
    pdf_bytes, filename = await read_share(token)
    return StreamingResponse(iter([pdf_bytes]), media_type="application/pdf", headers={
        "Content-Disposition": _pdf_content_disposition(filename),
        "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
    })


@router.delete("/{quotation_id}/whatsapp-draft")
async def revoke_quotation_whatsapp_drafts(quotation_id: str, user: UserPublic = Depends(get_current_user)):
    from services.quotation_shares import revoke_shares
    doc = await get_floor_scoped_or_404(db.quotations, quotation_id, user, not_found="Quotation not found")
    await revoke_shares(doc["id"], doc.get("floor_id"))
    return {"revoked": True}
