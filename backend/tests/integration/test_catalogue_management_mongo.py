"""Catalogue commands over loopback against a disposable Mongo replica."""
from contextlib import asynccontextmanager
import asyncio
from base64 import b64encode
from io import BytesIO
import json
import os
from pathlib import Path
import socket
import sys
from types import SimpleNamespace
from uuid import uuid4

from fastapi import FastAPI, HTTPException, Request
import httpx
from motor.motor_asyncio import AsyncIOMotorClient
from openpyxl import Workbook
from openpyxl.drawing.image import Image as WorkbookImage
from PIL import Image
import pytest
import uvicorn

from auth import get_current_user
from models import UserPublic
from routes import catalogue_management_routes as routes
from routes import quotation_routes
from services import catalog_database, catalog_service, catalogue_jobs as jobs
from tests.integration.test_tile_release_godown_mongo import tile_replica  # noqa: F401


CLI = Path(__file__).resolve().parents[3] / "scripts" / "buildcon_catalogue.py"
FLOOR = "first-floor"
TOKEN_OWNER = "synthetic-catalogue-owner"
TOKEN_WORKER = "synthetic-catalogue-worker"
BRAND = {"id": "supplier", "name": "Supplier", "slug": "supplier", "floor_id": FLOOR}
CATEGORY = {"id": "category", "name": "Basins", "slug": "basins", "brand_id": BRAND["id"], "floor_id": FLOOR}


@asynccontextmanager
async def local_api(database, monkeypatch):
    for module in (routes, jobs, catalog_database, catalog_service, quotation_routes):
        monkeypatch.setattr(module, "db", database)
    monkeypatch.setattr(catalog_service, "_snapshot", None)
    monkeypatch.setattr(catalog_service, "_background_refresh", None)
    app = FastAPI()
    app.include_router(routes.router, prefix="/api")
    app.include_router(quotation_routes.router, prefix="/api")
    accounts = {
        TOKEN_OWNER: UserPublic(id="owner", email="owner@example.test", full_name="Owner", role="owner", floor_ids=[FLOOR]),
        TOKEN_WORKER: UserPublic(id="worker", email="worker@example.test", full_name="Worker", role="worker", floor_ids=[FLOOR]),
    }
    await database.users.insert_many([actor.model_dump() for actor in accounts.values()])
    await database.brands.insert_one(dict(BRAND))
    await database.categories.insert_one(dict(CATEGORY))
    await database.products.create_index([("floor_id", 1), ("brand_id", 1), ("sku", 1)], unique=True)

    async def actor(request: Request):
        user = accounts.get(request.headers.get("authorization", "").removeprefix("Bearer "))
        if not user:
            raise HTTPException(401, "Test bearer token required")
        return user

    app.dependency_overrides[get_current_user] = actor
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        server = uvicorn.Server(uvicorn.Config(app, log_config=None, access_log=False, lifespan="off"))
        task = asyncio.create_task(server.serve(sockets=[listener]))
        try:
            async with asyncio.timeout(5):
                while not server.started:
                    if task.done():
                        await task
                        raise RuntimeError("Local catalogue API did not start")
                    await asyncio.sleep(.02)
            yield f"http://127.0.0.1:{listener.getsockname()[1]}"
        finally:
            server.should_exit = True
            await task
            if jobs._jobs:
                await asyncio.gather(*jobs._jobs.values())
            await catalog_service.stop_catalog_refresh()


async def cli(origin, *args, token=TOKEN_OWNER):
    process = await asyncio.create_subprocess_exec(
        sys.executable, str(CLI), "--url", origin, "--wait-seconds", "15", *args,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        env={**os.environ, "BUILDCON_API_TOKEN": token},
    )
    async with asyncio.timeout(25):
        out, err = await process.communicate()
    return process.returncode, out.decode(), err.decode()


def fixture_product(sku, price=100, mrp=150):
    return {"id": f"product:{sku}", "sku": sku, "name": "Fixture Basin", "price": price, "mrp": mrp,
            "floor_id": FLOOR, "brand_id": BRAND["id"], "category_id": CATEGORY["id"],
            "updated_at": "2020-01-01T00:00:00Z", "active": True}


