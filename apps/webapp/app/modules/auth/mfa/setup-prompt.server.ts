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
 * The answers live in their own table, never on `User`: whole User rows reach
 * other members' browsers, and these answers say who has not set up
 * two-factor. Read them only for the signed-in user.
 *
 * @see {@link file://./../../../routes/_layout+/_layout.tsx} Reads it in the loader
 * @see {@link file://./../../../routes/api+/user.mfa-setup-prompt.ts} Stores the answers
 * @see {@link file://./../../../components/layout/mfa-setup-prompt.tsx} The dialog
 */
import { AccountSetupReminderKind } from "@prisma/client";
import { db } from "~/database/db.server";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { readAccessTokenClaims, SSO_SAML_AMR_METHOD } from "./assurance.server";
import { hasVerifiedFactor } from "./factors.server";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Days "Not now" hides the prompt for. */
export const MFA_PROMPT_SNOOZE_DAYS = 30;

/** How long "Set up two-factor" hides the prompt for: one day. */
export const MFA_PROMPT_SETUP_GRACE_MS = DAY_MS;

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

/** The `select` that reads `MfaPromptReminder` from the user's reminders. */
export const MFA_PROMPT_REMINDER_SELECT = {
  where: { kind: AccountSetupReminderKind.TWO_FACTOR },
  select: { snoozedUntil: true, snoozeCount: true, declinedAt: true },
  take: 1,
} as const;

/** Whether to show the prompt, and whether it offers "Don't ask again". */
export type MfaSetupPrompt =
  | { show: false }
  | { show: true; canDecline: boolean };

/** Arguments of `decideMfaSetupPrompt`. */
type DecideArgs = {
  /** The session's access token, issued by Supabase to the server */
  accessToken: string;
  /** Whether the user signs in with single sign-on */
  sso: boolean;
  /** The stored answers; null when the person never answered */
  reminder: MfaPromptReminder | null;
  /** The current time */
  now: Date;
};

/**
 * The part of the decision that needs no lookup: the person's stored answers
 * and how this session signed in.
 *
 * An `aal2` session completed the second step, so its user has an
 * authenticator. An `aal1` session usually means none, but not always: a
 * session opened before the person set up two-factor elsewhere stays `aal1`.
 * `getMfaSetupPrompt` confirms with a factor lookup. Single sign-on users are
 * never asked: their identity provider owns the second step.
 *
 * @returns `{ show: false }`, or `{ show: true, canDecline }` pending the lookup
 */
export function decideMfaSetupPrompt({
  accessToken,
  sso,
  reminder,
  now,
}: DecideArgs): MfaSetupPrompt {
  const hidden: MfaSetupPrompt = { show: false };
  if (sso || reminder?.declinedAt) return hidden;
  if (reminder?.snoozedUntil && reminder.snoozedUntil > now) return hidden;

  const { aal, methods } = readAccessTokenClaims(accessToken);
  // An unreadable token reads as `aal1` with no methods: without a method we
  // cannot tell how the person signed in, so stay quiet.
  if (methods.length === 0 || methods.includes(SSO_SAML_AMR_METHOD)) {
    return hidden;
  }
  if (aal !== "aal1") return hidden;

  // A row exists only once the person answered, so any row is an earlier ask.
  return { show: true, canDecline: reminder !== null };
}

/**
 * Decides whether the signed-in person is asked to turn on two-factor.
 *
 * Runs `decideMfaSetupPrompt`, then, only when it would show, looks up the
 * person's authenticators so someone who already has one is never asked. If
 * that lookup fails, or takes longer than `MFA_PROMPT_FACTOR_LOOKUP_TIMEOUT_MS`,
 * the prompt stays hidden: a reminder is not worth an error or a slow page.
 *
 * @param args.userId - The signed-in user
 * @returns `{ show: false }`, or `{ show: true, canDecline }`
 */
export async function getMfaSetupPrompt({
  userId,
  ...args
}: DecideArgs & { userId: string }): Promise<MfaSetupPrompt> {
  const decision = decideMfaSetupPrompt(args);
  if (!decision.show) return decision;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // The SDK takes no abort signal, so the lookup is raced, not cancelled:
    // a late answer is simply ignored.
    const outcome = await Promise.race([
      hasVerifiedFactor(userId).then((has) => (has ? "has" : "none")),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(
          () => resolve("timeout"),
          MFA_PROMPT_FACTOR_LOOKUP_TIMEOUT_MS
        );
      }),
    ]);
    return outcome === "none" ? decision : { show: false };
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
    return { show: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stores the person's answer to the prompt (see the file JSDoc for what each
 * answer does), creating their reminder row on the first answer.
 *
 * @param args.userId - The signed-in user; never an id read from the form
 * @param args.answer - The answer picked in the prompt
 * @param args.now - The current time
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
}): Promise<void> {
  const snoozedUntil = {
    setup: new Date(now.getTime() + MFA_PROMPT_SETUP_GRACE_MS),
    snooze: new Date(now.getTime() + MFA_PROMPT_SNOOZE_DAYS * DAY_MS),
  };
  const { create, update } = {
    setup: {
      create: { snoozedUntil: snoozedUntil.setup },
      update: { snoozedUntil: snoozedUntil.setup },
    },
    snooze: {
      create: { snoozedUntil: snoozedUntil.snooze, snoozeCount: 1 },
      update: {
        snoozedUntil: snoozedUntil.snooze,
        snoozeCount: { increment: 1 },
      },
    },
    decline: {
      create: { declinedAt: now },
      update: { declinedAt: now },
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
}
