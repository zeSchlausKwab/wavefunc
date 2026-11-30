import { createFileRoute, Link, redirect, useRouter } from "@tanstack/react-router";
import { loadDirectory } from "../lib/publicDirectory";
import { parseGenrePage, RECENT_STATION_LIMIT } from "../lib/genres";
import { countryPath, normalizeCountryCode } from "../lib/taxonomy";
import { PublicStationList } from "../components/PublicStationList";

export const Route = createFileRoute("/country/$code")({
  validateSearch: (search): { page?: number } =>
    search.page === undefined ? {} : { page: parseGenrePage(search.page) ?? 0 },
  loaderDeps: ({ search }) => ({ page: search.page }),
  loader: async ({ params, deps, abortController }) => {
    const normalized = normalizeCountryCode(params.code);
    if (normalized && params.code !== normalized) {
      throw redirect({
        to: "/country/$code",
        params: { code: normalized },
        search: deps.page && deps.page > 1 ? { page: deps.page } : {},
        replace: true,
      });
    }
    const path = countryPath(params.code, deps.page ?? 1);
    if (deps.page === 0) return { kind: "not-found" as const, path };
    const result = await loadDirectory(path, abortController.signal);
    if (deps.page === 1 && result.kind === "country") {
      throw redirect({ to: "/country/$code", params: { code: result.country.code }, search: {}, replace: true });
    }
    return result;
  },
  staleTime: 60_000,
  component: CountryDirectory,
});

function CountryDirectory() {
  const result = Route.useLoaderData();
  const router = useRouter();
  if (result.kind !== "country") {
    return (
      <main className="mx-auto max-w-4xl space-y-5">
        <Link to="/browse/countries" className="font-bold underline">
          Browse countries
        </Link>
        <h1 className="font-headline text-4xl font-black">
          {result.kind === "not-found" ? "Country page not found" : "Station directory temporarily unavailable"}
        </h1>
        {result.kind === "unavailable" && (
          <button className="font-bold underline" onClick={() => router.invalidate()}>
            Try again
          </button>
        )}
      </main>
    );
  }

  const { country, events, page } = result;
  const pages = Math.ceil(country.count / RECENT_STATION_LIMIT);
  const start = (page - 1) * RECENT_STATION_LIMIT + 1;
  const end = start + events.length - 1;
  const description =
    pages > 1
      ? `Showing ${start.toLocaleString()}–${end.toLocaleString()} of ${country.count.toLocaleString()} stations · Newest first`
      : `${country.count.toLocaleString()} ${country.count === 1 ? "station" : "stations"} · Newest first`;
  const pageSearch = (number: number) => (number > 1 ? { page: number } : {});

  return (
    <main className="mx-auto max-w-4xl space-y-5">
      <div className="flex flex-wrap gap-4 text-sm font-bold">
        <Link to="/browse/countries" className="underline">
          Browse countries
        </Link>
        <Link to="/browse/genres" className="underline">
          Browse genres
        </Link>
      </div>
      <h1 className="font-headline text-4xl font-black tracking-tight [overflow-wrap:anywhere]">
        {country.name} radio stations
      </h1>
      <PublicStationList events={events} description={description} playLabel={`Play ${country.name}`} preferHealthy />
      {pages > 1 && (
        <nav aria-label={`${country.name} station pages`} className="flex flex-wrap items-center justify-between gap-4 pt-2">
          {page > 1 ? (
            <Link to="/country/$code" params={{ code: country.code }} search={pageSearch(page - 1)} className="font-bold underline">
              Previous page
            </Link>
          ) : (
            <span />
          )}
          <span className="text-sm font-bold">
            Page {page} of {pages}
          </span>
          {page < pages ? (
            <Link to="/country/$code" params={{ code: country.code }} search={pageSearch(page + 1)} className="font-bold underline">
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
