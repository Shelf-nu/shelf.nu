import type { ReactNode } from "react";
import {
  TierId,
  type Asset,
  type Qr,
  type User,
  type CustomTierLimit,
  type UserBusinessIntel,
  type Prisma,
} from "@prisma/client";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { data, useLoaderData, Link, useFetcher } from "react-router";

import { z } from "zod";
import { Form } from "~/components/custom-form";
import FormRow from "~/components/forms/form-row";
import Input from "~/components/forms/input";
import { Switch } from "~/components/forms/switch";
import { Button } from "~/components/shared/button";
import { DateS } from "~/components/shared/date";
import { Spinner } from "~/components/shared/spinner";
import { SubscriptionsOverview } from "~/components/subscription/subscriptions-overview";
import { Table, Td, Th, Tr } from "~/components/table";
import { DeleteUser } from "~/components/user/delete-user";
import { ResetMfa } from "~/components/user/reset-mfa";
import { config } from "~/config/shelf.config";
import { db } from "~/database/db.server";
import { useDisabled } from "~/hooks/use-disabled";
import { clearFailedCodeAttempts } from "~/modules/auth/mfa/attempts.server";
import { clearBackupCodes } from "~/modules/auth/mfa/backup-codes.server";
import {
  listVerifiedFactors,
  removeAllFactors,
} from "~/modules/auth/mfa/factors.server";
import { sendMfaChangedEmail } from "~/modules/auth/mfa/notify.server";
import { resetPersonalWorkspaceBranding } from "~/modules/organization/service.server";
import { linkSubscriptionToWorkspaceAsAdmin } from "~/modules/stripe-webhook/helpers.server";
import { updateUserTierId } from "~/modules/tier/service.server";
import { softDeleteUser, getUserByID } from "~/modules/user/service.server";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { DeleteConfirmationSchema } from "~/utils/delete-confirmation";
import { assertDeleteConfirmed } from "~/utils/delete-confirmation.server";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import type { DataOrErrorResponse } from "~/utils/http.server";
import {
  payload,
  error,
  getParams,
  isDelete,
  parseData,
} from "~/utils/http.server";
import { Logger } from "~/utils/logger";
import { isWorkspaceOwner } from "~/utils/permissions/role-access";
import { requireAdmin } from "~/utils/roles.server";
import type { CustomerWithSubscriptions } from "~/utils/stripe.server";
import {
  createStripeCustomer,
  getOrCreateCustomerId,
  getStripeCustomer,
  getStripePricesAndProducts,
  getCustomerSubscriptionsWithProducts,
} from "~/utils/stripe.server";
import { resolveUserDisplayName } from "~/utils/user";
import { requiredNumberFromString } from "~/utils/zod-numeric";

export const meta = () => [{ title: appendToMetaTitle("User details") }];

export type QrCodeWithAsset = Qr & {
  asset: {
    title: Asset["title"];
  };
};

export type UserWithQrCodes = User & {
  qrCodes: QrCodeWithAsset[];
};

