/**
 * The authenticator-code step of sign-in.
 *
 * A visitor lands here after the first factor when their account has an
 * authenticator app. The sign-in waits in the pending slot of the cookie
 * session (see `completeSignIn`), which grants no access, for at most 10
 * minutes. The user, their email and the tokens all come from that slot,
 * never from the form or the URL.
 *
 * - `verify-code`: a 6-digit authenticator code. A correct code gives an
 *   `aal2` session whose NEW tokens replace the pending ones.
 * - `use-backup-code`: a single-use backup code. A correct one turns
 *   two-factor authentication off (every authenticator, every remaining code,
 *   every session) and sends the visitor back to log in and set it up again.
 * - `cancel`: drops the pending sign-in, ends its Supabase session (best
 *   effort) and goes back to `/login`.
 *
 * Both code intents share the wrong-code limit: an attempt is reserved before
 * the code is checked, and a refused reservation is answered 429 without
 * checking anything.
 *
 * When Supabase no longer accepts the pending session (it was ended, for
 * example by a sign-in finished elsewhere), the pending slot is cleared and
 * the visitor goes back to log in: retrying could never succeed.
 *
 * @see {@link file://./../../modules/auth/mfa/complete-sign-in.server.ts}
 * @see {@link file://./../../modules/auth/mfa/attempts.server.ts}
 */
import { useState } from "react";
import type {
  ActionFunctionArgs,
  LoaderFunctionArgs,
  MetaFunction,
} from "react-router";
import { data, redirect, useActionData, useLoaderData } from "react-router";
import { useZorm } from "react-zorm";
import { z } from "zod";
import { Form } from "~/components/custom-form";
import Input from "~/components/forms/input";
import { ShelfOTP } from "~/components/forms/otp-input";
import { useCodeEntryLocked } from "~/components/mfa/use-code-entry-locked";
import { Button } from "~/components/shared/button";
import { DateS } from "~/components/shared/date";
import { useAutoFocus } from "~/hooks/use-auto-focus";
import { useDisabled } from "~/hooks/use-disabled";
import { isSessionRefusedError } from "~/integrations/supabase/client";
import {
  clearFailedCodeAttempts,
  releaseCodeAttempt,
  getCodeLock,
  reserveCodeAttempt,
} from "~/modules/auth/mfa/attempts.server";
import type { WithdrawnBackupCodes } from "~/modules/auth/mfa/backup-codes.server";
import {
  consumeBackupCode,
  restoreBackupCodes,
  withdrawBackupCodes,
} from "~/modules/auth/mfa/backup-codes.server";
import { runBestEffort } from "~/modules/auth/mfa/best-effort.server";
import {
  listVerifiedFactors,
  removeAllFactors,
  restoreSession,
  verifyAnyFactorCode,
} from "~/modules/auth/mfa/factors.server";
import { sendMfaChangedEmail } from "~/modules/auth/mfa/notify.server";
import { endSessionByRefreshToken } from "~/modules/auth/service.server";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { getClientIpFromHeaders } from "~/utils/client-ip.server";
import { ShelfError, makeShelfError, notAllowedMethod } from "~/utils/error";
import { getValidationErrors } from "~/utils/http";
import {
  error,
  getActionMethod,
  parseData,
  payload,
  safeRedirect,
} from "~/utils/http.server";
import { Logger } from "~/utils/logger";

/** Where a visitor goes when the pending sign-in is missing or stale. */
const EXPIRED_REDIRECT = "/login?mfa_expired=true";

/**
 * Where a backup-code sign-in goes when two-factor authentication could not
 * be turned off completely: the login page explains what to do next.
 */
const RESET_FAILED_REDIRECT = "/login?mfa_reset_failed=true";

const IntentSchema = z.object({
  intent: z.enum(["verify-code", "use-backup-code", "cancel"]),
});

const VerifyCodeSchema = z.object({
  intent: z.literal("verify-code"),
  otp: z
    .string()
    .trim()
    .regex(/^\d{6}$/, "Enter the 6-digit code from your authenticator app."),
});

const BackupCodeSchema = z.object({
  intent: z.literal("use-backup-code"),
  backupCode: z.string().trim().min(1, "Enter one of your backup codes."),
});

/**
 * Shows the code page for a fresh pending sign-in.
 *
 * @param args.context - The load context holding the pending slot
 * @returns The page data: the pending user's email and the code-entry lock,
 *   or a redirect home for a signed-in visitor and to login when there is no
 *   fresh pending sign-in
 */
