import { describe, expect, test } from "bun:test";
import { finalizeEvent } from "nostr-tools/pure";
import { servePublicRoute } from "../src/lib/server/publicRoutes";

const unavailable = async () => ({ status: "unavailable" } as const);
const catalog = {
  station: unavailable,
  profile: unavailable,
  collection: unavailable,
  genre: unavailable,
  genres: unavailable,
  country: unavailable,
  countries: unavailable,
  language: unavailable,
  languages: unavailable,
  sitemapBuckets: unavailable,
  sitemapPaths: unavailable,
};
const shell = async () => '<html><head></head><body><div id="root"></div></body></html>';

describe("public directory HTTP responses", () => {
  test("a cold relay outage is retryable for readers, clients, and the sitemap", async () => {
    for (const path of ["/station/example", "/collection/example", "/genre/rock", "/country/us", "/language/en", "/api/directory/genre/rock", "/sitemap.xml"]) {
      const response = await servePublicRoute(new Request("http://localhost" + path), catalog, shell);
      expect(response?.status).toBe(503);
      expect(response?.headers.get("Retry-After")).toBe("60");
    }
  });

  test("the shell alias redirects to the public homepage with its original search", async () => {
    const response = await servePublicRoute(new Request("http://localhost/index.html?search=bagel"), catalog, shell);
    expect(response?.status).toBe(308);
    expect(response?.headers.get("location")).toBe("/?search=bagel");
  });

  test("HEAD returns the public homepage headers without reading its body", async () => {
    const response = await servePublicRoute(new Request("http://localhost/", { method: "HEAD" }), catalog,
      () => { throw new Error("Unexpected shell read"); });
    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toMatch(/text\/html/);
    expect(response?.body).toBeNull();
  });

  test("GET emits weak ETag and honors If-None-Match with 304", async () => {
    const first = await servePublicRoute(new Request("http://localhost/"), catalog, shell);
    expect(first?.status).toBe(200);
    const etag = first?.headers.get("etag");
    expect(etag).toMatch(/^W\/"[0-9a-f]{16}"$/);

    const second = await servePublicRoute(
      new Request("http://localhost/", { headers: { "If-None-Match": etag! } }),
      catalog,
      shell,
    );
    expect(second?.status).toBe(304);
    expect(second?.body).toBeNull();
  });

  test("page=1 redirects permanently while page>=2 serves paginated directory pages", async () => {
    const genreCatalog = {
      ...catalog,
      genres: async () => ({ status: "found" as const, value: { genres: [], total: 0, page: 1, query: "" } }),
      genre: async (_slug: string, page: number) => ({
        status: "found" as const,
        value: { genre: { slug: "jazz", name: "Jazz", count: 120 }, page, events: [] },
      }),
      country: async (_code: string, page: number) => ({
        status: "found" as const,
        value: { country: { code: "us", name: "United States", count: 120 }, page, events: [] },
      }),
    };
    const genresPage1 = await servePublicRoute(new Request("http://localhost/browse/genres?page=1"), genreCatalog, shell);
    expect(genresPage1?.status).toBe(308);
    expect(genresPage1?.headers.get("location")).toBe("/browse/genres");

    const genrePage1 = await servePublicRoute(new Request("http://localhost/genre/jazz?page=1"), genreCatalog, shell);
    expect(genrePage1?.status).toBe(308);
    expect(genrePage1?.headers.get("location")).toBe("/genre/jazz");

    const genrePage2 = await servePublicRoute(new Request("http://localhost/genre/jazz?page=2"), genreCatalog, shell);
    expect(genrePage2?.status).toBe(200);
    expect(await genrePage2!.text()).toContain('rel="canonical" href="https://wavefunc.live/genre/jazz?page=2"');

    const upperCountry = await servePublicRoute(new Request("http://localhost/country/US"), genreCatalog, shell);
    expect(upperCountry?.status).toBe(308);
    expect(upperCountry?.headers.get("location")).toBe("/country/us");
  });

  test("station routes wire directory genre and language counts into SSR HTML and JSON API", async () => {
    const secret = new Uint8Array(32).fill(7);
    const stationEvent = finalizeEvent({
      kind: 31237,
      created_at: 100,
      tags: [
        ["d", "wired-station"],
        ["name", "Wired Radio"],
        ["countryCode", "BR"],
        ["c", "brega", "genre"],
        ["c", "rock", "genre"],
        ["l", "pt"],
        ["l", "ja"],
      ],
      content: JSON.stringify({
        description: "brega,rock",
        streams: [{ url: "https://stream.example/wired.mp3", format: "audio/mpeg", quality: { bitrate: 128000, codec: "mp3", sampleRate: 44100 }, primary: true }],
      }),
    }, secret);
    const stationCatalog = {
      ...catalog,
      station: async () => ({ status: "found" as const, value: stationEvent }),
      genreCounts: () => ({ brega: 1, rock: 500 }),
      languageCounts: () => ({ pt: 80, ja: 1 }),
      relatedStations: () => [],
    };

    const htmlRes = await servePublicRoute(new Request("http://localhost/station/example"), stationCatalog, shell);
    expect(htmlRes?.status).toBe(200);
    const html = await htmlRes!.text();
    expect(html).toContain('<a href="/genre/brega" rel="nofollow">Brega</a>');
    expect(html).toContain('<a href="/genre/rock">Rock</a>');
    expect(html).toContain('<a href="/language/pt">Portuguese</a>');
    expect(html).toContain('<a href="/language/ja" rel="nofollow">Japanese</a>');
    expect(html).toContain("<dt>Stream</dt><dd>MP3 · 128 kbps</dd>");

    const apiRes = await servePublicRoute(new Request("http://localhost/api/directory/station/example"), stationCatalog, shell);
    expect(apiRes?.status).toBe(200);
    const payload = await apiRes!.json() as { kind: string; genreCounts?: Record<string, number>; languageCounts?: Record<string, number> };
    expect(payload.kind).toBe("station");
    expect(payload.genreCounts).toEqual({ brega: 1, rock: 500 });
    expect(payload.languageCounts).toEqual({ pt: 80, ja: 1 });
  });
});
