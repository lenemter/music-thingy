from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable, Sequence
from typing import Any, ClassVar, Protocol, TypeVar

from app.config import settings

from .base import AdapterError, BaseMusicAdapter
from .dto import (
    CODE_TO_SERVICE_MAP,
    SERVICE_CODE_MAP,
    AlbumDTO,
    ArtistDTO,
    ErrorKind,
    PlaylistDTO,
    SearchResultDTO,
    SearchType,
    Service,
    ServiceErrorDTO,
    TrackDTO,
)
from .vk import VkMusicAdapter
from .yandex import YandexMusicAdapter
from .youtube_music import YouTubeMusicAdapter

log = logging.getLogger(__name__)

_FRIENDLY_ERROR_MESSAGES: dict[ErrorKind, str] = {
    ErrorKind.TIMEOUT: "Сервис не ответил вовремя",
    ErrorKind.AUTH_FAILED: "Нужно подключить аккаунт заново",
    ErrorKind.RATE_LIMIT: "Слишком много запросов, попробуйте позже",
    ErrorKind.QUOTA_EXCEEDED: "Исчерпан лимит запросов к сервису",
    ErrorKind.NOT_SUPPORTED: "Сервис не поддерживается",
    ErrorKind.UNAVAILABLE: "Сервис временно недоступен",
    ErrorKind.UNKNOWN: "Не удалось загрузить данные",
}


def _friendly_error_message(kind: ErrorKind) -> str:
    return _FRIENDLY_ERROR_MESSAGES.get(kind, "Не удалось загрузить данные")

_K = TypeVar("_K")
_R = TypeVar("_R")


class ServiceCredentials(Protocol):
    @property
    def service(self) -> str: ...
    token: str | None
    extra_data: str | None
    account_id: str | None


