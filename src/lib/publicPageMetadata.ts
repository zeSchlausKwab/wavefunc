import type { NostrEvent } from "applesauce-core/helpers/event";
import { naddrEncode, npubEncode } from "nostr-tools/nip19";
import { parseJsonContent } from "./nostr/domain/shared";
import { parseStationEvent, type ParsedStation } from "./nostr/domain/station";
import { parseFavoritesListEvent } from "./nostr/domain/favorites-list";
import { genrePath, genreSlug, genresPath, isIndexableGenre, isNoiseGenreLabel, stationGenres, type GenreEntry } from "./genres";
import {
  countriesPath,
  countryDisplayName,
  countryPath,
  formatStationLocation,
  isIndexableCountry,
  isIndexableLanguage,
  isNoiseLanguageLabel,
  languagePath,
  languagesPath,
  normalizeCountryCode,
  stationLanguages,
  type CountryEntry,
  type LanguageEntry,
} from "./taxonomy";
import type { StationTrackHistoryItem } from "./server/stationTrackHistory";
import { version as APP_VERSION } from "../../package.json";

const SITE = "https://wavefunc.live";
const DEFAULT_IMAGE = SITE + "/images/og-image.png";
const DEFAULT_IMAGE_WIDTH = "1873";
const DEFAULT_IMAGE_HEIGHT = "981";
const GITHUB_REPO_URL = "https://github.com/zeSchlausKwab/wavefunc";
const ZAPSTORE_URL = "https://zapstore.dev/apps/live.wavefunc.app";
const HEX_PUBKEY_RE = /^[0-9a-f]{64}$/i;

export type PublicPage =
  | { kind: "home"; stations?: NostrEvent[]; countries?: CountryEntry[]; languages?: LanguageEntry[] }
  | { kind: "apps" }
  | {
      kind: "station";
      event: NostrEvent;
      tracks?: StationTrackHistoryItem[];
      relatedStations?: NostrEvent[];
      genreCounts?: Record<string, number>;
      languageCounts?: Record<string, number>;
    }
  | { kind: "collection"; event: NostrEvent; stations: NostrEvent[] }
  | { kind: "genres"; genres: GenreEntry[]; page: number; query: string; total: number }
  | { kind: "genre"; genre: GenreEntry; page: number; events: NostrEvent[] }
  | { kind: "countries"; countries: CountryEntry[]; page: number; query: string; total: number }
  | { kind: "country"; country: CountryEntry; page: number; events: NostrEvent[] }
  | { kind: "languages"; languages: LanguageEntry[]; page: number; query: string; total: number }
  | { kind: "language"; language: LanguageEntry; page: number; events: NostrEvent[] }
  | { kind: "profile"; pubkey: string; event?: NostrEvent }
  | { kind: "unavailable" | "not-found"; path: string };

