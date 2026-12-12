import type { NostrEvent } from "applesauce-core/helpers/event";
import { GENRE_INDEX_PAGE_SIZE, POPULAR_HOME_GENRES, RECENT_STATION_LIMIT, genrePath, genresPath, isIndexableGenre, stationGenres } from "../genres";
import {
  POPULAR_HOME_COUNTRIES,
  POPULAR_HOME_LANGUAGES,
  TAXONOMY_INDEX_PAGE_SIZE,
  countriesPath,
  countryDisplayName,
  countryPath,
  formatStationLocation,
  isIndexableLanguage,
  languagePath,
  languagesPath,
  normalizeCountryCode,
  stationLanguages,
} from "../taxonomy";
import { parseStationEvent } from "../nostr/domain/station";
import {
  describePublicPage,
  getPublicMetaTags,
  getPublicStructuredData,
  isStationGenreLinkIndexable,
  isStationLanguageLinkIndexable,
  primaryStationStreamInfo,
  publicProfilePath,
  publicStationPath,
  publicWebUrl,
  type PublicPage,
} from "../publicPageMetadata";
import type { StationTrackHistoryItem } from "./stationTrackHistory";

export type { PublicPage } from "../publicPageMetadata";

const escape = Bun.escapeHTML;

function stationDetails(
  event: NostrEvent,
  tracks?: StationTrackHistoryItem[],
  relatedStations?: NostrEvent[],
  genreCounts?: Record<string, number>,
  languageCounts?: Record<string, number>,
): string {
  const station = parseStationEvent(event);
  const code = normalizeCountryCode(station.countryCode);
  const countryName = code ? countryDisplayName(code) : "";
  const locationText = formatStationLocation(station.location, station.countryCode);
  const genres = stationGenres(station.genres).map((genre) => {
    const rel = isStationGenreLinkIndexable(genre, genreCounts) ? "" : ' rel="nofollow"';
    return `<a href="${escape(genrePath(genre.slug))}"${rel}>${escape(genre.name)}</a>`;
  });
  const languages = stationLanguages(station.languages).map((language) => {
    const rel = isStationLanguageLinkIndexable(language, languageCounts) ? "" : ' rel="nofollow"';
    return `<a href="${escape(languagePath(language.slug))}"${rel}>${escape(language.name)}</a>`;
  });
  const website = publicWebUrl(station.website);
  const streamInfo = primaryStationStreamInfo(station.streams);
  const stream = streamInfo?.url;

  const dlRows: string[] = [];
  if (genres.length) dlRows.push(`<dt>Genres</dt><dd>${genres.join(", ")}</dd>`);
  if (code && countryName) {
    dlRows.push(`<dt>Country</dt><dd><a href="${escape(countryPath(code))}">${escape(countryName)}</a></dd>`);
  }
  if (locationText && locationText !== countryName) {
    dlRows.push(`<dt>Location</dt><dd>${escape(locationText)}</dd>`);
  }
  if (languages.length) {
    dlRows.push(`<dt>Languages</dt><dd>${languages.join(", ")}</dd>`);
  } else if (station.languages.length) {
    dlRows.push(`<dt>Languages</dt><dd>${escape(station.languages.join(", "))}</dd>`);
  }
  if (streamInfo?.summary) {
    dlRows.push(`<dt>Stream</dt><dd>${escape(streamInfo.summary)}</dd>`);
  }

  const tracksHtml = tracks?.length
    ? `<section><h2>Recently played tracks</h2><ul>${tracks
        .map((track) => {
          const label = [track.artist, track.title].filter(Boolean).join(" — ");
          const album = track.album ? ` (${track.album})` : "";
          return `<li>${escape(label + album)}</li>`;
        })
        .join("")}</ul></section>`
    : "";

  const relatedHtml = relatedStations?.length
    ? `<section><h2>Related radio stations</h2><ul>${relatedStations
        .map((related) => {
          const parsed = parseStationEvent(related);
          const loc = formatStationLocation(parsed.location, parsed.countryCode);
          return `<li><a href="${escape(publicStationPath(related))}">${escape(parsed.name || "Radio station")}</a>${loc ? ` · ${escape(loc)}` : ""}</li>`;
        })
        .join("")}</ul></section>`
    : "";

  return `${dlRows.length ? `<dl>${dlRows.join("")}</dl>` : ""}
    ${stream ? `<p><a href="${escape(stream)}">Listen live</a></p>` : ""}
    ${website ? `<p><a href="${escape(website)}" rel="ugc">Station website</a></p>` : ""}
    ${tracksHtml}
    ${relatedHtml}`;
}

