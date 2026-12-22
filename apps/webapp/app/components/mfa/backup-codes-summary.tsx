/**
 * Backup codes summary
 *
 * The backup codes card of the Security tab: how many unused codes are left,
 * and a way to replace them with a new set after entering a current
 * authenticator code. The new set is shown once in the backup codes panel and
 * kept only in component state.
 *
 * @see {@link file://./../../routes/_layout+/account-details.security.tsx}
 * @see {@link file://./backup-codes-panel.tsx}
 */
import { useEffect, useId, useState } from "react";
import { useFetcher } from "react-router";
import { useZorm } from "react-zorm";
import Input from "~/components/forms/input";
import { Button } from "~/components/shared/button";
import { Card } from "~/components/shared/card";
import { useAutoFocus } from "~/hooks/use-auto-focus";
import { useDisabled } from "~/hooks/use-disabled";
import { useFetcherOutcomeSinceOpen } from "~/hooks/use-fetcher-error-since-open";
import { getValidationErrors } from "~/utils/http";
import { BackupCodesPanel } from "./backup-codes-panel";
import { CodeLockNotice } from "./code-lock-notice";
import type { SecurityActionData } from "./security-forms";
import {
  RegenerateBackupCodesSchema,
  SECURITY_ACTION_PATH,
} from "./security-forms";
import { useCodeEntryLocked } from "./use-code-entry-locked";

/**
 * The backup codes card.
 *
 * @param props.remaining - How many unused backup codes the user has
 */
export function BackupCodesSummary({ remaining }: { remaining: number }) {
  const [isConfirming, setIsConfirming] = useState(false);
  const [newCodes, setNewCodes] = useState<string[] | null>(null);
  const fetcher = useFetcher<SecurityActionData>({
    key: "regenerate-backup-codes",
  });
  const outcome = useFetcherOutcomeSinceOpen(fetcher, isConfirming);
  const disabled = useDisabled(fetcher);
  const zo = useZorm("mfaRegenerateBackupCodes", RegenerateBackupCodesSchema);
  const codeRef = useAutoFocus<HTMLInputElement>({ when: isConfirming });
  const codeId = useId();
  const noteId = useId();

  const acceptedCodes =
    outcome.status === "accepted" ? fetcher.data?.backupCodes : undefined;
  useEffect(() => {
    if (acceptedCodes) {
      setNewCodes(acceptedCodes);
      setIsConfirming(false);
    }
  }, [acceptedCodes]);

  // Only an answer to this opening is shown.
  const answer = outcome.status === "rejected" ? fetcher.data : undefined;
  const lockedUntil = answer?.lockedUntil;
  const isLocked = useCodeEntryLocked(lockedUntil);
  const validationErrors = getValidationErrors<
    typeof RegenerateBackupCodesSchema
  >(answer?.error);
  const codeError =
    validationErrors?.code?.message ||
    zo.errors.code()?.message ||
    (!validationErrors && !isLocked ? outcome.message ?? undefined : undefined);

  return (
    <Card className="my-0">
      <div className="mb-4">
        <h3 className="text-text-lg font-semibold">Backup codes</h3>
        <p className="text-sm text-gray-600">
          {remaining === 1
            ? "1 backup code left"
            : `${remaining} backup codes left`}
        </p>
      </div>

      {newCodes ? (
        <BackupCodesPanel codes={newCodes} onDone={() => setNewCodes(null)} />
      ) : isConfirming ? (
        <fetcher.Form
          ref={zo.ref}
          method="post"
          action={SECURITY_ACTION_PATH}
          className="flex max-w-sm flex-col gap-4"
        >
          <input type="hidden" name="intent" value="regenerate-backup-codes" />
          <p id={noteId} className="text-sm text-gray-600">
            This replaces your current codes. Enter a code from one of your
            authenticator apps to confirm.
          </p>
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
            aria-describedby={noteId}
            error={codeError}
          />
          <CodeLockNotice lockedUntil={lockedUntil} />
          <div className="flex gap-2">
            <Button type="submit" disabled={disabled || isLocked}>
              {disabled ? "Generating..." : "Generate new codes"}
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={disabled}
              onClick={() => setIsConfirming(false)}
            >
              Cancel
            </Button>
          </div>
        </fetcher.Form>
      ) : (
        <div className="flex flex-col items-start gap-1">
          <Button
            type="button"
            variant="secondary"
            onClick={() => setIsConfirming(true)}
          >
            Generate new codes
          </Button>
          <p className="text-sm text-gray-600">
            This replaces your current codes.
          </p>
        </div>
      )}
    </Card>
  );
}
