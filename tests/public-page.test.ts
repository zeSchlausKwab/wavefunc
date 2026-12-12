import { describe, expect, test } from "bun:test";
import { finalizeEvent, verifyEvent } from "nostr-tools/pure";
import { naddrEncode, npubEncode } from "nostr-tools/nip19";
import { genreSlug, genrePath, RECENT_STATION_LIMIT, GENRE_INDEX_PAGE_SIZE } from "../src/lib/genres";
import { parseStationEvent } from "../src/lib/nostr/domain/station";
import {
  describePublicPage,
  isThinStationDescription,
  publicWebUrl,
  resolveStationDescription,
} from "../src/lib/publicPageMetadata";
import { version as packageVersion } from "../package.json";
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
    expect(home).toContain(`"softwareVersion":"${packageVersion}"`);
    expect(home).toContain("https://github.com/zeSchlausKwab/wavefunc");

    const apps = renderPublicPage(shell, { kind: "apps" });
    expect(apps).toContain("Nostr Internet Radio");
    expect(apps).toContain("brew install zeSchlausKwab/tap/wf");
    expect(apps).toContain('href="https://zapstore.dev/apps/live.wavefunc.app"');
    expect(apps).toContain('href="https://github.com/zeSchlausKwab/wavefunc/releases/latest"');
    expect(apps).toContain('name="twitter:image" content="' + fallback + '"');
    expect(apps).toContain('"@type":"SoftwareApplication"');
    expect(apps).toContain(`"softwareVersion":"${packageVersion}"`);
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

  test("thin, tag-only, and short station descriptions are replaced with natural broadcast summaries and stream metadata", () => {
    const brega = finalizeEvent({
      kind: 31237,
      created_at: 45,
      tags: [
        ["d", "som-brega"],
        ["name", "Rádio Som Brega"],
        ["countryCode", "BR"],
        ["c", "brega", "genre"],
        ["c", "musica brasileira", "genre"],
        ["l", "pt"],
      ],
      content: JSON.stringify({
        description: "brega,musica brasileira",
        streams: [{
          url: "https://stream.example/brega.mp3",
          format: "audio/mpeg",
          quality: { bitrate: 128000, codec: "mp3", sampleRate: 44100 },
          primary: true,
        }],
      }),
    }, secret);
    const bregaHtml = renderPublicPage(shell, { kind: "station", event: brega });
    const expectedBregaDesc =
      "Listen to Rádio Som Brega (Brega, Musica brasileira) live internet radio from Brazil in Portuguese — streaming MP3 at 128 kbps on Nostr via WaveFunc Radio.";
    expect(bregaHtml).toContain(`name="description" content="${expectedBregaDesc}"`);
    expect(bregaHtml).toContain(`<p>${expectedBregaDesc}</p>`);
    expect(bregaHtml).toContain("<dt>Stream</dt><dd>MP3 · 128 kbps</dd>");
    expect(resolveStationDescription(parseStationEvent(brega))).toBe(expectedBregaDesc);

    // 1-word genre tag description with bitrate === 0 still shows codec in summary and <dl>
    const latin = finalizeEvent({
      kind: 31237,
      created_at: 46,
      tags: [
        ["d", "hi-online-latin"],
        ["name", "Hi On Line Radio - Latin"],
        ["countryCode", "NL"],
        ["c", "latin", "genre"],
      ],
      content: JSON.stringify({
        description: "latin",
        streams: [{
          url: "https://stream.example/latin.mp3",
          format: "audio/mpeg",
          quality: { bitrate: 0, codec: "mp3", sampleRate: 44100 },
          primary: true,
        }],
      }),
    }, secret);
    const latinHtml = renderPublicPage(shell, { kind: "station", event: latin });
    const expectedLatinDesc =
      "Listen to Hi On Line Radio - Latin (Latin) live internet radio from Netherlands — streaming in MP3 on Nostr via WaveFunc Radio.";
    expect(latinHtml).toContain(`name="description" content="${expectedLatinDesc}"`);
    expect(latinHtml).toContain(`<p>${expectedLatinDesc}</p>`);
    expect(latinHtml).toContain("<dt>Stream</dt><dd>MP3</dd>");
    expect(latinHtml).not.toContain("0 kbps");

    // Long (>30 chars, >=4 words) comma- and semicolon-separated genre tag dumps + literal "null" thumbnail
    const almanaque = finalizeEvent({
      kind: 31237,
      created_at: 47,
      tags: [
        ["d", "almanaque"],
        ["name", "Rádio Almanaque"],
        ["thumbnail", "null"],
        ["countryCode", "BR"],
        ["c", "contemporâneo", "genre"],
        ["c", "adulto contemporaneo", "genre"],
        ["c", "mpb", "genre"],
        ["c", "flashback", "genre"],
        ["c", "pop rock", "genre"],
      ],
      content: JSON.stringify({
        description: "contemporâneo, adulto contemporaneo, mpb, flashback, pop rock",
        streams: [{
          url: "https://stream.example/almanaque.m3u8",
          format: "application/x-mpegURL",
          quality: { bitrate: 64, codec: "aac", sampleRate: 44100 },
          primary: true,
        }],
      }),
    }, secret);
    const almanaqueHtml = renderPublicPage(shell, { kind: "station", event: almanaque });
    expect(almanaqueHtml).toContain("Listen to Rádio Almanaque (Contemporâneo, Adulto contemporaneo, Mpb) live internet radio from Brazil — streaming HLS (AAC) at 64 kbps on Nostr via WaveFunc Radio.");
    expect(almanaqueHtml).toContain("<dt>Stream</dt><dd>HLS (AAC) · 64 kbps</dd>");
    expect(almanaqueHtml).toContain('property="og:image" content="' + fallback + '"');
    expect(publicWebUrl("null")).toBeUndefined();

    // Unit checks on thin-description classifier edge cases
    expect(isThinStationDescription("", "Any Radio", [])).toBe(true);
    expect(isThinStationDescription("Short radio tag", "Any Radio", [])).toBe(true);
    expect(isThinStationDescription("Long Station Name Repeating Exact Words Here", "Long Station Name Repeating Exact Words Here", [])).toBe(true);
    expect(isThinStationDescription("rock; alternative; indie rock; post-punk; classic rock", "Indie FM", ["rock", "alternative", "indie rock", "post-punk", "classic rock"])).toBe(true);
    expect(isThinStationDescription("24/7 independent community radio broadcasting jazz and soul from Portland.", "KMHD", ["jazz", "soul"])).toBe(false);

    // Bare station with no genres, country, languages, or stream codec omits empty <dl></dl>
    const bare = finalizeEvent({
      kind: 31237,
      created_at: 48,
      tags: [["d", "bare"], ["name", "Bare Signal Radio"]],
      content: JSON.stringify({ description: "Bare Signal Radio", streams: [{ url: "https://stream.example/bare" }] }),
    }, secret);
    const bareHtml = renderPublicPage(shell, { kind: "station", event: bare });
    expect(bareHtml).not.toContain("<dl></dl>");
    expect(bareHtml).toContain("Listen to Bare Signal Radio live internet radio on Nostr via WaveFunc Radio.");
  });

  test("non-indexable genre and language links emit rel=nofollow and stay out of JSON-LD breadcrumbs and lists", () => {
    const mixed = finalizeEvent({
      kind: 31237,
      created_at: 49,
      tags: [
        ["d", "mixed-tags"],
        ["name", "Mixed Tag FM"],
        ["countryCode", "DE"],
        ["c", "laut.fm", "genre"],
        ["c", "brega", "genre"],
        ["c", "rock", "genre"],
        ["l", "en"],
        ["l", "ja"],
      ],
      content: JSON.stringify({
        description: "Independent music broadcast from Berlin featuring rock and underground sessions.",
        streams: [{ url: "https://stream.example/mixed", format: "audio/ogg", quality: { codec: "unknown", bitrate: 192000, sampleRate: 44100 } }],
      }),
    }, secret);
    const html = renderPublicPage(shell, {
      kind: "station",
      event: mixed,
      genreCounts: { "laut~2efm": 120, brega: 2, rock: 500 },
      languageCounts: { en: 200, ja: 1 },
    });
    expect(html).toContain('<a href="/genre/laut~2efm" rel="nofollow">Laut.fm</a>');
    expect(html).toContain('<a href="/genre/brega" rel="nofollow">Brega</a>');
    expect(html).toContain('<a href="/genre/rock">Rock</a>');
    expect(html).toContain('<a href="/language/en">English</a>');
    expect(html).toContain('<a href="/language/ja" rel="nofollow">Japanese</a>');
    expect(html).toContain("<dt>Stream</dt><dd>OGG · 192 kbps</dd>");
    // BreadcrumbList skips noise (laut.fm) and thin (brega) genres, picking indexable Rock
    expect(html).toContain('"item":"https://wavefunc.live/genre/rock"');
    expect(html).not.toContain('"item":"https://wavefunc.live/genre/laut~2efm"');
    expect(html).not.toContain('"item":"https://wavefunc.live/genre/brega"');
    // Bootstrap payload preserves counts for client hydration
    const dataMatch = html.match(/<script type="application\/json" id="wavefunc-public-data" data-kind="station">([^<]*)<\/script>/);
    const parsedBootstrap = JSON.parse(dataMatch![1]!) as { genreCounts?: Record<string, number>; languageCounts?: Record<string, number> };
    expect(parsedBootstrap.genreCounts).toEqual({ "laut~2efm": 120, brega: 2, rock: 500 });
    expect(parsedBootstrap.languageCounts).toEqual({ en: 200, ja: 1 });

    // When all genres are non-indexable, BreadcrumbList falls back to Country
    const onlyThinGenres = renderPublicPage(shell, {
      kind: "station",
      event: mixed,
      genreCounts: { "laut~2efm": 120, brega: 2, rock: 1 },
    });
    expect(onlyThinGenres).toContain('<a href="/genre/rock" rel="nofollow">Rock</a>');
    expect(onlyThinGenres).toContain('"item":"https://wavefunc.live/country/de"');
    expect(onlyThinGenres).not.toContain('"item":"https://wavefunc.live/genre/rock"');

    // Even without genreCounts (e.g. cold directory), noise labels still get rel="nofollow"
    const noCounts = renderPublicPage(shell, { kind: "station", event: mixed });
    expect(noCounts).toContain('<a href="/genre/laut~2efm" rel="nofollow">Laut.fm</a>');
    expect(noCounts).toContain('<a href="/genre/rock">Rock</a>');

    // /browse/genres and /browse/languages add rel="nofollow" on non-indexable items and omit them from ItemList JSON-LD
    const browseGenres = renderPublicPage(shell, {
      kind: "genres",
      genres: [
        { slug: "rock", name: "Rock", count: 500 },
        { slug: "obscure", name: "Obscure", count: 2 },
        { slug: "100~2e1-fm", name: "100.1 FM", count: 42 },
      ],
      page: 1,
      query: "",
      total: 3,
    });
    expect(browseGenres).toContain('<a href="/genre/rock">Rock</a>');
    expect(browseGenres).toContain('<a href="/genre/obscure" rel="nofollow">Obscure</a>');
    expect(browseGenres).toContain('<a href="/genre/100~2e1-fm" rel="nofollow">100.1 FM</a>');
    expect(browseGenres).toContain('"url":"https://wavefunc.live/genre/rock"');
    expect(browseGenres).not.toContain('"url":"https://wavefunc.live/genre/obscure"');
    expect(browseGenres).not.toContain('"url":"https://wavefunc.live/genre/100~2e1-fm"');

    const browseLanguages = renderPublicPage(shell, {
      kind: "languages",
      languages: [
        { slug: "en", name: "English", count: 100 },
        { slug: "ja", name: "Japanese", count: 1 },
      ],
      page: 1,
      query: "",
      total: 2,
    });
    expect(browseLanguages).toContain('<a href="/language/en">English</a>');
    expect(browseLanguages).toContain('<a href="/language/ja" rel="nofollow">Japanese</a>');
    expect(browseLanguages).toContain('"url":"https://wavefunc.live/language/en"');
    expect(browseLanguages).not.toContain('"url":"https://wavefunc.live/language/ja"');
  });

  test("PUBLIC_SITEMAP_MIN_GENRE_STATIONS keeps page indexability in sync with sitemap thresholds", () => {
    const previous = process.env.PUBLIC_SITEMAP_MIN_GENRE_STATIONS;
    process.env.PUBLIC_SITEMAP_MIN_GENRE_STATIONS = "1";
    try {
      const singleGenre = describePublicPage({
        kind: "genre",
        genre: { slug: "brega", name: "Brega", count: 1 },
        page: 1,
        events: [station],
      });
      expect(singleGenre.indexable).toBe(true);

      const noiseGenre = describePublicPage({
        kind: "genre",
        genre: { slug: "100~2e1-fm", name: "100.1 FM", count: 42 },
        page: 1,
        events: [station],
      });
      expect(noiseGenre.indexable).toBe(false);

      const singleLang = describePublicPage({
        kind: "language",
        language: { slug: "ja", name: "Japanese", count: 1 },
        page: 1,
        events: [station],
      });
      expect(singleLang.indexable).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.PUBLIC_SITEMAP_MIN_GENRE_STATIONS;
      else process.env.PUBLIC_SITEMAP_MIN_GENRE_STATIONS = previous;
    }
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
