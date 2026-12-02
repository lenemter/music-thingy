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

export type UserPlaylist = {
    id: string
    name: string
    tracks: Track[]
    createdAt: number
}

const PAGE_SIZE = 200;
const MAX_PAGES = 10;

const listeners = new Set<() => void>();
const addListeners = new Set<(track: Track) => void>();

let userPlaylists: UserPlaylist[] = [];
let runningSync: Promise<void> | null = null;
let syncEpoch = 0;

function notify() {
    listeners.forEach((listener) => listener());
}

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

async function runSync(epoch: number) {
    const list = await fetchUserPlaylists();
    const tracksList = await Promise.all(list.map(fetchAllPlaylistTracks));
    if (epoch !== syncEpoch) {
        return;
    }
    userPlaylists = list.map((item, index) => ({
        id: String(item.id),
        name: item.name,
        tracks: tracksList[index].map(snapshot),
        createdAt: Date.parse(item.created_at) || Date.now(),
    }));
    notify();
}

export function syncUserPlaylists(): Promise<void> {
    if (!runningSync) {
        const epoch = syncEpoch;
        runningSync = runSync(epoch).catch(() => undefined).finally(() => {
            runningSync = null;
        });
    }
    return runningSync;
}

export function clearUserPlaylistsCache() {
    syncEpoch += 1;
    runningSync = null;
    userPlaylists = [];
    notify();
}

export function subscribePlaylists(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function getUserPlaylists(): UserPlaylist[] {
    return userPlaylists;
}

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
    userPlaylists = [playlist, ...userPlaylists];
    notify();
    return playlist;
}

export async function renamePlaylist(id: string, name: string): Promise<void> {
    const updated = await renameUserPlaylist(id, name);
    userPlaylists = userPlaylists.map((item) => (item.id === id ? { ...item, name: updated.name } : item));
    notify();
}

export async function deletePlaylist(id: string): Promise<void> {
    await deleteUserPlaylist(id);
    userPlaylists = userPlaylists.filter((item) => item.id !== id);
    notify();
}

export function hasTrack(playlist: UserPlaylist, track: Track) {
    const key = getTrackKey(track);
    return playlist.tracks.some((item) => getTrackKey(item) === key);
}

export async function addTrackToPlaylist(id: string, track: Track): Promise<void> {
    const target = userPlaylists.find((item) => item.id === id);
    if (!target || hasTrack(target, track)) {
        return;
    }

    const ref = trackToRef(track);
    const before = userPlaylists;
    userPlaylists = before.map((item) =>
        item.id === id ? { ...item, tracks: [...item.tracks, snapshot(track)] } : item,
    );
    notify();

    try {
        await addTrackToUserPlaylist(id, ref);
    } catch (err) {
        userPlaylists = before;
        notify();
        throw err;
    }
}

export async function removeTrackFromPlaylist(id: string, track: Track): Promise<void> {
    const key = getTrackKey(track);
    const before = userPlaylists;
    userPlaylists = before.map((item) => {
        if (item.id !== id) {
            return item;
        }
        return { ...item, tracks: item.tracks.filter((entry) => getTrackKey(entry) !== key) };
    });
    notify();

    if (!track.service || !track.serviceId) {
        return;
    }

    try {
        await removeTrackFromUserPlaylist(id, track.service, track.serviceId);
    } catch (err) {
        userPlaylists = before;
        notify();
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
