from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, Field

from app.schemas.common import ServiceId, ServiceName


class TrackRef(BaseModel):
    service: ServiceName
    service_id: ServiceId
    title: str | None = None
    artist: str | None = None
    cover: str | None = None
    duration: int | None = Field(default=None, ge=0)


class PlaylistCreateRequest(BaseModel):
    name: str
    tracks: list[TrackRef] = Field(default_factory=list)


class PlaylistUpdateRequest(BaseModel):
    name: str


class UserPlaylistRead(BaseModel):
    id: int
    name: str
    tracks_count: int = 0
    duration: int = 0
    covers: list[str] = Field(default_factory=list)
    created_at: datetime
    updated_at: datetime
