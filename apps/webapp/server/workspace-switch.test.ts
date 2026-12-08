/**
 * Tests for the workspace switch a link can ask for with `?orgId=`: which
 * requests ask for one, where the browser is sent, and who is switched.
 *
 * @see {@link file://./workspace-switch.ts}
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "~/database/db.server";
import {
  getSelectedOrganizationIdCookie,
  setSelectedOrganizationIdCookie,
} from "~/modules/organization/context.server";
import { authSessionKey } from "./session";
import {
  switchWorkspaceFromLink,
  workspaceSwitchTarget,
} from "./workspace-switch";

// @vitest-environment node

// why: the session lives in a signed cookie managed by remix-hono; each case
// supplies the session state directly
const session = { get: vi.fn() };
vi.mock("remix-hono/session", () => ({ getSession: () => session }));

// why: the membership lookup is a database query
vi.mock("~/database/db.server", () => ({
  db: { userOrganization: { findFirst: vi.fn() } },
}));

// why: the selected-workspace cookie is signed with the session secret, and
// the module also loads the organization service and its database client
vi.mock("~/modules/organization/context.server", () => ({
  getSelectedOrganizationIdCookie: vi.fn(),
  setSelectedOrganizationIdCookie: vi.fn(),
}));

// why: keep the expected failure out of the test output
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const target = (url: string) => workspaceSwitchTarget(new URL(url));

describe("workspaceSwitchTarget", () => {
  it("keeps the full path and the rest of the query", () => {
    expect(
      target("https://app.test/bookings/b-1/activity?orgId=org-2&tab=notes")
    ).toEqual({
      organizationId: "org-2",
      location: "/bookings/b-1/activity?tab=notes",
      isDataRequest: false,
    });
  });

  it("drops the question mark when orgId was the only parameter", () => {
    expect(target("https://app.test/audits/a-1/overview?orgId=org-2")).toEqual({
      organizationId: "org-2",
      location: "/audits/a-1/overview",
      isDataRequest: false,
    });
  });

  it("sends a single-fetch request to the page, not to its data URL", () => {
    expect(
      target(
        "https://app.test/bookings/b-1.data?orgId=org-2&_routes=routes%2F_layout&page=2"
      )
    ).toEqual({
      organizationId: "org-2",
      location: "/bookings/b-1?page=2",
      isDataRequest: true,
    });
    expect(target("https://app.test/_root.data?orgId=org-2")?.location).toBe(
      "/"
    );
  });

  it("asks for nothing without a usable orgId", () => {
    expect(target("https://app.test/bookings/b-1")).toBeNull();
    expect(target("https://app.test/bookings/b-1?orgId=")).toBeNull();
    expect(
      target("https://app.test/bookings/b-1?orgId=not%20an%20id")
    ).toBeNull();
  });

  it.each([
    "https://app.test/api/mobile/bookings?orgId=org-2",
    "https://app.test/API/Mobile/bookings?orgId=org-2",
    "https://app.test/api/bookings/b-1/assets-sidebar?orgId=org-2",
    "https://app.test/__manifest?orgId=org-2",
  ])("leaves API and framework routes alone: %s", (url) => {
    expect(target(url)).toBeNull();
  });

  it.each([
    "https://app.test//evil.example/path?orgId=org-2",
    "https://app.test/\\evil.example/path?orgId=org-2",
    "https://app.test///evil.example?orgId=org-2",
  ])("never returns a location that names another host: %s", (url) => {
    const location = target(url)?.location ?? "";

    expect(location.startsWith("/")).toBe(true);
    expect(location.startsWith("//")).toBe(false);
    expect(new URL(location, "https://app.test").origin).toBe(
      "https://app.test"
    );
  });
});

describe("switchWorkspaceFromLink", () => {
  const app = new Hono();
  app.use("*", switchWorkspaceFromLink());
  app.all("*", (c) => c.text("page"));

  const SET_COOKIE = "selected-organization-id=signed-org-2; Path=/";

  beforeEach(() => {
    vi.clearAllMocks();
    session.get.mockImplementation((key: string) =>
      key === authSessionKey ? { userId: "user-1" } : undefined
    );
    vi.mocked(getSelectedOrganizationIdCookie).mockResolvedValue("org-1");
    vi.mocked(setSelectedOrganizationIdCookie).mockResolvedValue(SET_COOKIE);
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue({
      id: "membership",
    } as never);
  });

  it("switches a member and redirects to the same page", async () => {
    const response = await app.request(
      "/bookings/b-1/activity?orgId=org-2&tab=notes"
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/bookings/b-1/activity?tab=notes"
    );
    expect(response.headers.get("Set-Cookie")).toBe(SET_COOKIE);
    expect(setSelectedOrganizationIdCookie).toHaveBeenCalledWith("org-2");
    expect(db.userOrganization.findFirst).toHaveBeenCalledWith({
      where: { userId: "user-1", organizationId: "org-2" },
      select: { id: true },
    });
  });

  it("answers a single-fetch request with the redirect React Router reads", async () => {
    const response = await app.request("/bookings/b-1.data?orgId=org-2");

    expect(response.status).toBe(204);
    expect(response.headers.get("X-Remix-Redirect")).toBe("/bookings/b-1");
    expect(response.headers.get("X-Remix-Reload-Document")).toBe("true");
    expect(response.headers.get("Set-Cookie")).toBe(SET_COOKIE);
  });

  it("leaves the workspace alone for someone who is not a member of the named one", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(null);

    const response = await app.request("/bookings/b-1?orgId=org-of-others");

    expect(response.status).toBe(200);
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(setSelectedOrganizationIdCookie).not.toHaveBeenCalled();
  });

  it("sends a member who already has the workspace selected to the clean URL", async () => {
    vi.mocked(getSelectedOrganizationIdCookie).mockResolvedValue("org-2");

    const response = await app.request("/bookings/b-1?orgId=org-2&tab=notes");

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/bookings/b-1?tab=notes");
    // Nothing changes, so no cookie is written and nothing is looked up.
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(setSelectedOrganizationIdCookie).not.toHaveBeenCalled();
    expect(db.userOrganization.findFirst).not.toHaveBeenCalled();
  });

  it("does the same for a single-fetch request, without a document reload", async () => {
    vi.mocked(getSelectedOrganizationIdCookie).mockResolvedValue("org-2");

    const response = await app.request("/bookings/b-1.data?orgId=org-2");

    expect(response.status).toBe(204);
    expect(response.headers.get("X-Remix-Redirect")).toBe("/bookings/b-1");
    expect(response.headers.get("X-Remix-Reload-Document")).toBeNull();
    expect(response.headers.get("Set-Cookie")).toBeNull();
  });

  it.each([
    ["a switch", "org-1"],
    ["an already selected workspace", "org-2"],
  ])(
    "does not loop: the redirect after %s is served",
    async (_case, selected) => {
      vi.mocked(getSelectedOrganizationIdCookie).mockResolvedValue(selected);

      const first = await app.request("/bookings/b-1?orgId=org-2&tab=notes");
      const location = first.headers.get("Location") ?? "";
      expect(location).not.toContain("orgId");

      const second = await app.request(location);
      expect(second.status).toBe(200);
      expect(await second.text()).toBe("page");
    }
  );

  it("calls the page once when the person is not a member and the page fails", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(null);
    const handler = vi.fn(() => {
      throw new Error("page failed");
    });
    const failing = new Hono();
    failing.use("*", switchWorkspaceFromLink());
    failing.all("*", handler);

    const response = await failing.request("/bookings/b-1?orgId=org-of-others");

    expect(response.status).toBe(500);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("does nothing for a signed-out request", async () => {
    session.get.mockReturnValue(undefined);

    const response = await app.request("/qr/abc?orgId=org-2");

    expect(response.status).toBe(200);
    expect(db.userOrganization.findFirst).not.toHaveBeenCalled();
  });

  it("does nothing for a request that is not a GET", async () => {
    const response = await app.request("/bookings/b-1?orgId=org-2", {
      method: "POST",
    });

    expect(response.status).toBe(200);
    expect(db.userOrganization.findFirst).not.toHaveBeenCalled();
  });

  it("serves the page in the current workspace when the lookup fails", async () => {
    vi.mocked(db.userOrganization.findFirst).mockRejectedValue(
      new Error("connection lost")
    );

    const response = await app.request("/bookings/b-1?orgId=org-2");

    expect(response.status).toBe(200);
    expect(response.headers.get("Set-Cookie")).toBeNull();
  });
});