export async function loader({ context }: LoaderFunctionArgs) {
  if (context.isAuthenticated) {
    return redirect("/");
  }

  const pending = context.getPendingSession();
  if (!pending) {
    return redirect(EXPIRED_REDIRECT);
  }

  const lock = await getCodeLock(pending.auth.userId);

  return payload({
    title: "Two-factor authentication",
    subHeading: "One more step to finish signing in.",
    email: pending.auth.email,
    lock: {
      locked: lock.locked,
      lockedUntil: lock.lockedUntil?.toISOString() ?? null,
    },
  });
}

/** A 400 answer for a code that was checked and not accepted. */
function rejectedCode(message: string) {
  return new ShelfError({
    cause: null,
    message,
    label: "Auth",
    shouldBeCaptured: false,
    status: 400,
  });
}

/**
 * Gives back a reserved code attempt whose check failed without an answer,
 * and says which lock is in force afterwards. The refund changes nothing when
 * the counter has moved on, so the lock is read, never assumed gone.
 *
 * @param userId - The user whose attempt is given back
 * @param reservation - The allowed reservation of that attempt
 * @param failureMessage - What to log when the refund itself fails
 * @returns The lock end (ISO 8601) to report, or `null`
 */
async function lockAfterRefund(
  userId: string,
  reservation: {
    lockedUntil: Date | null;
    reserved: { attempt: number; at: Date };
  },
  failureMessage: string
): Promise<string | null> {
  const lock = await runBestEffort(
    () => releaseCodeAttempt(userId, reservation.reserved),
    failureMessage,
    userId
  );
  // `undefined` means the refund failed: the attempt is still counted, and
  // so is the lock it may have set.
  const lockEnd = lock === undefined ? reservation.lockedUntil : lock;
  return lockEnd?.toISOString() ?? null;
}

/**
 * Handles the three intents of the code page: `verify-code`,
 * `use-backup-code` and `cancel` (see the file JSDoc).
 *
 * @param args.context - The load context holding the pending slot
 * @param args.request - The form POST
 * @returns A redirect once the visitor is signed in, sent back to login or
 *   has cancelled; otherwise the error, with `lockedUntil` while code entry
 *   is locked
 */
