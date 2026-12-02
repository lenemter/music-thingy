import { useEffect, useState } from "react";
import Navbar from "./widgets/Navbar.tsx";
import Header from "./widgets/Header.tsx";
import MainPage from "./pages/MainPage.tsx";
import AuthPage from "./pages/AuthPage.tsx";
import Player from "./widgets/Player.tsx";
import SourcesModal from "./widgets/SourcesModal.tsx";
import { tracks as demoTracks } from "./shared/data.ts";
import { addToHistory, getHistory } from "./shared/history.ts";
import { loadSession, saveSession } from "./shared/player/session.ts";
import { createWaveStream } from "./shared/waveStream.ts";
import type { Service, Track, User, UserFile } from "./shared/types.ts";
import { fetchMe, fetchServices, loadUser, logout, refreshTokens } from "./shared/api.ts";
import { defaultServices } from "./shared/music/services.ts";
import { usePlayer } from "./shared/player/usePlayer.ts";
import LibraryPage from "./pages/LibraryPage.tsx";
import { fetchUploads } from "./shared/library.ts";
import { trackFromFile } from "./shared/music/convert.ts";
import { dropTrim } from "./shared/player/trims.ts";
import { usePlaylists } from "./shared/usePlaylists.ts";
import { homeRoute, parseHash, routeToHash } from "./shared/route.ts";
import type { Route } from "./shared/route.ts";
import type { LibraryPlaylist } from "./shared/usePlaylists.ts";
import { createPlaylist, deletePlaylist, renamePlaylist, subscribeAddToPlaylist } from "./shared/playlists.ts";
import PlaylistNameModal from "./widgets/PlaylistNameModal.tsx";
import AddToPlaylistModal from "./widgets/AddToPlaylistModal.tsx";
import ConfirmModal from "./widgets/ConfirmModal.tsx";
import Toast from "./widgets/Toast.tsx";
import QueuePanel from "./widgets/QueuePanel.tsx";
import { confirmAction } from "./shared/confirm.ts";
import { trackCount } from "./shared/format.ts";
import { showToast } from "./shared/toast.ts";
import MobileTabBar from "./widgets/MobileTabBar.tsx";
import type { MobileTab } from "./widgets/MobileTabBar.tsx";
import { useIsMobile } from "./shared/useIsMobile.ts";

type Overlay = "player" | "queue" | "sources"
type Overlays = Partial<Record<Overlay | "dialog", boolean>>

function currentOverlays(): Overlays {
    const state = window.history.state as { overlays?: Overlays } | null;
    return state && typeof state === "object" && state.overlays ? state.overlays : {};
}

type NameModal = { mode: "create", track?: Track } | { mode: "rename", playlist: LibraryPlaylist }