@pytest.mark.asyncio
async def test_reviewed_grohe_batch_retries_one_article_and_creates_shared_category_once(tile_replica, monkeypatch):
    from services.catalogue_changes import GROHE_PRICE_LIST, prepare_grohe_rows, preview_rows

    client = AsyncIOMotorClient(tile_replica)
    database = client[f"catalogue_{uuid4().hex}"]
    try:
        async with local_api(database, monkeypatch):
            brand = {**BRAND, "name": "Grohe", "slug": "grohe"}
            await database.brands.replace_one({"id": BRAND["id"]}, brand)
            job = {"_id": "reviewed", "preview_id": "preview", "floor_id": FLOOR, "brand_id": brand["id"],
                   "brand_name": "Grohe", "status": "applying", "claim": "claim", "operation": "add",
                   "created_by": "owner", "create_categories": True, "filename": "reviewed.xlsx"}
            await database.catalogue_imports.insert_one(job)
            sources = [{"sku": f"SKU{index}", "row": index + 3, "sheet": "SHOWERS", "errors": [],
                        "reviewed_source": GROHE_PRICE_LIST, "image_hashes": [],
                        "fields": {"name": f"Shower {index}", "mrp": 100, "category": "SHOWERS"}}
                       for index in range(12)]
            review = preview_rows(job, prepare_grohe_rows(sources), {}, {}, {"catalogue_categories"})
            for row in review:
                row.update(preview_id=job["preview_id"], assets=[])
            await database.catalogue_import_rows.insert_many(review)
            selector = {key: job[key] for key in ("_id", "claim", "status")}
            first = await jobs._apply(job, selector, undo=False)
            replay = await jobs._apply(job, selector, undo=False)
            assert first["result"] == replay["result"] == {"applied": 12, "add": 12}
            assert await database.categories.count_documents({"floor_id": FLOOR, "name": "SHOWERS"}) == 1
            assert await database.products.count_documents({"catalog_version": 1, "active": True}) == 12
    finally:
        await client.drop_database(database.name)
        client.close()


@pytest.mark.asyncio
async def test_price_cli_job_replay_conflict_rollback_and_employee_denial(tile_replica, monkeypatch, tmp_path):
    client = AsyncIOMotorClient(tile_replica)
    database = client[f"catalogue_{uuid4().hex}"]
    try:
        async with local_api(database, monkeypatch) as origin:
            await database.products.insert_many([fixture_product(sku) for sku in ("001", "002", "003")])
            await database.quotations.insert_one({"id": "previous", "floor_id": FLOOR,
                "items": [{"sku": "001", "unit_price": 91, "mrp": 149}]})
            supply = tmp_path / "price.csv"
            supply.write_text("Article No.,Current MRP,New MRP\n001,150,200\n002,150,201\n003,150,202\n", encoding="utf-8")
            args = ("import", "--floor", "sanitary", "--brand", BRAND["id"], "--operation", "prices", str(supply))
            denied, _, message = await cli(origin, *args, token=TOKEN_WORKER)
            assert denied == 1 and "403" in message
            assert await database.catalogue_imports.count_documents({}) == 0

            code, output, error = await cli(origin, *args)
            assert code == 0, error
            preview = json.loads(output)
            assert preview["status"] == "preview" and preview["summary"] == {"price": 3}
            assert (await database.products.find_one({"sku": "001"}))["mrp"] == 150
            await database.products.update_one({"sku": "002"}, {"$set": {"mrp": 275, "updated_at": "newer"}})

            code, output, error = await cli(origin, *args, "--apply")
            assert code == 0, error
            applied = json.loads(output)
            assert applied["status"] == "complete" and applied["id"] == preview["id"]
            assert applied["result"]["applied"] == 2 and applied["result"]["conflict"] == 1
            one = await database.products.find_one({"sku": "001"})
            assert one["mrp"] == 200 and one["price"] == 100
            assert one["catalog_mrp_only_override"] is True
            assert (await database.products.find_one({"sku": "002"}))["mrp"] == 275
            assert (await database.quotations.find_one({"id": "previous"}))["items"] == [{"sku": "001", "unit_price": 91, "mrp": 149}]
            code, output, error = await cli(origin, *args, "--apply")
            assert code == 0, error
            assert json.loads(output)["id"] == preview["id"]
            assert (await database.products.find_one({"sku": "001"}))["catalog_version"] == 1

            await database.products.update_one({"sku": "003"}, {"$set": {"name": "Legitimate later edit", "updated_at": "newer"}})
            code, output, error = await cli(origin, "job", "--floor", "sanitary", preview["id"], "--rollback")
            assert code == 0, error
            rolled = json.loads(output)
            assert rolled["status"] == "rolled_back" and rolled["rollback_result"] == {"restored": 1, "conflict": 1}
            one = await database.products.find_one({"sku": "001"})
            assert one["mrp"] == 150 and one["price"] == 100 and "catalog_mrp_only_override" not in one
            assert (await database.products.find_one({"sku": "003"}))["name"] == "Legitimate later edit"
    finally:
        await client.drop_database(database.name)
        client.close()


