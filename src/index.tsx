import { serve, file } from "bun";
import { join, resolve } from "path";
import { verifyNIP98Auth } from "./lib/nip98";
import { getPublicKey } from "nostr-tools/pure";
import { hexToBytes } from "@noble/hashes/utils.js";
import { isStaticAssetPath } from "./lib/http/spaFallback";
import { createPublicCatalog } from "./lib/server/publicCatalog";
import { scheduleDirectoryRefresh } from "./lib/server/refreshDirectory";
import { serveStationTrackHistory } from "./lib/server/stationTrackHistory";
import { servePublicRoute } from "./lib/server/publicRoutes";

const isProduction = process.env.NODE_ENV === "production";

console.log(
  `Starting server in ${isProduction ? "production" : "development"} mode`
);
console.log(`NODE_ENV: ${process.env.NODE_ENV}`);

// Get the expected pubkey for migration auth
const APP_PRIVATE_KEY = process.env.APP_PRIVATE_KEY;
const EXPECTED_PUBKEY = APP_PRIVATE_KEY
  ? getPublicKey(hexToBytes(APP_PRIVATE_KEY))
  : undefined;

// Simple in-memory lock/rate limit for authenticated maintenance endpoints.
const maintenanceLock = { isRunning: false, lastRun: 0 };

