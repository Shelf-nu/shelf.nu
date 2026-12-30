/**
 * The "turn on two-factor" dialog shown after sign-in.
 *
 * Rendered by the authenticated layout with the decision of
 * `getMfaSetupPrompt`: shown to people without an authenticator who do not
 * sign in with single sign-on, have not declined and are not snoozed. Each
 * control posts its answer to `/api/user/mfa-setup-prompt`; the dialog closes
 * once the answer is saved and offers a retry when saving fails.
 *
 * - "Set up two-factor" posts `setup` with a redirect to Settings > Security,
 *   so the page opens after the answer is saved.
 * - "Not now" is the dialog's cancel control, so it takes the focus when the
 *   dialog opens; it and Escape post `snooze`.
 * - "Don't ask again" (once the person answered before) posts `decline`.
 *
 * Never shown on Settings > Security itself, which already holds the setup,
 * nor while the workspace is still loading behind its spinner.
 *
 * @see {@link file://./../../modules/auth/mfa/setup-prompt.server.ts} Who is asked, and what each answer stores
 * @see {@link file://./../../routes/api+/user.mfa-setup-prompt.ts} Stores the answers
 * @see {@link file://./../../routes/_layout+/_layout.tsx} Renders the dialog
 */
import { useEffect, useState } from "react";
import { ShieldCheckIcon } from "lucide-react";
import { useFetcher, useLocation } from "react-router";
import { Button } from "~/components/shared/button";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/shared/modal";
import { useFetcherOutcomeSinceOpen } from "~/hooks/use-fetcher-error-since-open";

/** Where the dialog posts its answer. */
export const MFA_SETUP_PROMPT_ACTION = "/api/user/mfa-setup-prompt";

/** The security settings page, which holds the authenticator setup. */
const SECURITY_SETTINGS_PATH = "/account-details/security";

type Answer = "setup" | "snooze" | "decline";

/** The layout loader's decision: whether to ask, and whether to offer "Don't ask again". */
export type MfaSetupPromptDecision =
  | { show: false }
  | { show: true; canDecline: boolean };

/**
 * Asks the signed-in person to turn on two-factor authentication.
 *
 * @param props.prompt - The layout loader's decision
 * @param props.greetingName - The name to address the person by (display name
 *   or first name); empty for a title without a name
 * @param props.waiting - True while the workspace is still loading; the
 *   dialog waits so it never sits on the loading spinner
 */
export function MfaSetupPrompt({
  prompt,
  greetingName,
  waiting,
}: {
  prompt: MfaSetupPromptDecision;
  greetingName: string;
  waiting: boolean;
}) {
  const { pathname } = useLocation();
  const shown =
    prompt.show && !waiting && !pathname.startsWith(SECURITY_SETTINGS_PATH);

  return shown ? (
    <MfaSetupDialog
      greetingName={greetingName}
      canDecline={prompt.canDecline}
    />
  ) : null;
}

/**
 * The dialog itself, open until an answer is saved.
 *
 * @param props.greetingName - See `MfaSetupPrompt`
 * @param props.canDecline - Whether to offer "Don't ask again"
 */
function MfaSetupDialog({
  greetingName,
  canDecline,
}: {
  greetingName: string;
  canDecline: boolean;
}) {
  const fetcher = useFetcher();
  const [open, setOpen] = useState(true);
  // The dialog opens on its own, with no trigger for Radix to return focus to,
  // so it remembers what had focus (read during the first render, before the
  // dialog takes it) and hands focus back there when it closes.
  const [returnFocusTo] = useState(() =>
    typeof document === "undefined"
      ? null
      : (document.activeElement as HTMLElement | null)
  );
  const outcome = useFetcherOutcomeSinceOpen(fetcher, open);
  const saving = fetcher.state !== "idle";

  // Closes once the answer is saved. "Set up" redirects instead, and the
  // dialog is not shown on the page it lands on.
  useEffect(() => {
    if (outcome.status === "accepted") setOpen(false);
  }, [outcome.status]);

  /** Posts the answer; the dialog stays open until it is saved. */
  function answer(value: Answer) {
    if (saving) return;
    void fetcher.submit(
      value === "setup"
        ? { answer: value, redirectTo: SECURITY_SETTINGS_PATH }
        : { answer: value },
      { method: "post", action: MFA_SETUP_PROMPT_ACTION }
    );
  }

  const title = greetingName
    ? `${greetingName}, protect your account with two-factor`
    : "Protect your account with two-factor";

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        // "Not now" (the cancel control) and Escape both ask to close.
        if (!next) answer("snooze");
      }}
    >
      <AlertDialogContent
        className="sm:max-w-md"
        onCloseAutoFocus={(event) => {
          // Without a usable element, Radix's default (the page body) stands.
          if (
            returnFocusTo &&
            returnFocusTo.isConnected &&
            returnFocusTo !== document.body
          ) {
            event.preventDefault();
            returnFocusTo.focus();
          }
        }}
      >
        <AlertDialogHeader>
          <span className="flex size-12 items-center justify-center rounded-full bg-primary-50 text-primary-600">
            <ShieldCheckIcon className="size-6" aria-hidden />
          </span>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2">
              <p>
                Two-factor authentication adds a 6-digit code from an
                authenticator app on your phone to your sign-in. Even if someone
                gets hold of your password or your email, they cannot sign in
                without the code.
              </p>
              <p>Setting it up takes about two minutes.</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>

        {/* Stacked buttons: the footer's side-by-side spacing is switched off. */}
        <AlertDialogFooter className="mt-4 flex-col gap-2 sm:flex-col sm:space-x-0">
          <Button
            type="button"
            variant="primary"
            width="full"
            disabled={saving}
            onClick={() => answer("setup")}
          >
            Set up two-factor
          </Button>
          <AlertDialogCancel asChild>
            <Button
              type="button"
              variant="secondary"
              width="full"
              disabled={saving}
            >
              Not now
            </Button>
          </AlertDialogCancel>
          {canDecline ? (
            <div className="mt-1 flex justify-center">
              <Button
                type="button"
                variant="link-gray"
                disabled={saving}
                onClick={() => answer("decline")}
              >
                Don't ask again
              </Button>
            </div>
          ) : null}
        </AlertDialogFooter>

        {outcome.status === "rejected" ? (
          <p role="alert" className="mt-3 text-center text-sm text-error-600">
            {outcome.message ??
              "We could not save your answer. Please try again."}
          </p>
        ) : null}
        {canDecline ? (
          <p className="mt-2 text-center text-xs text-gray-500">
            You can turn it on any time in Settings, Security.
          </p>
        ) : null}
      </AlertDialogContent>
    </AlertDialog>
  );
}
