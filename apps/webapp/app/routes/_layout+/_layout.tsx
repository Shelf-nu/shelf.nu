import { useEffect } from "react";
import type { Prisma } from "@prisma/client";
import { Roles } from "@prisma/client";
import { useAtom } from "jotai";
import { ScanBarcodeIcon } from "lucide-react";
import type {
  LinksFunction,
  LoaderFunctionArgs,
  MetaFunction,
} from "react-router";
import {
  data,
  redirect,
  Link,
  NavLink,
  Outlet,
  useLoaderData,
} from "react-router";
import { useHydrated } from "remix-utils/use-hydrated";
import { AtomsResetHandler } from "~/atoms/atoms-reset-handler";
import { feedbackModalOpenAtom } from "~/atoms/feedback";
import { AssetImportNotice } from "~/components/assets/assets-index/asset-import-notice";
import { keepMentionCandidatesFor } from "~/components/editor-v2/mention-candidate-cache";
import { ErrorContent } from "~/components/errors";

import FeedbackModal from "~/components/feedback/feedback-modal";
import { AssetImportCard } from "~/components/layout/asset-import-card";
import {
  CommandPaletteButton,
  CommandPaletteRoot,
} from "~/components/layout/command-palette";
import { FlashNoticeToast } from "~/components/layout/flash-notice";
import {
  MfaSetupPrompt,
  type MfaSetupPromptDecision,
} from "~/components/layout/mfa-setup-prompt";
import { NewVersionPrompt } from "~/components/layout/new-version-prompt";
import AppSidebar from "~/components/layout/sidebar/app-sidebar";
import { NotificationsMenuDot } from "~/components/layout/sidebar/notifications-nav-item";
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "~/components/layout/sidebar/sidebar";
import { SkipLinks } from "~/components/layout/skip-links";
import { useCrisp } from "~/components/marketing/crisp";
import { ShelfMobileLogo } from "~/components/marketing/logos";
import { SequentialIdMigrationModal } from "~/components/sequential-id-migration-modal";
import { Spinner } from "~/components/shared/spinner";
import { Toaster } from "~/components/shared/toast";
import { MissingPaymentMethodBanner } from "~/components/subscription/missing-payment-method-banner";
import { NoSubscription } from "~/components/subscription/no-subscription";
import { UnpaidInvoiceBanner } from "~/components/subscription/unpaid-invoice-banner";
import { config } from "~/config/shelf.config";
import { NotificationCountListener } from "~/hooks/use-live-notification-count";
import { useRememberListFilters } from "~/hooks/use-remembered-list-href";
import { getActiveAssetImport } from "~/modules/asset-import/service.server";
import type {
  AssetImportNoticePayload,
  AssetImportStatusPayload,
} from "~/modules/asset-import/types";
import {
  isFullImportPayload,
  shapeActiveImportForViewer,
} from "~/modules/asset-import/viewer-payload";
import { getMfaSetupPrompt } from "~/modules/auth/mfa/setup-prompt.server";
import { revokeAllSessions } from "~/modules/auth/service.server";
import { getLegacyLoginDecisionForUser } from "~/modules/auth/sso-enforcement.server";
import { getPendingApprovalCount } from "~/modules/booking/service.server";
import { getBookingSettingsForOrganization } from "~/modules/booking-settings/service.server";
import { getUnreadNotificationCount } from "~/modules/notification/service.server";
import {
  getSelectedOrganization,
  setSelectedOrganizationIdCookie,
} from "~/modules/organization/context.server";
import { announcementRole } from "~/modules/update/audience";
import { getUnreadCountForUser } from "~/modules/update/service.server";
import { getUserByID } from "~/modules/user/service.server";
import { getWorkingHoursForOrganization } from "~/modules/working-hours/service.server";
import styles from "~/styles/layout/index.css?url";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import {
  expireHostOnlyUserPrefsCookie,
  initializePerPageCookieOnLayout,
  setCookie,
  userPrefs,
} from "~/utils/cookies.server";
import { isLikeShelfError, makeShelfError, ShelfError } from "~/utils/error";
import { isRouteError } from "~/utils/http";
import { payload, error } from "~/utils/http.server";
import { skipRevalidationOnClientViewChange } from "~/utils/list-view-params";
import { Logger } from "~/utils/logger";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { hasPermission } from "~/utils/permissions/permission.validator.server";
import { resolveRoleAccess } from "~/utils/permissions/role-access";
import type { CustomerWithSubscriptions } from "~/utils/stripe.server";

