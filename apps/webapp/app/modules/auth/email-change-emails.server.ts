/**
 * Sends the emails that go to a user's current address when they change their
 * account email: the confirmation code, and the notice once it is done.
 *
 * The code must arrive for the change to be possible, so a failed send is an
 * error the caller reports. The notice never throws: the change has already
 * happened, and a mail problem must not turn it into an error page.
 *
 * @see {@link file://./../../emails/account-email-change.tsx}
 * @see {@link file://./../../routes/_layout+/account-details.general.tsx}
 */
import {
  EMAIL_CHANGE_CODE_SUBJECT,
  EMAIL_CHANGED_SUBJECT,
  emailChangeCodeEmailHtml,
  emailChangeCodeEmailText,
  emailChangedEmailHtml,
  emailChangedEmailText,
} from "~/emails/account-email-change";
import { sendEmailAndWait } from "~/emails/mail.server";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { resolveUserGreetingName } from "~/utils/user";

/** Who receives the email: the account's current address and name. */
type Recipient = {
  /** The user, for logs */
  id: string;
  /** The account's current email address */
  email: string;
  firstName?: string | null;
  /** The name the user chose; greets them when set. */
  displayName: string | null;
};

/**
 * Emails the code that confirms an email change to the account's current
 * address.
 *
 * @param args.user - The account, with its current address
 * @param args.code - The 6-digit code
 * @param args.newEmail - The address the account would move to
 * @throws {ShelfError} When the email could be neither sent nor queued
 */
export async function sendEmailChangeCodeEmail({
  user,
  code,
  newEmail,
}: {
  user: Recipient;
  code: string;
  newEmail: string;
}): Promise<void> {
  try {
    const firstName = resolveUserGreetingName(user);
    const sent = await sendEmailAndWait({
      to: user.email,
      subject: EMAIL_CHANGE_CODE_SUBJECT,
      html: await emailChangeCodeEmailHtml({ firstName, code, newEmail }),
      text: emailChangeCodeEmailText({ firstName, code, newEmail }),
      // The body is the code: keep it out of the logs of a failed send.
      secretBody: true,
    });
    if (!sent) {
      throw new ShelfError({
        cause: null,
        message: "The email change code was neither sent nor queued",
        label: "Auth",
      });
    }
  } catch (cause) {
    // The code is left out of the logged data on purpose.
    throw new ShelfError({
      cause,
      message:
        "We could not email a code to your current address. Try again in a moment.",
      additionalData: { userId: user.id },
      label: "Auth",
    });
  }
}

/**
 * Tells the old address that the account email changed. Resolves in every
 * case; a failure is logged.
 *
 * @param args.user - The account, with its OLD address in `email`
 * @param args.newEmail - The address the account moved to
 */
export async function sendEmailChangedNotice({
  user,
  newEmail,
}: {
  user: Recipient;
  newEmail: string;
}): Promise<void> {
  try {
    const firstName = resolveUserGreetingName(user);
    await sendEmailAndWait({
      to: user.email,
      subject: EMAIL_CHANGED_SUBJECT,
      html: await emailChangedEmailHtml({ firstName, newEmail }),
      text: emailChangedEmailText({ firstName, newEmail }),
    });
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Could not tell the old address about an email change",
        additionalData: { userId: user.id },
        label: "Auth",
      })
    );
  }
}
