/**
 * Supabase client for the ACTIVE server.
 *
 * The app can be connected to Shelf Cloud or to a customer's self-hosted
 * instance, each of which is a different Supabase project. The client is
 * therefore rebuildable at runtime rather than a module singleton — consumers
 * must call `getSupabase()` at use time and never capture the result in a
 * module-scope binding, or they will keep talking to the previous server.
 *
 * Sessions persist through the session storage of `./session-storage.ts`
 * rather than AsyncStorage, because a refresh token belongs in the keychain.
 * SecureStore rejects values the platform considers oversized, and a Supabase
 * session is long enough to be at risk, so values past 2000 characters are
 * split across numbered chunk keys and reassembled on read.
 *
 * @see ./server/active-server.ts — owns when the rebuild happens
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import {
  isSessionServerMismatched,
  type ServerConfig,
} from "./server/contract";
import { sessionStorageKey } from "./session-storage-keys";
import { createSessionBlock } from "./session-block";
import {
  createSessionStorage,
  type SecureKeyValueStore,
} from "./session-storage";
import { onBeforeSessionEnd } from "./server/session-end";
import {
  createTokenRefreshFetch,
  type SessionEnding,
} from "./token-refresh-fetch";

/**
 * Sessions a sign-out could not delete. Reads of their keys answer "nothing
 * stored" and delete them (see `./session-block.ts`).
 */
const sessionBlock = createSessionBlock(AsyncStorage);

/**
 * The key-value store sessions live in: SecureStore on the phone (a refresh
 * token belongs in the keychain), localStorage on web.
 */
const secureKeyValueStore: SecureKeyValueStore =
  Platform.OS === "web"
    ? {
        getItemAsync: async (key) =>
          typeof localStorage !== "undefined"
            ? localStorage.getItem(key)
            : null,
        setItemAsync: async (key, value) => {
          if (typeof localStorage !== "undefined") {
            localStorage.setItem(key, value);
          }
        },
        deleteItemAsync: async (key) => {
          if (typeof localStorage !== "undefined") localStorage.removeItem(key);
        },
      }
    : SecureStore;

/**
 * Session storage: the adapter supabase-js uses (values past 2000 characters
 * are chunked, the most iOS SecureStore accepts per item), plus the verified
 * delete and the sign-in preparation (see `./session-storage.ts`).
 */
const sessionStorage = createSessionStorage({
  store: secureKeyValueStore,
  block: sessionBlock,
  chunkSize: Platform.OS === "web" ? Number.POSITIVE_INFINITY : 2000,
  onError: (operation, key, error) => {
    if (__DEV__)
      console.error(`[SecureStore] ${operation}(${key}) failed:`, error);
  },
});

const secureStoreAdapter = sessionStorage.adapter;

/**
 * The live client. Replaced on a switch to another server or key, which is why
 * nothing outside this module may hold a reference to it.
 */
let client: SupabaseClient | null = null;

/**
 * URL the live client was built with. Tracked because `SupabaseClient` does not
 * expose it, and `apiFetch` asserts against it that the session it is about to
 * send belongs to the active server.
 */
let clientUrl: string | null = null;

/**
 * SecureStore key the live client keeps its session under. Set together with
 * {@link clientUrl}.
 */
let clientStorageKey: string | null = null;

/** The public anon key the live client was built with, beside its URL. */
let clientAnonKey: string | null = null;

/**
 * Tells the live client's token refreshes that its session is being ended.
 * Each client has its own, set together with {@link clientUrl}.
 */
let sessionEnding: SessionEnding | null = null;

// Reading the session renews an expired token, and at this point a failed
// refresh is still retried. Without a valid token supabase-js cannot ask the
// server to end the session.
onBeforeSessionEnd(async () => {
  await getSupabase().auth.getSession();
});

/**
 * Creates a client for one server, with the shared secure-storage adapter and
 * a fetch that keeps the session when a token refresh hits a server problem
 * (see `./token-refresh-fetch.ts`).
 *
 * @param supabaseUrl - The server's Supabase project URL.
 * @param supabaseAnonKey - That project's public anon key.
 * @returns A configured Supabase client.
 */
