/**
 * Tests for the workspace switch a link can ask for with `?orgId=`: which
 * requests ask for one, where the browser is sent, who is switched, and which
 * speculative loads are refused.
 *
 * @see {@link file://./workspace-switch.ts}
 */
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { getPath } from "hono/utils/url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "~/database/db.server";
import { validateSession } from "~/modules/auth/service.server";
import {
  getSelectedOrganizationIdCookie,
  setSelectedOrganizationIdCookie,
} from "~/modules/organization/context.server";
import { FLASH_NOTICE_COOKIE, readFlashNotice } from "~/utils/flash-notice";
import { protect } from "./middleware";
import { authSessionKey, SESSION_VALIDATED_KEY } from "./session";
import {
  isSpeculativeLoad,
  isTopLevelNavigation,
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

// why: protect() checks the session's refresh token in Postgres
vi.mock("~/modules/auth/service.server", () => ({
  validateSession: vi.fn(),
  refreshAccessToken: vi.fn(),
}));

// why: keep the expected failure out of the test output
vi.mock("~/utils/logger", () => ({
  Logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

/** The decision for a URL, with the path decoded the way Hono decodes it. */
const target = (url: string) =>
  workspaceSwitchTarget(new URL(url), getPath(new Request(url)));

describe("workspaceSwitchTarget", () => {
  it("keeps the full path and the rest of the query", () => {
    expect(
      target("https://app.test/bookings/b-1/activity?orgId=org-2&tab=notes")
    ).toMatchObject({
      organizationId: "org-2",
      location: "/bookings/b-1/activity?tab=notes",
      isDataRequest: false,
    });
  });

  it("drops the question mark when orgId was the only parameter", () => {
    expect(
      target("https://app.test/audits/a-1/overview?orgId=org-2")
    ).toMatchObject({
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
    ).toMatchObject({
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

  it("also returns the page with the workspace kept, for a data request to reload", () => {
    expect(
      target(
        "https://app.test/bookings/b-1.data?orgId=org-2&tab=notes&_routes=a%2Cb"
      )
    ).toEqual({
      organizationId: "org-2",
      location: "/bookings/b-1?tab=notes",
      locationWithWorkspace: "/bookings/b-1?orgId=org-2&tab=notes",
      isDataRequest: true,
    });
  });

  it.each([
    "https://app.test/%61pi/mobile/bookings?orgId=org-2",
    "https://app.test/%41PI/mobile/bookings?orgId=org-2",
    "https://app.test/ap%69?orgId=org-2",
    "https://app.test/%5F%5Fmanifest?orgId=org-2",
    "https://app.test/%5F_x?orgId=org-2",
  ])("leaves a percent-encoded API or framework route alone: %s", (url) => {
    expect(target(url)).toBeNull();
  });

  it("reads a percent-encoded data suffix as a data request, and leaves it alone", () => {
    expect(
      target("https://app.test/bookings/b-1.dat%61?orgId=org-2")
    ).toBeNull();
  });

  it("leaves a data suffix in other letter case alone, as React Router does", () => {
    expect(target("https://app.test/bookings/b-1.DATA?orgId=org-2")).toBeNull();
  });

  it.each([
    "https://app.test/%2F%2Fevil.example/path?orgId=org-2",
    "https://app.test/%5Cevil.example/path?orgId=org-2",
    "https://app.test//evil.example/path.data?orgId=org-2",
  ])("keeps both locations on this origin: %s", (url) => {
    const found = target(url);
    for (const location of [
      found?.location ?? "",
      found?.locationWithWorkspace ?? "",
    ]) {
      expect(location.startsWith("/")).toBe(true);
      expect(location.startsWith("//")).toBe(false);
      expect(new URL(location, "https://app.test").origin).toBe(
        "https://app.test"
      );
    }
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

describe("isSpeculativeLoad", () => {
  it.each([
    ["a prefetch", { "Sec-Purpose": "prefetch" }],
    ["a prerender", { "Sec-Purpose": "prefetch;prerender" }],
    ["a prefetch from a browser without Sec-Purpose", { Purpose: "prefetch" }],
    ["a Firefox prefetch", { "X-Moz": "prefetch" }],
  ])("recognises %s", (_what, init) => {
    expect(isSpeculativeLoad(new Headers(init))).toBe(true);
  });

  it("is false for a request that names no purpose", () => {
    expect(
      isSpeculativeLoad(
        new Headers({
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Dest": "document",
        })
      )
    ).toBe(false);
  });
});

describe("isTopLevelNavigation", () => {
  const headers = (init: Record<string, string>) => new Headers(init);

  it("accepts a document navigation", () => {
    expect(
      isTopLevelNavigation(
        headers({ "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" })
      )
    ).toBe(true);
  });

  it.each([
    ["an image", { "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "image" }],
    ["a fetch", { "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" }],
    ["a prefetch", { "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "empty" }],
    ["an iframe", { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "iframe" }],
    ["a navigation with no destination", { "Sec-Fetch-Mode": "navigate" }],
  ])("refuses %s", (_what, init) => {
    expect(isTopLevelNavigation(headers(init))).toBe(false);
  });

  it("counts a page load without fetch metadata as a navigation", () => {
    expect(
      isTopLevelNavigation(
        headers({
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        })
      )
    ).toBe(true);
  });

  it.each([
    ["an image", { Accept: "image/avif,image/webp,image/*,*/*;q=0.8" }],
    ["a stylesheet", { Accept: "text/css,*/*;q=0.1" }],
    ["a request with no Accept header", {}],
  ])(
    "does not count %s without fetch metadata as a navigation",
    (_label, init) => {
      expect(isTopLevelNavigation(headers(init))).toBe(false);
    }
  );

  it.each([
    ["a prefetch", { "Sec-Purpose": "prefetch" }],
    ["a prerender", { "Sec-Purpose": "prefetch;prerender" }],
    ["a prefetch from a browser without Sec-Purpose", { Purpose: "prefetch" }],
    ["a Firefox prefetch", { "X-Moz": "prefetch" }],
  ])("refuses %s that looks like a document navigation", (_what, init) => {
    expect(
      isTopLevelNavigation(
        headers({
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Dest": "document",
          ...init,
        })
      )
    ).toBe(false);
  });

  it("refuses a speculative load from a browser that sends no fetch metadata", () => {
    expect(isTopLevelNavigation(headers({ Purpose: "prefetch" }))).toBe(false);
  });
});

/** Headers a browser sends when a person opens a page. */
const NAVIGATION = {
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Site": "none",
};

/** Headers of React Router's own data fetch and of a hover prefetch. */
const DATA_FETCH = { "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" };

/**
 * The membership lookup's answer: a team workspace of a person who signs in
 * with a password, unless overridden.
 */
const membership = ({
  name = "ZZ Test Workspace",
  type = "TEAM",
  sso = false,
}: { name?: string; type?: "TEAM" | "PERSONAL"; sso?: boolean } = {}) =>
  ({ organization: { name, type }, user: { sso } }) as never;

/**
 * Stands in for `protect` having checked the session, which is what lets the
 * switch act. The real order is exercised under "behind protect" below.
 */
const sessionValidated = createMiddleware(async (c, next) => {
  c.set(SESSION_VALIDATED_KEY, true);
  await next();
});

describe("switchWorkspaceFromLink", () => {
  const app = new Hono();
  app.use("*", sessionValidated);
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
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(membership());
  });

  it("switches a member and redirects to the same page", async () => {
    const response = await app.request(
      "/bookings/b-1/activity?orgId=org-2&tab=notes",
      { headers: NAVIGATION }
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/bookings/b-1/activity?tab=notes"
    );
    expect(response.headers.getSetCookie()).toContain(SET_COOKIE);
    expect(setSelectedOrganizationIdCookie).toHaveBeenCalledWith("org-2");
    expect(db.userOrganization.findFirst).toHaveBeenCalledWith({
      where: { userId: "user-1", organizationId: "org-2" },
      select: {
        organization: { select: { name: true, type: true } },
        user: { select: { sso: true } },
      },
    });
  });

  /** The flash notice cookie in a response, as `name=value`, or undefined. */
  const noticeCookieIn = (response: Response) =>
    response.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith(`${FLASH_NOTICE_COOKIE}=`));

  it("leaves a notice naming the workspace for the page the person lands on", async () => {
    const response = await app.request("/bookings/b-1?orgId=org-2", {
      headers: NAVIGATION,
    });

    const cookie = noticeCookieIn(response) ?? "";
    expect(cookie).toContain("Path=/");
    // It waits as long as the workspace cookie it describes: one year.
    expect(cookie).toContain(`Max-Age=${60 * 60 * 24 * 365}`);
    expect(readFlashNotice(cookie.split(";")[0])).toEqual({
      title: "Workspace switched",
      message: "You are now in ZZ Test Workspace.",
      userId: "user-1",
      organizationId: "org-2",
    });
    // The workspace cookie is still set beside it.
    expect(response.headers.getSetCookie()).toContain(SET_COOKIE);
  });

  it("shortens a long workspace name so the notice cookie stays small", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      membership({ name: "ZZ ".repeat(2000) })
    );

    const response = await app.request("/bookings/b-1?orgId=org-2", {
      headers: NAVIGATION,
    });

    const cookie = noticeCookieIn(response) ?? "";
    expect(cookie.length).toBeLessThan(400);
    const notice = readFlashNotice(cookie.split(";")[0]);
    expect(notice?.message).toMatch(/^You are now in (ZZ ?)+\.\.\.\.$/);
  });

  it("keeps the notice through the redirects a page makes before it renders", async () => {
    // A list that restores its saved filters and a record that opens its
    // default tab both redirect once more. The server never reads the notice,
    // so whatever page finally renders still finds it.
    const chain = new Hono();
    chain.use("*", sessionValidated);
    chain.use("*", switchWorkspaceFromLink());
    chain.get("/assets", (c) =>
      c.req.query("per_page")
        ? c.text("page")
        : c.redirect("/assets?per_page=20")
    );

    /** A browser's cookie jar: name to value, updated by each response. */
    const jar = new Map<string, string>();
    const remember = (response: Response) => {
      for (const header of response.headers.getSetCookie()) {
        const [pair, ...attributes] = header.split("; ");
        const [name] = pair.split("=");
        const expired = attributes.some((a) => /^Max-Age=0$/i.test(a));
        if (expired) jar.delete(name);
        else jar.set(name, pair);
      }
    };

    let url = "/assets?orgId=org-2";
    let response = await chain.request(url, { headers: NAVIGATION });
    for (let hops = 0; response.status === 302 && hops < 5; hops += 1) {
      remember(response);
      // The next request is in the new workspace.
      vi.mocked(getSelectedOrganizationIdCookie).mockResolvedValue("org-2");
      url = response.headers.get("Location") ?? "";
      response = await chain.request(url, {
        headers: { ...NAVIGATION, Cookie: [...jar.values()].join("; ") },
      });
    }

    expect(url).toBe("/assets?per_page=20");
    expect(await response.text()).toBe("page");
    expect(readFlashNotice([...jar.values()].join("; "))).toEqual({
      title: "Workspace switched",
      message: "You are now in ZZ Test Workspace.",
      userId: "user-1",
      organizationId: "org-2",
    });
  });

  it.each([
    [
      "the workspace is already selected",
      "/bookings/b-1?orgId=org-2",
      NAVIGATION,
      () =>
        vi.mocked(getSelectedOrganizationIdCookie).mockResolvedValue("org-2"),
    ],
    [
      "the person is not a member",
      "/bookings/b-1?orgId=org-of-others",
      NAVIGATION,
      () => vi.mocked(db.userOrganization.findFirst).mockResolvedValue(null),
    ],
    [
      "the request is a data request",
      "/bookings/b-1.data?orgId=org-2",
      DATA_FETCH,
      () => undefined,
    ],
    [
      "the request is an image",
      "/bookings/b-1?orgId=org-2",
      { "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "image" },
      () => undefined,
    ],
  ])("leaves no notice when %s", async (_case, url, headers, arrange) => {
    arrange();

    const response = await app.request(url, { headers });

    expect(noticeCookieIn(response)).toBeUndefined();
    expect(setSelectedOrganizationIdCookie).not.toHaveBeenCalled();
  });

  it("switches for a navigation that says it is one", async () => {
    const response = await app.request("/bookings/b-1?orgId=org-2", {
      headers: NAVIGATION,
    });

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/bookings/b-1");
    expect(response.headers.getSetCookie()).toContain(SET_COOKIE);
  });

  it.each([
    ["with fetch metadata", DATA_FETCH],
    ["from a browser that sends none", {}],
  ])(
    "never switches for a single-fetch request (%s): it asks for a document reload of the same link",
    async (_case, headers) => {
      const response = await app.request(
        "/bookings/b-1.data?orgId=org-2&tab=notes&_routes=routes%2Fx",
        { headers }
      );

      expect(response.status).toBe(204);
      expect(response.headers.get("X-Remix-Redirect")).toBe(
        "/bookings/b-1?orgId=org-2&tab=notes"
      );
      expect(response.headers.get("X-Remix-Reload-Document")).toBe("true");
      expect(response.headers.get("Set-Cookie")).toBeNull();
      expect(setSelectedOrganizationIdCookie).not.toHaveBeenCalled();
    }
  );

  it("the reload a data request asks for is a navigation that switches, then stops", async () => {
    const data = await app.request("/bookings/b-1.data?orgId=org-2&tab=notes", {
      headers: DATA_FETCH,
    });
    const reload = data.headers.get("X-Remix-Redirect") ?? "";

    const navigation = await app.request(reload, { headers: NAVIGATION });
    expect(navigation.status).toBe(302);
    expect(navigation.headers.getSetCookie()).toContain(SET_COOKIE);
    expect(navigation.headers.get("Location")).toBe("/bookings/b-1?tab=notes");

    vi.mocked(getSelectedOrganizationIdCookie).mockResolvedValue("org-2");
    const page = await app.request(navigation.headers.get("Location") ?? "", {
      headers: NAVIGATION,
    });
    expect(page.status).toBe(200);
  });

  it.each([
    ["an image", { "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "image" }],
    ["a fetch of the page", DATA_FETCH],
    ["an iframe", { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "iframe" }],
  ])("does not switch for %s naming the page", async (_what, headers) => {
    const response = await app.request("/bookings/b-1?orgId=org-2", {
      headers,
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("page");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(setSelectedOrganizationIdCookie).not.toHaveBeenCalled();
    expect(db.userOrganization.findFirst).not.toHaveBeenCalled();
  });

  /** Headers a browser marks a prefetch or a prerender with. */
  const SPECULATIVE: [string, Record<string, string>][] = [
    ["Sec-Purpose: prefetch", { "Sec-Purpose": "prefetch" }],
    [
      "Sec-Purpose: prefetch;prerender",
      { "Sec-Purpose": "prefetch;prerender" },
    ],
    ["Purpose: prefetch", { Purpose: "prefetch" }],
  ];

  it.each(SPECULATIVE)(
    "refuses a speculative load of a link to another workspace (%s)",
    async (_what, purpose) => {
      const response = await app.request("/bookings/b-1?orgId=org-2", {
        headers: { ...NAVIGATION, ...purpose },
      });

      // Not the page, which the browser would show in place of the navigation
      // that switches, and not a switch either: nobody has opened it yet.
      expect(response.status).toBe(503);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.text()).toBe("");
      expect(response.headers.get("Location")).toBeNull();
      expect(response.headers.get("Set-Cookie")).toBeNull();
      expect(noticeCookieIn(response)).toBeUndefined();
      expect(setSelectedOrganizationIdCookie).not.toHaveBeenCalled();
      expect(db.userOrganization.findFirst).not.toHaveBeenCalled();

      // The same link, opened by the person, still switches.
      const opened = await app.request("/bookings/b-1?orgId=org-2", {
        headers: NAVIGATION,
      });
      expect(opened.status).toBe(302);
      expect(opened.headers.get("Location")).toBe("/bookings/b-1");
      expect(opened.headers.getSetCookie()).toContain(SET_COOKIE);
      expect(noticeCookieIn(opened)).toBeDefined();
    }
  );

  it.each(SPECULATIVE)(
    "serves a speculative load of a page without orgId (%s)",
    async (_what, purpose) => {
      const response = await app.request("/bookings/b-1?tab=notes", {
        headers: { ...NAVIGATION, ...purpose },
      });

      expect(response.status).toBe(200);
      expect(await response.text()).toBe("page");
      expect(response.headers.get("Set-Cookie")).toBeNull();
      expect(getSelectedOrganizationIdCookie).not.toHaveBeenCalled();
      expect(db.userOrganization.findFirst).not.toHaveBeenCalled();
    }
  );

  it("sends a speculative load to the clean URL when the workspace is already selected", async () => {
    vi.mocked(getSelectedOrganizationIdCookie).mockResolvedValue("org-2");

    const response = await app.request("/bookings/b-1?orgId=org-2&tab=notes", {
      headers: { ...NAVIGATION, "Sec-Purpose": "prefetch;prerender" },
    });

    // Nothing to switch, so the page may be loaded ahead of time: the
    // redirect writes nothing and leads to a page without `orgId`.
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/bookings/b-1?tab=notes");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(db.userOrganization.findFirst).not.toHaveBeenCalled();
  });

  it("serves a speculative load of a link to a signed-out visitor", async () => {
    session.get.mockReturnValue(undefined);

    const response = await app.request("/qr/abc?orgId=org-2", {
      headers: { ...NAVIGATION, "Sec-Purpose": "prefetch" },
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("page");
  });

  it("leaves a percent-encoded API path alone", async () => {
    const response = await app.request("/%61pi/mobile/bookings?orgId=org-2", {
      headers: NAVIGATION,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(db.userOrganization.findFirst).not.toHaveBeenCalled();
  });

  it("leaves the workspace alone for someone who is not a member of the named one", async () => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(null);

    const response = await app.request("/bookings/b-1?orgId=org-of-others");

    expect(response.status).toBe(200);
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(setSelectedOrganizationIdCookie).not.toHaveBeenCalled();
  });

  it.each([
    ["page navigation", "/assets?orgId=org-personal", NAVIGATION],
    ["single-fetch request", "/assets.data?orgId=org-personal", DATA_FETCH],
  ])(
    "leaves an SSO user in their workspace on a %s naming their personal one",
    async (_case, url, headers) => {
      // SSO users keep their personal workspace membership, but the workspace
      // context never lets them have it selected.
      vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
        membership({ type: "PERSONAL", sso: true })
      );

      const response = await app.request(url, { headers });

      expect(response.status).toBe(200);
      expect(response.headers.get("Set-Cookie")).toBeNull();
      expect(setSelectedOrganizationIdCookie).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["an SSO user's team workspace", { type: "TEAM" as const, sso: true }],
    [
      "the personal workspace of someone who signs in with a password",
      { type: "PERSONAL" as const, sso: false },
    ],
  ])("still switches to %s", async (_case, overrides) => {
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(
      membership(overrides)
    );

    const response = await app.request("/assets?orgId=org-2", {
      headers: NAVIGATION,
    });

    expect(response.status).toBe(302);
    expect(response.headers.getSetCookie()).toContain(SET_COOKIE);
  });

  it("sends a member who already has the workspace selected to the clean URL", async () => {
    vi.mocked(getSelectedOrganizationIdCookie).mockResolvedValue("org-2");

    const response = await app.request("/bookings/b-1?orgId=org-2&tab=notes", {
      headers: NAVIGATION,
    });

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
    failing.use("*", sessionValidated);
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

describe("switchWorkspaceFromLink behind protect", () => {
  const app = new Hono();
  app.use(
    "*",
    protect({ onFailRedirectTo: "/login", publicPaths: ["/qr/:qrId"] })
  );
  app.use("*", switchWorkspaceFromLink());
  app.all("*", (c) => c.text("page"));

  const SET_COOKIE = "selected-organization-id=signed-org-2; Path=/";

  beforeEach(() => {
    vi.clearAllMocks();
    session.get.mockImplementation((key: string) =>
      key === authSessionKey
        ? { userId: "user-1", refreshToken: "refresh-1" }
        : undefined
    );
    vi.mocked(getSelectedOrganizationIdCookie).mockResolvedValue("org-1");
    vi.mocked(setSelectedOrganizationIdCookie).mockResolvedValue(SET_COOKIE);
    vi.mocked(db.userOrganization.findFirst).mockResolvedValue(membership());
  });

  it("switches on a private page once protect has validated the session", async () => {
    vi.mocked(validateSession).mockResolvedValue(true);

    const response = await app.request("/assets?orgId=org-2", {
      headers: NAVIGATION,
    });

    expect(response.status).toBe(302);
    expect(response.headers.getSetCookie()).toContain(SET_COOKIE);
  });

  it("writes no cookie on a public page, where the session was not validated", async () => {
    // The session cookie is present, but protect lets a public page through
    // without asking the auth server whether that session is still live.
    vi.mocked(validateSession).mockResolvedValue(false);

    const response = await app.request("/qr/abc?orgId=org-2", {
      headers: NAVIGATION,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(validateSession).not.toHaveBeenCalled();
    expect(db.userOrganization.findFirst).not.toHaveBeenCalled();
    expect(setSelectedOrganizationIdCookie).not.toHaveBeenCalled();
  });
});
