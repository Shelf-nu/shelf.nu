// @vitest-environment node
/**
 * App layout loader: the "turn on two-factor" prompt.
 *
 * Pins the wiring: the loader hands the page `getMfaSetupPrompt`'s decision
 * for the session's token and the stored answers, sends the reminder cookie it
 * asks for, keeps the stored answers themselves off the page, and holds the
 * prompt back while the sequential id migration dialog needs the screen. Who
 * is asked, and when the cookie skips the read, is covered in
 * `setup-prompt.server.test.ts`.
 *
 * @see {@link file://./../../../app/routes/_layout+/_layout.tsx}
 * @see {@link file://./../../../app/modules/auth/mfa/setup-prompt.server.ts}
 */
import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ALL_TOGGLES_OFF } from "@helpers/role-access";
import { createLoaderArgs } from "@mocks/remix";

import { db } from "~/database/db.server";
import { getLegacyLoginDecisionForUser } from "~/modules/auth/sso-enforcement.server";
import { hasVerifiedFactor } from "~/modules/auth/mfa/factors.server";
import { getSelectedOrganization } from "~/modules/organization/context.server";
import { getUserByID } from "~/modules/user/service.server";
import { loader } from "~/routes/_layout+/_layout";

const USER_ID = "user-1";
const ORG_ID = "org-1";

// why: memberships come from the session cookie and the database; they are
// supplied directly.
vi.mock("~/modules/organization/context.server", () => ({
  getSelectedOrganization: vi.fn(),
  setSelectedOrganizationIdCookie: vi.fn(async () => "org=org-1"),
}));

// why: no database runs in unit tests; only the reminder row is read here.
vi.mock("~/database/db.server", () => ({
  db: { accountSetupReminder: { findUnique: vi.fn() } },
}));

// why: the single sign-on guard has its own tests; every user here may stay.
vi.mock("~/modules/auth/sso-enforcement.server", () => ({
  getLegacyLoginDecisionForUser: vi.fn(),
}));

// why: the authenticator lookup calls the Supabase admin API.
vi.mock("~/modules/auth/mfa/factors.server", () => ({
  hasVerifiedFactor: vi.fn(),
}));

// why: the layout loader reads the signed-in user row from the database.
vi.mock("~/modules/user/service.server", () => ({ getUserByID: vi.fn() }));

// why: booking settings, working hours, unread updates, approvals and the
// running import are database reads the layout passes through unchanged.
vi.mock("~/modules/booking-settings/service.server", () => ({
  getBookingSettingsForOrganization: vi.fn(async () => null),
}));
vi.mock("~/modules/working-hours/service.server", () => ({
  getWorkingHoursForOrganization: vi.fn(async () => null),
}));
vi.mock("~/modules/update/source.server", () => ({
  countUnreadUpdatesForUser: vi.fn(async () => 0),
}));
vi.mock("~/modules/asset-import/service.server", () => ({
  getActiveAssetImport: vi.fn(async () => null),
}));
vi.mock("~/modules/booking/service.server", () => ({
  getPendingApprovalCount: vi.fn(async () => 0),
}));

// why: the disabled-team check calls Stripe.
vi.mock("~/utils/stripe.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/utils/stripe.server")>()),
  disabledTeamOrg: vi.fn(async () => false),
}));

// why: the per-page preference cookie is parsed from the request and is
// irrelevant here.
vi.mock("~/utils/cookies.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/utils/cookies.server")>()),
  initializePerPageCookieOnLayout: vi.fn(async () => ({})),
}));

