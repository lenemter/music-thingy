import type { Track } from "./types.ts";
import type { TrackRead, TrackRef, UserPlaylistRead } from "./music/types.ts";
import {
    addTrackToUserPlaylist,
    createUserPlaylist,
    deleteUserPlaylist,
    fetchUserPlaylists,
    fetchUserPlaylistTracks,
    removeTrackFromUserPlaylist,
    renameUserPlaylist,
} from "./api.ts";
import { trackFromRead } from "./music/convert.ts";
import { getTrackKey } from "./favorites.ts";
import { createSyncedStore } from "./syncedStore.ts";

export type UserPlaylist = {
    id: string
    name: string
    tracks: Track[]
    createdAt: number
}

const PAGE_SIZE = 200;
const MAX_PAGES = 10;

const store = createSyncedStore<UserPlaylist[]>(() => []);
const addListeners = new Set<(track: Track) => void>();

function snapshot(track: Track): Track {
    const copy: Track = { ...track };
    delete copy.liked;
    delete copy.unavailable;
    if (track.service === "local") {
        delete copy.audioUrl;
    }
    return copy;
}

function trackToRef(track: Track): TrackRef {
    if (!track.service || !track.serviceId) {
        throw new Error("Трек нельзя сохранить в плейлист");
    }
    const cover = track.cover && !track.cover.startsWith("data:") && !track.cover.startsWith("blob:")
        ? track.cover
        : undefined;
    return {
        service: track.service,
        service_id: track.serviceId,
        title: track.title,
        artist: track.artist,
        cover,
        duration: track.duration,
    };
}

async function fetchAllPlaylistTracks(playlist: UserPlaylistRead): Promise<Track[]> {
    if (playlist.tracks_count <= 0) {
        return [];
    }
    const items: TrackRead[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
        const chunk = await fetchUserPlaylistTracks(String(playlist.id), page * PAGE_SIZE, PAGE_SIZE);
        items.push(...chunk);
        if (chunk.length < PAGE_SIZE) {
            break;
        }
    }
    return items.map(trackFromRead);
}

async function fetchAllPlaylists(): Promise<UserPlaylist[]> {
    const list = await fetchUserPlaylists();
    const tracksList = await Promise.all(list.map(fetchAllPlaylistTracks));
    return list.map((item, index) => ({
        id: String(item.id),
        name: item.name,
        tracks: tracksList[index].map(snapshot),
        createdAt: Date.parse(item.created_at) || Date.now(),
    }));
}

export function syncUserPlaylists(): Promise<void> {
    return store.sync(fetchAllPlaylists);
}

export function clearUserPlaylistsCache() {
    store.clear();
}

export const subscribePlaylists = store.subscribe;

export const getUserPlaylists = store.get;

export async function createPlaylist(name: string, firstTrack?: Track | Track[]): Promise<UserPlaylist> {
    const initial = Array.isArray(firstTrack) ? firstTrack : firstTrack ? [firstTrack] : [];
    const seen = new Set<string | number>();
    const uniqueInitial: Track[] = [];
    for (const track of initial) {
        const key = getTrackKey(track);
        if (!seen.has(key)) {
            seen.add(key);
            uniqueInitial.push(track);
        }
    }

    const created = await createUserPlaylist(name, uniqueInitial.map(trackToRef));
    const playlist: UserPlaylist = {
        id: String(created.id),
        name: created.name,
        tracks: uniqueInitial.map(snapshot),
        createdAt: Date.parse(created.created_at) || Date.now(),
    };
    store.set([playlist, ...store.get()]);
    return playlist;
}

export async function renamePlaylist(id: string, name: string): Promise<void> {
    const updated = await renameUserPlaylist(id, name);
    store.set(store.get().map((item) => (item.id === id ? { ...item, name: updated.name } : item)));
}

export async function deletePlaylist(id: string): Promise<void> {
    await deleteUserPlaylist(id);
    store.set(store.get().filter((item) => item.id !== id));
}

export function hasTrack(playlist: UserPlaylist, track: Track) {
    const key = getTrackKey(track);
    return playlist.tracks.some((item) => getTrackKey(item) === key);
}

export async function addTrackToPlaylist(id: string, track: Track): Promise<void> {
    const before = store.get();
    const target = before.find((item) => item.id === id);
    if (!target || hasTrack(target, track)) {
        return;
    }

    const ref = trackToRef(track);
    store.set(before.map((item) =>
        item.id === id ? { ...item, tracks: [...item.tracks, snapshot(track)] } : item,
    ));

    try {
        await addTrackToUserPlaylist(id, ref);
    } catch (err) {
        store.set(before);
        throw err;
    }
}

export async function removeTrackFromPlaylist(id: string, track: Track): Promise<void> {
    const key = getTrackKey(track);
    const before = store.get();
    store.set(before.map((item) => {
        if (item.id !== id) {
            return item;
        }
        return { ...item, tracks: item.tracks.filter((entry) => getTrackKey(entry) !== key) };
    }));

    if (!track.service || !track.serviceId) {
        return;
    }

    try {
        await removeTrackFromUserPlaylist(id, track.service, track.serviceId);
    } catch (err) {
        store.set(before);
        throw err;
    }
}

export function openAddToPlaylist(track: Track) {
    addListeners.forEach((listener) => listener(track));
}

export function subscribeAddToPlaylist(listener: (track: Track) => void) {
    addListeners.add(listener);
    return () => {
        addListeners.delete(listener);
    };
}
