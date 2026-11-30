// Side-effect: registers the wallet$ getter on the User cast so
// `castUser(pubkey, eventStore).wallet$` resolves to the NIP-60 wallet.
import "applesauce-wallet/casts";
import { LocalStorageCouch } from "applesauce-wallet/helpers";
import { WalletCouch, createCouchMigration } from "./walletCouch";

const COUCH_STORAGE_KEY = "wavefunc:cashu-couch";

interface WalletCouchGlobals {
  durableCouch?: WalletCouch;
  migrateCouch?: ReturnType<typeof createCouchMigration>;
}

const g = globalThis as typeof globalThis & { __wavefuncNostr?: WalletCouchGlobals };
g.__wavefuncNostr ??= {};

export const couch = (g.__wavefuncNostr.durableCouch ??= new WalletCouch());
export const migrateLegacyCouch = (g.__wavefuncNostr.migrateCouch ??=
  createCouchMigration(new LocalStorageCouch(COUCH_STORAGE_KEY), couch));
