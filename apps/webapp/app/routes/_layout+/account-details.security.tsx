/**
 * The Security tab of account settings: the signed-in user's own two-factor
 * authentication.
 *
 * The user adds authenticator apps, sees and removes them, and manages their
 * backup codes. SSO users never see this page (their identity provider owns
 * sign-in security): the loader sends them to the General tab and the action
 * refuses them.
 *
 * Action intents (all Zod-validated, all acting on the session's user only):
 * - `send-setup-code`: emails a 6-digit code to a user who has no
 *   authenticator yet, at most once a minute.
 * - `start-enrollment`: names a new authenticator and returns its QR code and
 *   secret. The name must not be used by another of the user's authenticators.
 *   The user proves it is them first: with a current code from an
 *   authenticator they already have, or with the emailed code when this is
 *   their first.
 * - `confirm-enrollment`: checks the first code from the new authenticator.
 *   Only the factor started in this session can be confirmed. A user with no
 *   backup codes left also gets a new set.
 * - `remove-authenticator`: removes one of the user's own authenticators after
 *   a code from any of them. Removing the last one deletes the backup codes.
 * - `regenerate-backup-codes`: replaces the backup codes after a code.
 *
 * Every code check follows the wrong-code limit: an attempt is reserved before
 * the code is checked, a refused reservation is answered 429 without checking
 * anything, and a correct code resets the counter. The tokens Supabase issues
 * for a correct code replace the stored ones at once.
 *
 * Plain backup codes appear only in the answer of the action that created
 * them, never in the loader.
 *
 * @see {@link file://./../../modules/auth/mfa/factors.server.ts}
 * @see {@link file://./../../modules/auth/mfa/attempts.server.ts}
 * @see {@link file://./../../components/mfa/security-forms.ts}
 */
import { useState } from "react";
import type { Prisma } from "@prisma/client";
import type {
  ActionFunctionArgs,
  LoaderFunctionArgs,
  MetaFunction,
} from "react-router";
import { data, redirect, useLoaderData } from "react-router";
import { z } from "zod";
import type { AuthSession } from "@server/session";
import { AuthenticatorList } from "~/components/mfa/authenticator-list";
import { BackupCodesSummary } from "~/components/mfa/backup-codes-summary";
import { EnrollAuthenticator } from "~/components/mfa/enroll-authenticator";
import {
  ConfirmEnrollmentSchema,
  CURRENT_CODE_REQUIRED_MESSAGE,
  EMAIL_CODE_REQUIRED_MESSAGE,
  RegenerateBackupCodesSchema,
  RemoveAuthenticatorSchema,
  StartEnrollmentSchema,
} from "~/components/mfa/security-forms";
import { Button } from "~/components/shared/button";
import { Card } from "~/components/shared/card";
import {
  consumeConfirmationCode,
  issueConfirmationCode,
  restoreConfirmationCode,
  withdrawConfirmationCode,
} from "~/modules/auth/confirmation-code.server";
import type { SpentConfirmationCode } from "~/modules/auth/confirmation-code.server";
import {
  clearFailedCodeAttempts,
  releaseCodeAttempt,
  reserveCodeAttempt,
} from "~/modules/auth/mfa/attempts.server";
import {
  clearBackupCodes,
  countBackupCodes,
  generateBackupCodes,
} from "~/modules/auth/mfa/backup-codes.server";
import { runBestEffort } from "~/modules/auth/mfa/best-effort.server";
import type { MfaFactor } from "~/modules/auth/mfa/factors.server";
import {
  listVerifiedFactors,
  removeFactor,
  startEnrollment,
  verifyAnyFactorCode,
  verifyFactorCode,
} from "~/modules/auth/mfa/factors.server";
import {
  sendMfaChangedEmail,
  sendMfaSetupCodeEmail,
} from "~/modules/auth/mfa/notify.server";
import { getUserByID } from "~/modules/user/service.server";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { checkExhaustiveSwitch } from "~/utils/check-exhaustive-switch";
import { getClientIpFromHeaders } from "~/utils/client-ip.server";
import { makeShelfError, notAllowedMethod, ShelfError } from "~/utils/error";
import {
  error,
  getActionMethod,
  parseData,
  payload,
} from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";

const IntentSchema = z.object({
  intent: z.enum([
    "send-setup-code",
    "start-enrollment",
    "confirm-enrollment",
    "remove-authenticator",
    "regenerate-backup-codes",
  ]),
});

