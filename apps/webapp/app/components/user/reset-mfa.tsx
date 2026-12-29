/**
 * Reset Two-Factor Dialog (admin dashboard)
 *
 * Shelf staff remove a user's authenticator apps and backup codes from
 * `/admin-dashboard/:userId` when the user is locked out. The dialog says what
 * the reset does before it posts the `resetMfa` intent.
 *
 * @see {@link file://../../routes/_layout+/admin-dashboard+/$userId.tsx} - Action handler
 */
import { Button } from "~/components/shared/button";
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
import { useDisabled } from "~/hooks/use-disabled";
import { Form } from "../custom-form";

/**
 * A "Reset two-factor" button that asks for confirmation first.
 *
 * @param props.email - The viewed user's email, named in the dialog so staff
 *   can see whose second factor they are removing
 */
export const ResetMfa = ({ email }: { email: string }) => {
  const disabled = useDisabled();

  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button type="button" variant="danger" size="sm" className="mt-2">
          Reset two-factor
        </Button>
      </AlertDialogTrigger>

      <AlertDialogContent>
        <Form method="post">
          <AlertDialogHeader>
            <AlertDialogTitle>Reset two-factor for {email}?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes every authenticator app and backup code of this user,
              and signs them out everywhere. They sign in with their password
              and can set up two-factor again. They are told by email.
            </AlertDialogDescription>
          </AlertDialogHeader>

          <AlertDialogFooter className="mt-3">
            <div className="flex justify-center gap-2">
              <AlertDialogCancel asChild>
                <Button variant="secondary" disabled={disabled} type="button">
                  Cancel
                </Button>
              </AlertDialogCancel>
              <Button
                className="border-error-600 bg-error-600 hover:border-error-800 hover:bg-error-800"
                type="submit"
                disabled={disabled}
                name="intent"
                value="resetMfa"
              >
                {disabled ? "Resetting..." : "Reset two-factor"}
              </Button>
            </div>
          </AlertDialogFooter>
        </Form>
      </AlertDialogContent>
    </AlertDialog>
  );
};
