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

export type SessionData = {
  [authSessionKey]: AuthSession;
};

/**
 * A notice to show once on the next page the person sees, as the app's normal
 * toast. For a redirect that changed something the person did not ask for by
 * hand, so the change is announced on the page they land on.
 */
export type FlashNotice = {
  /** The toast's title. */
  title: string;
  /** Optional second line. Rendered as text, never as markup. */
  message?: string;
};

/**
 * Values that live for one request after the one that set them.
 * - `errorMessage`: why a request was sent to the login page.
 * - `notice`: see {@link FlashNotice}. Read into the load context and shown by
 *   the app layout.
 */
export type FlashData = { errorMessage: string; notice: FlashNotice };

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
