export const DEFAULT_INDEXNOW_SITE = "https://wavefunc.live";
export const DEFAULT_INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
export const DEFAULT_INDEXNOW_KEY = "702c61255037b524298265eee32f02cc";
export const INDEXNOW_MAX_BATCH_SIZE = 10_000;

const VALID_KEY_RE = /^[a-zA-Z0-9-]{8,128}$/;

export interface IndexNowConfig {
  enabled: boolean;
  key: string;
  site: string;
  host: string;
  keyLocation: string;
  endpoint: string;
}

export interface IndexNowBatchResult {
  batchIndex: number;
  urlCount: number;
  status: number;
  ok: boolean;
  body?: string;
}

export interface IndexNowSubmitResult {
  submitted: number;
  skipped: boolean;
  reason?: string;
  batches: IndexNowBatchResult[];
}

export function isValidIndexNowKey(value: string): boolean {
  return VALID_KEY_RE.test(value);
}

export function getIndexNowConfig(env: Record<string, string | undefined> = process.env): IndexNowConfig {
  const rawEnabled = env.INDEXNOW_ENABLED?.trim().toLowerCase();
  const enabled = rawEnabled !== "false" && rawEnabled !== "0";
  const rawKey = env.INDEXNOW_KEY?.trim() || DEFAULT_INDEXNOW_KEY;
  const key = isValidIndexNowKey(rawKey) ? rawKey : "";
  const rawSite = env.INDEXNOW_SITE?.trim() || DEFAULT_INDEXNOW_SITE;
  const siteUrl = new URL(rawSite);
  const site = `${siteUrl.protocol}//${siteUrl.host}`;
  const endpoint = env.INDEXNOW_ENDPOINT?.trim() || DEFAULT_INDEXNOW_ENDPOINT;
  return {
    enabled: enabled && Boolean(key),
    key,
    site,
    host: siteUrl.host,
    keyLocation: `${site}/${key}.txt`,
    endpoint,
  };
}

/** Serve the IndexNow ownership verification file at `/<key>.txt`. */
export function serveIndexNowKey(
  req: Request,
  env: Record<string, string | undefined> = process.env,
): Response | undefined {
  const config = getIndexNowConfig(env);
  if (!config.enabled) return undefined;
  const pathname = new URL(req.url).pathname;
  if (pathname !== `/${config.key}.txt`) return undefined;
  return new Response(req.method === "HEAD" ? null : config.key, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** Resolve relative paths, deduplicate, strip fragments, and enforce the IndexNow same-host requirement. */
export function normalizeIndexNowUrls(
  urls: Iterable<string>,
  site: string = DEFAULT_INDEXNOW_SITE,
): string[] {
  const base = new URL(site);
  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const raw of urls) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const parsed = trimmed.startsWith("/") ? new URL(trimmed, base) : new URL(trimmed);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
      if (parsed.host !== base.host) continue;
      parsed.hash = "";
      const href = parsed.href;
      if (!seen.has(href)) {
        seen.add(href);
        normalized.push(href);
      }
    } catch {
      // Ignore malformed URLs so one bad input never blocks valid submissions.
    }
  }

  return normalized;
}

export function chunkIndexNowUrls(
  urls: readonly string[],
  batchSize: number = INDEXNOW_MAX_BATCH_SIZE,
): string[][] {
  const size = Math.max(1, Math.min(batchSize, INDEXNOW_MAX_BATCH_SIZE));
  const batches: string[][] = [];
  for (let i = 0; i < urls.length; i += size) {
    batches.push(urls.slice(i, i + size));
  }
  return batches;
}

export async function submitIndexNowUrls(
  urls: Iterable<string>,
  options: {
    config?: IndexNowConfig;
    batchSize?: number;
    dryRun?: boolean;
    fetchImpl?: typeof fetch;
    batchDelayMs?: number;
  } = {},
): Promise<IndexNowSubmitResult> {
  const config = options.config ?? getIndexNowConfig();
  if (!config.enabled) {
    return { submitted: 0, skipped: true, reason: "IndexNow is disabled or key is invalid", batches: [] };
  }

  const normalized = normalizeIndexNowUrls(urls, config.site);
  if (normalized.length === 0) {
    return { submitted: 0, skipped: true, reason: "No valid same-host URLs to submit", batches: [] };
  }

  const chunks = chunkIndexNowUrls(normalized, options.batchSize);
  if (options.dryRun) {
    return {
      submitted: normalized.length,
      skipped: false,
      batches: chunks.map((chunk, batchIndex) => ({
        batchIndex,
        urlCount: chunk.length,
        status: 0,
        ok: true,
      })),
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const delayMs = options.batchDelayMs ?? 250;
  const batches: IndexNowBatchResult[] = [];
  let submitted = 0;

  for (let i = 0; i < chunks.length; i++) {
    const urlList = chunks[i]!;
    if (i > 0 && delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    const payload = {
      host: config.host,
      key: config.key,
      keyLocation: config.keyLocation,
      urlList,
    };

    const res = await fetchFn(config.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(payload),
    });

    const ok = res.status === 200 || res.status === 202;
    const body = ok ? undefined : (await res.text().catch(() => "")).slice(0, 300);
    batches.push({
      batchIndex: i,
      urlCount: urlList.length,
      status: res.status,
      ok,
      body,
    });
    if (ok) submitted += urlList.length;
  }

  return { submitted, skipped: false, batches };
}