export async function action({ context, request }: ActionFunctionArgs) {
  /**
   * The end of the code-entry lock, when one is in force after this request:
   * set on a refused reservation and on the attempt that used up the limit.
   */
  let lockedUntil: string | null = null;

  try {
    const method = getActionMethod(request);

    switch (method) {
      case "POST": {
        let formData: FormData;
        try {
          formData = await request.formData();
        } catch (cause) {
          throw new ShelfError({
            cause,
            message: "Invalid request body",
            label: "Request validation",
            shouldBeCaptured: false,
            status: 400,
          });
        }

        const { intent } = parseData(formData, IntentSchema, {
          shouldBeCaptured: false,
        });

        if (intent === "cancel") {
          const pendingToEnd = context.getPendingSession();
          context.clearPendingSession();
          if (pendingToEnd) {
            // Best effort: it logs a failure and never throws.
            await endSessionByRefreshToken(pendingToEnd.auth.refreshToken);
          }
          return redirect("/login");
        }

        const pending = context.getPendingSession();
        if (!pending) {
          return redirect(EXPIRED_REDIRECT);
        }
        // The only identity this page acts on is the pending sign-in's.
        const { userId } = pending.auth;

        if (intent === "verify-code") {
          const { otp: code } = parseData(formData, VerifyCodeSchema, {
            shouldBeCaptured: false,
          });

          const reservation = await reserveCodeAttempt(userId);
          lockedUntil = reservation.lockedUntil?.toISOString() ?? null;
          if (!reservation.allowed) {
            throw lockedError();
          }

          let aal2Session: Awaited<ReturnType<typeof verifyAnyFactorCode>>;
          try {
            aal2Session = await verifyAnyFactorCode({
              authSession: pending.auth,
              code,
              clientIp: getClientIpFromHeaders(request.headers),
              // The check may refresh the pending session, and a rejected
              // code returns none: the pending slot keeps its start time and
              // destination, and takes the tokens that still work.
              onSessionRestored: (restored) =>
                context.setPendingSession({ ...pending, auth: restored }),
            });
          } catch (cause) {
            // The pending session is gone on Supabase's side, so no code can
            // ever be accepted for it. The attempt reserved above stays
            // counted.
            if (isSessionRefusedError(cause)) {
              context.clearPendingSession();
              return redirect(EXPIRED_REDIRECT);
            }
            // Any other failure is an outage or a rate limit: no code was
            // answered, so the attempt is given back.
            lockedUntil = await lockAfterRefund(
              userId,
              reservation,
              "Could not give back a code attempt after a check that failed without an answer"
            );
            throw cause;
          }
          if (!aal2Session) {
            throw rejectedCode(
              "That code is not valid. Check your authenticator app and try again."
            );
          }

          // The tokens Supabase issued for the verified code replace the
          // pending ones; this also clears the pending slot. The session is
          // written first so a failing counter reset never drops a correct
          // code.
          context.setSession(aal2Session);
          await runBestEffort(
            () => clearFailedCodeAttempts(userId),
            "Could not reset the wrong-code counter after a correct authenticator code",
            userId
          );
          return redirect(safeRedirect(pending.redirectTo, "/"));
        }

        const { backupCode } = parseData(formData, BackupCodeSchema, {
          shouldBeCaptured: false,
        });

        const reservation = await reserveCodeAttempt(userId);
        lockedUntil = reservation.lockedUntil?.toISOString() ?? null;
        if (!reservation.allowed) {
          throw lockedError();
        }

        // A backup code turns two-factor authentication off for the account,
        // so the pending sign-in must still be one Supabase accepts: a
        // session ended elsewhere (a password change, a sign-out everywhere)
        // gets no further. The check may refresh the session.
        let consumed: boolean;
        try {
          const restored = await restoreSession({
            authSession: pending.auth,
            clientIp: getClientIpFromHeaders(request.headers),
          });
          context.setPendingSession({ ...pending, auth: restored });
          consumed = await consumeBackupCode(userId, backupCode);
        } catch (cause) {
          // As for an authenticator code: a dead session ends the sign-in and
          // keeps the attempt counted.
          if (isSessionRefusedError(cause)) {
            context.clearPendingSession();
            return redirect(EXPIRED_REDIRECT);
          }
          // No backup code was answered, so the attempt is given back.
          lockedUntil = await lockAfterRefund(
            userId,
            reservation,
            "Could not give back a code attempt after a backup code check that failed without an answer"
          );
          throw cause;
        }
        if (!consumed) {
          throw rejectedCode("That backup code is not valid.");
        }

        // The code was correct, so it does not count against the limit.
        lockedUntil = null;
        await runBestEffort(
          () => clearFailedCodeAttempts(userId),
          "Could not reset the wrong-code counter after a correct backup code",
          userId
        );

        // The remaining backup codes go before the authenticators do, so a
        // failure here stops with two-factor authentication untouched: the
        // reverse order could leave codes behind that still open a later
        // setup. They are kept in hand to be put back if the authenticators
        // cannot be removed.
        let withdrawn: WithdrawnBackupCodes;
        try {
          withdrawn = await withdrawBackupCodes(userId);
        } catch (cause) {
          throw new ShelfError({
            cause,
            message:
              "We could not turn off two-factor authentication. Try another backup code or contact support.",
            label: "Auth",
            status: 500,
          });
        }

        try {
          // Also ends every session of the user, the pending one included,
          // even when removing the authenticators fails.
          await removeAllFactors(userId);
        } catch (cause) {
          Logger.error(
            new ShelfError({
              cause,
              message:
                "Could not finish turning two-factor authentication off after a correct backup code",
              additionalData: { userId },
              label: "Auth",
            })
          );
          // If an authenticator is left, the user reached for a backup code
          // because they cannot use it: without their other codes they would
          // be locked out. The codes stay deleted only when it is certain
          // that no authenticator is left (the failure came after the
          // removal), so they cannot outlive the setup they belonged to.
          const remaining = await runBestEffort(
            () => listVerifiedFactors(userId),
            "Could not read the authenticators left after a failed removal",
            userId
          );
          if (remaining === undefined || remaining.length > 0) {
            await runBestEffort(
              () => restoreBackupCodes(userId, withdrawn),
              "Could not put the backup codes back after the authenticators could not be removed",
              userId
            );
          }
          // The pending sign-in is over either way, and whether an
          // authenticator is left is unknown: the next sign-in shows it.
          context.clearPendingSession();
          return redirect(RESET_FAILED_REDIRECT);
        }

        // Two-factor authentication is off from here on, and every session of
        // the user has ended.
        void sendMfaChangedEmail({ userId, change: "backup-code-used" });
        context.clearPendingSession();
        return redirect("/login?mfa_reset=true");
      }
    }

    throw notAllowedMethod(method);
  } catch (cause) {
    const reason = makeShelfError(cause);
    // No notification: the visitor is not signed in yet.
    return data(
      { ...error(reason, false), lockedUntil },
      { status: reason.status }
    );
  }
}

