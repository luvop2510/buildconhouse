from fastapi import APIRouter, Depends, HTTPException, Query, Response

from auth import floor_for_write, get_current_user
from models import UserPublic
from models_kitchen import Stage
from services.kitchen_access import KITCHEN_FLOOR
from services.kitchen_reminders import CreateReminder, KitchenReminders, PostponeReminder, ReminderTab

router = APIRouter(prefix="/crm/reminders")


def reminders_service():
    from routes import kitchen_routes
    return KitchenReminders(kitchen_routes.db)


def require_selected_kitchen(floor_id):
    if floor_id != KITCHEN_FLOOR:
        raise HTTPException(403, "Select the Kitchen Floor for this follow-up")


@router.get("")
async def reminder_list(response: Response, tab: ReminderTab = "all", search: str = Query("", max_length=250),
                        assignee: str | None = Query(None, max_length=128),
                        project_id: str | None = Query(None, max_length=128),
                        page: int = Query(1, ge=1, le=100000), limit: int = Query(30, ge=1, le=100),
                        service: KitchenReminders = Depends(reminders_service),
                        user: UserPublic = Depends(get_current_user)):
    response.headers["Cache-Control"] = "no-store"
    return await service.view(user, tab=tab, search=search, assignee=assignee, project_id=project_id, page=page, limit=limit)


@router.get("/summary")
async def reminder_summary(response: Response, service: KitchenReminders = Depends(reminders_service),
                           user: UserPublic = Depends(get_current_user)):
    response.headers["Cache-Control"] = "no-store"
    return await service.summary(user)


@router.get("/pending")
async def reminder_pending(response: Response, service: KitchenReminders = Depends(reminders_service),
                           user: UserPublic = Depends(get_current_user)):
    response.headers["Cache-Control"] = "no-store"
    summary = await service.summary(user, include_rows=False)
    return {"pending": summary["pending"]}


@router.get("/members")
async def reminder_members(response: Response, project_id: str | None = Query(None, max_length=128), stage: Stage | None = None,
                           service: KitchenReminders = Depends(reminders_service),
                           user: UserPublic = Depends(get_current_user)):
    response.headers["Cache-Control"] = "no-store"
    return {"rows": await service.members(user, project_id, stage)}


@router.get("/{project_id}/next")
async def next_reminder(project_id: str, response: Response, service: KitchenReminders = Depends(reminders_service),
                        user: UserPublic = Depends(get_current_user)):
    response.headers["Cache-Control"] = "no-store"
    return await service.next(user, project_id)


@router.patch("/{project_id}")
async def create_reminder(project_id: str, body: CreateReminder, service: KitchenReminders = Depends(reminders_service),
                          user: UserPublic = Depends(get_current_user)):
    require_selected_kitchen(floor_for_write(user))
    return await service.schedule(user, project_id, body)


@router.patch("/{project_id}/{reminder_id}/complete")
async def complete_reminder(project_id: str, reminder_id: str,
                            service: KitchenReminders = Depends(reminders_service),
                            user: UserPublic = Depends(get_current_user)):
    require_selected_kitchen(floor_for_write(user))
    return await service.complete(user, project_id, reminder_id)


@router.patch("/{project_id}/{reminder_id}/postpone")
async def postpone_reminder(project_id: str, reminder_id: str, body: PostponeReminder,
                            service: KitchenReminders = Depends(reminders_service),
                            user: UserPublic = Depends(get_current_user)):
    require_selected_kitchen(floor_for_write(user))
    return await service.postpone(user, project_id, reminder_id, body)