/** Builds an unsigned JWT carrying the given claims. */
function token(claims: Record<string, unknown>) {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode(claims)}.signature`;
}

const PASSWORD_AAL1 = token({ aal: "aal1", amr: [{ method: "password" }] });

/**
 * Signs in an Administrator of a workspace whose stored prompt answers are
 * `reminder` (null: never answered).
 */
function signIn({
  hasSequentialIdsMigrated = true,
  reminder = null,
}: {
  hasSequentialIdsMigrated?: boolean;
  reminder?: {
    snoozedUntil: Date | null;
    snoozeCount: number;
    declinedAt: Date | null;
  } | null;
} = {}) {
  vi.mocked(db.accountSetupReminder.findUnique).mockResolvedValue(
    reminder as never
  );
  const workspace = {
    id: ORG_ID,
    name: "Acme",
    type: "TEAM",
    currency: "USD",
    barcodesEnabled: false,
    auditsEnabled: false,
    workspaceDisabled: false,
    hasSequentialIdsMigrated,
    ...ALL_TOGGLES_OFF,
  };
  vi.mocked(getSelectedOrganization).mockResolvedValue({
    organizationId: ORG_ID,
    organizations: [workspace],
    currentOrganization: workspace,
    userOrganizations: [
      { organization: workspace, roles: [OrganizationRoles.ADMIN] },
    ],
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
    userOrganizations: [
      {
        id: "uo-1",
        roles: [OrganizationRoles.ADMIN],
        organization: { id: ORG_ID },
      },
    ],
  } as never);
}

/**
 * Runs the layout loader with `accessToken` and returns its payload, plus the
 * `Set-Cookie` values it sends.
 */
async function load(accessToken = PASSWORD_AAL1) {
  const result = (await loader(
    createLoaderArgs({
      request: new Request("http://localhost/assets"),
      context: {
        getSession: () => ({ userId: USER_ID, accessToken }),
      } as never,
    }) as never
  )) as {
    data: Record<string, unknown>;
    init?: { headers?: [string, string][] };
  };
  const page = result.data as {
    mfaSetupPrompt: unknown;
    user: Record<string, unknown>;
  };
  const cookies = (result.init?.headers ?? [])
    .filter(([name]) => name.toLowerCase() === "set-cookie")
    .map(([, value]) => value);
  return { ...page, cookies };
}

/** Whether `cookies` include the two-factor reminder cookie. */
function setsReminderCookie(cookies: string[]) {
  return cookies.some((c) => c.startsWith("account-setup-reminder="));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getLegacyLoginDecisionForUser).mockResolvedValue({
    allowed: true,
  });
  vi.mocked(hasVerifiedFactor).mockResolvedValue(false);
});

describe("_layout loader: the two-factor setup prompt", () => {
  it("asks a password user without an authenticator, and keeps the stored answers off the page", async () => {
    signIn({
      reminder: {
        snoozedUntil: new Date("2026-01-01"),
        snoozeCount: 2,
        declinedAt: null,
      },
    });

    const page = await load();

    expect(page.mfaSetupPrompt).toEqual({ show: true, canDecline: true });
    expect(hasVerifiedFactor).toHaveBeenCalledWith(USER_ID);
    expect(page.user.firstName).toBe("Sam");
    expect(JSON.stringify(page)).not.toContain("snoozeCount");
    expect(setsReminderCookie(page.cookies)).toBe(false);
  });

  it("sends the reminder cookie while the prompt is snoozed", async () => {
    signIn({
      reminder: {
        snoozedUntil: new Date(Date.now() + 60_000),
        snoozeCount: 1,
        declinedAt: null,
      },
    });

    const page = await load();

    expect(page.mfaSetupPrompt).toEqual({ show: false });
    expect(setsReminderCookie(page.cookies)).toBe(true);
    expect(hasVerifiedFactor).not.toHaveBeenCalled();
  });

  it("does not ask someone who already has an authenticator in an older session", async () => {
    signIn();
    vi.mocked(hasVerifiedFactor).mockResolvedValue(true);

    const page = await load();

    expect(page.mfaSetupPrompt).toEqual({ show: false });
  });

  it("does not ask a session that completed the second step", async () => {
    signIn();

    const page = await load(token({ aal: "aal2", amr: [{ method: "totp" }] }));

    expect(page.mfaSetupPrompt).toEqual({ show: false });
    expect(db.accountSetupReminder.findUnique).not.toHaveBeenCalled();
  });

  it("does not ask someone who said 'Don't ask again'", async () => {
    signIn({
      reminder: {
        snoozedUntil: null,
        snoozeCount: 0,
        declinedAt: new Date("2026-12-01"),
      },
    });

    const page = await load();

    expect(page.mfaSetupPrompt).toEqual({ show: false });
  });

  it("holds the prompt back while the sequential id migration dialog shows", async () => {
    signIn({ hasSequentialIdsMigrated: false });

    const page = await load();

    expect(page.mfaSetupPrompt).toEqual({ show: false });
  });
});