/**
 * Whether the user signs in with SSO. Two-factor settings are not offered to
 * them: their identity provider owns sign-in security.
 *
 * @param userId - The signed-in user
 * @returns `true` for an SSO user
 */
async function isSsoUser(userId: string): Promise<boolean> {
  const user = await getUserByID(userId, {
    select: { sso: true } satisfies Prisma.UserSelect,
  });
  return user.sso;
}

/**
 * Shows the user's authenticators and how many backup codes they have left.
 *
 * @param args.context - The load context holding the signed-in session
 * @param args.request - The page request
 * @returns The authenticators and the backup code count; a redirect to the General tab for an SSO user
 * @throws The error response when the permission check or a lookup fails
 */
export async function loader({ context, request }: LoaderFunctionArgs) {
  const { userId } = context.getSession();

  try {
    await requirePermission({
      userId,
      request,
      entity: PermissionEntity.userData,
      action: PermissionAction.read,
    });

    if (await isSsoUser(userId)) {
      return redirect("/account-details/general");
    }

    const [factors, backupCodesRemaining] = await Promise.all([
      listVerifiedFactors(userId),
      countBackupCodes(userId),
    ]);

    return payload({ title: "Security", factors, backupCodesRemaining });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    throw data(error(reason), { status: reason.status });
  }
}

/** A 400 answer for a code that was checked and not accepted. */
function rejectedCode() {
  return new ShelfError({
    cause: null,
    message:
      "That code is not valid. Check your authenticator app and try again.",
    label: "Auth",
    shouldBeCaptured: false,
    status: 400,
  });
}

/** A 429 answer for a code entered while code entry is locked. */
function lockedError() {
  return new ShelfError({
    cause: null,
    message: "Too many wrong codes. Try again later.",
    label: "Auth",
    shouldBeCaptured: false,
    status: 429,
  });
}

/** A 400 answer for an emailed code that is wrong, expired or was never sent. */
function rejectedSetupCode() {
  return new ShelfError({
    cause: null,
    message:
      "That code is not valid or has expired. Check the email, or send a new code.",
    label: "Auth",
    shouldBeCaptured: false,
    status: 400,
  });
}

/**
 * Adds the per-user rules to the name step: the name must not be used by
 * another of the user's authenticators, and the user must prove it is them.
 * A user who already has an authenticator enters a current code from it; a
 * user who has none enters the code emailed to them. Without that proof, a
 * stolen session could add the attacker's own app, and then lock the owner
 * out or use its codes to remove the user's authenticators.
 *
 * @param factors - The user's verified authenticators
 * @returns The name-step schema for this user
 */
function startEnrollmentSchemaFor(factors: MfaFactor[]) {
  const taken = new Set(
    factors.map((factor) => (factor.friendlyName ?? "").trim().toLowerCase())
  );
  const needsCurrentCode = factors.length > 0;
  return StartEnrollmentSchema.superRefine(
    ({ friendlyName, currentCode, emailCode }, ctx) => {
      if (taken.has(friendlyName.toLowerCase())) {
        ctx.addIssue({
          code: "custom",
          message: "You already have an authenticator with this name.",
          path: ["friendlyName"],
        });
      }
      if (needsCurrentCode && !/^\d{6}$/.test(currentCode ?? "")) {
        ctx.addIssue({
          code: "custom",
          message: CURRENT_CODE_REQUIRED_MESSAGE,
          path: ["currentCode"],
        });
      }
      if (!needsCurrentCode && !/^\d{6}$/.test(emailCode ?? "")) {
        ctx.addIssue({
          code: "custom",
          message: EMAIL_CODE_REQUIRED_MESSAGE,
          path: ["emailCode"],
        });
      }
    }
  );
}

/** A not-found answer for a factor id the action will not act on. */
function factorNotFound(factorId: string) {
  return new ShelfError({
    cause: null,
    message: "This authenticator could not be found.",
    additionalData: { factorId },
    label: "Auth",
    shouldBeCaptured: false,
    status: 404,
  });
}

/**
 * Handles the intents of the Security tab (see the file JSDoc).
 *
 * @param args.context - The load context holding the signed-in session
 * @param args.request - The form POST
 * @returns The intent's answer, or the error with `lockedUntil` while code
 *   entry is locked
 */