@pytest.mark.asyncio
async def test_tiles_price_unit_and_authorized_archive_preserve_history(tile_replica, monkeypatch):
    import auth
    import db as connection
    from routes import catalog_routes
    from services import activity_log, media_service
    from services.mutation_admission import KEY, MutationAdmissionMiddleware

    client = AsyncIOMotorClient(tile_replica)
    database = client[f"catalogue_{uuid4().hex}"]
    floor = "ground-floor"
    actors = {
        name: UserPublic(id=name, email=f"{name}@example.test", full_name=name, role=role,
                         floor_ids=[floor], active_floor_id=floor, custom_access=(name == "delegate"))
        for name, role in [("owner", "owner"), ("delegate", "worker"), ("purchase", "purchase")]
    }
    for module in (auth, connection, catalog_routes, catalog_service, catalog_database, activity_log, media_service):
        monkeypatch.setattr(module, "db", database)
    monkeypatch.setattr(catalog_service, "_snapshot", None)
    monkeypatch.setattr(catalog_service, "_background_refresh", None)
    app = FastAPI()
    app.include_router(catalog_routes.router, prefix="/api")
    app.add_middleware(MutationAdmissionMiddleware)

    async def actor(request: Request):
        return await auth.authorize_staff_request(actors[request.headers["x-test-actor"]].model_copy(), request)

    app.dependency_overrides[get_current_user] = actor
    try:
        await database.users.insert_many([account.model_dump() for account in actors.values()])
        await database.brands.insert_one({**BRAND, "floor_id": floor})
        await database.categories.insert_one({**CATEGORY, "floor_id": floor})
        await database.settings.insert_one({"_id": KEY, "writers": ["unrelated-old-write"], "exclusive": None,
            "writer_info": {"unrelated-old-write": {"scope": {"quotations": "different-quotation"}}}})
        payload = {"name": "QA Floor Tile", "sku": "FIXTURE-A", "brand_id": BRAND["id"], "category_id": CATEGORY["id"],
                   "size": "220x250", "price": 220, "mrp": 220, "images": ["https://fixture.example.test/tile.png"]}
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test",
                                     headers={"x-test-actor": "owner"}) as api:
            piece = await api.post("/api/products", json={**payload, "price_unit": "piece"})
            area = await api.post("/api/products", json={**payload, "sku": "FIXTURE-B", "price_unit": "sqft"})
            assert piece.is_success, piece.text
            assert area.is_success, area.text
            piece_id, area_id = piece.json()["id"], area.json()["id"]
            product = f"/api/products/{piece_id}"
            saved = {"id": "historic", "floor_id": floor, "items": [{"product_id": piece_id, "unit_price": 220,
                      "quantity": 2, "quantity_unit": "Pieces", "line_total": 440, "image": payload["images"][0]}]}
            await database.quotations.insert_one(dict(saved))

            assert (await api.patch(product, json={"price_unit": "sqft"})).status_code == 422
            edit = await api.patch(product, json={"price_unit": "sqft", "price": 215})
            assert edit.is_success, edit.text
            assert (await api.get(product)).json()["specs"]["price_unit"] == "sqft"
            assert (await api.get(product)).json()["price"] == 215

            await database.products.update_one({"id": piece_id}, {"$set": {
                "price_status": "unspecified", "mrp": 0, "price": 0,
                "specs": {"source_rate": "85P", "needs_pricing": True, "pcs_per_box": "2", "sqft_per_box": 15.5},
            }})
            await catalog_service.refresh_catalog_snapshot()
            assert (await api.get(product)).json()["price_unknown"] is True
            assert (await api.patch(product, json={"price": 85})).status_code == 422
            assert (await api.patch(product, json={"price": 0, "price_unit": "sqft"})).status_code == 422
            assert (await api.patch(product, json={"description": "Description correction"})).is_success
            verified = await api.patch(product, json={"price": 85, "price_unit": "sqft"})
            assert verified.is_success, verified.text
            assert verified.json()["price_status"] == "known"
            assert verified.json()["price"] == verified.json()["mrp"] == 85
            assert (await api.get(product)).json()["price_unknown"] is False
            assert verified.json()["specs"] == {"source_rate": "85P", "needs_pricing": False,
                "pcs_per_box": "2", "sqft_per_box": 15.5, "price_unit": "sqft"}

            embedded = {"sku": "LEGACY-FINISH", "price": 80, "mrp": 80, "specs": {"finish_code": "MATTE"}}
            await database.products.update_one({"id": area_id}, {"$set": {"variants": [embedded]}})
            variants_path = f"/api/products/{area_id}/variants"
            variant_edit = await api.patch(variants_path, params={"sku": embedded["sku"]}, json={"price": 70, "price_unit": "piece"})
            assert variant_edit.is_success, variant_edit.text
            assert variant_edit.json()["specs"] == {"finish_code": "MATTE", "price_unit": "piece"}
            assert (await api.get(f"/api/products/{area_id}")).json()["price"] == 220
            await database.products.update_one({"id": area_id}, {"$push": {"variants": embedded}})
            assert (await api.delete(variants_path, params={"sku": embedded["sku"]})).status_code == 409
            await database.products.update_one({"id": area_id}, {"$pop": {"variants": 1}})
            assert (await api.delete(variants_path, params={"sku": embedded["sku"]})).is_success
            parent = await database.products.find_one({"id": area_id})
            assert parent["active"] and parent["variants"] == []
            assert parent["catalog_archived_variants"][0]["sku"] == embedded["sku"]

            assert (await api.delete(product, headers={"x-test-actor": "purchase"})).status_code == 403
            assert (await api.delete(product, headers={"x-test-actor": "delegate"})).status_code == 403
            await database.users.update_one({"id": "delegate"}, {"$set": {"delegation_grants": [{"user_id": "delegate",
                "resource": "catalogue_products_delete", "floor_id": floor, "actions": ["view", "delete"]}]}})
            archived = await api.delete(product, headers={"x-test-actor": "delegate"})
            assert archived.is_success, archived.text
            assert (await api.get(product)).status_code == 404
            assert (await api.get("/api/brands")).json()[0]["product_count"] == 1
            assert (await api.get("/api/categories")).json()[0]["product_count"] == 1
            assert (await api.delete(f"/api/products/{area_id}")).is_success
            assert (await api.get("/api/brands")).json()[0]["product_count"] == 0
            archived_product = await database.products.find_one({"id": piece_id})
            assert not archived_product["active"] and archived_product["images"] == payload["images"]
            assert await database.quotations.find_one({"id": "historic"}, {"_id": 0}) == saved
            assert (await database.settings.find_one({"_id": KEY}))["writers"] == ["unrelated-old-write"]
    finally:
        await catalog_service.stop_catalog_refresh()
        await client.drop_database(database.name)
        client.close()