async function servePublicOrDistFile(
  filename: string,
  contentType: string,
): Promise<Response> {
  for (const dir of ["public", "dist"]) {
    const candidate = file(join(process.cwd(), dir, filename));
    if (await candidate.exists()) {
      return new Response(candidate, {
        headers: {
          "Content-Type": contentType,
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
  }
  return new Response("Not found", { status: 404 });
}

// Define route handlers that work in both modes
const apiRoutes: Record<string, any> = {
  "/install.sh": {
    async GET(_req: Request) {
      return servePublicOrDistFile(
        "install.sh",
        "text/x-shellscript; charset=utf-8",
      );
    },
  },
  "/install.ps1": {
    async GET(_req: Request) {
      return servePublicOrDistFile("install.ps1", "text/plain; charset=utf-8");
    },
  },
  "/api/station-tracks": { GET: (request: Request) => serveStationTrackHistory(request) },
  "/api/migrate": {
    async POST(req: Request) {
      // Check if migration is already running (prevent concurrent migrations)
      if (maintenanceLock.isRunning) {
        return Response.json(
          { error: "Another maintenance task is already in progress" },
          { status: 429 }
        );
      }

      // Rate limit: minimum 60 seconds between migrations
      const now = Date.now();
      if (now - maintenanceLock.lastRun < 60000) {
        return Response.json(
          { error: "Please wait before starting another maintenance task" },
          { status: 429 }
        );
      }

      // Verify NIP-98 authentication
      const authHeader = req.headers.get("Authorization");
      const url = new URL(req.url);

      // Handle reverse proxy (Caddy sends X-Forwarded-Proto)
      const proto =
        req.headers.get("X-Forwarded-Proto") || url.protocol.replace(":", "");
      const host = req.headers.get("X-Forwarded-Host") || url.host;
      const fullUrl = `${proto}://${host}${url.pathname}`;

      // Parse request body for validation
      const bodyText = await req.text();
      const body = bodyText ? JSON.parse(bodyText) : undefined;

      // Verify NIP-98 auth token
      const authEvent = await verifyNIP98Auth(
        authHeader,
        fullUrl,
        "POST",
        EXPECTED_PUBKEY,
        body
      );

      if (!authEvent) {
        return Response.json(
          { error: "Unauthorized - Invalid NIP-98 authentication" },
          { status: 401 }
        );
      }

      // Set migration lock
      maintenanceLock.isRunning = true;
      maintenanceLock.lastRun = now;

      // Parse request body for migration parameters
      let count = 500;
      let relayUrl = process.env.RELAY_URL || "ws://localhost:3334";
      let reset = false;

      // Validate and sanitize inputs
      if (body?.count) {
        const parsedCount = parseInt(body.count);
        // Limit to reasonable range to prevent DoS
        if (!isNaN(parsedCount) && parsedCount > 0 && parsedCount <= 100000) {
          count = parsedCount;
        }
      }

      if (body?.relayUrl) {
        // Validate relay URL format (must be ws:// or wss://)
        const urlStr = body.relayUrl.toString();
        if (
          urlStr.match(
            /^wss?:\/\/[a-zA-Z0-9.-]+(:[0-9]+)?(\/[a-zA-Z0-9._-]*)?$/
          )
        ) {
          relayUrl = urlStr;
        } else {
          return Response.json(
            { error: "Invalid relay URL format" },
            { status: 400 }
          );
        }
      }

      if (body?.reset === true) {
        reset = true;
      }

      // Reset relay if requested
      if (reset) {
        console.log("⚠️  Resetting relay...");

        // Kill relay process(es)
        try {
          // Kill processes on port 3334
          await Bun.spawn([
            "bash",
            "-c",
            "lsof -ti:3334 | xargs kill -9 2>/dev/null || true",
          ]).exited;

          // Kill any go run relay processes
          await Bun.spawn(["pkill", "-f", "go run.*relay"], {
            stderr: "ignore",
            stdout: "ignore",
          }).exited;

          console.log("✅ Relay processes killed");
        } catch (error) {
          console.log(
            "⚠️  Could not kill relay processes (may not be running)"
          );
        }

        // Delete database and search index
        try {
          const fs = await import("fs/promises");
          const path = await import("path");

          const dbPath = path.join(process.cwd(), "relay/data/events");
          const searchPath = path.join(process.cwd(), "relay/data/search");

          await fs.rm(dbPath, { recursive: true, force: true });
          await fs.rm(searchPath, { recursive: true, force: true });
          // Note: do NOT recreate searchPath — bleve requires the directory to not exist on first run

          console.log("✅ Database and search index deleted");
        } catch (error) {
          console.log("⚠️  Could not delete database files:", error);
        }

        // Wait for pm2 to auto-restart the relay after the kill
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }

      // Run migration in background
      const migrationProc = Bun.spawn(
        [
          "bun",
          "run",
          "scripts/migrate_legacy.ts",
          count.toString(),
          `--relay=${relayUrl}`,
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            APP_PRIVATE_KEY: APP_PRIVATE_KEY || "",
            RELAY_URL: relayUrl,
          },
          stdout: "pipe",
          stderr: "pipe",
        }
      );

      // Stream output back to client
      const stream = new ReadableStream({
        async start(controller) {
          const encoder = new TextEncoder();

          // Read stdout
          const reader = migrationProc.stdout.getReader();

          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              controller.enqueue(
                encoder.encode(new TextDecoder().decode(value))
              );
            }
          } catch (error) {
            controller.enqueue(encoder.encode(`\nError: ${error}\n`));
          }

          // Wait for process to complete
          const exitCode = await migrationProc.exited;
          controller.enqueue(
            encoder.encode(
              `\nMigration completed with exit code: ${exitCode}\n`
            )
          );
          controller.close();

          // Release maintenance lock
          maintenanceLock.isRunning = false;
        },
      });

      return new Response(stream, {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Transfer-Encoding": "chunked",
        },
      });
    },
  },

  "/api/reindex-search": {
    async POST(req: Request) {
      if (maintenanceLock.isRunning) {
        return Response.json(
          { error: "Another maintenance task is already in progress" },
          { status: 429 }
        );
      }

      const now = Date.now();
      if (now - maintenanceLock.lastRun < 60000) {
        return Response.json(
          { error: "Please wait before starting another maintenance task" },
          { status: 429 }
        );
      }

      const authHeader = req.headers.get("Authorization");
      const url = new URL(req.url);
      const proto =
        req.headers.get("X-Forwarded-Proto") || url.protocol.replace(":", "");
      const host = req.headers.get("X-Forwarded-Host") || url.host;
      const fullUrl = `${proto}://${host}${url.pathname}`;

      const bodyText = await req.text();
      const body = bodyText ? JSON.parse(bodyText) : undefined;

      const authEvent = await verifyNIP98Auth(
        authHeader,
        fullUrl,
        "POST",
        EXPECTED_PUBKEY,
        body
      );

      if (!authEvent) {
        return Response.json(
          { error: "Unauthorized - Invalid NIP-98 authentication" },
          { status: 401 }
        );
      }

      maintenanceLock.isRunning = true;
      maintenanceLock.lastRun = now;

      const reindexProc = Bun.spawn(
        ["./scripts/reindex-search.sh"],
        {
          cwd: process.cwd(),
          env: process.env,
          stdout: "pipe",
          stderr: "pipe",
        }
      );

      const stream = new ReadableStream({
        async start(controller) {
          const encoder = new TextEncoder();
          const stdoutReader = reindexProc.stdout.getReader();
          const stderrReader = reindexProc.stderr.getReader();

          const pipeReader = async (
            reader: ReadableStreamDefaultReader<Uint8Array>
          ) => {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              controller.enqueue(
                encoder.encode(new TextDecoder().decode(value))
              );
            }
          };

          try {
            await Promise.all([pipeReader(stdoutReader), pipeReader(stderrReader)]);
          } catch (error) {
            controller.enqueue(
              encoder.encode(`\nError while streaming reindex output: ${error}\n`)
            );
          }

          const exitCode = await reindexProc.exited;
          controller.enqueue(
            encoder.encode(`\nReindex completed with exit code: ${exitCode}\n`)
          );
          controller.close();
          maintenanceLock.isRunning = false;
        },
      });

      return new Response(stream, {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Transfer-Encoding": "chunked",
        },
      });
    },
  },

  "/api/app-pubkey": {
    async GET() {
      return Response.json({
        pubkey: EXPECTED_PUBKEY || null,
      });
    },
  },
};