class MusicAggregator:
    """Aggregates searches and track/media retrieval across music services.

    Supports dynamic adapter registration, user-scoped adapters with individual
    authorization credentials, and personal library retrieval (playlists, favorites).
    """

    REQUEST_TIMEOUT_SECONDS: float = 10.0

    ADAPTER_CLASSES: ClassVar[dict[Service, type[BaseMusicAdapter]]] = {
        Service.YANDEX: YandexMusicAdapter,
        Service.YOUTUBE: YouTubeMusicAdapter,
        Service.VK: VkMusicAdapter,
    }

    def __init__(self) -> None:
        self._adapters: dict[Service, BaseMusicAdapter] = {}
        self._init_adapters()

    def _init_adapters(self) -> None:
        # 1. Initialize Yandex Music adapter
        try:
            self._adapters[Service.YANDEX] = YandexMusicAdapter(token=settings.YANDEX_MUSIC_TOKEN)
            log.info("YandexMusicAdapter initialized successfully.")
        except Exception as e:  # noqa: BLE001
            log.warning("Could not initialize Yandex adapter: %s", e)

        # 2. Initialize YouTube Music adapter
        try:
            self._adapters[Service.YOUTUBE] = YouTubeMusicAdapter()
            log.info("YouTubeMusicAdapter initialized successfully.")
        except Exception as e:  # noqa: BLE001
            log.warning("Could not initialize YouTube adapter: %s", e)

    def register_adapter(self, adapter: BaseMusicAdapter) -> None:
        """Register an adapter for a service dynamically."""
        self._adapters[adapter.service] = adapter
        log.info("Registered adapter for %s", adapter.service)

    def unregister_adapter(self, service: Service) -> None:
        """Unregister an adapter for a service."""
        if service in self._adapters:
            del self._adapters[service]

    def get_adapter(self, service: Service | str) -> BaseMusicAdapter | None:
        if isinstance(service, str):
            resolved = CODE_TO_SERVICE_MAP.get(service.lower(), CODE_TO_SERVICE_MAP.get(service))
            if not resolved:
                return None
            service = resolved
        return self._adapters.get(service)

    def is_service_online(self, service: Service | str) -> bool:
        return self.get_adapter(service) is not None

    def get_services_status(self, enabled_services: set[str] | None = None) -> list[dict[str, Any]]:
        """Returns the list of supported services and their availability status matching frontend `Service[]`."""
        all_supported = [
            (Service.YANDEX, "ЯМ", "Яндекс Музыка", "Яндекс"),
            (Service.YOUTUBE, "YT", "YouTube", "YouTube"),
            (Service.VK, "VK", "VK Музыка", "VK"),
            (Service.SPOTIFY, "SP", "Spotify", "Spotify"),
            (Service.SOUNDCLOUD, "SC", "SoundCloud", "SoundCloud"),
        ]

        result = []
        for s_enum, code, name, short_name in all_supported:
            adapter = self._adapters.get(s_enum)
            is_online = adapter is not None
            if enabled_services is not None:
                is_online = is_online and (code in enabled_services or s_enum.value in enabled_services)

            result.append({
                "code": code,
                "name": name,
                "shortName": short_name,
                "service": s_enum.value,
                "online": is_online,
            })
        return result

    def create_user_adapter(
        self,
        service: Service | str,
        token: str | None = None,
        extra_data: str | None = None,
    ) -> BaseMusicAdapter | None:
        """Creates or returns an adapter instance configured with the user's specific credentials."""
        srv = service if isinstance(service, Service) else CODE_TO_SERVICE_MAP.get(str(service).lower())
        if not srv:
            return None

        adapter_cls = self.ADAPTER_CLASSES.get(srv)
        if adapter_cls:
            user_adapter = adapter_cls.create_from_credentials(token=token, extra_data=extra_data)
            if user_adapter:
                return user_adapter

        return self.get_adapter(srv)

    async def _gather_with_timeout(
        self,
        items: Sequence[_K],
        worker: Callable[[_K], Awaitable[_R]],
        service_of: Callable[[_K], Service],
        error_result: Callable[[Service, ErrorKind, str], _R],
        action_label: str,
    ) -> list[_R]:
        """Run per-service async calls concurrently with a per-service timeout and error capture."""
        if not items:
            return []

        async def _run_one(item: _K) -> _R:
            srv = service_of(item)
            try:
                return await asyncio.wait_for(
                    worker(item),
                    timeout=self.REQUEST_TIMEOUT_SECONDS,
                )
            except TimeoutError:
                log.warning("Timed out during %s for service %s", action_label, srv.value)
                return error_result(srv, ErrorKind.TIMEOUT, _friendly_error_message(ErrorKind.TIMEOUT))
            except AdapterError as e:
                log.warning("%s failed for service %s (%s): %s", action_label, srv.value, e.kind.value, e)
                return error_result(srv, e.kind, _friendly_error_message(e.kind))
            except Exception as e:  # noqa: BLE001
                log.warning("%s failed for service %s: %s", action_label, srv.value, e)
                return error_result(srv, ErrorKind.UNAVAILABLE, _friendly_error_message(ErrorKind.UNAVAILABLE))

        return list(await asyncio.gather(*(_run_one(item) for item in items), return_exceptions=False))

    async def get_all_user_playlists(
        self,
        accounts: Sequence[ServiceCredentials],
        limit: int = 50,
    ) -> tuple[list[PlaylistDTO], list[ServiceErrorDTO]]:
        """Fetch playlists concurrently across all given user service accounts."""
        def _resolve_srv(acc: ServiceCredentials) -> Service:
            return CODE_TO_SERVICE_MAP.get(acc.service.lower(), Service.YANDEX)

        async def _fetch(acc: ServiceCredentials) -> tuple[list[PlaylistDTO], ServiceErrorDTO | None]:
            items = await self.get_user_playlists(
                service=acc.service,
                token=acc.token,
                extra_data=acc.extra_data,
                account_id=acc.account_id,
                limit=limit,
            )
            return items, None

        results = await self._gather_with_timeout(
            accounts,
            _fetch,
            _resolve_srv,
            lambda srv, kind, msg: ([], ServiceErrorDTO(service=srv, kind=kind, message=msg)),
            "get_user_playlists",
        )
        playlists: list[PlaylistDTO] = []
        errors: list[ServiceErrorDTO] = []
        for batch, err in results:
            playlists.extend(batch)
            if err:
                errors.append(err)
        return playlists, errors

    async def get_all_user_favorites(
        self,
        accounts: Sequence[ServiceCredentials],
        limit: int = 50,
    ) -> tuple[list[TrackDTO], list[ServiceErrorDTO]]:
        """Fetch favorite tracks concurrently across all given user service accounts."""
        def _resolve_srv(acc: ServiceCredentials) -> Service:
            return CODE_TO_SERVICE_MAP.get(acc.service.lower(), Service.YANDEX)

        async def _fetch(acc: ServiceCredentials) -> tuple[list[TrackDTO], ServiceErrorDTO | None]:
            items = await self.get_user_favorites(
                service=acc.service,
                token=acc.token,
                extra_data=acc.extra_data,
                account_id=acc.account_id,
                limit=limit,
            )
            return items, None

        results = await self._gather_with_timeout(
            accounts,
            _fetch,
            _resolve_srv,
            lambda srv, kind, msg: ([], ServiceErrorDTO(service=srv, kind=kind, message=msg)),
            "get_user_favorites",
        )
        tracks: list[TrackDTO] = []
        errors: list[ServiceErrorDTO] = []
        for batch, err in results:
            tracks.extend(batch)
            if err:
                errors.append(err)
        return tracks, errors

    async def get_user_playlists(
        self,
        service: Service | str,
        token: str | None = None,
        extra_data: str | None = None,
        account_id: str | None = None,
        limit: int = 50,
    ) -> list[PlaylistDTO]:
        adapter = self.create_user_adapter(service, token=token, extra_data=extra_data)
        if not adapter:
            return []
        return await asyncio.to_thread(adapter.get_user_playlists, account_id=account_id, limit=limit)

    async def get_user_favorites(
        self,
        service: Service | str,
        token: str | None = None,
        extra_data: str | None = None,
        account_id: str | None = None,
        limit: int = 50,
    ) -> list[TrackDTO]:
        adapter = self.create_user_adapter(service, token=token, extra_data=extra_data)
        if not adapter:
            return []
        return await asyncio.to_thread(adapter.get_user_favorites, account_id=account_id, limit=limit)

    async def set_track_like(
        self,
        service: Service | str,
        service_id: str,
        liked: bool,
        token: str | None = None,
        extra_data: str | None = None,
        account_id: str | None = None,
        adapter: BaseMusicAdapter | None = None,
    ) -> bool:
        """Sync like / unlike state with external service. Returns True if sync succeeded."""
        adapter = adapter or self.create_user_adapter(service, token=token, extra_data=extra_data)
        if not adapter:
            return False
        return await asyncio.to_thread(adapter.set_track_like, service_id, liked)

    async def search(
        self,
        query: str,
        services: list[Service | str] | None = None,
        types: frozenset[SearchType] = frozenset({SearchType.TRACK}),
        limit_per_service: int = 10,
        user_adapters: dict[Service, BaseMusicAdapter] | None = None,
    ) -> SearchResultDTO:
        # If no specific services requested, try all supported services
        if not services:
            services = [Service.YANDEX, Service.YOUTUBE, Service.VK, Service.SPOTIFY, Service.SOUNDCLOUD]
            services += [s for s in (user_adapters or {}) if s not in services]

        # Resolve requested services
        target_services: list[Service] = []
        missing_services: list[Service] = []
        for s in services:
            resolved = s if isinstance(s, Service) else CODE_TO_SERVICE_MAP.get(s.lower(), CODE_TO_SERVICE_MAP.get(s))
            if not resolved:
                continue

            # Check if user has a custom adapter or global adapter is registered
            adapter = (user_adapters and user_adapters.get(resolved)) or self._adapters.get(resolved)
            if adapter and resolved not in target_services:
                target_services.append(resolved)
            elif not adapter and resolved not in missing_services:
                missing_services.append(resolved)

        async def _query_service(srv: Service) -> SearchResultDTO:
            adapter = (user_adapters and user_adapters.get(srv)) or self._adapters[srv]
            return await asyncio.to_thread(adapter.search, query, types, limit_per_service)

        results = await self._gather_with_timeout(
            target_services,
            _query_service,
            lambda srv: srv,
            lambda srv, kind, msg: SearchResultDTO(
                query=query,
                errors=(ServiceErrorDTO(service=srv, kind=kind, message=msg),),
            ),
            "search",
        )

        all_tracks: list[TrackDTO] = []
        all_artists: list[ArtistDTO] = []
        all_albums: list[AlbumDTO] = []
        all_playlists: list[PlaylistDTO] = []
        all_errors: list[ServiceErrorDTO] = []

        # Record missing adapter errors
        for m in missing_services:
            all_errors.append(
                ServiceErrorDTO(
                    service=m,
                    kind=ErrorKind.NOT_SUPPORTED,
                    message=f"Адаптер для сервиса {m.value} ещё не подключён или недоступен",
                )
            )

        for r in results:
            all_tracks.extend(r.tracks)
            all_artists.extend(r.artists)
            all_albums.extend(r.albums)
            all_playlists.extend(r.playlists)
            all_errors.extend(r.errors)

        merged_tracks = self._aggregate_tracks(all_tracks)

        return SearchResultDTO(
            query=query,
            tracks=tuple(merged_tracks),
            artists=tuple(all_artists),
            albums=tuple(all_albums),
            playlists=tuple(all_playlists),
            errors=tuple(all_errors),
        )

    def _aggregate_tracks(self, tracks: list[TrackDTO]) -> list[TrackDTO]:
        """Groups matching tracks across services to combine `sources` tags (e.g. ['ЯМ', 'YT'])."""
        by_key: dict[str, list[TrackDTO]] = {}
        for t in tracks:
            norm_title = "".join(ch for ch in t.title.lower() if ch.isalnum() or ch.isspace()).strip()
            norm_artist = "".join(ch for ch in t.artist_display.lower() if ch.isalnum() or ch.isspace()).strip()
            key = f"{norm_title}::{norm_artist}"
            by_key.setdefault(key, []).append(t)

        merged: list[TrackDTO] = []
        for group in by_key.values():
            primary = group[0]
            sources: list[str] = []
            for item in group:
                code = SERVICE_CODE_MAP.get(item.service, str(item.service.value).upper()[:2])
                if code not in sources:
                    sources.append(code)

            updated = TrackDTO(
                service=primary.service,
                service_id=primary.service_id,
                title=primary.title,
                artists=primary.artists,
                is_playable=primary.is_playable,
                artist_ids=primary.artist_ids,
                duration_ms=primary.duration_ms,
                album=primary.album,
                playback=primary.playback,
                direct_audio_url=primary.direct_audio_url,
                external_url=primary.external_url,
                artwork_url=primary.artwork_url,
                sources=tuple(sources),
                edited=primary.edited,
                liked=primary.liked,
            )
            merged.append(updated)

        return merged

    async def get_track(
        self,
        service: Service | str,
        service_id: str,
        adapter: BaseMusicAdapter | None = None,
    ) -> TrackDTO | None:
        adapter = adapter or self.get_adapter(service)
        if not adapter:
            return None
        return await asyncio.to_thread(adapter.get_track, service_id)

    async def get_album(self, service: Service | str, service_id: str) -> AlbumDTO | None:
        adapter = self.get_adapter(service)
        if not adapter:
            return None
        return await asyncio.to_thread(adapter.get_album, service_id)

    async def get_artist(self, service: Service | str, service_id: str) -> ArtistDTO | None:
        adapter = self.get_adapter(service)
        if not adapter:
            return None
        return await asyncio.to_thread(adapter.get_artist, service_id)

    async def get_playlist(
        self,
        service: Service | str,
        service_id: str,
        adapter: BaseMusicAdapter | None = None,
    ) -> PlaylistDTO | None:
        adapter = adapter or self.get_adapter(service)
        if not adapter:
            return None
        return await asyncio.to_thread(adapter.get_playlist, service_id)


aggregator = MusicAggregator()