interface PublicPageMetadata {
  heading: string;
  title: string;
  description: string;
  image: string;
  canonical?: string;
  indexable: boolean;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Public event fields may contain arbitrary URLs. Only link to web resources. */
export function publicWebUrl(value: unknown): string | undefined {
  const href = text(value);
  if (!href) return;
  try {
    const url = href.startsWith("/") ? new URL(href, SITE) : new URL(href);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url.href;
  } catch {
    // A malformed optional link doesn't invalidate a signed station or profile.
  }
}

/** Relay hints can vary between shares of one addressable event. Keep one permalink. */
export function publicEventPointer(event: NostrEvent): string {
  const identifier = event.tags.find(tag => tag[0] === "d")?.[1] ?? "";
  return naddrEncode({ kind: event.kind, pubkey: event.pubkey, identifier });
}

export { publicEventPointer as publicStationPointer };

export function publicStationPath(event: NostrEvent): string {
  return "/station/" + publicEventPointer(event);
}

export function publicCollectionPath(event: NostrEvent): string {
  return "/collection/" + publicEventPointer(event);
}

/** Canonical profile route param: encode 64-char hex pubkeys as npub1... */
export function publicProfileParam(pubkey: string): string {
  const clean = text(pubkey);
  if (HEX_PUBKEY_RE.test(clean)) return npubEncode(clean.toLowerCase());
  return clean;
}

export function publicProfilePath(pubkey: string): string {
  return "/profile/" + publicProfileParam(pubkey);
}

function metadata(heading: string, title: string, description: string, path?: string, image?: string): PublicPageMetadata {
  return { heading, title, description, image: image ?? DEFAULT_IMAGE, canonical: path ? SITE + path : undefined, indexable: !!path };
}

export const genericPageMetadata = metadata(
  "WaveFunc Radio",
  "WaveFunc Radio | Nostr Internet Radio Directory & Live Player",
  "Stream 40,000+ live internet radio stations on Nostr. Sync favorites, saved songs, comments, and zaps across web, terminal (wf), desktop, and Android.",
);

function buildStationTitle(name: string, primaryGenre?: string, countryName?: string): string {
  const suffix = " | WaveFunc Radio";
  if (name.length > 42) return name + suffix;
  const qualifiers: string[] = [];
  if (primaryGenre && !name.toLowerCase().includes(primaryGenre.toLowerCase())) {
    qualifiers.push(`${primaryGenre} Radio`);
  }
  if (countryName && !name.toLowerCase().includes(countryName.toLowerCase())) {
    qualifiers.push(countryName);
  }
  if (!qualifiers.length) return name + suffix;
  const candidate = `${name} – ${qualifiers.join(", ")}${suffix}`;
  if (candidate.length <= 78) return candidate;
  const single = `${name} – ${qualifiers[0]}${suffix}`;
  return single.length <= 78 ? single : name + suffix;
}

export interface StationStreamInfo {
  url?: string;
  codec?: string;
  bitrateKbps?: number;
  summary?: string;
}

function normalizeBitrateKbps(bitrate: unknown): number | undefined {
  if (typeof bitrate !== "number" || !Number.isFinite(bitrate) || bitrate <= 0) return undefined;
  const kbps = bitrate >= 4000 ? Math.round(bitrate / 1000) : Math.round(bitrate);
  return kbps > 0 ? kbps : undefined;
}

function formatStreamCodec(stream: { format?: unknown; quality?: { codec?: unknown } } | undefined): string | undefined {
  if (!stream) return undefined;
  const rawCodec = text(stream.quality?.codec);
  const rawFormat = text(stream.format);
  const formatLower = rawFormat.toLowerCase();
  const isHls = formatLower.includes("mpegurl") || formatLower === "hls";
  if (rawCodec && rawCodec.toLowerCase() !== "unknown") {
    const upper = rawCodec.toUpperCase();
    return isHls && upper !== "HLS" ? `HLS (${upper})` : upper;
  }
  if (!rawFormat) return undefined;
  if (isHls) return "HLS";
  if (formatLower === "audio/mpeg" || formatLower === "audio/mp3") return "MP3";
  if (formatLower === "audio/aacp") return "AAC+";
  if (formatLower === "audio/aac" || formatLower === "audio/mp4") return "AAC";
  if (formatLower === "audio/ogg" || formatLower === "application/ogg") return "OGG";
  if (formatLower === "audio/opus") return "OPUS";
  if (formatLower === "audio/flac") return "FLAC";
  if (formatLower === "audio/wav" || formatLower === "audio/x-wav") return "WAV";
  const subtype = rawFormat.split("/").pop()?.trim();
  if (!subtype || subtype.toLowerCase() === "unknown" || subtype.toLowerCase() === "octet-stream") return undefined;
  return subtype.toUpperCase();
}

export function primaryStationStreamInfo(streams: unknown): StationStreamInfo | undefined {
  if (!Array.isArray(streams)) return undefined;
  const playable = streams
    .filter((s): s is { url?: unknown; format?: unknown; primary?: unknown; quality?: { bitrate?: unknown; codec?: unknown } } =>
      Boolean(s && typeof s === "object"),
    )
    .map((stream) => {
      const url = publicWebUrl(stream.url);
      if (!url) return undefined;
      const codec = formatStreamCodec(stream);
      const bitrateKbps = normalizeBitrateKbps(stream.quality?.bitrate);
      const summary = [codec, bitrateKbps ? `${bitrateKbps} kbps` : undefined].filter(Boolean).join(" · ") || undefined;
      return { primary: Boolean(stream.primary), url, codec, bitrateKbps, summary };
    })
    .filter((s): s is NonNullable<typeof s> => Boolean(s));
  if (!playable.length) return undefined;
  const chosen =
    playable.find((s) => s.primary) ??
    [...playable].sort((a, b) => (b.bitrateKbps ?? 0) - (a.bitrateKbps ?? 0))[0]!;
  const withMeta = chosen.summary ? chosen : playable.find((s) => s.summary) ?? chosen;
  return {
    url: chosen.url,
    codec: withMeta.codec,
    bitrateKbps: withMeta.bitrateKbps,
    summary: withMeta.summary,
  };
}

function normalizeComparableText(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLowerCase().normalize("NFC");
}

function stripTrailingPunctuation(value: string): string {
  return value.replace(/[\s.!?,;:\-–—]+$/u, "");
}

export function isThinStationDescription(
  rawDescription: string,
  name: string,
  genres: string[] = [],
): boolean {
  const clean = rawDescription.trim().replace(/\s+/gu, " ");
  if (!clean) return true;

  const normalizedDesc = normalizeComparableText(clean);
  const normalizedName = normalizeComparableText(name);
  if (
    normalizedName &&
    (normalizedDesc === normalizedName ||
      stripTrailingPunctuation(normalizedDesc) === stripTrailingPunctuation(normalizedName))
  ) {
    return true;
  }

  if (clean.length < 30) return true;

  const words = clean.split(/\s+/u).filter(Boolean);
  const hasCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(clean);
  if (!hasCjk && words.length < 4) return true;

  if (genres.length > 0) {
    const genreTokens = new Set<string>();
    for (const genre of genres) {
      const norm = normalizeComparableText(genre);
      if (norm) genreTokens.add(norm);
      const slug = genreSlug(genre);
      if (slug) genreTokens.add(slug);
    }
    const segments = clean
      .split(/[,;]+/u)
      .map((segment) => segment.trim())
      .filter(Boolean);
    if (segments.length > 0) {
      let matched = 0;
      let allTagLike = true;
      for (const segment of segments) {
        const norm = normalizeComparableText(segment);
        const slug = genreSlug(segment);
        if (genreTokens.has(norm) || (slug && genreTokens.has(slug))) {
          matched++;
        } else {
          const segWords = segment.split(/\s+/u).filter(Boolean);
          if (segWords.length > 3 || /[.!?]/.test(segment)) {
            allTagLike = false;
          }
        }
      }
      if (matched === segments.length) return true;
      if (segments.length >= 2 && allTagLike && matched / segments.length >= 0.7) return true;
    }
  }

  return false;
}

export function isStationGenreLinkIndexable(
  genre: Pick<GenreEntry, "slug" | "name">,
  genreCounts?: Record<string, number>,
): boolean {
  if (isNoiseGenreLabel(genre.name)) return false;
  if (!genreCounts) return true;
  const count = Object.hasOwn(genreCounts, genre.slug) ? genreCounts[genre.slug]! : 0;
  return isIndexableGenre({ name: genre.name, count });
}

export function isStationLanguageLinkIndexable(
  language: Pick<LanguageEntry, "slug" | "name">,
  languageCounts?: Record<string, number>,
): boolean {
  if (isNoiseLanguageLabel(language.name)) return false;
  if (!languageCounts) return true;
  const count = Object.hasOwn(languageCounts, language.slug) ? languageCounts[language.slug]! : 0;
  return isIndexableLanguage({ slug: language.slug, name: language.name, count });
}

function buildStationFallbackDescription(
  name: string,
  genres: string[],
  locationText: string,
  languages: string[],
  streamInfo?: StationStreamInfo,
): string {
  const detail = genres.length ? ` (${genres.slice(0, 3).join(", ")})` : "";
  const origin = locationText ? ` from ${locationText}` : "";
  const lang = languages.length ? ` in ${languages.slice(0, 2).join(" & ")}` : "";
  let streamPhrase = "";
  if (streamInfo?.codec && streamInfo?.bitrateKbps) {
    streamPhrase = ` — streaming ${streamInfo.codec} at ${streamInfo.bitrateKbps} kbps`;
  } else if (streamInfo?.codec) {
    streamPhrase = ` — streaming in ${streamInfo.codec}`;
  } else if (streamInfo?.bitrateKbps) {
    streamPhrase = ` — streaming at ${streamInfo.bitrateKbps} kbps`;
  }
  return `Listen to ${name}${detail} live internet radio${origin}${lang}${streamPhrase} on Nostr via WaveFunc Radio.`;
}

export function resolveStationDescription(station: Pick<ParsedStation, "name" | "description" | "genres" | "languages" | "location" | "countryCode" | "streams">): string {
  const name = text(station.name) || "Radio station";
  const genres = stationGenres(station.genres);
  const meaningfulGenres = genres.filter((g) => !isNoiseGenreLabel(g.name));
  const languages = stationLanguages(station.languages);
  const locationText = formatStationLocation(station.location, station.countryCode);
  const rawDescription = text(station.description);
  if (!isThinStationDescription(rawDescription, name, station.genres)) {
    return rawDescription;
  }
  return buildStationFallbackDescription(
    name,
    meaningfulGenres.map((g) => g.name),
    locationText,
    languages.map((l) => l.name),
    primaryStationStreamInfo(station.streams),
  );
}

export function describePublicPage(page: PublicPage): PublicPageMetadata {
  switch (page.kind) {
    case "home":
      return metadata(
        "WaveFunc Radio",
        "WaveFunc Radio | Nostr Internet Radio Directory & Live Player",
        "Stream 40,000+ live internet radio stations on Nostr. Sync favorites, saved songs, comments, and zaps across web, terminal (wf), desktop, and Android.",
        "/",
      );
    case "apps":
      return metadata(
        "WaveFunc apps",
        "Download WaveFunc | Nostr Internet Radio for Terminal, Desktop & Android",
        "Install WaveFunc Nostr internet radio for Terminal (wf), Android, macOS, Windows, and Linux — sync favorites and back up Crate songs across devices.",
        "/apps",
      );
    case "genres": {
      const name = page.query ? `Radio genres matching “${page.query}”` : "Browse radio stations by genre";
      const title = name + (page.page === 1 ? "" : " – Page " + page.page) + " | WaveFunc Radio";
      return {
        ...metadata(
          "Radio genres",
          title,
          "Browse internet radio genres on Nostr — filter 40,000+ live stations by genre and listen instantly on WaveFunc Radio.",
          genresPath(page.page, page.query),
        ),
        indexable: !page.query,
      };
    }
    case "genre": {
      const heading = page.genre.name + " radio stations";
      const count = page.genre.count;
      const pageSuffix = page.page === 1 ? "" : " – Page " + page.page;
      const description = page.page === 1
        ? `Listen to ${page.genre.name} internet radio stations live on Nostr — browse ${count.toLocaleString()} ${page.genre.name} radio ${count === 1 ? "station" : "stations"} on WaveFunc Radio.`
        : `Page ${page.page} of ${page.genre.name} internet radio stations on Nostr — browse ${count.toLocaleString()} live ${page.genre.name} stations on WaveFunc Radio.`;
      return {
        ...metadata(heading, heading + pageSuffix + " | WaveFunc Radio", description, genrePath(page.genre.slug, page.page)),
        indexable: isIndexableGenre(page.genre),
      };
    }
    case "countries": {
      const name = page.query ? `Radio regions matching “${page.query}”` : "Browse radio stations by country";
      const title = name + (page.page === 1 ? "" : " – Page " + page.page) + " | WaveFunc Radio";
      return {
        ...metadata(
          "Radio stations by country",
          title,
          "Explore live internet radio stations by country on Nostr — listen to broadcasts from around the world on WaveFunc Radio.",
          countriesPath(page.page, page.query),
        ),
        indexable: !page.query,
      };
    }
    case "country": {
      const heading = page.country.name + " radio stations";
      const count = page.country.count;
      const pageSuffix = page.page === 1 ? "" : " – Page " + page.page;
      const description = page.page === 1
        ? `Listen to live internet radio stations from ${page.country.name} on Nostr — browse ${count.toLocaleString()} ${page.country.name} radio ${count === 1 ? "station" : "stations"} on WaveFunc Radio.`
        : `Page ${page.page} of live internet radio stations from ${page.country.name} on Nostr — browse ${count.toLocaleString()} stations on WaveFunc Radio.`;
      return {
        ...metadata(heading, heading + pageSuffix + " | WaveFunc Radio", description, countryPath(page.country.code, page.page)),
        indexable: isIndexableCountry(page.country),
      };
    }
    case "languages": {
      const name = page.query ? `Radio languages matching “${page.query}”` : "Browse radio stations by language";
      const title = name + (page.page === 1 ? "" : " – Page " + page.page) + " | WaveFunc Radio";
      return {
        ...metadata(
          "Radio stations by language",
          title,
          "Browse live internet radio stations by broadcast language on Nostr — stream international radio on WaveFunc Radio.",
          languagesPath(page.page, page.query),
        ),
        indexable: !page.query,
      };
    }
    case "language": {
      const heading = page.language.name + " radio stations";
      const count = page.language.count;
      const pageSuffix = page.page === 1 ? "" : " – Page " + page.page;
      const description = page.page === 1
        ? `Listen to ${page.language.name}-language internet radio stations live on Nostr — browse ${count.toLocaleString()} ${page.language.name} radio ${count === 1 ? "station" : "stations"} on WaveFunc Radio.`
        : `Page ${page.page} of ${page.language.name}-language internet radio stations on Nostr — browse ${count.toLocaleString()} stations on WaveFunc Radio.`;
      return {
        ...metadata(heading, heading + pageSuffix + " | WaveFunc Radio", description, languagePath(page.language.slug, page.page)),
        indexable: isIndexableLanguage(page.language),
      };
    }
    case "station": {
      const station = parseStationEvent(page.event);
      const name = text(station.name) || "Radio station";
      const genres = stationGenres(station.genres);
      const meaningfulGenres = genres.filter((g) => !isNoiseGenreLabel(g.name));
      const code = normalizeCountryCode(station.countryCode);
      const countryName = code ? countryDisplayName(code) : "";
      const title = buildStationTitle(name, meaningfulGenres[0]?.name, countryName);
      const description = resolveStationDescription(station);
      return metadata(name, title, description, publicStationPath(page.event), publicWebUrl(station.thumbnail));
    }
    case "collection": {
      const list = parseFavoritesListEvent(page.event);
      const name = text(list.name) || "Station collection";
      return metadata(name, name + " | WaveFunc Radio", text(list.description) || `Listen to the Nostr internet radio stations in ${name} on WaveFunc Radio.`, publicCollectionPath(page.event), publicWebUrl(list.banner) || publicWebUrl(list.image));
    }
    case "profile": {
      const profile = page.event ? parseJsonContent<Record<string, unknown>>(page.event.content) : undefined;
      const npub = npubEncode(page.pubkey);
      const name = text(profile?.display_name) || text(profile?.displayName) || text(profile?.name) || `${npub.slice(0, 12)}…${npub.slice(-4)}`;
      return metadata(name, name + " | WaveFunc Radio", text(profile?.about) || `View the Nostr profile for ${name} on WaveFunc Radio.`, "/profile/" + npub, publicWebUrl(profile?.picture) || publicWebUrl(profile?.image));
    }
    case "unavailable":
      return metadata("Radio directory temporarily unavailable", "Temporarily unavailable | WaveFunc Radio", "The radio directory could not load this page. Please try again shortly.");
    case "not-found":
      return metadata("Page not found", "Page not found | WaveFunc Radio", "This page could not be found in the radio directory.");
  }
}

function breadcrumbList(items: Array<{ name: string; url: string }>) {
  return {
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: item.name,
      item: item.url,
    })),
  };
}

