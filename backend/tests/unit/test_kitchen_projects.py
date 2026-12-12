"""Kitchen foundation invariants using a hermetic persistence double.

Independent Mongo tests prove the real query/constraint/HTTP boundaries.
"""
import copy
import re

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from pymongo.errors import DuplicateKeyError

from models import UserPublic
from models_kitchen import CreateProject, LeadFields, MetadataPayload, ProjectCommand
from services import kitchen_projects
from services.kitchen_projects import KitchenProjectService


def create_request(**data):
    return CreateProject(**data)


def matches(doc, query):
    def field(path):
        value = doc
        for key in path.split("."):
            value = value.get(key) if isinstance(value, dict) else None
        return value
    for key, expected in query.items():
        if key == "$and":
            if not all(matches(doc, part) for part in expected):
                return False
        elif key == "$or":
            if not any(matches(doc, part) for part in expected):
                return False
        elif isinstance(expected, dict):
            if "$regex" in expected and re.search(expected["$regex"], str(field(key) or "")) is None:
                return False
            if "$exists" in expected and (field(key) is not None) != expected["$exists"]:
                return False
            if "$ne" in expected and field(key) == expected["$ne"]:
                return False
            if "$lt" in expected and (field(key) is None or field(key) >= expected["$lt"]):
                return False
        elif field(key) != expected:
            return False
    return True


class Cursor:
    def __init__(self, rows):
        self.rows = copy.deepcopy(rows)
    def sort(self, *args):
        return self
    def max_time_ms(self, _milliseconds):
        return self
    def limit(self, limit):
        self.rows = self.rows[:limit]
        return self
    def skip(self, count):
        self.rows = self.rows[count:]
        return self
    async def to_list(self, length):
        return self.rows[:length]


class Collection:
    def __init__(self):
        self.rows = []
    async def find_one(self, query, projection=None):
        return next((copy.deepcopy(row) for row in self.rows if matches(row, query)), None)
    def find(self, query, projection=None):
        return Cursor([row for row in self.rows if matches(row, query)])
    async def insert_one(self, doc):
        if any(row.get("_id") == doc.get("_id") for row in self.rows):
            raise DuplicateKeyError("Duplicate _id")
        self.rows.append(copy.deepcopy(doc))
    async def replace_one(self, query, replacement):
        from types import SimpleNamespace
        for i, row in enumerate(self.rows):
            if matches(row, query):
                self.rows[i] = copy.deepcopy(replacement)
                return SimpleNamespace(matched_count=1)
        return SimpleNamespace(matched_count=0)
    async def count_documents(self, query):
        return len([row for row in self.rows if matches(row, query)])
    async def update_one(self, query, update):
        from types import SimpleNamespace
        for row in self.rows:
            if matches(row, query):
                for operation, fields in update.items():
                    for path, value in fields.items():
                        target = row
                        segments = path.split(".")
                        for segment in segments[:-1]:
                            target = target.setdefault(segment, {})
                        key = segments[-1]
                        if operation == "$set":
                            target[key] = value
                        elif operation == "$inc":
                            target[key] = target.get(key, 0) + value
                        elif operation == "$unset":
                            target.pop(key, None)
                return SimpleNamespace(matched_count=1)
        return SimpleNamespace(matched_count=0)


class Database:
    def __init__(self):
        self.kitchen_projects = Collection()
        self.kitchen_configuration = Collection()
        self.customers = Collection()
        self.users = Collection()
        self.access_grants = Collection()


@pytest.fixture
def setup():
    database = Database()
    database.customers.rows = [{"id": "customer-a", "name": "Customer A", "phone": "+91 90000 00000", "address": "Site A", "floor_id": "second-floor"}]
    database.users.rows = [{"id": "staff-a", "full_name": "Staff A", "role": "sales", "active": True, "floor_ids": ["second-floor"]}]
    owner = UserPublic(id="owner", full_name="Owner", role="owner", active_floor_id="second-floor")
    return database, KitchenProjectService(database), owner


def cmd(version, command, payload=None, key=None):
    return ProjectCommand(expected_version=version, idempotency_key=key or f"command:{version}:{command}", command=command, payload=payload or {})


@pytest.mark.asyncio
async def test_create_replay_preserves_customer_and_allows_second_project(setup):
    database, service, owner = setup
    body = create_request(customer_id="customer-a", idempotency_key="creation-a", lead={"budget": "125.10"})
    first = await service.create(owner, body)
    replay = await service.create(owner, body)
    second = await service.create(owner, create_request(customer_id="customer-a", idempotency_key="creation-b"))
    assert first["id"] == replay["id"] != second["id"]
    assert replay["replayed"] is True
    assert first["customer_id"] == second["customer_id"] == "customer-a"
    assert len(database.customers.rows) == 1
    assert len(database.kitchen_projects.rows) == 2
    assert first["lead"]["budget"] == "125.10"
    assert first["project_reference"] == first["reference"] and first["project_reference"]
    assert second["duplicate_review"]["status"] == "pending"
    assert "command_receipts" not in first and "creation_fingerprint" not in first
    with pytest.raises(HTTPException) as different:
        await service.create(owner, create_request(customer_id="customer-a", idempotency_key="creation-a", lead={"budget": "125.11"}))
    assert different.value.status_code == 409