export const loader = async ({ context, params }: LoaderFunctionArgs) => {
  const authSession = context.getSession();
  const { userId } = authSession;
  const { userId: shelfUserId } = getParams(
    params,
    z.object({ userId: z.string() }),
    { additionalData: { userId } }
  );
  const premiumIsEnabled = config.enablePremiumFeatures;

  try {
    await requireAdmin(userId);

    const user = await getUserByID(shelfUserId, {
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        displayName: true,
        username: true,
        profilePicture: true,
        createdAt: true,
        updatedAt: true,
        tierId: true,
        skipSubscriptionCheck: true,
        customerId: true,
        usedFreeTrial: true,
        sso: true,
        onboarded: true,
        createdWithInvite: true,
        hasUnpaidInvoice: true,
        warnForNoPaymentMethod: true,
        customTierLimit: {
          select: {
            maxOrganizations: true,
            isEnterprise: true,
          },
        },
        qrCodes: {
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            createdAt: true,
            asset: {
              select: {
                title: true,
              },
            },
          },
        },
        businessIntel: {
          select: {
            howDidYouHearAboutUs: true,
            jobTitle: true,
            teamSize: true,
            companyName: true,
            primaryUseCase: true,
            currentSolution: true,
            timeline: true,
          },
        },
      } satisfies Prisma.UserSelect,
    });

    const userOrganizations = await db.userOrganization
      .findMany({
        where: {
          userId: shelfUserId,
        },
        select: {
          organization: {
            include: {
              ssoDetails: true,
              userOrganizations: {
                // Include ALL users in each org with SSO enabled so we cna count them
                where: {
                  user: {
                    sso: true,
                  },
                },
                select: {
                  userId: true,
                },
              },
            },
          },
          roles: true,
        },
      })
      .catch((cause) => {
        throw new ShelfError({
          cause,
          message: "Failed to load user organizations",
          additionalData: { userId, shelfUserId },
          label: "Admin dashboard",
        });
      });

    /** Which organizations of the user have SSO enabled */
    const organizationsOwnedByUserWithSso = userOrganizations.filter(
      (uo) =>
        uo.organization.enabledSso &&
        uo.organization.ssoDetails &&
        isWorkspaceOwner(uo.roles)
    );

    /** Process the data you already have - no second query needed! */
    const usersByDomain = organizationsOwnedByUserWithSso.reduce(
      (acc, uo) => {
        const domain = uo.organization.ssoDetails?.domain;

        if (domain) {
          if (!acc[domain]) {
            acc[domain] = new Set<string>();
          }
          // Add all SSO users from this organization
          uo.organization.userOrganizations.forEach((userOrg) => {
            acc[domain].add(userOrg.userId);
          });
        }

        return acc;
      },
      {} as Record<string, Set<string>>
    );

    /** Convert Sets to counts */
    const ssoUsersByDomain = Object.entries(usersByDomain).reduce(
      (acc, [domain, userSet]) => {
        acc[domain] = userSet.size;
        return acc;
      },
      {} as Record<string, number>
    );

    /** Get the Stripe customer */
    const customerId = premiumIsEnabled
      ? await getOrCreateCustomerId(user)
      : null;
    const customer = customerId
      ? ((await getStripeCustomer(customerId)) as CustomerWithSubscriptions)
      : null;

    /* Get the prices, products, and subscriptions from Stripe */
    const [prices, subscriptionsWithProducts] = await Promise.all([
      getStripePricesAndProducts(),
      customerId ? getCustomerSubscriptionsWithProducts(customerId) : [],
    ]);

    // `shelfUserId` is the profile being viewed. A failing Supabase admin
    // lookup must not take the whole admin page down, so the count is null
    // and the page shows the status as unavailable.
    const mfaFactorCount = await listVerifiedFactors(shelfUserId)
      .then((factors) => factors.length)
      .catch((cause) => {
        Logger.error(
          new ShelfError({
            cause,
            message: "Failed to load two-factor status for the admin page",
            additionalData: { userId, shelfUserId },
            label: "Auth",
          })
        );
        return null;
      });

    return payload({
      user,
      mfaFactorCount,
      organizations: userOrganizations.map((uo) => uo.organization),
      ssoUsersByDomain,
      customer,
      subscriptionsWithProducts,
      prices,
      premiumIsEnabled,
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, shelfUserId });
    throw data(error(reason), { status: reason.status });
  }
};

export const handle = {
  breadcrumb: () => "User details",
};

