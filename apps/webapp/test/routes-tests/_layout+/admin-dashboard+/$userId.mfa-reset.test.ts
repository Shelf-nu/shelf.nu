/**
 * Admin user route: the "Reset two-factor" intent (`resetMfa`), the
 * `mfaFactorCount` the loader reports, and the admin gate in front of both.
 *
 * @see {@link file://./../../../../app/routes/_layout+/admin-dashboard+/$userId.tsx}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { action, loader } from "~/routes/_layout+/admin-dashboard+/$userId";
import { ShelfError } from "~/utils/error";

// why: the route's component tree imports lottie, which draws on a canvas at
// import time; happy-dom has no canvas.
vi.mock("lottie-react", () => ({
  __esModule: true,
  default: vi.fn(() => null),
}));

// why: the loader reads the viewed user's workspaces from the database.
vi.mock("~/database/db.server", () => ({
  db: { userOrganization: { findMany: vi.fn().mockResolvedValue([]) } },
}));

// why: requireAdmin reads the caller's roles from the database.
vi.mock("~/utils/roles.server", () => ({
  requireAdmin: vi.fn(),
}));

// why: the loader loads the viewed user's profile from the database.
vi.mock("~/modules/user/service.server", () => ({
  getUserByID: vi.fn(),
  softDeleteUser: vi.fn(),
}));

// why: Stripe is an external service the loader would call.
vi.mock("~/utils/stripe.server", () => ({
  createStripeCustomer: vi.fn(),
  getOrCreateCustomerId: vi.fn(),
  getStripeCustomer: vi.fn(),
  getStripePricesAndProducts: vi.fn().mockResolvedValue([]),
  getCustomerSubscriptionsWithProducts: vi.fn(),
}));

// why: these call the Supabase admin API and the database; each is tested
// on its own in app/modules/auth/mfa.
vi.mock("~/modules/auth/mfa/factors.server", () => ({
  listVerifiedFactors: vi.fn(),
  removeAllFactors: vi.fn(),
}));
vi.mock("~/modules/auth/mfa/backup-codes.server", () => ({
  clearBackupCodes: vi.fn(),
}));
vi.mock("~/modules/auth/mfa/attempts.server", () => ({
  clearFailedCodeAttempts: vi.fn(),
}));
// why: sending mail goes over the network.
vi.mock("~/modules/auth/mfa/notify.server", () => ({
  sendMfaChangedEmail: vi.fn(),
}));

// why: notifications go over a server-sent event emitter.
vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));

// why: the failure path logs; keep the output quiet and assertable.
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), handledClientError: vi.fn(), warn: vi.fn() },
}));

// why: the route answers failures with react-router's data(), which returns a
// DataWithResponseInit rather than a Response; mocking it to a real Response
// lets the status be asserted, as the other route tests do.
const createDataMock = vi.hoisted(
  () => () =>
    vi.fn(
      (payload: unknown, init?: ResponseInit) =>
        new Response(JSON.stringify(payload), {
          status: init?.status || 200,
          headers: { "Content-Type": "application/json" },
        })
    )
);
vi.mock("react-router", async () => ({
  ...(await vi.importActual("react-router")),
  data: createDataMock(),
}));

import { clearFailedCodeAttempts } from "~/modules/auth/mfa/attempts.server";
import { clearBackupCodes } from "~/modules/auth/mfa/backup-codes.server";
import {
  listVerifiedFactors,
  removeAllFactors,
} from "~/modules/auth/mfa/factors.server";
import { sendMfaChangedEmail } from "~/modules/auth/mfa/notify.server";
import { getUserByID } from "~/modules/user/service.server";
import { Logger } from "~/utils/logger";
import { requireAdmin } from "~/utils/roles.server";

/** The admin driving the page. */
const ADMIN_ID = "admin-1";
/** The user whose page is open: the one whose two-factor is reset. */
const TARGET_USER_ID = "user-9";

/** Builds action args posting `fields` to the viewed user's admin page. */
function actionArgs(fields: Record<string, string>) {
  return {
    request: new Request(`http://localhost/admin-dashboard/${TARGET_USER_ID}`, {
      method: "POST",
      body: new URLSearchParams(fields),
    }),
    params: { userId: TARGET_USER_ID },
    context: { getSession: () => ({ userId: ADMIN_ID }) },
  } as unknown as Parameters<typeof action>[0];
}

