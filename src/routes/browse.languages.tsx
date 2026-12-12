import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { SectionHeader } from "../components/SectionHeader";
import { normalizeGenreQuery, parseGenrePage } from "../lib/genres";
import { isIndexableLanguage, languagesPath, TAXONOMY_INDEX_PAGE_SIZE } from "../lib/taxonomy";
import { loadDirectory } from "../lib/publicDirectory";

export const Route = createFileRoute("/browse/languages")({
  validateSearch: (search): { page?: number; q?: string } => {
    const page = parseGenrePage(search.page);
    if (!page || (search.q !== undefined && typeof search.q !== "string")) return { page: 0 };
    return { page: page > 1 ? page : undefined, q: normalizeGenreQuery(search.q) || undefined };
  },
  loaderDeps: ({ search }) => ({ page: search.page ?? 1, query: search.q ?? "" }),
  loader: ({ deps, abortController }) => {
    const path = languagesPath(deps.page, deps.query);
    return deps.page ? loadDirectory(path, abortController.signal) : { kind: "not-found" as const, path };
  },
  staleTime: 60_000,
  component: BrowseLanguages,
});

function BrowseLanguages() {
  const result = Route.useLoaderData();
  const router = useRouter();
  const navigate = Route.useNavigate();
  const { q = "" } = Route.useSearch();
  const [query, setQuery] = useState(q);
  useEffect(() => setQuery(q), [q]);

  if (result.kind !== "languages") {
    return (
      <main className="space-y-6">
        <DirectoryTabs active="languages" />
        <SectionHeader as="h1">Radio stations by language</SectionHeader>
        {result.kind === "not-found" ? (
          <p>
            Language directory page not found.{" "}
            <Link to="/browse/languages" search={{}} className="underline">
              Browse all languages
            </Link>
          </p>
        ) : (
          <div>
            <p>The language directory is temporarily unavailable.</p>
            <button className="mt-3 font-bold underline" onClick={() => router.invalidate()}>
              Try again
            </button>
          </div>
        )}
      </main>
    );
  }

  const { total, languages, page } = result;
  const pages = Math.ceil(total / TAXONOMY_INDEX_PAGE_SIZE);
  const pageSearch = (number: number) => ({ page: number > 1 ? number : undefined, q: result.query || undefined });

  return (
    <main className="space-y-6">
      <DirectoryTabs active="languages" />
      <SectionHeader as="h1" label={`${total.toLocaleString()} languages`}>
        Radio stations by language
      </SectionHeader>
      <form
        action="/browse/languages"
        method="get"
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          navigate({ search: { q: normalizeGenreQuery(query) || undefined } });
        }}
      >
        <input
          type="search"
          name="q"
          aria-label="Search languages"
          placeholder="Search languages"
          maxLength={128}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="min-w-0 flex-1 border-2 border-on-background bg-surface-container-low px-4 py-2.5 font-bold text-sm focus:border-primary"
        />
        <button className="border-2 border-on-background px-4 py-2 font-bold">Search</button>
        {q && (
          <Link to="/browse/languages" search={{}} className="self-center font-bold underline">
            Clear
          </Link>
        )}
      </form>
      {languages.length ? (
        <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {languages.map((language) => (
            <li key={language.slug}>
              <Link
                to="/language/$slug"
                params={{ slug: language.slug }}
                rel={isIndexableLanguage(language) ? undefined : "nofollow"}
                className="flex h-full min-h-12 items-baseline justify-between gap-2 border-2 border-on-background bg-surface-container-low px-3 py-2 hover:bg-secondary-fixed-dim focus-visible:underline"
              >
                <span className="min-w-0 break-words font-black">{language.name}</span>
                <span className="shrink-0 text-xs font-bold">
                  {language.count.toLocaleString()} {language.count === 1 ? "station" : "stations"}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p>{result.query ? "No languages match your search." : "No languages are available yet."}</p>
      )}
      {pages > 1 && (
        <nav aria-label="Language pages" className="flex flex-wrap items-center justify-between gap-4">
          {page > 1 && (
            <Link to="/browse/languages" search={pageSearch(page - 1)} className="font-bold underline">
              Previous page
            </Link>
          )}
          <span>
            Page {page} of {pages}
          </span>
          {page < pages && (
            <Link to="/browse/languages" search={pageSearch(page + 1)} className="font-bold underline">
              Next page
            </Link>
          )}
        </nav>
      )}
    </main>
  );
}

function DirectoryTabs({ active }: { active: "genres" | "languages" | "countries" }) {
  const base =
    "flex-1 border-r-4 last:border-r-0 border-on-background py-3 font-black uppercase tracking-tight text-[11px] sm:text-sm flex items-center justify-center gap-1.5";
  return (
    <nav aria-label="Browse radio directory" className="flex border-4 border-on-background">
      <Link
        to="/browse/genres"
        className={`${base} ${active === "genres" ? "bg-on-background text-surface" : "hover:bg-surface-container-high"}`}
      >
        <span aria-hidden="true" className="material-symbols-outlined text-[16px]">graphic_eq</span>
        <span>genres</span>
      </Link>
      <Link
        to="/browse/languages"
        className={`${base} ${active === "languages" ? "bg-on-background text-surface" : "hover:bg-surface-container-high"}`}
      >
        <span aria-hidden="true" className="material-symbols-outlined text-[16px]">translate</span>
        <span>languages</span>
      </Link>
      <Link
        to="/browse/countries"
        className={`${base} ${active === "countries" ? "bg-on-background text-surface" : "hover:bg-surface-container-high"}`}
      >
        <span aria-hidden="true" className="material-symbols-outlined text-[16px]">public</span>
        <span>countries</span>
      </Link>
    </nav>
  );
}
