import { createHash } from "node:crypto";
import type { CatalogResult } from "./publicCatalog";

const site = "https://wavefunc.live";
const namespace = "http://www.sitemaps.org/schemas/sitemap/0.9";
const maxEntries = 50_000;
const maxBytes = 50 * 1024 * 1024;
// Even 3,500 maximum-length URLs composed of XML-escaped characters fit in 50 MiB.
export const SITEMAP_PAGE_SIZE = 3_500;
export type SitemapKind = "stations" | "genres" | "countries" | "languages";
export type SitemapBucketCount = { kind: SitemapKind; bucket: number; count: number; lastmod?: string };
export type SitemapEntry = string | { path: string; lastmod?: string };

export interface SitemapCatalog {
  sitemapBuckets(): Promise<CatalogResult<SitemapBucketCount[]>>;
  sitemapPaths(kind: SitemapKind, bucket: number, offset: number, limit: number): Promise<CatalogResult<SitemapEntry[]>>;
}

/** Derive a persistent bucket from the stable coordinate or taxonomy slug, independent of event revisions. */
export function sitemapBucket(key: string): number {
  return createHash("sha256").update(key).digest()[0]! >>> 4;
}

export function formatSitemapLastmod(unixSecondsOrMs?: number): string | undefined {
  if (!unixSecondsOrMs || !Number.isFinite(unixSecondsOrMs) || unixSecondsOrMs <= 0) return undefined;
  const ms = unixSecondsOrMs > 1e11 ? unixSecondsOrMs : unixSecondsOrMs * 1000;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function unavailable() {
  return new Response(null, { status: 503, headers: { "Retry-After": "60", "Cache-Control": "no-store" } });
}

function weakEtag(body: string): string {
  return `W/"${createHash("sha256").update(body).digest("hex").slice(0, 16)}"`;
}

function matchesEtag(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  if (ifNoneMatch.trim() === "*") return true;
  const normalized = etag.replace(/^W\//, "");
  return ifNoneMatch.split(",").some((part) => part.trim().replace(/^W\//, "") === normalized);
}

function xmlResponse(req: Request, entries: SitemapEntry[], index = false) {
  const root = index ? "sitemapindex" : "urlset";
  const entryTag = index ? "sitemap" : "url";
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', `<${root} xmlns="${namespace}">`];
  for (const raw of entries) {
    const path = typeof raw === "string" ? raw : raw.path;
    const lastmod = typeof raw === "string" ? undefined : raw.lastmod;
    const href = new URL(path, site);
    if (href.origin !== site || href.hash || href.href.length >= 2048) return unavailable();
    const lastmodTag = lastmod ? `<lastmod>${Bun.escapeHTML(lastmod)}</lastmod>` : "";
    lines.push(`<${entryTag}><loc>${Bun.escapeHTML(href.href)}</loc>${lastmodTag}</${entryTag}>`);
  }
  lines.push(`</${root}>`);
  const body = lines.join("\n");
  if (entries.length > maxEntries || Buffer.byteLength(body) > maxBytes) return unavailable();
  const etag = weakEtag(body);
  const headers = {
    "Content-Type": "application/xml; charset=utf-8",
    "Cache-Control": "public, max-age=300",
    "ETag": etag,
    "X-Content-Type-Options": "nosniff",
  };
  if (matchesEtag(req.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(req.method === "HEAD" ? null : body, { headers });
}

/** The submitted root stays stable. Child files are at the site root so they can describe its public routes. */
export async function serveSitemap(req: Request, catalog: SitemapCatalog): Promise<Response | undefined> {
  const path = new URL(req.url).pathname;
  if (path === "/sitemap.xml") {
    const buckets = await catalog.sitemapBuckets();
    if (buckets.status !== "found") return unavailable();
    const entries: SitemapEntry[] = ["/sitemap-pages.xml"];
    for (const { kind, bucket, count, lastmod } of buckets.value) {
      const pages = Math.ceil(count / SITEMAP_PAGE_SIZE);
      if (entries.length + pages > maxEntries) return unavailable();
      for (let page = 1; page <= pages; page++) {
        entries.push({ path: `/sitemap-${kind}-${bucket.toString(16)}-${page}.xml`, lastmod });
      }
    }
    return xmlResponse(req, entries, true);
  }
  if (path === "/sitemap-pages.xml") {
    return xmlResponse(req, ["/", "/apps", "/browse/genres", "/browse/countries", "/browse/languages"]);
  }

  const match = /^\/sitemap-(stations|genres|countries|languages)-([0-9a-f])-([1-9]\d{0,4})\.xml$/.exec(path);
  if (!match) return undefined;
  const kind = match[1] as SitemapKind;
  const bucket = parseInt(match[2]!, 16);
  const offset = (Number(match[3]) - 1) * SITEMAP_PAGE_SIZE;
  const result = await catalog.sitemapPaths(kind, bucket, offset, SITEMAP_PAGE_SIZE);
  if (result.status === "unavailable") return unavailable();
  if (result.status === "missing" || !result.value.length) return new Response(null, { status: 404 });
  return xmlResponse(req, result.value);
}