@pytest.mark.asyncio
async def test_inline_lead_intake_creates_one_customer_and_preserves_identity_through_conversion(setup):
    database, service, owner = setup
    body = create_request(customer={"name": "New kitchen enquiry", "phone": "+91 98888 00123", "address": "New site"},
                          idempotency_key="inline-create")
    first = await service.create(owner, body)
    replay = await service.create(owner, body)
    assert first["id"] == replay["id"] and replay["replayed"]
    assert len(database.customers.rows) == 2
    contact = next(row for row in database.customers.rows if row["id"] == first["customer_id"])
    assert contact["floor_id"] == "second-floor" and "email" not in contact
    assert contact["kitchen_reference_reserved"] is True
    assert {key: first["customer"][key] for key in ("id", "name", "phone", "address")} == {"id": contact["id"], "name": "New kitchen enquiry", "phone": "+91 98888 00123", "address": "New site"}
    converted = await service.command(owner, first["id"], cmd(1, "convert"))
    assert converted["customer_id"] == first["customer_id"] and converted["customer"] == first["customer"]
    assert len(database.customers.rows) == 2


@pytest.mark.asyncio
async def test_inline_intake_preserves_separate_same_phone_identity_without_overwriting_or_crossing_floors(setup):
    database, service, owner = setup
    original = copy.deepcopy(database.customers.rows[0])
    body = create_request(customer={"name": "Typed alternative", "phone": "9000000000", "address": "Another location"},
                          idempotency_key="inline-reuse")
    created = await service.create(owner, body)
    assert created["customer_id"] != original["id"] and created["customer"]["name"] == "Typed alternative"
    assert created["customer"]["address"] == "Another location"
    assert database.customers.rows[0] == original and len(database.customers.rows) == 2
    replay = await service.create(owner, body)
    assert replay["customer_id"] == created["customer_id"] and len(database.customers.rows) == 2
    separate = await service.create(owner, create_request(customer=body.customer.model_dump(), idempotency_key="inline-distinct-operation"))
    assert separate["customer_id"] != created["customer_id"] and len(database.customers.rows) == 3
    assert separate["duplicate_review"]["status"] == "pending"
    database.customers.rows.append({"_id": "other-floor", "id": "other-floor", "name": "Sanitary customer",
                                    "phone": "9888800123", "floor_id": "first-floor"})
    other = await service.create(owner, create_request(customer={"name": "Kitchen customer", "phone": "9888800123", "address": "Kitchen site"},
                                                       idempotency_key="inline-floor"))
    assert other["customer_id"] != "other-floor" and other["customer"]["name"] == "Kitchen customer"


@pytest.mark.asyncio
async def test_inline_intake_retry_after_project_write_failure_reuses_created_customer(setup, monkeypatch):
    database, service, owner = setup
    body = create_request(customer={"name": "New enquiry", "phone": "9888800123", "address": "New site"}, idempotency_key="inline-recovery")
    insert = database.kitchen_projects.insert_one
    async def unavailable(_):
        raise RuntimeError("Synthetic write interruption")
    monkeypatch.setattr(database.kitchen_projects, "insert_one", unavailable)
    with pytest.raises(RuntimeError):
        await service.create(owner, body)
    assert len(database.customers.rows) == 2 and not database.kitchen_projects.rows
    saved_contact = database.customers.rows[-1]["id"]
    monkeypatch.setattr(database.kitchen_projects, "insert_one", insert)
    recovered = await service.create(owner, body)
    assert recovered["customer_id"] == saved_contact
    assert len(database.customers.rows) == 2 and len(database.kitchen_projects.rows) == 1


@pytest.mark.asyncio
async def test_inline_intake_validates_before_writes_and_keeps_same_phone_contacts_distinct(setup):
    database, service, owner = setup
    staff = UserPublic(id="staff-a", full_name="Staff A", role="sales", custom_access=True, floor_ids=["second-floor"], active_floor_id="second-floor")
    body = create_request(customer={"name": "New enquiry", "phone": "9888800123", "address": "New site"}, idempotency_key="inline-permission")
    with pytest.raises(HTTPException):
        await service.create(staff, body)
    with pytest.raises(HTTPException):
        await service.create(owner, body.model_copy(update={"lead": LeadFields(status="Lost")}))
    assert len(database.customers.rows) == 1 and not database.kitchen_projects.rows
    database.customers.rows.append({**database.customers.rows[0], "id": "existing-duplicate"})
    created = await service.create(owner, create_request(customer={"name": "Any name", "phone": "9000000000", "address": "Another site"},
                                                        idempotency_key="inline-ambiguous"))
    assert created["customer_id"] not in {"customer-a", "existing-duplicate"}
    assert len(database.customers.rows) == 3 and len(database.kitchen_projects.rows) == 1



@pytest.mark.asyncio
@pytest.mark.parametrize("address", [None, "", "  "])
async def test_intake_requires_address_before_any_customer_or_project_write(setup, address):
    database, service, owner = setup
    body = create_request(customer={"name": "New enquiry", "phone": "9888800123", "address": address},
                          idempotency_key="missing-inline-address")
    with pytest.raises(HTTPException) as invalid:
        await service.create(owner, body)
    assert invalid.value.status_code == 422 and "address" in invalid.value.detail
    assert len(database.customers.rows) == 1 and not database.kitchen_projects.rows
    database.customers.rows[0]["address"] = address
    with pytest.raises(HTTPException) as invalid:
        await service.create(owner, create_request(customer_id="customer-a", idempotency_key="missing-saved-address"))
    assert invalid.value.status_code == 422 and "update the existing customer" in invalid.value.detail
    assert len(database.customers.rows) == 1 and not database.kitchen_projects.rows
    assert not database.customers.rows[0].get("kitchen_reference_reserved")


