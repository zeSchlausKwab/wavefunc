import { createHash } from "node:crypto";
import type { PublicCatalog } from "./publicCatalog";
import { publicStationPointer, type PublicPage } from "../publicPageMetadata";
import { renderPublicPage } from "./publicPage";
import { genrePath, normalizeGenreQuery, parseGenrePage, stationGenres } from "../genres";
import { countryPath, languagePath, normalizeCountryCode, stationLanguages } from "../taxonomy";
import { parseStationEvent } from "../nostr/domain/station";
import { readRecentStationTracks } from "./stationTrackHistory";
import { serveSitemap } from "./sitemaps";
import { serveIndexNowKey } from "./indexNow";

type RouteCatalog = Pick<PublicCatalog, "station" | "profile" | "collection" | "genre" | "genres" | "sitemapBuckets" | "sitemapPaths"> &
  Partial<Pick<PublicCatalog, "country" | "countries" | "language" | "languages" | "recentStations" | "relatedStations" | "topCountries" | "topLanguages" | "genreCounts" | "languageCounts">>;

const apiPrefix = "/api/directory";

function weakEtag(body: string): string {
  return `W/"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
}

function matchesEtag(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  if (ifNoneMatch.trim() === "*") return true;
  const normalized = etag.replace(/^W\//, "");
  return ifNoneMatch.split(",").some((part) => part.trim().replace(/^W\//, "") === normalized);
}

async function lookup(path: string, search: URLSearchParams, catalog: RouteCatalog, includeHtmlExtras: boolean): Promise<PublicPage | undefined> {
  if (path === "/") {
    if (!includeHtmlExtras) return { kind: "home" };
    return {
      kind: "home",
      stations: catalog.recentStations?.(20) ?? [],
      countries: catalog.topCountries?.(12) ?? [],
      languages: catalog.topLanguages?.(12) ?? [],
    };
  }
  if (path === "/apps") return { kind: "apps" };
  if (path === "/browse/genres") {
    const page = parseGenrePage(search.get("page"));
    if (!page || search.getAll("page").length > 1 || search.getAll("q").length > 1) return { kind: "not-found", path };
    const result = await catalog.genres(page, normalizeGenreQuery(search.get("q") ?? ""));
    if (result.status === "found") return { kind: "genres", ...result.value };
    return { kind: result.status === "missing" ? "not-found" : "unavailable", path };
  }
  if (path === "/browse/countries") {
    if (!catalog.countries) return { kind: "unavailable", path };
    const page = parseGenrePage(search.get("page"));
    if (!page || search.getAll("page").length > 1 || search.getAll("q").length > 1) return { kind: "not-found", path };
    const result = await catalog.countries(page, normalizeGenreQuery(search.get("q") ?? ""));
    if (result.status === "found") return { kind: "countries", ...result.value };
    return { kind: result.status === "missing" ? "not-found" : "unavailable", path };
  }
  if (path === "/browse/languages") {
    if (!catalog.languages) return { kind: "unavailable", path };
    const page = parseGenrePage(search.get("page"));
    if (!page || search.getAll("page").length > 1 || search.getAll("q").length > 1) return { kind: "not-found", path };
    const result = await catalog.languages(page, normalizeGenreQuery(search.get("q") ?? ""));
    if (result.status === "found") return { kind: "languages", ...result.value };
    return { kind: result.status === "missing" ? "not-found" : "unavailable", path };
  }
  const genre = /^\/genre\/([^/]+)$/.exec(path);
  if (genre) {
    const page = parseGenrePage(search.get("page"));
    if (!page || search.getAll("page").length > 1) return { kind: "not-found", path };
    let slug: string;
    try { slug = decodeURIComponent(genre[1]!); } catch { return { kind: "not-found", path }; }
    const result = await catalog.genre(slug, page);
    if (result.status === "found") return { kind: "genre", ...result.value };
    return { kind: result.status === "missing" ? "not-found" : "unavailable", path };
  }
  const country = /^\/country\/([^/]+)$/.exec(path);
  if (country) {
    if (!catalog.country) return { kind: "unavailable", path };
    const page = parseGenrePage(search.get("page"));
    if (!page || search.getAll("page").length > 1) return { kind: "not-found", path };
    let code: string;
    try { code = decodeURIComponent(country[1]!); } catch { return { kind: "not-found", path }; }
    const result = await catalog.country(code, page);
    if (result.status === "found") return { kind: "country", ...result.value };
    return { kind: result.status === "missing" ? "not-found" : "unavailable", path };
  }
  const language = /^\/language\/([^/]+)$/.exec(path);
  if (language) {
    if (!catalog.language) return { kind: "unavailable", path };
    const page = parseGenrePage(search.get("page"));
    if (!page || search.getAll("page").length > 1) return { kind: "not-found", path };
    let slug: string;
    try { slug = decodeURIComponent(language[1]!); } catch { return { kind: "not-found", path }; }
    const result = await catalog.language(slug, page);
    if (result.status === "found") return { kind: "language", ...result.value };
    return { kind: result.status === "missing" ? "not-found" : "unavailable", path };
  }
  const collection = /^\/collection\/([^/]+)$/.exec(path);
  if (collection) {
    const result = await catalog.collection(collection[1]!);
    if (result.status === "found") return { kind: "collection", ...result.value };
    return { kind: result.status === "missing" ? "not-found" : "unavailable", path };
  }
  const match = /^\/(station|profile)\/([^/]+)$/.exec(path);
  if (!match) return;
  const param = match[2]!;
  const isStation = match[1] === "station";
  const result = isStation ? await catalog.station(param) : await catalog.profile(param);
  if (result.status === "found") {
    if (!isStation) return { kind: "profile", pubkey: result.value.pubkey, event: result.value };
    const event = result.value;
    const parsed = parseStationEvent(event);
    const parsedGenreSlugs = stationGenres(parsed.genres).map((g) => g.slug);
    const parsedLanguageSlugs = stationLanguages(parsed.languages).map((l) => l.slug);
    const genreCounts = catalog.genreCounts?.(parsedGenreSlugs);
    const languageCounts = catalog.languageCounts?.(parsedLanguageSlugs);
    if (!includeHtmlExtras) return { kind: "station", event, genreCounts, languageCounts };
    const tracks = parsed.address ? readRecentStationTracks(parsed.address, { limit: 8 }) : [];
    const relatedStations = catalog.relatedStations?.(
      publicStationPointer(event),
      parsedGenreSlugs,
      parsed.countryCode,
      8,
    ) ?? [];
    return { kind: "station", event, tracks, relatedStations, genreCounts, languageCounts };
  }
  return { kind: result.status === "missing" ? "not-found" : "unavailable", path };
}

export async function servePublicRoute(req: Request, catalog: RouteCatalog, getShell: () => Promise<string>) {
  const url = new URL(req.url);
  const pathname = url.pathname;
  const path = pathname.replace(/\/+$/, "") || "/";
  const json = path.startsWith(apiPrefix + "/");
  if (path === "/index.html") return new Response(null, { status: 308, headers: { Location: "/" + url.search } });
  const headers = new Headers({
    "Cache-Control": "no-cache",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Content-Type-Options": "nosniff",
  });
  const indexNowKey = serveIndexNowKey(req);
  if (indexNowKey) return indexNowKey;
  const sitemap = await serveSitemap(req, catalog);
  if (sitemap) return sitemap;
  const routePath = json ? path.slice(apiPrefix.length) : path;
  const isHead = req.method === "HEAD";
  const page = await lookup(routePath, url.searchParams, catalog, !json && !isHead);
  if (!page) return undefined;

  if (!json && page.kind === "genre" && page.page === 1 && url.searchParams.has("page")) {
    return new Response(null, { status: 308, headers: { Location: genrePath(page.genre.slug) } });
  }
  if (!json && page.kind === "country") {
    const rawParam = /^\/country\/([^/]+)$/.exec(routePath)?.[1];
    const normalized = normalizeCountryCode(rawParam ?? "");
    if ((page.page === 1 && url.searchParams.has("page")) || (rawParam && normalized && rawParam !== normalized)) {
      return new Response(null, { status: 308, headers: { Location: countryPath(page.country.code, page.page) } });
    }
  }
  if (!json && page.kind === "language" && page.page === 1 && url.searchParams.has("page")) {
    return new Response(null, { status: 308, headers: { Location: languagePath(page.language.slug) } });
  }
  if (!json && page.kind === "genres" && page.page === 1 && !page.query && url.searchParams.has("page")) {
    return new Response(null, { status: 308, headers: { Location: "/browse/genres" } });
  }
  if (!json && page.kind === "countries" && page.page === 1 && !page.query && url.searchParams.has("page")) {
    return new Response(null, { status: 308, headers: { Location: "/browse/countries" } });
  }
  if (!json && page.kind === "languages" && page.page === 1 && !page.query && url.searchParams.has("page")) {
    return new Response(null, { status: 308, headers: { Location: "/browse/languages" } });
  }

  const status = page.kind === "not-found" ? 404 : page.kind === "unavailable" ? 503 : 200;
  if (status === 503) headers.set("Retry-After", "60");
  if (json) headers.set("X-Robots-Tag", "noindex");
  headers.set("Content-Type", json ? "application/json; charset=utf-8" : "text/html; charset=utf-8");

  if (isHead) return new Response(null, { status, headers });

  const body = json ? JSON.stringify(page) : renderPublicPage(await getShell(), page);
  if (status === 200) {
    const etag = weakEtag(body);
    headers.set("ETag", etag);
    if (matchesEtag(req.headers.get("if-none-match"), etag)) {
      return new Response(null, { status: 304, headers });
    }
  }
  return new Response(body, { status, headers });
}
