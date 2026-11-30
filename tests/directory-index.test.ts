import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { importStations, openDirectoryIndex } from "../src/lib/server/directoryIndex";
import { publicStationPointer } from "../src/lib/publicPageMetadata";

test("a complete export replaces membership and removals atomically; ties and old event links survive rescans", async () => {
  const folder = mkdtempSync(join(tmpdir(), "wavefunc-index-"));
  const path = join(folder, "index.sqlite");
  const index = openDirectoryIndex(path);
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

    // Languages taxonomy resolves ISO-639 codes to readable names
    const languages = await index.languages(1, "");
    expect(languages.status).toBe("found");
    if (languages.status === "found") {
      expect(languages.value.languages.map((l) => [l.slug, l.name, l.count])).toEqual([
        ["en", "English", 28],
        ["de", "German", 27],
        ["ja", "Japanese", 1],
      ]);
    }

    // Related and recent stations return valid events
    expect(index.recentStations(5)).toHaveLength(5);
    const related = index.relatedStations(publicStationPointer(events[0]!), ["jazz"], "US", 4);
    expect(related).toHaveLength(4);
    expect(related.some((e) => e.id === events[0]!.id)).toBe(false);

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
