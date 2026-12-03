import { useCallback, useEffect, useRef, useState } from "react";
import TrackRow from "../entities/TrackRow.tsx";
import { TrackListSkeleton } from "../entities/Skeleton.tsx";
import { searchMusic } from "../shared/api.ts";
import { trackFromFile, trackFromRead } from "../shared/music/convert.ts";
import { getServiceName } from "../shared/music/services.ts";
import { useVirtualWindow } from "../shared/useVirtualWindow.ts";
import type { ServiceError, ServiceId } from "../shared/music/types.ts";
import type { Service, Track, UserFile } from "../shared/types.ts";

type SearchResultsProps = {
    query: string
    currentTrack: Track
    services: Service[]
    searchServices: ServiceId[]
    files: UserFile[]
    onPlay: (track: Track, queue: Track[]) => void
    onClose: () => void
    onOpenSources: () => void
}

const PAGE_SIZE = 20;

function SearchResults({ query, currentTrack, services, searchServices, files, onPlay, onClose, onOpenSources }: SearchResultsProps) {
    const hasLinked = services.some((service) => service.linked);
    const hasConnected = services.some((service) => service.online);
    const noSearchServiceSelected = hasConnected && searchServices.length === 0;

    const [tracks, setTracks] = useState<Track[]>([]);
    const [serviceErrors, setServiceErrors] = useState<ServiceError[]>([]);
    const [error, setError] = useState("");
    const [isLoading, setIsLoading] = useState(!noSearchServiceSelected);
    const [isLoadingMore, setIsLoadingMore] = useState(false);
    const [offset, setOffset] = useState(0);
    const [hasMore, setHasMore] = useState(false);
    const loadMoreRef = useRef<HTMLDivElement>(null);
    const { listRef, start, end, paddingTop, paddingBottom } = useVirtualWindow(tracks.length);

    useEffect(() => {
        if (noSearchServiceSelected) {
            return;
        }
        let isActual = true;

        searchMusic({
            query,
            services: hasConnected ? searchServices : undefined,
            types: ["track"],
            limit: PAGE_SIZE,
            offset: 0,
        })
            .then((result) => {
                if (!isActual) {
                    return;
                }
                const text = query.toLowerCase();
                const ownTracks = files
                    .filter((file) => file.name.toLowerCase().includes(text) || file.artist.toLowerCase().includes(text))
                    .map(trackFromFile);
                setError("");
                setOffset(0);
                setTracks([...ownTracks, ...result.tracks.map(trackFromRead)]);
                setServiceErrors(result.errors);
                setHasMore(Boolean(result.has_more));
            })
            .catch((err) => {
                if (!isActual) {
                    return;
                }
                setTracks([]);
                setServiceErrors([]);
                setHasMore(false);
                setError(err instanceof Error ? err.message : "Не удалось выполнить поиск");
            })
            .finally(() => {
                if (isActual) {
                    setIsLoading(false);
                }
            });

        return () => {
            isActual = false;
        };
    }, [query, files, hasConnected, noSearchServiceSelected, searchServices]);

    const handleLoadMore = useCallback(async () => {
        if (isLoading || isLoadingMore || !hasMore || noSearchServiceSelected) {
            return;
        }
        const nextOffset = offset + PAGE_SIZE;
        setIsLoadingMore(true);
        try {
            const result = await searchMusic({
                query,
                services: hasConnected ? searchServices : undefined,
                types: ["track"],
                limit: PAGE_SIZE,
                offset: nextOffset,
            });
            const nextTracks = result.tracks.map(trackFromRead);
            setTracks((prev) => {
                const seen = new Set(prev.map((t) => t.id));
                const fresh = nextTracks.filter((t) => !seen.has(t.id));
                return [...prev, ...fresh];
            });
            setServiceErrors(result.errors);
            setOffset(nextOffset);
            setHasMore(Boolean(result.has_more));
        } catch (err) {
            setError(err instanceof Error ? err.message : "Не удалось загрузить ещё");
        } finally {
            setIsLoadingMore(false);
        }
    }, [hasConnected, hasMore, isLoading, isLoadingMore, noSearchServiceSelected, offset, query, searchServices]);

    useEffect(() => {
        const el = loadMoreRef.current;
        if (!el || isLoading || isLoadingMore || !hasMore || noSearchServiceSelected) {
            return;
        }
        const observer = new IntersectionObserver(
            (entries) => {
                if (entries.some((entry) => entry.isIntersecting)) {
                    void handleLoadMore();
                }
            },
            { rootMargin: "300px 0px" },
        );
        observer.observe(el);
        return () => observer.disconnect();
    }, [handleLoadMore, hasMore, isLoading, isLoadingMore, noSearchServiceSelected]);

    return (
        <section className="section search-results">
            <div className="section-header">
                <h2>Поиск: «{query}»</h2>
                <button className="section-link search-close" onClick={onClose}>← НАЗАД</button>
            </div>

            {!hasLinked && (
                <p className="search-note">
                    Аккаунты не привязаны — ищем в общем каталоге.{" "}
                    <button className="link-button" onClick={onOpenSources}>Привязать аккаунты</button>
                </p>
            )}

            {hasLinked && !hasConnected && (
                <p className="search-note">
                    Все ваши сервисы выключены — ищем в общем каталоге.{" "}
                    <button className="link-button" onClick={onOpenSources}>Открыть источники</button>
                </p>
            )}

            {isLoading && <TrackListSkeleton count={6} label="Ищем во всех сервисах"/>}

            {!isLoading && error && <p className="search-note error">{error}</p>}

            {!isLoading && !error && noSearchServiceSelected && (
                <p className="search-note">Выберите хотя бы один сервис в строке поиска</p>
            )}

            {!isLoading && !error && !noSearchServiceSelected && tracks.length === 0 && (
                <p className="search-note">Ничего не нашлось</p>
            )}

            {!isLoading && tracks.length > 0 && (
                <ol
                    className="track-list"
                    ref={listRef}
                    style={paddingTop || paddingBottom ? { paddingTop, paddingBottom } : undefined}
                >
                    {tracks.slice(start, end).map((track, index) => (
                        <TrackRow
                            key={track.id}
                            track={track}
                            number={start + index + 1}
                            isPlaying={track.id === currentTrack.id}
                            services={services}
                            onPlay={(track) => onPlay(track, tracks)}
                        />
                    ))}
                </ol>
            )}

            {!isLoading && hasMore && (
                <div ref={loadMoreRef} style={{ padding: "12px 0", textAlign: "center" }}>
                    {isLoadingMore && <p className="search-note">Загружаем ещё…</p>}
                </div>
            )}

            {!isLoading && serviceErrors.map((item) => (
                <p key={item.service} className="search-note error">
                    {getServiceName(item.service)}: {item.message}
                </p>
            ))}
        </section>
    )
}

export default SearchResults
