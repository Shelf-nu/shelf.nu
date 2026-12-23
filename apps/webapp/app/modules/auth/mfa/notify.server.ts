/**
 * Sends the emails of two-factor authentication.
 *
 * The notice about a change never throws: a mail problem must not block a
 * sign-in or a settings change, so every failure is logged instead. The setup
 * code is the opposite: the user cannot go on without it, so a failed send is
 * an error the caller reports.
 *
 * @see {@link file://./../../../emails/mfa-changed.tsx}
 * @see {@link file://./../../../emails/mfa-setup-code.tsx}
 */
import { db } from "~/database/db.server";
import { sendEmailAndWait } from "~/emails/mail.server";
import {
  MFA_CHANGE_COPY,
  mfaChangedEmailHtml,
  mfaChangedEmailText,
} from "~/emails/mfa-changed";
import type { MfaChange } from "~/emails/mfa-changed";
import {
  MFA_SETUP_CODE_SUBJECT,
  mfaSetupCodeEmailHtml,
  mfaSetupCodeEmailText,
} from "~/emails/mfa-setup-code";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { resolveUserGreetingName } from "~/utils/user";

export type { MfaChange };

/**
 * Emails the account owner about a change to their two-factor setup.
 *
 * Resolves in every case: a missing user, a failed lookup or a failed send is
 * logged with `Logger.error` and swallowed.
 *
 * @param args.userId - The user whose setup changed
 * @param args.change - What changed
 * @returns Nothing; never rejects
 */
export async function sendMfaChangedEmail({
  userId,
  change,
}: {
  userId: string;
  change: MfaChange;
}): Promise<void> {
  try {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { email: true, firstName: true, displayName: true },
    });

    if (!user) {
      throw new ShelfError({
        cause: null,
        message: "Cannot send the two-factor change email: user not found",
        additionalData: { userId, change },
        label: "Auth",
      });
    }

    const firstName = resolveUserGreetingName(user);
    const html = await mfaChangedEmailHtml({ firstName, change });
    const text = mfaChangedEmailText({ firstName, change });

    await sendEmailAndWait({
      to: user.email,
      subject: MFA_CHANGE_COPY[change].subject,
      html,
      text,
    });
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message:
          "Something went wrong while sending the two-factor change email",
        additionalData: { userId, change },
        label: "Auth",
      })
    );
  }
}

/**
 * Emails the code a user enters before adding their first authenticator.
 *
 * @param args.userId - The signed-in user; the code goes to their account address
 * @param args.code - The 6-digit code
 * @throws {ShelfError} When the user is not found or the email could not be
 *   sent or queued
 */
export async function sendMfaSetupCodeEmail({
  userId,
  code,
}: {
  userId: string;
  code: string;
}): Promise<void> {
  try {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { email: true, firstName: true, displayName: true },
    });
    if (!user) {
      throw new ShelfError({
        cause: null,
        message: "Cannot send the two-factor setup code: user not found",
        label: "Auth",
      });
    }

    const firstName = resolveUserGreetingName(user);
    const sent = await sendEmailAndWait({
      to: user.email,
      subject: MFA_SETUP_CODE_SUBJECT,
      html: await mfaSetupCodeEmailHtml({ firstName, code }),
      text: mfaSetupCodeEmailText({ firstName, code }),
      // The body is the code: keep it out of the logs of a failed send.
      secretBody: true,
    });
    if (!sent) {
      throw new ShelfError({
        cause: null,
        message: "The two-factor setup code email was neither sent nor queued",
        label: "Auth",
      });
    }
  } catch (cause) {
    // The code is left out of the logged data on purpose.
    throw new ShelfError({
      cause,
      message: "We could not email your code. Try again in a moment.",
      additionalData: { userId },
      label: "Auth",
    });
  }
}
