// @vitest-environment node
/**
 * App layout loader: the unread notification count.
 *
 * Pins what the page gets when the count is read, with the time it was read,
 * and when it cannot be read: time 0, which tells the tab to keep the last
 * count it has instead of taking the 0 for an answer.
 *
 * @see {@link file://./../../../app/routes/_layout+/_layout.tsx}
 * @see {@link file://./../../../app/hooks/use-live-notification-count.ts}
 */
import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ALL_TOGGLES_OFF } from "@helpers/role-access";
import { createLoaderArgs } from "@mocks/remix";

import { getUnreadNotificationCount } from "~/modules/notification/service.server";
import { getSelectedOrganization } from "~/modules/organization/context.server";
import { getUserByID } from "~/modules/user/service.server";
import { loader } from "~/routes/_layout+/_layout";

const USER_ID = "user-1";
const ORG_ID = "org-1";

// why: the count is a database read; each case sets what it answers
vi.mock("~/modules/notification/service.server", () => ({
  getUnreadNotificationCount: vi.fn(),
}));

// why: memberships come from the session cookie and the database; they are
// supplied directly
vi.mock("~/modules/organization/context.server", () => ({
  getSelectedOrganization: vi.fn(),
  setSelectedOrganizationIdCookie: vi.fn(async () => "org=org-1"),
}));

// why: the layout loader reads the signed-in user row from the database
vi.mock("~/modules/user/service.server", () => ({ getUserByID: vi.fn() }));

// why: no database runs in unit tests
vi.mock("~/database/db.server", () => ({ db: {} }));

// why: the sign-in rules and the two-factor prompt have their own tests; this
// user may stay and is not asked
vi.mock("~/modules/auth/sso-enforcement.server", () => ({
  getLegacyLoginDecisionForUser: vi.fn(async () => ({ allowed: true })),
}));
vi.mock("~/modules/auth/mfa/setup-prompt.server", () => ({
  getMfaSetupPrompt: vi.fn(async () => ({
    prompt: { show: false },
    headers: [],
  })),
}));

// why: database reads the layout passes through unchanged
vi.mock("~/modules/booking-settings/service.server", () => ({
  getBookingSettingsForOrganization: vi.fn(async () => null),
}));
vi.mock("~/modules/working-hours/service.server", () => ({
  getWorkingHoursForOrganization: vi.fn(async () => null),
}));
vi.mock("~/modules/update/service.server", () => ({
  getUnreadCountForUser: vi.fn(async () => 0),
}));
vi.mock("~/modules/asset-import/service.server", () => ({
  getActiveAssetImport: vi.fn(async () => null),
}));
vi.mock("~/modules/booking/service.server", () => ({
  getPendingApprovalCount: vi.fn(async () => 0),
}));

// why: the disabled-team check calls Stripe
vi.mock("~/utils/stripe.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/utils/stripe.server")>()),
  disabledTeamOrg: vi.fn(async () => false),
}));

// why: the per-page preference cookie is irrelevant here
vi.mock("~/utils/cookies.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/utils/cookies.server")>()),
  initializePerPageCookieOnLayout: vi.fn(async () => ({})),
}));

// why: keep the expected failure out of the test output
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

/** Runs the layout loader and returns the page's data. */
async function load() {
  const { data } = (await loader(
    createLoaderArgs({
      request: new Request("http://localhost/assets"),
      context: {
        getSession: () => ({ userId: USER_ID, accessToken: "token" }),
      } as never,
    }) as never
  )) as { data: Record<string, unknown> };
  return data;
}

beforeEach(() => {
  vi.clearAllMocks();
  const workspace = {
    id: ORG_ID,
    name: "Acme",
    type: "TEAM",
    currency: "USD",
    barcodesEnabled: false,
    auditsEnabled: false,
    workspaceDisabled: false,
    hasSequentialIdsMigrated: true,
    ...ALL_TOGGLES_OFF,
  };
  const roles = [OrganizationRoles.ADMIN];
  vi.mocked(getSelectedOrganization).mockResolvedValue({
    organizationId: ORG_ID,
    organizations: [workspace],
    currentOrganization: workspace,
    userOrganizations: [{ organization: workspace, roles }],
    cookieRefreshNeeded: false,
    noVisibleOrganizations: false,
  } as never);
  vi.mocked(getUserByID).mockResolvedValue({
    id: USER_ID,
    email: "sam@example.com",
    firstName: "Sam",
    onboarded: true,
    customerId: null,
    sso: false,
    hasUnpaidInvoice: false,
    warnForNoPaymentMethod: false,
    roles: [],
    userOrganizations: [{ id: "uo-1", roles, organization: { id: ORG_ID } }],
  } as never);
});

describe("_layout loader: the unread notification count", () => {
  it("sends the count with the server time just before it was read", async () => {
    vi.mocked(getUnreadNotificationCount).mockResolvedValue(3);
    const before = Date.now();

    const page = await load();

    expect(getUnreadNotificationCount).toHaveBeenCalledWith({
      userId: USER_ID,
      organizationId: ORG_ID,
    });
    expect(page.unreadNotificationCount).toBe(3);
    expect(page.unreadNotificationCountAt).toBeGreaterThanOrEqual(before);
    expect(page.unreadNotificationCountAt).toBeLessThanOrEqual(Date.now());
  });

  it("sends time 0 when the count cannot be read, and the page still loads", async () => {
    vi.mocked(getUnreadNotificationCount).mockRejectedValue(
      new Error("the count could not be read")
    );

    const page = await load();

    expect(page.currentOrganizationId).toBe(ORG_ID);
    expect(page.unreadNotificationCount).toBe(0);
    expect(page.unreadNotificationCountAt).toBe(0);
  });
});
