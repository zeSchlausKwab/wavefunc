import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { GENRE_INDEX_PAGE_SIZE } from "../src/lib/genres";
import { importStations, openDirectoryIndex } from "../src/lib/server/directoryIndex";
import { publicStationPointer } from "../src/lib/publicPageMetadata";

test("a complete export replaces membership and removals atomically; ties and old event links survive rescans", async () => {
  const folder = mkdtempSync(join(tmpdir(), "wavefunc-index-"));
  const path = join(folder, "index.sqlite");
  const index = openDirectoryIndex(path, { minSitemapGenreStations: 1 });
  const key = generateSecretKey();
  const event = (d: string, time: number, genre: string) => finalizeEvent({
    kind: 31237, content: "", created_at: time, tags: [["d", d], ["c", genre, "genre"]],
  }, key);
  const original = event("one", 1, "Jazz");
  const revised = event("one", 2, "Metal");
  const tied = event("one", 2, "Ambient");
  const other = event("two", 1, "Pop");
  const winner = tied.id < revised.id ? tied : revised;
  const address = publicStationPointer(original);
  try {
    await importStations(path, [original, other]);
    async function* interrupted() {
      yield revised;
      expect((await index.genre("jazz", 1)).status).toBe("found");
      throw new Error("Incomplete export");
    }
    await expect(importStations(path, interrupted())).rejects.toThrow("Incomplete export");
    expect((await index.genres(1, ""))).toMatchObject({ status: "found", value: { genres: [{ slug: "jazz" }, { slug: "pop" }], total: 2 } });
    await importStations(path, [revised, tied, original]);
    expect(index.station(address)?.id).toBe(winner.id);
    expect(index.addressForId(original.id)).toBe(address);
    expect(index.station(publicStationPointer(other))).toBeUndefined();
    expect((await index.genre("jazz", 1)).status).toBe("missing");
    expect((await index.genre("pop", 1)).status).toBe("missing");
    await importStations(path, [tied, revised]);
    expect(index.station(address)?.id).toBe(winner.id);
    await importStations(path, []);
    expect((await index.genres(1, ""))).toEqual({ status: "found", value: { genres: [], total: 0, page: 1, query: "" } });
    expect((await index.sitemapBuckets())).toEqual({ status: "found", value: [] });
  } finally {
    index.close();
    rmSync(folder, { recursive: true });
  }
});

