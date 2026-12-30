/**
 * New workspace route: subscriptions waiting for a workspace, the add-ons the
 * creation link asks for, and turning the Personal workspace into the Team
 * workspace.
 *
 * `linkWaitingSubscriptionsToWorkspace` runs for every new workspace and
 * places invoice-billed subscriptions itself. The creation link's params
 * (`includesAudits`, `includesBarcodes`) still link Checkout add-ons through
 * the link helpers. A failed lookup never blocks the workspace, leaves the
 * params working, and is reported to the admin.
 *
 * The loader offers the conversion only when the planner says `convert`. A
 * post with `mode=convert` converts instead of creating, and every step after
 * it runs on the converted workspace's id.
 *
 * @see {@link file://./../../../app/routes/_layout+/account-details.workspace.new.tsx}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActionArgs, createLoaderArgs } from "@mocks/remix";

import { sendEmail } from "~/emails/mail.server";
import { linkAuditAddonToOrganization } from "~/modules/audit/addon.server";
import { linkBarcodeAddonToOrganization } from "~/modules/barcode/addon.server";
import {
  getSelectedOrganization,
  setSelectedOrganizationIdCookie,
} from "~/modules/organization/context.server";
import { createOrganization } from "~/modules/organization/service.server";
import {
  getWorkspaceUpgradePlan,
  upgradePersonalWorkspaceToTeam,
} from "~/modules/organization/workspace-upgrade.server";
import { linkWaitingSubscriptionsToWorkspace } from "~/modules/stripe-webhook/helpers.server";

import {
  action,
  loader,
} from "~/routes/_layout+/account-details.workspace.new";

// @vitest-environment node

// why: the workspace limit reads the user's tier from the database
vi.mock("~/utils/subscription.server", () => ({
  assertUserCanCreateMoreOrganizations: vi.fn(),
  premiumIsEnabled: true,
}));

// why: creating the workspace writes to the database and storage
vi.mock("~/modules/organization/service.server", () => ({
  createOrganization: vi.fn(),
}));

// why: the plan reads the user's workspaces and tier, and the conversion
// writes them; the plan is the input these tests vary
vi.mock("~/modules/organization/workspace-upgrade.server", () => ({
  getWorkspaceUpgradePlan: vi.fn(),
  upgradePersonalWorkspaceToTeam: vi.fn(),
}));

// why: the selected-workspace cookie needs the session secret
vi.mock("~/modules/organization/context.server", () => ({
  getSelectedOrganization: vi.fn(),
  setSelectedOrganizationIdCookie: vi.fn().mockResolvedValue("cookie"),
}));

// why: the helper reads and writes the user's Stripe subscriptions; whether
// it succeeds is the input these tests vary
vi.mock("~/modules/stripe-webhook/helpers.server", () => ({
  linkWaitingSubscriptionsToWorkspace: vi.fn(),
  adminUserUrl: (userId: string) =>
    `https://shelf.test/admin-dashboard/${userId}`,
  adminWorkspaceUrl: (organizationId: string) =>
    `https://shelf.test/admin-dashboard/org/${organizationId}`,
}));

// why: the link helpers update the Stripe subscription and the workspace
vi.mock("~/modules/audit/addon.server", () => ({
  linkAuditAddonToOrganization: vi.fn(),
}));
vi.mock("~/modules/barcode/addon.server", () => ({
  linkBarcodeAddonToOrganization: vi.fn(),
}));

// why: the user and customer reads reach the database and Stripe
vi.mock("~/modules/user/service.server", () => ({
  getUserByID: vi.fn().mockResolvedValue({ id: "user-1", customerId: "cus_1" }),
}));
vi.mock("~/utils/stripe.server", () => ({
  getOrCreateCustomerId: vi.fn().mockResolvedValue("cus_1"),
}));

// why: email, notifications and logging reach external services
vi.mock("~/emails/mail.server", () => ({ sendEmail: vi.fn() }));
vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));
vi.mock("~/utils/logger", () => ({ Logger: { error: vi.fn() } }));

const context = { getSession: () => ({ userId: "user-1" }) } as never;

/**
 * A workspace creation form post, optionally with creation-link params and
 * the starting-point choice.
 */
function createWorkspaceRequest(search = "", mode?: "convert" | "new") {
  const formData = new FormData();
  formData.set("name", "ZZ Test Team");
  formData.set("currency", "USD");
  formData.set("image", new File([], ""));
  if (mode) formData.set("mode", mode);
  return new Request(
    `http://localhost:3000/account-details/workspace/new${search}`,
    { method: "POST", body: formData }
  );
}