/** Builds loader args for the viewed user's admin page. */
function loaderArgs() {
  return {
    request: new Request(`http://localhost/admin-dashboard/${TARGET_USER_ID}`),
    params: { userId: TARGET_USER_ID },
    context: { getSession: () => ({ userId: ADMIN_ID }) },
  } as unknown as Parameters<typeof loader>[0];
}

describe("admin user route: resetMfa", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireAdmin).mockResolvedValue({ id: ADMIN_ID } as never);
  });

  it("resets the viewed user's two-factor, not the admin's", async () => {
    await action(actionArgs({ intent: "resetMfa" }));

    expect(removeAllFactors).toHaveBeenCalledWith(TARGET_USER_ID);
    expect(clearBackupCodes).toHaveBeenCalledWith(TARGET_USER_ID);
    expect(clearFailedCodeAttempts).toHaveBeenCalledWith(TARGET_USER_ID);
    expect(removeAllFactors).not.toHaveBeenCalledWith(ADMIN_ID);
  });

  it("clears the backup codes and the wrong-code counter before removing the factors", async () => {
    await action(actionArgs({ intent: "resetMfa" }));

    const removedAt = vi.mocked(removeAllFactors).mock.invocationCallOrder[0];
    expect(
      vi.mocked(clearBackupCodes).mock.invocationCallOrder[0]
    ).toBeLessThan(removedAt);
    expect(
      vi.mocked(clearFailedCodeAttempts).mock.invocationCallOrder[0]
    ).toBeLessThan(removedAt);
  });

  it("leaves the factors in place when clearing the backup codes fails", async () => {
    vi.mocked(clearBackupCodes).mockRejectedValueOnce(
      new ShelfError({ cause: null, message: "database down", label: "Auth" })
    );

    const response = (await action(
      actionArgs({ intent: "resetMfa" })
    )) as unknown as Response;

    expect(response.status).toBe(500);
    expect(removeAllFactors).not.toHaveBeenCalled();
    expect(sendMfaChangedEmail).not.toHaveBeenCalled();
  });

  it("emails the viewed user that support reset it", async () => {
    await action(actionArgs({ intent: "resetMfa" }));

    expect(sendMfaChangedEmail).toHaveBeenCalledWith({
      userId: TARGET_USER_ID,
      change: "reset-by-support",
    });
  });

  it("is closed to non-admins", async () => {
    vi.mocked(requireAdmin).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "Not an admin",
        label: "Permission",
        status: 403,
      })
    );

    const response = (await action(
      actionArgs({ intent: "resetMfa" })
    )) as unknown as Response;

    expect(response.status).toBe(403);
    expect(removeAllFactors).not.toHaveBeenCalled();
    expect(clearBackupCodes).not.toHaveBeenCalled();
    expect(clearFailedCodeAttempts).not.toHaveBeenCalled();
    expect(sendMfaChangedEmail).not.toHaveBeenCalled();
  });
});

describe("admin user route loader: mfaFactorCount", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireAdmin).mockResolvedValue({ id: ADMIN_ID } as never);
    vi.mocked(getUserByID).mockResolvedValue({
      id: TARGET_USER_ID,
      email: "target@example.com",
    } as never);
  });

  it("reports how many authenticators the viewed user has", async () => {
    vi.mocked(listVerifiedFactors).mockResolvedValue([
      { id: "f1", friendlyName: "Phone", createdAt: "2026-01-01" },
      { id: "f2", friendlyName: "Tablet", createdAt: "2026-01-02" },
    ] as never);

    const result = (await loader(loaderArgs())) as { mfaFactorCount: number };

    expect(listVerifiedFactors).toHaveBeenCalledWith(TARGET_USER_ID);
    expect(result.mfaFactorCount).toBe(2);
  });

  it("still loads when the factor lookup fails", async () => {
    vi.mocked(listVerifiedFactors).mockRejectedValue(new Error("unavailable"));

    const result = (await loader(loaderArgs())) as {
      mfaFactorCount: number | null;
    };

    expect(result.mfaFactorCount).toBeNull();
    expect(Logger.error).toHaveBeenCalled();
  });
});
