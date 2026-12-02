from __future__ import annotations

from typing import Annotated

from pydantic import BeforeValidator, StringConstraints

from services.music.dto import Service


def _parse_service(value: str | Service) -> Service:
    if isinstance(value, Service):
        return value
    cleaned = value.strip().lower()
    if not cleaned or len(cleaned) > 50:
        raise ValueError("Некорректный музыкальный сервис")
    try:
        return Service(cleaned)
    except ValueError as exc:
        raise ValueError("Неизвестный музыкальный сервис") from exc


ServiceName = Annotated[Service, BeforeValidator(_parse_service)]

ServiceId = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=255),
]
