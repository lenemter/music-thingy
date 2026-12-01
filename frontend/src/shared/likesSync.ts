import { fetchLikedPage } from "./api.ts";
import { setLikedCache } from "./favorites.ts";
import { migrateBrowserUploads } from "./library.ts";
import { trackFromRead } from "./music/convert.ts";
import type { TrackRead } from "./music/types.ts";

const PAGE_SIZE = 100;
const MAX_PAGES = 5;

let running: Promise<void> | null = null;

async function run() {
    await migrateBrowserUploads();

    const items: TrackRead[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
        const chunk = await fetchLikedPage(page * PAGE_SIZE, PAGE_SIZE);
        items.push(...chunk);
        if (chunk.length < PAGE_SIZE) {
            break;
        }
    }
    setLikedCache(items.map(trackFromRead));
}

export function syncLikes() {
    if (!running) {
        running = run().catch(() => undefined).finally(() => {
            running = null;
        });
    }
    return running;
}
