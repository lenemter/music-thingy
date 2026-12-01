import type { Track } from "./types.ts";
import { likeTrack, unlikeTrack } from "./api.ts";

type LikedEntry = {
    key: string
    track: Track
    likedAt: number
}

const listeners = new Set<() => void>();
let likedEntries: LikedEntry[] = [];
let hiddenKeys = new Set<string>();

function notify() {
    listeners.forEach((listener) => listener());
}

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

export function subscribeLikes(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function getLikedTracks(): Track[] {
    return likedEntries
        .filter((entry) => !hiddenKeys.has(entry.key))
        .sort((a, b) => b.likedAt - a.likedAt)
        .map((entry) => ({ ...entry.track, liked: true }));
}

export function isTrackLiked(service: string, serviceId: string) {
    const key = getLikeKey(service, serviceId);
    return likedEntries.some((entry) => entry.key === key) && !hiddenKeys.has(key);
}

export function isLikeHidden(service: string, serviceId: string) {
    return hiddenKeys.has(getLikeKey(service, serviceId));
}

export function setLikedCache(tracks: Track[]) {
    const now = Date.now();
    likedEntries = tracks.map((track, index) => ({
        key: getTrackKey(track),
        track: snapshot(track),
        likedAt: now - index,
    }));
    notify();
}

export function clearLikedCache() {
    likedEntries = [];
    hiddenKeys = new Set();
    notify();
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
    const before = likedEntries;
    const hiddenBefore = new Set(hiddenKeys);

    const next = before.filter((entry) => entry.key !== key);
    if (liked) {
        next.push({ key, track: snapshot(track), likedAt: Date.now() });
    }
    likedEntries = next;
    hiddenKeys.delete(key);
    notify();

    if (!track.service || !track.serviceId) {
        return;
    }

    try {
        if (liked) {
            await sendLike(track);
        } else {
            const result = await unlikeTrack(track.service, track.serviceId);
            if (!result.synced) {
                hiddenKeys.add(key);
                notify();
            }
        }
    } catch (err) {
        likedEntries = before;
        hiddenKeys = hiddenBefore;
        notify();
        throw err;
    }
}