export const action = async ({
  context,
  request,
  params,
}: ActionFunctionArgs) => {
  const authSession = context.getSession();
  const { userId } = authSession;
  const { userId: shelfUserId } = getParams(
    params,
    z.object({ userId: z.string() }),
    { additionalData: { userId } }
  );

  try {
    await requireAdmin(userId);

    const { intent } = parseData(
      await request.clone().formData(),
      z.object({
        intent: z.enum([
          "updateTier",
          "updateCustomTierDetails",
          "createCustomerId",
          "deleteUser",
          "toggleSubscriptionCheck",
          "toggleBooleanField",
          "linkSubscriptionToWorkspace",
          "resetMfa",
        ]),
      })
    );

    switch (intent) {
      case "updateTier": {
        const { tierId } = parseData(
          await request.formData(),
          z.object({
            tierId: z.nativeEnum(TierId),
          })
        );

        // Get current tier before updating
        const currentUser = await db.user.findUniqueOrThrow({
          where: { id: shelfUserId },
          select: { tierId: true },
        });

        const user = await updateUserTierId(shelfUserId, tierId);

        // Reset personal workspace branding when downgrading from Plus to Free
        if (currentUser.tierId === TierId.tier_1 && tierId === TierId.free) {
          await resetPersonalWorkspaceBranding(shelfUserId);
        }

        sendNotification({
          title: "Tier updated",
          message: `The user's tier has been updated successfully to ${user.tierId}`,
          icon: { name: "check", variant: "success" },
          senderId: userId,
        });

        break;
      }
      case "updateCustomTierDetails": {
        const { maxOrganizations, isEnterprise } = parseData(
          await request.formData(),
          z.object({
            maxOrganizations: requiredNumberFromString({
              fieldName: "Max organizations",
            }),
            isEnterprise: z
              .string()
              .optional()
              .transform((val) => (val === "on" ? true : false)),
          })
        );

        await db.customTierLimit.upsert({
          where: { userId: shelfUserId },
          create: {
            userId: shelfUserId,
            maxOrganizations,
            isEnterprise,
          },
          update: {
            maxOrganizations,
            isEnterprise,
          },
        });

        break;
      }
      case "deleteUser":
        if (isDelete(request)) {
          // The dialog asks for the account's email; refuse a request that
          // skipped it.
          const { confirmation } = parseData(
            await request.clone().formData(),
            DeleteConfirmationSchema
          );
          const toDelete = await getUserByID(shelfUserId, {
            select: { email: true } satisfies Prisma.UserSelect,
          });
          assertDeleteConfirmed({
            confirmation,
            expected: toDelete.email,
            label: "User",
          });

          await softDeleteUser(shelfUserId);

          sendNotification({
            title: "User deleted",
            message: "The user has been deleted successfully",
            icon: { name: "trash", variant: "error" },
            senderId: userId,
          });
          return payload({ success: true });
        }
        break;
      case "createCustomerId": {
        const user = await getUserByID(shelfUserId, {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            displayName: true,
          } satisfies Prisma.UserSelect,
        });
        await createStripeCustomer({
          email: user.email,
          name: resolveUserDisplayName(user),
          userId: user.id,
        });
        return payload(null);
      }
      case "toggleSubscriptionCheck": {
        const { skipSubscriptionCheck } = parseData(
          await request.formData(),
          z.object({
            // An unchecked checkbox sends no field at all, which reads as off.
            skipSubscriptionCheck: z.coerce.boolean().default(false),
          })
        );

        await db.user.update({
          where: { id: shelfUserId },
          data: { skipSubscriptionCheck },
          select: { id: true },
        });

        sendNotification({
          title: "Subscription check updated",
          message: `The user's subscription check has been ${
            skipSubscriptionCheck ? "disabled" : "enabled"
          } successfully`,
          icon: { name: "check", variant: "success" },
          senderId: userId,
        });
        break;
      }
      case "toggleBooleanField": {
        const { fieldName, fieldValue } = parseData(
          await request.formData(),
          z.object({
            fieldName: z.enum(["hasUnpaidInvoice", "warnForNoPaymentMethod"]),
            fieldValue: z.string().transform((val) => val === "true"),
          })
        );

        await db.user.update({
          where: { id: shelfUserId },
          data: { [fieldName]: fieldValue },
          select: { id: true },
        });

        sendNotification({
          title: "Field updated",
          message: `${fieldName} has been set to ${fieldValue}`,
          icon: { name: "check", variant: "success" },
          senderId: userId,
        });
        break;
      }
      case "linkSubscriptionToWorkspace": {
        const { subscriptionId, organizationId } = parseData(
          await request.formData(),
          z.object({
            subscriptionId: z.string().min(1),
            organizationId: z.string().min(1, "Pick a workspace"),
          })
        );

        // The helper checks both ids against the viewed user before writing.
        await linkSubscriptionToWorkspaceAsAdmin({
          userId: shelfUserId,
          subscriptionId,
          organizationId,
        });

        sendNotification({
          title: "Subscription linked",
          message:
            "Stripe confirms the change in a few seconds, and the add-ons follow it.",
          icon: { name: "check", variant: "success" },
          senderId: userId,
        });
        break;
      }
      case "resetMfa": {
        // `shelfUserId` is the viewed profile, never the signed-in admin
        // (`userId`): staff reset the other person's second factor.
        // Removing the factors also ends every session of that user. Each
        // step is safe to repeat and the reset control stays available with
        // no authenticator left, so a reset that failed part-way (factors
        // removed, sessions not ended) can be run again.
        await clearBackupCodes(shelfUserId);
        await clearFailedCodeAttempts(shelfUserId);
        await removeAllFactors(shelfUserId);
        void sendMfaChangedEmail({
          userId: shelfUserId,
          change: "reset-by-support",
        });

        sendNotification({
          title: "Two-factor reset",
          message:
            "The user's authenticators and backup codes were removed and their sessions ended.",
          icon: { name: "check", variant: "success" },
          senderId: userId,
        });
        break;
      }
    }

    return payload(null);
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, shelfUserId });
    return data(error(reason), { status: reason.status });
  }
};

