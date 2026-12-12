"""Connected Kitchen projects. Every route reuses current staff authentication."""
from __future__ import annotations

import json
import logging
import os
import asyncio
import hashlib
import time
from contextlib import asynccontextmanager

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Form, UploadFile, File, Response
from typing import Annotated
from urllib.parse import quote

from auth import get_current_user, floor_for_write
from db import db
from models import UserPublic
from media_storage.base import StorageError, StorageProviderError
from models_kitchen import ConfigurePolicy, CreateProject, ProjectCommand, Stage, date_only, CommandKey, InterestStatus
from services.kitchen_projects import KitchenProjectService
from services.kitchen_crm import KitchenCrm
from services.kitchen_reminders import ReminderTab
from routes.kitchen_reminder_routes import router as kitchen_reminders_router
from services.kitchen_export import KitchenWorkbookExport, XLSX_MEDIA_TYPE
from services.analytics import cache
from services.kitchen_file_transfers import KitchenFileTransfers, TransferStart, TransferChunk, TransferFinish
from services.kitchen_stage_followups import CreateStageFollowup, KitchenStageFollowups

# Delegated accounts are already checked for the exact floor/page/action by
# get_current_user. Legacy role labels alone must not open this launch.
async def require_kitchen_launch_access(user: UserPublic = Depends(get_current_user)):
    if os.environ.get("FORGE_KITCHEN_OWNER_ONLY", "false").lower() == "true" and user.role != "owner" and not user.custom_access:
        raise HTTPException(403, "Kitchen is currently available to the owner only")


router = APIRouter(prefix="/kitchen-projects", tags=["kitchen-projects"],
                   dependencies=[Depends(require_kitchen_launch_access)])
router.include_router(kitchen_reminders_router)
_pdf_jobs = {}


@asynccontextmanager
async def _file_storage_operation():
    try:
        yield
    except StorageError as exc:
        reason = str(exc) if isinstance(exc, StorageProviderError) else type(exc).__name__
        logging.getLogger("forge.kitchen").warning("Kitchen file storage operation unavailable (%s)", reason)
        raise HTTPException(503, "Kitchen file storage is temporarily unavailable. Please retry this file operation.",
                            headers={"Retry-After": "2", "Cache-Control": "no-store"}) from exc


async def _invalidate_projects():
    try:
        await cache.bump("kitchen_projects")
    except Exception:
        # The project is already durable; cache entries retain their bounded TTL.
        logging.getLogger("forge.kitchen").exception("Analytics invalidation failed after committed Kitchen save")


@router.get("/export.xlsx")
async def export_workbook(user: UserPublic = Depends(get_current_user)):
    data = await KitchenWorkbookExport(db).render(user)
    return Response(data, media_type=XLSX_MEDIA_TYPE, headers={
        "Content-Disposition": 'attachment; filename="kitchen-customers.xlsx"',
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
    })


@router.get("/customers")
async def customers(search: str = Query("", max_length=250), page: int = Query(1, ge=1, le=100000),
                    limit: int = Query(50, ge=1, le=100), user: UserPublic = Depends(get_current_user)):
    return await KitchenProjectService(db).customers(user, search=search, page=page, limit=limit)


@router.get("/assignees")
async def assignees(user: UserPublic = Depends(get_current_user)):
    return await KitchenProjectService(db).assignees(user)


@router.get("/duplicate-candidates")
async def duplicates(customer_id: str = Query(min_length=1, max_length=128), user: UserPublic = Depends(get_current_user)):
    return {"rows": await KitchenProjectService(db).duplicates(user, customer_id)}


@router.get("/configuration")
async def configuration(user: UserPublic = Depends(get_current_user)):
    return await KitchenProjectService(db).public_policy(user)


@router.put("/configuration")
async def configure(body: ConfigurePolicy, user: UserPublic = Depends(get_current_user)):
    return await KitchenProjectService(db).configure(user, body)


