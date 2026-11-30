#!/usr/bin/env bun
/**
 * Publish NIP-89 Application Handler events (kind 31990) for WaveFunc Radio.
 *
 * Defaults to --dry-run (prints signed events without broadcasting).
 * Pass --publish to broadcast to public Nostr relays.
 *
 * Usage:
 *   bun scripts/publish-nip89.ts                 # dry-run
 *   bun scripts/publish-nip89.ts --publish       # broadcast to default relays
 *   bun scripts/publish-nip89.ts --publish --relays=wss://relay.primal.net,wss://relay.snort.social
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hexToBytes } from "@noble/hashes/utils.js";
import { decode, naddrEncode, npubEncode } from "nostr-tools/nip19";
import { finalizeEvent, getPublicKey, verifyEvent, type EventTemplate, type NostrEvent } from "nostr-tools/pure";

const DEFAULT_RELAYS = [
  "wss://relay.primal.net",
  "wss://relay.snort.social",
  "wss://relay.nos.social",
  "wss://relay.ditto.pub",
  "wss://offchain.pub",
  "wss://nostr.bitcoiner.social",
  "wss://relay.nostr.wirednet.jp",
  "wss://relay.damus.io",
  "wss://nos.lol",
];

const APP_METADATA = {
  name: "WaveFunc Radio",
  display_name: "WaveFunc Radio",
  about:
    "Open-source Nostr internet radio directory and live player indexing 40,000+ stations (kind 31237). Stream live in browser, terminal (wf), desktop, and Android.",
  picture: "https://wavefunc.live/images/logo.png",
  banner: "https://wavefunc.live/images/og-image.png",
  website: "https://wavefunc.live",
  nip05: "Wavefunc@wavefunc.live",
  lud16: "schlauskwab@minibits.cash",
};

function readKeyFromEnvFile(filePath: string): string | undefined {
  if (!existsSync(filePath)) return undefined;
  const text = readFileSync(filePath, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const match = /^APP_PRIVATE_KEY=(.+)$/.exec(line.trim());
    if (match?.[1]) {
      return match[1].trim().replace(/^["']|["']$/g, "");
    }
  }
  return undefined;
}

function loadSecretKey(): Uint8Array {
  const raw =
    process.env.APP_PRIVATE_KEY?.trim() ||
    readKeyFromEnvFile(join(process.cwd(), ".env.production")) ||
    readKeyFromEnvFile(join(process.cwd(), ".env"));
  if (!raw) {
    throw new Error("APP_PRIVATE_KEY not found in environment, .env.production, or .env");
  }
  if (raw.startsWith("nsec1")) {
    const decoded = decode(raw);
    if (decoded.type !== "nsec") throw new Error("Invalid nsec in APP_PRIVATE_KEY");
    return decoded.data;
  }
  if (!/^[0-9a-f]{64}$/i.test(raw)) {
    throw new Error("APP_PRIVATE_KEY must be a 64-char hex key or nsec1...");
  }
  return hexToBytes(raw);
}

export function buildWaveFuncHandlerTemplates(createdAt = Math.floor(Date.now() / 1000)): EventTemplate[] {
  return [
    {
      kind: 31990,
      created_at: createdAt,
      tags: [
        ["d", "wavefunc-radio-stations"],
        ["k", "31237"],
        ["web", "https://wavefunc.live/station/<bech32>", "naddr"],
        ["web", "https://wavefunc.live/station/<bech32>", "nevent"],
        ["web", "https://wavefunc.live/station/<bech32>", "note"],
        ["web", "https://wavefunc.live/station/<bech32>"],
        ["r", "https://wavefunc.live"],
        ["r", "https://github.com/zeSchlausKwab/wavefunc"],
        ["alt", "WaveFunc Radio — NIP-89 application handler for kind 31237 internet radio stations"],
      ],
      content: JSON.stringify(APP_METADATA),
    },
  ];
}

interface PublishOutcome {
  relay: string;
  ok: boolean;
  message: string;
}

function publishToRelay(relay: string, event: NostrEvent, timeoutMs = 7000): Promise<PublishOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean, message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      resolve({ relay, ok, message });
    };
    const ws = new WebSocket(relay);
    const timer = setTimeout(() => finish(false, "timeout"), timeoutMs);
    ws.onopen = () => {
      ws.send(JSON.stringify(["EVENT", event]));
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as unknown[];
        if (msg[0] === "OK" && msg[1] === event.id) {
          finish(Boolean(msg[2]), String(msg[3] ?? ""));
        } else if (msg[0] === "NOTICE") {
          // Wait briefly for OK, unless notice is the only response
        }
      } catch {
        // Ignore malformed frames
      }
    };
    ws.onerror = (err) => {
      finish(false, err instanceof Error ? err.message : "connection error");
    };
  });
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const shouldPublish = args.includes("--publish");
  const relaysArg = args.find((a) => a.startsWith("--relays="))?.slice("--relays=".length);
  const relays = relaysArg
    ? relaysArg.split(",").map((r) => r.trim()).filter(Boolean)
    : DEFAULT_RELAYS;

  const secretKey = loadSecretKey();
  const pubkey = getPublicKey(secretKey);
  const events = buildWaveFuncHandlerTemplates().map((tpl) => {
    const signed = finalizeEvent(tpl, secretKey);
    if (!verifyEvent(signed)) throw new Error("Signature verification failed");
    return signed;
  });

  console.log(`Publisher pubkey: ${pubkey} (${npubEncode(pubkey)})`);
  console.log(`Mode: ${shouldPublish ? "PUBLISH" : "DRY-RUN (pass --publish to broadcast)"}`);
  console.log(`Events: ${events.length}`);

  for (const event of events) {
    const dTag = event.tags.find((t) => t[0] === "d")?.[1] ?? "";
    const naddr = naddrEncode({ kind: event.kind, pubkey: event.pubkey, identifier: dTag });
    console.log(`\n--- Handler d=${dTag} (${naddr}) ---`);
    console.log(JSON.stringify(event, null, 2));

    if (shouldPublish) {
      const results = await Promise.all(relays.map((relay) => publishToRelay(relay, event)));
      const accepted = results.filter((r) => r.ok);
      for (const r of results) {
        console.log(`  [${r.ok ? "OK" : "FAIL"}] ${r.relay}${r.message ? ` — ${r.message}` : ""}`);
      }
      console.log(`Accepted by ${accepted.length}/${results.length} relays.`);
      if (accepted.length === 0) process.exitCode = 1;
    }
  }
}