function stationItemList(events: NostrEvent[]) {
  return {
    "@type": "ItemList",
    numberOfItems: events.length,
    itemListElement: events.slice(0, 20).map((event, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: text(parseStationEvent(event).name) || "Radio station",
      url: SITE + publicStationPath(event),
    })),
  };
}

export function getPublicStructuredData(page: PublicPage): Record<string, unknown> | undefined {
  const meta = describePublicPage(page);
  switch (page.kind) {
    case "home":
      return {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "WebSite",
            name: "WaveFunc Radio",
            alternateName: "WaveFunc",
            url: SITE + "/",
            description: meta.description,
            potentialAction: {
              "@type": "SearchAction",
              target: SITE + "/?search={search_term_string}",
              "query-input": "required name=search_term_string",
            },
          },
          {
            "@type": "SoftwareApplication",
            name: "WaveFunc Radio",
            softwareVersion: APP_VERSION,
            applicationCategory: "MultimediaApplication",
            operatingSystem: "Web, macOS, Linux, Windows, Android",
            url: SITE + "/",
            downloadUrl: SITE + "/apps",
            image: DEFAULT_IMAGE,
            description: meta.description,
            isAccessibleForFree: true,
            license: "https://opensource.org/licenses/MIT",
            offers: {
              "@type": "Offer",
              price: "0",
              priceCurrency: "USD",
            },
            sameAs: [GITHUB_REPO_URL, ZAPSTORE_URL],
          },
        ],
      };
    case "apps":
      return {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "SoftwareApplication",
            name: "WaveFunc Radio",
            alternateName: "wf",
            softwareVersion: APP_VERSION,
            applicationCategory: "MultimediaApplication",
            operatingSystem: "macOS, Linux, Windows, Android, Web",
            url: SITE + "/apps",
            downloadUrl: SITE + "/apps",
            image: DEFAULT_IMAGE,
            description: meta.description,
            isAccessibleForFree: true,
            license: "https://opensource.org/licenses/MIT",
            offers: {
              "@type": "Offer",
              price: "0",
              priceCurrency: "USD",
            },
            sameAs: [GITHUB_REPO_URL, ZAPSTORE_URL],
          },
          breadcrumbList([
            { name: "WaveFunc Radio", url: SITE + "/" },
            { name: "WaveFunc apps", url: SITE + "/apps" },
          ]),
        ],
      };
    case "station": {
      const station = parseStationEvent(page.event);
      const name = text(station.name) || "Radio station";
      const website = publicWebUrl(station.website);
      const image = publicWebUrl(station.thumbnail);
      const genres = stationGenres(station.genres);
      const meaningfulGenres = genres.filter((g) => !isNoiseGenreLabel(g.name));
      const languages = stationLanguages(station.languages);
      const code = normalizeCountryCode(station.countryCode);
      const countryName = code ? countryDisplayName(code) : "";
      const radioStation: Record<string, unknown> = {
        "@type": "RadioStation",
        name,
        url: meta.canonical,
        description: meta.description,
      };
      if (image) radioStation.image = image;
      if (website) radioStation.sameAs = website;
      if (meaningfulGenres.length) radioStation.genre = meaningfulGenres.map((g) => g.name);
      if (languages.length) radioStation.inLanguage = languages.map((l) => l.name);
      if (countryName) radioStation.areaServed = { "@type": "Country", name: countryName };

      const crumbs: Array<{ name: string; url: string }> = [
        { name: "WaveFunc Radio", url: SITE + "/" },
      ];
      const primaryBreadcrumbGenre = genres.find((g) => isStationGenreLinkIndexable(g, page.genreCounts));
      if (primaryBreadcrumbGenre) {
        crumbs.push({ name: "Genres", url: SITE + "/browse/genres" });
        crumbs.push({ name: primaryBreadcrumbGenre.name, url: SITE + genrePath(primaryBreadcrumbGenre.slug) });
      } else if (code && countryName) {
        crumbs.push({ name: "Countries", url: SITE + "/browse/countries" });
        crumbs.push({ name: countryName, url: SITE + countryPath(code) });
      }
      if (meta.canonical) crumbs.push({ name, url: meta.canonical });

      return {
        "@context": "https://schema.org",
        "@graph": [radioStation, breadcrumbList(crumbs)],
      };
    }
    case "genres": {
      if (!meta.indexable || !meta.canonical) return undefined;
      const indexableGenres = page.genres.filter((genre) => isIndexableGenre(genre));
      return {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "CollectionPage",
            name: meta.heading,
            url: meta.canonical,
            description: meta.description,
            mainEntity: {
              "@type": "ItemList",
              numberOfItems: page.total,
              itemListElement: indexableGenres.slice(0, 20).map((genre, index) => ({
                "@type": "ListItem",
                position: index + 1,
                name: genre.name,
                url: SITE + genrePath(genre.slug),
              })),
            },
          },
          breadcrumbList([
            { name: "WaveFunc Radio", url: SITE + "/" },
            { name: "Radio genres", url: SITE + "/browse/genres" },
          ]),
        ],
      };
    }
    case "genre":
      if (!meta.indexable || !meta.canonical) return undefined;
      return {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "CollectionPage",
            name: meta.heading,
            url: meta.canonical,
            description: meta.description,
            mainEntity: stationItemList(page.events),
          },
          breadcrumbList([
            { name: "WaveFunc Radio", url: SITE + "/" },
            { name: "Radio genres", url: SITE + "/browse/genres" },
            { name: page.genre.name, url: meta.canonical },
          ]),
        ],
      };
    case "countries":
      if (!meta.indexable || !meta.canonical) return undefined;
      return {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "CollectionPage",
            name: meta.heading,
            url: meta.canonical,
            description: meta.description,
            mainEntity: {
              "@type": "ItemList",
              numberOfItems: page.total,
              itemListElement: page.countries.slice(0, 20).map((country, index) => ({
                "@type": "ListItem",
                position: index + 1,
                name: country.name,
                url: SITE + countryPath(country.code),
              })),
            },
          },
          breadcrumbList([
            { name: "WaveFunc Radio", url: SITE + "/" },
            { name: "Countries", url: SITE + "/browse/countries" },
          ]),
        ],
      };
    case "country":
      if (!meta.indexable || !meta.canonical) return undefined;
      return {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "CollectionPage",
            name: meta.heading,
            url: meta.canonical,
            description: meta.description,
            mainEntity: stationItemList(page.events),
          },
          breadcrumbList([
            { name: "WaveFunc Radio", url: SITE + "/" },
            { name: "Countries", url: SITE + "/browse/countries" },
            { name: page.country.name, url: meta.canonical },
          ]),
        ],
      };
    case "languages": {
      if (!meta.indexable || !meta.canonical) return undefined;
      const indexableLanguages = page.languages.filter((language) => isIndexableLanguage(language));
      return {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "CollectionPage",
            name: meta.heading,
            url: meta.canonical,
            description: meta.description,
            mainEntity: {
              "@type": "ItemList",
              numberOfItems: page.total,
              itemListElement: indexableLanguages.slice(0, 20).map((language, index) => ({
                "@type": "ListItem",
                position: index + 1,
                name: language.name,
                url: SITE + languagePath(language.slug),
              })),
            },
          },
          breadcrumbList([
            { name: "WaveFunc Radio", url: SITE + "/" },
            { name: "Languages", url: SITE + "/browse/languages" },
          ]),
        ],
      };
    }
    case "language":
      if (!meta.indexable || !meta.canonical) return undefined;
      return {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "CollectionPage",
            name: meta.heading,
            url: meta.canonical,
            description: meta.description,
            mainEntity: stationItemList(page.events),
          },
          breadcrumbList([
            { name: "WaveFunc Radio", url: SITE + "/" },
            { name: "Languages", url: SITE + "/browse/languages" },
            { name: page.language.name, url: meta.canonical },
          ]),
        ],
      };
    case "collection":
      if (!meta.canonical) return undefined;
      return {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "CollectionPage",
            name: meta.heading,
            url: meta.canonical,
            description: meta.description,
            mainEntity: stationItemList(page.stations),
          },
          breadcrumbList([
            { name: "WaveFunc Radio", url: SITE + "/" },
            { name: meta.heading, url: meta.canonical },
          ]),
        ],
      };
    case "profile": {
      if (!meta.canonical) return undefined;
      const profile = page.event ? parseJsonContent<Record<string, unknown>>(page.event.content) : undefined;
      const website = publicWebUrl(profile?.website);
      const image = publicWebUrl(profile?.picture) || publicWebUrl(profile?.image);
      const person: Record<string, unknown> = {
        "@type": "Person",
        name: meta.heading,
        url: meta.canonical,
        description: meta.description,
      };
      if (image) person.image = image;
      if (website) person.sameAs = website;
      return {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "ProfilePage",
            name: meta.heading,
            url: meta.canonical,
            mainEntity: person,
          },
          breadcrumbList([
            { name: "WaveFunc Radio", url: SITE + "/" },
            { name: meta.heading, url: meta.canonical },
          ]),
        ],
      };
    }
    default:
      return undefined;
  }
}

