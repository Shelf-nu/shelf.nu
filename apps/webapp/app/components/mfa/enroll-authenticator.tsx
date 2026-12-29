/**
 * Enroll authenticator
 *
 * The steps of adding an authenticator app: prove it is you and name it, scan
 * the QR code (or type the key), enter the first code. The proof is a code
 * from an authenticator the user already has, or a code emailed to them when
 * this is their first. A first authenticator's answer carries the new backup
 * codes, shown once in the backup codes panel before the flow ends.
 *
 * It posts through fetchers to the Security action (or the `action` given),
 * so the page around it does not navigate, and it reads nothing from any
 * route's loader. That lets other pages offer the same flow.
 *
 * @see {@link file://./../../routes/_layout+/account-details.security.tsx}
 * @see {@link file://./backup-codes-panel.tsx}
 */
import { useEffect, useId, useRef } from "react";
import type { ReactNode } from "react";
import { useFetcher } from "react-router";
import { useZorm } from "react-zorm";
import Input from "~/components/forms/input";
import { ShelfOTP } from "~/components/forms/otp-input";
import { Button } from "~/components/shared/button";
import { useAutoFocus } from "~/hooks/use-auto-focus";
import { useDisabled } from "~/hooks/use-disabled";
import { getValidationErrors } from "~/utils/http";
import { BackupCodesPanel } from "./backup-codes-panel";
import { CodeLockNotice } from "./code-lock-notice";
import type { SecurityActionData } from "./security-forms";
import {
  ConfirmEnrollmentSchema,
  FRIENDLY_NAME_MAX_LENGTH,
  SECURITY_ACTION_PATH,
  StartEnrollmentSchema,
} from "./security-forms";
import { useCodeEntryLocked } from "./use-code-entry-locked";

/** Props of {@link EnrollAuthenticator}. */
type EnrollAuthenticatorProps = {
  /** The action that handles the enrollment intents */
  action?: string;
  /**
   * Whether the user already has an authenticator. Adding another one then
   * needs a current code from an existing one; a first one needs the code
   * the flow emails on request.
   */
  hasAuthenticator?: boolean;
  /** Called once the authenticator is added (and any backup codes saved) */
  onDone: () => void;
  /** Called when the user leaves the flow before finishing; no button without it */
  onCancel?: () => void;
  /**
   * A way out shown under the name and scan steps, such as a skip link. It is
   * gone once the authenticator is confirmed: from then on the backup codes
   * have to be saved, and leaving would lose them.
   */
  wayOut?: ReactNode;
};

/**
 * The add-an-authenticator flow, from naming it to saving the backup codes.
 *
 * @param props - See {@link EnrollAuthenticatorProps}
 */
export function EnrollAuthenticator({
  action = SECURITY_ACTION_PATH,
  hasAuthenticator = false,
  onDone,
  onCancel,
  wayOut,
}: EnrollAuthenticatorProps) {
  const startFetcher = useFetcher<SecurityActionData>();
  const confirmFetcher = useFetcher<SecurityActionData>();

  const started = startFetcher.data;
  const enrollment =
    started?.factorId && started.qrCodeImage && started.secret
      ? {
          factorId: started.factorId,
          qrCodeImage: started.qrCodeImage,
          secret: started.secret,
        }
      : null;

  const confirmedData = confirmFetcher.data;
  const isConfirmed = confirmedData?.confirmed === true;
  const backupCodes = confirmedData?.backupCodes;
  const backupCodesFailed = confirmedData?.backupCodesFailed === true;

  // Without new backup codes there is nothing left to show. `onDone` is
  // called once, however often the parent hands in a new callback.
  const doneCalled = useRef(false);
  useEffect(() => {
    if (
      isConfirmed &&
      !backupCodes &&
      !backupCodesFailed &&
      !doneCalled.current
    ) {
      doneCalled.current = true;
      onDone();
    }
  }, [isConfirmed, backupCodes, backupCodesFailed, onDone]);

  if (isConfirmed && backupCodesFailed) {
    return <BackupCodesFailedNotice onDone={onDone} />;
  }

  if (isConfirmed && backupCodes) {
    return <BackupCodesPanel codes={backupCodes} onDone={onDone} />;
  }

  if (enrollment) {
    return (
      <>
        <ScanStep
          action={action}
          fetcher={confirmFetcher}
          enrollment={enrollment}
          onCancel={onCancel}
        />
        {/* No way out while the code is being checked: a first authenticator
            answers with backup codes that are shown only once. */}
        {confirmFetcher.state === "idle" ? wayOut : null}
      </>
    );
  }

  return (
    <>
      <NameStep
        action={action}
        fetcher={startFetcher}
        hasAuthenticator={hasAuthenticator}
        onCancel={onCancel}
      />
      {wayOut}
    </>
  );
}

