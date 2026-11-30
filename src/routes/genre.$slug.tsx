import { createFileRoute, Link, redirect, useRouter } from "@tanstack/react-router";
import { loadDirectory } from "../lib/publicDirectory";
import { genrePath, parseGenrePage, RECENT_STATION_LIMIT } from "../lib/genres";
import { PublicStationList } from "../components/PublicStationList";

export const Route = createFileRoute("/genre/$slug")({
  validateSearch: (search): { page?: number } =>
    search.page === undefined ? {} : { page: parseGenrePage(search.page) ?? 0 },
  loaderDeps: ({ search }) => ({ page: search.page }),
  loader: async ({ params, deps, abortController }) => {
    const path = genrePath(params.slug, deps.page ?? 1);
    if (deps.page === 0) return { kind: "not-found" as const, path };
    const result = await loadDirectory(path, abortController.signal);
    if (deps.page === 1 && result.kind === "genre") {
      throw redirect({ to: "/genre/$slug", params, search: {}, replace: true });
    }
    return result;
  },
  staleTime: 60_000,
  component: GenreDirectory,
});

function GenreDirectory() {
  const result = Route.useLoaderData();
  const router = useRouter();
  if (result.kind !== "genre") {
    return (
      <main className="mx-auto max-w-4xl space-y-5">
        <Link to="/browse/genres" className="font-bold underline">
          Browse genres
        </Link>
        <h1 className="font-headline text-4xl font-black">
          {result.kind === "not-found" ? "Genre page not found" : "Station directory temporarily unavailable"}
        </h1>
        {result.kind === "unavailable" && (
          <button className="font-bold underline" onClick={() => router.invalidate()}>
            Try again
          </button>
        )}
      </main>
    );
  }
  const { genre, events, page } = result;
  const pages = Math.ceil(genre.count / RECENT_STATION_LIMIT);
  const start = (page - 1) * RECENT_STATION_LIMIT + 1;
  const end = start + events.length - 1;
  const description =
    pages > 1
      ? `Showing ${start.toLocaleString()}–${end.toLocaleString()} of ${genre.count.toLocaleString()} listings · Newest first`
      : `${genre.count.toLocaleString()} ${genre.count === 1 ? "station" : "stations"} · Newest first`;
  const pageSearch = (number: number) => (number > 1 ? { page: number } : {});
  return (
    <main className="mx-auto max-w-4xl space-y-5">
      <Link to="/browse/genres" className="font-bold underline">
        Browse genres
      </Link>
      <h1 className="font-headline text-4xl font-black tracking-tight [overflow-wrap:anywhere]">
        {genre.name} radio stations
      </h1>
      <PublicStationList events={events} description={description} playLabel={`Play ${genre.name}`} preferHealthy />
      {pages > 1 && (
        <nav aria-label={`${genre.name} station pages`} className="flex flex-wrap items-center justify-between gap-4 pt-2">
          {page > 1 ? (
            <Link to="/genre/$slug" params={{ slug: genre.slug }} search={pageSearch(page - 1)} className="font-bold underline">
              Previous page
            </Link>
          ) : (
            <span />
          )}
          <span className="text-sm font-bold">
            Page {page} of {pages}
          </span>
          {page < pages ? (
            <Link to="/genre/$slug" params={{ slug: genre.slug }} search={pageSearch(page + 1)} className="font-bold underline">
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
