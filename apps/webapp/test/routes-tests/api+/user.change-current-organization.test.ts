/**
 * The workspace picker: a member may select any workspace the workspace
 * context would keep selected, and never an SSO user's personal one.
 *
 * @see {@link file://./../../../app/routes/api+/user.change-current-organization.ts}
 * @see {@link file://./../../../app/modules/organization/selectable-workspace.ts}
 */
// @vitest-environment node
import type { ActionFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "~/database/db.server";
import { setSelectedOrganizationIdCookie } from "~/modules/organization/context.server";
import { action } from "~/routes/api+/user.change-current-organization";

// why: the action reads the membership and writes the last selected workspace;
// no database in a route test
vi.mock("~/database/db.server", () => ({
  db: {
    userOrganization: { findUnique: vi.fn() },
    $executeRaw: vi.fn(),
  },
}));

// why: the selected-workspace cookie is signed with the session secret, and
// the module also loads the organization service and its database client
vi.mock("~/modules/organization/context.server", () => ({
  setSelectedOrganizationIdCookie: vi.fn(),
}));

// why: keep the expected refusal out of the test output
vi.mock("~/utils/logger", () => ({
  Logger: {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    handledClientError: vi.fn(),
  },
}));

const SET_COOKIE = "selected-organization-id=signed-org-2; Path=/";

/** The membership lookup's answer for the posted workspace. */
const membership = (type: "TEAM" | "PERSONAL", sso: boolean) =>
  ({ id: "uo-1", organization: { type }, user: { sso } }) as never;

/** Posts a workspace choice to the picker. */
function pick(organizationId: string) {
  const body = new FormData();
  body.set("organizationId", organizationId);
  body.set("redirectTo", "/assets");
  return action({
    context: {
      getSession: () => ({ userId: "user-1" }),
    } as unknown as ActionFunctionArgs["context"],
    request: new Request(
      "http://localhost/api/user/change-current-organization",
      {
        method: "POST",
        body,
      }
    ),
    params: {},
  } as ActionFunctionArgs);
}

describe("user.change-current-organization action", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(setSelectedOrganizationIdCookie).mockResolvedValue(SET_COOKIE);
  });

  it("refuses an SSO user's personal workspace and selects nothing", async () => {
    vi.mocked(db.userOrganization.findUnique).mockResolvedValue(
      membership("PERSONAL", true)
    );

    const response = (await pick("org-personal")) as unknown as {
      init: ResponseInit | null;
    };

    expect(response.init?.status).toBe(403);
    expect(setSelectedOrganizationIdCookie).not.toHaveBeenCalled();
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it.each([
    ["an SSO user's team workspace", "TEAM", true],
    ["a password user's personal workspace", "PERSONAL", false],
  ] as const)("selects %s", async (_case, type, sso) => {
    vi.mocked(db.userOrganization.findUnique).mockResolvedValue(
      membership(type, sso)
    );

    const response = (await pick("org-2")) as Response;

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/assets");
    expect(response.headers.get("Set-Cookie")).toContain(
      "selected-organization-id="
    );
    expect(setSelectedOrganizationIdCookie).toHaveBeenCalledWith("org-2");
  });
});