function createForServer(
  supabaseUrl: string,
  supabaseAnonKey: string
): SupabaseClient {
  const storageKey = sessionStorageKey(supabaseUrl);
  const ending = { signingOut: false, signingIn: new AbortController() };
  const created = createClient(supabaseUrl, supabaseAnonKey, {
    auth: {
      storage: secureStoreAdapter,
      storageKey,
      autoRefreshToken: true,
      persistSession: true,
      detectSessionInUrl: false,
    },
    global: { fetch: createTokenRefreshFetch(ending) },
  });
  // Every path that ends a session calls supabase-js's own sign-out last, after
  // any before-session-end tasks (`./server/session-end.ts`). Those need a
  // token, so until this call a failed refresh is still retried.
  const signOut = created.auth.signOut.bind(created.auth);
  created.auth.signOut = (options) => {
    ending.signingOut = true;
    return signOut(options);
  };

  // Recorded only once construction has succeeded. `createClient` validates the
  // URL and throws on a malformed one; setting this first would leave
  // `clientUrl` naming a server the live client is not connected to, and
  // `guardSessionServerMatch` — which compares exactly these two values — would
  // then agree with itself and wave the previous server's token through.
  clientUrl = supabaseUrl;
  clientStorageKey = storageKey;
  clientAnonKey = supabaseAnonKey;
  sessionEnding = ending;
  return created;
}

/** The parts of Supabase's answer about a token that callers read. */
export type AccessTokenCheck = {
  error: { status?: number; name?: string } | null;
};

/**
 * The client {@link checkAccessToken} asks through, with the URL and key it
 * was built for. One per project and reused: each Supabase client installs a
 * page visibility listener on web that nothing removes, so a client per check
 * would pile them up.
 */
let tokenChecker: {
  url: string;
  anonKey: string;
  client: SupabaseClient;
} | null = null;

/**
 * Asks Supabase whether it still accepts an access token, without touching
 * the live client's session.
 *
 * The question goes through a separate client for the same project that
 * keeps nothing: no stored session, no token refresh. The live client's
 * `getUser(token)` deletes the stored session when Supabase answers that the
 * session is gone, and by the time it answers that may be a newer session
 * than the one checked. Deciding what the answer means, and signing out, is
 * left to the caller.
 *
 * @param accessToken - The token to check
 * @returns Supabase's answer; `error` is null when it accepts the token, and
 *   also when no client exists yet (nothing to check against)
 */