@pytest.mark.asyncio
@pytest.mark.parametrize("address", [None, "", "  ", "absent"])
async def test_intake_fills_explicit_existing_legacy_missing_address_and_replays_without_rewriting_contact(setup, address):
    database, service, owner = setup
    contact = database.customers.rows[0]
    if address == "absent":
        contact.pop("address")
    else:
        contact["address"] = address
    original = copy.deepcopy(contact)
    details = {"customer_id": contact["id"], "customer_address": "Typed address"}
    body = create_request(**details, idempotency_key="missing-address-repair")
    result = await service.create(owner, body)
    replay = await service.create(owner, body)
    assert result["customer_id"] == original["id"] == replay["customer_id"]
    assert result["customer"]["address"] == contact["address"] == "Typed address"
    assert {key: contact[key] for key in original if key != "address"} == {key: value for key, value in original.items() if key != "address"}
    assert replay["replayed"] and len(database.kitchen_projects.rows) == len(database.customers.rows) == 1
    contact["address"] = "Later canonical edit"
    await service.create(owner, body)
    assert contact["address"] == "Later canonical edit"


@pytest.mark.asyncio
async def test_intake_does_not_overwrite_address_changed_during_reservation(setup, monkeypatch):
    database, service, owner = setup
    database.customers.rows[0]["address"] = None
    update = database.customers.update_one
    async def concurrent_update(query, changes):
        database.customers.rows[0]["address"] = "Concurrent address"
        return await update(query, changes)
    monkeypatch.setattr(database.customers, "update_one", concurrent_update)
    body = create_request(customer_id="customer-a", customer_address="Typed address",
                          idempotency_key="address-race")
    with pytest.raises(HTTPException) as changed:
        await service.create(owner, body)
    assert changed.value.status_code == 409
    assert database.customers.rows[0]["address"] == "Concurrent address"
    assert not database.kitchen_projects.rows
    monkeypatch.setattr(database.customers, "update_one", update)
    retry = await service.create(owner, body)
    assert retry["customer"]["address"] == "Concurrent address"


@pytest.mark.asyncio
async def test_address_requirement_preserves_existing_creation_replay_and_historical_work(setup):
    database, service, owner = setup
    body = create_request(customer_id="customer-a", idempotency_key="historic-address")
    first = await service.create(owner, body)
    database.customers.rows[0]["address"] = None
    database.kitchen_projects.rows[0]["customer"]["address"] = None
    replay = await service.create(owner, body)
    assert replay["id"] == first["id"] and replay["replayed"]
    converted = await service.command(owner, first["id"], cmd(1, "convert"))
    assert converted["stage"] == "visit" and len(database.kitchen_projects.rows) == 1


@pytest.mark.asyncio
async def test_optional_existing_address_preserves_old_creation_fingerprints(setup):
    database, service, owner = setup
    body = create_request(customer_id="customer-a", idempotency_key="old-address-contract")
    first = await service.create(owner, body)
    old_fields = body.model_dump(exclude={
        "idempotency_key", "customer", "assigned_to", "customer_address",
        "identity_source_customer_id", "identity_source_floor_id",
        "visit", "interest_status", "separate_customer",
    })
    for field in ("referrer_id", "referrer_name", "referrer_type", "referrer_company"):
        if old_fields["lead"].get(field) is None:
            old_fields["lead"].pop(field, None)
    assert database.kitchen_projects.rows[0]["creation_fingerprint"] == kitchen_projects.fingerprint(old_fields)
    replay = await service.create(owner, body)
    assert replay["id"] == first["id"] and replay["replayed"]


def test_lead_requires_one_customer_source_and_valid_inline_identity():
    for payload in ({}, {"customer_id": "a", "customer": {"name": "A", "phone": "123"}},
                    {"customer": {"name": " ", "phone": "123"}},
                    {"customer": {"name": "A", "phone": "---"}},
                    {"customer": {"name": "A", "phone": "123", "floor_id": "first-floor"}},
                    {"customer": {"name": "A", "phone": "123"}, "customer_address": "Unbound address"}):
        with pytest.raises(ValidationError):
            CreateProject(idempotency_key="invalid-inline", **payload)


@pytest.mark.asyncio
async def test_visited_gate_retries_stale_versions_and_atomic_history(setup):
    database, service, owner = setup
    first = await service.create(owner, create_request(customer_id="customer-a", idempotency_key="creation-a"))
    converted = await service.command(owner, first["id"], cmd(1, "convert"))
    assert converted["stage"] == "visit" and converted["customer_id"] == first["customer_id"]
    with pytest.raises(HTTPException) as missing:
        await service.command(owner, first["id"], cmd(2, "advance_stage", {"target_stage": "cad"}))
    assert missing.value.status_code == 422
    assert database.kitchen_projects.rows[0]["version"] == 2
    visit = cmd(2, "save_visit", {"status": "Visited", "requirements": "New kitchen", "visit_date": "2026-10-19", "interested": True})
    saved = await service.command(owner, first["id"], visit)
    replay = await service.command(owner, first["id"], visit)
    assert replay["version"] == saved["version"] == 3 and replay["replayed"]
    with pytest.raises(HTTPException) as stale:
        await service.command(owner, first["id"], cmd(2, "metadata", {"target_completion_date": "2026-10-19"}))
    assert stale.value.status_code == 409
    advanced = await service.command(owner, first["id"], cmd(3, "advance_stage", {"target_stage": "cad"}))
    assert advanced["site_visit_count"] == advanced["design_revision_count"] == 0
    assert advanced["stage"] == "cad" and advanced["version"] == 4
    assert len(database.kitchen_projects.rows[0]["command_receipts"]) == len(advanced["activity"]) == 4
    assert advanced["activity"][2]["payload"]["changes"]["visit"]["before"]["status"] == "Scheduled"
    with pytest.raises(HTTPException) as unknown:
        await service.command(owner, first["id"], cmd(4, "advance_stage", {"target_stage": "design"}))
    assert unknown.value.status_code == 422 and "CAD" in unknown.value.detail


