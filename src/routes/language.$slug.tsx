import { createFileRoute, Link, redirect, useRouter } from "@tanstack/react-router";
import { loadDirectory } from "../lib/publicDirectory";
import { parseGenrePage, RECENT_STATION_LIMIT } from "../lib/genres";
import { languagePath } from "../lib/taxonomy";
import { PublicStationList } from "../components/PublicStationList";

export const Route = createFileRoute("/language/$slug")({
  validateSearch: (search): { page?: number } =>
    search.page === undefined ? {} : { page: parseGenrePage(search.page) ?? 0 },
  loaderDeps: ({ search }) => ({ page: search.page }),
  loader: async ({ params, deps, abortController }) => {
    const path = languagePath(params.slug, deps.page ?? 1);
    if (deps.page === 0) return { kind: "not-found" as const, path };
    const result = await loadDirectory(path, abortController.signal);
    if (deps.page === 1 && result.kind === "language") {
      throw redirect({ to: "/language/$slug", params, search: {}, replace: true });
    }
    return result;
  },
  staleTime: 60_000,
  component: LanguageDirectory,
});

function LanguageDirectory() {
  const result = Route.useLoaderData();
  const router = useRouter();
  if (result.kind !== "language") {
    return (
      <main className="mx-auto max-w-4xl space-y-5">
        <Link to="/browse/languages" className="font-bold underline">
          Browse languages
        </Link>
        <h1 className="font-headline text-4xl font-black">
          {result.kind === "not-found" ? "Language page not found" : "Station directory temporarily unavailable"}
        </h1>
        {result.kind === "unavailable" && (
          <button className="font-bold underline" onClick={() => router.invalidate()}>
            Try again
          </button>
        )}
      </main>
    );
  }

  const { language, events, page } = result;
  const pages = Math.ceil(language.count / RECENT_STATION_LIMIT);
  const start = (page - 1) * RECENT_STATION_LIMIT + 1;
  const end = start + events.length - 1;
  const description =
    pages > 1
      ? `Showing ${start.toLocaleString()}–${end.toLocaleString()} of ${language.count.toLocaleString()} stations · Newest first`
      : `${language.count.toLocaleString()} ${language.count === 1 ? "station" : "stations"} · Newest first`;
  const pageSearch = (number: number) => (number > 1 ? { page: number } : {});

  return (
    <main className="mx-auto max-w-4xl space-y-5">
      <div className="flex flex-wrap gap-4 text-sm font-bold">
        <Link to="/browse/languages" className="underline">
          Browse languages
        </Link>
        <Link to="/browse/genres" className="underline">
          Browse genres
        </Link>
      </div>
      <h1 className="font-headline text-4xl font-black tracking-tight [overflow-wrap:anywhere]">
        {language.name} radio stations
      </h1>
      <PublicStationList events={events} description={description} playLabel={`Play ${language.name}`} preferHealthy />
      {pages > 1 && (
        <nav aria-label={`${language.name} station pages`} className="flex flex-wrap items-center justify-between gap-4 pt-2">
          {page > 1 ? (
            <Link to="/language/$slug" params={{ slug: language.slug }} search={pageSearch(page - 1)} className="font-bold underline">
              Previous page
            </Link>
          ) : (
            <span />
          )}
          <span className="text-sm font-bold">
            Page {page} of {pages}
          </span>
          {page < pages ? (
            <Link to="/language/$slug" params={{ slug: language.slug }} search={pageSearch(page + 1)} className="font-bold underline">
              Next page
            </Link>
          ) : (
            <span />
          )}
        </nav>
      )}
    </main>
  );
}