// User type extracted from the loader's return value; used by the
// module-scope renderers below.
type LoaderUser = NonNullable<Awaited<ReturnType<typeof loader>>["user"]>;
type LoaderBusinessIntel = Pick<
  UserBusinessIntel,
  | "howDidYouHearAboutUs"
  | "jobTitle"
  | "teamSize"
  | "companyName"
  | "primaryUseCase"
  | "currentSolution"
  | "timeline"
>;

/**
 * Renders the right-hand cell for a given user-profile field in the admin
 * user detail table. Extracted to module scope so React can treat it as a
 * stable component identity (avoids render-in-render churn).
 */
function UserFieldValue({
  fieldKey,
  value,
  user,
  premiumIsEnabled,
}: {
  fieldKey: keyof LoaderUser;
  value: LoaderUser[keyof LoaderUser];
  user: LoaderUser;
  premiumIsEnabled: boolean;
}): ReactNode {
  switch (fieldKey) {
    case "tierId":
      return <TierUpdateForm tierId={user.tierId} />;
    case "customerId":
      if (!premiumIsEnabled) return null;
      return !value ? (
        <Form className="inline-block" method="POST">
          <input type="hidden" name="intent" value="createCustomerId" />
          <Button type="submit" variant="link" size="sm">
            Create customer ID
          </Button>
        </Form>
      ) : (
        <>
          <Button
            to={`https://dashboard.stripe.com/customers/${value}`}
            target="_blank"
            variant={"block-link"}
          >
            {value}
          </Button>
        </>
      );
    case "skipSubscriptionCheck":
      return (
        <SubscriptionCheckUpdateForm
          skipSubscriptionCheck={user.skipSubscriptionCheck}
        />
      );
    case "hasUnpaidInvoice":
      return (
        <BooleanToggleForm
          fieldName="hasUnpaidInvoice"
          fieldValue={user.hasUnpaidInvoice}
        />
      );
    case "warnForNoPaymentMethod":
      return (
        <BooleanToggleForm
          fieldName="warnForNoPaymentMethod"
          fieldValue={user.warnForNoPaymentMethod}
        />
      );
    case "createdAt":
    case "updatedAt":
      return <DateS date={value as string | Date} />;
    default:
      return typeof value === "string"
        ? value
        : typeof value === "boolean"
        ? String(value)
        : null;
  }
}

/**
 * Renders a single business-intel field value, substituting an em-dash for
 * missing/empty values. Extracted to module scope to satisfy React's
 * no-render-in-render rule.
 */
function BusinessIntelValue({
  value,
}: {
  value: LoaderBusinessIntel[keyof LoaderBusinessIntel];
}): ReactNode {
  if (value === null || value === undefined) {
    return "—";
  }

  if (typeof value === "string" && value.trim().length === 0) {
    return "—";
  }

  return value;
}

