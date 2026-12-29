import type { Prisma } from "@prisma/client";
import type {
  ActionFunctionArgs,
  ClientActionFunctionArgs,
  LoaderFunctionArgs,
  MetaFunction,
} from "react-router";
import { data, redirect, useLoaderData } from "react-router";

import { z } from "zod";
import { Card } from "~/components/shared/card";
import {
  AppearanceForm,
  AppearanceFormSchema,
} from "~/components/user/appearance-form";
import {
  createChangeEmailSchema,
  CURRENT_CODE_REJECTED_MESSAGE,
  CURRENT_CODE_REQUIRED_MESSAGE,
} from "~/components/user/change-email";
import {
  UserDetailsForm,
  UserDetailsFormSchema,
} from "~/components/user/details-form";
import {
  DisplayNameForm,
  DisplayNameFormSchema,
} from "~/components/user/display-name-form";
import {
  LanguageRegionForm,
  FormatPrefsFormSchema,
} from "~/components/user/language-region/language-region-form";
import PasswordResetForm from "~/components/user/password-reset-form";
import { RequestDeleteUser } from "~/components/user/request-delete-user";
import {
  UserContactDetailsForm,
  UserContactDetailsFormSchema,
} from "~/components/user/user-contact-form";
import {
  changeEmailAddressHtmlEmail,
  changeEmailAddressTextEmail,
} from "~/emails/change-user-email-address";

import { sendEmail } from "~/emails/mail.server";
import { getSupabaseAdmin } from "~/integrations/supabase/client";
import { formatCodeWait } from "~/modules/auth/code-wait";
import {
  consumeConfirmationCode,
  issueConfirmationCode,
  restoreConfirmationCode,
  withdrawConfirmationCode,
} from "~/modules/auth/confirmation-code.server";
import {
  sendEmailChangeCodeEmail,
  sendEmailChangedNotice,
} from "~/modules/auth/email-change-emails.server";
import { runBestEffort } from "~/modules/auth/mfa/best-effort.server";
import { refreshAccessToken } from "~/modules/auth/service.server";
import { assertEmailChangeAllowed } from "~/modules/auth/sso-enforcement.server";
import {
  getUserByID,
  getUserWithContact,
  updateProfilePicture,
  updateUser,
  updateUserEmail,
} from "~/modules/user/service.server";
import type { UpdateUserPayload } from "~/modules/user/types";
import type { UpdateUserContactPayload } from "~/modules/user-contact/service.server";
import { updateUserContact } from "~/modules/user-contact/service.server";
import { keepAppearanceOnSaveFailure } from "~/utils/appearance-save-failure";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { checkExhaustiveSwitch } from "~/utils/check-exhaustive-switch";
import { getClientIpFromHeaders } from "~/utils/client-ip.server";
import { delay } from "~/utils/delay";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { ADMIN_EMAIL, SERVER_URL } from "~/utils/env";
import { makeShelfError, ShelfError } from "~/utils/error";
import { payload, error, parseData } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";
import { getConfiguredSSODomains } from "~/utils/sso.server";
import { serializeThemePreference } from "~/utils/theme.server";

// First we define our intent schema
const IntentSchema = z.object({
  intent: z.enum([
    "resetPassword",
    "updateUser",
    "updateDisplayName",
    "deleteUser",
    "initiateEmailChange",
    "verifyEmailChange",
    "updateUserContact",
    "updateFormatPrefs",
    "updateAppearance",
  ]),
});

// Then we define schemas for each intent type
const ActionSchemas = {
  resetPassword: z.object({
    type: z.literal("resetPassword"),
  }),

  updateUser: UserDetailsFormSchema.extend({
    type: z.literal("updateUser"),
  }),

  updateDisplayName: DisplayNameFormSchema.extend({
    type: z.literal("updateDisplayName"),
  }),

  updateFormatPrefs: FormatPrefsFormSchema.extend({
    type: z.literal("updateFormatPrefs"),
  }),

  updateAppearance: AppearanceFormSchema.extend({
    type: z.literal("updateAppearance"),
  }),

  updateUserContact: UserContactDetailsFormSchema.extend({
    type: z.literal("updateUserContact"),
  }),

  deleteUser: z.object({
    type: z.literal("deleteUser"),
    email: z.string(),
    reason: z.string(),
  }),

  initiateEmailChange: z.object({
    type: z.literal("initiateEmailChange"),
    email: z.string().email(),
  }),

  verifyEmailChange: z.object({
    email: z.string().email(),
    type: z.literal("verifyEmailChange"),
    otp: z.string().min(6).max(6),
    // The code emailed to the CURRENT address. Named so the log redactor
    // hides it in logged request data.
    currentCode: z
      .string()
      .trim()
      .regex(/^\d{6}$/, CURRENT_CODE_REQUIRED_MESSAGE),
  }),
} as const;

