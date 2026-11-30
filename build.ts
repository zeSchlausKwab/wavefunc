#!/usr/bin/env bun
import plugin from "bun-plugin-tailwind";
import { existsSync } from "fs";
import { rm, cp, mkdir } from "fs/promises";
import path from "path";
import { isLocalRelayUrl } from "./src/config/relayPolicy";
import { defaultMetadataServerPubkey } from "./src/config/serverIdentity";
import { ensureHtmlEntrypoint } from "./scripts/ensure-html-entrypoint";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`
🏗️  Bun Build Script

Usage: bun run build.ts [options]

Common Options:
  --outdir <path>          Output directory (default: "dist")
  --minify                 Enable minification (or --minify.whitespace, --minify.syntax, etc)
  --sourcemap <type>      Sourcemap type: none|linked|inline|external
  --target <target>        Build target: browser|bun|node
  --format <format>        Output format: esm|cjs|iife
  --splitting              Enable code splitting
  --packages <type>        Package handling: bundle|external
  --public-path <path>     Public path for assets
  --env <mode>             Environment handling: inline|disable|prefix*
  --conditions <list>      Package.json export conditions (comma separated)
  --external <list>        External packages (comma separated)
  --banner <text>          Add banner text to output
  --footer <text>          Add footer text to output
  --define <obj>           Define global constants (e.g. --define.VERSION=1.0.0)
  --help, -h               Show this help message

Example:
  bun run build.ts --outdir=dist --minify --sourcemap=linked --external=react,react-dom
`);
  process.exit(0);
}

const toCamelCase = (str: string): string => str.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());

const parseValue = (value: string): any => {
  if (value === "true") return true;
  if (value === "false") return false;

  if (/^\d+$/.test(value)) return parseInt(value, 10);
  if (/^\d*\.\d+$/.test(value)) return parseFloat(value);

  if (value.includes(",")) return value.split(",").map(v => v.trim());

  return value;
};

function parseArgs(): Partial<Bun.BuildConfig> {
  const config: Record<string, unknown> = Object.create(null);
  const args = process.argv.slice(2);

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (!arg.startsWith("--")) continue;

    if (arg.startsWith("--no-")) {
      const key = toCamelCase(arg.slice(5));
      config[key] = false;
      continue;
    }

    if (!arg.includes("=") && (i === args.length - 1 || args[i + 1]?.startsWith("--"))) {
      const key = toCamelCase(arg.slice(2));
      config[key] = true;
      continue;
    }

    let key: string;
    let value: string;

    if (arg.includes("=")) {
      const separator = arg.indexOf("=");
      key = arg.slice(2, separator);
      value = arg.slice(separator + 1);
    } else {
      key = arg.slice(2);
      value = args[++i] ?? "";
    }

    key = toCamelCase(key);

    if (key.includes(".")) {
      const [parentKey, childKey] = key.split(".");
      if (!parentKey || !childKey) throw new Error(`Invalid build option: ${key}`);
      const parent = config[parentKey];
      const nested = parent && typeof parent === "object"
        ? parent as Record<string, unknown>
        : Object.create(null) as Record<string, unknown>;
      nested[childKey] = parseValue(value);
      config[parentKey] = nested;
    } else {
      config[key] = parseValue(value);
    }
  }

  return config as Partial<Bun.BuildConfig>;
}

const formatFileSize = (bytes: number): string => {
  const units = ["B", "KB", "MB", "GB"];
  let size = bytes;
  let unitIndex = 0;

  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex++;
  }

  return `${size.toFixed(2)} ${units[unitIndex]}`;
};

console.log("\n🚀 Starting build process...\n");

const cliConfig = parseArgs();
const outdir = cliConfig.outdir || path.join(process.cwd(), "dist");

if (existsSync(outdir)) {
  console.log(`🗑️ Cleaning previous build at ${outdir}`);
  await rm(outdir, { recursive: true, force: true });
}

const start = performance.now();