export default function Area51UserPage() {
  const {
    user,
    mfaFactorCount,
    organizations,
    ssoUsersByDomain,
    customer,
    subscriptionsWithProducts,
    prices,
    premiumIsEnabled,
  } = useLoaderData<typeof loader>();
  const hasCustomTier =
    user?.tierId === "custom" && user?.customTierLimit !== null;

  const hasSubscription = (customer?.subscriptions?.data?.length ?? 0) > 0;

  return user ? (
    <div>
      <div>
        <div className="flex justify-between">
          <h1>User: {user?.email}</h1>
          <DeleteUser email={user.email} />
        </div>
        <div className="flex gap-4">
          <div className="w-[400px]">
            <ul className="mt-5">
              {Object.entries(user)
                .filter(
                  ([k, _v]) =>
                    !["qrCodes", "customTierLimit", "businessIntel"].includes(k)
                )
                .map(([key, value]) => (
                  <li key={key}>
                    <span className="font-semibold">{key}</span>:{" "}
                    <UserFieldValue
                      fieldKey={key as keyof LoaderUser}
                      value={value}
                      user={user}
                      premiumIsEnabled={premiumIsEnabled}
                    />
                  </li>
                ))}
            </ul>
            <div className="mt-6">
              <h4 className="font-semibold">Two-factor authentication</h4>
              <p className="mt-2 text-sm">
                {mfaFactorCount === null
                  ? "Two-factor status unavailable"
                  : mfaFactorCount === 0
                  ? "Not set up"
                  : `${mfaFactorCount} authenticator ${
                      mfaFactorCount === 1 ? "app" : "apps"
                    }`}
              </p>
              {/* Shown with no authenticator left too: a reset that removed
                  the factors but failed to end the sessions must be
                  repeatable. */}
              {mfaFactorCount !== null ? <ResetMfa email={user.email} /> : null}
            </div>
            {user.businessIntel ? (
              <div className="mt-6">
                <h4 className="font-semibold">Business intel</h4>
                <ul className="mt-2 space-y-1">
                  {Object.entries(user.businessIntel).map(([key, value]) => (
                    <li key={key}>
                      <span className="font-semibold">{key}</span>:{" "}
                      <BusinessIntelValue
                        value={
                          value as LoaderBusinessIntel[keyof LoaderBusinessIntel]
                        }
                      />
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>

          {hasCustomTier && (
            <div className="flex w-[400px] flex-col gap-2 bg-gray-200 p-4">
              <CustomTierDetailsForm customTierLimit={user.customTierLimit!} />
            </div>
          )}
          <div>
            <SsoUsersByDomainTable ssoUsersByDomain={ssoUsersByDomain} />
          </div>
          <div>
            <h3>User subscriptions</h3>
            {!hasSubscription ? (
              <div>No subscription found</div>
            ) : (
              <SubscriptionsOverview
                customer={customer}
                subscriptions={subscriptionsWithProducts}
                prices={prices}
                organizations={organizations}
              />
            )}
            <LinkSubscriptionsToWorkspace
              subscriptions={subscriptionsWithProducts}
              workspaces={organizations.filter(
                (org) => org.type === "TEAM" && org.userId === user.id
              )}
            />
          </div>
        </div>
      </div>
      <div className="mt-10">
        <Table>
          <thead>
            <tr>
              <th className="border-b p-4 text-left text-gray-600 md:px-6">
                Name
              </th>
              <th className="border-b p-4 text-left text-gray-600 md:px-6">
                Type
              </th>
              <th className="border-b p-4 text-left text-gray-600 md:px-6">
                Created at
              </th>
              <th className="border-b p-4 text-left text-gray-600 md:px-6">
                Is Owner
              </th>
              <th className="border-b p-4 text-left text-gray-600 md:px-6">
                SSO
              </th>
              <th className="border-b p-4 text-left text-gray-600 md:px-6">
                Workspace disabled
              </th>
            </tr>
          </thead>
          <tbody>
            {organizations.map((org) => (
              <Tr key={org.id}>
                <Td>
                  <Link
                    to={`/admin-dashboard/org/${org.id}/assets`}
                    className="underline hover:text-gray-500"
                  >
                    {org.name}
                  </Link>
                </Td>
                <Td>{org.type}</Td>
                <Td>
                  <DateS date={org.createdAt} />
                </Td>
                <Td>{org.userId === user.id ? "yes" : "no"}</Td>
                <Td>{org.enabledSso ? "yes" : "no"}</Td>
                <Td>{org.workspaceDisabled ? "yes" : "no"}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </div>
    </div>
  ) : null;
}

/** The parts of a Stripe subscription the link form reads. */
type LinkableSubscription = {
  id: string;
  status: string;
  metadata: Record<string, string> | null;
  items: { data: { price: { id: string; product: unknown } }[] };
};

/** A line item's product name, or its price id when the product is not expanded. */
function lineItemName(item: LinkableSubscription["items"]["data"][number]) {
  const product = item.price.product;
  return product && typeof product === "object" && "name" in product
    ? String(product.name)
    : item.price.id;
}

/**
 * Lets an admin link each of the user's subscriptions to one of the Team
 * workspaces the user owns, or move it to another one. The action writes
 * `metadata.organizationId` in Stripe, and the subscription update webhook
 * then switches the add-ons on for that workspace (and off in the old one).
 *
 * @param props.subscriptions - The user's subscriptions, products expanded
 * @param props.workspaces - The Team workspaces the user owns
 */
function LinkSubscriptionsToWorkspace({
  subscriptions,
  workspaces,
}: {
  subscriptions: LinkableSubscription[];
  workspaces: { id: string; name: string }[];
}) {
  if (subscriptions.length === 0 || workspaces.length === 0) return null;
  return (
    <div className="mt-6">
      <h4 className="font-semibold">Link subscriptions to workspaces</h4>
      <ul className="mt-2 space-y-3">
        {subscriptions.map((subscription) => (
          <LinkSubscriptionRow
            key={subscription.id}
            subscription={subscription}
            workspaces={workspaces}
          />
        ))}
      </ul>
    </div>
  );
}

/**
 * One subscription with a workspace picker and a submit button.
 *
 * @param props.subscription - The subscription to link
 * @param props.workspaces - The Team workspaces the user owns
 */
function LinkSubscriptionRow({
  subscription,
  workspaces,
}: {
  subscription: LinkableSubscription;
  workspaces: { id: string; name: string }[];
}) {
  const fetcher = useFetcher<DataOrErrorResponse>();
  const disabled = useDisabled(fetcher);
  const current = subscription.metadata?.organizationId ?? "";
  const selectId = `link-workspace-${subscription.id}`;
  const errorMessage = fetcher.data?.error?.message ?? null;

  return (
    <li>
      <fetcher.Form method="post" className="flex flex-wrap items-center gap-2">
        <input
          type="hidden"
          name="intent"
          value="linkSubscriptionToWorkspace"
        />
        <input type="hidden" name="subscriptionId" value={subscription.id} />
        <label htmlFor={selectId} className="text-sm">
          {subscription.items.data.map(lineItemName).join(" + ")}{" "}
          <span className="text-gray-600">
            ({subscription.id}, {subscription.status})
          </span>
        </label>
        <select
          id={selectId}
          name="organizationId"
          style={{ all: "revert" }}
          // Keyed by the saved link: a revalidation that brings back another
          // workspace resets the choice, while one that keeps it leaves a
          // pending pick alone.
          key={current}
          defaultValue={current}
          disabled={disabled}
          aria-describedby={errorMessage ? `${selectId}-error` : undefined}
        >
          <option value="" disabled>
            Pick a workspace
          </option>
          {workspaces.map((workspace) => (
            <option key={workspace.id} value={workspace.id}>
              {workspace.name}
            </option>
          ))}
        </select>
        <Button type="submit" variant="secondary" size="sm" disabled={disabled}>
          {disabled ? "Linking..." : current ? "Move" : "Link"}
        </Button>
      </fetcher.Form>
      {errorMessage ? (
        <p id={`${selectId}-error`} className="mt-1 text-sm text-error-500">
          {errorMessage}
        </p>
      ) : null}
    </li>
  );
}

function TierUpdateForm({ tierId }: { tierId: TierId }) {
  const fetcher = useFetcher();
  const disabled = useDisabled(fetcher);
  return (
    <fetcher.Form
      method="post"
      onChange={(e) => {
        const form = e.currentTarget;
        void fetcher.submit(form);
      }}
      className="inline-flex items-center gap-2"
    >
      <input type="hidden" name="intent" value="updateTier" />

      <select
        style={{ all: "revert" }}
        disabled={disabled}
        defaultValue={tierId}
        name="tierId"
      >
        {Object.keys(TierId).map((tier) => (
          <option key={tier} value={tier}>
            {tier}
          </option>
        ))}
      </select>
      {disabled && <Spinner />}
    </fetcher.Form>
  );
}

function SubscriptionCheckUpdateForm({
  skipSubscriptionCheck,
}: {
  skipSubscriptionCheck: boolean;
}) {
  const fetcher = useFetcher();
  const disabled = useDisabled(fetcher);
  return (
    <fetcher.Form
      method="post"
      onChange={(e) => {
        const form = e.currentTarget;
        void fetcher.submit(form);
      }}
      className="inline-flex items-center gap-2"
    >
      <input type="hidden" name="intent" value="toggleSubscriptionCheck" />

      <input
        type="checkbox"
        name="skipSubscriptionCheck"
        defaultChecked={skipSubscriptionCheck}
        disabled={disabled}
      />
    </fetcher.Form>
  );
}

function BooleanToggleForm({
  fieldName,
  fieldValue,
}: {
  fieldName: string;
  fieldValue: boolean;
}) {
  const fetcher = useFetcher();
  const disabled = useDisabled(fetcher);
  return (
    <fetcher.Form
      method="post"
      onChange={(e) => {
        const form = e.currentTarget;
        void fetcher.submit(form);
      }}
      className="inline-flex items-center gap-2"
    >
      <input type="hidden" name="intent" value="toggleBooleanField" />
      <input type="hidden" name="fieldName" value={fieldName} />

      <select
        style={{ all: "revert" }}
        disabled={disabled}
        defaultValue={String(fieldValue)}
        name="fieldValue"
      >
        <option value="true">true</option>
        <option value="false">false</option>
      </select>
      {disabled && <Spinner />}
    </fetcher.Form>
  );
}

function CustomTierDetailsForm({
  customTierLimit,
}: {
  customTierLimit: Pick<CustomTierLimit, "maxOrganizations" | "isEnterprise">;
}) {
  return (
    <div>
      <h4>Custom tier details</h4>
      <p>
        NOTE: We have more fields but for custom tier for now, the only relevant
        one is number of workspaces so I only added this to form so we can ship
        faster. Fields that are not added are: <b>canImportAssets</b>,
        <b>canExportAssets</b>, <b>maxCustomFields</b>
      </p>
      <Form method="post">
        <FormRow
          rowLabel="Is Enterprise?"
          className="block border-b-0 pb-0 [&>div]:lg:basis-auto"
        >
          <div className="flex items-center gap-3">
            <Switch
              name={"isEnterprise"}
              defaultChecked={customTierLimit.isEnterprise}
            />
          </div>
        </FormRow>

        <FormRow
          rowLabel={"Max workspaces (organizations)"}
          className="block border-b-0 pb-0 [&>div]:lg:basis-auto"
          subHeading={
            "How many workspaces should this user be allowed to create/own? Keep in mind that the user always has 1 Personal workspace so you need to do the desired number + 1."
          }
          required
        >
          <Input
            label="Max workspaces (organizations)"
            name="maxOrganizations"
            type="number"
            min={1}
            max={1000}
            hideLabel
            className="disabled my-2 w-full"
            defaultValue={customTierLimit.maxOrganizations}
            required
          />
        </FormRow>

        <Button type="submit" name="intent" value="updateCustomTierDetails">
          Save
        </Button>
      </Form>
    </div>
  );
}

interface SsoUsersByDomainTableProps {
  ssoUsersByDomain: Record<string, number>;
}
const SsoUsersByDomainTable = ({
  ssoUsersByDomain,
}: SsoUsersByDomainTableProps) => {
  // Convert object to array and sort by domain name for consistent display
  const sortedDomains = Object.entries(ssoUsersByDomain).sort(
    ([domainA], [domainB]) => domainA.localeCompare(domainB)
  );

  if (sortedDomains.length === 0) {
    return (
      <div className="p-4 text-center text-gray-500">
        No SSO users found in workspaces owned by this user.
      </div>
    );
  }

  const totalUsers = sortedDomains.reduce((sum, [, count]) => sum + count, 0);

  return (
    <div className="flex flex-col bg-gray-200 p-4">
      <h4>SSO user count</h4>

      <div className="">
        <table className="w-full border">
          <thead className="bg-gray-50">
            <Tr>
              <Th className="">Domain</Th>
              <Th className="whitespace-nowrap">SSO Users</Th>
            </Tr>
          </thead>
          <tbody className="divide-y divide-gray-200">
            {sortedDomains.map(([domain, userCount]) => (
              <Tr key={domain} className="transition-colors hover:bg-gray-50">
                <Td className="max-w-none">{domain}</Td>
                <Td className="text-right">{userCount.toLocaleString()}</Td>
              </Tr>
            ))}
          </tbody>
          <tfoot className="border-t-2 border-gray-200 bg-gray-50">
            <Tr>
              <Td className="px-4 py-3 text-sm font-semibold text-gray-800">
                Total
              </Td>
              <Td className="px-4 py-3 text-right font-mono text-sm font-semibold text-gray-800">
                {totalUsers.toLocaleString()}
              </Td>
            </Tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
};
