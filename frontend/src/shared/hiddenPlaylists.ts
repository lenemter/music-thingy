import { hideServicePlaylist, unhideServicePlaylist } from "./api.ts";
import type { PlaylistRead } from "./music/types.ts";

const listeners = new Set<() => void>();
let hiddenIds = new Set<string>();

function notify() {
    listeners.forEach((listener) => listener());
}

function playlistKey(service: string, serviceId: string) {
    return "service:" + service + ":" + serviceId;
}

export function getHiddenPlaylists(): string[] {
    return Array.from(hiddenIds);
}

export function syncHiddenPlaylists(playlists: PlaylistRead[]) {
    hiddenIds = new Set(
        playlists
            .filter((playlist) => playlist.hidden)
            .map((playlist) => playlistKey(playlist.service, playlist.service_id)),
    );
    notify();
}

export function clearHiddenPlaylists() {
    hiddenIds = new Set();
    notify();
}

export async function setPlaylistHidden(service: string, serviceId: string, isHidden: boolean) {
    const key = playlistKey(service, serviceId);
    const before = new Set(hiddenIds);

    if (isHidden) {
        hiddenIds.add(key);
    } else {
        hiddenIds.delete(key);
    }
    notify();

    try {
        if (isHidden) {
            await hideServicePlaylist(service, serviceId);
        } else {
            await unhideServicePlaylist(service, serviceId);
        }
    } catch (err) {
        hiddenIds = before;
        notify();
        throw err;
    }
}

export function subscribeHiddenPlaylists(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
