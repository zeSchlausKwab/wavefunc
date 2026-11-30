/**
 * Metadata store. Decoupled from playback — metadata failures never
 * affect audio, and playback state changes drive this store's poll
 * loop via a subscription to the player store.
 *
 * Responsibilities:
 * - Poll contextvm for stream metadata (artist/title) while the
 *   player is in `playing` or `buffering` state.
 * - Enrich with MusicBrainz lookups when artist+title are available.
 * - Expose `currentMetadata` to UI components that previously read
 *   it from the player store.
 * - Stop polling immediately when playback becomes inactive, so we
 *   don't waste requests on a station we're trying to reconnect to.
 *
 * See docs/PLAYER_V2.md — this is the "decoupled metadata pipeline".
 */

import { create } from "zustand";

import { useHistoryStore } from "./historyStore";
import { usePlayerStore } from "./playerStore";

const loadMetadataClient = async () =>
  (await import("../ctxcn/WavefuncMetadataServerClient")).getMetadataClient();

export const METADATA_POLL_MS = 15000;

export interface CurrentMetadata {
  title?: string;
  artist?: string;
  song?: string;
  station?: string;
  genre?: string;
  bitrate?: string;
  musicBrainz?: {
    id: string;
    title: string;
    artist: string;
    release?: string;
    releaseId?: string;
    releaseDate?: string;
    duration?: number;
    tags?: string[];
  };
}

export type MetadataStatus = "idle" | "fetching" | "error";

interface MetadataStore {
  currentMetadata: CurrentMetadata | null;
  status: MetadataStatus;
  lastError: string | null;
  lastFetchAt: number | null;
  // Internal — don't read from UI
  _currentStreamUrl: string | null;
  _currentStationAddress: string | null;
  _sessionId: string | null;
  _pollTimer: ReturnType<typeof setInterval> | null;
  _reset: () => void;
}

export const useMetadataStore = create<MetadataStore>((_set, _get) => ({
  currentMetadata: null,
  status: "idle",
  lastError: null,
  lastFetchAt: null,
  _currentStreamUrl: null,
  _currentStationAddress: null,
  _sessionId: null,
  _pollTimer: null,
  _reset: () => {
    useMetadataStore.setState({
      currentMetadata: null,
      status: "idle",
      lastError: null,
      lastFetchAt: null,
    });
  },
}));

let requestGeneration = 0;

/** Fetch metadata for the active polling session; ignore superseded replies. */
async function fetchMetadataOnce(url: string): Promise<void> {
  // A slow extraction must be allowed to finish instead of being superseded
  // by the next interval on the same station.
  if (useMetadataStore.getState().status === "fetching") return;
  const generation = ++requestGeneration;
  const isCurrent = () => generation === requestGeneration;
  useMetadataStore.setState({ status: "fetching", lastError: null });

  try {
    const telemetry = useMetadataStore.getState();
    const client = await loadMetadataClient();
    const { result: metadata } = await client.ExtractStreamMetadata(
      url,
      telemetry._currentStationAddress && telemetry._sessionId
        ? {
            stationAddress: telemetry._currentStationAddress,
            sessionId: telemetry._sessionId,
            observedAt: Math.floor(Date.now() / 1000),
          }
        : {},
    );
    if (!isCurrent()) return;

    // Some streams report `title` but not `song`. Unify under `song`
    // so the UI can rely on one field.
    const normalized: CurrentMetadata = {
      ...metadata,
      song: metadata.song || metadata.title,
    };

    // The song is ready now. Optional enrichment must never hold up the UI.
    useMetadataStore.setState({
      currentMetadata: normalized,
      status: "idle",
      lastFetchAt: Date.now(),
    });

    // If we got both artist and song, try to enrich from MusicBrainz.
    // Failure here is non-fatal — the base metadata is already visible.
    if (normalized.artist && normalized.song) {
      try {
        const { result: mbResults } = await client.SearchRecordings(
          normalized.song,
          normalized.artist
        );
        if (isCurrent() && mbResults[0]) {
          useMetadataStore.setState({
            currentMetadata: { ...normalized, musicBrainz: mbResults[0] },
          });
        }
      } catch (err) {
        console.warn("metadataStore: MusicBrainz lookup failed", err);
      }
    }
  } catch (err) {
    if (!isCurrent()) return;
    const message = err instanceof Error ? err.message : String(err);
    useMetadataStore.setState({
      status: "error",
      lastError: message,
      lastFetchAt: Date.now(),
    });
    // Intentionally don't clear currentMetadata on error — the user
    // keeps seeing the last successful result, which is usually still
    // accurate for radio.
  }
}