@pytest.mark.asyncio
async def test_permission_scope_customer_floor_and_assignment(setup):
    database, service, owner = setup
    first = await service.create(owner, create_request(customer_id="customer-a", idempotency_key="creation-a"))
    staff = UserPublic(id="staff-a", full_name="Staff A", role="sales", floor_ids=["second-floor"], active_floor_id="second-floor")
    assert (await service.get(staff, first["id"]))["id"] == first["id"]
    assert first["permissions"]["can_assign"] is True
    first = await service.command(owner, first["id"], cmd(1, "assign", {"stage": "lead", "user_id": "staff-a"}))
    assert first["assigned_to"] == "staff-a"
    with pytest.raises(HTTPException) as denied_assignment:
        await service.command(staff, first["id"], cmd(first["version"], "assign", {"stage": "lead", "user_id": None}))
    assert denied_assignment.value.status_code == 403
    saved = await service.command(staff, first["id"], cmd(first["version"], "edit_lead", {"notes": "No assignment needed"}))
    assert saved["lead"]["notes"] == "No assignment needed"
    own = await service.create(staff, create_request(customer_id="customer-a", idempotency_key="staff-create"))
    assert own["assignments"] == {} and own["permissions"]["can_update"]
    denied = UserPublic(id="denied", full_name="No access", role="sales", custom_access=True,
                        floor_ids=["second-floor"], active_floor_id="second-floor")
    with pytest.raises(HTTPException) as forbidden:
        await service.get(denied, first["id"])
    assert forbidden.value.status_code == 403
    database.customers.rows[0]["floor_id"] = "first-floor"
    with pytest.raises(HTTPException) as other_floor:
        await service.create(owner, create_request(customer_id="customer-a", idempotency_key="creation-b"))
    assert other_floor.value.status_code == 404


@pytest.mark.asyncio
async def test_unconfigured_policy_and_aggregate_bound_fail_without_writes(setup, monkeypatch):
    database, service, owner = setup
    policy = await service.public_policy(owner)
    assert not policy["production"]["require_manager_approval"] and policy["production"]["require_advance"]
    assert not policy["closure"]["require_manager_approval"] and not policy["department_manager_user_ids"]
    assert policy["identity_timing"] == "creation" and policy["files"]["max_bytes"] == 25_000_000
    assert database.kitchen_configuration.rows == []
    monkeypatch.setattr(kitchen_projects, "MAX_AGGREGATE_BYTES", 10)
    with pytest.raises(HTTPException) as too_large:
        await service.create(owner, create_request(customer_id="customer-a", idempotency_key="creation-a"))
    assert too_large.value.status_code == 413 and not database.kitchen_projects.rows


@pytest.mark.asyncio
async def test_stored_production_approval_policy_resolves_without_migration_or_history_rewrite(setup):
    database, service, owner = setup
    stored = {"_id": kitchen_projects.POLICY_ID, "version": 7, "decision_contract": kitchen_projects.DECISION_CONTRACT,
        "department_manager_user_ids": ["staff-a"], "production": {"require_manager_approval": True},
        "activity": [{"id": "historical-adoption", "production": {"require_manager_approval": True}}]}
    database.kitchen_configuration.rows = [copy.deepcopy(stored)]
    policy = await service.public_policy(owner)
    assert policy["version"] == 7 and not policy["production"]["require_manager_approval"]
    assert policy["production"]["require_advance"] and not policy["closure"]["require_manager_approval"]
    assert policy["closure"]["manager_user_ids"] == ["staff-a"]
    assert database.kitchen_configuration.rows == [stored]


def test_strict_dates_money_and_command_fields():
    assert LeadFields(budget="1.2").budget == "1.20"
    for value in (1.2, "NaN", "-1", "1.001", "Infinity"):
        with pytest.raises(ValidationError):
            LeadFields(budget=value)
    for value in ("2026-02-30", "19/10/2026", "20261019"):
        with pytest.raises(ValidationError):
            LeadFields(lead_date=value)
    with pytest.raises(ValidationError):
        MetadataPayload(deadline="2026-10-19T09:30:00")
    with pytest.raises(ValidationError):
        create_request(customer_id="customer-a", idempotency_key="creation-a", site_visit_count=9)
    assert MetadataPayload(target_completion_date="2026-10-19").target_completion_date == "2026-10-19"
    with pytest.raises(ValidationError):
        MetadataPayload(next_action="Call customer")
    with pytest.raises(ValidationError):
        MetadataPayload(deadline="2026-10-19T04:00:00+00:00")
    assert create_request(customer_id="customer-a", idempotency_key="creation-a", assigned_to="staff-a").assigned_to == "staff-a"


@pytest.mark.asyncio
async def test_customer_tombstone_excludes_creation_and_success_pins_identity(setup):
    database, service, owner = setup
    database.customers.rows[0]["kitchen_delete_token"] = "concurrent-delete"
    with pytest.raises(HTTPException) as blocked:
        await service.create(owner, create_request(customer_id="customer-a", idempotency_key="creation-a"))
    assert blocked.value.status_code == 409 and database.kitchen_projects.rows == []
    database.customers.rows[0].pop("kitchen_delete_token")
    await service.create(owner, create_request(customer_id="customer-a", idempotency_key="creation-a"))
    assert database.customers.rows[0]["kitchen_reference_reserved"] is True


