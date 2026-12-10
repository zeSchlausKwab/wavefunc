import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeEvent } from "nostr-tools/pure";
import {
  DEFAULT_INDEXNOW_KEY,
  chunkIndexNowUrls,
  getIndexNowConfig,
  normalizeIndexNowUrls,
  serveIndexNowKey,
  submitIndexNowUrls,
} from "../src/lib/server/indexNow";
import { importStations } from "../src/lib/server/directoryIndex";
import { servePublicRoute } from "../src/lib/server/publicRoutes";
import { publicStationPointer } from "../src/lib/publicPageMetadata";

const secret = new Uint8Array(32).fill(7);

function makeStation(id: string, name: string, createdAt: number) {
  return finalizeEvent(
    {
      kind: 31237,
      created_at: createdAt,
      tags: [
        ["d", id],
        ["name", name],
        ["countryCode", "DE"],
        ["c", "electronic", "genre"],
      ],
      content: JSON.stringify({
        description: `${name} live stream`,
        streams: [{ url: `https://stream.example/${id}.mp3`, primary: true }],
      }),
    },
    secret,
  );
}

describe("IndexNow protocol support", () => {
  test("public verification file matches default IndexNow key", () => {
    const fileText = readFileSync(
      join(import.meta.dir, "..", "public", `${DEFAULT_INDEXNOW_KEY}.txt`),
      "utf8",
    ).trim();
    expect(fileText).toBe(DEFAULT_INDEXNOW_KEY);
  });

  test("serves /<key>.txt for GET and HEAD and ignores non-matching paths", async () => {
    const keyRes = serveIndexNowKey(
      new Request(`https://wavefunc.live/${DEFAULT_INDEXNOW_KEY}.txt`),
    );
    expect(keyRes).toBeDefined();
    expect(keyRes!.status).toBe(200);
    expect(keyRes!.headers.get("content-type")).toContain("text/plain");
    expect(await keyRes!.text()).toBe(DEFAULT_INDEXNOW_KEY);

    const headRes = serveIndexNowKey(
      new Request(`https://wavefunc.live/${DEFAULT_INDEXNOW_KEY}.txt`, { method: "HEAD" }),
    );
    expect(headRes?.status).toBe(200);
    expect(await headRes!.text()).toBe("");

    expect(
      serveIndexNowKey(new Request("https://wavefunc.live/wrong-key.txt")),
    ).toBeUndefined();

    expect(
      serveIndexNowKey(
        new Request(`https://wavefunc.live/${DEFAULT_INDEXNOW_KEY}.txt`),
        { INDEXNOW_ENABLED: "false" },
      ),
    ).toBeUndefined();
  });

  test("servePublicRoute serves the IndexNow verification key file directly", async () => {
    const catalog = {
      station: async () => ({ status: "missing" as const }),
      profile: async () => ({ status: "missing" as const }),
      collection: async () => ({ status: "missing" as const }),
      genre: async () => ({ status: "missing" as const }),
      genres: async () => ({ status: "missing" as const }),
      sitemapBuckets: async () => ({ status: "missing" as const }),
      sitemapPaths: async () => ({ status: "missing" as const }),
    };

    const res = await servePublicRoute(
      new Request(`https://wavefunc.live/${DEFAULT_INDEXNOW_KEY}.txt`),
      catalog,
      async () => "<html></html>",
    );
    expect(res?.status).toBe(200);
    expect(await res!.text()).toBe(DEFAULT_INDEXNOW_KEY);
  });

  test("normalizes, deduplicates, strips fragments, and enforces same-host URLs", () => {
    const urls = normalizeIndexNowUrls([
      "/",
      "https://wavefunc.live/#top",
      "/apps",
      "https://wavefunc.live/apps",
      "https://evil.example/station/abc",
      "javascript:alert(1)",
      "/station/naddr1test#section",
    ]);
    expect(urls).toEqual([
      "https://wavefunc.live/",
      "https://wavefunc.live/apps",
      "https://wavefunc.live/station/naddr1test",
    ]);
  });

  test("chunks and posts IndexNow payloads to api.indexnow.org", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response("", { status: 202 });
    }) as typeof fetch;

    const config = getIndexNowConfig({
      INDEXNOW_KEY: "abcdef1234567890abcdef1234567890",
      INDEXNOW_SITE: "https://wavefunc.live",
    });

    const input = ["/a", "/b", "/c", "/d", "/e"];
    expect(chunkIndexNowUrls(input, 2)).toHaveLength(3);

    const result = await submitIndexNowUrls(input, {
      config,
      batchSize: 2,
      batchDelayMs: 0,
      fetchImpl: mockFetch,
    });

    expect(result.skipped).toBe(false);
    expect(result.submitted).toBe(5);
    expect(result.batches).toHaveLength(3);
    expect(result.batches.every((b) => b.ok && b.status === 202)).toBe(true);
    expect(requests[0]?.url).toBe("https://api.indexnow.org/indexnow");
    expect(requests[0]?.body).toEqual({
      host: "wavefunc.live",
      key: "abcdef1234567890abcdef1234567890",
      keyLocation: "https://wavefunc.live/abcdef1234567890abcdef1234567890.txt",
      urlList: ["https://wavefunc.live/a", "https://wavefunc.live/b"],
    });
  });

  test("importStations returns empty changedAddresses on cold build and tracks incremental add/update/delete deltas", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-indexnow-"));
    const dbPath = join(dir, "directory.sqlite");
    try {
      const s1 = makeStation("st-1", "Alpha FM", 1000);
      const s2 = makeStation("st-2", "Beta FM", 1001);

      const initial = await importStations(dbPath, [s1, s2]);
      expect(initial.stations).toBe(2);
      expect(initial.changedAddresses).toEqual([]);

      // Unchanged refresh emits zero deltas
      const unchanged = await importStations(dbPath, [s1, s2]);
      expect(unchanged.changedAddresses).toEqual([]);

      // Update s1, remove s2, add s3 -> all 3 addresses appear in delta
      const s1Updated = makeStation("st-1", "Alpha FM HD", 1010);
      const s3 = makeStation("st-3", "Gamma FM", 1011);
      const delta = await importStations(dbPath, [s1Updated, s3]);
      expect(delta.stations).toBe(2);
      expect(new Set(delta.changedAddresses)).toEqual(
        new Set([
          publicStationPointer(s1Updated),
          publicStationPointer(s2),
          publicStationPointer(s3),
        ]),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