@pytest.mark.asyncio
async def test_file_parts_replay_and_additive_rollback_keep_product_identity(tile_replica, monkeypatch):
    client = AsyncIOMotorClient(tile_replica)
    database = client[f"catalogue_{uuid4().hex}"]
    try:
        async with local_api(database, monkeypatch) as origin:
            await database.products.insert_one(fixture_product("001"))
            file_data = b"Article No.,Product Name,Category,MRP\n001,Printed rename,Basins,999\n002,New Basin,Basins,345\n"
            headers = {"Authorization": f"Bearer {TOKEN_OWNER}", "x-floor-id": FLOOR}
            async with httpx.AsyncClient(base_url=origin, headers=headers, params={"floor_id": FLOOR}) as api:
                prefix = "/api/catalog/management/jobs"
                body = {"key": str(uuid4()), "brand_id": BRAND["id"], "operation": "add",
                        "filename": "add.csv", "size_bytes": len(file_data)}
                response = await api.post(prefix, json=body)
                assert response.is_success, response.text
                job_id = response.json()["id"]
                path = f"{prefix}/{job_id}"
                assert (await api.post(prefix, json=body)).json()["id"] == job_id
                await jobs.store_part({"_id": job_id, "size_bytes": len(file_data)}, 0, file_data)
                await jobs.store_part({"_id": job_id, "size_bytes": len(file_data)}, 0, file_data)
                with pytest.raises(HTTPException, match="different contents"):
                    await jobs.store_part({"_id": job_id, "size_bytes": len(file_data)}, 0, file_data[::-1])
                assert await database.catalogue_import_parts.count_documents({"job_id": job_id}) == 1
                assert (await api.post(f"{path}/preview", json={})).is_success
                await wait_status(api, path, "preview")
                assert (await api.post(f"{path}/apply", json={})).is_success
                await wait_status(api, path, "complete")
                assert (await database.products.find_one({"sku": "001"}))["name"] == "Fixture Basin"
                new = await database.products.find_one({"sku": "002"})
                assert new["active"] is True and new["mrp"] == 345
                assert await database.products.count_documents({"sku": "002"}) == 1
                assert (await api.post(f"{path}/rollback", json={})).is_success
                await wait_status(api, path, "rolled_back")
                after = await database.products.find_one({"sku": "002"})
                assert after["id"] == new["id"] and after["active"] is False
    finally:
        await client.drop_database(database.name)
        client.close()