import {
  disabledTeamOrg,
  getCustomerActiveSubscription,
  getStripeCustomer,
  stripe,
  validateSubscriptionIsActive,
} from "~/utils/stripe.server";
import { canUseAudits, canUseBookings } from "~/utils/subscription.server";
import { tw } from "~/utils/tw";
import { resolveUserGreetingName } from "~/utils/user";

export const links: LinksFunction = () => [{ rel: "stylesheet", href: styles }];

export type LayoutLoaderResponse = typeof loader;

/**
 * The app-shell loader (user, org, subscription) does not depend on a page's
 * client-side view params (search/sort/page). Skip re-running it for same-path
 * client-view-only navigations so pages that filter client-side (e.g. the
 * booking overview) never trigger a shell refetch. Mutations and real
 * navigations still revalidate.
 */
export const shouldRevalidate = skipRevalidationOnClientViewChange;

/**
 * Gate for every authenticated route beneath this layout, and the source of the
 * data its chrome renders.
 *
 * The gates run in a fixed order and the order is load-bearing: the SSO
 * sign-in policy, then subscription validity, then onboarding, then
 * organization resolution. Onboarding has to clear before org resolution
 * because `getSelectedOrganization` throws for a user with no membership,
 * which is exactly the state a non-onboarded user is in: resolving first turns
 * "finish signing up" into an error page.
 *
 * Because the gate covers routes at every depth, its redirects are absolute. A
 * relative target resolves against the URL the user arrived at, so anyone
 * following a QR or email link into a nested route would be sent somewhere
 * that does not exist.
 *
 * @param args.context - Carries the auth session the gates run against
 * @param args.request - Read for the per-page cookie and the current URL
 * @returns The user, their organizations, subscription state and layout prefs
 * @throws {Response} A redirect to `/onboarding` for a user who has not
 *   finished signing up, or an error response when a gate refuses. A user
 *   whose address must now sign in with SSO has every session revoked, is
 *   signed out and redirected to `/login?sso_required=true` (returned, not
 *   thrown).
 */