export async function action({ context, request }: ActionFunctionArgs) {
  const authSession = context.getSession();
  // Every intent acts on the session's user; no id is read from the form.
  const { userId } = authSession;
  /**
   * The end of the code-entry lock, when one is in force after this request:
   * set on a refused reservation and on the attempt that used up the limit.
   */
  let lockedUntil: string | null = null;

  /**
   * Reserves a code attempt for the user, and refuses the request without
   * checking anything when code entry is locked.
   */
  async function reserveAttempt() {
    const reservation = await reserveCodeAttempt(userId);
    lockedUntil = reservation.lockedUntil?.toISOString() ?? null;
    if (!reservation.allowed) {
      throw lockedError();
    }
    return reservation.reserved;
  }

  /**
   * Stores the session a user-scoped call restored. The call may have
   * refreshed it, and a failed call or a rejected code returns no session, so
   * without this the cookie would keep a refresh token that is already spent.
   */
  function keepRestoredSession(restored: AuthSession) {
    context.setSession(restored);
  }

  /**
   * Runs a code check whose attempt is already reserved. A check that fails
   * without an answer (Supabase down or rate limited) gives the attempt back,
   * so an outage cannot lock the user out. A rejected code is an answer and
   * stays counted.
   */
  async function checkReserved<T>(
    reserved: { attempt: number; at: Date },
    check: () => Promise<T>
  ): Promise<T> {
    try {
      return await check();
    } catch (cause) {
      const lock = await runBestEffort(
        () => releaseCodeAttempt(userId, reserved),
        "Could not give back a code attempt after a check that failed without an answer",
        userId
      );
      // The refund changes nothing when the counter has moved on, so the
      // lock in force is the one read after it. `undefined` means the refund
      // failed, and the lock this attempt may have set still stands.
      if (lock !== undefined) {
        lockedUntil = lock?.toISOString() ?? null;
      }
      throw cause;
    }
  }

  /**
   * Checks a code against the user's verified authenticators under the
   * wrong-code limit, and stores the new session Supabase issues for it.
   *
   * @param code - The 6-digit code
   * @returns The new session, for any call that follows in this request
   * @throws {ShelfError} 429 while code entry is locked, 400 for a wrong code
   */
  async function verifyCurrentCode(code: string) {
    const reserved = await reserveAttempt();
    const verified = await checkReserved(reserved, () =>
      verifyAnyFactorCode({
        authSession,
        code,
        clientIp: getClientIpFromHeaders(request.headers),
        onSessionRestored: keepRestoredSession,
      })
    );
    if (!verified) {
      throw rejectedCode();
    }
    context.setSession(verified);
    lockedUntil = null;
    await clearFailedCodeAttempts(userId);
    return verified;
  }

  try {
    const method = getActionMethod(request);
    if (method !== "POST") {
      throw notAllowedMethod(method);
    }

    await requirePermission({
      userId,
      request,
      entity: PermissionEntity.userData,
      action: PermissionAction.update,
    });

    if (await isSsoUser(userId)) {
      throw new ShelfError({
        cause: null,
        message:
          "Two-factor authentication for your account is managed by your SSO provider.",
        label: "Auth",
        shouldBeCaptured: false,
        status: 403,
      });
    }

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
    const clientIp = getClientIpFromHeaders(request.headers);

    switch (intent) {
      case "send-setup-code": {
        const factors = await listVerifiedFactors(userId);
        if (factors.length > 0) {
          throw new ShelfError({
            cause: null,
            message:
              "You already have an authenticator. Enter a code from it instead.",
            label: "Auth",
            shouldBeCaptured: false,
            status: 400,
          });
        }

        const scope = { userId, purpose: "MFA_SETUP" as const };
        const issued = await issueConfirmationCode(scope);
        if (!issued.issued) {
          throw new ShelfError({
            cause: null,
            message: `We just emailed you a code. You can ask for another in ${issued.waitSeconds} seconds.`,
            label: "Auth",
            shouldBeCaptured: false,
            status: 429,
          });
        }

        try {
          await sendMfaSetupCodeEmail({ userId, code: issued.code });
        } catch (cause) {
          // A code that never arrived must not hold up the next one.
          await runBestEffort(
            () => withdrawConfirmationCode(scope, issued.code),
            "Could not take back a setup code that was not sent",
            userId
          );
          throw cause;
        }

        return payload({ setupCodeSent: true });
      }

      case "start-enrollment": {
        const factors = await listVerifiedFactors(userId);
        const { friendlyName, currentCode, emailCode } = parseData(
          formData,
          startEnrollmentSchemaFor(factors),
          { shouldBeCaptured: false }
        );

        // Checked before any unverified factor exists, so only one of the
        // user's existing authenticators, or the emailed code for a first
        // one, can satisfy it. The schema already requires the right code
        // for this user.
        const hasAuthenticator = factors.length > 0;
        const setupCodeScope = { userId, purpose: "MFA_SETUP" as const };
        let sessionForEnrollment = authSession;
        let spentSetupCode: SpentConfirmationCode | null = null;
        if (hasAuthenticator) {
          sessionForEnrollment = await verifyCurrentCode(currentCode ?? "");
        } else {
          // Counted like any other code, so the emailed code cannot be
          // guessed by trying. Spending it is the check: of two requests
          // with the same code, only one gets past here.
          const reserved = await reserveAttempt();
          spentSetupCode = await consumeConfirmationCode(
            setupCodeScope,
            emailCode ?? ""
          );
          if (!spentSetupCode) {
            throw rejectedSetupCode();
          }
          // A right emailed code gives back only its own attempt. It never
          // clears the count, which also guards authenticator codes.
          const lock = await runBestEffort(
            () => releaseCodeAttempt(userId, reserved),
            "Could not give back the attempt of a correct setup code",
            userId
          );
          if (lock !== undefined) {
            lockedUntil = lock?.toISOString() ?? null;
          }
        }

        let enrollment: Awaited<ReturnType<typeof startEnrollment>>;
        try {
          enrollment = await startEnrollment({
            authSession: sessionForEnrollment,
            friendlyName,
            clientIp,
            onSessionRestored: keepRestoredSession,
          });
        } catch (cause) {
          // The code stays usable, so a failed start can be tried again
          // without a new email.
          const spent = spentSetupCode;
          if (spent) {
            await runBestEffort(
              () =>
                restoreConfirmationCode(setupCodeScope, emailCode ?? "", spent),
              "Could not put back a setup code after a failed start",
              userId
            );
          }
          throw cause;
        }
        // Restoring the session may have refreshed it.
        context.setSession(enrollment.authSession);
        // Only this factor can be confirmed. A factor created outside Shelf
        // never passed the checks above.
        context.setEnrollingFactor(enrollment.factorId);

        return payload({
          factorId: enrollment.factorId,
          qrCodeImage: enrollment.qrCodeImage,
          secret: enrollment.secret,
        });
      }

      case "confirm-enrollment": {
        const { factorId, otp: code } = parseData(
          formData,
          ConfirmEnrollmentSchema,
          { shouldBeCaptured: false }
        );

        // Only the factor Shelf started adding in this session can be
        // confirmed: starting it is where the user proved it is them.
        if (context.getEnrollingFactor() !== factorId) {
          throw new ShelfError({
            cause: null,
            message: "This setup is no longer active. Start again.",
            additionalData: { factorId },
            label: "Auth",
            shouldBeCaptured: false,
            status: 400,
          });
        }

        // And only while it is still being added.
        const factors = await listVerifiedFactors(userId);
        if (factors.some((factor) => factor.id === factorId)) {
          throw factorNotFound(factorId);
        }

        const reserved = await reserveAttempt();
        // A factor id that is not the user's simply fails here: Supabase only
        // verifies factors of the session's user.
        const verified = await checkReserved(reserved, () =>
          verifyFactorCode({
            authSession,
            factorId,
            code,
            clientIp,
            onSessionRestored: keepRestoredSession,
          })
        );
        if (!verified) {
          throw rejectedCode();
        }
        context.setSession(verified);
        context.clearEnrollingFactor();
        lockedUntil = null;

        // The authenticator is active from here on and the factor can no
        // longer be confirmed, so nothing below may fail the request: an
        // error answer would send the user back to a form that can never
        // succeed, with two-factor authentication already on.
        await runBestEffort(
          () => clearFailedCodeAttempts(userId),
          "Could not reset the wrong-code counter after an authenticator was added",
          userId
        );

        // A first authenticator always gets a new set, which replaces any
        // codes left over from an earlier setup: those must never work again.
        // With another authenticator already there, the user keeps their
        // codes unless every one is used up.
        const backupCodes = await runBestEffort(
          async () =>
            factors.length === 0 || (await countBackupCodes(userId)) === 0
              ? generateBackupCodes(userId)
              : null,
          "Could not create backup codes after an authenticator was added",
          userId
        );

        void sendMfaChangedEmail({ userId, change: "authenticator-added" });
        return payload({
          confirmed: true,
          backupCodes: backupCodes ?? undefined,
          // The user is told to create their codes from the Security tab.
          backupCodesFailed: backupCodes === undefined,
        });
      }

      case "remove-authenticator": {
        const { factorId, otp: code } = parseData(
          formData,
          RemoveAuthenticatorSchema,
          { shouldBeCaptured: false }
        );

        const factors = await listVerifiedFactors(userId);
        if (!factors.some((factor) => factor.id === factorId)) {
          throw factorNotFound(factorId);
        }

        const verified = await verifyCurrentCode(code);

        // With the last authenticator two-factor authentication goes off, and
        // its backup codes must not outlive it. They are deleted first, so a
        // failure here stops before anything is removed: the reverse order
        // could leave codes behind that still open a later setup.
        if (factors.length === 1) {
          await clearBackupCodes(userId);
        }

        // Removing a verified factor needs the aal2 session the code produced.
        const afterRemoval = await removeFactor({
          authSession: verified,
          factorId,
          clientIp,
          onSessionRestored: keepRestoredSession,
        });
        context.setSession(afterRemoval);

        void sendMfaChangedEmail({ userId, change: "authenticator-removed" });
        return payload({ removed: true });
      }

      case "regenerate-backup-codes": {
        const { otp: code } = parseData(formData, RegenerateBackupCodesSchema, {
          shouldBeCaptured: false,
        });

        // Without an authenticator there is nothing to check the code against;
        // refused before an attempt is counted.
        const factors = await listVerifiedFactors(userId);
        if (factors.length === 0) {
          throw new ShelfError({
            cause: null,
            message: "Set up an authenticator app first.",
            label: "Auth",
            shouldBeCaptured: false,
            status: 400,
          });
        }

        await verifyCurrentCode(code);

        const backupCodes = await generateBackupCodes(userId);
        void sendMfaChangedEmail({
          userId,
          change: "backup-codes-regenerated",
        });
        return payload({ backupCodes });
      }

      default: {
        checkExhaustiveSwitch(intent);
        throw notAllowedMethod(method);
      }
    }
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    // The page shows every error inline, so no toast is sent.
    return data(
      { ...error(reason, false), lockedUntil },
      { status: reason.status }
    );
  }
}

