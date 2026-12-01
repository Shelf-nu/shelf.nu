// @vitest-environment node
/**
 * Problem reports list: who gets in.
 *
 * The loader hands out report text and the action changes a report's status,
 * so both must be closed to the roles that are not emailed about reports.
 * Each case runs the real `requirePermission` against the real permission
 * matrix as a member holding one role; only the membership lookup and the
 * reads and writes behind the gate are replaced.
 *
 * @see {@link file://../../../app/routes/_layout+/problem-reports._index.tsx}
 */
import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActionArgs, createLoaderArgs } from "@mocks/remix";

const mocks = vi.hoisted(() => ({
  getSelectedOrganization: vi.fn(),
  getPaginatedProblemReports: vi.fn(),
  changeProblemReportStatus: vi.fn(),
}));

// why: importing the route reaches `db.server`, which connects at module
// scope; nothing behind the gate touches it here
vi.mock("~/database/db.server", () => ({ db: {} }));

// why: the membership comes from the database and the workspace cookie; each
// case decides which role the member holds
vi.mock("~/modules/organization/context.server", () => ({
  getSelectedOrganization: mocks.getSelectedOrganization,
}));

// why: the read is pinned in `list.server.test.ts`; here the question is
// whether the loader reaches it at all
vi.mock("~/modules/problem-report/list.server", () => ({
  getPaginatedProblemReports: mocks.getPaginatedProblemReports,
}));

// why: the write is pinned in `resolution.server.test.ts`; here the question
// is whether the action reaches it, and with what
vi.mock("~/modules/problem-report/resolution.server", () => ({
  changeProblemReportStatus: mocks.changeProblemReportStatus,
}));

// why: `requirePermission` tags the Sentry scope; no reporting is under test
vi.mock("@sentry/react-router", () => ({
  setUser: vi.fn(),
  setTag: vi.fn(),
  captureException: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { action, loader } from "~/routes/_layout+/problem-reports._index";
import { ShelfError } from "~/utils/error";

const MAY = [
  OrganizationRoles.OWNER,
  OrganizationRoles.ADMIN,
  OrganizationRoles.MANAGER,
];
const MAY_NOT = [OrganizationRoles.SELF_SERVICE, OrganizationRoles.BASE];

const context = { getSession: () => ({ userId: "user-1" }) } as never;

function signInAs(role: OrganizationRoles) {
  mocks.getSelectedOrganization.mockResolvedValue({
    organizationId: "org-1",
    organizations: [],
    userOrganizations: [{ organization: { id: "org-1" }, roles: [role] }],
    currentOrganization: { id: "org-1", managersCanEditAssets: false },
  });
}

function load(query = "") {
  return loader(
    createLoaderArgs({
      context,
      params: {},
      request: new Request(`http://localhost/problem-reports${query}`),
    })
  );
}

/**
 * why: a `URLSearchParams` body rather than `FormData`, which happy-dom can
 * alter on the `Request` round-trip.
 */
function submit(fields: Record<string, string>) {
  return action(
    createActionArgs({
      context,
      params: {},
      request: new Request("http://localhost/problem-reports", {
        method: "POST",
        body: new URLSearchParams(fields),
      }),
    })
  );
}

/** The status and body of what an action returned. */
function answerOf(result: unknown) {
  const { data, init } = result as {
    data: { changed?: boolean; error?: { message: string } | null };
    init?: { status?: number } | null;
  };
  return { status: init?.status ?? 200, body: data ?? result };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getPaginatedProblemReports.mockResolvedValue({
    reports: [{ id: "report-1", content: "The lens is cracked" }],
    totalReports: 1,
    page: 1,
    perPage: 20,
    totalPages: 1,
    search: null,
    status: "open",
    cookie: { perPage: 50 },
  });
  mocks.changeProblemReportStatus.mockResolvedValue({ changed: true });
});

describe("problem reports loader", () => {
  it.each(MAY)("lists the workspace's reports for %s", async (role) => {
    signInAs(role);

    const { data: result, init } = (await load()) as unknown as {
      data: { items: { id: string }[]; totalItems: number; status: string };
      init: { headers: [string, string][] };
    };

    expect(result.items).toEqual([
      { id: "report-1", content: "The lens is cracked" },
    ]);
    expect(result.totalItems).toBe(1);
    expect(result.status).toBe("open");
    expect(mocks.getPaginatedProblemReports).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: "org-1" })
    );
    // The page size the member chose goes back as their list preference.
    const [[name, value]] = init.headers;
    expect(name).toBe("Set-Cookie");
    expect(value).toContain("user-prefs=");
  });

  it.each(MAY_NOT)("answers 403 to %s and reads no report", async (role) => {
    signInAs(role);

    const thrown = (await load().catch((cause) => cause)) as {
      init?: { status?: number };
      data?: unknown;
    };

    expect(thrown.init?.status).toBe(403);
    expect(JSON.stringify(thrown.data)).not.toContain("lens");
    expect(mocks.getPaginatedProblemReports).not.toHaveBeenCalled();
  });
});

describe("problem reports action", () => {
  it.each(MAY)("lets %s resolve and reopen a report", async (role) => {
    signInAs(role);

    const resolved = answerOf(
      await submit({ reportId: "report-1", intent: "resolve" })
    );
    const reopened = answerOf(
      await submit({ reportId: "report-1", intent: "reopen" })
    );

    expect(resolved.status).toBe(200);
    expect(reopened.status).toBe(200);
    expect(
      mocks.changeProblemReportStatus.mock.calls.map(([args]) => args)
    ).toEqual([
      {
        reportId: "report-1",
        organizationId: "org-1",
        userId: "user-1",
        change: "resolve",
      },
      {
        reportId: "report-1",
        organizationId: "org-1",
        userId: "user-1",
        change: "reopen",
      },
    ]);
  });

  it.each(MAY_NOT)("answers 403 to %s and changes nothing", async (role) => {
    signInAs(role);

    const answer = answerOf(
      await submit({ reportId: "report-1", intent: "resolve" })
    );

    expect(answer.status).toBe(403);
    expect(mocks.changeProblemReportStatus).not.toHaveBeenCalled();
  });

  it("says so when the report was already in that state", async () => {
    signInAs(OrganizationRoles.MANAGER);
    mocks.changeProblemReportStatus.mockResolvedValue({ changed: false });

    const answer = answerOf(
      await submit({ reportId: "report-1", intent: "resolve" })
    );

    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ changed: false, error: null });
  });

  it.each([
    { intent: "resolve" },
    { reportId: "report-1" },
    { reportId: "report-1", intent: "delete" },
  ])("refuses the malformed request %j", async (fields) => {
    signInAs(OrganizationRoles.OWNER);

    const answer = answerOf(await submit(fields as Record<string, string>));

    expect(answer.status).toBe(400);
    expect(mocks.changeProblemReportStatus).not.toHaveBeenCalled();
  });

  it("passes the service's refusal on with its status and message", async () => {
    signInAs(OrganizationRoles.ADMIN);
    mocks.changeProblemReportStatus.mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "This problem report no longer exists.",
        label: "Assets",
        status: 404,
        shouldBeCaptured: false,
      })
    );

    const answer = answerOf(
      await submit({ reportId: "report-gone", intent: "resolve" })
    );

    expect(answer.status).toBe(404);
    expect(answer.body.error?.message).toBe(
      "This problem report no longer exists."
    );
  });
});
