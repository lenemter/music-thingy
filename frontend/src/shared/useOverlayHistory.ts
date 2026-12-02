import { useEffect, useState } from "react";
import { parseHash, routeToHash } from "./route.ts";
import type { Route } from "./route.ts";

export type Overlay = "player" | "queue" | "sources"
type Overlays = Partial<Record<Overlay | "dialog", boolean>>

function currentOverlays(): Overlays {
    const state = window.history.state as { overlays?: Overlays } | null;
    return state && typeof state === "object" && state.overlays ? state.overlays : {};
}

export function useOverlayHistory(
    isMobile: boolean,
    hasDialog: boolean,
    onCloseDialogs: () => void,
) {
    const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
    const [isSourcesOpen, setIsSourcesOpen] = useState(false);
    const [isPlayerExpanded, setIsPlayerExpanded] = useState(false);
    const [isSheetOpening, setIsSheetOpening] = useState(false);
    const [isSheetClosing, setIsSheetClosing] = useState(false);
    const [queueState, setQueueState] = useState<"closed" | "open" | "closing">("closed");

    useEffect(() => {
        if (!isSheetClosing) {
            return;
        }
        const timer = setTimeout(() => setIsSheetClosing(false), 220);
        return () => clearTimeout(timer);
    }, [isSheetClosing]);

    useEffect(() => {
        if (!isSheetOpening) {
            return;
        }
        const timer = setTimeout(() => setIsSheetOpening(false), 300);
        return () => clearTimeout(timer);
    }, [isSheetOpening]);

    useEffect(() => {
        if (queueState !== "closing") {
            return;
        }
        const timer = setTimeout(() => setQueueState("closed"), 200);
        return () => clearTimeout(timer);
    }, [queueState]);

    useEffect(() => {
        const overlays = currentOverlays();
        if (hasDialog && !overlays.dialog) {
            window.history.pushState({ overlays: { ...overlays, dialog: true } }, "", window.location.href);
        } else if (!hasDialog && overlays.dialog) {
            window.history.back();
        }
    }, [hasDialog]);

    function applyOverlays(overlays: Overlays) {
        const nextExpanded = Boolean(overlays.player);
        setIsPlayerExpanded((wasExpanded) => {
            if (nextExpanded && !wasExpanded) {
                setIsSheetOpening(true);
            } else if (!nextExpanded && wasExpanded && isMobile) {
                setIsSheetClosing(true);
            }
            return nextExpanded;
        });
        setQueueState((state) => (overlays.queue ? "open" : state === "open" ? "closing" : state));
        setIsSourcesOpen(Boolean(overlays.sources));
    }

    function navigate(next: Route, replace = false) {
        setRoute(next);
        const hash = routeToHash(next);
        const isOverOverlay = Object.values(currentOverlays()).some(Boolean);
        if (isOverOverlay || (hash !== window.location.hash && !(hash === "#/" && window.location.hash === ""))) {
            if (replace || isOverOverlay) {
                window.history.replaceState(null, "", hash);
            } else {
                window.history.pushState(null, "", hash);
            }
        }
    }

    function openOverlay(name: Overlay) {
        if (currentOverlays()[name]) {
            applyOverlays(currentOverlays());
            return;
        }
        const overlays = { ...currentOverlays(), [name]: true };
        window.history.pushState({ overlays }, "", window.location.href);
        applyOverlays(overlays);
    }

    function closeOverlay(name: Overlay) {
        const overlays = currentOverlays();
        if (overlays[name]) {
            window.history.go(name === "player" && overlays.queue ? -2 : -1);
            return;
        }
        applyOverlays({ ...overlays, [name]: false, ...(name === "player" ? { queue: false } : {}) });
    }

    useEffect(() => {
        function handlePop() {
            setRoute(parseHash(window.location.hash));
            const overlays = currentOverlays();
            const nextExpanded = Boolean(overlays.player);
            setIsPlayerExpanded((wasExpanded) => {
                if (nextExpanded && !wasExpanded) {
                    setIsSheetOpening(true);
                } else if (!nextExpanded && wasExpanded && isMobile) {
                    setIsSheetClosing(true);
                }
                return nextExpanded;
            });
            setQueueState((state) => (overlays.queue ? "open" : state === "open" ? "closing" : state));
            setIsSourcesOpen(Boolean(overlays.sources));
            if (!overlays.dialog) {
                onCloseDialogs();
            }
        }
        window.addEventListener("popstate", handlePop);
        return () => window.removeEventListener("popstate", handlePop);
    }, [isMobile, onCloseDialogs]);

    return {
        route,
        navigate,
        isSourcesOpen,
        setIsSourcesOpen,
        isPlayerExpanded,
        isSheetOpening,
        isSheetClosing,
        queueState,
        isQueueOpen: queueState === "open",
        applyOverlays,
        openOverlay,
        closeOverlay,
    };
}