function App() {
    const [user, setUser] = useState<User | null>(loadUser());
    const [initialSession] = useState(() => {
        const session = loadSession();
        if (session) {
            return session;
        }
        const recent = getHistory().slice(0, 10);
        return { queue: recent.length > 0 ? recent : demoTracks, index: 0, waveSeed: undefined };
    });
    const player = usePlayer(initialSession.queue, initialSession.index);
    const currentTrack = player.currentTrack ?? initialSession.queue[0];
    const [waveSeed, setWaveSeed] = useState<string | undefined>(initialSession.waveSeed);
    const [isWaveResumed, setIsWaveResumed] = useState(initialSession.waveSeed === undefined);
    const playingTrack = player.isPlaying ? player.currentTrack : undefined;

    useEffect(() => {
        if (playingTrack) {
            addToHistory(playingTrack);
        }
    }, [playingTrack]);
    const [services, setServices] = useState<Service[]>(defaultServices);
    const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
    const { page, query: searchQuery, playlistId: openPlaylistId } = route;
    const [isSourcesOpen, setIsSourcesOpen] = useState(false);
    const isMobile = useIsMobile();
    const [isPlayerExpanded, setIsPlayerExpanded] = useState(false);
    const [isSheetOpening, setIsSheetOpening] = useState(false);
    const [isSheetClosing, setIsSheetClosing] = useState(false);
    const [wasPlayerExpanded, setWasPlayerExpanded] = useState(false);
    if (wasPlayerExpanded !== isPlayerExpanded) {
        setWasPlayerExpanded(isPlayerExpanded);
        setIsSheetClosing(!isPlayerExpanded && isMobile);
    }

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
    const [files, setFiles] = useState<UserFile[]>([]);
    const [servicesReady, setServicesReady] = useState(false);
    const { playlists, serviceErrors, isLoading: isLoadingPlaylists, recentTracks, continuePlaylists, wave, togglePlaylistHidden } = usePlaylists(user, services, files, servicesReady);

    const activeWaveSeed = player.isEndless ? waveSeed : isWaveResumed ? undefined : waveSeed;

    useEffect(() => {
        saveSession(player.queue, player.index, activeWaveSeed);
    }, [player.queue, player.index, activeWaveSeed]);

    const canResumeWave = !isWaveResumed && waveSeed !== undefined && wave.tracks.length > 1;
    useEffect(() => {
        if (!canResumeWave || !waveSeed) {
            return;
        }
        const stream = createWaveStream(wave.tracks, waveSeed + ":resume:" + Date.now(), player.queue);
        player.setExtend(stream.take);
        setIsWaveResumed(true);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [canResumeWave]);

    function playWave(seed: string) {
        const stream = createWaveStream(wave.tracks, seed);
        let first = stream.take(Math.min(4, wave.tracks.length));
        if (first.length > 1 && player.currentTrack && first[0].id === player.currentTrack.id) {
            first = [...first.slice(1), ...stream.take(1)];
        }
        if (first.length === 0) {
            return;
        }
        setWaveSeed(seed);
        setIsWaveResumed(true);
        player.playTrack(first[0], first, stream.canRepeat ? stream.take : undefined);
    }

    const [nameModal, setNameModal] = useState<NameModal | null>(null);
    const [trackToAdd, setTrackToAdd] = useState<Track | null>(null);
    const [queueState, setQueueState] = useState<"closed" | "open" | "closing">("closed");
    const isQueueOpen = queueState === "open";

    useEffect(() => {
        if (queueState !== "closing") {
            return;
        }
        const timer = setTimeout(() => setQueueState("closed"), 200);
        return () => clearTimeout(timer);
    }, [queueState]);

    useEffect(() => subscribeAddToPlaylist(setTrackToAdd), []);

    const hasDialog = trackToAdd !== null || nameModal !== null;
    useEffect(() => {
        const overlays = currentOverlays();
        if (hasDialog && !overlays.dialog) {
            window.history.pushState({ overlays: { ...overlays, dialog: true } }, "", window.location.href);
        } else if (!hasDialog && overlays.dialog) {
            window.history.back();
        }
    }, [hasDialog]);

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

    function applyOverlays(overlays: Overlays) {
        setIsPlayerExpanded(Boolean(overlays.player));
        setQueueState((state) => (overlays.queue ? "open" : state === "open" ? "closing" : state));
        setIsSourcesOpen(Boolean(overlays.sources));
    }

    function openOverlay(name: Overlay) {
        if (currentOverlays()[name]) {
            applyOverlays(currentOverlays());
            return;
        }
        const overlays = { ...currentOverlays(), [name]: true };
        window.history.pushState({ overlays }, "", window.location.href);
        if (name === "player") {
            setIsSheetOpening(true);
        }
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
            setIsPlayerExpanded((wasExpanded) => {
                if (overlays.player && !wasExpanded) {
                    setIsSheetOpening(true);
                }
                return Boolean(overlays.player);
            });
            setQueueState((state) => (overlays.queue ? "open" : state === "open" ? "closing" : state));
            setIsSourcesOpen(Boolean(overlays.sources));
            if (!overlays.dialog) {
                setTrackToAdd(null);
                setNameModal(null);
            }
        }
        window.addEventListener("popstate", handlePop);
        return () => window.removeEventListener("popstate", handlePop);
    }, []);

    function selectMobileTab(tab: MobileTab) {
        if (tab === "sources") {
            if (!isSourcesOpen) {
                applyOverlays({});
                openOverlay("sources");
            }
            return;
        }
        applyOverlays({});
        navigate({ page: tab, playlistId: null, query: "" });
    }

    const mobileTab: MobileTab = isSourcesOpen
        ? "sources"
        : page === "library" ? "library" : "home";

    function openPlaylist(id: string | null) {
        navigate({ page: "library", playlistId: id, query: "" });
    }

    function setSearchQuery(query: string) {
        navigate({ ...route, query });
    }

    async function handleNameSubmit(name: string) {
        const normalized = name.trim().toLocaleLowerCase("ru");
        const renamingId = nameModal?.mode === "rename" ? nameModal.playlist.id : null;
        const taken = playlists.find((playlist) =>
            playlist.kind !== "service"
            && playlist.id !== renamingId
            && playlist.name.trim().toLocaleLowerCase("ru") === normalized);
        if (taken) {
            throw new Error("Плейлист «" + taken.name + "» уже есть — придумайте другое название");
        }
        if (nameModal?.mode === "rename") {
            if (nameModal.playlist.kind === "user") {
                await renamePlaylist(nameModal.playlist.playlistId, name);
            }
            return;
        }
        const created = await createPlaylist(name, nameModal?.track);
        if (!nameModal?.track) {
            openPlaylist("user:" + created.id);
        }
    }

    async function handleDeletePlaylist(playlist: LibraryPlaylist) {
        if (playlist.kind !== "user") {
            return;
        }
        const isConfirmed = await confirmAction({
            title: "Удалить плейлист «" + playlist.name + "»?",
            text: playlist.tracksCount > 0
                ? "В нём " + trackCount(playlist.tracksCount) + ". Удалится только список — сами треки и избранное не пострадают."
                : "Плейлист пустой — удалится только название.",
            confirmText: "Удалить",
            danger: true,
            icon: "delete",
        });
        if (!isConfirmed) {
            return;
        }
        try {
            await deletePlaylist(playlist.playlistId);
            navigate({ page: "library", playlistId: null, query: "" }, true);
        } catch (err) {
            showToast(err instanceof Error ? err.message : "Не удалось удалить плейлист");
        }
    }

    async function loadServiceStatuses() {
        try {
            setServices(await fetchServices());
            setServicesReady(true);
        } catch {
            setServices(defaultServices);
        }
    }

    async function loadUploads() {
        try {
            setFiles(await fetchUploads());
        } catch {
            setFiles([]);
        }
    }

    function handleFileDeleted(file: UserFile) {
        dropTrim("local", String(file.id));
        if (currentTrack.service === "local" && currentTrack.serviceId === String(file.id)) {
            player.stop();
        }
    }

    useEffect(() => {
        if (loadUser() === null) {
            return;
        }

        refreshTokens().then((isValid) => {
            if (!isValid) {
                logout();
                setUser(null);
                return;
            }
            fetchMe().then((me) => {
                if (me) {
                    setUser(me);
                }
            });
            loadServiceStatuses();
            loadUploads();
        });
    }, []);

    function handleLogin(newUser: User) {
        setUser(newUser);
        loadServiceStatuses();
        loadUploads();
    }

    async function handleLogout() {
        const isConfirmed = await confirmAction({
            title: "Выйти из аккаунта?",
            text: "Плейлисты, лайки и загрузки останутся в этом браузере. Подключённые сервисы отключать не нужно.",
            confirmText: "Выйти",
            icon: "logout",
        });
        if (!isConfirmed) {
            return;
        }
        player.stop();
        logout();
        setUser(null);
        setServices(defaultServices);
        setFiles([]);
        navigate(homeRoute, true);
    }

    if (user === null) {
        return <AuthPage onLogin={handleLogin}/>
    }

    return (
      <div className={["app", player.isPlaying ? "is-playing" : "", isMobile ? "is-mobile" : "", isMobile && isPlayerExpanded ? "player-expanded" : ""].filter(Boolean).join(" ")}>
          <div className="content">
              {!isMobile && <Navbar
                  playlists={playlists}
                  activePlaylistId={page === "library" ? openPlaylistId : null}
                  onOpenPlaylist={openPlaylist}
                  onCreatePlaylist={() => setNameModal({ mode: "create" })}
                  services={services}
                  onOpenSources={() => openOverlay("sources")}
                  page={page === "library" ? "library" : "home"}
                  onNavigate={(newPage) => {
                      navigate({ page: newPage, playlistId: null, query: "" });
                  }}
              />}
              {isMobile && isSourcesOpen ? (
                  <main className="main">
                      <Header
                          user={user}
                          services={services}
                          onLogout={handleLogout}
                          onSearch={(query) => {
                              if (query !== "") {
                                  setIsSourcesOpen(false);
                                  setSearchQuery(query);
                              }
                          }}
                          onServicesChange={setServices}
                      />
                      <SourcesModal services={services} onUpdate={setServices} onClose={() => closeOverlay("sources")} asPage/>
                  </main>
              ) : page === "library" && searchQuery === "" ? (
                  <LibraryPage
                      user={user}
                      services={services}
                      files={files}
                      playingFileId={currentTrack.service === "local" ? Number(currentTrack.serviceId) : null}
                      onFilesChange={setFiles}
                      onPlay={(file) => player.playTrack(trackFromFile(file), files.map(trackFromFile))}
                      onDeleted={handleFileDeleted}
                      onLogout={handleLogout}
                      onSearch={setSearchQuery}
                      onServicesChange={setServices}
                      playlists={playlists}
                      playlistErrors={serviceErrors}
                      isLoadingPlaylists={isLoadingPlaylists}
                      openPlaylistId={openPlaylistId}
                      currentTrackId={player.currentTrack ? currentTrack.id : null}
                      onOpenPlaylist={openPlaylist}
                      onCreatePlaylist={() => setNameModal({ mode: "create" })}
                      onRenamePlaylist={(playlist) => setNameModal({ mode: "rename", playlist })}
                      onDeletePlaylist={handleDeletePlaylist}
                      onTogglePlaylistHidden={togglePlaylistHidden}
                      onPlayTrack={player.playTrack}
                      onOpenSources={() => openOverlay("sources")}
                  />
              ) : (
              <MainPage
                  user={user}
                  services={services}
                  wave={wave}
                  recentTracks={recentTracks}
                  continuePlaylists={continuePlaylists}
                  onPlayWave={playWave}
                  currentTrackId={player.currentTrack ? currentTrack.id : null}
                  onOpenPlaylist={openPlaylist}
                  files={files}
                  currentTrack={currentTrack}
                  onPlay={player.playTrack}
                  onLogout={handleLogout}
                  searchQuery={searchQuery}
                  onSearch={setSearchQuery}
                  onOpenSources={() => openOverlay("sources")}
                  onServicesChange={setServices}
                  onFilesChange={setFiles}
                  onFileDeleted={handleFileDeleted}
                  onOpenLibrary={() => navigate({ page: "library", playlistId: null, query: "" })}
              />
              )}
          </div>
          <Player
              key={currentTrack.id}
              track={currentTrack}
              player={player}
              services={services}
              isQueueOpen={isQueueOpen}
              onToggleQueue={() => (isQueueOpen ? closeOverlay("queue") : openOverlay("queue"))}
              isMobile={isMobile}
              isExpanded={isPlayerExpanded || isSheetClosing}
              isOpening={isSheetOpening}
              isClosing={isSheetClosing}
              onExpand={() => openOverlay("player")}
              onCollapse={() => closeOverlay("player")}
          />
          {isMobile && <MobileTabBar active={mobileTab} onSelect={selectMobileTab}/>}
          {queueState !== "closed" && <QueuePanel player={player} isClosing={queueState === "closing"} onClose={() => closeOverlay("queue")}/>}

          {isSourcesOpen && !isMobile && (
              <SourcesModal
                  services={services}
                  onUpdate={setServices}
                  onClose={() => closeOverlay("sources")}
              />
          )}

          {trackToAdd && (
              <AddToPlaylistModal
                  track={trackToAdd}
                  playlists={playlists}
                  onCreateNew={(track) => setNameModal({ mode: "create", track })}
                  onClose={() => setTrackToAdd(null)}
              />
          )}

          <ConfirmModal/>
          <Toast/>

          {nameModal && (
              <PlaylistNameModal
                  title={nameModal.mode === "rename" ? "Переименовать плейлист" : "Новый плейлист"}
                  submitText={nameModal.mode === "rename" ? "Сохранить" : "Создать"}
                  initialName={nameModal.mode === "rename" ? nameModal.playlist.name : ""}
                  note={nameModal.mode === "create" && nameModal.track ? "Трек «" + nameModal.track.title + "» сразу попадёт в новый плейлист." : undefined}
                  onSubmit={handleNameSubmit}
                  onClose={() => setNameModal(null)}
                  onCancel={() => {
                      const returnTrack = nameModal.mode === "create" ? nameModal.track : undefined;
                      setNameModal(null);
                      if (returnTrack) {
                          setTrackToAdd(returnTrack);
                      }
                  }}
              />
          )}
      </div>
    )
}

export default App
