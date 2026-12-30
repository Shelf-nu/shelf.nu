import type { Prisma } from "@prisma/client";
import { Currency } from "@prisma/client";
import { parseFormData } from "@remix-run/form-data-parser";
import { invariant } from "framer-motion";
import { useAtomValue } from "jotai";
import type {
  ActionFunctionArgs,
  LoaderFunctionArgs,
  MetaFunction,
} from "react-router";
import { data, redirect, useLoaderData } from "react-router";
import { dynamicTitleAtom } from "~/atoms/dynamic-title-atom";
import Header from "~/components/layout/header";
import type { HeaderData } from "~/components/layout/header/types";
import SuccessfulSubscriptionModal from "~/components/subscription/successful-subscription-modal";
import {
  NewWorkspaceFormSchema,
  WorkspaceForm,
} from "~/components/workspace/form";

import { sendEmail } from "~/emails/mail.server";
import { linkAuditAddonToOrganization } from "~/modules/audit/addon.server";
import { linkBarcodeAddonToOrganization } from "~/modules/barcode/addon.server";
import {
  getSelectedOrganization,
  setSelectedOrganizationIdCookie,
} from "~/modules/organization/context.server";
import { createOrganization } from "~/modules/organization/service.server";
import type { WorkspaceUpgradeOffer } from "~/modules/organization/workspace-upgrade";
import {
  getWorkspaceUpgradePlan,
  upgradePersonalWorkspaceToTeam,
} from "~/modules/organization/workspace-upgrade.server";
import {
  adminUserUrl,
  adminWorkspaceUrl,
  linkWaitingSubscriptionsToWorkspace,
} from "~/modules/stripe-webhook/helpers.server";
import { getUserByID } from "~/modules/user/service.server";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { DEFAULT_MAX_IMAGE_UPLOAD_SIZE } from "~/utils/constants";
import { setCookie } from "~/utils/cookies.server";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { ADMIN_EMAIL } from "~/utils/env";
import { makeShelfError, ShelfError } from "~/utils/error";
import { isMaxFileSizeError } from "~/utils/form-data-parse-errors.server";
import { assertIsPost, payload, error, parseData } from "~/utils/http.server";
import { Logger } from "~/utils/logger";
import { getOrCreateCustomerId } from "~/utils/stripe.server";
import {
  assertUserCanCreateMoreOrganizations,
  premiumIsEnabled,
} from "~/utils/subscription.server";

export async function loader({ context, request }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  try {
    const { organizationId } = await getSelectedOrganization({
      userId,
      request,
    });

    await assertUserCanCreateMoreOrganizations(userId);

    const header: HeaderData = {
      title: `New workspace`,
    };

    // Offered only when the Personal workspace holds assets worth keeping;
    // the action decides again from the database when the form is posted.
    const plan = await getWorkspaceUpgradePlan(userId);
    const upgradeOffer: WorkspaceUpgradeOffer | null =
      plan.kind === "convert"
        ? {
            assetCount: plan.assetCount,
            currency: plan.currency,
            locksWhenPlanEnds: premiumIsEnabled,
          }
        : null;

    return payload({
      header,
      currentOrganizationId: organizationId,
      curriences: Object.keys(Currency),
      upgradeOffer,
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    throw data(error(reason), { status: reason.status });
  }
}

export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: data ? appendToMetaTitle(data.header.title) : "" },
];

