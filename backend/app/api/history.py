from __future__ import annotations

from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy import delete
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from app.api.deps import get_current_active_user
from app.api.music import _get_source_code, _get_user_liked_keys, _yandex_proxy_url
from app.api.playlists import _resolve_track_snapshot
from app.core.streaming import create_stream_signature
from app.database import get_db
from app.models.history import UserListeningHistory, UserPlaylistHistory
from app.models.upload import UserUpload
from app.models.user import User
from app.schemas.history import PlaylistPlayRead, PlaylistPlayRequest
from app.schemas.music import PlaybackInfo, TrackRead
from app.schemas.playlist import TrackRef
from services.music.dto import Service

router = APIRouter(prefix="/api/history", tags=["history"])

MAX_HISTORY = 100


@router.get("/tracks", response_model=list[TrackRead])
async def get_listening_history(
    current_user: Annotated[User, Depends(get_current_active_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
    offset: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=100),
) -> list[TrackRead]:
    """Return the user's recent listening history ordered from newest to oldest."""
    assert current_user.id is not None
    stmt = (
        select(UserListeningHistory)
        .where(UserListeningHistory.user_id == current_user.id)
        .order_by(UserListeningHistory.played_at.desc(), UserListeningHistory.id.desc())  # type: ignore[attr-defined,union-attr]
        .offset(offset)
        .limit(limit)
    )
    rows = list((await db.exec(stmt)).all())
    if not rows:
        return []

    liked_keys = await _get_user_liked_keys(db, current_user.id)

    local_ids = [int(r.service_id) for r in rows if r.service == Service.LOCAL.value and r.service_id.isdigit()]
    local_uploads: dict[int, UserUpload] = {}
    if local_ids:
        up_res = await db.exec(
            select(UserUpload).where(
                UserUpload.user_id == current_user.id,
                col(UserUpload.id).in_(local_ids),
            )
        )
        local_uploads = {u.id: u for u in up_res.all() if u.id is not None}

    tracks_out: list[TrackRead] = []
    for row in rows:
        srv = row.service.lower()
        key = f"{srv}:{row.service_id}"
        numeric_id = abs(hash(key)) % 10_000_000 + 1
        source_code = _get_source_code(srv)
        is_liked = (srv, row.service_id) in liked_keys

        stream_url: str | None = None
        cover = row.cover or ""
        title = row.title
        artist = row.artist
        duration = row.duration

        if srv == Service.LOCAL.value and row.service_id.isdigit():
            upload = local_uploads.get(int(row.service_id))
            if upload and upload.id is not None:
                sig = create_stream_signature(upload.id, upload.user_id)
                stream_url = f"/api/uploads/{upload.id}/stream?sig={sig}"
                cover = upload.cover_template or (f"/api/uploads/{upload.id}/cover" if upload.cover_file else cover)
                title = upload.title
                artist = upload.artist
                duration = upload.duration_seconds
        elif srv == Service.YANDEX.value:
            stream_url = _yandex_proxy_url(srv, row.service_id, current_user.id)

        tracks_out.append(
            TrackRead(
                id=numeric_id,
                track_key=key,
                service=srv,
                service_id=row.service_id,
                title=title,
                artist=artist,
                artists=[artist] if artist else [],
                cover=cover,
                artwork_url=cover or None,
                duration=duration,
                duration_ms=duration * 1000,
                sources=[source_code],
                source=source_code,
                is_playable=True,
                liked=is_liked,
                direct_audio_url=stream_url,
                stream_url=stream_url,
                playback=PlaybackInfo(
                    kind="direct_url",
                    ref=stream_url,
                    direct_audio_url=stream_url,
                ) if stream_url else None,
            )
        )

    return tracks_out


@router.post("/tracks", status_code=status.HTTP_204_NO_CONTENT)
async def record_track_play(
    ref: TrackRef,
    current_user: Annotated[User, Depends(get_current_active_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> Response:
    """Record a track play in the user's listening history (deduplicated, capped at 100)."""
    assert current_user.id is not None
    srv, sid, title, artist, cover, duration = await _resolve_track_snapshot(db, current_user, ref)
    now = datetime.now(UTC)

    existing_stmt = select(UserListeningHistory).where(
        UserListeningHistory.user_id == current_user.id,
        UserListeningHistory.service == srv,
        UserListeningHistory.service_id == sid,
    )
    existing = (await db.exec(existing_stmt)).first()
    if existing:
        existing.title = title
        existing.artist = artist
        existing.cover = cover
        existing.duration = duration
        existing.played_at = now
        db.add(existing)
    else:
        db.add(
            UserListeningHistory(
                user_id=current_user.id,
                service=srv,
                service_id=sid,
                title=title,
                artist=artist,
                cover=cover,
                duration=duration,
                played_at=now,
            )
        )

    await db.flush()

    overflow_stmt = (
        select(UserListeningHistory.id)
        .where(UserListeningHistory.user_id == current_user.id)
        .order_by(UserListeningHistory.played_at.desc(), UserListeningHistory.id.desc())  # type: ignore[attr-defined,union-attr]
        .offset(MAX_HISTORY)
    )
    overflow_ids = [row_id for row_id in (await db.exec(overflow_stmt)).all() if row_id is not None]
    if overflow_ids:
        await db.exec(
            delete(UserListeningHistory).where(col(UserListeningHistory.id).in_(overflow_ids))
        )

    await db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/playlists", response_model=list[PlaylistPlayRead])
async def get_playlist_plays(
    current_user: Annotated[User, Depends(get_current_active_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> list[PlaylistPlayRead]:
    """Return last-played timestamps for playlists."""
    assert current_user.id is not None
    stmt = (
        select(UserPlaylistHistory)
        .where(UserPlaylistHistory.user_id == current_user.id)
        .order_by(UserPlaylistHistory.played_at.desc(), UserPlaylistHistory.id.desc())  # type: ignore[attr-defined,union-attr]
    )
    rows = list((await db.exec(stmt)).all())
    return [PlaylistPlayRead(playlist_id=row.playlist_key, played_at=row.played_at) for row in rows]


@router.post("/playlists", response_model=PlaylistPlayRead)
async def record_playlist_play(
    req: PlaylistPlayRequest,
    current_user: Annotated[User, Depends(get_current_active_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> PlaylistPlayRead:
    """Record or update the last-played timestamp for a playlist."""
    assert current_user.id is not None
    playlist_key = req.playlist_id.strip()
    if not playlist_key:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Не указан идентификатор плейлиста",
        )

    now = datetime.now(UTC)
    stmt = select(UserPlaylistHistory).where(
        UserPlaylistHistory.user_id == current_user.id,
        UserPlaylistHistory.playlist_key == playlist_key,
    )
    existing = (await db.exec(stmt)).first()
    if existing:
        existing.played_at = now
        db.add(existing)
        await db.commit()
        await db.refresh(existing)
        return PlaylistPlayRead(playlist_id=existing.playlist_key, played_at=existing.played_at)

    entry = UserPlaylistHistory(
        user_id=current_user.id,
        playlist_key=playlist_key,
        played_at=now,
    )
    db.add(entry)
    await db.commit()
    await db.refresh(entry)
    return PlaylistPlayRead(playlist_id=entry.playlist_key, played_at=entry.played_at)