function pagination(page: number, pages: number, label: string, href: (number: number) => string) {
  if (pages <= 1) return "";
  const link = (number: number, title: string) => `<a href="${escape(href(number))}">${title}</a>`;
  return `<nav aria-label="${label}">
    ${page > 1 ? link(page - 1, "Previous page") : ""}
    <span>Page ${page} of ${pages}</span>
    ${page < pages ? link(page + 1, "Next page") : ""}
  </nav>`;
}

function stationListHtml(events: NostrEvent[]): string {
  const items = events
    .map((event) => {
      const station = parseStationEvent(event);
      const loc = formatStationLocation(station.location, station.countryCode);
      return `<li><a href="${escape(publicStationPath(event))}">${escape(station.name || "Radio station")}</a>${loc ? ` <span>(${escape(loc)})</span>` : ""}</li>`;
    })
    .join("");
  return `<ul>${items}</ul>`;
}

function pageDetails(page: PublicPage): string {
  switch (page.kind) {
    case "station":
      return stationDetails(page.event, page.tracks, page.relatedStations, page.genreCounts, page.languageCounts);
    case "collection": {
      const { pubkey } = page.event;
      const links = page.stations
        .map((event) => `<li><a href="${escape(publicStationPath(event))}">${escape(parseStationEvent(event).name || "Radio station")}</a></li>`)
        .join("");
      return `<p>Curated by <a href="${escape(publicProfilePath(pubkey))}">${escape(pubkey.slice(0, 12))}…</a></p><ol>${links}</ol>`;
    }
    case "genres": {
      const links = page.genres
        .map((genre) => {
          const rel = isIndexableGenre(genre) ? "" : ' rel="nofollow"';
          return `<li><a href="${escape(genrePath(genre.slug))}"${rel}>${escape(genre.name)}</a> (${genre.count})</li>`;
        })
        .join("");
      const nav = pagination(page.page, Math.ceil(page.total / GENRE_INDEX_PAGE_SIZE), "Genre pages", (n) => genresPath(n, page.query));
      return `<form action="/browse/genres" method="get"><input type="search" name="q" aria-label="Search genres" value="${escape(page.query)}"><button>Search</button></form>
        ${links ? "<ul>" + links + "</ul>" : "<p>No genres found.</p>"}${nav}`;
    }
    case "genre": {
      const pages = Math.ceil(page.genre.count / RECENT_STATION_LIMIT);
      const nav = pagination(page.page, pages, `${page.genre.name} station pages`, (n) => genrePath(page.genre.slug, n));
      return `${stationListHtml(page.events)}${nav}`;
    }
    case "countries": {
      const links = page.countries
        .map((country) => `<li><a href="${escape(countryPath(country.code))}">${escape(country.name)}</a> (${country.count})</li>`)
        .join("");
      const nav = pagination(page.page, Math.ceil(page.total / TAXONOMY_INDEX_PAGE_SIZE), "Country pages", (n) => countriesPath(n, page.query));
      return `<form action="/browse/countries" method="get"><input type="search" name="q" aria-label="Search countries" value="${escape(page.query)}"><button>Search</button></form>
        ${links ? "<ul>" + links + "</ul>" : "<p>No countries found.</p>"}${nav}`;
    }
    case "country": {
      const pages = Math.ceil(page.country.count / RECENT_STATION_LIMIT);
      const nav = pagination(page.page, pages, `${page.country.name} station pages`, (n) => countryPath(page.country.code, n));
      return `${stationListHtml(page.events)}${nav}`;
    }
    case "languages": {
      const links = page.languages
        .map((language) => {
          const rel = isIndexableLanguage(language) ? "" : ' rel="nofollow"';
          return `<li><a href="${escape(languagePath(language.slug))}"${rel}>${escape(language.name)}</a> (${language.count})</li>`;
        })
        .join("");
      const nav = pagination(page.page, Math.ceil(page.total / TAXONOMY_INDEX_PAGE_SIZE), "Language pages", (n) => languagesPath(n, page.query));
      return `<form action="/browse/languages" method="get"><input type="search" name="q" aria-label="Search languages" value="${escape(page.query)}"><button>Search</button></form>
        ${links ? "<ul>" + links + "</ul>" : "<p>No languages found.</p>"}${nav}`;
    }
    case "language": {
      const pages = Math.ceil(page.language.count / RECENT_STATION_LIMIT);
      const nav = pagination(page.page, pages, `${page.language.name} station pages`, (n) => languagePath(page.language.slug, n));
      return `${stationListHtml(page.events)}${nav}`;
    }
    case "home": {
      const genreLinks = POPULAR_HOME_GENRES.map(
        (genre) => `<li><a href="${escape(genrePath(genre.slug))}">${escape(genre.name)} radio</a></li>`,
      ).join("");
      const countries = page.countries?.length ? page.countries : POPULAR_HOME_COUNTRIES;
      const countryLinks = countries.map(
        (country) => `<li><a href="${escape(countryPath(country.code))}">${escape(country.name)} radio</a></li>`,
      ).join("");
      const languages = page.languages?.length ? page.languages : POPULAR_HOME_LANGUAGES;
      const languageLinks = languages.map(
        (language) => `<li><a href="${escape(languagePath(language.slug))}">${escape(language.name)} radio</a></li>`,
      ).join("");
      const recentStationsHtml = page.stations?.length
        ? `<h3>Latest live radio stations</h3>${stationListHtml(page.stations)}`
        : "";
      return `<section class="space-y-3">
        <h2>Decentralized Nostr internet radio</h2>
        <p>WaveFunc Radio is an open-source Nostr internet radio directory and live player indexing 40,000+ stations as addressable Nostr events (kind 31237). Start listening in your browser with no account required, or sign in with Nostr to sync favorite station lists, saved Song Crate tracks, comments, and Lightning or Cashu zaps across web, the <code>wf</code> terminal UI, desktop, and Android.</p>
        <h3>Popular radio genres</h3>
        <ul>${genreLinks}</ul>
        <h3>Radio stations by country</h3>
        <ul>${countryLinks}</ul>
        <h3>Radio stations by language</h3>
        <ul>${languageLinks}</ul>
        ${recentStationsHtml}
        <p><a href="/browse/genres">Browse all radio genres</a> · <a href="/browse/countries">Browse by country</a> · <a href="/browse/languages">Browse by language</a> · <a href="/apps">Download WaveFunc for Terminal (wf), Android, macOS, Windows, or Linux</a> · <a href="https://github.com/zeSchlausKwab/wavefunc">Open-source on GitHub</a></p>
      </section>`;
    }
    case "apps":
      return `<section class="space-y-3">
        <h2>Terminal UI (wf)</h2>
        <p>Install the single-binary Go terminal UI for macOS, Linux, or Windows with live ICY track metadata and cross-device Nostr sync via Homebrew (<code>brew install zeSchlausKwab/tap/wf</code>), POSIX shell (<code>curl -fsSL https://wavefunc.live/install.sh | sh</code>), or PowerShell (<code>irm https://wavefunc.live/install.ps1 | iex</code>).</p>
        <h2>Android &amp; Desktop apps</h2>
        <p><a href="https://zapstore.dev/apps/live.wavefunc.app">Get WaveFunc for Android on Zapstore</a></p>
        <p><a href="https://github.com/zeSchlausKwab/wavefunc/releases/latest">Download WaveFunc for Android, macOS, Windows or Linux from GitHub</a></p>
      </section>`;
    default:
      return "";
  }
}