function startPolling(url: string, stationAddress: string | null): void {
  const store = useMetadataStore.getState();
  if (
    store._pollTimer !== null &&
    store._currentStreamUrl === url &&
    store._currentStationAddress === stationAddress
  ) {
    return; // already polling this URL
  }
  stopPolling();

  useMetadataStore.setState({
    currentMetadata: null,
    lastFetchAt: null,
    status: "idle",
    lastError: null,
    _currentStreamUrl: url,
    _currentStationAddress: stationAddress,
    _sessionId: crypto.randomUUID(),
  });

  // Poll immediately, then on interval.
  void fetchMetadataOnce(url);
  const timer = setInterval(() => {
    void fetchMetadataOnce(url);
  }, METADATA_POLL_MS);

  useMetadataStore.setState({ _pollTimer: timer });
}

function stopPolling(): void {
  requestGeneration += 1;
  const store = useMetadataStore.getState();
  if (store._pollTimer !== null) {
    clearInterval(store._pollTimer);
  }
  useMetadataStore.setState({
    _pollTimer: null,
    _currentStreamUrl: null,
    _currentStationAddress: null,
    _sessionId: null,
  });
}

/**
 * Wire the metadata store to the player store. Called once at app
 * startup (from playerStore.ts). Subscribes to player state changes
 * and starts/stops polling in response.
 *
 * We key on `state.kind + currentStream.url` so a station change
 * restarts the poller with the new URL, and a transition from
 * playing to reconnecting pauses it.
 */
export function installMetadataSubscription(): () => void {
  let lastSong: { key: string; timestamp: number; mbid?: string } | undefined;
  const recordHeardSong = () => {
    const playback = usePlayerStore.getState().state;
    if (playback.kind !== "playing") return;
    const { currentMetadata: metadata, _currentStationAddress, _currentStreamUrl } = useMetadataStore.getState();
    const station = playback.station;
    if (_currentStationAddress !== station.address || _currentStreamUrl !== playback.stream.url) return;
    const song = metadata?.song?.trim();
    if (!song || song.toLowerCase() === "no metadata available") return;
    const artist = metadata?.artist?.trim();
    const stationId = station.naddr || station.id;
    const key = JSON.stringify([stationId, song.toLowerCase(), artist?.toLowerCase()]);
    const mbid = metadata?.musicBrainz?.id;
    const previous = lastSong?.key === key ? lastSong : undefined;
    if (previous && (!mbid || previous.mbid === mbid)) return;
    const timestamp = previous?.timestamp ?? Date.now();
    lastSong = { key, timestamp, mbid };
    useHistoryStore.getState().recordSong({
      stationId, stationName: station.name ?? stationId, timestamp,
      metadata: { song, artist, musicBrainz: metadata?.musicBrainz },
    }, Boolean(previous));
  };
  const unsubMetadata = useMetadataStore.subscribe((store, previous) => {
    if (store.currentMetadata !== previous.currentMetadata) recordHeardSong();
  });
  const unsub = usePlayerStore.subscribe((store, prev) => {
    const state = store.state;
    const prevState = prev.state;

    // Transition OUT of a playing-ish state: stop polling.
    const wasActive =
      prevState.kind === "playing" || prevState.kind === "buffering";
    const nowActive = state.kind === "playing" || state.kind === "buffering";

    if (wasActive && !nowActive) {
      lastSong = undefined;
      stopPolling();
    }

    // Transition INTO or STATIONS-CHANGED within playing-ish state:
    // (re)start polling for the new URL.
    if (nowActive) {
      const url =
        state.kind === "playing" || state.kind === "buffering"
          ? state.stream.url
          : null;
      const stationAddress =
        state.kind === "playing" || state.kind === "buffering"
          ? state.station.address
          : null;
      if (url) startPolling(url, stationAddress);
      if (state.kind === "playing" && prevState.kind !== "playing") recordHeardSong();
    }

    // Idle means reset everything.
    if (state.kind === "idle" && prevState.kind !== "idle") {
      stopPolling();
      useMetadataStore.getState()._reset();
    }
  });

  return () => {
    unsub();
    unsubMetadata();
    stopPolling();
  };
}
