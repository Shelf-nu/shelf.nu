import { createCookieSessionStorage } from "react-router";
import { env } from "~/utils/env";

export type AuthSession = {
  accessToken: string;
  refreshToken: string;
  userId: string;
  email: string;
  expiresIn: number;
  expiresAt: number;
};

export const authSessionKey = "auth";

/**
 * Context flag `protect` sets once it has checked the request's session with
 * the auth server. Only a private page's request carries it: `protect` lets a
 * public page through without that check, so on a public page a session in
 * the cookie may already have been ended elsewhere. Middleware that acts on
 * the signed-in person reads this flag, not the bare cookie.
 */
export const SESSION_VALIDATED_KEY = "shelf.sessionValidated";

export type SessionData = {
  [authSessionKey]: AuthSession;
};

export type FlashData = { errorMessage: string };

/** Creates a session storage */
export function createSessionStorage() {
  return createCookieSessionStorage({
    cookie: {
      name: "__authSession",
      httpOnly: true,
      path: "/",
      sameSite: "lax",
      secrets: [env.SESSION_SECRET],
      secure: env.NODE_ENV === "production",
    },
  });
}
