// @vitest-environment node
/**
 * Resolving and reopening a problem report: the rules that must hold in every
 * CI run.
 *
 * The real-database suite (`resolution.server.db.test.ts`) runs the same
 * rules on real rows, the race included, but is skipped without a database.
 * This suite replaces the database edges and reads what would be written:
 * the row update and its match, the history note, the activity event.
 *
 * @see {@link file://./resolution.server.ts}
 */
import Markdoc from "@markdoc/markdoc";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUser: vi.fn(),
  updateMany: vi.fn(),
  findReport: vi.fn(),
  createNote: vi.fn(),
  createEvent: vi.fn(),
}));

// why: the note write is an output under test, asserted from the call; its
// own workspace guard is pinned in the note service's tests
vi.mock("~/modules/note/service.server", () => ({
  createNote: mocks.createNote,
}));

// why: the actor, the report row and the event insert live in the database;
// each case decides what the row update matched
vi.mock("~/database/db.server", () => {
  const tx = {
    problemReport: {
      updateMany: mocks.updateMany,
      findFirst: mocks.findReport,
    },
    // `recordEvent` is the real one; its insert is the output under test
    activityEvent: { create: mocks.createEvent },
  };
  return {
    db: {
      user: { findUniqueOrThrow: mocks.findUser },
      $transaction: (run: (client: typeof tx) => unknown) => run(tx),
    },
  };
});

import { ShelfError } from "~/utils/error";
import {
  buildProblemReportStatusNote,
  changeProblemReportStatus,
} from "./resolution.server";

const actor = {
  id: "user-manager",
  firstName: "Mona",
  lastName: "Manager",
  displayName: null,
};
const reporter = {
  id: "user-base",
  firstName: "Bea",
  lastName: "Base",
  displayName: "Bea B.",
};

function change(kind: "resolve" | "reopen") {
  return changeProblemReportStatus({
    reportId: "report-1",
    organizationId: "org-1",
    userId: actor.id,
    change: kind,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findUser.mockResolvedValue(actor);
  mocks.updateMany.mockResolvedValue({ count: 1 });
  mocks.findReport.mockResolvedValue({
    id: "report-1",
    assetId: "asset-1",
    reporter,
  });
});

describe("changeProblemReportStatus", () => {
  it("resolves an open report of this workspace and names who did it", async () => {
    const before = Date.now();

    await expect(change("resolve")).resolves.toEqual({ changed: true });

    const [{ where, data }] = mocks.updateMany.mock.calls[0];
    expect(where).toEqual({
      id: "report-1",
      organizationId: "org-1",
      resolvedAt: null,
    });
    expect(data.resolvedById).toBe(actor.id);
    expect(data.resolvedAt.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("reopens a resolved report and clears who resolved it", async () => {
    await expect(change("reopen")).resolves.toEqual({ changed: true });

    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: {
        id: "report-1",
        organizationId: "org-1",
        resolvedAt: { not: null },
      },
      data: { resolvedAt: null, resolvedById: null },
    });
  });

  it.each([
    ["resolve", "ASSET_PROBLEM_RESOLVED", "resolved"],
    ["reopen", "ASSET_PROBLEM_REOPENED", "reopened"],
  ] as const)(
    "%s writes one history note and one event that names the report",
    async (kind, action, verb) => {
      await change(kind);

      expect(mocks.createNote).toHaveBeenCalledTimes(1);
      const [note, noteTx] = mocks.createNote.mock.calls[0];
      expect(note).toMatchObject({
        type: "UPDATE",
        userId: actor.id,
        assetId: "asset-1",
        organizationId: "org-1",
      });
      expect(note.content).toContain(` ${verb} the problem reported by `);
      // Written in the transaction that changed the row.
      expect(noteTx).toBeDefined();

      expect(mocks.createEvent).toHaveBeenCalledTimes(1);
      const [{ data }] = mocks.createEvent.mock.calls[0];
      expect(data).toMatchObject({
        organizationId: "org-1",
        actorUserId: actor.id,
        action,
        entityType: "ASSET",
        entityId: "asset-1",
        assetId: "asset-1",
        meta: { problemReportId: "report-1" },
      });
    }
  );

  it.each(["resolve", "reopen"] as const)(
    "%s on a report already in that state changes nothing and writes nothing",
    async (kind) => {
      // The second of two simultaneous clicks: its update matches no row.
      mocks.updateMany.mockResolvedValue({ count: 0 });

      await expect(change(kind)).resolves.toEqual({ changed: false });

      expect(mocks.createNote).not.toHaveBeenCalled();
      expect(mocks.createEvent).not.toHaveBeenCalled();
    }
  );

  it("refuses a report that is not in the actor's workspace", async () => {
    // Another workspace's report id: the update matches nothing and the
    // lookup, scoped to this workspace, finds nothing.
    mocks.updateMany.mockResolvedValue({ count: 0 });
    mocks.findReport.mockResolvedValue(null);

    const refusal = await change("resolve").catch((cause) => cause);

    expect(refusal).toBeInstanceOf(ShelfError);
    expect(refusal.status).toBe(404);
    expect(mocks.findReport.mock.calls[0][0].where).toEqual({
      id: "report-1",
      organizationId: "org-1",
    });
    expect(mocks.createNote).not.toHaveBeenCalled();
    expect(mocks.createEvent).not.toHaveBeenCalled();
  });

  it("keeps the actor's email and the report text out of the event", async () => {
    mocks.findUser.mockResolvedValue({ ...actor, email: "mona@example.com" });

    await change("resolve");

    const [{ data }] = mocks.createEvent.mock.calls[0];
    expect(JSON.stringify(data)).not.toContain("mona@example.com");
    expect(data.actorSnapshot).toEqual({
      firstName: "Mona",
      lastName: "Manager",
      displayName: null,
    });
  });

  it("fails as a whole when the note cannot be written", async () => {
    mocks.createNote.mockRejectedValue(new Error("note write failed"));

    await expect(change("resolve")).rejects.toBeInstanceOf(ShelfError);
    expect(mocks.createEvent).not.toHaveBeenCalled();
  });
});

describe("buildProblemReportStatusNote", () => {
  function linkTexts(content: string) {
    return [...Markdoc.parse(content).walk()]
      .filter((node) => node.type === "tag" && node.tag === "link")
      .map((node) => node.attributes.text);
  }

  it("links the actor and the reporter by the name they go by", () => {
    const content = buildProblemReportStatusNote({
      actor,
      reporter,
      change: "resolve",
    });

    expect(linkTexts(content)).toEqual(["Mona Manager", "Bea B."]);
  });

  it("still reads as a sentence when the reporter's account is gone", () => {
    const content = buildProblemReportStatusNote({
      actor,
      reporter: null,
      change: "reopen",
    });

    expect(linkTexts(content)).toEqual(["Mona Manager"]);
    expect(content.endsWith(" reopened a reported problem.")).toBe(true);
  });
});