async def wait_status(api, path, status):
    async with asyncio.timeout(12):
        while True:
            response = await api.get(path)
            assert response.is_success, response.text
            result = response.json()
            assert result["status"] != "failed", result.get("error")
            if result["status"] == status:
                return result
            await asyncio.sleep(.05)


@pytest.mark.asyncio
async def test_manual_creation_visible_in_every_department(tile_replica, monkeypatch):
    client = AsyncIOMotorClient(tile_replica)
    database = client[f"catalogue_{uuid4().hex}"]
    try:
        async with local_api(database, monkeypatch) as origin:
            async with httpx.AsyncClient(base_url=origin, headers={"Authorization": f"Bearer {TOKEN_OWNER}"}) as api:
                prefix = "/api/catalog/management"
                for floor in ("ground-floor", "first-floor", "second-floor", "third-floor"):
                    scope = {"floor_id": floor}
                    brand = await api.post(f"{prefix}/brands", params=scope, json={"name": "Local Fixture"})
                    assert brand.is_success, brand.text
                    brand_id = brand.json()["id"]
                    category = await api.post(f"{prefix}/categories", params=scope, json={"brand_id": brand_id, "name": "Floor fixture"})
                    assert category.is_success, category.text
                    product = {"brand_id": brand_id, "category_id": category.json()["id"], "sku": "000123",
                               "name": "Manual fixture", "mrp": 125.0, "price": 101.0}
                    if floor == "ground-floor":
                        product.update(size="600x600", specs={"price_unit": "sqft", "pcs_per_box": 4, "sqft_per_box": 16})
                    created = await api.post(f"{prefix}/products", params=scope, json=product)
                    assert created.is_success, created.text
                    replay = await api.post(f"{prefix}/products", params=scope, json=product)
                    assert replay.json()["id"] == created.json()["id"]
                    browse = await api.get(f"{prefix}/products", params={**scope, "q": "000123"})
                    assert browse.is_success, browse.text
                    assert [row["id"] for row in browse.json()["items"]] == [created.json()["id"]]
                assert await database.products.count_documents({"sku": "000123"}) == 4
    finally:
        await client.drop_database(database.name)
        client.close()