// Helper function to get schema
function getActionSchema(intent: z.infer<typeof IntentSchema>["intent"]) {
  return ActionSchemas[intent].extend({ intent: z.literal(intent) });
}

export type UserPageActionData = typeof action;

export async function action({ context, request }: ActionFunctionArgs) {
  const authSession = context.getSession();
  const { userId, email } = authSession;

  try {
    await requirePermission({
      userId,
      request,
      entity: PermissionEntity.userData,
      action: PermissionAction.update,
    });

    // First parse just the intent
    const { intent } = parseData(
      await request.clone().formData(),
      IntentSchema
    );

    // Then parse the full payload with the correct schema
    const parsedData = parseData(
      await request.clone().formData(),
      getActionSchema(intent),
      {
        additionalData: { userId },
      }
    );

    switch (intent) {
      case "updateAppearance": {
        if (parsedData.type !== "updateAppearance")
          throw new Error("Invalid payload type");

        // A browser preference, kept in a cookie rather than on the user.
        return data(payload({ success: true }), {
          headers: {
            "Set-Cookie": await serializeThemePreference(parsedData.theme),
          },
        });
      }
      case "resetPassword": {
        if (parsedData.type !== "resetPassword")
          throw new Error("Invalid payload type");

        /** Logout user after 3 seconds */
        await delay(2000);

        context.destroySession();

        return redirect("/forgot-password");
      }
      case "updateUser": {
        if (parsedData.type !== "updateUser")
          throw new Error("Invalid payload type");
        /** Create the payload if the client side validation works */

        const updateUserPayload: UpdateUserPayload = {
          email: parsedData.email,
          username: parsedData.username,
          firstName: parsedData.firstName,
          lastName: parsedData.lastName,
          id: userId,
        };

        await updateProfilePicture({
          request,
          userId,
        });

        /** Update the user */
        await updateUser(updateUserPayload);

        sendNotification({
          title: "User updated",
          message: "Your settings have been updated successfully",
          icon: { name: "success", variant: "success" },
          senderId: authSession.userId,
        });

        return payload({ success: true });
      }
      case "updateDisplayName": {
        if (parsedData.type !== "updateDisplayName")
          throw new Error("Invalid payload type");

        const currentUser = await getUserByID(userId, {
          select: {
            sso: true,
            firstName: true,
            lastName: true,
          } satisfies Prisma.UserSelect,
        });

        if (!currentUser.sso) {
          throw new ShelfError({
            cause: null,
            message: "Display name can only be set by SSO users.",
            label: "User",
          });
        }

        const trimmedDisplayName = parsedData.displayName?.trim() || null;

        await updateUser({
          id: userId,
          displayName: trimmedDisplayName,
          firstName: currentUser.firstName,
          lastName: currentUser.lastName,
        });

        sendNotification({
          title: "Display name updated",
          message: "Your display name has been updated successfully",
          icon: { name: "success", variant: "success" },
          senderId: authSession.userId,
        });

        return payload({ success: true });
      }
      case "updateFormatPrefs": {
        if (parsedData.type !== "updateFormatPrefs")
          throw new Error("Invalid payload type");

        await updateUser({
          id: userId,
          dateFormat: parsedData.dateFormat,
          timeFormat: parsedData.timeFormat,
          weekStart: parsedData.weekStart,
          timeZone: parsedData.timeZone,
        });

        sendNotification({
          title: "Preferences updated",
          message:
            "Your language & region settings have been updated successfully",
          icon: { name: "success", variant: "success" },
          senderId: authSession.userId,
        });

        return payload({ success: true });
      }
      case "updateUserContact": {
        if (parsedData.type !== "updateUserContact")
          throw new ShelfError({
            cause: null,
            message: "Invalid payload type",
            label: "User",
          });

        const updateUserContactPayload: UpdateUserContactPayload = {
          userId,
          phone: parsedData.phone,
          street: parsedData.street,
          city: parsedData.city,
          stateProvince: parsedData.stateProvince,
          zipPostalCode: parsedData.zipPostalCode,
          countryRegion: parsedData.countryRegion,
        };

        await updateUserContact(updateUserContactPayload);

        sendNotification({
          title: "Contact details updated",
          message: "Your contact information has been updated successfully",
          icon: { name: "success", variant: "success" },
          senderId: authSession.userId,
        });

        return payload({ success: true });
      }
      case "deleteUser": {
        if (parsedData.type !== "deleteUser")
          throw new Error("Invalid payload type");

        let reason = "No reason provided";
        if ("reason" in parsedData && parsedData.reason) {
          reason = parsedData?.reason;
        }

        /**
         * Both addresses come from the SESSION, never from the form.
         *
         * The submitted `email` field is client input. Sending the
         * confirmation to it would let any signed-in user make Shelf email an
         * address of their choosing from Shelf's sending domain. The admin
         * notification uses the session address too, so the request a person
         * reviews always names the address the account really owns.
         */
        sendEmail({
          to: ADMIN_EMAIL || `"Shelf" <updates@emails.shelf.nu>`,
          subject: "Delete account request",
          text: `User with id ${userId} and email ${email} has requested to delete their account. \n User: ${SERVER_URL}/admin-dashboard/${userId} \n\n Reason: ${reason}\n\n`,
        });

        sendEmail({
          to: email,
          subject: "Delete account request received",
          text: `We have received your request to delete your account. It will be processed within 72 hours.\n\n Kind regards,\nthe Shelf team \n\n`,
        });

        sendNotification({
          title: "Account deletion request",
          message:
            "Your request has been sent to the admin and will be processed within 24 hours. You will receive an email confirmation.",
          icon: { name: "success", variant: "success" },
          senderId: authSession.userId,
        });

        return payload({ success: true });
      }
      case "initiateEmailChange": {
        if (parsedData.type !== "initiateEmailChange")
          throw new Error("Invalid payload type");

        // A standard account that must sign in with SSO could otherwise move
        // itself to an address off the SSO domain and regain password login.
        await assertEmailChangeAllowed({ userId, email });

        const ssoDomains = await getConfiguredSSODomains();
        const user = await getUserByID(userId, {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            displayName: true,
            email: true,
          } satisfies Prisma.UserSelect,
        });
        // Validate the payload using our schema
        const { email: newEmail } = parseData(
          await request.clone().formData(),
          createChangeEmailSchema(
            email,
            ssoDomains.map((d) => d.domain)
          ),
          {
            additionalData: { userId },
          }
        );

        // The current address gets its own code, so the change needs the
        // inbox the account already has, not only a signed-in session. Issued
        // first: at most one request a minute reaches either address.
        const codeScope = {
          userId,
          purpose: "EMAIL_CHANGE" as const,
          binding: newEmail,
        };
        const issued = await issueConfirmationCode(codeScope);
        if (!issued.issued) {
          throw new ShelfError({
            cause: null,
            message: issued.locked
              ? `Too many wrong codes. You can ask for new codes in ${formatCodeWait(
                  issued.waitSeconds
                )}.`
              : `We just emailed you codes. You can ask for new ones in ${formatCodeWait(
                  issued.waitSeconds
                )}.`,
            additionalData: { userId },
            label: "Auth",
            shouldBeCaptured: false,
            status: 429,
          });
        }
        /** Takes back the code when the request goes no further. */
        const withdrawCode = () =>
          runBestEffort(
            () => withdrawConfirmationCode(codeScope, issued.code),
            "Could not take back an email change code that was not sent",
            userId
          );

        // Generate email change link/OTP
        const { data: linkData, error: generateError } =
          await getSupabaseAdmin().auth.admin.generateLink({
            type: "email_change_new",
            email: email,
            newEmail: newEmail,
          });

        if (generateError) {
          await withdrawCode();
          const emailExists = generateError.code === "email_exists";
          throw new ShelfError({
            cause: generateError,
            ...(emailExists && { title: "Email is already taken." }),
            message: emailExists
              ? "Please choose a different email address which is not already in use."
              : "Failed to initiate email change",
            additionalData: { userId, newEmail },
            label: "Auth",
            shouldBeCaptured: !emailExists,
          });
        }

        try {
          await sendEmailChangeCodeEmail({
            // The session address: the one the account holds right now.
            user: { ...user, email },
            code: issued.code,
            newEmail,
          });
        } catch (cause) {
          await withdrawCode();
          throw cause;
        }

        // Send email with OTP using our email service
        sendEmail({
          to: newEmail,
          subject: `🔐 Shelf verification code: ${linkData.properties.email_otp}`,
          text: changeEmailAddressTextEmail({
            otp: linkData.properties.email_otp,
            user,
          }),
          html: await changeEmailAddressHtmlEmail(
            linkData.properties.email_otp,
            user
          ),
        });

        sendNotification({
          title: "Email update initiated",
          message: "Please check your email for a confirmation code",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return payload({
          awaitingOtp: true,
          newEmail, // We'll need this to show which email we're waiting for verification
          success: true,
        });
      }
      case "verifyEmailChange": {
        if (parsedData.type !== "verifyEmailChange")
          throw new Error("Invalid payload type");

        const { otp, email: newEmail, currentCode } = parsedData;

        // Checked again here: a code issued before the account was refused
        // must not complete the change.
        await assertEmailChangeAllowed({ userId, email });

        const user = await getUserByID(userId, {
          select: {
            id: true,
            firstName: true,
            displayName: true,
          } satisfies Prisma.UserSelect,
        });

        // The code sent to the current address. Spending it is the check: of
        // two requests with the same code, only one gets past here, and
        // wrong entries count against this code until it stops working. It
        // is put back when the new address's code is refused, so a typo
        // there does not cost a new email.
        const codeScope = {
          userId,
          purpose: "EMAIL_CHANGE" as const,
          binding: newEmail,
        };
        const spent = await consumeConfirmationCode(codeScope, currentCode);
        if (!spent) {
          throw new ShelfError({
            cause: null,
            message: CURRENT_CODE_REJECTED_MESSAGE,
            additionalData: {
              userId,
              validationErrors: {
                currentCode: { message: CURRENT_CODE_REJECTED_MESSAGE },
              },
            },
            label: "Auth",
            shouldBeCaptured: false,
            status: 400,
          });
        }

        try {
          // Attempt to verify the OTP
          const { error: verifyError } = await getSupabaseAdmin({
            clientIp: getClientIpFromHeaders(request.headers),
          }).auth.verifyOtp({
            email: newEmail,
            token: otp,
            type: "email_change",
          });

          if (verifyError) {
            throw new ShelfError({
              cause: verifyError,
              message: "Invalid or expired verification code",
              additionalData: { userId },
              label: "Auth",
            });
          }
        } catch (cause) {
          await runBestEffort(
            () => restoreConfirmationCode(codeScope, currentCode, spent),
            "Could not put back an email change code after a refused change",
            userId
          );
          throw cause;
        }

        /** Update the user's email */
        await updateUserEmail({ userId, currentEmail: email, newEmail });

        // The old address hears of it while it still reaches the owner.
        await sendEmailChangedNotice({ user: { ...user, email }, newEmail });

        /** Refresh the session so it has the up-to-date email */
        const { refreshToken } = authSession;
        const newSession = await refreshAccessToken(refreshToken, {
          clientIp: getClientIpFromHeaders(request.headers),
        });
        context.setSession(newSession);
        /** Destroy all other sessions */
        await getSupabaseAdmin().auth.admin.signOut(
          newSession.accessToken,
          "others"
        );

        sendNotification({
          title: "Email updated",
          message: "Your email has been successfully updated",
          icon: { name: "success", variant: "success" },
          senderId: userId,
        });

        return payload({
          success: true,
          awaitingOtp: false,
          emailChanged: true,
        });
      }
      default: {
        checkExhaustiveSwitch(intent);
        return payload(null);
      }
    }
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(error(reason), { status: reason.status });
  }
}

/**
 * Keeps the Appearance card on screen when a theme save gets no answer (see
 * `keepAppearanceOnSaveFailure`). Every other form on this page goes
 * straight to the server action.
 */
export function clientAction({
  request,
  serverAction,
}: ClientActionFunctionArgs) {
  return keepAppearanceOnSaveFailure({ request, serverAction });
}

export async function loader({ context, request }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;
  try {
    await requirePermission({
      userId,
      request,
      entity: PermissionEntity.userData,
      action: PermissionAction.read,
    });

    const title = "Account Details";
    const user = await getUserWithContact(userId);

    return payload({ title, user });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    throw data(error(reason), { status: reason.status });
  }
}

export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: data ? appendToMetaTitle(data.title) : "" },
];

export const handle = {
  breadcrumb: () => "General",
};

export default function UserPage() {
  const { user } = useLoaderData<typeof loader>();

  return (
    <div className="mb-2.5 flex flex-col justify-between gap-3">
      <UserDetailsForm user={user} />
      {user.sso ? <DisplayNameForm user={user} /> : null}
      <UserContactDetailsForm user={user} />
      <LanguageRegionForm user={user} />
      <AppearanceForm />
      {!user.sso && (
        <>
          <Card className="my-0">
            <div className="mb-6">
              <h3 className="text-text-lg font-semibold">Password</h3>
              <p className="text-sm text-gray-600">
                Update your password here.
              </p>
            </div>
            <div>
              <p>Need to reset your password?</p>
              <p>
                Click below to start the reset process. You'll be logged out and
                redirected to our password reset page.
              </p>
            </div>
            <PasswordResetForm />
          </Card>
          <Card className="my-0">
            <h3 className="text-text-lg font-semibold">Delete account</h3>
            <p className="text-sm text-gray-600">
              Send a request to delete your account.
            </p>
            <RequestDeleteUser />
          </Card>
        </>
      )}
    </div>
  );
}
