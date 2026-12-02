export function createSyncedStore<T>(createInitial: () => T) {
    const listeners = new Set<() => void>();
    let value: T = createInitial();
    let runningSync: Promise<void> | null = null;
    let syncEpoch = 0;

    function notify() {
        listeners.forEach((listener) => listener());
    }

    return {
        get: () => value,
        set(next: T) {
            value = next;
            notify();
        },
        notify,
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        sync(fetcher: (isStale: () => boolean) => Promise<T | void>): Promise<void> {
            if (!runningSync) {
                const epoch = syncEpoch;
                const isStale = () => epoch !== syncEpoch;
                runningSync = fetcher(isStale)
                    .then((next) => {
                        if (next !== undefined && !isStale()) {
                            value = next;
                            notify();
                        }
                    })
                    .catch(() => undefined)
                    .finally(() => {
                        runningSync = null;
                    });
            }
            return runningSync;
        },
        clear() {
            syncEpoch += 1;
            runningSync = null;
            value = createInitial();
            notify();
        },
    };
}