@router.get("")
async def list_projects(response: Response, search: str = Query("", max_length=250), stage: Stage | None = None,
                        status: str | None = Query(None, max_length=80), assignee: str | None = Query(None, max_length=128),
                        date_from: str | None = None, date_to: str | None = None,
                        date_field: Literal["created_at", "deadline", "target_completion_date", "completion_date"] = "created_at",
                        sort: Literal["updated_at", "created_at", "reference", "customer", "stage", "status", "assignee", "order_amount", "target_completion_date", "next_action", "deadline"] = "updated_at",
                        direction: Literal["asc", "desc"] = "desc", page: int = Query(1, ge=1, le=100000),
                        limit: int = Query(50, ge=1, le=100), completed: bool | None = None,
                        duplicate_review: Literal["pending"] | None = None,
                        attention: Literal["active", "on_hold", "pending_approval", "next_action_overdue", "completion_overdue", "active_order"] | None = None,
                        user: UserPublic = Depends(get_current_user)):
    try:
        date_only(date_from)
        date_only(date_to)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    if date_from and date_to and date_from > date_to:
        raise HTTPException(422, "Date range start must not follow its end")
    response.headers["Cache-Control"] = "no-store"
    return await KitchenProjectService(db).list(user, search=search, stage=stage, status=status, assignee=assignee,
        date_from=date_from, date_to=date_to, date_field=date_field, sort=sort, direction=direction,
        page=page, limit=limit, completed=completed, duplicate_review=duplicate_review, attention=attention)


@router.get("/dashboard")
async def dashboard(response: Response, user: UserPublic = Depends(get_current_user)):
    response.headers["Cache-Control"] = "no-store"
    return await KitchenProjectService(db).dashboard(user)


@router.get("/crm/overview")
async def crm_overview(response: Response, user: UserPublic = Depends(get_current_user)):
    response.headers["Cache-Control"] = "no-store"
    return await KitchenCrm(db).overview(user)


@router.get("/crm/projects")
async def crm_projects(response: Response, stage: Stage | None = None, lost: bool | None = None,
                       search: str = Query("", max_length=250), city: str | None = Query(None, max_length=250),
                       interior: str | None = Query(None, max_length=128), interest: InterestStatus | None = None,
                       date_from: str | None = None, date_to: str | None = None,
                       direction: Literal["asc", "desc"] = "asc",
                       duplicate_review: Literal["pending"] | None = None, stages_to_confirm: bool = False,
                       followup: ReminderTab | None = None, page: int = Query(1, ge=1, le=100000),
                       limit: int = Query(25, ge=1, le=100), user: UserPublic = Depends(get_current_user)):
    try:
        date_only(date_from)
        date_only(date_to)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    if date_from and date_to and date_from > date_to:
        raise HTTPException(422, "Date range start must not follow its end")
    response.headers["Cache-Control"] = "no-store"
    return await KitchenCrm(db).list(user, stage=stage, lost_only=lost, search=search, city=city,
        interior=interior, interest=interest, date_from=date_from, date_to=date_to, direction=direction,
        page=page, limit=limit, followup=followup, duplicate_review=duplicate_review, stages_to_confirm=stages_to_confirm)


@router.get("/crm/projects/{project_id}")
async def crm_project(project_id: str, response: Response, user: UserPublic = Depends(get_current_user)):
    response.headers["Cache-Control"] = "no-store"
    return await KitchenCrm(db).detail(user, project_id)


@router.get("/export")
async def export_completed(search: str = Query("", max_length=250),
                           date_from: str | None = None, date_to: str | None = None,
                           assignee: str | None = Query(None, max_length=128), user: UserPublic = Depends(get_current_user)):
    try:
        date_only(date_from)
        date_only(date_to)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    if date_from and date_to and date_from > date_to:
        raise HTTPException(422, "Date range start must not follow its end")
    data = await KitchenProjectService(db).export_completed(user, search=search, assignee=assignee,
        date_from=date_from, date_to=date_to, date_field="completion_date", sort="completion_date")
    return Response(data, media_type="text/csv", headers={"Content-Disposition": 'attachment; filename="kitchen-completed.csv"',
                    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})


@router.post("")
async def create_project(body: CreateProject, user: UserPublic = Depends(get_current_user)):
    operation = hashlib.sha256(f"{user.id}:second-floor:{body.idempotency_key}".encode()).hexdigest()[:16]
    started = time.monotonic()
    logger = logging.getLogger("forge.kitchen")
    logger.info("Kitchen lead create received operation=%s", operation)
    try:
        result = await KitchenProjectService(db).create(user, body)
        await _invalidate_projects()
    except BaseException as error:
        # An interrupted insert/cleanup can follow a committed write. Log only
        # the confirmed facts; never expose a body, contact, key or exception text.
        logger.warning("Kitchen lead create outcome=unconfirmed operation=%s elapsed_ms=%d error_type=%s status=%s",
                       operation, round((time.monotonic() - started) * 1000), type(error).__name__,
                       error.status_code if isinstance(error, HTTPException) else "unknown")
        raise
    logger.info("Kitchen lead create outcome=confirmed operation=%s elapsed_ms=%d replayed=%s",
                operation, round((time.monotonic() - started) * 1000), bool(result.get("replayed")))
    return result