function pageEvents(page: PublicPage): NostrEvent[] {
  if (page.kind === "collection") return [page.event, ...page.stations];
  if (page.kind === "genre" || page.kind === "country" || page.kind === "language") return page.events;
  if (page.kind === "station") return [page.event];
  if (page.kind === "profile" && page.event) return [page.event];
  return [];
}

function serializeJsonForHtml(data: unknown): string {
  return JSON.stringify(data).replace(/[<>&\u2028\u2029]/g, (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
}

/** Script raw text doesn't decode HTML entities. Use JSON escapes to preserve signed bytes. */
function eventData(page: PublicPage): string {
  const data =
    page.kind === "genres" ||
    page.kind === "genre" ||
    page.kind === "countries" ||
    page.kind === "country" ||
    page.kind === "languages" ||
    page.kind === "language"
      ? page
      : page.kind === "station"
        ? {
            events: pageEvents(page),
            ...(page.genreCounts ? { genreCounts: page.genreCounts } : {}),
            ...(page.languageCounts ? { languageCounts: page.languageCounts } : {}),
          }
        : { events: pageEvents(page) };
  return `<script type="application/json" id="wavefunc-public-data" data-kind="${page.kind}">${serializeJsonForHtml(data)}</script>`;
}

function structuredDataScript(page: PublicPage): string {
  const data = getPublicStructuredData(page);
  if (!data) return "";
  return `<script type="application/ld+json" id="wavefunc-structured-data">${serializeJsonForHtml(data)}</script>`;
}

/** Decorate the built app shell for the first HTTP response, regardless of user agent. */
export function renderPublicPage(shell: string, page: PublicPage): string {
  const metadata = describePublicPage(page);
  const tags = getPublicMetaTags(metadata);
  const managed = new Set(["og:url", "og:image:width", "og:image:height", "og:image:alt", "robots", ...tags.map((tag) => tag.key)]);
  const head = [
    `<title>${escape(metadata.title)}</title>`,
    ...tags.map(({ attribute, key, content }) => `<meta ${attribute}="${key}" content="${escape(content)}">`),
    metadata.canonical ? `<link rel="canonical" href="${escape(metadata.canonical)}">` : "",
    `<link rel="icon" type="image/svg+xml" href="/favicon.svg">`,
    `<link rel="apple-touch-icon" href="/apple-touch-icon.png">`,
    `<link rel="manifest" href="/manifest.json">`,
    structuredDataScript(page),
  ].filter(Boolean).join("\n");
  const main = `<main class="mx-auto max-w-5xl space-y-6 p-6">
    <h1 class="font-headline text-3xl font-black">${escape(metadata.heading)}</h1>
    <p>${escape(metadata.description)}</p>
    ${pageDetails(page)}
    <nav aria-label="Radio directory" class="flex flex-wrap gap-4 underline"><a href="/">WaveFunc Radio</a><a href="/browse/genres">Browse genres</a><a href="/browse/countries">Browse countries</a><a href="/browse/languages">Browse languages</a><a href="/apps">WaveFunc apps</a></nav>
  </main>`;
  return new HTMLRewriter()
    .on("head > title", { element(el) { el.remove(); } })
    .on('head > link[rel="canonical"]', { element(el) { el.remove(); } })
    .on('head > link[rel="apple-touch-icon"]', { element(el) { el.remove(); } })
    .on('head > link[rel="manifest"]', { element(el) { el.remove(); } })
    .on('head > link[rel="icon"][type="image/svg+xml"]', { element(el) { el.remove(); } })
    .on("#wavefunc-structured-data", { element(el) { el.remove(); } })
    .on("head > meta", {
      element(el) {
        const key = el.getAttribute("property") ?? el.getAttribute("name");
        if (key && managed.has(key)) el.remove();
      },
    })
    .on("head", { element(el) { el.append(head, { html: true }); } })
    .on("#wavefunc-public-data", { element(el) { el.remove(); } })
    .on("#root", {
      element(el) {
        el.before(eventData(page), { html: true });
        el.setInnerContent(main, { html: true });
      },
    })
    .transform(shell);
}
