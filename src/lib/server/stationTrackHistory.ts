import { Database } from "bun:sqlite";

export interface StationTrackHistoryItem {
  title: string;
  artist: string | null;
  album: string | null;
  mbid: string | null;
  startedAt: number | null;
  observedAt: number | null;
}

const STATION_ADDRESS_RE = /^31237:[0-9a-f]{64}:.+$/u;

/** Read recent observed songs for a station without throwing if the observer DB is absent. */
export function readRecentStationTracks(
  address: string,
  options: { databasePath?: string; limit?: number } = {},
): StationTrackHistoryItem[] {
  if (!STATION_ADDRESS_RE.test(address) || address.length > 4096) return [];
  const databasePath = options.databasePath ?? (process.env.OBSERVER_DB_PATH || "data/observer.sqlite");
  const limit = Math.max(1, Math.min(options.limit ?? 10, 20));
  let database: Database | undefined;
  try {
    database = new Database(databasePath, { readonly: true });
    return database.query<StationTrackHistoryItem, [string, number]>(`
      SELECT title, artist, album, mbid, started_at AS startedAt, last_seen_at AS observedAt
      FROM track_segments
      WHERE station_address = ? AND trim(title) <> ''
        AND lower(trim(title)) <> 'no metadata available'
      ORDER BY last_seen_at DESC, id DESC LIMIT ?
    `).all(address, limit);
  } catch {
    return [];
  } finally {
    database?.close();
  }
}

/** Read the public song fields only. The observer owns migrations and writes. */
export function serveStationTrackHistory(request: Request, databasePath = process.env.OBSERVER_DB_PATH || "data/observer.sqlite") {
  const address = new URL(request.url).searchParams.get("address") ?? "";
  if (!STATION_ADDRESS_RE.test(address) || address.length > 4096) {
    return Response.json({ error: "Invalid station address" }, { status: 400 });
  }

  let database: Database | undefined;
  try {
    database = new Database(databasePath, { readonly: true });
    const tracks = database.query(`
      SELECT title, artist, album, mbid, started_at AS startedAt, last_seen_at AS observedAt
      FROM track_segments
      WHERE station_address = ? AND trim(title) <> ''
        AND lower(trim(title)) <> 'no metadata available'
      ORDER BY last_seen_at DESC, id DESC LIMIT 10
    `).all(address);
    return Response.json({ tracks }, { headers: { "Cache-Control": "public, max-age=30" } });
  } catch {
    return Response.json({ error: "Station song history is unavailable" }, { status: 503, headers: { "Retry-After": "30" } });
  } finally {
    database?.close();
  }
}