test("genre, country, and language taxonomies paginate cleanly and filter sitemap noise", async () => {
  const folder = mkdtempSync(join(tmpdir(), "wavefunc-index-seo-"));
  const path = join(folder, "index.sqlite");
  const index = openDirectoryIndex(path);
  const key = generateSecretKey();
  const makeStation = (d: string, createdAt: number, genres: string[], extraTags: string[][] = []) => finalizeEvent({
    kind: 31237,
    content: "",
    created_at: createdAt,
    tags: [["d", d], ...genres.map(g => ["c", g, "genre"]), ...extraTags],
  }, key);
  const events = [
    ...Array.from({ length: 55 }, (_, i) => makeStation(
      "jazz-" + i,
      1_700_000_000 + i,
      ["Jazz", "100.1 fm", "192kbps", "860"],
      [i % 2 === 0 ? ["countryCode", "US"] : ["country", "DE"], ["l", i % 2 === 0 ? "en" : "de"]],
    )),
    makeStation("solo", 1_700_000_100, ["Tiny One-Off Genre"], [["countryCode", "JP"], ["l", "ja"]]),
  ];
  try {
    await importStations(path, events);
    expect(index.needsUpgrade()).toBe(false);

    // Genre pagination returns distinct slices for page 1 (50) and page 2 (5)
    const p1 = await index.genre("jazz", 1);
    const p2 = await index.genre("jazz", 2);
    const p3 = await index.genre("jazz", 3);
    expect(p1.status).toBe("found");
    expect(p2.status).toBe("found");
    expect(p3.status).toBe("missing");
    if (p1.status === "found" && p2.status === "found") {
      expect(p1.value.page).toBe(1);
      expect(p1.value.events).toHaveLength(50);
      expect(p2.value.page).toBe(2);
      expect(p2.value.events).toHaveLength(5);
      expect(p1.value.events[0]?.id).not.toBe(p2.value.events[0]?.id);
    }

    // Both `countryCode` and `country` tags populate countries taxonomy with readable names
    const countries = await index.countries(1, "");
    expect(countries.status).toBe("found");
    if (countries.status === "found") {
      expect(countries.value.countries.map((c) => [c.code, c.name, c.count])).toEqual([
        ["us", "United States", 28],
        ["de", "Germany", 27],
        ["jp", "Japan", 1],
      ]);
    }
    const us = await index.country("US", 1);
    expect(us.status).toBe("found");
    if (us.status === "found") {
      expect(us.value.country.name).toBe("United States");
      expect(us.value.events).toHaveLength(28);
    }

    // Unfiltered genres/languages hide thin & noise entries to preserve crawl budget,
    // while search and direct slug routes still expose them for listeners.
    const browseGenres = await index.genres(1, "");
    expect(browseGenres.status).toBe("found");
    if (browseGenres.status === "found") {
      expect(browseGenres.value.total).toBe(1);
      expect(browseGenres.value.genres.map((g) => [g.slug, g.count])).toEqual([["jazz", 55]]);
    }
    const searchedTiny = await index.genres(1, "tiny");
    expect(searchedTiny.status).toBe("found");
    if (searchedTiny.status === "found") {
      expect(searchedTiny.value.genres.map((g) => g.slug)).toEqual(["tiny-one~2doff-genre"]);
    }

    // Languages taxonomy resolves ISO-639 codes to readable names; unfiltered browse keeps only indexable languages (>= 3 stations)
    const languages = await index.languages(1, "");
    expect(languages.status).toBe("found");
    if (languages.status === "found") {
      expect(languages.value.languages.map((l) => [l.slug, l.name, l.count])).toEqual([
        ["en", "English", 28],
        ["de", "German", 27],
      ]);
    }
    expect(index.topLanguages(12).map((l) => l.slug)).toEqual(["en", "de"]);
    const searchedJa = await index.languages(1, "japanese");
    expect(searchedJa.status).toBe("found");
    if (searchedJa.status === "found") {
      expect(searchedJa.value.languages.map((l) => [l.slug, l.name, l.count])).toEqual([["ja", "Japanese", 1]]);
    }

    // Direct count lookups distinguish known counts from unknown slugs
    expect(index.genreCounts(["jazz", "tiny-one~2doff-genre", "192kbps", "missing"])).toEqual({
      jazz: 55,
      "tiny-one~2doff-genre": 1,
      "192kbps": 55,
      missing: 0,
    });
    expect(index.languageCounts(["en", "ja", "missing"])).toEqual({
      en: 28,
      ja: 1,
      missing: 0,
    });

    // Related and recent stations return valid events (falling back to recent stations when genre/country yield none)
    expect(index.recentStations(5)).toHaveLength(5);
    const related = index.relatedStations(publicStationPointer(events[0]!), ["jazz"], "US", 4);
    expect(related).toHaveLength(4);
    expect(related.some((e) => e.id === events[0]!.id)).toBe(false);
    const soloAddr = publicStationPointer(events[events.length - 1]!);
    const fallbackRelated = index.relatedStations(soloAddr, [], undefined, 4);
    expect(fallbackRelated).toHaveLength(4);
    expect(fallbackRelated.some((e) => e.id === events[events.length - 1]!.id)).toBe(false);

    // Sitemaps exclude noise/thin genres & thin languages while emitting lastmod
    const buckets = await index.sitemapBuckets();
    expect(buckets.status).toBe("found");
    if (buckets.status !== "found") return;
    const genreBuckets = buckets.value.filter(b => b.kind === "genres");
    expect(genreBuckets).toHaveLength(1);
    expect(genreBuckets[0]?.count).toBe(1);
    const paths = await index.sitemapPaths("genres", genreBuckets[0]!.bucket, 0, 50);
    expect(paths.status).toBe("found");
    if (paths.status === "found") {
      expect(paths.value).toHaveLength(1);
      expect(paths.value[0]).toMatchObject({ path: "/genre/jazz" });
      expect((paths.value[0] as { lastmod?: string }).lastmod).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }

    // Country sitemap includes all 3 countries (>= 1 station), language sitemap includes en & de (>= 3 stations)
    const countryTotal = buckets.value.filter(b => b.kind === "countries").reduce((sum, b) => sum + b.count, 0);
    const langTotal = buckets.value.filter(b => b.kind === "languages").reduce((sum, b) => sum + b.count, 0);
    expect(countryTotal).toBe(3);
    expect(langTotal).toBe(2);

    // Noise & thin genres remain directly accessible by slug for users
    expect((await index.genre("192kbps", 1)).status).toBe("found");
    expect((await index.genre("tiny-one~2doff-genre", 1)).status).toBe("found");
  } finally {
    index.close();
    rmSync(folder, { recursive: true });
  }
});

