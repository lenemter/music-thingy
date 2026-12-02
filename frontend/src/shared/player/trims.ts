import type { Track } from "../types.ts";
import { deleteTrackTrim, fetchTrackTrims, loadUser, upsertTrackTrim } from "../api.ts";
import { createSyncedStore } from "../syncedStore.ts";
import { getTrackKey } from "../track.ts";

export type Trim = {
    start: number
    end: number
}

export const MIN_TRIM_LENGTH = 3;

const store = createSyncedStore<Record<string, Trim>>(() => ({}));
let pendingMutations = new Map<string, Trim | null>();

export const subscribeTrims = store.subscribe;

export function syncTrims(): Promise<void> {
    return store.sync(async () => {
        pendingMutations = new Map();
        const items = await fetchTrackTrims();
        const map: Record<string, Trim> = {};
        for (const item of items) {
            if (item.end > item.start) {
                map[item.track_key] = { start: item.start, end: item.end };
            }
        }
        for (const [key, trim] of pendingMutations) {
            if (trim === null) {
                delete map[key];
            } else {
                map[key] = trim;
            }
        }
        return map;
    });
}

export function clearTrimsCache() {
    pendingMutations = new Map();
    store.clear();
}

export function getTrim(track: Track | undefined): Trim | null {
    if (!track) {
        return null;
    }
    const trim = store.get()[String(getTrackKey(track))];
    return trim && trim.end > trim.start ? trim : null;
}

export async function saveTrim(track: Track, start: number, end: number, duration: number): Promise<void> {
    if (!loadUser() || !track.service || !track.serviceId) {
        throw new Error("Этот трек нельзя обрезать");
    }

    const key = String(getTrackKey(track));
    const previous = store.get()[key];
    const next = { ...store.get() };
    const isReset = start <= 0.5 && end >= duration - 0.5;
    const nextTrim = isReset ? null : { start: Math.max(0, start), end: Math.min(duration, end) };

    if (nextTrim === null) {
        delete next[key];
    } else {
        next[key] = nextTrim;
    }
    pendingMutations.set(key, nextTrim);
    store.set(next);

    try {
        if (nextTrim === null) {
            await deleteTrackTrim(track.service, track.serviceId);
        } else {
            await upsertTrackTrim(track.service, track.serviceId, nextTrim.start, nextTrim.end);
        }
    } catch (err) {
        if (pendingMutations.get(key) === nextTrim) {
            pendingMutations.delete(key);
        }
        const rollback = { ...store.get() };
        if (previous) {
            rollback[key] = previous;
        } else {
            delete rollback[key];
        }
        store.set(rollback);
        throw err;
    }
}

export function playedDuration(track: Track, duration: number) {
    const trim = getTrim(track);
    return trim ? Math.max(0, Math.round(trim.end - trim.start)) : duration;
}