@pytest.mark.asyncio
async def test_embedded_image_repair_deduplicates_and_reaches_quotation_media(tile_replica, monkeypatch):
    from services import quotation_media

    class Storage:
        files = {}

        def get_public_url(self, *, bucket, key):
            return f"https://fixture.example.test/{bucket}/{key}"

        async def exists(self, *, bucket, key):
            return (bucket, key) in self.files

        async def upload(self, *, bucket, key, data, content_type):
            self.files[bucket, key] = data
            return SimpleNamespace(public_url=self.get_public_url(bucket=bucket, key=key))

        async def download(self, *, bucket, key):
            return self.files[bucket, key]

    client = AsyncIOMotorClient(tile_replica)
    database = client[f"catalogue_{uuid4().hex}"]
    storage = Storage()
    monkeypatch.setattr(jobs, "get_media_storage", lambda: storage)
    try:
        async with local_api(database, monkeypatch) as origin:
            old = fixture_product("001")
            old["images"] = ["https://fixture.example.test/lost.png"]
            await database.products.insert_one(old)
            photo = BytesIO()
            Image.new("RGB", (450, 400), "red").save(photo, format="PNG")
            photo.seek(0)
            book = Workbook()
            sheet = book.active
            sheet.title = "Products"
            sheet.append(["Article No.", "Product Image"])
            sheet.append(["001"])
            sheet.add_image(WorkbookImage(photo), "B2")
            blob = BytesIO()
            book.save(blob)
            source = blob.getvalue()
            headers = {"Authorization": f"Bearer {TOKEN_OWNER}", "x-floor-id": FLOOR}
            async with httpx.AsyncClient(base_url=origin, headers=headers, params={"floor_id": FLOOR}) as api:
                prefix = "/api/catalog/management/jobs"
                body = {"key": str(uuid4()), "brand_id": BRAND["id"], "operation": "images",
                        "filename": "images.xlsx", "size_bytes": len(source)}
                first = (await api.post(prefix, json=body)).json()
                path = f"{prefix}/{first['id']}"
                assert (await api.put(f"{path}/parts/0", json={"data_base64": b64encode(source).decode()})).is_success
                assert (await api.post(f"{path}/preview", json={})).is_success
                preview = await wait_status(api, path, "preview")
                assert preview["summary"] == {"image": 1}
                assert not any(bucket == jobs.public_bucket() for bucket, _ in storage.files)
                assert (await api.post(f"{path}/apply", json={})).is_success
                await wait_status(api, path, "complete")
                lines = await quotation_media.canonicalize_item_images([{"id": "q-line", "product_id": old["id"],
                    "sku": "001", "image": old["images"][0]}], FLOOR, include_candidates=True)
                assert "/catalogue-management/" in lines[0]["image"]
                assert (jobs.public_bucket(), lines[0]["image"].split("/" + jobs.public_bucket() + "/", 1)[1]) in storage.files

                another = (await api.post(prefix, json={**body, "key": str(uuid4())})).json()
                path = f"{prefix}/{another['id']}"
                assert (await api.put(f"{path}/parts/0", json={"data_base64": b64encode(source).decode()})).is_success
                assert (await api.post(f"{path}/preview", json={})).is_success
                assert (await wait_status(api, path, "preview"))["summary"] == {"unchanged": 1}
                assert await database.product_media.count_documents({"product_id": old["id"]}) == 1
    finally:
        await client.drop_database(database.name)
        client.close()


