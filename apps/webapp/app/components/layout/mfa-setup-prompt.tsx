/**
 * The "turn on two-factor" dialog shown after sign-in.
 *
 * Rendered by the authenticated layout when `getMfaSetupPrompt` says so: to
 * password users without an authenticator who have not declined and are not
 * snoozed. Each control posts its answer to `/api/user/mfa-setup-prompt` and
 * closes the dialog straight away; the layout loader then stops asking.
 *
 * - "Set up two-factor" posts `setup` and opens Settings > Security.
 * - "Not now", and closing with Escape, post `snooze`.
 * - "Don't ask again" (only once the prompt was put off before) posts `decline`.
 *
 * Never shown on Settings > Security itself, which already holds the setup.
 *
 * @see {@link file://./../../modules/auth/mfa/setup-prompt.server.ts} Who is asked, and what each answer stores
 * @see {@link file://./../../routes/api+/user.mfa-setup-prompt.ts} Stores the answers
 * @see {@link file://./../../routes/_layout+/_layout.tsx} Renders the dialog
 */
import { useState } from "react";
import { ShieldCheckIcon } from "lucide-react";
import { useFetcher, useLocation, useNavigate } from "react-router";
import { Button } from "~/components/shared/button";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/shared/modal";

/** Where the dialog posts its answer. */
export const MFA_SETUP_PROMPT_ACTION = "/api/user/mfa-setup-prompt";

/** The security settings page, which holds the authenticator setup. */
const SECURITY_SETTINGS_PATH = "/account-details/security";

type Answer = "setup" | "snooze" | "decline";

/**
 * Asks the signed-in person to turn on two-factor authentication.
 *
 * @param props.greetingName - The name to address the person by (display name
 *   or first name); empty for a title without a name
 * @param props.canDecline - Whether to offer "Don't ask again"
 */
export function MfaSetupPrompt({
  greetingName,
  canDecline,
}: {
  greetingName: string;
  canDecline: boolean;
}) {
  const fetcher = useFetcher();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(true);

  if (!open || pathname.startsWith(SECURITY_SETTINGS_PATH)) return null;

  /** Stores the answer and closes the dialog without waiting for the save. */
  function answer(value: Answer) {
    void fetcher.submit(
      { answer: value },
      { method: "post", action: MFA_SETUP_PROMPT_ACTION }
    );
    setOpen(false);
    if (value === "setup") void navigate(SECURITY_SETTINGS_PATH);
  }

  const title = greetingName
    ? `${greetingName}, protect your account with two-factor`
    : "Protect your account with two-factor";

  return (
    <AlertDialog
      open
      onOpenChange={(next) => {
        // Escape is the only way Radix closes an alert dialog: "Not now".
        if (!next) answer("snooze");
      }}
    >
      <AlertDialogContent className="sm:max-w-md">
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
                learns your password, they cannot sign in without the code.
              </p>
              <p>Setting it up takes about two minutes.</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>

        <AlertDialogFooter className="mt-4 flex-col gap-2 sm:flex-col">
          <Button
            type="button"
            variant="primary"
            width="full"
            onClick={() => answer("setup")}
          >
            Set up two-factor
          </Button>
          <Button
            type="button"
            variant="secondary"
            width="full"
            onClick={() => answer("snooze")}
          >
            Not now
          </Button>
          {canDecline ? (
            <Button
              type="button"
              variant="link-gray"
              className="mx-auto mt-1"
              onClick={() => answer("decline")}
            >
              Don't ask again
            </Button>
          ) : null}
        </AlertDialogFooter>
        {canDecline ? (
          <p className="mt-2 text-center text-xs text-gray-500">
            You can turn it on any time in Settings, Security.
          </p>
        ) : null}
      </AlertDialogContent>
    </AlertDialog>
  );
}