export async function loader({ context, request }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  try {
    // Run user fetch and cookie parsing in parallel — these are independent
    // and safe to run before the onboarding guard.
    // NOTE: getSelectedOrganization is intentionally NOT included here.
    // It can throw when a user has no org membership, and the onboarding
    // guard (user.onboarded check) must run first to redirect non-onboarded
    // users before org resolution is attempted.
    const [user, userPrefsCookie] = await Promise.all([
      getUserByID(userId, {
        select: {
          id: true,
          email: true,
          username: true,
          firstName: true,
          lastName: true,
          displayName: true,
          profilePicture: true,
          onboarded: true,
          customerId: true,
          skipSubscriptionCheck: true,
          sso: true,
          tierId: true,
          hasUnpaidInvoice: true,
          warnForNoPaymentMethod: true,
          roles: { select: { id: true, name: true } },
          userOrganizations: {
            where: {
              userId: authSession.userId,
            },
            select: {
              id: true,
              roles: true,
              organization: { select: { id: true } },
            },
          },
        } satisfies Prisma.UserSelect,
      }),
      initializePerPageCookieOnLayout(request),
    ]);

    // A session opened through a legacy path (password, OTP) outlives the
    // decision that now refuses that path, e.g. once the user's domain is
    // configured for SSO. End it, so the refusal applies to sessions already
    // open and not only to new sign-ins. SSO users are never refused here: their
    // session came from SSO.
    // Every session of the account is revoked server-side, not only this
    // cookie: the refresh-token row is the auth boundary, so a session left
    // open in another browser would otherwise keep refreshing.
    if (!user.sso) {
      const decision = await getLegacyLoginDecisionForUser({
        userId: user.id,
        email: user.email,
      });
      if (!decision.allowed) {
        await revokeAllSessions(authSession.accessToken);
        context.destroySession();
        // The switch notice stays: the selected workspace outlives this
        // sign-out.
        return redirect("/login?sso_required=true");
      }
    }

    let subscription = null;

    if (user.customerId && stripe) {
      const customer = (await getStripeCustomer(
        user.customerId
      )) as CustomerWithSubscriptions;
      subscription = getCustomerActiveSubscription({ customer });
      await validateSubscriptionIsActive({ user, customer });
    }

    if (!user.onboarded) {
      // Absolute: a relative target resolves against the URL the user arrived
      // at, so anyone landing deeper than the root — a QR link, a link from an
      // email — is sent to `<their/path>/onboarding`, which does not exist.
      return redirect("/onboarding");
    }

    // Org resolution runs after the onboarding guard — safe now since
    // we know the user is onboarded and should have org membership.
    const {
      organizationId,
      organizations,
      currentOrganization,
      cookieRefreshNeeded,
      noVisibleOrganizations,
    } = await getSelectedOrganization({
      userId: authSession.userId,
      request,
    });

    // SSO user with no team orgs — redirect to a friendly pending page
    if (noVisibleOrganizations) {
      return redirect("/sso-pending-assignment");
    }

    const isAdmin = user?.roles.some((role) => role.name === Roles["ADMIN"]);

    // Get current user's organization role for updates filtering
    const currentOrganizationUserRoles = user?.userOrganizations.find(
      (userOrg) => userOrg.organization.id === organizationId
    )?.roles;

    if (!organizations.length || !currentOrganization) {
      throw new ShelfError({
        cause: null,
        title: "No organization",
        message:
          "You are not part of any organization. Please contact support.",
        status: 403,
        label: "Organization",
      });
    }

    // The migration prompt is for members who may edit assets. The
    // migration rewrites every asset at once, a bulk edit no workspace
    // switch opens, so the matrix alone decides.
    const needsSequentialIdMigration =
      !currentOrganization.hasSequentialIdsMigrated &&
      (await hasPermission({
        organizationId,
        userId,
        roles: currentOrganizationUserRoles ?? [],
        workspace: currentOrganization,
        matrixOnly: true,
        entity: PermissionEntity.asset,
        action: PermissionAction.update,
      }));

    // The caller's reach in the current organization: the one object every
    // client component reads (via useRoleAccess), instead of re-deriving a
    // role decision the server already resolved.
    const roleAccess = resolveRoleAccess({
      roles: currentOrganizationUserRoles,
      workspace: currentOrganization,
    });

    // Run booking settings, working hours, and unread count in parallel —
    // all only depend on organizationId/userId which are available now.
    // A failure here (e.g. the AssetImport table not migrated yet) must not
    // take every page down: log it and show no import.
    const activeAssetImportPromise: Promise<
      AssetImportStatusPayload | AssetImportNoticePayload | null
    > = hasPermission({
      organizationId,
      userId,
      roles: currentOrganizationUserRoles ?? [],
      // why: no workspace switch grants this action.
      workspace: null,
      entity: PermissionEntity.asset,
      action: PermissionAction.import,
    })
      .then(async (canImport) =>
        shapeActiveImportForViewer(
          await getActiveAssetImport({
            userId: authSession.userId,
            organizationId: currentOrganization.id,
          }),
          canImport
        )
      )
      .catch((cause: unknown) => {
        Logger.error(
          new ShelfError({
            cause,
            message: "Could not load the active asset import.",
            label: "Asset Import",
            shouldBeCaptured: true,
          })
        );
        return null;
      });
    const bookingSettingsPromise = getBookingSettingsForOrganization(
      currentOrganization.id
    );
    // Server time just before the unread count below is read. Of this count
    // and one a tab fetches later, the tab shows the one read last.
    const unreadNotificationCountAt = Date.now();
    const [
      bookingSettings,
      workingHours,
      unreadUpdatesCount,
      activeAssetImport,
      pendingApprovalCount,
      unreadNotificationCount,
    ] = await Promise.all([
      bookingSettingsPromise,
      getWorkingHoursForOrganization(currentOrganization.id),
      (() => {
        // Same audience rule as the updates page (announcementRole), so the
        // badge counts exactly what the list shows.
        const userRole = announcementRole(currentOrganizationUserRoles);
        return userRole
          ? getUnreadCountForUser({ userId: authSession.userId, userRole })
          : Promise.resolve(0);
      })(),
      // The import in flight (or just finished for the starter), shown by
      // the floating card and the assets index notice.
      activeAssetImportPromise,
      // Reservation requests waiting for a decision, counted on the Bookings
      // menu for the people who can decide them.
      bookingSettingsPromise.then((settings) =>
        getPendingApprovalCount({
          organizationId,
          userId,
          roles: currentOrganizationUserRoles ?? [],
          settings,
        })
      ),
      // The Notifications item's count, for this workspace only. A failed read
      // is `null`, not a zero: it must not look like a fresh answer.
      getUnreadNotificationCount({
        userId: authSession.userId,
        organizationId,
      }).catch((cause: unknown) => {
        Logger.error(
          new ShelfError({
            cause,
            message: "Could not count unread notifications.",
            label: "Notification",
          })
        );
        return null;
      }),
    ]);

    // The "turn on two-factor" ask. Not stacked on top of the sequential-id
    // migration dialog, which needs the screen to itself.
    const mfaSetup = needsSequentialIdMigration
      ? { prompt: { show: false } as MfaSetupPromptDecision, headers: [] }
      : await getMfaSetupPrompt({
          request,
          userId,
          accessToken: authSession.accessToken,
          sso: user.sso,
          now: new Date(),
        });
    const mfaSetupPrompt: MfaSetupPromptDecision = mfaSetup.prompt;

    return data(
      payload({
        user,
        mfaSetupPrompt,
        organizations,
        currentOrganizationId: organizationId,
        bookingSettings,
        pendingApprovalCount,
        workingHours,
        currentOrganization,
        currentOrganizationUserRoles,
        roleAccess,
        subscription,
        enablePremium: config.enablePremiumFeatures,
        hideNoticeCard: userPrefsCookie.hideNoticeCard,
        minimizedSidebar: userPrefsCookie.minimizedSidebar,
        scannerCameraId: userPrefsCookie.scannerCameraId as string | undefined,
        isAdmin,
        canUseBookings: canUseBookings(currentOrganization),
        canUseAudits: canUseAudits(currentOrganization),
        unreadUpdatesCount,
        // A failed read sends 0 with time 0: a live count the tab already
        // holds is newer and wins, so the last good count is kept.
        unreadNotificationCount: unreadNotificationCount ?? 0,
        unreadNotificationCountAt:
          unreadNotificationCount === null ? 0 : unreadNotificationCountAt,
        // Explicit annotation keeps the loader's inferred type small.
        activeAssetImport: activeAssetImport as
          | AssetImportStatusPayload
          | AssetImportNoticePayload
          | null,
        hasUnpaidInvoice: user.hasUnpaidInvoice,
        warnForNoPaymentMethod: user.warnForNoPaymentMethod,
        needsSequentialIdMigration,
        /** THis is used to disable team organizations when the currentOrg is Team and no subscription is present  */
        disabledTeamOrg: isAdmin
          ? false
          : currentOrganization.workspaceDisabled ||
            (await disabledTeamOrg({
              currentOrganization,
              organizations,
              url: request.url,
            })),
      }),
      {
        headers: [
          setCookie(await userPrefs.serialize(userPrefsCookie)),
          ...expireHostOnlyUserPrefsCookie(),
          ...(cookieRefreshNeeded
            ? [setCookie(await setSelectedOrganizationIdCookie(organizationId))]
            : []),
          ...mfaSetup.headers.map(setCookie),
        ],
      }
    );
  } catch (cause) {
    const reason = makeShelfError(cause, { userId: authSession.userId });
    throw data(error(reason), { status: reason.status });
  }
}

