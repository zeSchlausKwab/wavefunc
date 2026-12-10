import { describe, expect, test } from "bun:test";
import { finalizeEvent, verifyEvent } from "nostr-tools/pure";
import { naddrEncode, npubEncode } from "nostr-tools/nip19";
import { genreSlug, genrePath, RECENT_STATION_LIMIT, GENRE_INDEX_PAGE_SIZE } from "../src/lib/genres";
import type { NostrEvent } from "applesauce-core/helpers/event";
import { renderPublicPage, type PublicPage } from "../src/lib/server/publicPage";

const shell = '<html><head><meta name="google-site-verification" content="example"><title>Original</title><meta property="og:title" content="Original"><meta property="og:url" content="https://wavefunc.live"><link rel="icon" href="/favicon.ico"><script src="/bundle.js" type="module"></script></head><body><div id="root"></div></body></html>';
const secret = new Uint8Array(32).fill(1);
const image = "https://art.example/station.png";
const station = finalizeEvent({
  kind: 31237, created_at: 42,
  tags: [
    ["d", "station"],
    ["name", 'Rock & "Roll"'],
    ["thumbnail", image],
    ["countryCode", "US"],
    ["location", "US"],
    ["l", "en"],
    ["c", "rock", "genre"],
  ],
  content: JSON.stringify({ description: "From </script><script>alert(1)</script> & beyond", streams: [{ url: "https://stream.example/live" }] }),
}, secret);
const relatedStation = finalizeEvent({
  kind: 31237, created_at: 41,
  tags: [["d", "related"], ["name", "Related Rock FM"], ["countryCode", "US"], ["c", "rock", "genre"]],
  content: JSON.stringify({ description: "More rock", streams: [{ url: "https://stream.example/related" }] }),
}, secret);
const stationPath = "/station/" + naddrEncode({ kind: station.kind, pubkey: station.pubkey, identifier: "station" });
const relatedPath = "/station/" + naddrEncode({ kind: relatedStation.kind, pubkey: relatedStation.pubkey, identifier: "related" });
const fallback = "https://wavefunc.live/images/og-image.png";

function bootstrap(html: string) {
  const match = html.match(/<script type="application\/json" id="wavefunc-public-data" data-kind="([^"]+)">([^<]*)<\/script>/);
  if (!match) throw new Error("Missing public bootstrap data");
  return { kind: match[1], events: (JSON.parse(match[2]!) as { events: NostrEvent[] }).events };
}

