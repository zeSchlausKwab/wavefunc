import { genreDisplayName, genreSlug, isNoiseGenreLabel } from "./genres";

export const TAXONOMY_INDEX_PAGE_SIZE = 100;
export const SITEMAP_MIN_COUNTRY_STATIONS = 1;
export const SITEMAP_MIN_LANGUAGE_STATIONS = 3;

export interface CountryEntry {
  code: string;
  name: string;
  count: number;
}

export interface LanguageEntry {
  slug: string;
  name: string;
  count: number;
}

export const POPULAR_HOME_COUNTRIES: ReadonlyArray<Pick<CountryEntry, "code" | "name">> = [
  { code: "us", name: "United States" },
  { code: "de", name: "Germany" },
  { code: "gb", name: "United Kingdom" },
  { code: "fr", name: "France" },
  { code: "ca", name: "Canada" },
  { code: "br", name: "Brazil" },
  { code: "es", name: "Spain" },
  { code: "jp", name: "Japan" },
  { code: "it", name: "Italy" },
  { code: "au", name: "Australia" },
  { code: "nl", name: "Netherlands" },
  { code: "mx", name: "Mexico" },
];

export const POPULAR_HOME_LANGUAGES: ReadonlyArray<Pick<LanguageEntry, "slug" | "name">> = [
  { slug: "en", name: "English" },
  { slug: "es", name: "Spanish" },
  { slug: "de", name: "German" },
  { slug: "fr", name: "French" },
  { slug: "ru", name: "Russian" },
  { slug: "pt", name: "Portuguese" },
  { slug: "it", name: "Italian" },
  { slug: "ja", name: "Japanese" },
];

let regionNames: Intl.DisplayNames | null | undefined;
let languageNames: Intl.DisplayNames | null | undefined;

function getRegionNames(): Intl.DisplayNames | null {
  if (regionNames !== undefined) return regionNames;
  try {
    regionNames = new Intl.DisplayNames(["en"], { type: "region" });
  } catch {
    regionNames = null;
  }
  return regionNames;
}

function getLanguageNames(): Intl.DisplayNames | null {
  if (languageNames !== undefined) return languageNames;
  try {
    languageNames = new Intl.DisplayNames(["en"], { type: "language" });
  } catch {
    languageNames = null;
  }
  return languageNames;
}

function cleanLabel(label: string) {
  return label.trim().replace(/\s+/gu, " ").normalize("NFC");
}

/** Normalize an ISO-3166-1 alpha-2 country code for URLs (lowercase, e.g. "us"). */
export function normalizeCountryCode(value: unknown): string {
  if (typeof value !== "string") return "";
  const clean = value.trim().toLowerCase();
  if (!/^[a-z]{2}$/.test(clean)) return "";
  // Reject non-country pseudo-codes commonly found in station imports.
  if (clean === "xx" || clean === "zz") return "";
  return clean;
}

export function countryDisplayName(code: string): string {
  const normalized = normalizeCountryCode(code);
  if (!normalized) return cleanLabel(code);
  const upper = normalized.toUpperCase();
  try {
    const resolved = getRegionNames()?.of(upper);
    if (resolved && resolved.toUpperCase() !== upper && !/^unknown region$/i.test(resolved)) {
      return resolved;
    }
  } catch {
    // Fall back to uppercase ISO code.
  }
  return upper;
}

export function isIndexableCountry(
  entry: Pick<CountryEntry, "code" | "count">,
  minStations = SITEMAP_MIN_COUNTRY_STATIONS,
): boolean {
  return Boolean(normalizeCountryCode(entry.code)) && entry.count >= minStations;
}

export function countryPath(code: string, page = 1): string {
  const slug = normalizeCountryCode(code) || code.trim().toLowerCase();
  return "/country/" + encodeURIComponent(slug) + (page === 1 ? "" : "?page=" + page);
}

export function countriesPath(page = 1, query = ""): string {
  const search = new URLSearchParams();
  if (query) search.set("q", query);
  if (page !== 1) search.set("page", String(page));
  const params = search.toString();
  return "/browse/countries" + (params ? "?" + params : "");
}

export function isNoiseLanguageLabel(label: string): boolean {
  const clean = cleanLabel(label).toLowerCase();
  if (clean.length < 2 || clean.length > 32) return true;
  if (["unknown", "none", "other", "n/a", "na", "und", "mul", "zxx"].includes(clean)) return true;
  return isNoiseGenreLabel(clean);
}

export function languageSlug(label: string): string {
  const clean = cleanLabel(label).toLowerCase();
  if (!clean) return "";
  return genreSlug(clean);
}

export function languageDisplayName(label: string): string {
  const clean = cleanLabel(label);
  const lower = clean.toLowerCase();
  if (/^[a-z]{2,3}$/.test(lower)) {
    try {
      const resolved = getLanguageNames()?.of(lower);
      if (resolved && resolved.toLowerCase() !== lower && !/^unknown language$/i.test(resolved)) {
        return resolved.replace(/^\p{Ll}/u, (initial) => initial.toUpperCase());
      }
    } catch {
      // Fall back to formatted label.
    }
  }
  return genreDisplayName(clean);
}

export function resolveMinLanguageStations(override?: number): number {
  if (override !== undefined) return override;
  if (typeof process !== "undefined" && process.env) {
    const envMin = Number.parseInt(process.env.PUBLIC_SITEMAP_MIN_GENRE_STATIONS ?? "", 10);
    if (Number.isFinite(envMin) && envMin >= 1) return Math.min(envMin, SITEMAP_MIN_LANGUAGE_STATIONS);
  }
  return SITEMAP_MIN_LANGUAGE_STATIONS;
}

export function isIndexableLanguage(
  entry: Pick<LanguageEntry, "name" | "slug" | "count">,
  minStations = resolveMinLanguageStations(),
): boolean {
  return Boolean(entry.slug) && entry.count >= minStations && !isNoiseLanguageLabel(entry.name);
}

export function stationLanguages(tags: string[]): Pick<LanguageEntry, "slug" | "name">[] {
  const languages = new Map<string, string>();
  for (const tag of tags) {
    if (isNoiseLanguageLabel(tag)) continue;
    const slug = languageSlug(tag);
    if (slug && !languages.has(slug)) {
      languages.set(slug, languageDisplayName(tag));
    }
  }
  return Array.from(languages, ([slug, name]) => ({ slug, name }));
}

export function languagePath(slug: string, page = 1): string {
  return "/language/" + encodeURIComponent(slug) + (page === 1 ? "" : "?page=" + page);
}

export function languagesPath(page = 1, query = ""): string {
  const search = new URLSearchParams();
  if (query) search.set("q", query);
  if (page !== 1) search.set("page", String(page));
  const params = search.toString();
  return "/browse/languages" + (params ? "?" + params : "");
}

/** Deduplicate location + countryCode (e.g. migrated stations with location="US", countryCode="US"). */
export function formatStationLocation(location?: string, countryCode?: string): string {
  const loc = typeof location === "string" ? cleanLabel(location) : "";
  const code = normalizeCountryCode(countryCode);
  const country = code ? countryDisplayName(code) : typeof countryCode === "string" ? cleanLabel(countryCode) : "";
  if (!loc) return country;
  if (!country) return loc;
  if (
    loc.toLowerCase() === code ||
    loc.toLowerCase() === country.toLowerCase()
  ) {
    return country;
  }
  return `${loc}, ${country}`;
}