@router.get("/creation-status")
async def creation_status(response: Response, key: Annotated[CommandKey, Query()],
                          intake_stage: Literal["lead", "visit"] = "lead", user: UserPublic = Depends(get_current_user)):
    response.headers["Cache-Control"] = "no-store"
    return await KitchenProjectService(db).creation_status(user, key, intake_stage)


@router.get("/{project_id}")
async def project_detail(project_id: str, response: Response, user: UserPublic = Depends(get_current_user)):
    response.headers["Cache-Control"] = "no-store"
    return await KitchenProjectService(db).get(user, project_id)


@router.get("/{project_id}/follow-ups")
async def stage_followups(project_id: str, response: Response, stage: Stage | None = None,
                          page: int = Query(1, ge=1, le=100000), limit: int = Query(30, ge=1, le=100),
                          user: UserPublic = Depends(get_current_user)):
    response.headers["Cache-Control"] = "no-store"
    return await KitchenStageFollowups(db).list(user, project_id, stage=stage, page=page, limit=limit)


@router.post("/{project_id}/follow-ups")
async def create_stage_followup(project_id: str, body: CreateStageFollowup, response: Response,
                                user: UserPublic = Depends(get_current_user)):
    if floor_for_write(user) != "second-floor":
        raise HTTPException(403, "Select the Kitchen Floor for this interaction")
    response.headers["Cache-Control"] = "no-store"
    return await KitchenStageFollowups(db).create(user, project_id, body)


@router.post("/{project_id}/commands")
async def project_command(project_id: str, body: ProjectCommand, user: UserPublic = Depends(get_current_user)):
    if floor_for_write(user) != "second-floor":
        raise HTTPException(403, "Select the Kitchen Floor for this command")
    result = await KitchenProjectService(db).command(user, project_id, body)
    await _invalidate_projects()
    return result


@router.post("/{project_id}/attachments")
async def upload_attachment(project_id: str, expected_version: Annotated[int, Form(ge=1)],
                            idempotency_key: Annotated[CommandKey, Form()],
                            file: Annotated[UploadFile, File()], user: UserPublic = Depends(get_current_user)):
    if floor_for_write(user) != "second-floor":
        raise HTTPException(403, "Select the Kitchen Floor for this upload")
    from media_storage.factory import get_media_storage, private_bucket
    from services.kitchen_attachments import MAX_FILE_BYTES
    data = await file.read(MAX_FILE_BYTES + 1)
    try:
        async with _file_storage_operation():
            return await KitchenProjectService(db).attach(user, project_id, expected_version=expected_version,
                key=idempotency_key, filename=file.filename or "", content_type=file.content_type,
                data=data, storage=get_media_storage(), bucket=private_bucket())
    finally:
        await file.close()


@router.get("/{project_id}/attachments/{attachment_id}")
async def download_attachment(project_id: str, attachment_id: str, purpose: Literal["open", "download"] = "download", user: UserPublic = Depends(get_current_user)):
    from media_storage.factory import get_media_storage
    async with _file_storage_operation():
        data, metadata = await KitchenProjectService(db).attachment(user, project_id, attachment_id, get_media_storage(), purpose)
    return Response(data, media_type=metadata["content_type"], headers={
        "Content-Disposition": f"attachment; filename*=UTF-8''{quote(metadata['filename'])}",
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    })



@router.post("/{project_id}/file-transfers")
async def begin_file_transfer(project_id: str, body: "TransferStart", user: UserPublic = Depends(get_current_user)):
    if floor_for_write(user) != "second-floor":
        raise HTTPException(403, "Select the Kitchen Floor for file transfers")
    return await KitchenFileTransfers(db).begin(user, project_id, body)


@router.put("/{project_id}/file-transfers/{transfer_id}/parts/{index}")
async def put_file_part(project_id: str, transfer_id: str, index: int, body: "TransferChunk", user: UserPublic = Depends(get_current_user)):
    if floor_for_write(user) != "second-floor":
        raise HTTPException(403, "Select the Kitchen Floor for file transfers")
    return await KitchenFileTransfers(db).put_part(user, project_id, transfer_id, index, body)


@router.post("/{project_id}/file-transfers/{transfer_id}/finish")
async def finish_file_transfer(project_id: str, transfer_id: str, body: "TransferFinish", user: UserPublic = Depends(get_current_user)):
    if floor_for_write(user) != "second-floor":
        raise HTTPException(403, "Select the Kitchen Floor for file transfers")
    from media_storage.factory import get_media_storage, private_bucket
    async with _file_storage_operation():
        return await KitchenFileTransfers(db).finish(user, project_id, transfer_id, body, get_media_storage(), private_bucket())