// Bun loads the developer's local .env automatically. Do not bake a loopback
// relay from that file into portable application assets: on a physical phone,
// localhost is the phone itself. Leaving it undefined lets the runtime choose
// the correct relay for the platform while still honoring explicit public
// relay overrides used by release builds and CI.
const configuredRelayUrl = process.env.RELAY_URL?.trim();
const isLoopbackRelayUrl = configuredRelayUrl
  ? isLocalRelayUrl(configuredRelayUrl)
  : false;
const appStage = process.env.APP_STAGE === "development" ? "development" : "production";
const definedRelayUrl =
  configuredRelayUrl && (appStage === "development" || !isLoopbackRelayUrl)
    ? JSON.stringify(configuredRelayUrl)
    : "undefined";

const entrypoints = [...new Bun.Glob("**.html").scanSync("src")]
  .map(a => path.resolve("src", a))
  .filter(dir => !dir.includes("node_modules"));
console.log(`📄 Found ${entrypoints.length} HTML ${entrypoints.length === 1 ? "file" : "files"} to process\n`);

const result = await Bun.build({
  entrypoints,
  outdir,
  plugins: [plugin],
  minify: true,
  // Enable ESM code splitting and verify the HTML entry script below so
  // Bun 1.3.11 never wires a lazy dependency chunk into dist/index.html.
  splitting: true,
  target: "browser",
  // The HTML entrypoint is authored with relative references so Bun can
  // resolve it, but emitted chunks must load from the origin on nested routes.
  publicPath: "/",
  // Production web/native bundles are public artifacts. Keep source maps out
  // of releases unless a developer opts in with --sourcemap=linked.
  sourcemap: "none",
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
    "process.env.APP_STAGE": JSON.stringify(appStage),
    // Only inject an explicit override; platform fallback happens at runtime.
    "process.env.RELAY_URL": definedRelayUrl,
    // Public observer identity has a stage-aware checked-in default so release
    // builds remain functional even when CI provides no optional override.
    "process.env.METADATA_SERVER_PUBKEY": JSON.stringify(
      process.env.METADATA_SERVER_PUBKEY ||
        defaultMetadataServerPubkey(appStage),
    ),
    "process.env.METADATA_CLIENT_KEY": JSON.stringify(process.env.METADATA_CLIENT_KEY || "5c81bffa8303bbd7726d6a5a1170f3ee46de2addabefd6a735845166af01f5c0"),
  },
  ...cliConfig,
});

const end = performance.now();

const publicPath = typeof cliConfig.publicPath === "string" ? cliConfig.publicPath : "/";
const entrypointCheck = await ensureHtmlEntrypoint(result.outputs, publicPath);
if (entrypointCheck.corrected) {
  console.log(`🔧 Repaired HTML entrypoint in ${path.relative(process.cwd(), entrypointCheck.htmlPath)} -> ${entrypointCheck.scriptPath}`);
}

const outputTable = result.outputs.map(output => ({
  File: path.relative(process.cwd(), output.path),
  Type: output.kind,
  Size: formatFileSize(output.size),
}));

console.table(outputTable);

// Copy .well-known directory to dist
const wellKnownSrc = path.join(process.cwd(), "src", ".well-known");
const wellKnownDest = path.join(outdir, ".well-known");

if (existsSync(wellKnownSrc)) {
  console.log(`\n📋 Copying .well-known directory to ${wellKnownDest}`);
  await mkdir(wellKnownDest, { recursive: true });
  await cp(wellKnownSrc, wellKnownDest, { recursive: true });
}

// Copy public/ assets to dist (manifest, icons, etc.)
const publicSrc = path.join(process.cwd(), "public");
if (existsSync(publicSrc)) {
  console.log(`📋 Copying public/ assets to ${outdir}`);
  await cp(publicSrc, outdir, { recursive: true });
}

const buildTime = (end - start).toFixed(2);

console.log(`\n✅ Build completed in ${buildTime}ms\n`);