@pytest.mark.asyncio
async def test_mandatory_lead_identity_fields_reject_before_customer_pin(setup):
    database, service, owner = setup
    for key, value in (("name", "  "), ("phone", "--")):
        original = database.customers.rows[0][key]
        database.customers.rows[0][key] = value
        with pytest.raises(HTTPException) as invalid:
            await service.create(owner, create_request(customer_id="customer-a", idempotency_key=f"missing-{key}"))
        assert invalid.value.status_code == 422 and not database.kitchen_projects.rows
        database.customers.rows[0][key] = original
    created = await service.create(owner, create_request(customer_id="customer-a", idempotency_key="creation-a"))
    converted = await service.command(owner, created["id"], cmd(1, "convert"))
    saved = await service.command(owner, created["id"], cmd(2, "save_visit", {"status": "Visited", "interested": True, "requirements": "Layout"}))
    assert converted["version"] == 2 and saved["visit"]["requirements"] == "Layout"
    advanced = await service.command(owner, created["id"], cmd(3, "advance_stage", {"target_stage": "cad"}))
    assert advanced["visit"]["visit_date"] is None  # optional/unknown date is not invented


@pytest.mark.asyncio
@pytest.mark.parametrize("site", [None, "", "  "])
async def test_lead_without_site_creates_saves_and_converts_with_legacy_required_policy(setup, monkeypatch, site):
    database, service, owner = setup
    original_policy = service.policy
    async def legacy_policy(**kwargs):
        policy = await original_policy(**kwargs)
        policy["required_fields"] = {"lead": ["site_location"]}
        return policy
    monkeypatch.setattr(service, "policy", legacy_policy)
    created = await service.create(owner, create_request(customer_id="customer-a", idempotency_key="without-site", lead={"site_location": site}))
    saved = await service.command(owner, created["id"], cmd(1, "edit_lead", {"notes": "Customer requirements", "lead_date": "2026-10-29"}))
    assert saved["lead"]["notes"] == "Customer requirements" and saved["lead"]["lead_date"] == "2026-10-29"
    assert saved["lead"]["site_location"] == (site.strip() if isinstance(site, str) else site)
    converted = await service.command(owner, created["id"], cmd(2, "convert"))
    assert converted["stage"] == "visit" and converted["lead"] == saved["lead"]


def test_policy_files_and_required_fields_are_whitelisted():
    from models_kitchen import ConfigurePolicy
    for patch in ({"required_fields": {"lead": ["made_up"]}}, {"required_fields": {"lead": ["site_location"]}}, {"required_fields": {"made_up": []}},
                  {"files": {"allowed_types": ["text/html"], "max_bytes": 100}},
                  {"files": {"allowed_types": ["application/pdf"], "max_bytes": True}},
                  {"files": {"allowed_types": ["application/pdf"], "max_bytes": 25_000_001}}):
        with pytest.raises(ValidationError):
            ConfigurePolicy(expected_version=1, **patch)


@pytest.mark.asyncio
async def test_policy_admission_excludes_configuration_and_releases_on_error(setup):
    from models_kitchen import ConfigurePolicy
    database, service, owner = setup
    async with service.admission(owner, "update"):
        internal = database.kitchen_configuration.rows[0]
        assert internal["active_command_count"] == 1 and len(internal["command_admissions"]) == 1
        with pytest.raises(HTTPException) as occupied:
            await service.configure(owner, ConfigurePolicy(expected_version=1, decision_contract="2026-10-20", cad_require_received=True))
        assert occupied.value.status_code == 409
        public = await service.public_policy(owner)
        assert "active_command_count" not in public and "command_admissions" not in public
    assert database.kitchen_configuration.rows[0]["active_command_count"] == 0
    await service.configure(owner, ConfigurePolicy(expected_version=1, decision_contract="2026-10-20", cad_require_received=True))
    with pytest.raises(RuntimeError):
        async with service.admission(owner, "update"):
            raise RuntimeError("Synthetic failure before aggregate write")
    assert database.kitchen_configuration.rows[0]["active_command_count"] == 0
    assert database.kitchen_configuration.rows[0]["command_admissions"] == {}


@pytest.mark.asyncio
async def test_policy_admission_releases_exact_token_when_cancelled(setup):
    import asyncio
    database, service, owner = setup
    admitted = asyncio.Event()
    async def pending():
        async with service.admission(owner, "update"):
            admitted.set()
            await asyncio.Event().wait()
    task = asyncio.create_task(pending())
    await admitted.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert database.kitchen_configuration.rows[0]["active_command_count"] == 0
    assert database.kitchen_configuration.rows[0]["command_admissions"] == {}


@pytest.mark.parametrize("stage,command,payload", [
    ("order", "order_advance", {"received": True, "amount": "5.00", "date": "2026-10-18"}),
    ("production", "production_update", {"status": "In Production", "start_date": "2026-10-18"}),
    ("installation", "installation_update", {"status": "In Progress", "start_date": "2026-10-19"}),
    ("installation", "site_visit", {"actual": True, "date": "2026-10-20"}),
])
def test_actual_work_dates_follow_confirmed_stage_dates(setup, stage, command, payload):
    from services import kitchen_workflow
    _, _, owner = setup
    project = {"stage": stage, "orders": [{"id": "order", "status": "Confirmed", "order_date": "2026-10-19", "final_amount": "10.00"}],
               "production": {"status": "Completed", "completion_date": "2026-10-20"},
               "installation": {"status": "In Progress", "start_date": "2026-10-21"}}
    if stage == "production":
        project["production"] = {"status": "Not Started"}
    with pytest.raises(HTTPException) as invalid:
        kitchen_workflow.apply(project, command, payload, {}, owner, "now", kitchen_projects.validate)
    assert invalid.value.status_code == 422


