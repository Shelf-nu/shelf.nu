/**
 * Sends the security email for a change to a user's two-factor setup.
 *
 * The send never throws: a mail problem must not block a sign-in or a
 * settings change, so every failure is logged instead.
 *
 * @see {@link file://./../../../emails/mfa-changed.tsx}
 */
import { db } from "~/database/db.server";
import { sendEmailAndWait } from "~/emails/mail.server";
import {
  MFA_CHANGE_COPY,
  mfaChangedEmailHtml,
  mfaChangedEmailText,
} from "~/emails/mfa-changed";
import type { MfaChange } from "~/emails/mfa-changed";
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