export async function checkAccessToken(
  accessToken: string
): Promise<AccessTokenCheck> {
  if (!clientUrl || !clientAnonKey || !clientStorageKey) {
    return { error: null };
  }
  if (
    tokenChecker?.url !== clientUrl ||
    tokenChecker.anonKey !== clientAnonKey
  ) {
    tokenChecker = {
      url: clientUrl,
      anonKey: clientAnonKey,
      client: createClient(clientUrl, clientAnonKey, {
        auth: {
          // A key of its own, so it never reads or writes the live session.
          storageKey: `${clientStorageKey}-token-check`,
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      }),
    };
  }
  const { error } = await tokenChecker.client.auth.getUser(accessToken);
  return { error };
}

/**
 * Returns the Supabase client for the active server, creating it on first use
 * from the bundled Shelf Cloud credentials.
 *
 * Supabase namespaces its own session storage as `sb-<project-ref>-auth-token`,
 * derived from the URL, so sessions for two different servers cannot collide in
 * SecureStore.
 *
 * @returns The live client.
 */
export function getSupabase(): SupabaseClient {
  if (!client) {
    // why: the cloud credentials are read from process.env here AND in
    // `CLOUD_SERVER` (server/active-server.ts). That duplication is deliberate
    // — importing CLOUD_SERVER would make this module depend on
    // active-server.ts, which already depends on this one. Do not "fix" it.
    client = createForServer(
      process.env.EXPO_PUBLIC_SUPABASE_URL!,
      process.env.EXPO_PUBLIC_SUPABASE_ANON_PUBLIC!
    );
  }
  return client;
}

/**
 * Returns a function that deletes the CURRENT client's stored session straight
 * from SecureStore.
 *
 * The key is captured now, so a teardown that finishes after a server switch
 * removes only the outgoing client's session, never the new server's. Used as
 * the last step of `endSessionOnDevice` (`./server/end-session.ts`), for when
 * supabase-js could not sign out even locally. It emits no auth event, so the
 * caller updates its own signed-in state.
 *
 * @returns The remover. It resolves once the session and its companion keys
 *   are verifiably gone, and rejects when that cannot be verified (a failed
 *   delete or read-back), so the teardown never mistakes a failure for a
 *   removed session.
 */
export function persistedSessionRemover(): () => Promise<void> {
  const storageKey = clientStorageKey;
  return async () => {
    if (storageKey) await sessionStorage.removeSession(storageKey);
  };
}

/**
 * The session storage key of the live client, or null before one exists.
 *
 * @returns The key
 */
export function currentSessionStorageKey(): string | null {
  return clientStorageKey;
}

/**
 * Refuses a stored session from now on, across restarts, after a sign-out
 * that could not delete it. Every later read of it answers "nothing stored"
 * and retries the delete.
 *
 * @param storageKey - The signed-out client's session storage key
 * @returns True when the block is stored, so it survives a restart
 */
export async function blockStoredSession(storageKey: string): Promise<boolean> {
  return sessionBlock.block(storageKey);
}

/**
 * Prepares the live client's session key for a sign-in. When a past sign-out
 * blocked that key, the old session is removed and the block is lifted only
 * once the removal is verified, so the previous person's session is never
 * readable while the sign-in runs. Never rejects; on failure the block stays.
 *
 * A session whose refresh keeps failing is still stored. It is ended first, so
 * that a late answer to its refresh cannot touch the session of this sign-in.
 *
 * @returns False when the key is still blocked: the sign-in must not run
 */
export async function prepareStoredSessionForSignIn(): Promise<boolean> {
  const storageKey = clientStorageKey;
  const ending = sessionEnding;
  if (!client || !storageKey || !ending) return true;
  ending.signingIn.abort();
  await client.auth.signOut({ scope: "local" }).catch(() => {});
  ending.signingIn = new AbortController();
  ending.signingOut = false;
  return sessionStorage.prepareSignIn(storageKey);
}

/**
 * The URL the live Supabase client was built with.
 *
 * @returns The URL, or `null` when no client has been created yet.
 * @see ./server/contract.ts — `isSessionServerMismatched`, which consumes this
 */
export function getSupabaseClientUrl(): string | null {
  return clientUrl;
}

/**
 * Points the live client at `config`'s Supabase project. A client already built
 * for that project and key is kept, so the app has one client per server.
 * Otherwise a new one replaces it, and the outgoing client's token auto-refresh
 * stops.
 *
 * Callers are responsible for signing out of the previous client BEFORE calling
 * this, and for rearming anything subscribed to the old client's auth events —
 * see `setActiveServer`.
 *
 * @param config - The server being switched to.
 * @returns The live client.
 */
export function rebuildSupabase(config: ServerConfig): SupabaseClient {
  if (
    client &&
    clientAnonKey === config.supabaseAnonKey &&
    !isSessionServerMismatched(clientUrl, config.supabaseUrl)
  ) {
    return client;
  }

  const previous = client;
  // A throw from `createForServer` leaves BOTH `client` and `clientUrl` on the
  // previous server, which is the safe pairing: the two still agree, so the
  // request chokepoint keeps working rather than silently matching a client
  // that was never built.
  client = createForServer(config.supabaseUrl, config.supabaseAnonKey);

  // why: with `autoRefreshToken: true` and no `document` (React Native),
  // GoTrueClient unconditionally starts a setInterval ticker that ONLY
  // stopAutoRefresh() clears. Dropping the reference alone strands it for the
  // process lifetime, still refreshing the previous server's session every 30s.
  // After `initialize`, which starts the ticker when it finishes. Not awaited:
  // a rejection must never block the switch. (`dispose()` does not exist in the
  // pinned auth-js version.)
  void previous?.auth
    .initialize()
    .then(() => previous.auth.stopAutoRefresh())
    .catch(() => {});

  return client;
}
