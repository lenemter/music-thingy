import type { Track } from "./types.ts";
import { likeTrack, unlikeTrack } from "./api.ts";
import { createSyncedStore } from "./syncedStore.ts";

type LikedEntry = {
    key: string
    track: Track
    likedAt: number
}

type LikesState = {
    entries: LikedEntry[]
    hiddenKeys: Set<string>
}

const store = createSyncedStore<LikesState>(() => ({ entries: [], hiddenKeys: new Set() }));

export function getTrackKey(track: Track) {
    return track.service && track.serviceId ? track.service + ":" + track.serviceId : track.id;
}

function getLikeKey(service: string, serviceId: string) {
    return service + ":" + serviceId;
}

function snapshot(track: Track): Track {
    const copy: Track = { ...track, liked: true };
    delete copy.unavailable;
    if (track.service === "local") {
        delete copy.audioUrl;
    }
    return copy;
}

export const subscribeLikes = store.subscribe;

export function getLikedTracks(): Track[] {
    const { entries, hiddenKeys } = store.get();
    return entries
        .filter((entry) => !hiddenKeys.has(entry.key))
        .sort((a, b) => b.likedAt - a.likedAt)
        .map((entry) => ({ ...entry.track, liked: true }));
}

export function isTrackLiked(service: string, serviceId: string) {
    const key = getLikeKey(service, serviceId);
    const { entries, hiddenKeys } = store.get();
    return entries.some((entry) => entry.key === key) && !hiddenKeys.has(key);
}

export function isLikeHidden(service: string, serviceId: string) {
    return store.get().hiddenKeys.has(getLikeKey(service, serviceId));
}

function buildEntries(tracks: Track[]): LikedEntry[] {
    const now = Date.now();
    return tracks.map((track, index) => ({
        key: getTrackKey(track),
        track: snapshot(track),
        likedAt: now - index,
    }));
}

export function setLikedCache(tracks: Track[]) {
    store.set({ ...store.get(), entries: buildEntries(tracks) });
}

export function syncLikedCache(fetcher: () => Promise<Track[]>): Promise<void> {
    return store.sync(async () => {
        const tracks = await fetcher();
        return {
            ...store.get(),
            entries: buildEntries(tracks),
        };
    });
}

export function clearLikedCache() {
    store.clear();
}

function likeInfo(track: Track) {
    const cover = track.cover && !track.cover.startsWith("data:") && !track.cover.startsWith("blob:") ? track.cover : undefined;
    return { title: track.title, artist: track.artist, cover, duration: track.duration };
}

export async function sendLike(track: Track) {
    if (track.service && track.serviceId) {
        await likeTrack(track.service, track.serviceId, likeInfo(track));
    }
}

export async function setTrackLiked(track: Track, liked: boolean) {
    const key = getTrackKey(track);
    const before = store.get();

    const nextEntries = before.entries.filter((entry) => entry.key !== key);
    if (liked) {
        nextEntries.push({ key, track: snapshot(track), likedAt: Date.now() });
    }
    const nextHidden = new Set(before.hiddenKeys);
    nextHidden.delete(key);
    store.set({ entries: nextEntries, hiddenKeys: nextHidden });

    if (!track.service || !track.serviceId) {
        return;
    }

    try {
        if (liked) {
            await sendLike(track);
        } else {
            const result = await unlikeTrack(track.service, track.serviceId);
            if (!result.synced) {
                const current = store.get();
                const hidden = new Set(current.hiddenKeys);
                hidden.add(key);
                store.set({ ...current, hiddenKeys: hidden });
            }
        }
    } catch (err) {
        store.set(before);
        throw err;
    }
}