@pytest.mark.asyncio
async def test_supplier_workbooks_apply_and_replay_exact_media_and_variants(tile_replica, monkeypatch):
    fixture_directory = os.getenv("BUILDCON_SUPPLIER_WORKBOOKS")
    if not fixture_directory:
        pytest.skip("Set BUILDCON_SUPPLIER_WORKBOOKS to the directory containing the two supplier attachments.")
    source_mapei = Path(fixture_directory) / "MAPEI PRICE LIST.xlsx"
    source_dimore = Path(fixture_directory) / "dimore 2.xlsx"

    class Storage:
        def __init__(self):
            self.files = {}

        def get_public_url(self, *, bucket, key):
            return f"https://fixture.example.test/{bucket}/{key}"

        async def exists(self, *, bucket, key):
            return (bucket, key) in self.files

        async def upload(self, *, bucket, key, data, content_type):
            self.files[bucket, key] = data
            return SimpleNamespace(public_url=self.get_public_url(bucket=bucket, key=key))

        async def download(self, *, bucket, key):
            return self.files[bucket, key]

    client = AsyncIOMotorClient(tile_replica)
    database = client[f"catalogue_{uuid4().hex}"]
    floor = "ground-floor"
    storage = Storage()
    monkeypatch.setattr(jobs, "get_media_storage", lambda: storage)
    try:
        async with local_api(database, monkeypatch) as origin:
            await database.brands.insert_one({"id": "dimore", "name": "DIMORE", "slug": "dimore", "floor_id": floor})
            await database.categories.insert_one({"id": "dimore-tiles", "name": "Dimore Tiles", "slug": "dimore-tiles",
                                                   "floor_id": floor, "brand_id": "dimore"})
            await database.products.insert_one({**fixture_product("SAVED-DIMORE"), "id": "fior-existing", "brand_id": "dimore",
                                                "floor_id": floor, "category_id": "dimore-tiles", "name": "FIOR DI PESCO",
                                                "size": "1200X1800", "finish": "OPACO NATURAL"})
            async with httpx.AsyncClient(base_url=origin, headers={"Authorization": f"Bearer {TOKEN_OWNER}", "x-floor-id": floor},
                                         params={"floor_id": floor}) as api:
                prefix = "/api/catalog/management/jobs"

                async def preview(source_path, **fields):
                    source = source_path.read_bytes()
                    response = await api.post(prefix, json={
                        "key": str(uuid4()), "filename": source_path.name, "size_bytes": len(source), **fields,
                    })
                    assert response.is_success, response.text
                    path = f"{prefix}/{response.json()['id']}"
                    for index, offset in enumerate(range(0, len(source), jobs.PART_BYTES)):
                        part = source[offset:offset + jobs.PART_BYTES]
                        assert (await api.put(f"{path}/parts/{index}", json={"data_base64": b64encode(part).decode()})).is_success
                    assert (await api.post(f"{path}/preview", json={})).is_success
                    return path, await wait_status(api, path, "preview")

                async def apply(path, ready):
                    response = await api.post(f"{path}/apply", json={"preview_token": ready["preview_token"]})
                    assert response.is_success, response.text
                    return await wait_status(api, path, "complete")

                mapei = {"brand_name": "MAPEI", "create_brand": True, "create_categories": True, "operation": "add"}
                path, mapei_preview = await preview(source_mapei, **mapei)
                assert mapei_preview["mappings"][0]["row"] == 2
                assert mapei_preview["summary"] == {"add": 7}
                assert mapei_preview["preview_counts"]["image_mappings"] == mapei_preview["preview_counts"]["images_detected"] == 7
                assert (await apply(path, mapei_preview))["result"] == {"add": 7, "applied": 7}
                chemicals = await database.products.find({"specs.product_type": "tiles_chemicals"}).to_list(20)
                expected_prices = {
                    "KERASET GREY (C1 - TYPE 2)": (25, 540, 960),
                    "KERABOND PLUS GREY (C2E - TYPE 3)": (25, 800, 1350),
                    "KERABOND PLUS WHITE (C2E - TYPE 3)": (25, 930, 1500),
                    "KERAFLEX EASY S1 GREY (C2E S1 - TYPE 4)": (25, 1180, 1800),
                    "KERAFLEX EASY S1 WHITE (C2E S1 - TYPE 4)": (25, 1300, 1950),
                    "KERALASTIC T WHITE (P.U ADHESIVE)": (5, 3000, 4420),
                    "MAPESET GREY (C1 TYPE 2)": (40, 650, None),
                }
                assert {row["name"]: (row["specs"]["package_weight_kg"], row["price"], row["mrp"]) for row in chemicals} == expected_prices
                assert all(row["specs"]["price_unit"] == "bag" and row["stock"] == 0 and row["description"] for row in chemicals)
                mapeset = next(row for row in chemicals if row["name"].startswith("MAPESET"))
                assert "9MT TRUCK LOAD" in mapeset["description"] and mapeset["specs"]["minimum_purchase_quantity"] == 225
                assert len({row["catalogue_image_key"] for row in chemicals}) == 7
                assert (await preview(source_mapei, **mapei))[1]["summary"] == {"unchanged": 7}

                dimore = {"brand_id": "dimore", "operation": "sync", "create_categories": True}
                path, dimore_preview = await preview(source_dimore, **dimore)
                assert dimore_preview["summary"] == {"add": 10, "update": 1}
                assert dimore_preview["preview_counts"]["image_mappings"] == 11
                assert dimore_preview["preview_counts"]["images_detected"] == 2
                assert dimore_preview["preview_counts"]["new_variants"] == 10
                assert (await apply(path, dimore_preview))["result"] == {"add": 10, "update": 1, "applied": 11}
                variants = await database.products.find({"floor_id": floor, "brand_id": "dimore"}).to_list(20)
                assert len(variants) == len({row["sku"] for row in variants}) == 11
                assert {row["family_key"] for row in variants} == {"dimore:fior-di-pesco"}
                assert {row["category_id"] for row in variants} == {"dimore-tiles"}
                assert next(row for row in variants if row["finish"] == "FIGURA")["catalogue_image_key"] not in {
                    row["catalogue_image_key"] for row in variants if row["finish"] != "FIGURA"
                }
                assert len({row["catalogue_image_key"] for row in variants}) == 2
                assert next(row for row in variants if row["id"] == "fior-existing")["sku"] == "SAVED-DIMORE"
                expected_variants = {
                    ("1200X2400", "LUMINOSO"): (1, 31, 360), ("1200X2400", "OPACO NATURAL"): (1, 31, 360),
                    ("1200X2400", "SETADURA"): (1, 31, 325), ("1200X2400", "FIGURA"): (1, 31, 360),
                    ("1200X1800", "LUMINOSO"): (2, 46.5, 300), ("1200X1800", "OPACO NATURAL"): (2, 46.5, 300),
                    ("1200X1800", "SETADURA"): (2, 46.5, 275), ("600X1200", "LUMINOSO"): (2, 15.5, 250),
                    ("600X1200", "OPACO NATURAL"): (2, 15.5, 250), ("600X1200", "SETADURA"): (2, 15.5, 210),
                    ("600X1200", "BALANCIO"): (2, 15.5, 180),
                }
                assert {(row["size"], row["finish"]): (int(row["specs"]["pcs_per_box"]), row["specs"]["sqft_per_box"], row["price"])
                        for row in variants} == expected_variants
                assert all(row["specs"]["price_unit"] == "sqft" for row in variants)
                replay_path, replay = await preview(source_dimore, **dimore)
                assert replay["summary"] == {"unchanged": 11}
                assert (await apply(replay_path, replay))["result"] == {}
                assert await database.product_media.count_documents({"floor_id": floor}) == 18
                assert len([key for bucket, key in storage.files if bucket == jobs.public_bucket()]) == 9
    finally:
        await client.drop_database(database.name)
        client.close()


