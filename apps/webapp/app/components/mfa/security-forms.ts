/**
 * Shared pieces of the two-factor authentication settings forms.
 *
 * The Security tab (`/account-details/security`) and the components that post
 * to it agree here on the form schemas, the action URL and the shape of the
 * action's answers. Everything in this file is safe to import in the browser.
 *
 * @see {@link file://./../../routes/_layout+/account-details.security.tsx}
 * @see {@link file://./enroll-authenticator.tsx}
 */
import { z } from "zod";
import type { DataOrErrorResponse } from "~/utils/http.server";

/** The route whose action handles every two-factor settings intent. */
export const SECURITY_ACTION_PATH = "/account-details/security";

/** The longest name an authenticator may have. */
export const FRIENDLY_NAME_MAX_LENGTH = 40;

/**
 * A 6-digit authenticator code, as typed. Forms name this field `otp`: the
 * log redactor (`~/utils/redact`) hides that key in logged request data,
 * while a plain `code` key stays visible because error codes use it too.
 */
export const authenticatorCodeField = z
  .string()
  .trim()
  .regex(/^\d{6}$/, "Enter the 6-digit code from your authenticator app.");

/** The message for a missing or malformed current code. */
export const CURRENT_CODE_REQUIRED_MESSAGE =
  "Enter a code from one of your authenticator apps.";

/** The message for a missing or malformed emailed code. */
export const EMAIL_CODE_REQUIRED_MESSAGE =
  "Enter the 6-digit code we emailed you.";

/** Asks for the emailed code a first authenticator needs. */
export const SendSetupCodeSchema = z.object({
  intent: z.literal("send-setup-code"),
});

/**
 * The name step of adding an authenticator. The server also checks that the
 * name is not used by another of the user's authenticators, and requires
 * proof that it is the account owner: `currentCode` from a user who already
 * has an authenticator, `emailCode` from one who has none.
 */
export const StartEnrollmentSchema = z.object({
  intent: z.literal("start-enrollment"),
  friendlyName: z
    .string()
    .trim()
    .min(1, "Enter a name for this authenticator.")
    .max(
      FRIENDLY_NAME_MAX_LENGTH,
      `Use ${FRIENDLY_NAME_MAX_LENGTH} characters or fewer.`
    ),
  /**
   * A code from one of the user's existing authenticators. The server
   * requires it (6 digits) when the user already has one, and ignores it
   * otherwise.
   */
  currentCode: z.string().trim().optional(),
  /**
   * The code emailed by `send-setup-code`. The server requires it (6 digits)
   * for a first authenticator, and ignores it otherwise.
   */
  emailCode: z.string().trim().optional(),
});

/** The code step that finishes adding an authenticator. */
export const ConfirmEnrollmentSchema = z.object({
  intent: z.literal("confirm-enrollment"),
  factorId: z.string().min(1),
  otp: authenticatorCodeField,
});

/** Removing one of the user's authenticators, confirmed with a code. */
export const RemoveAuthenticatorSchema = z.object({
  intent: z.literal("remove-authenticator"),
  factorId: z.string().min(1),
  otp: authenticatorCodeField,
});

/** Replacing the user's backup codes, confirmed with a code. */
export const RegenerateBackupCodesSchema = z.object({
  intent: z.literal("regenerate-backup-codes"),
  otp: authenticatorCodeField,
});

/** The error part of every answer from the Security action. */
export type SecurityActionError = {
  /** What went wrong, with field errors in `additionalData` for bad input */
  error: DataOrErrorResponse["error"];
  /** The end of the code-entry lock (ISO 8601), when one is in force */
  lockedUntil?: string | null;
};

/**
 * Every answer the Security action gives. Only the fields of the intent that
 * was posted are present; `backupCodes` appears only in the answer that
 * created them.
 */
export type SecurityActionData = SecurityActionError & {
  /** send-setup-code: the code was emailed */
  setupCodeSent?: boolean;
  /** start-enrollment: the new, unverified factor */
  factorId?: string;
  /** start-enrollment: the QR code as an image `data:` URL */
  qrCodeImage?: string;
  /** start-enrollment: the secret for typing in by hand */
  secret?: string;
  /** confirm-enrollment: the authenticator was added */
  confirmed?: boolean;
  /** remove-authenticator: the authenticator was removed */
  removed?: boolean;
  /** confirm-enrollment (first authenticator) and regenerate-backup-codes */
  backupCodes?: string[];
  /**
   * confirm-enrollment: the authenticator was added, but the backup codes
   * could not be checked or created. The user has to generate them.
   */
  backupCodesFailed?: boolean;
};

/**
 * Whether a code-entry lock from the action is still in force.
 *
 * @param lockedUntil - The lock end the action returned, if any
 * @param now - The current time
 * @returns `true` while the lock has not ended
 */
export function isCodeEntryLocked(
  lockedUntil: string | null | undefined,
  now: Date = new Date()
): boolean {
  return Boolean(lockedUntil && new Date(lockedUntil) > now);
}