describe("public HTML and share previews", () => {
  test("station links include signed metadata, tracks, related stations, structured data, and canonical URL before JS runs", () => {
    const html = renderPublicPage(shell, {
      kind: "station",
      event: station,
      tracks: [{ title: "Heroes", artist: "David Bowie", album: "Heroes", mbid: null, startedAt: 1700000000, observedAt: 1700000100 }],
      relatedStations: [relatedStation],
    });
    expect(html.match(/<title>/g)).toHaveLength(1);
    expect(html.match(/property="og:title"/g)).toHaveLength(1);
    expect(html).toContain('rel="canonical" href="https://wavefunc.live' + stationPath + '"');
    expect(html).toContain('property="og:url" content="https://wavefunc.live' + stationPath + '"');
    expect(html).toContain('property="og:image" content="' + image + '"');
    expect(html).toContain('property="og:logo" content="https://wavefunc.live/images/logo.png"');
    expect(html).toContain('name="twitter:card" content="summary_large_image"');
    expect(html).toContain('name="telegram:image" content="' + image + '"');
    expect(html).toContain('rel="icon" type="image/svg+xml" href="/favicon.svg"');
    expect(html).toContain('rel="apple-touch-icon" href="/apple-touch-icon.png"');
    expect(html).toContain('rel="manifest" href="/manifest.json"');
    expect(html).toContain('href="https://stream.example/live">Listen live</a>');
    expect(html).toContain('href="/genre/rock">Rock</a>');
    expect(html).toContain('href="/country/us">United States</a>');
    expect(html).toContain('href="/language/en">English</a>');
    expect(html).toContain("David Bowie — Heroes (Heroes)");
    expect(html).toContain('href="' + relatedPath + '">Related Rock FM</a>');
    expect(html).toContain('"@type":"RadioStation"');
    expect(html).toContain('"@type":"BreadcrumbList"');
    expect(html).toContain('"areaServed":{"@type":"Country","name":"United States"}');
    expect(html).toContain('name="google-site-verification" content="example"');
    expect(html).toContain('src="/bundle.js"');
    expect(html).toContain('href="/favicon.ico"');
    expect(html).toContain('Rock &amp; &quot;Roll&quot;');
    expect(html).not.toContain("<script>alert(1)</script>");
    const data = bootstrap(html);
    expect(data.kind).toBe("station");
    expect(data.events).toHaveLength(1);
    expect(data.events[0]?.content).toBe(station.content);
    expect(verifyEvent(data.events[0]!)).toBe(true);
  });

  test("genre, country, language, and static pages contain crawlable links and rich JSON-LD", () => {
    const genre = renderPublicPage(shell, { kind: "genre", genre: { name: "Rock", slug: "rock", count: 12 }, page: 1, events: [station] });
    expect(genre).toContain('href="' + stationPath + '"');
    expect(genre).toContain('rel="canonical" href="https://wavefunc.live/genre/rock"');
    expect(genre).not.toContain('name="robots" content="noindex"');
    expect(genre).toContain('"@type":"CollectionPage"');
    expect(genre).toContain('"@type":"ItemList"');
    expect(genre).toContain('"@type":"BreadcrumbList"');
    expect(bootstrap(genre).events[0]?.id).toBe(station.id);

    const country = renderPublicPage(shell, { kind: "country", country: { code: "us", name: "United States", count: 120 }, page: 2, events: [station] });
    expect(country).toContain('rel="canonical" href="https://wavefunc.live/country/us?page=2"');
    expect(country).toContain("<title>United States radio stations – Page 2 | WaveFunc Radio</title>");
    expect(country).toContain('href="/country/us">Previous page</a>');
    expect(country).toContain('href="/country/us?page=3">Next page</a>');
    expect(country).toContain('"@type":"CollectionPage"');

    const language = renderPublicPage(shell, { kind: "language", language: { slug: "en", name: "English", count: 10 }, page: 1, events: [station] });
    expect(language).toContain('rel="canonical" href="https://wavefunc.live/language/en"');
    expect(language).toContain('"@type":"CollectionPage"');

    const noisyGenre = renderPublicPage(shell, { kind: "genre", genre: { name: "100.1 FM", slug: "100~2e1-fm", count: 42 }, page: 1, events: [station] });
    expect(noisyGenre).toContain('name="robots" content="noindex"');
    expect(noisyGenre).not.toContain('id="wavefunc-structured-data"');

    const thinGenre = renderPublicPage(shell, { kind: "genre", genre: { name: "Obscure Tag", slug: "obscure-tag", count: 2 }, page: 1, events: [station] });
    expect(thinGenre).toContain('name="robots" content="noindex"');

    const home = renderPublicPage(shell, { kind: "home", stations: [station] });
    expect(home).toContain("<title>WaveFunc Radio | Nostr Internet Radio Directory &amp; Live Player</title>");
    expect(home).toContain('href="/browse/genres"');
    expect(home).toContain('href="/browse/countries"');
    expect(home).toContain('href="/browse/languages"');
    expect(home).toContain('href="/apps"');
    expect(home).toContain('href="/genre/jazz"');
    expect(home).toContain('href="/country/us"');
    expect(home).toContain('href="/language/en"');
    expect(home).toContain('href="' + stationPath + '"');
    expect(home).toContain('property="og:image:width" content="1873"');
    expect(home).toContain('type="application/ld+json" id="wavefunc-structured-data"');
    expect(home).toContain('"@type":"WebSite"');
    expect(home).toContain('"@type":"SoftwareApplication"');
    expect(home).toContain('"softwareVersion":"0.2.7"');
    expect(home).toContain("https://github.com/zeSchlausKwab/wavefunc");

    const apps = renderPublicPage(shell, { kind: "apps" });
    expect(apps).toContain("Nostr Internet Radio");
    expect(apps).toContain("brew install zeSchlausKwab/tap/wf");
    expect(apps).toContain('href="https://zapstore.dev/apps/live.wavefunc.app"');
    expect(apps).toContain('href="https://github.com/zeSchlausKwab/wavefunc/releases/latest"');
    expect(apps).toContain('name="twitter:image" content="' + fallback + '"');
    expect(apps).toContain('"@type":"SoftwareApplication"');
    expect(apps).toContain('"@type":"BreadcrumbList"');
  });

  test("every genre has a directory link and crawlable paginated station lists", () => {
    const name = "R&B / 東京";
    const entry = { name, slug: genreSlug(name), count: 2 * RECENT_STATION_LIMIT + 1 };
    const index = renderPublicPage(shell, { kind: "genres", genres: [entry], query: "", total: GENRE_INDEX_PAGE_SIZE + 1, page: 1 });
    expect(index).toContain('href="' + genrePath(entry.slug) + '">R&amp;B / 東京</a>');
    expect(index).toContain('rel="canonical" href="https://wavefunc.live/browse/genres"');
    expect(index).toContain('href="/browse/genres?page=2">Next page</a>');
    const filtered = renderPublicPage(shell, { kind: "genres", genres: [entry], query: "R&B", total: GENRE_INDEX_PAGE_SIZE + 1, page: 2 });
    expect(filtered).toContain('rel="canonical" href="https://wavefunc.live/browse/genres?q=R%26B&amp;page=2"');
    expect(filtered).toContain('name="robots" content="noindex"');
    expect(filtered).toContain('href="/browse/genres?q=R%26B">Previous page</a>');

    const page1 = renderPublicPage(shell, { kind: "genre", genre: entry, page: 1, events: [station] });
    expect(page1).toContain('href="' + genrePath(entry.slug, 2) + '">Next page</a>');
    expect(page1).toContain('href="' + stationPath + '"');
    expect(page1).toContain('rel="canonical" href="https://wavefunc.live' + genrePath(entry.slug) + '"');

    const page2 = renderPublicPage(shell, { kind: "genre", genre: entry, page: 2, events: [station] });
    expect(page2).toContain('href="' + genrePath(entry.slug) + '">Previous page</a>');
    expect(page2).toContain('href="' + genrePath(entry.slug, 3) + '">Next page</a>');
    expect(page2).toContain('rel="canonical" href="https://wavefunc.live' + genrePath(entry.slug, 2) + '"');
    expect(page2).toContain("– Page 2 | WaveFunc Radio");

    const detail = renderPublicPage(shell, { kind: "station", event: station });
    expect(detail).toContain('href="/genre/rock">Rock</a>');
  });

  test("collections link curators using canonical npub URLs and emit CollectionPage JSON-LD", () => {
    const collection = finalizeEvent({
      kind: 30078,
      created_at: 50,
      tags: [["d", "late-night"], ["l", "wavefunc_user_favourite_list"]],
      content: JSON.stringify({ name: "Late Night Picks", description: "Chill streams" }),
    }, secret);
    const html = renderPublicPage(shell, { kind: "collection", event: collection, stations: [station] });
    expect(html).toContain('href="/profile/' + npubEncode(collection.pubkey) + '"');
    expect(html).not.toContain('href="/profile/' + collection.pubkey + '"');
    expect(html).toContain('"@type":"CollectionPage"');
    expect(html).toContain('"@type":"ItemList"');
  });

  test("profiles use their own display name, bio, picture, ProfilePage JSON-LD, and stable npub URL", () => {
    const event = finalizeEvent({
      kind: 0, created_at: 42, tags: [], content: JSON.stringify({ display_name: "DJ Jane", about: "Records & radio", picture: image }),
    }, secret);
    const html = renderPublicPage(shell, { kind: "profile", pubkey: event.pubkey, event });
    expect(html).toContain('property="og:title" content="DJ Jane | WaveFunc Radio"');
    expect(html).toContain('property="og:description" content="Records &amp; radio"');
    expect(html).toContain('name="twitter:image" content="' + image + '"');
    expect(html).toContain('rel="canonical" href="https://wavefunc.live/profile/' + npubEncode(event.pubkey) + '"');
    expect(html).toContain('"@type":"ProfilePage"');
    expect(html).toContain('"@type":"Person"');
    expect(bootstrap(html).events[0]?.id).toBe(event.id);
  });

  test("invalid image and stream data fall back safely", () => {
    const event = finalizeEvent({
      kind: 31237, created_at: 43, tags: [["d", "unsafe"], ["thumbnail", "javascript:alert(1)"], ["website", "data:text/html,X"]],
      content: JSON.stringify({ streams: "broken", description: {} }),
    }, secret);
    const html = renderPublicPage(shell, { kind: "station", event });
    expect(html).toContain('property="og:image" content="' + fallback + '"');
    expect(html).not.toContain('href="data:');
    expect(html).not.toContain('content="javascript:');
    expect(html).not.toContain("[object Object]");
  });

  test("station whose description merely repeats its name gets an enriched fallback description", () => {
    const thin = finalizeEvent({
      kind: 31237,
      created_at: 44,
      tags: [["d", "thin"], ["name", "Exclusively James Blunt"], ["countryCode", "GB"], ["c", "pop", "genre"], ["l", "en"]],
      content: JSON.stringify({ description: "Exclusively James Blunt", streams: [{ url: "https://stream.example/thin" }] }),
    }, secret);
    const html = renderPublicPage(shell, { kind: "station", event: thin });
    expect(html).toContain('name="description" content="Listen to Exclusively James Blunt (Pop) live internet radio from United Kingdom in English on Nostr via WaveFunc Radio."');
  });

  test("missing or unavailable pages keep their own state and cannot inherit the homepage canonical", () => {
    const previous = renderPublicPage(shell, { kind: "station", event: station });
    for (const kind of ["not-found", "unavailable"] as const) {
      const page: PublicPage = { kind, path: "//untrusted.example/path" };
      const html = renderPublicPage(previous, page);
      expect(html).toContain('name="robots" content="noindex"');
      expect(html).not.toContain('rel="canonical"');
      expect(html).not.toContain('property="og:url"');
      expect(html).not.toContain("untrusted.example");
      expect(html.match(/id="wavefunc-public-data"/g)).toHaveLength(1);
      expect(bootstrap(html)).toEqual({ kind, events: [] });
    }
  });
});
