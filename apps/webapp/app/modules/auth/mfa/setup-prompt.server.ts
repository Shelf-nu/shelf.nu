/**
 * The "turn on two-factor" prompt shown after sign-in.
 *
 * Two-factor is opt-in, so people who never open Settings > Security would
 * not learn it exists. The authenticated layout asks `getMfaSetupPrompt`
 * whether to show the prompt, and `answerMfaSetupPrompt` stores the answer in
 * the person's `AccountSetupReminder` row of kind `TWO_FACTOR`, so it follows
 * them to every browser:
 *
 * - "Set up two-factor": hidden for `MFA_PROMPT_SETUP_GRACE_MS`, so finishing
 *   the setup is not interrupted, and someone who abandons it is asked again
 *   the next day. Not counted as putting it off.
 * - "Not now" (also closing the dialog): hidden for `MFA_PROMPT_SNOOZE_DAYS`
 *   days and counted.
 * - "Don't ask again": never shown again. Offered once the person has
 *   answered the prompt before. Settings > Security still offers the setup.
 *
 * The layout runs on almost every page load, so the decision costs as little
 * as possible: the session's own claims rule out most people with no lookup
 * at all, the `account-setup-reminder` cookie rules out anyone this browser
 * already knows is hidden, and only then is the row read and, if the prompt
 * would show, Supabase asked whether an authenticator exists.
 *
 * The answers live in their own table, never on `User`: whole User rows reach
 * other members' browsers, and these answers say who has not set up
 * two-factor. Read them only for the signed-in user.
 *
 * @see {@link file://./../../../routes/_layout+/_layout.tsx} Reads it in the loader
 * @see {@link file://./../../../routes/api+/user.mfa-setup-prompt.ts} Stores the answers
 * @see {@link file://./../../../components/layout/mfa-setup-prompt.tsx} The dialog
 */
import { AccountSetupReminderKind } from "@prisma/client";
import { createCookie } from "react-router";
import { db } from "~/database/db.server";
import { NODE_ENV, SESSION_SECRET } from "~/utils/env";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { readAccessTokenClaims, SSO_SAML_AMR_METHOD } from "./assurance.server";
import { hasVerifiedFactor } from "./factors.server";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Remembers, for this browser, until when the signed-in person's reminder
 * stays hidden, so the layout skips the database read on every page load until
 * then. The `AccountSetupReminder` row stays the source of truth: without the
 * cookie (another browser, cleared cookies) the layout reads the row and
 * writes the cookie again. It carries the user id, so another account signed
 * in on the same browser is never hidden by it.
 *
 * Signed with `SESSION_SECRET`, so only a value the server issued is trusted:
 * an edited cookie fails to parse and the layout falls back to the row.
 */
export const accountSetupReminderCookie = createCookie(
  "account-setup-reminder",
  {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secrets: [SESSION_SECRET],
    secure: NODE_ENV === "production",
  }
);

/** Days "Not now" hides the prompt for. */
export const MFA_PROMPT_SNOOZE_DAYS = 7;

/** How long "Set up two-factor" hides the prompt for: one day. */
export const MFA_PROMPT_SETUP_GRACE_MS = DAY_MS;

/**
 * How long the browser cookie keeps the prompt hidden after "Don't ask again".
 * The row records the decline too, so when the cookie lapses the next read
 * hides it again; the cookie only saves the reads.
 */
const DECLINED_HIDE_MS = 365 * DAY_MS;

/**
 * How long the browser cookie keeps the prompt hidden for an `aal1` session of
 * someone found to have an authenticator. Nothing is stored for this case, so
 * the cookie is kept short: someone who removes their authenticator is asked
 * again within a day.
 */
const HAS_FACTOR_HIDE_MS = DAY_MS;

/**
 * How long the layout waits for the authenticator lookup before giving up and
 * hiding the prompt. The lookup is an HTTP call to Supabase on a page load that
 * otherwise needs only the database, so a slow answer must not hold the page.
 */
export const MFA_PROMPT_FACTOR_LOOKUP_TIMEOUT_MS = 1500;

/** The answers the prompt can store. */
export const MFA_PROMPT_ANSWERS = ["setup", "snooze", "decline"] as const;

/** One of the prompt's answers. */
export type MfaPromptAnswer = (typeof MFA_PROMPT_ANSWERS)[number];

/** The person's stored answers: their `AccountSetupReminder` row, if any. */
export type MfaPromptReminder = {
  snoozedUntil: Date | null;
  snoozeCount: number;
  declinedAt: Date | null;
};