/** Sets the page title from the loader's title. */
export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: data ? appendToMetaTitle(data.title) : "" },
];

export const handle = {
  breadcrumb: () => "Security",
};

/**
 * The Security tab: the two-factor authentication card with the user's
 * authenticators, the way to add one, and the backup code summary.
 */
export default function SecurityPage() {
  const { factors, backupCodesRemaining } = useLoaderData<typeof loader>();
  const [isEnrolling, setIsEnrolling] = useState(false);
  const hasFactors = factors.length > 0;

  return (
    <div className="mb-2.5 flex flex-col justify-between gap-3">
      <Card className="my-0">
        <div className="mb-6">
          <h3 className="text-text-lg font-semibold">
            Two-factor authentication
          </h3>
          <p className="text-sm text-gray-600">
            Add a second step to your sign-in. After your password, you enter a
            6-digit code from an authenticator app.
          </p>
        </div>

        {hasFactors ? <AuthenticatorList factors={factors} /> : null}

        {isEnrolling ? (
          <EnrollAuthenticator
            hasAuthenticator={hasFactors}
            onDone={() => setIsEnrolling(false)}
            onCancel={() => setIsEnrolling(false)}
          />
        ) : (
          <Button
            type="button"
            variant={hasFactors ? "secondary" : "primary"}
            className="mt-4"
            onClick={() => setIsEnrolling(true)}
          >
            {hasFactors
              ? "Add another authenticator"
              : "Set up authenticator app"}
          </Button>
        )}
      </Card>

      {hasFactors ? (
        <BackupCodesSummary remaining={backupCodesRemaining} />
      ) : null}
    </div>
  );
}
