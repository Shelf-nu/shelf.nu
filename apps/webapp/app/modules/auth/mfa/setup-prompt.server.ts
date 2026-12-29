/**
 * The "turn on two-factor" prompt shown after sign-in.
 *
 * Two-factor is opt-in, so people who never open Settings > Security would
 * not learn it exists. The authenticated layout asks `getMfaSetupPrompt`
 * whether to show the prompt, and the prompt's answers are stored through
 * `answerMfaSetupPrompt` on the `User` row, so they follow the person to
 * every browser:
 *
 * - "Set up two-factor": hidden for `MFA_PROMPT_SETUP_GRACE_MS`, so finishing
 *   the setup is not interrupted, and someone who abandons it is asked again
 *   the next day. Not counted as putting it off.
 * - "Not now" (also closing the dialog): hidden for `MFA_PROMPT_SNOOZE_DAYS`
 *   days and counted. From the first snooze on, the prompt also offers
 *   "Don't ask again".
 * - "Don't ask again": never shown again. Settings > Security still offers
 *   the setup.
 *
 * @see {@link file://./../../../routes/_layout+/_layout.tsx} Reads it in the loader
 * @see {@link file://./../../../routes/api+/user.mfa-setup-prompt.ts} Stores the answers
 * @see {@link file://./../../../components/layout/mfa-setup-prompt.tsx} The dialog
 */
import { db } from "~/database/db.server";
import { ShelfError } from "~/utils/error";
import { readAccessTokenClaims, SSO_SAML_AMR_METHOD } from "./assurance.server";

/** Days "Not now" hides the prompt for. */
export const MFA_PROMPT_SNOOZE_DAYS = 30;

/** How long "Set up two-factor" hides the prompt for: one day. */
export const MFA_PROMPT_SETUP_GRACE_MS = 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The answers the prompt can store. */
export const MFA_PROMPT_ANSWERS = ["setup", "snooze", "decline"] as const;

/** One of the prompt's answers. */
export type MfaPromptAnswer = (typeof MFA_PROMPT_ANSWERS)[number];

/** The `User` fields `getMfaSetupPrompt` reads. */
export type MfaPromptUser = {
  sso: boolean;
  mfaPromptSnoozedUntil: Date | null;
  mfaPromptSnoozeCount: number;
  mfaPromptDeclinedAt: Date | null;
};

/** Whether to show the prompt, and whether it offers "Don't ask again". */
export type MfaSetupPrompt =
  | { show: false }
  | { show: true; canDecline: boolean };

/**
 * Decides whether the signed-in person is asked to turn on two-factor.
 *
 * Asked: password users with no authenticator who have not declined and are
 * not snoozed. A full web session of a user with an authenticator is always
 * `aal2` (`completeSignIn` parks an `aal1` sign-in until the code is
 * entered), so an `aal1` session means no authenticator, with no Supabase
 * call. Single sign-on users are never asked: their identity provider owns
 * the second step.
 *
 * @param args.accessToken - The session's access token, issued by Supabase to the server
 * @param args.user - The person's single sign-on flag and stored answers
 * @param args.now - The current time
 * @returns `{ show: false }`, or `{ show: true, canDecline }`
 */
export function getMfaSetupPrompt({
  accessToken,
  user,
  now,
}: {
  accessToken: string;
  user: MfaPromptUser;
  now: Date;
}): MfaSetupPrompt {
  const hidden: MfaSetupPrompt = { show: false };
  if (user.sso || user.mfaPromptDeclinedAt) return hidden;
  if (user.mfaPromptSnoozedUntil && user.mfaPromptSnoozedUntil > now) {
    return hidden;
  }

  const { aal, methods } = readAccessTokenClaims(accessToken);
  // An unreadable token reads as `aal1` with no methods: without a method we
  // cannot tell a password sign-in, so stay quiet.
  if (methods.length === 0 || methods.includes(SSO_SAML_AMR_METHOD)) {
    return hidden;
  }
  if (aal !== "aal1") return hidden;

  return { show: true, canDecline: user.mfaPromptSnoozeCount > 0 };
}

/**
 * Stores the person's answer to the prompt (see the file JSDoc for what each
 * answer does).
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
  const data = {
    setup: {
      mfaPromptSnoozedUntil: new Date(
        now.getTime() + MFA_PROMPT_SETUP_GRACE_MS
      ),
    },
    snooze: {
      mfaPromptSnoozedUntil: new Date(
        now.getTime() + MFA_PROMPT_SNOOZE_DAYS * DAY_MS
      ),
      mfaPromptSnoozeCount: { increment: 1 },
    },
    decline: { mfaPromptDeclinedAt: now },
  }[answer];

  try {
    await db.user.update({ where: { id: userId }, data, select: { id: true } });
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "We could not save your answer. Please try again.",
      additionalData: { userId, answer },
      label: "Auth",
    });
  }
}