@router.post("/{project_id}/file-transfers/{transfer_id}/finish-async")
async def finish_large_pdf(project_id: str, transfer_id: str, body: "TransferFinish", user: UserPublic = Depends(get_current_user)):
    if floor_for_write(user) != "second-floor":
        raise HTTPException(403, "Select the Kitchen Floor for file transfers")
    from media_storage.factory import get_media_storage, private_bucket
    service = KitchenFileTransfers(db)
    project, _ = await service.authorized(user, project_id)
    row = await service.session(user, project_id, transfer_id)
    from services import kitchen_access
    kitchen_access.require_upload(user, project, row.get("content_type", ""))
    if row.get("purpose") != "final_production":
        raise HTTPException(422, "This operation is only for Final Production PDFs")
    key = (user.id, transfer_id)
    if key not in _pdf_jobs and row["state"] != "completed":
        async def run():
            try:
                async with _file_storage_operation():
                    await service.finish(user, project_id, transfer_id, body, get_media_storage(), private_bucket())
            except Exception as exc:
                logging.getLogger("forge.kitchen").warning("PDF finalization failed (%s)", type(exc).__name__)
                message = exc.detail if isinstance(exc, HTTPException) and isinstance(exc.detail, str) else "PDF verification could not finish. Retry the upload."
                await db.kitchen_file_transfers.update_one({"_id": user.id, "transfer_id": transfer_id, "state": "open"}, {"$set": {"last_error": message}})
            finally:
                _pdf_jobs.pop(key, None)
        await db.kitchen_file_transfers.update_one({"_id": user.id, "transfer_id": transfer_id}, {"$unset": {"last_error": ""}})
        _pdf_jobs[key] = asyncio.create_task(run())
    return {"accepted": True}


@router.get("/{project_id}/file-transfers/{transfer_id}/status")
async def large_pdf_status(project_id: str, transfer_id: str, user: UserPublic = Depends(get_current_user)):
    service = KitchenFileTransfers(db)
    project, _ = await service.authorized(user, project_id)
    row = await service.session(user, project_id, transfer_id)
    from services import kitchen_access
    kitchen_access.require_upload(user, project, row.get("content_type", ""))
    from services.kitchen_file_transfers import now
    lease = row.get("finish_lease_until")
    expired = lease is None or lease.replace(tzinfo=__import__("datetime").timezone.utc) <= now()
    return {"state": row["state"], "last_error": row.get("last_error"), "retryable": row["state"] == "open" or row["state"] == "finishing" and expired}


@router.delete("/{project_id}/file-transfers/{transfer_id}")
async def cancel_file_transfer(project_id: str, transfer_id: str, user: UserPublic = Depends(get_current_user)):
    if floor_for_write(user) != "second-floor":
        raise HTTPException(403, "Select the Kitchen Floor for file transfers")
    return await KitchenFileTransfers(db).cancel(user, project_id, transfer_id)



@router.get("/{project_id}/attachments/{attachment_id}/parts/{index}")
async def download_file_part(project_id: str, attachment_id: str, index: int, purpose: Literal["open", "download"] = "download", user: UserPublic = Depends(get_current_user)):
    from media_storage.factory import get_media_storage
    from services.kitchen_file_transfers import download_part
    async with _file_storage_operation():
        data = await download_part(db, user, project_id, attachment_id, index, get_media_storage(), purpose)
    return Response(json.dumps(data),
                    media_type="application/json", headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})


@router.get("/{project_id}/file-transfers")
async def own_file_transfer(project_id: str, user: UserPublic = Depends(get_current_user)):
    if floor_for_write(user) != "second-floor":
        raise HTTPException(403, "Select the Kitchen Floor for file transfers")
    from services import kitchen_access
    await kitchen_access.require_capability(db, user, "view")
    row = await db.kitchen_file_transfers.find_one({"_id": user.id})
    if not row or row["state"] == "completed":
        return {"transfer": None}
    project = await db.kitchen_projects.find_one({"id": row["project_id"], "floor_id": "second-floor"})
    if not project or not kitchen_access.project_visible(project, user, {}):
        return {"transfer": None}
    try:
        kitchen_access.require_upload(user, project, row.get("content_type", ""))
    except HTTPException:
        return {"transfer": None}
    return {"transfer": {**KitchenFileTransfers(db).public(row), "project_id": row["project_id"]}}