/** Whether to show the prompt, and whether it offers "Don't ask again". */
export type MfaSetupPrompt =
  | { show: false }
  | { show: true; canDecline: boolean };

/** What `getMfaSetupPrompt` decides, with the cookie to send, if any. */
export type MfaSetupPromptResult = {
  prompt: MfaSetupPrompt;
  /** `Set-Cookie` values for the response; empty when nothing changes */
  headers: string[];
};

const HIDDEN: MfaSetupPrompt = { show: false };

/**
 * Whether this session could be asked at all, from its own claims.
 *
 * An `aal2` session completed the second step, so its user has an
 * authenticator. An `aal1` session usually means none, but not always: a
 * session opened before the person set up two-factor elsewhere stays `aal1`,
 * which `getMfaSetupPrompt` settles with a factor lookup. Single sign-on users
 * are never asked: their identity provider owns the second step. An
 * unreadable token reads as `aal1` with no methods, and without a method we
 * cannot tell how the person signed in, so they are not asked either.
 *
 * @param accessToken - The session's access token, issued by Supabase to the server
 * @param sso - Whether the user signs in with single sign-on
 */
export function sessionMayBeAskedForMfa(
  accessToken: string,
  sso: boolean
): boolean {
  if (sso) return false;
  const { aal, methods } = readAccessTokenClaims(accessToken);
  if (methods.length === 0 || methods.includes(SSO_SAML_AMR_METHOD)) {
    return false;
  }
  return aal === "aal1";
}

/**
 * Until when the stored answers hide the prompt, or null when they do not.
 *
 * @param reminder - The stored answers; null when the person never answered
 * @param now - The current time
 */
export function mfaPromptHiddenUntil(
  reminder: MfaPromptReminder | null,
  now: Date
): Date | null {
  if (reminder?.declinedAt) return new Date(now.getTime() + DECLINED_HIDE_MS);
  if (reminder?.snoozedUntil && reminder.snoozedUntil > now) {
    return reminder.snoozedUntil;
  }
  return null;
}

/**
 * The `Set-Cookie` value that keeps this browser from reading the row until
 * `hiddenUntil`.
 *
 * @param userId - The signed-in user the cookie belongs to
 * @param hiddenUntil - Until when the prompt stays hidden
 * @param now - The current time
 */
export function serializeMfaPromptCookie(
  userId: string,
  hiddenUntil: Date,
  now: Date
): Promise<string> {
  const maxAge = Math.max(
    1,
    Math.ceil((hiddenUntil.getTime() - now.getTime()) / 1000)
  );
  return accountSetupReminderCookie.serialize(
    { userId, hiddenUntil: hiddenUntil.toISOString() },
    { maxAge }
  );
}

/**
 * Whether this browser's cookie already says the prompt is hidden for `userId`.
 * A cookie for another user, an expired date or an unreadable value says no.
 */
async function cookieHidesPrompt(
  cookieHeader: string | null,
  userId: string,
  now: Date
): Promise<boolean> {
  const value: unknown = await accountSetupReminderCookie
    .parse(cookieHeader)
    .catch(() => null);
  if (!value || typeof value !== "object") return false;
  const { userId: owner, hiddenUntil } = value as Record<string, unknown>;
  if (owner !== userId || typeof hiddenUntil !== "string") return false;
  const until = new Date(hiddenUntil);
  return !Number.isNaN(until.getTime()) && until > now;
}

/** Reads the person's stored answers, null when they never answered. */
function readReminder(userId: string): Promise<MfaPromptReminder | null> {
  return db.accountSetupReminder.findUnique({
    where: {
      userId_kind: { userId, kind: AccountSetupReminderKind.TWO_FACTOR },
    },
    select: { snoozedUntil: true, snoozeCount: true, declinedAt: true },
  });
}

/**
 * Whether the person has an authenticator, or `"unknown"` when Supabase fails
 * or does not answer within `MFA_PROMPT_FACTOR_LOOKUP_TIMEOUT_MS`.
 */