// Add debug/template endpoints in development only
if (!isProduction) {
  apiRoutes["/api/hello"] = {
    async GET(_req: Request) {
      return Response.json({
        message: "Hello, world!",
        method: "GET",
      });
    },
    async PUT(_req: Request) {
      return Response.json({
        message: "Hello, world!",
        method: "PUT",
      });
    },
  };

  apiRoutes["/api/hello/:name"] = async (
    req: Bun.BunRequest<"/api/hello/:name">
  ) => {
    const name = req.params.name;
    return Response.json({
      message: `Hello, ${name}!`,
    });
  };

  apiRoutes["/api/debug/pubkey"] = {
    async GET() {
      return Response.json({
        hasPrivateKey: !!APP_PRIVATE_KEY,
        expectedPubkey: EXPECTED_PUBKEY || "NOT SET",
        nodeEnv: process.env.NODE_ENV,
      });
    },
  };

  apiRoutes["/api/debug/nip98"] = {
    async POST(req: Request) {
      const authHeader = req.headers.get("Authorization");
      const url = new URL(req.url);

      const proto =
        req.headers.get("X-Forwarded-Proto") || url.protocol.replace(":", "");
      const host = req.headers.get("X-Forwarded-Host") || url.host;
      const fullUrl = `${proto}://${host}${url.pathname}`;

      const authEvent = await verifyNIP98Auth(
        authHeader,
        fullUrl,
        "POST",
        EXPECTED_PUBKEY
      );

      return Response.json({
        success: !!authEvent,
        fullUrl,
        expectedPubkey: EXPECTED_PUBKEY,
        authEventPubkey: authEvent?.pubkey,
      });
    },
  };
}