test("unfiltered genre listing and genre member queries use composite indexes without temp B-tree sorts", async () => {
  const folder = mkdtempSync(join(tmpdir(), "wavefunc-index-plan-"));
  const path = join(folder, "index.sqlite");
  const index = openDirectoryIndex(path);
  const key = generateSecretKey();
  const makeStation = (d: string, createdAt: number, genres: string[]) => finalizeEvent({
    kind: 31237,
    content: "",
    created_at: createdAt,
    tags: [["d", d], ...genres.map(g => ["c", g, "genre"])],
  }, key);
  try {
    await importStations(path, [
      makeStation("s1", 100, ["Jazz", "Rock"]),
      makeStation("s2", 200, ["Jazz"]),
    ]);
    const db = new Database(path, { readonly: true });
    try {
      const genresPlan = db.query<{ detail: string }, [number]>(
        "EXPLAIN QUERY PLAN SELECT slug, name, count FROM genres WHERE count >= ? ORDER BY count DESC, slug"
      ).all(5).map(row => row.detail);
      expect(genresPlan.some(detail => detail.includes("genres_count_slug"))).toBe(true);
      expect(genresPlan.some(detail => detail.includes("USE TEMP B-TREE FOR ORDER BY"))).toBe(false);

      const membersPlan = db.query<{ detail: string }, [string, number]>(
        "EXPLAIN QUERY PLAN SELECT s.json FROM membership m JOIN stations s ON s.address = m.address WHERE m.slug = ? ORDER BY m.created DESC, m.address LIMIT ?"
      ).all("jazz", 50).map(row => row.detail);
      expect(membersPlan.some(detail => detail.includes("membership_slug_created"))).toBe(true);
      expect(membersPlan.some(detail => detail.includes("USE TEMP B-TREE FOR ORDER BY"))).toBe(false);
    } finally {
      db.close();
    }
  } finally {
    index.close();
    rmSync(folder, { recursive: true });
  }
});

test("genre listing and station membership preserve exact tie-breaking, pagination, filtering, and timestamp updates", async () => {
  const folder = mkdtempSync(join(tmpdir(), "wavefunc-index-order-"));
  const path = join(folder, "index.sqlite");
  const index = openDirectoryIndex(path, { minSitemapGenreStations: 1 });
  const key = generateSecretKey();
  const makeStation = (d: string, createdAt: number, genres: string[]) => finalizeEvent({
    kind: 31237,
    content: "",
    created_at: createdAt,
    tags: [["d", d], ...genres.map(g => ["c", g, "genre"])],
  }, key);

  const sOld = makeStation("alpha", 100, ["Rock", "Jazz"]);
  const sTieA = makeStation("bravo", 200, ["Rock", "Ambient"]);
  const sTieB = makeStation("charlie", 200, ["Rock", "Ambient"]);
  const sNew = makeStation("delta", 300, ["Rock", "Blues"]);

  // Add enough extra genres to exercise multi-page unfiltered pagination
  const extraCount = GENRE_INDEX_PAGE_SIZE + 5;
  const extraStations = Array.from({ length: extraCount }, (_, i) =>
    makeStation(`extra-${i}`, 50 + i, [`extra-${String(i).padStart(3, "0")}`])
  );

  try {
    await importStations(path, [sOld, sTieA, sTieB, sNew, ...extraStations]);

    // Tie-breaking on (count DESC, slug ASC): rock(4), ambient(2), blues(1), extra-000(1)...
    const page1 = await index.genres(1, "");
    expect(page1.status).toBe("found");
    if (page1.status !== "found") return;
    expect(page1.value.total).toBe(4 + extraCount);
    expect(page1.value.genres).toHaveLength(GENRE_INDEX_PAGE_SIZE);
    expect(page1.value.genres.slice(0, 4).map(g => [g.slug, g.count])).toEqual([
      ["rock", 4],
      ["ambient", 2],
      ["blues", 1],
      ["extra~2d000", 1],
    ]);

    const page2 = await index.genres(2, "");
    expect(page2.status).toBe("found");
    if (page2.status !== "found") return;
    expect(page2.value.genres).toHaveLength(4 + extraCount - GENRE_INDEX_PAGE_SIZE);
    expect(await index.genres(3, "")).toEqual({ status: "missing" });

    // Filtered genre pagination
    const filtered = await index.genres(1, "extra-00");
    expect(filtered.status).toBe("found");
    if (filtered.status !== "found") return;
    expect(filtered.value.total).toBe(10);
    expect(filtered.value.genres.map(g => g.slug)).toEqual(
      Array.from({ length: 10 }, (_, i) => `extra~2d00${i}`)
    );

    // Exact tie-breaking on (created DESC, address ASC) for /genre/rock
    const tieOrdered = [sTieA, sTieB]
      .map(event => ({ event, address: publicStationPointer(event) }))
      .sort((a, b) => a.address.localeCompare(b.address))
      .map(item => item.event.id);
    const rock = await index.genre("rock", 1);
    expect(rock.status).toBe("found");
    if (rock.status !== "found") return;
    expect(rock.value.events.map(e => e.id)).toEqual([sNew.id, ...tieOrdered, sOld.id]);

    // Updating sOld with a newer timestamp updates membership.created and moves it to the top
    const sOldUpdated = makeStation("alpha", 400, ["Rock", "Jazz"]);
    await importStations(path, [sOldUpdated, sTieA, sTieB, sNew]);
    const rockUpdated = await index.genre("rock", 1);
    expect(rockUpdated.status).toBe("found");
    if (rockUpdated.status !== "found") return;
    expect(rockUpdated.value.events.map(e => e.id)).toEqual([sOldUpdated.id, sNew.id, ...tieOrdered]);
  } finally {
    index.close();
    rmSync(folder, { recursive: true });
  }
});