def test_order_document_first_attachment_preserves_commercial_agreement(setup):
    from services import kitchen_workflow
    _, _, owner = setup
    project = {"stage": "order", "orders": [{"id": "order", "status": "Confirmed", "final_amount": "125.10"}],
               "attachments": [{"id": "confirmation"}]}
    kitchen_workflow.apply(project, "order_document", {"attachment_id": "confirmation"}, {}, owner, "now", kitchen_projects.validate)
    assert project["orders"][0]["confirmation_document_id"] == "confirmation"
    assert project["orders"][0]["final_amount"] == "125.10"
    with pytest.raises(HTTPException):
        kitchen_workflow.apply(project, "order_document", {"attachment_id": "confirmation"}, {}, owner, "now", kitchen_projects.validate)


def test_design_and_quotation_documents_require_a_project_file_or_https_reference():
    from models_kitchen import DesignPresentation, QuotationReceived
    from services.kitchen_workflow import document
    project = {"attachments": [{"id": "own-file"}]}
    for model, fields in ((DesignPresentation, {"presentation_date": "2026-10-21"}),
                          (QuotationReceived, {"design_version_id": "design", "received_date": "2026-10-21", "amount": "10.01"})):
        for payload in (fields, {**fields, "url": ""}, {**fields, "attachment_id": "foreign-file"}):
            with pytest.raises((HTTPException, ValidationError)):
                document(project, model(**payload))
        assert document(project, model(**fields, attachment_id="own-file"))["attachment_id"] == "own-file"
        assert document(project, model(**fields, url="https://example.test/reference.pdf"))["url"] == "https://example.test/reference.pdf"


def office_bytes(extension, additions=None, *, main=None):
    """Small synthetic OOXML packages, never client documents."""
    import io
    import zipfile
    part = "word/document.xml" if extension == ".docx" else "xl/workbook.xml"
    namespace = "http://schemas.openxmlformats.org/wordprocessingml/2006/main" if extension == ".docx" else "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    kind = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml" if extension == ".docx" else "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"
    root = "document" if extension == ".docx" else "workbook"
    values = {"[Content_Types].xml": f'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/{part}" ContentType="{kind}"/></Types>',
              "_rels/.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>',
              part: main or f'<{root} xmlns="{namespace}"/>'}
    values.update(additions or {})
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as package:
        for name, value in values.items():
            package.writestr(name, value)
    return output.getvalue()


@pytest.mark.parametrize("extension,mime,data", [
    (".pdf", "application/pdf", b"%PDF-1.4\nSynthetic"),
    (".jpg", "image/jpeg", b"\xff\xd8\xff\xe0Synthetic"),
    (".png", "image/png", b"\x89PNG\r\n\x1a\nSynthetic"),
    (".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", None),
    (".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", None),
])
def test_resolved_d10_permitted_types_match_extension_mime_and_content(extension, mime, data):
    import hashlib
    from services.kitchen_attachments import validate_file
    policy = kitchen_projects.resolved_policy({})
    content = data if data is not None else office_bytes(extension)
    assert validate_file(content, mime, f"synthetic{extension}", policy) == hashlib.sha256(content).hexdigest()
    with pytest.raises(HTTPException) as mismatch:
        validate_file(content, mime, "synthetic.exe", policy)
    assert mismatch.value.status_code == 415


@pytest.mark.parametrize("filename,mime,data,code", [
    ("broken.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", b"PK\x03\x04broken", 415),
    ("fake.dwg", "image/vnd.dwg", b"MZ" + b"\0" * 100, 415),
    ("unknown.dwg", "image/vnd.dwg", b"AC9999" + b"\0" * 26, 415),
    ("short.dwg", "image/vnd.dwg", b"AC1032", 415),
    ("fake.dxf", "image/vnd.dxf", b"0\nSECTION\n2\nHEADER\n0\nENDSEC\n0\nNOT_EOF\n", 415),
    ("unicode.dxf", "image/vnd.dxf", b"0\nSECTION\n\xff", 415),
    ("../escape.pdf", "application/pdf", b"%PDF-1.4", 422),
    ("folder\\escape.pdf", "application/pdf", b"%PDF-1.4", 422),
    ("wrong.pdf", "image/png", b"\x89PNG\r\n\x1a\n", 415),
    ("payload.exe.pdf", "application/pdf", b"MZ-executable", 415),
    ("large.pdf", "application/pdf", b"%PDF-1.4" + b"\0" * (768 * 1024), 413),
])
def test_resolved_d10_unsafe_files_and_unchanged_transport_limit(filename, mime, data, code):
    from services.kitchen_attachments import validate_file
    with pytest.raises(HTTPException) as invalid:
        validate_file(data, mime, filename, kitchen_projects.resolved_policy({}))
    assert invalid.value.status_code == code


@pytest.mark.parametrize("addition", [
    {"../escape.xml": "<test/>"}, {"/absolute.xml": "<test/>"},
    {"word\\escape.xml": "<test/>"}, {"word/vbaProject.bin": "macro"},
    {"word/embeddings/object.xml": "<test/>"}, {"word/script.js": "alert(1)"},
    {"word/large.xml": "x" * 200000},
    {"word/extra.xml": '<!DOCTYPE x [<!ENTITY x "secret">]><x>&x;</x>'},
])
def test_resolved_d10_office_packages_reject_traversal_executable_expansion_and_entities(addition):
    from services.kitchen_attachments import validate_file
    mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    with pytest.raises(HTTPException) as invalid:
        validate_file(office_bytes(".docx", addition), mime, "synthetic.docx", kitchen_projects.resolved_policy({}))
    assert invalid.value.status_code == 415


