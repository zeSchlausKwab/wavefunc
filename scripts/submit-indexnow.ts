#!/usr/bin/env bun
import {
  DEFAULT_INDEXNOW_SITE,
  getIndexNowConfig,
  submitIndexNowUrls,
} from "../src/lib/server/indexNow";

function extractLocs(xml: string): string[] {
  const locs: string[] = [];
  const re = /<loc>([^<]+)<\/loc>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    const value = match[1]?.trim();
    if (value) {
      locs.push(
        value
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'"),
      );
    }
  }
  return locs;
}

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`);
  }
  return res.text();
}

async function collectUrlsFromSitemap(site: string, includeStations: boolean): Promise<string[]> {
  const indexXml = await fetchText(`${site}/sitemap.xml`);
  const childSitemaps = extractLocs(indexXml).filter((loc) =>
    includeStations ? true : !/\/sitemap-stations-/.test(loc),
  );

  const urls: string[] = [];
  const concurrency = 6;
  for (let i = 0; i < childSitemaps.length; i += concurrency) {
    const batch = childSitemaps.slice(i, i + concurrency);
    const pages = await Promise.all(batch.map((loc) => fetchText(loc)));
    for (const xml of pages) {
      urls.push(...extractLocs(xml));
    }
  }
  return urls;
}

async function main() {
  const args = process.argv.slice(2);
  let dryRun = false;
  let includeAll = false;
  let verifyKey = true;
  let siteOverride: string | undefined;
  const explicitUrls: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--all") {
      includeAll = true;
    } else if (arg === "--core") {
      includeAll = false;
    } else if (arg === "--no-verify-key") {
      verifyKey = false;
    } else if (arg === "--site" && args[i + 1]) {
      siteOverride = args[++i];
    } else if (arg.startsWith("--site=")) {
      siteOverride = arg.slice("--site=".length);
    } else if (arg === "--help" || arg === "-h") {
      console.log(`Usage: bun scripts/submit-indexnow.ts [options] [url ...]

Options:
  --core            Submit core pages + genre/country/language hubs from sitemap (default)
  --all             Submit all sitemap URLs including all station pages
  --dry-run         Print batch plan without calling IndexNow
  --site <origin>   Override site origin (default: ${DEFAULT_INDEXNOW_SITE})
  --no-verify-key   Skip pre-flight check of /<key>.txt
`);
      return;
    } else if (!arg.startsWith("-")) {
      explicitUrls.push(arg);
    }
  }

  const config = getIndexNowConfig({
    ...process.env,
    ...(siteOverride ? { INDEXNOW_SITE: siteOverride } : {}),
  });

  if (!config.enabled) {
    throw new Error("IndexNow is disabled or key is invalid.");
  }

  if (verifyKey && !dryRun) {
    const keyRes = await fetch(config.keyLocation);
    const keyBody = (await keyRes.text()).trim();
    if (!keyRes.ok || keyBody !== config.key) {
      throw new Error(
        `IndexNow key verification failed at ${config.keyLocation} (HTTP ${keyRes.status}). Deploy the key file first.`,
      );
    }
    console.log(`✓ Verified key file at ${config.keyLocation}`);
  }

  const urls =
    explicitUrls.length > 0
      ? explicitUrls
      : await collectUrlsFromSitemap(config.site, includeAll);

  console.log(
    `Preparing ${urls.length.toLocaleString()} URLs for ${config.host} (${dryRun ? "dry-run" : config.endpoint})...`,
  );

  const result = await submitIndexNowUrls(urls, { config, dryRun });
  if (result.skipped) {
    console.log(`Skipped: ${result.reason}`);
    return;
  }

  for (const batch of result.batches) {
    const label = dryRun ? "DRY-RUN" : `HTTP ${batch.status}`;
    console.log(
      `  Batch ${batch.batchIndex + 1}/${result.batches.length}: ${batch.urlCount.toLocaleString()} URLs -> ${label}${batch.body ? ` (${batch.body})` : ""}`,
    );
  }

  const failed = result.batches.filter((b) => !b.ok);
  if (failed.length > 0) {
    process.exitCode = 1;
    console.error(`❌ ${failed.length} batch(es) failed.`);
  } else {
    console.log(`✅ Submitted ${result.submitted.toLocaleString()} URLs to IndexNow.`);
  }
}

main().catch((error) => {
  console.error("❌ IndexNow submission failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
