/**
 * A load context over an in-memory cookie session, for route tests that sign
 * people in.
 *
 * The session members come from the real `buildSessionContext`, so a test sees
 * exactly which slot a route wrote: the full session (`authSessionKey`) or the
 * pending sign-in that still owes an authenticator code
 * (`pendingAuthSessionKey`).
 *
 *     const { store, context } = sessionContext();
 *     await action({ request, context, params: {} });
 *     expect(store.has(pendingAuthSessionKey)).toBe(true);
 *
 * @see {@link file://./../../server/session.ts}
 */
import type { AppLoadContext } from "react-router";
import type { AuthSession } from "@server/session";
import { authSessionKey, buildSessionContext } from "@server/session";

/**
 * Builds an unsigned JWT carrying the given claims. The app reads sign-in
 * claims without checking the signature (see `readAccessTokenClaims`), so this
 * is enough to stand in for a token Supabase issued.
 *
 * @param claims - The token payload, such as `aal` and `amr`
 * @returns A three-segment token string
 */
export function unsignedToken(claims: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "HS256" })}.${encode(claims)}.signature`;
}

/** An `aal1` access token from a password or email-code sign-in. */
export const PASSWORD_ACCESS_TOKEN = unsignedToken({
  aal: "aal1",
  amr: [{ method: "password", timestamp: 1 }],
});

/**
 * An in-memory cookie session and a load context built over it.
 *
 * @param args.signedIn - A full session already in the cookie, if any
 * @param args.extra - Other load-context members the route reads
 * @returns The backing store (keyed like the real cookie) and the context
 */
export function sessionContext({
  signedIn,
  extra = {},
}: {
  signedIn?: AuthSession;
  extra?: Record<string, unknown>;
} = {}) {
  const store = new Map<string, unknown>();
  if (signedIn) store.set(authSessionKey, signedIn);
  const session = {
    has: (key: string) => store.has(key),
    get: (key: string) => store.get(key),
    set: (key: string, value: unknown) => void store.set(key, value),
    unset: (key: string) => void store.delete(key),
  };
  const context = {
    ...extra,
    ...buildSessionContext(session),
  } as unknown as AppLoadContext;
  return { store, context };
}
