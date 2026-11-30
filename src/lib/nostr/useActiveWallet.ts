import { useCallback, useEffect, useState } from "react";
import type { IAccount } from "applesauce-accounts";
import type { WavefuncWallet } from "./wallet";
import { getWalletRelayUrls } from "../../config/nostr";
import { eventStore, relayPool } from "./store";
import { withRelayAuthentication } from "./transport";

/** Owns one wallet session per account, including startup failure and retry. */
export function useActiveWallet(account: IAccount | null | undefined) {
  const [session, setSession] = useState<{
    account: IAccount;
    wallet: WavefuncWallet | null;
    error: Error | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const restart = useCallback(() => setAttempt(n => n + 1), []);
  useEffect(() => {
    if (!account) { setSession(null); return; }
    let cancelled = false;
    let instance: WavefuncWallet | null = null;
    void Promise.all([
      import("./wallet"),
      import("./walletCouchRuntime"),
      import("./protectedDecryptionCache"),
    ]).then(async ([{ WavefuncWallet }, { couch, migrateLegacyCouch }, { ProtectedDecryptionCache }]) => {
      if (cancelled) return;
      const cache = new ProtectedDecryptionCache(account.pubkey);
      instance = new WavefuncWallet({
        pubkey: account.pubkey,
        signer: account.signer,
        pool: withRelayAuthentication(relayPool, account.signer, account.pubkey),
        decryptionCache: cache,
        eventStore, couch, relays: getWalletRelayUrls(), autoUnlock: false,
      });
      setSession({ account, wallet: instance, error: null });
      await Promise.all([migrateLegacyCouch(), cache.ready]);
      if (!cancelled) {
        // An existing cache must be unlocked before the signer is asked to decrypt history.
        instance.setAutoUnlock(cache.state$.value !== "locked");
        await instance.start();
      }
    }).catch(cause => {
      if (!cancelled) setSession({ account, wallet: instance,
        error: cause instanceof Error ? cause : new Error(String(cause)) });
    });
    return () => { cancelled = true; if (instance) instance.stop(); };
  }, [account, attempt]);
  // A different signer for the same pubkey also owns a different wallet session.
  const current = session?.account === account ? session : null;
  return { wallet: current?.wallet ?? null, error: current?.error ?? null, restart };
}
