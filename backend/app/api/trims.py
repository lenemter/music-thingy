from __future__ import annotations

from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Response, status
from sqlalchemy.exc import IntegrityError
from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession

from app.api.deps import get_current_active_user
from app.database import get_db
from app.models.trim import UserTrackTrim
from app.models.user import User
from app.schemas.trim import TrackTrimRead, TrackTrimRequest
from services.music.dto import Service

router = APIRouter(prefix="/api/trims", tags=["trims"])

MAX_SERVICE_LENGTH = 50
MAX_SERVICE_ID_LENGTH = 255
ALLOWED_SERVICES = frozenset(s.value for s in Service)


def _normalize_track_ref(service: str, service_id: str) -> tuple[str, str]:
    srv = service.strip().lower()
    sid = service_id.strip()
    if not srv or not sid:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Не указан сервис или идентификатор трека",
        )
    if len(srv) > MAX_SERVICE_LENGTH or len(sid) > MAX_SERVICE_ID_LENGTH:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="Слишком длинный идентификатор сервиса или трека",
        )
    if srv not in ALLOWED_SERVICES:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="Неизвестный музыкальный сервис",
        )
    return srv, sid


def _serialize_trim(row: UserTrackTrim) -> TrackTrimRead:
    return TrackTrimRead(
        track_key=f"{row.service}:{row.service_id}",
        service=row.service,
        service_id=row.service_id,
        start=row.start_seconds,
        end=row.end_seconds,
        updated_at=row.updated_at,
    )


async def _update_existing_trim(
    db: AsyncSession,
    existing: UserTrackTrim,
    start: float,
    end: float,
    updated_at: datetime,
) -> TrackTrimRead:
    existing.start_seconds = start
    existing.end_seconds = end
    existing.updated_at = updated_at
    db.add(existing)
    await db.commit()
    await db.refresh(existing)
    return _serialize_trim(existing)


@router.get("", response_model=list[TrackTrimRead])
async def list_trims(
    current_user: Annotated[User, Depends(get_current_active_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> list[TrackTrimRead]:
    """Return all saved track trims for the current user."""
    assert current_user.id is not None
    stmt = (
        select(UserTrackTrim)
        .where(UserTrackTrim.user_id == current_user.id)
        .order_by(UserTrackTrim.updated_at.desc(), UserTrackTrim.id.desc())  # type: ignore[attr-defined,union-attr]
    )
    rows = list((await db.exec(stmt)).all())
    return [_serialize_trim(row) for row in rows]


@router.put("/{service}/{service_id}", response_model=TrackTrimRead)
async def upsert_trim(
    service: str,
    service_id: str,
    req: TrackTrimRequest,
    current_user: Annotated[User, Depends(get_current_active_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> TrackTrimRead:
    """Create or update a playback trim for a track."""
    assert current_user.id is not None
    srv, sid = _normalize_track_ref(service, service_id)
    now = datetime.now(UTC)

    stmt = select(UserTrackTrim).where(
        UserTrackTrim.user_id == current_user.id,
        UserTrackTrim.service == srv,
        UserTrackTrim.service_id == sid,
    )
    existing = (await db.exec(stmt)).first()
    if existing:
        return await _update_existing_trim(db, existing, req.start, req.end, now)

    entry = UserTrackTrim(
        user_id=current_user.id,
        service=srv,
        service_id=sid,
        start_seconds=req.start,
        end_seconds=req.end,
        updated_at=now,
    )
    db.add(entry)
    try:
        await db.commit()
        await db.refresh(entry)
        return _serialize_trim(entry)
    except IntegrityError:
        await db.rollback()
        existing = (await db.exec(stmt)).first()
        if not existing:
            raise
        return await _update_existing_trim(db, existing, req.start, req.end, now)


@router.delete("/{service}/{service_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_trim(
    service: str,
    service_id: str,
    current_user: Annotated[User, Depends(get_current_active_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> Response:
    """Remove a saved playback trim for a track (idempotent)."""
    assert current_user.id is not None
    srv, sid = _normalize_track_ref(service, service_id)

    stmt = select(UserTrackTrim).where(
        UserTrackTrim.user_id == current_user.id,
        UserTrackTrim.service == srv,
        UserTrackTrim.service_id == sid,
    )
    existing = (await db.exec(stmt)).first()
    if existing:
        await db.delete(existing)
        await db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
