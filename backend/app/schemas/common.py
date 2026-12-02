from __future__ import annotations

from typing import Annotated

from pydantic import AfterValidator, StringConstraints

from services.music.dto import Service

ALLOWED_SERVICES = frozenset(s.value for s in Service)


def _validate_known_service(value: str) -> str:
    if value not in ALLOWED_SERVICES:
        raise ValueError("Неизвестный музыкальный сервис")
    return value


ServiceName = Annotated[
    str,
    StringConstraints(strip_whitespace=True, to_lower=True, min_length=1, max_length=50),
    AfterValidator(_validate_known_service),
]

ServiceId = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=255),
]