/** A fetcher posting to the Security action. */
type SecurityFetcher = ReturnType<typeof useFetcher<SecurityActionData>>;

/**
 * The first step: proof that it is the account owner, and the
 * authenticator's name.
 *
 * @param props.action - Where the form posts
 * @param props.fetcher - The fetcher that starts the enrollment
 * @param props.hasAuthenticator - Whether to ask for a current authenticator
 *   code (true) or for an emailed code (false)
 * @param props.onCancel - Leaves the flow, if offered
 */
function NameStep({
  action,
  fetcher,
  hasAuthenticator,
  onCancel,
}: {
  action: string;
  fetcher: SecurityFetcher;
  hasAuthenticator: boolean;
  onCancel?: () => void;
}) {
  const zo = useZorm("mfaStartEnrollment", StartEnrollmentSchema);
  const disabled = useDisabled(fetcher);
  // Sending a code and starting the setup never run at once: each request
  // writes the whole session cookie back, and a send that finished last
  // would drop the marker of the setup this step starts.
  const sendFetcher = useFetcher<SecurityActionData>();
  const sending = useDisabled(sendFetcher);
  const helperId = useId();
  const currentCodeHelperId = useId();
  const currentCodeId = useId();
  // The first field gets focus: the current code when it is asked for.
  const currentCodeRef = useAutoFocus<HTMLInputElement>({
    when: hasAuthenticator,
  });
  const nameRef = useAutoFocus<HTMLInputElement>({ when: !hasAuthenticator });
  const serverError = fetcher.data?.error ?? null;
  const lockedUntil = fetcher.data?.lockedUntil;
  const isLocked = useCodeEntryLocked(lockedUntil);
  const validationErrors =
    getValidationErrors<typeof StartEnrollmentSchema>(serverError);
  /** The action's message when it is not a field validation error. */
  const actionMessage =
    serverError && !validationErrors && !isLocked
      ? serverError.message
      : undefined;
  const currentCodeError = hasAuthenticator
    ? validationErrors?.currentCode?.message || actionMessage
    : undefined;
  // The action's own message belongs to the code field in both variants: it
  // is the code that was refused.
  const emailCodeError = hasAuthenticator
    ? undefined
    : validationErrors?.emailCode?.message || actionMessage;
  const nameError =
    validationErrors?.friendlyName?.message ||
    zo.errors.friendlyName()?.message;

  return (
    <fetcher.Form
      ref={zo.ref}
      method="post"
      action={action}
      className="mt-4 flex flex-col gap-4"
    >
      <input type="hidden" name="intent" value="start-enrollment" />
      <CompanionVersionNote />
      {hasAuthenticator ? (
        <div>
          <Input
            ref={currentCodeRef}
            id={currentCodeId}
            label="Current code"
            name={zo.fields.currentCode()}
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            required
            disabled={disabled || isLocked}
            aria-describedby={currentCodeHelperId}
            error={currentCodeError}
          />
          <p id={currentCodeHelperId} className="mt-1 text-sm text-gray-600">
            Enter a code from an authenticator you already use. This confirms it
            is you.
          </p>
          <CodeLockNotice lockedUntil={lockedUntil} />
        </div>
      ) : (
        <EmailCodeField
          action={action}
          sendFetcher={sendFetcher}
          name={zo.fields.emailCode()}
          error={emailCodeError}
          disabled={disabled || isLocked}
          lockedUntil={lockedUntil}
        />
      )}
      <div>
        <Input
          ref={nameRef}
          id="mfa-friendly-name"
          label="Name"
          name={zo.fields.friendlyName()}
          maxLength={FRIENDLY_NAME_MAX_LENGTH}
          autoComplete="off"
          required
          disabled={disabled}
          aria-describedby={helperId}
          error={nameError}
        />
        <p id={helperId} className="mt-1 text-sm text-gray-600">
          For example: Phone. It helps you tell your authenticators apart.
        </p>
      </div>
      <div className="flex gap-2">
        <Button type="submit" disabled={disabled || sending || isLocked}>
          {disabled ? "Starting..." : "Continue"}
        </Button>
        {onCancel ? (
          <Button type="button" variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
      </div>
    </fetcher.Form>
  );
}

/**
 * The emailed-code part of the name step, for a first authenticator: a button
 * that asks the action to email a code, and the field to type it into.
 *
 * The send uses its own fetcher, so it neither submits nor resets the form
 * around it. The name step owns that fetcher, to hold its submit while a send
 * is in flight.
 *
 * @param props.action - Where the send posts
 * @param props.sendFetcher - The fetcher that sends the code
 * @param props.name - The form field name of the code
 * @param props.error - The error to show under the field, if any
 * @param props.disabled - Whether the field and the button are disabled
 * @param props.lockedUntil - The end of a code-entry lock, if one is in force
 */
function EmailCodeField({
  action,
  sendFetcher,
  name,
  error,
  disabled,
  lockedUntil,
}: {
  action: string;
  sendFetcher: SecurityFetcher;
  name: string;
  error?: string;
  disabled: boolean;
  lockedUntil?: string | null;
}) {
  const sending = useDisabled(sendFetcher);
  const fieldId = useId();
  const helperId = useId();
  const statusId = useId();
  const sent = sendFetcher.data?.setupCodeSent === true;
  const sendError = sendFetcher.data?.error?.message;
  const sendLabel = sending
    ? "Sending..."
    : sent
    ? "Send a new code"
    : "Email me a code";
  /** What the last send did; empty until one was asked for. */
  const sendStatus =
    sendError ??
    (sent ? "Code sent. Check your inbox. It works for 10 minutes." : "");

  return (
    <div>
      <Input
        id={fieldId}
        label="Email code"
        name={name}
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={6}
        required
        disabled={disabled}
        aria-describedby={`${helperId} ${statusId}`}
        error={error}
      />
      <p id={helperId} className="mt-1 text-sm text-gray-600">
        We email a 6-digit code to your account address. This confirms it is
        you.
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <Button
          type="button"
          variant="secondary"
          disabled={disabled || sending}
          onClick={() => {
            void sendFetcher.submit(
              { intent: "send-setup-code" },
              { method: "post", action }
            );
          }}
        >
          {sendLabel}
        </Button>
        <p id={statusId} role="status" className="text-sm text-gray-700">
          {sendStatus}
        </p>
      </div>
      <CodeLockNotice lockedUntil={lockedUntil} />
    </div>
  );
}

/**
 * The second step: scan the QR code (or type the key), then enter the code.
 *
 * @param props.action - Where the form posts
 * @param props.fetcher - The fetcher that confirms the enrollment
 * @param props.enrollment - The unverified factor and its QR code and secret
 * @param props.onCancel - Leaves the flow, if offered
 */
function ScanStep({
  action,
  fetcher,
  enrollment,
  onCancel,
}: {
  action: string;
  fetcher: SecurityFetcher;
  enrollment: { factorId: string; qrCodeImage: string; secret: string };
  onCancel?: () => void;
}) {
  const zo = useZorm("mfaConfirmEnrollment", ConfirmEnrollmentSchema);
  const disabled = useDisabled(fetcher);
  const codeRef = useAutoFocus<HTMLInputElement>();
  const serverError = fetcher.data?.error ?? null;
  const lockedUntil = fetcher.data?.lockedUntil;
  const isLocked = useCodeEntryLocked(lockedUntil);
  const validationErrors =
    getValidationErrors<typeof ConfirmEnrollmentSchema>(serverError);
  const codeError =
    validationErrors?.otp?.message ||
    zo.errors.otp()?.message ||
    (serverError && !validationErrors && !isLocked
      ? serverError.message
      : undefined);

  return (
    <div className="mt-4 flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <p className="text-sm font-medium text-gray-900">
          1. Scan this QR code with your authenticator app.
        </p>
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
          <img
            src={enrollment.qrCodeImage}
            alt="QR code to scan with your authenticator app"
            width={200}
            height={200}
            className="rounded border border-gray-200 bg-always-white"
          />
          <div className="text-sm text-gray-600">
            <p>Can&apos;t scan? Enter this key instead:</p>
            <code className="mt-1 block break-all rounded bg-gray-50 px-2 py-1 font-mono text-gray-900">
              {enrollment.secret}
            </code>
          </div>
        </div>
      </div>

      <fetcher.Form
        ref={zo.ref}
        method="post"
        action={action}
        className="flex flex-col gap-4"
      >
        <input type="hidden" name="intent" value="confirm-enrollment" />
        <input type="hidden" name="factorId" value={enrollment.factorId} />
        <p className="text-sm font-medium text-gray-900">
          2. Enter the 6-digit code the app shows.
        </p>
        <div className="max-w-xs">
          <ShelfOTP
            name={zo.fields.otp()}
            inputRef={codeRef}
            disabled={disabled || isLocked}
            resetKey={fetcher.data}
            error={codeError}
          />
        </div>
        <CodeLockNotice lockedUntil={lockedUntil} />
        <div className="flex gap-2">
          <Button type="submit" disabled={disabled || isLocked}>
            {disabled ? "Checking..." : "Verify"}
          </Button>
          {onCancel ? (
            <Button
              type="button"
              variant="secondary"
              onClick={onCancel}
              // Leaving while the code is checked would drop the backup
              // codes the answer may carry.
              disabled={disabled}
            >
              Cancel
            </Button>
          ) : null}
        </div>
      </fetcher.Form>
    </div>
  );
}

/**
 * Shown when the authenticator was added but its backup codes could not be
 * created. It stays until the user continues, so they do not leave without
 * knowing they have no way back in yet if they lose the authenticator.
 *
 * @param props.onDone - Called when the user continues
 */
function BackupCodesFailedNotice({ onDone }: { onDone: () => void }) {
  return (
    <div
      role="alert"
      className="flex flex-col gap-3 rounded border border-warning-200 bg-warning-25 p-4"
    >
      <div>
        <h4 className="text-base font-semibold">
          Authenticator added, but you have no backup codes yet
        </h4>
        <p className="text-sm text-gray-600">
          Two-factor authentication is on. We could not create your backup
          codes, which you need to sign in if you lose your authenticator. Open
          the Security tab in your account settings and choose "Generate new
          codes".
        </p>
      </div>
      <div>
        <Button type="button" onClick={onDone}>
          Continue
        </Button>
      </div>
    </div>
  );
}

/**
 * Tells mobile app users to update before turning two-factor on. It names no
 * version: an installed build can gain the second sign-in step through an
 * over-the-air update without its version number changing.
 */
function CompanionVersionNote() {
  return (
    <p className="rounded border border-warning-200 bg-warning-25 p-3 text-sm text-gray-700">
      Using the Shelf mobile app? Update it to the latest version before you
      turn this on, or you will not be able to sign in there.
    </p>
  );
}