test("opening a legacy database without membership.created migrates and backfills idempotently", async () => {
  const folder = mkdtempSync(join(tmpdir(), "wavefunc-index-legacy-"));
  const path = join(folder, "index.sqlite");
  const key = generateSecretKey();
  const older = finalizeEvent({
    kind: 31237,
    content: "",
    created_at: 100,
    tags: [["d", "older"], ["c", "Pop", "genre"]],
  }, key);
  const newer = finalizeEvent({
    kind: 31237,
    content: "",
    created_at: 250,
    tags: [["d", "newer"], ["c", "Pop", "genre"]],
  }, key);
  const olderAddr = publicStationPointer(older);
  const newerAddr = publicStationPointer(newer);

  // Create a legacy database matching the pre-migration schema
  const legacyDb = new Database(path, { create: true });
  legacyDb.exec(`
    CREATE TABLE stations (
      address TEXT PRIMARY KEY, id TEXT NOT NULL, created INTEGER NOT NULL, name TEXT NOT NULL, json TEXT NOT NULL, bucket INTEGER NOT NULL
    );
    CREATE INDEX stations_bucket ON stations(bucket, address);
    CREATE TABLE aliases (id TEXT PRIMARY KEY, address TEXT NOT NULL);
    CREATE TABLE genres (slug TEXT PRIMARY KEY, name TEXT NOT NULL, count INTEGER NOT NULL, bucket INTEGER NOT NULL, search_text TEXT NOT NULL);
    CREATE INDEX genres_bucket ON genres(bucket, slug);
    CREATE TABLE membership (slug TEXT NOT NULL, address TEXT NOT NULL, PRIMARY KEY(slug, address)) WITHOUT ROWID;
    CREATE INDEX membership_address ON membership(address);
    CREATE TABLE snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), completed INTEGER NOT NULL);
  `);
  legacyDb.prepare("INSERT INTO stations VALUES (?, ?, ?, ?, ?, ?)").run(olderAddr, older.id, older.created_at, "Older", JSON.stringify(older), 0);
  legacyDb.prepare("INSERT INTO stations VALUES (?, ?, ?, ?, ?, ?)").run(newerAddr, newer.id, newer.created_at, "Newer", JSON.stringify(newer), 0);
  legacyDb.prepare("INSERT INTO genres VALUES (?, ?, ?, ?, ?)").run("pop", "Pop", 2, 0, "pop");
  legacyDb.prepare("INSERT INTO membership (slug, address) VALUES (?, ?)").run("pop", olderAddr);
  legacyDb.prepare("INSERT INTO membership (slug, address) VALUES (?, ?)").run("pop", newerAddr);
  legacyDb.prepare("INSERT INTO snapshot VALUES (1, ?)").run(Date.now());
  legacyDb.close();

  const index = openDirectoryIndex(path);
  let reopened: ReturnType<typeof openDirectoryIndex> | undefined;
  try {
    const pop = await index.genre("pop", 1);
    expect(pop.status).toBe("found");
    if (pop.status !== "found") return;
    expect(pop.value.events.map(e => e.id)).toEqual([newer.id, older.id]);

    // Verify backfilled timestamps and composite indexes exist
    const inspectDb = new Database(path, { readonly: true });
    try {
      const rows = inspectDb.query<{ address: string; created: number }, []>(
        "SELECT address, created FROM membership WHERE slug = 'pop' ORDER BY created DESC, address"
      ).all();
      expect(rows).toEqual([
        { address: newerAddr, created: 250 },
        { address: olderAddr, created: 100 },
      ]);
      const indexes = inspectDb.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'index'"
      ).all().map(r => r.name);
      expect(indexes).toContain("genres_count_slug");
      expect(indexes).toContain("membership_slug_created");
    } finally {
      inspectDb.close();
    }

    // Re-opening is idempotent
    reopened = openDirectoryIndex(path);
    const popAgain = await reopened.genre("pop", 1);
    expect(popAgain.status).toBe("found");
    if (popAgain.status !== "found") return;
    expect(popAgain.value.events.map(e => e.id)).toEqual([newer.id, older.id]);
  } finally {
    reopened?.close();
    index.close();
    rmSync(folder, { recursive: true });
  }
});
