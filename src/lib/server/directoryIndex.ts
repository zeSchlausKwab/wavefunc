import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { validateEvent, type NostrEvent } from "nostr-tools/pure";
import { GENRE_INDEX_PAGE_SIZE, RECENT_STATION_LIMIT, genreDisplayName, genrePath, genreSlug, isIndexableGenre, resolveMinGenreStations, type GenreEntry } from "../genres";
import {
  SITEMAP_MIN_COUNTRY_STATIONS,
  TAXONOMY_INDEX_PAGE_SIZE,
  countryDisplayName,
  countryPath,
  isIndexableCountry,
  isIndexableLanguage,
  isNoiseLanguageLabel,
  languageDisplayName,
  languagePath,
  languageSlug,
  normalizeCountryCode,
  resolveMinLanguageStations,
  type CountryEntry,
  type LanguageEntry,
} from "../taxonomy";
import { publicStationPointer } from "../publicPageMetadata";
import type { CatalogResult } from "./publicCatalog";
import { formatSitemapLastmod, sitemapBucket, type SitemapBucketCount, type SitemapEntry, type SitemapKind } from "./sitemaps";

export const directoryPath = () => process.env.PUBLIC_DIRECTORY_DB ?? join(process.cwd(), ".cache", "station-directory.sqlite");
export const DIRECTORY_REFRESH_MS = 60 * 60_000;
export const DIRECTORY_SCHEMA_VERSION = 2;