def test_resolved_d10_office_packages_reject_missing_parts_wrong_root_and_encryption():
    import io
    import struct
    import zipfile
    from services.kitchen_attachments import validate_file
    mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    missing = io.BytesIO()
    with zipfile.ZipFile(missing, "w") as package:
        package.writestr("[Content_Types].xml", "<Types/>")
    encrypted = bytearray(office_bytes(".docx"))
    for signature, offset in ((b"PK\x03\x04", 6), (b"PK\x01\x02", 8)):
        start = 0
        while (position := encrypted.find(signature, start)) >= 0:
            flags = struct.unpack_from("<H", encrypted, position + offset)[0]
            struct.pack_into("<H", encrypted, position + offset, flags | 1)
            start = position + 4
    for content in (missing.getvalue(), office_bytes(".docx", main='<workbook xmlns="wrong"/>'), bytes(encrypted)):
        with pytest.raises(HTTPException) as invalid:
            validate_file(content, mime, "synthetic.docx", kitchen_projects.resolved_policy({}))
        assert invalid.value.status_code == 415


def test_resolved_d10_cad_octet_stream_alias_and_office_encoding_do_not_bypass_validation():
    from services.kitchen_attachments import validate_file
    policy = kitchen_projects.resolved_policy({})
    cad = b"AC1032" + b"\0" * 26
    for mime in ("", "application/octet-stream"):
        with pytest.raises(HTTPException) as cad_rejected:
            validate_file(cad, mime, "synthetic.dwg", policy)
        assert cad_rejected.value.status_code == 415
        with pytest.raises(HTTPException) as arbitrary:
            validate_file(b"MZ-executable", mime, "synthetic.exe", policy)
        assert arbitrary.value.status_code == 415
    mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    unsafe_xml = '<?xml version="1.0" encoding="UTF-16"?><!DOCTYPE document [<!ENTITY x "secret">]><document xmlns="http://schemas.openxmlformats.org/wordprocessingml/2006/main">&x;</document>'.encode("utf-16")
    for content in (b"MZ-stub" + office_bytes(".docx"), office_bytes(".docx", {"word/document.xml": unsafe_xml})):
        with pytest.raises(HTTPException) as unsafe:
            validate_file(content, mime, "synthetic.docx", policy)
        assert unsafe.value.status_code == 415


def test_cad_formats_and_binary_text_content_are_never_uploaded():
    import struct
    from services.kitchen_attachments import validate_file
    policy = kitchen_projects.resolved_policy({})
    pairs = [(0, b"SECTION"), (2, b"HEADER"), (9, b"$ACADVER"), (1, b"AC1032"), (0, b"ENDSEC"), (0, b"EOF")]
    sentinel = b"AutoCAD Binary DXF\r\n\x1a\x00"
    binary = sentinel + b"".join(struct.pack("<H", group) + value + b"\0" for group, value in pairs)
    legacy_binary = sentinel + b"".join(bytes([group]) + value + b"\0" for group, value in pairs)
    unicode_text = "0\nSECTION\n2\nHEADER\n1\nकिचन\n0\nENDSEC\n0\nEOF\n".encode("utf-8")
    for content in (binary, legacy_binary, unicode_text, sentinel, binary[:-1], binary[:-4], binary + b"trailing", sentinel + b"\0", binary.replace(b"ENDSEC", b"NOTEND")):
        with pytest.raises(HTTPException) as bad:
            validate_file(content, "image/vnd.dxf", "synthetic.dxf", policy)
        assert bad.value.status_code == 415


@pytest.mark.parametrize("extension,mime", [
    (".dwg", "image/vnd.dwg"), (".dxf", "image/vnd.dxf"),
    (".DWG", "application/octet-stream"), (".dxf", "application/octet-stream"),
    (".dwg", "application/pdf"), (".dxf", "image/png"),
    (".pdf", "application/acad"), (".pdf", "application/x-acad"),
    (".pdf", "application/x-dwg"), (".pdf", "application/dwg"), (".pdf", "image/x-dwg"),
    (".pdf", "application/dxf"), (".pdf", "application/x-dxf"), (".pdf", "image/x-dxf"),
])
def test_cad_extensions_and_type_aliases_cannot_enter_new_uploads(extension, mime):
    from models_kitchen import FilePolicy
    from services.kitchen_attachments import validate_file_metadata
    policy = kitchen_projects.resolved_policy({})
    assert not {"image/vnd.dwg", "image/vnd.dxf"} & set(policy["files"]["allowed_types"])
    # Even a stale saved policy cannot restore retired file formats.
    policy["files"]["allowed_types"].extend(["image/vnd.dwg", "image/vnd.dxf"])
    with pytest.raises(HTTPException) as invalid:
        validate_file_metadata(mime, "drawing" + extension, policy)
    assert invalid.value.status_code == 415
    with pytest.raises(ValidationError):
        FilePolicy(allowed_types=["image/vnd.dwg"], max_bytes=1000)


def test_resolved_d10_xlsx_print_settings_are_bounded_data_parts_not_blanket_binary_rejection():
    import struct
    from services.kitchen_attachments import validate_file
    policy = kitchen_projects.resolved_policy({})
    mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    settings_mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.printerSettings"
    devmode = bytearray(220)
    struct.pack_into("<HH", devmode, 68, 220, 0)  # DEVMODEW dmSize/dmDriverExtra
    base_types = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>{extra}</Types>'
    printer_part = "xl/printerSettings/printerSettings1.bin"
    for declaration in (f'<Default Extension="bin" ContentType="{settings_mime}"/>',
                        f'<Override PartName="/{printer_part}" ContentType="{settings_mime}"/>'):
        data = office_bytes(".xlsx", {"[Content_Types].xml": base_types.format(extra=declaration), printer_part: bytes(devmode)})
        assert validate_file(data, mime, "print-settings.xlsx", policy)
    for path, kind, content in (("xl/unknown.bin", settings_mime, bytes(devmode)),
                                (printer_part, "application/octet-stream", bytes(devmode)),
                                (printer_part, settings_mime, b"MZ" + b"\0" * 218),
                                (printer_part, settings_mime, bytes(devmode[:-1]))):
        declaration = f'<Override PartName="/{path}" ContentType="{kind}"/>'
        data = office_bytes(".xlsx", {"[Content_Types].xml": base_types.format(extra=declaration), path: content})
        with pytest.raises(HTTPException) as unsafe:
            validate_file(data, mime, "unsafe-settings.xlsx", policy)
        assert unsafe.value.status_code == 415