export const meta: MetaFunction<typeof loader> = ({ error }) => {
  if (!error) {
    return [{ title: "" }];
  }

  let title = "Something went wrong";

  if (isRouteError(error)) {
    title = error.data.error?.title ?? "";
  } else if (isLikeShelfError(error)) {
    title = error?.title ?? "";
  } else if (error instanceof Error) {
    title = error.name;
  }

  return [
    /** This will make sure that if we have an error its visible in the title of the browser tab */
    { title: appendToMetaTitle(title) },
  ];
};

export default function App() {
  useCrisp();
  useRememberListFilters();
  const {
    disabledTeamOrg,
    hasUnpaidInvoice,
    warnForNoPaymentMethod,
    minimizedSidebar,
    needsSequentialIdMigration,
    currentOrganizationId,
    activeAssetImport,
    user,
    mfaSetupPrompt,
  } = useLoaderData<typeof loader>();
  const isHydrated = useHydrated();
  useEffect(() => keepMentionCandidatesFor(user.id), [user.id]);
  // Several authenticated routes (assets._index, kits._index, locations.*, …)
  // call `userHasPermission` from `permission.validator.client` during their
  // component render. That module is `.client.ts`, so RR7's vite plugin
  // stubs every export to `undefined` in the server bundle — calling them
  // during SSR throws `TypeError: userHasPermission is not a function`.
  // Until those call sites are lifted into loaders (or wrapped in
  // ClientOnly), we suppress route SSR rendering by showing the workspace
  // spinner until the client has hydrated. This matches the prior status
  // quo, when `switchingWorkspaceAtom` defaulted to `true` and produced the
  // same one-frame spinner on every full reload.
  //
  // This also covers a workspace switch: that posts as a native document
  // submission, so the new workspace arrives as a fresh document and shows
  // this spinner while it hydrates.
  // TODO: lift `userHasPermission` checks into route loaders so SSR works.
  const workspaceSwitching = !isHydrated;
  const [feedbackModalOpen, setFeedbackModalOpen] = useAtom(
    feedbackModalOpenAtom
  );

  return (
    <CommandPaletteRoot>
      <SidebarProvider defaultOpen={!minimizedSidebar}>
        <SkipLinks />
        <AtomsResetHandler />
        <AppSidebar id="navigation" />
        <SidebarInset id="main-content" tabIndex={-1}>
          <NewVersionPrompt />
          {warnForNoPaymentMethod ? <MissingPaymentMethodBanner /> : null}
          {hasUnpaidInvoice ? <UnpaidInvoiceBanner /> : null}
          {disabledTeamOrg ? (
            <NoSubscription />
          ) : workspaceSwitching ? (
            <div className="flex size-full flex-col items-center justify-center text-center">
              <Spinner />
              <p className="mt-2">Activating workspace...</p>
            </div>
          ) : (
            <>
              <header className="flex items-center justify-between border-b bg-white py-4 md:hidden">
                <Link to="." title="Home" className="block h-8">
                  <ShelfMobileLogo />
                </Link>
                <div className="flex items-center space-x-2">
                  <CommandPaletteButton variant="icon" />
                  <NavLink
                    to="/scanner"
                    title="Scan QR Code"
                    className={({ isActive }) =>
                      tw(
                        "relative flex items-center justify-center px-2 transition",
                        isActive ? "text-primary-600" : "text-gray-500"
                      )
                    }
                  >
                    <ScanBarcodeIcon />
                  </NavLink>
                  <span className="relative flex">
                    <SidebarTrigger />
                    <NotificationsMenuDot />
                  </span>
                </div>
              </header>
              <AssetImportNotice activeAssetImport={activeAssetImport} />
              <Outlet />
            </>
          )}
          <Toaster />
          <NotificationCountListener />
          <FlashNoticeToast
            userId={user.id}
            organizationId={currentOrganizationId}
          />
          {isFullImportPayload(activeAssetImport) ? (
            <AssetImportCard
              key={activeAssetImport.id}
              initial={activeAssetImport}
            />
          ) : null}

          {/* Sequential ID Migration Modal */}
          {needsSequentialIdMigration ? (
            // `key` remounts the modal when the active organization changes,
            // resetting its internal state without needing a derived-state effect.
            <SequentialIdMigrationModal
              key={currentOrganizationId}
              organizationId={currentOrganizationId}
            />
          ) : null}

          <MfaSetupPrompt
            prompt={mfaSetupPrompt}
            greetingName={resolveUserGreetingName(user)}
            waiting={workspaceSwitching}
          />

          <FeedbackModal
            open={feedbackModalOpen}
            onClose={() => setFeedbackModalOpen(false)}
          />
        </SidebarInset>
      </SidebarProvider>
    </CommandPaletteRoot>
  );
}

export const ErrorBoundary = () => <ErrorContent />;
