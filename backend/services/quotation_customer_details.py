"""Resolve a selected customer's address choices from authorized, exact-ID records."""
import asyncio

from fastapi import HTTPException

from auth import authorize_staff_resource
from services.canonical_customers import LIVE_CUSTOMER
from services.floor_data_reset import VISIBLE_CUSTOMER
from services.referrer_identity import hydrate_referrers


def text(value):
    return value.strip() if isinstance(value, str) else ""


def address_choices(customer, quotes=(), projects=()):
    choices = {}

    def add(address, source, *, city=None, site=None, reference=None):
        address = text(address)
        if not address:
            return
        key = " ".join(address.casefold().split())
        choices.setdefault(key, {"address": address, "source": source, "city": text(city),
                                 "site": text(site), "reference": text(reference)})

    add(customer.get("address"), "customer", city=customer.get("city"), site=customer.get("property_name"))
    for project in projects:
        details = project.get("crm_details") or {}
        add(details.get("site_address"), "project", city=details.get("city"),
            site=details.get("project_site"), reference=project.get("reference"))
    for quote in quotes:
        add(quote.get("address_snapshot"), "quotation", site=quote.get("project_name"),
            reference=quote.get("doc_number") or quote.get("number"))
    options = list(choices.values())
    return {
        "addresses": options,
        # A past document is evidence of use, and requires an explicit choice.
        "default_address": options[0]["address"] if len(options) == 1 and options[0]["source"] != "quotation" else None,
    }


async def history(database, user, customer):
    floor = customer["floor_id"]
    identity = customer["id"]

    async def read(collection, path, fields, extra=None):
        try:
            await authorize_staff_resource(user, method="GET", path=path, floor_id=floor)
        except HTTPException as error:
            if error.status_code in {403, 404}:
                return []
            raise
        query = {"floor_id": floor, "customer_id": identity, **LIVE_CUSTOMER}
        if extra is not None:
            query = {"$and": [query, extra]}
        return await database[collection].find(query, {"_id": 0, **dict.fromkeys(fields, 1)}).sort(
            [("updated_at", -1), ("id", 1)]).limit(50).to_list(50)

    async def kitchen():
        if floor != "second-floor":
            return []
        from services.customer_search import account_scope
        from services import kitchen_access
        actor = account_scope(user, floor)
        try:
            await kitchen_access.require_capability(database, actor, "view")
        except HTTPException as error:
            if error.status_code in {403, 404}:
                return []
            raise
        return await read("kitchen_projects", "/api/kitchen-projects", ("crm_details.site_address", "crm_details.city",
                          "crm_details.project_site", "reference"), kitchen_access.scope_query(actor, {}))

    quotes, projects = await asyncio.gather(
        read("quotations", "/api/quotations", ("address_snapshot", "project_name", "number", "doc_number"),
             {"address_snapshot": {"$type": "string", "$ne": ""}}),
        kitchen(),
    )
    return address_choices(customer, quotes, projects)


async def customer_details(database, user, identity):
    floor = user.active_floor_id
    if not floor:
        raise HTTPException(403, "Select a department before choosing a customer")
    await authorize_staff_resource(user, method="GET", path="/api/customers", floor_id=floor)
    customer = await database.customers.find_one({"id": identity, "floor_id": floor, **LIVE_CUSTOMER, **VISIBLE_CUSTOMER},
        {"_id": 0, **dict.fromkeys(("id", "floor_id", "name", "phone", "address", "city", "property_name",
                                   "referrer_id", "referrer_name", "referrer_type", "referrer_company"), 1)})
    if not customer:
        raise HTTPException(404, "Customer not found")
    from services.kitchen_access import require_customer
    await require_customer(database, user, customer, "view")
    await hydrate_referrers(database, [customer])
    return {"customer": customer, **await history(database, user, customer)}