async function lookUpFactor(userId: string): Promise<boolean | "unknown"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // The SDK takes no abort signal, so the lookup is raced, not cancelled:
    // a late answer is simply ignored.
    return await Promise.race([
      hasVerifiedFactor(userId),
      new Promise<"unknown">((resolve) => {
        timer = setTimeout(
          () => resolve("unknown"),
          MFA_PROMPT_FACTOR_LOOKUP_TIMEOUT_MS
        );
      }),
    ]);
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Could not check authenticators for the two-factor prompt.",
        additionalData: { userId },
        label: "Auth",
        shouldBeCaptured: false,
      })
    );
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Decides whether the signed-in person is asked to turn on two-factor, doing
 * the cheapest check first (see the file JSDoc). A lookup that fails or is
 * slow hides the prompt for this page only: a reminder is not worth an error
 * or a slow page.
 *
 * @param args.request - The page request, for the reminder cookie
 * @param args.userId - The signed-in user
 * @param args.accessToken - The session's access token
 * @param args.sso - Whether the user signs in with single sign-on
 * @param args.now - The current time
 * @returns The decision, and the `Set-Cookie` values to send with the page
 */
export async function getMfaSetupPrompt({
  request,
  userId,
  accessToken,
  sso,
  now,
}: {
  request: Request;
  userId: string;
  accessToken: string;
  sso: boolean;
  now: Date;
}): Promise<MfaSetupPromptResult> {
  const hiddenNoCookie = { prompt: HIDDEN, headers: [] };
  if (!sessionMayBeAskedForMfa(accessToken, sso)) return hiddenNoCookie;
  if (await cookieHidesPrompt(request.headers.get("Cookie"), userId, now)) {
    return hiddenNoCookie;
  }

  /** Hides the prompt and tells this browser not to look again until `until`. */
  const hideUntil = async (until: Date) => ({
    prompt: HIDDEN,
    headers: [await serializeMfaPromptCookie(userId, until, now)],
  });

  let reminder: MfaPromptReminder | null;
  try {
    reminder = await readReminder(userId);
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Could not read the two-factor prompt answers.",
        additionalData: { userId },
        label: "Auth",
        shouldBeCaptured: false,
      })
    );
    return hiddenNoCookie;
  }

  const hiddenUntil = mfaPromptHiddenUntil(reminder, now);
  if (hiddenUntil) return hideUntil(hiddenUntil);

  const hasFactor = await lookUpFactor(userId);
  if (hasFactor === "unknown") return hiddenNoCookie;
  if (hasFactor) {
    return hideUntil(new Date(now.getTime() + HAS_FACTOR_HIDE_MS));
  }

  // A row exists only once the person answered, so any row is an earlier ask.
  return {
    prompt: { show: true, canDecline: reminder !== null },
    headers: [],
  };
}

/**
 * Stores the person's answer to the prompt (see the file JSDoc for what each
 * answer does), creating their reminder row on the first answer.
 *
 * @param args.userId - The signed-in user; never an id read from the form
 * @param args.answer - The answer picked in the prompt
 * @param args.now - The current time
 * @returns The `Set-Cookie` value that keeps this browser from reading the row
 *   until the answer runs out
 * @throws {ShelfError} 500 when the answer cannot be stored
 */
export async function answerMfaSetupPrompt({
  userId,
  answer,
  now = new Date(),
}: {
  userId: string;
  answer: MfaPromptAnswer;
  now?: Date;
}): Promise<string> {
  const snoozedUntil = {
    setup: new Date(now.getTime() + MFA_PROMPT_SETUP_GRACE_MS),
    snooze: new Date(now.getTime() + MFA_PROMPT_SNOOZE_DAYS * DAY_MS),
  };
  const { create, update, hiddenUntil } = {
    setup: {
      create: { snoozedUntil: snoozedUntil.setup },
      update: { snoozedUntil: snoozedUntil.setup },
      hiddenUntil: snoozedUntil.setup,
    },
    snooze: {
      create: { snoozedUntil: snoozedUntil.snooze, snoozeCount: 1 },
      update: {
        snoozedUntil: snoozedUntil.snooze,
        snoozeCount: { increment: 1 },
      },
      hiddenUntil: snoozedUntil.snooze,
    },
    decline: {
      create: { declinedAt: now },
      update: { declinedAt: now },
      hiddenUntil: new Date(now.getTime() + DECLINED_HIDE_MS),
    },
  }[answer];

  try {
    await db.accountSetupReminder.upsert({
      where: {
        userId_kind: { userId, kind: AccountSetupReminderKind.TWO_FACTOR },
      },
      create: { userId, kind: AccountSetupReminderKind.TWO_FACTOR, ...create },
      update,
      select: { userId: true },
    });
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "We could not save your answer. Please try again.",
      additionalData: { userId, answer },
      label: "Auth",
    });
  }

  return serializeMfaPromptCookie(userId, hiddenUntil, now);
}