/** A 429 answer for a code entered while code entry is locked. */
function lockedError() {
  return new ShelfError({
    cause: null,
    message: "Too many wrong codes.",
    label: "Auth",
    shouldBeCaptured: false,
    status: 429,
  });
}

/** Sets the page title from the loader's title. */
export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: data ? appendToMetaTitle(data.title) : "" },
];

/**
 * The code page: the authenticator code form, a switch to the backup code
 * form, and a way back to login.
 */
export default function MfaChallengePage() {
  const { email, lock } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const [useBackupCode, setUseBackupCode] = useState(false);
  const disabled = useDisabled();

  const codeZo = useZorm("mfaCodeForm", VerifyCodeSchema);
  const backupZo = useZorm("mfaBackupCodeForm", BackupCodeSchema);
  const codeInputRef = useAutoFocus<HTMLInputElement>({
    when: !useBackupCode,
  });
  const backupInputRef = useAutoFocus<HTMLInputElement>({
    when: useBackupCode,
  });

  const lockedUntil =
    actionData?.lockedUntil ?? (lock.locked ? lock.lockedUntil : null);
  const isLocked = useCodeEntryLocked(lockedUntil);

  const serverError = actionData?.error ?? null;
  const codeErrors = getValidationErrors<typeof VerifyCodeSchema>(serverError);
  const backupErrors =
    getValidationErrors<typeof BackupCodeSchema>(serverError);
  /** The action's message when it is not a field validation error. */
  const actionMessage =
    serverError && !codeErrors && !backupErrors && !isLocked
      ? serverError.message
      : undefined;

  return (
    <div className="flex flex-col gap-6">
      <p className="text-center text-sm text-gray-600">
        Signing in as <span className="font-semibold">{email}</span>
      </p>

      {isLocked && lockedUntil ? (
        <div role="alert" className="text-center text-sm text-error-600">
          Too many wrong codes. Try again at{" "}
          <DateS date={lockedUntil} onlyTime />.
        </div>
      ) : null}

      {useBackupCode ? (
        <Form
          ref={backupZo.ref}
          method="post"
          replace
          className="flex flex-col gap-5"
        >
          <input type="hidden" name="intent" value="use-backup-code" />
          <Input
            ref={backupInputRef}
            label="Backup code"
            name={backupZo.fields.backupCode()}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            required
            disabled={disabled || isLocked}
            inputClassName="w-full"
            error={
              backupErrors?.backupCode?.message ||
              backupZo.errors.backupCode()?.message ||
              actionMessage
            }
          />
          <p className="text-sm text-gray-600">
            Using a backup code turns off two-factor authentication. You will
            sign in again and can set it up again.
          </p>
          <Button type="submit" disabled={disabled || isLocked}>
            {disabled ? "Checking..." : "Use backup code"}
          </Button>
        </Form>
      ) : (
        <Form
          ref={codeZo.ref}
          method="post"
          replace
          className="flex flex-col gap-5"
        >
          <input type="hidden" name="intent" value="verify-code" />
          <p className="text-sm text-gray-600">
            Enter the 6-digit code from your authenticator app.
          </p>
          <ShelfOTP
            name={codeZo.fields.otp()}
            inputRef={codeInputRef}
            disabled={disabled || isLocked}
            resetKey={actionData}
            error={
              codeErrors?.otp?.message ||
              codeZo.errors.otp()?.message ||
              actionMessage
            }
          />
          <Button type="submit" disabled={disabled || isLocked}>
            {disabled ? "Checking..." : "Verify"}
          </Button>
        </Form>
      )}

      <div className="flex flex-col items-center gap-3 text-sm">
        <Button
          type="button"
          variant="link"
          onClick={() => setUseBackupCode((current) => !current)}
        >
          {useBackupCode
            ? "Use your authenticator app instead"
            : "Use a backup code instead"}
        </Button>

        <Form method="post" replace>
          <input type="hidden" name="intent" value="cancel" />
          <Button type="submit" variant="link" disabled={disabled}>
            Back to login
          </Button>
        </Form>
      </div>
    </div>
  );
}