@pytest.mark.asyncio
async def test_staff_can_remap_supplier_columns_and_reuses_successful_layout(tile_replica, monkeypatch):
    client = AsyncIOMotorClient(tile_replica)
    database = client[f"catalogue_{uuid4().hex}"]
    supplier_file = b"Supplier price list\nVendor Label,Category,Amount\nTest Basin,Basins,240\n"
    body = {"brand_id": BRAND["id"], "operation": "add", "filename": "source.csv", "size_bytes": len(supplier_file)}
    try:
        async with local_api(database, monkeypatch) as origin:
            headers = {"Authorization": f"Bearer {TOKEN_OWNER}", "x-floor-id": FLOOR}
            async with httpx.AsyncClient(base_url=origin, headers=headers, params={"floor_id": FLOOR}) as api:
                prefix = "/api/catalog/management/jobs"
                async def preview():
                    response = await api.post(prefix, json={**body, "key": str(uuid4())})
                    assert response.is_success, response.text
                    path = f"{prefix}/{response.json()['id']}"
                    assert (await api.put(f"{path}/parts/0", json={"data_base64": b64encode(supplier_file).decode()})).is_success
                    assert (await api.post(f"{path}/preview", json={})).is_success
                    return path, await wait_status(api, path, "preview")

                path, before = await preview()
                assert before["summary"] == {}
                assert before["mappings"][0]["row"] == 2 and before["mappings"][0]["recognized"] is False
                response = await api.post(f"{path}/mapping", json={
                    "preview_token": before["preview_token"],
                    "columns": {"Vendor Label": "name", "Amount": "price"},
                })
                assert response.is_success, response.text
                after = await wait_status(api, path, "preview")
                assert after["summary"] == {"add": 1}
                assert (await api.post(f"{path}/apply", json={"preview_token": before["preview_token"]})).status_code == 409
                assert (await api.post(f"{path}/apply", json={"preview_token": after["preview_token"]})).is_success
                await wait_status(api, path, "complete")
                product, = await database.products.find({}).to_list(2)
                assert product["price"] == 240 and product["mrp"] is None
                _, repeated = await preview()
                assert repeated["summary"] == {"unchanged": 1}
                assert "saved supplier column mapping" in repeated["warnings"][0]
    finally:
        await client.drop_database(database.name)
        client.close()