function connect(path: string) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS stations (
        address TEXT PRIMARY KEY, id TEXT NOT NULL, created INTEGER NOT NULL, name TEXT NOT NULL, json TEXT NOT NULL, bucket INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS stations_bucket ON stations(bucket, address);
      CREATE INDEX IF NOT EXISTS stations_created ON stations(created DESC, address);
      CREATE TABLE IF NOT EXISTS aliases (id TEXT PRIMARY KEY, address TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS genres (slug TEXT PRIMARY KEY, name TEXT NOT NULL, count INTEGER NOT NULL, bucket INTEGER NOT NULL, search_text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS genres_bucket ON genres(bucket, slug);
      CREATE TABLE IF NOT EXISTS membership (slug TEXT NOT NULL, address TEXT NOT NULL, created INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(slug, address)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS membership_address ON membership(address);
      CREATE TABLE IF NOT EXISTS countries (code TEXT PRIMARY KEY, name TEXT NOT NULL, count INTEGER NOT NULL, bucket INTEGER NOT NULL, search_text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS countries_bucket ON countries(bucket, code);
      CREATE TABLE IF NOT EXISTS country_membership (code TEXT NOT NULL, address TEXT NOT NULL, PRIMARY KEY(code, address)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS country_membership_address ON country_membership(address);
      CREATE TABLE IF NOT EXISTS languages (slug TEXT PRIMARY KEY, name TEXT NOT NULL, count INTEGER NOT NULL, bucket INTEGER NOT NULL, search_text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS languages_bucket ON languages(bucket, slug);
      CREATE TABLE IF NOT EXISTS language_membership (slug TEXT NOT NULL, address TEXT NOT NULL, PRIMARY KEY(slug, address)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS language_membership_address ON language_membership(address);
      CREATE TABLE IF NOT EXISTS snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), completed INTEGER NOT NULL);
    `);
    db.exec("BEGIN IMMEDIATE");
    const columns = db.query<{ name: string }, []>("PRAGMA table_info(membership)").all();
    if (!columns.some(column => column.name === "created")) {
      db.exec(`
        ALTER TABLE membership ADD COLUMN created INTEGER NOT NULL DEFAULT 0;
        UPDATE membership SET created = COALESCE((SELECT s.created FROM stations s WHERE s.address = membership.address), 0);
      `);
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS genres_count_slug ON genres(count DESC, slug);
      CREATE INDEX IF NOT EXISTS membership_slug_created ON membership(slug, created DESC, address);
      COMMIT;
    `);
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    db.close();
    throw error;
  }
  return db;
}

/** The exporter verifies event signatures in a consistent read transaction. A failed or interrupted export
 * throws before COMMIT, so concurrent web requests keep reading the last complete directory. */
export async function importStations(path: string, events: AsyncIterable<NostrEvent> | Iterable<NostrEvent>) {
  const db = connect(path);
  try {
    const previousSchemaVersion = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
    const hadPriorSnapshot = (db.query<{ completed: number }, []>("SELECT completed FROM snapshot WHERE id = 1").get()?.completed ?? 0) > 0;
    const forceTaxonomyRebuild = previousSchemaVersion < DIRECTORY_SCHEMA_VERSION;
    db.exec("BEGIN IMMEDIATE; CREATE TEMP TABLE seen (address TEXT PRIMARY KEY) WITHOUT ROWID");
    const mark = db.prepare("INSERT OR IGNORE INTO seen VALUES (?)");
    const previous = db.query<{ id: string; created: number }, [string]>("SELECT id, created FROM stations WHERE address = ?");
    const put = db.prepare("INSERT OR REPLACE INTO stations VALUES (?, ?, ?, ?, ?, ?)");
    const alias = db.prepare("INSERT OR IGNORE INTO aliases VALUES (?, ?)");
    const resetGenres = db.prepare("DELETE FROM membership WHERE address = ?");
    const resetCountries = db.prepare("DELETE FROM country_membership WHERE address = ?");
    const resetLanguages = db.prepare("DELETE FROM language_membership WHERE address = ?");
    const genre = db.prepare("INSERT INTO genres VALUES (?, ?, 0, ?, ?) ON CONFLICT(slug) DO UPDATE SET name = min(name, excluded.name)");
    const member = db.prepare("INSERT OR IGNORE INTO membership (slug, address, created) VALUES (?, ?, ?)");
    const country = db.prepare("INSERT INTO countries VALUES (?, ?, 0, ?, ?) ON CONFLICT(code) DO UPDATE SET name = excluded.name, search_text = excluded.search_text");
    const countryMember = db.prepare("INSERT OR IGNORE INTO country_membership VALUES (?, ?)");
    const language = db.prepare("INSERT INTO languages VALUES (?, ?, 0, ?, ?) ON CONFLICT(slug) DO UPDATE SET name = min(name, excluded.name)");
    const languageMember = db.prepare("INSERT OR IGNORE INTO language_membership VALUES (?, ?)");
    let skipped = 0;
    const changedAddresses = new Set<string>();
    for await (const event of events) {
      if (event.kind !== 31237 || !validateEvent(event) || !/^[0-9a-f]{64}$/.test(event.id)) throw new Error("Invalid station in directory export");
      const d = event.tags.find(([tag]) => tag === "d")?.[1];
      if (d === undefined || Buffer.byteLength(d) > 255) { skipped++; continue; }
      const address = publicStationPointer(event);
      const first = mark.run(address).changes > 0;
      const old = previous.get(address);
      if (event.id === old?.id && !forceTaxonomyRebuild) continue;
      alias.run(event.id, address);
      if (!first && old && (old.created > event.created_at || (old.created === event.created_at && old.id < event.id))) continue;
      if (hadPriorSnapshot && event.id !== old?.id) changedAddresses.add(address);
      const name = event.tags.find(([tag]) => tag === "name")?.[1] ?? "";
      put.run(address, event.id, event.created_at, name, JSON.stringify(event), sitemapBucket(address));
      resetGenres.run(address);
      resetCountries.run(address);
      resetLanguages.run(address);
      const rawCountry =
        event.tags.find(([tag]) => tag === "country")?.[1] ??
        event.tags.find(([tag]) => tag === "countryCode")?.[1];
      const code = normalizeCountryCode(rawCountry);
      if (code) {
        const displayName = countryDisplayName(code);
        country.run(
          code,
          displayName,
          sitemapBucket("country:" + code),
          `${displayName} ${code}`.toLowerCase().normalize("NFC"),
        );
        countryMember.run(code, address);
      }
      for (const [tag, value, role] of event.tags) {
        if (tag === "c" && role === "genre" && value) {
          const slug = genreSlug(value);
          if (!slug) continue;
          const displayName = genreDisplayName(value);
          genre.run(slug, displayName, sitemapBucket(slug), value.trim().replace(/\s+/gu, " ").toLowerCase().normalize("NFC"));
          member.run(slug, address, event.created_at);
        } else if (tag === "l" && value && !isNoiseLanguageLabel(value)) {
          const slug = languageSlug(value);
          if (!slug) continue;
          const displayName = languageDisplayName(value);
          language.run(
            slug,
            displayName,
            sitemapBucket("language:" + slug),
            `${displayName} ${value.trim()}`.replace(/\s+/gu, " ").toLowerCase().normalize("NFC"),
          );
          languageMember.run(slug, address);
        }
      }
    }
    if (hadPriorSnapshot) {
      const removed = db
        .query<{ address: string }, []>("SELECT address FROM stations WHERE address NOT IN (SELECT address FROM seen)")
        .all();
      for (const row of removed) changedAddresses.add(row.address);
    }
    db.exec(`
      DELETE FROM membership WHERE address NOT IN (SELECT address FROM seen);
      DELETE FROM country_membership WHERE address NOT IN (SELECT address FROM seen);
      DELETE FROM language_membership WHERE address NOT IN (SELECT address FROM seen);
      DELETE FROM stations WHERE address NOT IN (SELECT address FROM seen);
      UPDATE genres SET count = (SELECT count(*) FROM membership WHERE membership.slug = genres.slug);
      DELETE FROM genres WHERE count = 0;
      UPDATE countries SET count = (SELECT count(*) FROM country_membership WHERE country_membership.code = countries.code);
      DELETE FROM countries WHERE count = 0;
      UPDATE languages SET count = (SELECT count(*) FROM language_membership WHERE language_membership.slug = languages.slug);
      DELETE FROM languages WHERE count = 0;
    `);
    db.prepare("INSERT OR REPLACE INTO snapshot VALUES (1, ?)").run(Date.now());
    db.exec(`PRAGMA user_version = ${DIRECTORY_SCHEMA_VERSION}`);
    const counts = db.query<{ stations: number; genres: number; countries: number; languages: number }, []>(
      "SELECT (SELECT count(*) FROM stations) AS stations, (SELECT count(*) FROM genres) AS genres, (SELECT count(*) FROM countries) AS countries, (SELECT count(*) FROM languages) AS languages",
    ).get()!;
    db.exec("COMMIT");
    return { ...counts, skipped, changedAddresses: Array.from(changedAddresses) };
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}

export function openDirectoryIndex(
  path: string,
  options: {
    minSitemapGenreStations?: number;
    minSitemapCountryStations?: number;
    minSitemapLanguageStations?: number;
  } = {},
) {
  const db = connect(path);
  const minSitemapGenreStations = resolveMinGenreStations(options.minSitemapGenreStations);
  const minSitemapCountryStations = options.minSitemapCountryStations ?? SITEMAP_MIN_COUNTRY_STATIONS;
  const minSitemapLanguageStations = resolveMinLanguageStations(options.minSitemapLanguageStations);

  const timestamp = db.query<{ completed: number }, []>("SELECT completed FROM snapshot WHERE id = 1");
  const schemaVersion = db.query<{ user_version: number }, []>("PRAGMA user_version");
  const completed = () => timestamp.get()?.completed ?? 0;
  const needsUpgrade = () => (schemaVersion.get()?.user_version ?? 0) < DIRECTORY_SCHEMA_VERSION;

  const indexableGenreCandidates = db.query<GenreEntry, [number]>(`
    SELECT slug, name, count FROM genres WHERE count >= ? ORDER BY count DESC, slug
  `);
  const genreCount = db.query<{ total: number }, [string]>("SELECT count(*) AS total FROM genres WHERE instr(search_text, ?) > 0");
  const listedGenres = db.query<GenreEntry, [string, number, number]>(`
    SELECT slug, name, count FROM genres WHERE instr(search_text, ?) > 0 ORDER BY count DESC, slug LIMIT ? OFFSET ?
  `);
  const oneGenre = db.query<GenreEntry, [string]>("SELECT slug, name, count FROM genres WHERE slug = ?");
  const genreMembers = db.query<{ json: string }, [string, number, number]>(`
    SELECT s.json FROM membership m JOIN stations s ON s.address = m.address WHERE m.slug = ?
    ORDER BY m.created DESC, m.address LIMIT ? OFFSET ?
  `);

  const countryCount = db.query<{ total: number }, [string]>("SELECT count(*) AS total FROM countries WHERE instr(search_text, ?) > 0");
  const listedCountries = db.query<CountryEntry, [string, number, number]>(`
    SELECT code, name, count FROM countries WHERE instr(search_text, ?) > 0 ORDER BY count DESC, code LIMIT ? OFFSET ?
  `);
  const oneCountry = db.query<CountryEntry, [string]>("SELECT code, name, count FROM countries WHERE code = ?");
  const countryMembers = db.query<{ json: string }, [string, number, number]>(`
    SELECT s.json FROM country_membership m JOIN stations s ON s.address = m.address WHERE m.code = ?
    ORDER BY s.created DESC, s.address LIMIT ? OFFSET ?
  `);

  const indexableLanguageCandidates = db.query<LanguageEntry, [number]>(`
    SELECT slug, name, count FROM languages WHERE count >= ? ORDER BY count DESC, slug
  `);
  const languageCount = db.query<{ total: number }, [string]>("SELECT count(*) AS total FROM languages WHERE instr(search_text, ?) > 0");
  const listedLanguages = db.query<LanguageEntry, [string, number, number]>(`
    SELECT slug, name, count FROM languages WHERE instr(search_text, ?) > 0 ORDER BY count DESC, slug LIMIT ? OFFSET ?
  `);
  const oneLanguage = db.query<LanguageEntry, [string]>("SELECT slug, name, count FROM languages WHERE slug = ?");
  const languageMembers = db.query<{ json: string }, [string, number, number]>(`
    SELECT s.json FROM language_membership m JOIN stations s ON s.address = m.address WHERE m.slug = ?
    ORDER BY s.created DESC, s.address LIMIT ? OFFSET ?
  `);

  const oneStation = db.query<{ json: string }, [string]>("SELECT json FROM stations WHERE address = ?");
  const alias = db.query<{ address: string }, [string]>("SELECT address FROM aliases WHERE id = ?");
  const recentStationRows = db.query<{ json: string }, [number]>("SELECT json FROM stations ORDER BY created DESC, address LIMIT ?");
  const fallbackRelatedStations = db.query<{ address: string; json: string }, [string, number]>(`
    SELECT address, json FROM stations WHERE address <> ? ORDER BY created DESC, address LIMIT ?
  `);
  const relatedByGenre = db.query<{ address: string; json: string }, [string, string, number]>(`
    SELECT s.address, s.json FROM membership m JOIN stations s ON s.address = m.address
    WHERE m.slug = ? AND s.address <> ?
    ORDER BY m.created DESC, m.address LIMIT ?
  `);
  const relatedByCountry = db.query<{ address: string; json: string }, [string, string, number]>(`
    SELECT s.address, s.json FROM country_membership m JOIN stations s ON s.address = m.address
    WHERE m.code = ? AND s.address <> ?
    ORDER BY s.created DESC, s.address LIMIT ?
  `);

  const unavailable = { status: "unavailable" } as const;
  const missing = { status: "missing" } as const;
  const found = <T>(value: T) => ({ status: "found", value }) as const;

  const stationBuckets = db.query<{ kind: "stations"; bucket: number; count: number; maxCreated: number }, []>(`
    SELECT 'stations' AS kind, bucket, count(*) AS count, max(created) AS maxCreated FROM stations GROUP BY bucket ORDER BY bucket
  `);
  const candidateGenres = db.query<{ slug: string; name: string; count: number; bucket: number }, [number]>(`
    SELECT slug, name, count, bucket FROM genres WHERE count >= ? ORDER BY bucket, slug
  `);
  const bucketCandidateGenres = db.query<{ slug: string; name: string; count: number }, [number, number]>(`
    SELECT slug, name, count FROM genres WHERE bucket = ? AND count >= ? ORDER BY slug
  `);
  const candidateCountries = db.query<{ code: string; name: string; count: number; bucket: number }, [number]>(`
    SELECT code, name, count, bucket FROM countries WHERE count >= ? ORDER BY bucket, code
  `);
  const bucketCandidateCountries = db.query<{ code: string; name: string; count: number }, [number, number]>(`
    SELECT code, name, count FROM countries WHERE bucket = ? AND count >= ? ORDER BY code
  `);
  const candidateLanguages = db.query<{ slug: string; name: string; count: number; bucket: number }, [number]>(`
    SELECT slug, name, count, bucket FROM languages WHERE count >= ? ORDER BY bucket, slug
  `);
  const bucketCandidateLanguages = db.query<{ slug: string; name: string; count: number }, [number, number]>(`
    SELECT slug, name, count FROM languages WHERE bucket = ? AND count >= ? ORDER BY slug
  `);
  const stationPaths = db.query<{ address: string; created: number }, [number, number, number]>(
    "SELECT address, created FROM stations WHERE bucket = ? ORDER BY address LIMIT ? OFFSET ?",
  );

  return {
    completed,
    needsUpgrade,
    close: () => db.close(),
    addressForId: (id: string) => alias.get(id)?.address,
    station(address: string) {
      const row = oneStation.get(address);
      return row ? JSON.parse(row.json) as NostrEvent : undefined;
    },
    recentStations(limit = 20): NostrEvent[] {
      if (!completed()) return [];
      return recentStationRows.all(Math.max(1, Math.min(limit, 50))).map((row) => JSON.parse(row.json) as NostrEvent);
    },
    topCountries(limit = 12): CountryEntry[] {
      if (!completed()) return [];
      return listedCountries.all("", Math.max(1, Math.min(limit, 50)), 0);
    },
    topLanguages(limit = 12): LanguageEntry[] {
      if (!completed()) return [];
      const capped = Math.max(1, Math.min(limit, 50));
      return indexableLanguageCandidates
        .all(minSitemapLanguageStations)
        .filter((row) => isIndexableLanguage(row, minSitemapLanguageStations))
        .slice(0, capped);
    },
    genreCounts(slugs: string[]): Record<string, number> | undefined {
      if (!completed()) return undefined;
      const counts: Record<string, number> = {};
      for (const slug of slugs) {
        if (Object.hasOwn(counts, slug)) continue;
        counts[slug] = oneGenre.get(slug)?.count ?? 0;
      }
      return counts;
    },
    languageCounts(slugs: string[]): Record<string, number> | undefined {
      if (!completed()) return undefined;
      const counts: Record<string, number> = {};
      for (const slug of slugs) {
        if (Object.hasOwn(counts, slug)) continue;
        counts[slug] = oneLanguage.get(slug)?.count ?? 0;
      }
      return counts;
    },
    relatedStations(address: string, genreSlugs: string[], countryCode?: string, limit = 8): NostrEvent[] {
      if (!completed()) return [];
      const seen = new Set<string>([address]);
      const results: NostrEvent[] = [];
      for (const slug of genreSlugs) {
        if (results.length >= limit) break;
        for (const row of relatedByGenre.all(slug, address, limit - results.length)) {
          if (seen.has(row.address)) continue;
          seen.add(row.address);
          results.push(JSON.parse(row.json) as NostrEvent);
          if (results.length >= limit) break;
        }
      }
      const code = normalizeCountryCode(countryCode);
      if (results.length < limit && code) {
        for (const row of relatedByCountry.all(code, address, limit - results.length)) {
          if (seen.has(row.address)) continue;
          seen.add(row.address);
          results.push(JSON.parse(row.json) as NostrEvent);
          if (results.length >= limit) break;
        }
      }
      if (results.length === 0) {
        for (const row of fallbackRelatedStations.all(address, limit)) {
          if (seen.has(row.address)) continue;
          seen.add(row.address);
          results.push(JSON.parse(row.json) as NostrEvent);
          if (results.length >= limit) break;
        }
      }
      return results;
    },
    async genres(page: number, query: string) {
      if (!completed()) return unavailable;
      const filter = query.toLowerCase().normalize("NFC");
      return db.transaction(() => {
        if (filter === "") {
          const allIndexable = indexableGenreCandidates
            .all(minSitemapGenreStations)
            .filter((row) => isIndexableGenre(row, minSitemapGenreStations));
          const total = allIndexable.length;
          if (!Number.isSafeInteger(page) || page < 1 || page > Math.max(1, Math.ceil(total / GENRE_INDEX_PAGE_SIZE))) return missing;
          const offset = (page - 1) * GENRE_INDEX_PAGE_SIZE;
          return found({ genres: allIndexable.slice(offset, offset + GENRE_INDEX_PAGE_SIZE), total, page, query });
        }
        const total = genreCount.get(filter)!.total;
        if (!Number.isSafeInteger(page) || page < 1 || page > Math.max(1, Math.ceil(total / GENRE_INDEX_PAGE_SIZE))) return missing;
        const offset = (page - 1) * GENRE_INDEX_PAGE_SIZE;
        const genres = listedGenres.all(filter, GENRE_INDEX_PAGE_SIZE, offset);
        return found({ genres, total, page, query });
      })();
    },
    async genre(slug: string, page: number) {
      if (!completed()) return unavailable;
      // Count and page contents must refer to the same snapshot during a concurrent refresh.
      return db.transaction(() => {
        const genre = oneGenre.get(slug);
        if (!genre) return missing;
        const totalPages = Math.max(1, Math.ceil(genre.count / RECENT_STATION_LIMIT));
        if (!Number.isSafeInteger(page) || page < 1 || page > totalPages) return missing;
        const events = genreMembers
          .all(slug, RECENT_STATION_LIMIT, (page - 1) * RECENT_STATION_LIMIT)
          .map((row) => JSON.parse(row.json) as NostrEvent);
        return found({ genre, page, events });
      })();
    },
    async countries(page: number, query: string) {
      if (!completed()) return unavailable;
      const filter = query.toLowerCase().normalize("NFC");
      return db.transaction(() => {
        const total = countryCount.get(filter)!.total;
        if (!Number.isSafeInteger(page) || page < 1 || page > Math.max(1, Math.ceil(total / TAXONOMY_INDEX_PAGE_SIZE))) return missing;
        const countries = listedCountries.all(filter, TAXONOMY_INDEX_PAGE_SIZE, (page - 1) * TAXONOMY_INDEX_PAGE_SIZE);
        return found({ countries, total, page, query });
      })();
    },
    async country(rawCode: string, page: number) {
      if (!completed()) return unavailable;
      const code = normalizeCountryCode(rawCode);
      if (!code) return missing;
      return db.transaction(() => {
        const country = oneCountry.get(code);
        if (!country) return missing;
        const totalPages = Math.max(1, Math.ceil(country.count / RECENT_STATION_LIMIT));
        if (!Number.isSafeInteger(page) || page < 1 || page > totalPages) return missing;
        const events = countryMembers
          .all(code, RECENT_STATION_LIMIT, (page - 1) * RECENT_STATION_LIMIT)
          .map((row) => JSON.parse(row.json) as NostrEvent);
        return found({ country, page, events });
      })();
    },
    async languages(page: number, query: string) {
      if (!completed()) return unavailable;
      const filter = query.toLowerCase().normalize("NFC");
      return db.transaction(() => {
        if (filter === "") {
          const allIndexable = indexableLanguageCandidates
            .all(minSitemapLanguageStations)
            .filter((row) => isIndexableLanguage(row, minSitemapLanguageStations));
          const total = allIndexable.length;
          if (!Number.isSafeInteger(page) || page < 1 || page > Math.max(1, Math.ceil(total / TAXONOMY_INDEX_PAGE_SIZE))) return missing;
          const offset = (page - 1) * TAXONOMY_INDEX_PAGE_SIZE;
          return found({ languages: allIndexable.slice(offset, offset + TAXONOMY_INDEX_PAGE_SIZE), total, page, query });
        }
        const total = languageCount.get(filter)!.total;
        if (!Number.isSafeInteger(page) || page < 1 || page > Math.max(1, Math.ceil(total / TAXONOMY_INDEX_PAGE_SIZE))) return missing;
        const languages = listedLanguages.all(filter, TAXONOMY_INDEX_PAGE_SIZE, (page - 1) * TAXONOMY_INDEX_PAGE_SIZE);
        return found({ languages, total, page, query });
      })();
    },
    async language(slug: string, page: number) {
      if (!completed()) return unavailable;
      return db.transaction(() => {
        const language = oneLanguage.get(slug);
        if (!language) return missing;
        const totalPages = Math.max(1, Math.ceil(language.count / RECENT_STATION_LIMIT));
        if (!Number.isSafeInteger(page) || page < 1 || page > totalPages) return missing;
        const events = languageMembers
          .all(slug, RECENT_STATION_LIMIT, (page - 1) * RECENT_STATION_LIMIT)
          .map((row) => JSON.parse(row.json) as NostrEvent);
        return found({ language, page, events });
      })();
    },
    async sitemapBuckets(): Promise<CatalogResult<SitemapBucketCount[]>> {
      const doneAt = completed();
      if (!doneAt) return unavailable;
      const snapshotLastmod = formatSitemapLastmod(doneAt);

      const genreCounts = new Map<number, number>();
      for (const row of candidateGenres.all(minSitemapGenreStations)) {
        if (!isIndexableGenre(row, minSitemapGenreStations)) continue;
        genreCounts.set(row.bucket, (genreCounts.get(row.bucket) ?? 0) + 1);
      }
      const genreBuckets: SitemapBucketCount[] = Array.from(genreCounts, ([bucket, count]): SitemapBucketCount => ({
        kind: "genres",
        bucket,
        count,
        lastmod: snapshotLastmod,
      })).sort((a, b) => a.bucket - b.bucket);

      const countryCounts = new Map<number, number>();
      for (const row of candidateCountries.all(minSitemapCountryStations)) {
        if (!isIndexableCountry(row, minSitemapCountryStations)) continue;
        countryCounts.set(row.bucket, (countryCounts.get(row.bucket) ?? 0) + 1);
      }
      const countryBuckets: SitemapBucketCount[] = Array.from(countryCounts, ([bucket, count]): SitemapBucketCount => ({
        kind: "countries",
        bucket,
        count,
        lastmod: snapshotLastmod,
      })).sort((a, b) => a.bucket - b.bucket);

      const languageCounts = new Map<number, number>();
      for (const row of candidateLanguages.all(minSitemapLanguageStations)) {
        if (!isIndexableLanguage(row, minSitemapLanguageStations)) continue;
        languageCounts.set(row.bucket, (languageCounts.get(row.bucket) ?? 0) + 1);
      }
      const languageBuckets: SitemapBucketCount[] = Array.from(languageCounts, ([bucket, count]): SitemapBucketCount => ({
        kind: "languages",
        bucket,
        count,
        lastmod: snapshotLastmod,
      })).sort((a, b) => a.bucket - b.bucket);

      const stations: SitemapBucketCount[] = stationBuckets.all().map((row) => ({
        kind: "stations",
        bucket: row.bucket,
        count: row.count,
        lastmod: formatSitemapLastmod(row.maxCreated) ?? snapshotLastmod,
      }));

      return found([...genreBuckets, ...countryBuckets, ...languageBuckets, ...stations]);
    },
    async sitemapPaths(kind: SitemapKind, bucket: number, offset: number, limit: number): Promise<CatalogResult<SitemapEntry[]>> {
      const doneAt = completed();
      if (!doneAt) return unavailable;
      const snapshotLastmod = formatSitemapLastmod(doneAt);
      let entries: SitemapEntry[];
      if (kind === "stations") {
        entries = stationPaths.all(bucket, limit, offset).map((row) => ({
          path: "/station/" + row.address,
          lastmod: formatSitemapLastmod(row.created),
        }));
      } else if (kind === "genres") {
        entries = bucketCandidateGenres
          .all(bucket, minSitemapGenreStations)
          .filter((row) => isIndexableGenre(row, minSitemapGenreStations))
          .slice(offset, offset + limit)
          .map((row) => ({ path: genrePath(row.slug), lastmod: snapshotLastmod }));
      } else if (kind === "countries") {
        entries = bucketCandidateCountries
          .all(bucket, minSitemapCountryStations)
          .filter((row) => isIndexableCountry(row, minSitemapCountryStations))
          .slice(offset, offset + limit)
          .map((row) => ({ path: countryPath(row.code), lastmod: snapshotLastmod }));
      } else {
        entries = bucketCandidateLanguages
          .all(bucket, minSitemapLanguageStations)
          .filter((row) => isIndexableLanguage(row, minSitemapLanguageStations))
          .slice(offset, offset + limit)
          .map((row) => ({ path: languagePath(row.slug), lastmod: snapshotLastmod }));
      }
      return entries.length ? found(entries) : missing;
    },
  };
}