@pytest.mark.asyncio
async def test_retired_kitchen_fields_reject_new_writes_and_preserve_history(setup):
    database, service, owner = setup
    project = await service.create(owner, create_request(customer_id="customer-a", idempotency_key="legacy-edit"))
    project = await service.command(owner, project["id"], cmd(1, "convert"))
    stored = database.kitchen_projects.rows[0]
    stored["visit"]["next_action"] = "Historical action"
    stored["next_action"] = "Historical action"
    stored["deadline"] = "2020-01-01T00:00:00Z"
    stored["assignments"] = {"visit": "historical-worker"}
    for command, payload in (("save_visit", {"next_action": "New action"}),
                             ("metadata", {"next_action": "New action"}),
                             ("metadata", {"deadline": "2026-10-23T10:00:00Z"})):
        with pytest.raises(HTTPException) as retired:
            await service.command(owner, project["id"], cmd(2, command, payload))
        assert retired.value.status_code == 422
        assert database.kitchen_projects.rows[0]["version"] == 2
    saved = await service.command(owner, project["id"], cmd(2, "save_visit", {"visit_date": "2026-10-23"}))
    assert saved["visit"]["next_action"] == saved["next_action"] == "Historical action"
    assert saved["assignments"] == {"visit": "historical-worker"}
    assert kitchen_projects.attention_expressions(await service.policy())["next_action_overdue"] == {"$literal": False}


@pytest.mark.asyncio
async def test_approval_manager_choices_remain_available_to_owner_only(setup):
    database, service, owner = setup
    staff = UserPublic(id="staff-a", full_name="Staff A", role="sales", floor_ids=["second-floor"], active_floor_id="second-floor")
    assert (await service.assignees(owner))["rows"] == [{"id": "staff-a", "full_name": "Staff A", "role": "sales"}]
    assert (await service.assignees(staff))["rows"] == []
    policy = await service.public_policy(owner)
    assert not policy["production"]["require_manager_approval"] and not policy["closure"]["require_manager_approval"]


@pytest.mark.asyncio
@pytest.mark.parametrize('operation', ['create', 'command'])
async def test_committed_route_does_not_fail_when_analytics_invalidation_is_unavailable(setup, monkeypatch, operation):
    from routes import kitchen_routes

    database, service, owner = setup
    monkeypatch.setattr(kitchen_routes, 'db', database)
    calls = []

    async def unavailable(collection):
        calls.append(collection)
        raise ConnectionError('cache unavailable')

    body = create_request(customer_id='customer-a', idempotency_key='cache-failure-create')
    if operation == 'command':
        first = await service.create(owner, body)
    monkeypatch.setattr(kitchen_routes.cache, 'bump', unavailable)
    if operation == 'create':
        result = await kitchen_routes.create_project(body, user=owner)
        replay = await kitchen_routes.create_project(body, user=owner)
    else:
        change = cmd(1, 'edit_lead', {'site_location': 'Changed site'}, key='cache-failure-command')
        result = await kitchen_routes.project_command(first['id'], change, user=owner)
        replay = await kitchen_routes.project_command(first['id'], change, user=owner)
    assert result['id'] == replay['id'] and replay['replayed']
    assert len(database.kitchen_projects.rows) == 1
    assert database.kitchen_projects.rows[0]['version'] == result['version'] == (1 if operation == 'create' else 2)
    assert calls == ['kitchen_projects', 'kitchen_projects']


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", ["visit", "quotation"])
async def test_mark_lost_records_outcome_and_blocks_further_changes(setup, stage):
    database, service, owner = setup
    project = await service.create(owner, create_request(customer_id="customer-a", idempotency_key="lost-create"))
    row = database.kitchen_projects.rows[0]
    row["stage"] = stage
    request = cmd(project["version"], "mark_lost", {"reason": "  Chose another supplier  "}, key="mark-lost-key")
    result = await service.command(owner, project["id"], request)
    assert result["status"] == result["lifecycle_status"] == "Lost"
    assert result["lost_customer"]["reason"] == "Chose another supplier"
    assert result["lost_customer"]["stage"] == stage
    assert result["lost_customer"]["actor_name"] == "Owner"
    replay = await service.command(owner, project["id"], request)
    assert replay["replayed"] is True
    with pytest.raises(HTTPException) as rejected:
        await service.command(owner, project["id"], cmd(result["version"], "move_stage", {"target_stage": "lead"}))
    assert rejected.value.status_code == 422


@pytest.mark.asyncio
async def test_mark_lost_rejects_other_stages_and_blank_reasons(setup):
    database, service, owner = setup
    project = await service.create(owner, create_request(customer_id="customer-a", idempotency_key="lost-invalid"))
    with pytest.raises(HTTPException) as wrong_stage:
        await service.command(owner, project["id"], cmd(project["version"], "mark_lost", {"reason": "Other supplier"}))
    assert wrong_stage.value.status_code == 422
    database.kitchen_projects.rows[0]["stage"] = "visit"
    with pytest.raises(HTTPException) as blank:
        await service.command(owner, project["id"], cmd(project["version"], "mark_lost", {"reason": "  "}))
    assert blank.value.status_code == 422