// Start server
(async () => {
  const catalog = createPublicCatalog();
  scheduleDirectoryRefresh(catalog.directoryCompleted, catalog.directoryNeedsUpgrade);
  const getShell = () => file(join(process.cwd(), "dist", "index.html")).text();
  if (isProduction) {
    // Production: Serve static files from dist/ and public/ with proper caching & path guards
    const publicRoot = resolve(process.cwd(), "public");
    const distRoot = resolve(process.cwd(), "dist");

    const server = serve({
      routes: {
        ...apiRoutes,
        "/*": async (req) => {
          const url = new URL(req.url);
          const pathname = url.pathname;
          if (req.method !== "GET" && req.method !== "HEAD") {
            return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
          }
          const page = await servePublicRoute(req, catalog, getShell);
          if (page) return page;
          const relPath = pathname.replace(/^\/+/, "");

          // Try to serve from public/ first (for static assets like images)
          const publicPath = resolve(publicRoot, relPath);
          if (publicPath.startsWith(publicRoot + "/")) {
            const publicFile = file(publicPath);
            if (await publicFile.exists()) {
              const headers: Record<string, string> = {
                "Cache-Control": "public, max-age=3600",
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "strict-origin-when-cross-origin",
              };
              if (pathname.startsWith("/.well-known/")) {
                headers["Access-Control-Allow-Origin"] = "*";
              }
              return new Response(publicFile, { headers });
            }
          }

          // Try to serve from dist/ (built assets)
          const filePath = resolve(distRoot, relPath);
          if (filePath.startsWith(distRoot + "/")) {
            const staticFile = file(filePath);
            if (await staticFile.exists()) {
              const isHashed =
                pathname.startsWith("/chunk-") ||
                /-[a-z0-9]{8,}\.(js|css|woff2?|png|svg|ico)$/i.test(pathname);
              const cacheControl =
                pathname === "/index.html"
                  ? "no-cache"
                  : isHashed
                    ? "public, max-age=31536000, immutable"
                    : "public, max-age=3600";
              const headers: Record<string, string> = {
                "Cache-Control": cacheControl,
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "strict-origin-when-cross-origin",
              };
              if (pathname.startsWith("/.well-known/")) {
                headers["Access-Control-Allow-Origin"] = "*";
              }
              return new Response(staticFile, { headers });
            }
          }

          // An unknown JS/CSS/image request must be a real 404. Returning the
          // HTML shell here makes nested routes fail with a misleading syntax
          // error when an asset path is wrong or a stale bundle is requested.
          if (isStaticAssetPath(pathname) || pathname.startsWith("/api/")) {
            return new Response("Not found", {
              status: 404,
              headers: {
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "strict-origin-when-cross-origin",
              },
            });
          }

          // Other SPA routes remain available without advertising private pages to search engines.
          const knownRoute = ["/admin", "/community", "/crate", "/favorites", "/musicbrainz", "/settings", "/signals"]
            .includes(pathname.replace(/\/+$/, ""));
          return new Response(req.method === "HEAD" ? null : await getShell(), {
            status: knownRoute ? 200 : 404,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "X-Robots-Tag": "noindex",
              "Cache-Control": "no-cache",
              "X-Content-Type-Options": "nosniff",
              "Referrer-Policy": "strict-origin-when-cross-origin",
            },
          });
        },
      },
    });

    console.log(`🚀 Server running at ${server.url} (production)`);
  } else {
    // Development: Use Bun's bundler with HMR
    const index = (await import("./index.html")).default;

    const server = serve({
      routes: {
        ...apiRoutes,
        "/api/directory/*": async (req) =>
          (await servePublicRoute(req, catalog, getShell)) ?? new Response(null, { status: 404 }),
        // Serve static files from public/ directory
        "/images/*": async (req) => {
          const url = new URL(req.url);
          const filePath = join(process.cwd(), "public", url.pathname);
          const staticFile = file(filePath);

          if (await staticFile.exists()) {
            return new Response(staticFile);
          }

          return new Response("Not found", { status: 404 });
        },
        "/media/*": async (req) => {
          const url = new URL(req.url);
          const filePath = join(process.cwd(), "public", url.pathname);
          const staticFile = file(filePath);

          if (await staticFile.exists()) {
            return new Response(staticFile);
          }

          return new Response("Not found", { status: 404 });
        },
        // NIP-05 and other well-known files — must be served before the SPA catch-all
        "/.well-known/*": async (req) => {
          const url = new URL(req.url);
          const filePath = join(process.cwd(), "public", url.pathname);
          const staticFile = file(filePath);

          if (await staticFile.exists()) {
            return new Response(staticFile, {
              headers: { "Access-Control-Allow-Origin": "*" },
            });
          }

          return new Response("Not found", { status: 404 });
        },
        // Catch-all for SPA routing
        "/*": index,
      },

      development: {
        hmr: true,
        console: true,
      },
    });

    console.log(`🚀 Server running at ${server.url} (development)`);
  }
})();