export async function action({ context, request }: ActionFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  try {
    assertIsPost(request);

    await assertUserCanCreateMoreOrganizations(userId);

    /** Here we need to clone the request as we need 2 different streams:
     * 1. Access form data for the workspace fields
     * 2. Access form data via upload handler to be able to upload the file
     *
     * This solution is based on : https://github.com/remix-run/remix/issues/3971#issuecomment-1222127635
     */
    const clonedRequest = request.clone();

    const formData = await clonedRequest.formData();

    const payload = parseData(formData, NewWorkspaceFormSchema, {
      additionalData: { userId },
    });

    const { name, currency, mode } = payload;

    let formDataFile: FormData;
    try {
      formDataFile = await parseFormData(request, {
        maxFileSize: DEFAULT_MAX_IMAGE_UPLOAD_SIZE,
      });
    } catch (parseError) {
      if (isMaxFileSizeError(parseError)) {
        const reason = new ShelfError({
          cause: parseError,
          message: `Image size exceeds maximum allowed size of ${
            DEFAULT_MAX_IMAGE_UPLOAD_SIZE / (1024 * 1024)
          }MB`,
          status: 400,
          label: "Organization",
          additionalData: { userId, field: "image" },
          shouldBeCaptured: false,
        });
        return data(error(reason), { status: reason.status });
      }

      const reason = makeShelfError(parseError, { userId });
      return data(error(reason), { status: reason.status });
    }

    const file = formDataFile.get("image") as File | null;

    invariant(file instanceof File, "file not the right type");

    // Validate file size
    if (file && file.size > DEFAULT_MAX_IMAGE_UPLOAD_SIZE) {
      throw new ShelfError({
        cause: null,
        message: `Image size exceeds maximum allowed size of ${
          DEFAULT_MAX_IMAGE_UPLOAD_SIZE / (1024 * 1024)
        }MB`,
        status: 400,
        label: "Organization",
        additionalData: { userId, field: "image" },
        shouldBeCaptured: false,
      });
    }

    const newOrg =
      mode === "convert"
        ? await upgradePersonalWorkspaceToTeam({
            name,
            userId: authSession.userId,
            image: file || null,
            currency,
          })
        : await createOrganization({
            name,
            userId: authSession.userId,
            image: file || null,
            currency,
          });

    // An invoice-billed subscription the user holds without a workspace goes
    // to this one, with its add-ons, when it is the only Team workspace it
    // could belong to. A failed lookup never blocks workspace creation; the
    // admin is told so they can link it by hand.
    await linkWaitingSubscriptionsToWorkspace({
      userId,
      organizationId: newOrg.id,
    }).catch((cause) => {
      Logger.error(
        new ShelfError({
          cause,
          message:
            "Failed to link waiting subscriptions to the new workspace during workspace creation",
          additionalData: { userId, organizationId: newOrg.id },
          label: "Stripe",
        })
      );

      void sendEmail({
        to: ADMIN_EMAIL,
        subject: "ACTION REQUIRED: Subscription linking failed",
        text: [
          "A user created a Team workspace, but Shelf could not check whether",
          "a subscription without a workspace belongs to it.",
          "",
          `User ID: ${userId}`,
          `  ${adminUserUrl(userId)}`,
          `Organization ID: ${newOrg.id}`,
          `  ${adminWorkspaceUrl(newOrg.id)}`,
          "",
          "Check the user's subscriptions and link the one that belongs to",
          "this workspace on their admin page (link above), or set",
          "metadata.organizationId on it in Stripe.",
        ].join("\n"),
      });
    });

    // Link audit addon to new org if checkout included audits.
    // This must not block workspace creation: if it fails, we log,
    // notify the admin, and let the user continue.
    const url = new URL(request.url);
    const includesAudits = url.searchParams.get("includesAudits") === "true";
    let auditLinkFailed = false;

    if (includesAudits) {
      try {
        const user = await getUserByID(userId, {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            displayName: true,
            customerId: true,
          } satisfies Prisma.UserSelect,
        });
        const customerId = await getOrCreateCustomerId(user);
        await linkAuditAddonToOrganization({
          customerId,
          organizationId: newOrg.id,
        });
      } catch (cause) {
        auditLinkFailed = true;

        Logger.error(
          new ShelfError({
            cause,
            message:
              "Failed to link audit addon to new organization during workspace creation",
            additionalData: { userId, organizationId: newOrg.id },
            label: "Stripe",
          })
        );

        // Notify admin so they can resolve manually
        void sendEmail({
          to: ADMIN_EMAIL,
          subject: "ACTION REQUIRED: Audit addon linking failed",
          text: [
            "A user created a workspace with an audit addon subscription,",
            "but the addon could not be linked automatically.",
            "",
            `User ID: ${userId}`,
            `Organization ID: ${newOrg.id}`,
            "",
            "Please link the audit addon to this organization manually.",
          ].join("\n"),
        });
      }
    }

    // Link barcode addon to new org if checkout included barcodes.
    // Same graceful failure pattern as audits above.
    const includesBarcodes =
      url.searchParams.get("includesBarcodes") === "true";
    let barcodeLinkFailed = false;

    if (includesBarcodes) {
      try {
        const barcodeUser = await getUserByID(userId, {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            displayName: true,
            customerId: true,
          } satisfies Prisma.UserSelect,
        });
        const barcodeCustomerId = await getOrCreateCustomerId(barcodeUser);
        await linkBarcodeAddonToOrganization({
          customerId: barcodeCustomerId,
          organizationId: newOrg.id,
        });
      } catch (cause) {
        barcodeLinkFailed = true;

        Logger.error(
          new ShelfError({
            cause,
            message:
              "Failed to link barcode addon to new organization during workspace creation",
            additionalData: { userId, organizationId: newOrg.id },
            label: "Stripe",
          })
        );

        // Notify admin so they can resolve manually
        void sendEmail({
          to: ADMIN_EMAIL,
          subject: "ACTION REQUIRED: Barcode addon linking failed",
          text: [
            "A user created a workspace with a barcode addon subscription,",
            "but the addon could not be linked automatically.",
            "",
            `User ID: ${userId}`,
            `Organization ID: ${newOrg.id}`,
            "",
            "Please link the barcode addon to this organization manually.",
          ].join("\n"),
        });
      }
    }

    const addonLinkFailed = auditLinkFailed || barcodeLinkFailed;

    const converted = mode === "convert";

    sendNotification({
      title: converted ? "Team workspace ready" : "Workspace created",
      message: addonLinkFailed
        ? `Your workspace ${
            converted ? "is now your Team workspace" : "was created"
          }, but we couldn't activate some add-ons. An admin will contact you shortly to resolve this.`
        : converted
        ? "Your Personal workspace is now your Team workspace. Your assets and QR codes are unchanged."
        : "Your workspace has been created successfully",
      icon: addonLinkFailed
        ? { name: "trash", variant: "error" }
        : { name: "success", variant: "success" },
      senderId: authSession.userId,
    });

    return redirect(`/account-details/workspace/`, {
      headers: [setCookie(await setSelectedOrganizationIdCookie(newOrg.id))],
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(error(reason), { status: reason.status });
  }
}

export const handle = {
  breadcrumb: () => "New workspace",
};

export default function NewWorkspace() {
  const title = useAtomValue(dynamicTitleAtom);
  const { upgradeOffer } = useLoaderData<typeof loader>();

  return (
    <div>
      <Header title={title} hideBreadcrumbs classNames="-mt-5" />
      <div>
        <SuccessfulSubscriptionModal />

        {/* The form starts from the Personal workspace's currency, so keeping
            the existing workspace does not relabel its asset values. */}
        <WorkspaceForm
          upgradeOffer={upgradeOffer}
          currency={upgradeOffer?.currency}
        />
      </div>
    </div>
  );
}