type MetaTag = { attribute: "name" | "property"; key: string; content: string };

export function getPublicMetaTags({ title, description, image, canonical, indexable }: PublicPageMetadata): MetaTag[] {
  const tags: MetaTag[] = [
    { attribute: "name", key: "title", content: title },
    { attribute: "name", key: "description", content: description },
    { attribute: "property", key: "og:title", content: title },
    { attribute: "property", key: "og:description", content: description },
    { attribute: "property", key: "og:type", content: "website" },
    { attribute: "property", key: "og:image", content: image },
    { attribute: "property", key: "og:image:alt", content: title },
    ...(image === DEFAULT_IMAGE
      ? [
          { attribute: "property" as const, key: "og:image:width", content: DEFAULT_IMAGE_WIDTH },
          { attribute: "property" as const, key: "og:image:height", content: DEFAULT_IMAGE_HEIGHT },
        ]
      : []),
    { attribute: "property", key: "og:logo", content: SITE + "/images/logo.png" },
    { attribute: "property", key: "og:site_name", content: "WaveFunc Radio" },
    { attribute: "name", key: "twitter:card", content: "summary_large_image" },
    { attribute: "name", key: "twitter:title", content: title },
    { attribute: "name", key: "twitter:description", content: description },
    { attribute: "name", key: "twitter:image", content: image },
    { attribute: "name", key: "twitter:image:alt", content: title },
    { attribute: "name", key: "telegram:title", content: title },
    { attribute: "name", key: "telegram:description", content: description },
    { attribute: "name", key: "telegram:image", content: image },
  ];
  if (canonical) tags.push({ attribute: "property", key: "og:url", content: canonical });
  if (!indexable) tags.push({ attribute: "name", key: "robots", content: "noindex" });
  return tags;
}
