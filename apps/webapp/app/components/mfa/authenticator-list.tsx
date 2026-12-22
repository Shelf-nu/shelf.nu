/**
 * Authenticator list
 *
 * The signed-in user's authenticator apps on the Security tab, each with a
 * way to remove it. Removing one asks for a current code from any of the
 * user's authenticators; removing the last one turns two-factor
 * authentication off.
 *
 * @see {@link file://./../../routes/_layout+/account-details.security.tsx}
 */
import { useEffect, useId, useState } from "react";
import { useFetcher } from "react-router";
import { useZorm } from "react-zorm";
import Input from "~/components/forms/input";
import { Button } from "~/components/shared/button";
import { DateS } from "~/components/shared/date";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "~/components/shared/modal";
import { useAutoFocus } from "~/hooks/use-auto-focus";
import { useDisabled } from "~/hooks/use-disabled";
import { useFetcherOutcomeSinceOpen } from "~/hooks/use-fetcher-error-since-open";
import { getValidationErrors } from "~/utils/http";
import { CodeLockNotice } from "./code-lock-notice";
import type { SecurityActionData } from "./security-forms";
import {
  RemoveAuthenticatorSchema,
  SECURITY_ACTION_PATH,
} from "./security-forms";
import { useCodeEntryLocked } from "./use-code-entry-locked";

/** One authenticator as the list shows it. */
export type AuthenticatorListItem = {
  /** Supabase factor id */
  id: string;
  /** The name the user gave it, if any */
  friendlyName: string | null;
  /** When it was added (ISO 8601) */
  createdAt: string;
};

/** The name shown for an authenticator, with a fallback for unnamed ones. */
function authenticatorName(factor: AuthenticatorListItem): string {
  return factor.friendlyName?.trim() || "Authenticator app";
}

/**
 * The user's authenticators, each with a remove button.
 *
 * @param props.factors - The user's verified authenticators
 */
export function AuthenticatorList({
  factors,
}: {
  factors: AuthenticatorListItem[];
}) {
  return (
    <ul className="divide-y divide-gray-200 rounded border border-gray-200">
      {factors.map((factor) => (
        <li
          key={factor.id}
          className="flex items-center justify-between gap-4 px-4 py-3"
        >
          <div>
            <p className="font-medium text-gray-900">
              {authenticatorName(factor)}
            </p>
            <p className="text-sm text-gray-600">
              Added <DateS date={factor.createdAt} />
            </p>
          </div>
          <RemoveAuthenticatorDialog
            factor={factor}
            isLast={factors.length === 1}
          />
        </li>
      ))}
    </ul>
  );
}

/**
 * The remove button of one authenticator and its confirmation dialog.
 *
 * @param props.factor - The authenticator to remove
 * @param props.isLast - Whether it is the user's only authenticator
 */
function RemoveAuthenticatorDialog({
  factor,
  isLast,
}: {
  factor: AuthenticatorListItem;
  isLast: boolean;
}) {
  const [open, setOpen] = useState(false);
  const fetcher = useFetcher<SecurityActionData>({
    key: `remove-authenticator-${factor.id}`,
  });
  const outcome = useFetcherOutcomeSinceOpen(fetcher, open);
  const disabled = useDisabled(fetcher);
  const zo = useZorm(`mfaRemove-${factor.id}`, RemoveAuthenticatorSchema);
  const codeRef = useAutoFocus<HTMLInputElement>({ when: open });
  const codeId = useId();
  const descriptionId = useId();
  const name = authenticatorName(factor);

  useEffect(() => {
    if (outcome.status === "accepted") setOpen(false);
  }, [outcome.status]);

  // Only an answer to this opening is shown.
  const answer = outcome.status === "rejected" ? fetcher.data : undefined;
  const lockedUntil = answer?.lockedUntil;
  const isLocked = useCodeEntryLocked(lockedUntil);
  const validationErrors = getValidationErrors<
    typeof RemoveAuthenticatorSchema
  >(answer?.error);
  const codeError =
    validationErrors?.code?.message ||
    zo.errors.code()?.message ||
    (!validationErrors && !isLocked ? outcome.message ?? undefined : undefined);

  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger asChild>
        <Button type="button" variant="secondary">
          Remove
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <fetcher.Form
          ref={zo.ref}
          method="post"
          action={SECURITY_ACTION_PATH}
          className="flex flex-col gap-4"
        >
          <input type="hidden" name="intent" value="remove-authenticator" />
          <input type="hidden" name="factorId" value={factor.id} />
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {name}?</AlertDialogTitle>
            {/* The inner id leaves Radix's own description id in place for
                the dialog, and lets the code field point at the same text. */}
            <AlertDialogDescription>
              <span id={descriptionId}>
                Enter a code from one of your authenticator apps to confirm.
                {isLast ? " This turns two-factor authentication off." : null}
              </span>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Input
            ref={codeRef}
            id={codeId}
            label="Code"
            name={zo.fields.code()}
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            required
            disabled={disabled || isLocked}
            aria-describedby={descriptionId}
            error={codeError}
          />
          <CodeLockNotice lockedUntil={lockedUntil} />
          <AlertDialogFooter>
            <div className="flex justify-end gap-2">
              <AlertDialogCancel asChild>
                <Button type="button" variant="secondary" disabled={disabled}>
                  Cancel
                </Button>
              </AlertDialogCancel>
              <Button
                type="submit"
                variant="danger"
                disabled={disabled || isLocked}
              >
                {disabled ? "Removing..." : "Remove"}
              </Button>
            </div>
          </AlertDialogFooter>
        </fetcher.Form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