describe("new workspace action", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createOrganization).mockResolvedValue({ id: "org-new" } as never);
    vi.mocked(upgradePersonalWorkspaceToTeam).mockResolvedValue({
      id: "org-personal",
    } as never);
    vi.mocked(linkWaitingSubscriptionsToWorkspace).mockResolvedValue();
  });

  it("creates a new workspace when the form names no starting point", async () => {
    await action(
      createActionArgs({ request: createWorkspaceRequest(), context })
    );

    expect(createOrganization).toHaveBeenCalledWith({
      name: "ZZ Test Team",
      userId: "user-1",
      image: expect.any(File),
      currency: "USD",
    });
    expect(upgradePersonalWorkspaceToTeam).not.toHaveBeenCalled();
  });

  it("converts the Personal workspace and runs every later step on its id", async () => {
    const response = await action(
      createActionArgs({
        request: createWorkspaceRequest("?includesBarcodes=true", "convert"),
        context,
      })
    );

    expect(upgradePersonalWorkspaceToTeam).toHaveBeenCalledWith({
      name: "ZZ Test Team",
      userId: "user-1",
      image: expect.any(File),
      currency: "USD",
    });
    expect(createOrganization).not.toHaveBeenCalled();
    expect(linkWaitingSubscriptionsToWorkspace).toHaveBeenCalledWith({
      userId: "user-1",
      organizationId: "org-personal",
    });
    expect(linkBarcodeAddonToOrganization).toHaveBeenCalledWith({
      customerId: "cus_1",
      organizationId: "org-personal",
    });
    expect(setSelectedOrganizationIdCookie).toHaveBeenCalledWith(
      "org-personal"
    );
    expect((response as Response).status).toBe(302);
    expect((response as Response).headers.get("Location")).toBe(
      "/account-details/workspace/"
    );
  });

  it("hands the new workspace to the waiting-subscription helper", async () => {
    const response = await action(
      createActionArgs({ request: createWorkspaceRequest(), context })
    );

    expect(linkWaitingSubscriptionsToWorkspace).toHaveBeenCalledWith({
      userId: "user-1",
      organizationId: "org-new",
    });
    expect(linkAuditAddonToOrganization).not.toHaveBeenCalled();
    expect(linkBarcodeAddonToOrganization).not.toHaveBeenCalled();
    expect((response as Response).status).toBe(302);
  });

  it("keeps linking the add-ons the creation link asks for", async () => {
    await action(
      createActionArgs({
        request: createWorkspaceRequest("?includesBarcodes=true"),
        context,
      })
    );

    expect(linkBarcodeAddonToOrganization).toHaveBeenCalledWith({
      customerId: "cus_1",
      organizationId: "org-new",
    });
    expect(linkAuditAddonToOrganization).not.toHaveBeenCalled();
  });

  it("keeps linking what the creation link asks for when the lookup fails", async () => {
    vi.mocked(linkWaitingSubscriptionsToWorkspace).mockRejectedValue(
      new Error("Stripe unavailable")
    );

    await action(
      createActionArgs({
        request: createWorkspaceRequest("?includesAudits=true"),
        context,
      })
    );

    expect(linkAuditAddonToOrganization).toHaveBeenCalledWith({
      customerId: "cus_1",
      organizationId: "org-new",
    });
  });

  it("still creates the workspace when the lookup fails, and tells the admin", async () => {
    vi.mocked(linkWaitingSubscriptionsToWorkspace).mockRejectedValue(
      new Error("Stripe unavailable")
    );

    const response = await action(
      createActionArgs({ request: createWorkspaceRequest(), context })
    );

    expect((response as Response).status).toBe(302);
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: "ACTION REQUIRED: Subscription linking failed",
        text: expect.stringContaining(
          "https://shelf.test/admin-dashboard/user-1"
        ),
      })
    );
  });
});

describe("new workspace loader", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getSelectedOrganization).mockResolvedValue({
      organizationId: "org-current",
    } as never);
  });

  const load = () =>
    loader(
      createLoaderArgs({
        request: new Request(
          "http://localhost:3000/account-details/workspace/new"
        ),
        context,
      })
    );

  it("offers the conversion when the plan converts", async () => {
    vi.mocked(getWorkspaceUpgradePlan).mockResolvedValue({
      kind: "convert",
      personalWorkspaceId: "org-personal",
      assetCount: 12,
      currency: "EUR",
    });

    const data = await load();

    // The offer carries the Personal workspace's currency so the form starts
    // from it and keeping the workspace does not relabel its asset values.
    expect(data.upgradeOffer).toEqual({
      assetCount: 12,
      currency: "EUR",
      locksWhenPlanEnds: true,
    });
  });

  it("offers nothing when the plan is unavailable", async () => {
    vi.mocked(getWorkspaceUpgradePlan).mockResolvedValue({
      kind: "unavailable",
      reason: "personal-workspace-is-empty",
    });

    const data = await load();

    expect(data.upgradeOffer).toBeNull();
    expect(getWorkspaceUpgradePlan).toHaveBeenCalledWith("user-1");
  });
});
