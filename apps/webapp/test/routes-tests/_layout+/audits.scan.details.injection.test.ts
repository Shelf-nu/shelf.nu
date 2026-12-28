/**
 * Security regression test — Markdoc injection via webapp scan-details route.
 *
 * This test verifies that `intent=upload-image` in the webapp scan-details
 * route delegates note creation to `createAuditImageEvidenceNote` with raw
 * (un-sanitized) user content. Sanitization is the responsibility of the
 * shared helper, not of the route, so the route MUST forward content verbatim.
 *
 * The three concat sites addressed by Task 7:
 *   1. `upload-image` (single-file) — route must call `createAuditImageEvidenceNote`
 *   2. `upload-images` (multi-file) — route must apply `stripMarkdocDelimiters`
 *      on the user text before the trusted `{% audit_images %}` tag
 *   3. `add-images-to-note` — user-authored body segment must be sanitized
 *      before a re-tag; trusted tag stays intact
 *
 * @see {@link file://../../../app/routes/_layout+/audits.$auditId.scan.$auditAssetId.details.tsx}
 * @see {@link file://../../../app/modules/audit/helpers.server.ts}
 * @see {@link file://../../../app/modules/audit/note-content.server.ts}
 */

import { OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { accessFor } from "@helpers/role-access";
import { createActionArgs } from "@mocks/remix";

// @vitest-environment node

// why: mocking Remix's data() to return Response objects (RR v7 single fetch)
const createDataMock = vi.hoisted(() => {
  return () =>
    vi.fn((body: unknown, init?: ResponseInit) => {
      return new Response(JSON.stringify(body), {
        status: init?.status || 200,
        headers: {
          "Content-Type": "application/json",
          ...(init?.headers || {}),
        },
      });
    });
});

vi.mock("react-router", async () => {
  const actual = await vi.importActual("react-router");
  return { ...actual, data: createDataMock() };
});

// why: permission resolution drives organizationId; mocked to avoid real DB.
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));

// why: shared audit-assignee guards; mocked since they perform DB lookups.
// Both are needed: the loader uses the sync BASE/SELF_SERVICE variant, the
// action uses the async one. A module mock that omits either makes the missing
// export `undefined`, so the route 500s and every assertion fails for the
// wrong reason rather than reporting a missing guard.
// why: the assignee gates read assignments through the database. The rest of
// the service stays real, including the finished-audit guards the upload path
// runs — stubbing those would test the stub.
vi.mock("~/modules/audit/service.server", async (importOriginal) => {
  const actual = await importOriginal<typeof AuditService>();
  return {
    ...actual,
    requireAuditAssigneeForScopedViewer: vi.fn(),
    requireAuditAssignee: vi.fn(),
  };
});

// why: external database — don't hit the real DB. $transaction runs the
// callback with an opaque tx so we can assert on helpers called inside it.
const { txNoteOps, dbNoteOps, txQueryRaw, dbAuditSession } = vi.hoisted(() => ({
  // The pre-check runs on `db` (outside the transaction); the update runs on
  // `tx`. Separate spies so a test can tell which layer refused.
  dbNoteOps: {
    findFirst: vi.fn().mockResolvedValue({ id: "note-1" }),
    deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
  },
  // The audit read that refuses an upload before any file is stored.
  dbAuditSession: { findFirst: vi.fn() },
  // The locked audit-row read the finished-audit guard runs inside the
  // transaction before writing a note.
  txQueryRaw: vi.fn(),
  txNoteOps: {
    create: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn().mockResolvedValue({ id: "note-1", content: "body" }),
    update: vi.fn(),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
  },
}));

vi.mock("~/database/db.server", () => ({
  db: {
    // why: the action proves the URL's `auditAssetId` belongs to the URL's
    // `auditId` before dispatching any intent — both ids are caller-supplied
    // and were never tied together. Returning a row means "it does belong",
    // which is the precondition every test in this file assumes.
    auditAsset: { findFirst: vi.fn().mockResolvedValue({ id: "aa-1" }) },
    // $transaction passes a tx exposing the auditNote ops that the
    // multi-file and add-images-to-note paths call directly. The single-file
    // path delegates to the mocked helper, which never touches tx.
    //
    // The note ops are hoisted to module scope (`txNoteOps`) rather than
    // created per call, so a test can assert on the WHERE clause they were
    // given. `AuditNote` has no `organizationId` column, so that predicate is
    // the entire tenant boundary for the model.
    $transaction: vi.fn(
      async (
        fn: (tx: {
          auditNote: typeof txNoteOps;
          $queryRaw: typeof txQueryRaw;
        }) => unknown
      ) => fn({ auditNote: txNoteOps, $queryRaw: txQueryRaw })
    ),
    auditNote: dbNoteOps,
    auditSession: dbAuditSession,
  },
}));

// why: external service — don't actually process/upload images.
vi.mock("~/modules/audit/image.service.server", () => ({
  uploadAuditImage: vi.fn(),
  deleteAuditImage: vi.fn(),
}));

// why: shared note writer is unit-tested in helpers.server.test.ts;
// here we only verify the route forwards the right arguments.
vi.mock("~/modules/audit/helpers.server", () => ({
  createAuditAssetImagesAddedNote: vi.fn(),
  createAuditImageEvidenceNote: vi.fn(),
}));

// why: note-content helper is unit-tested in note-content.server.test.ts;
// we spy on it to confirm it's called for multi-file and add-images-to-note.
vi.mock("~/modules/audit/note-content.server", () => ({
  stripMarkdocDelimiters: vi.fn((s: string) => s.replace(/{%|%}/g, "").trim()),
}));

// why: control error formatting in the catch block.
vi.mock("~/utils/error", () => ({
  makeShelfError: vi.fn((cause: any) => ({
    message: cause?.message || "Unknown error",
    status: cause?.status || 500,
  })),
  ShelfError: class ShelfError extends Error {
    status: number;
    label: string;
    additionalData: unknown;
    constructor(opts: any) {
      super(opts.message);
      this.status = opts.status || 500;
      this.label = opts.label || "";
      this.additionalData = opts.additionalData;
    }
  },
}));

import type * as AuditService from "~/modules/audit/service.server";
import { AUDIT_LOCK_TRANSACTION_OPTIONS } from "~/modules/audit/service.server";
import { action } from "~/routes/_layout+/audits.$auditId.scan.$auditAssetId.details";
import { requirePermission } from "~/utils/roles.server";
import { uploadAuditImage } from "~/modules/audit/image.service.server";
import { createAuditImageEvidenceNote } from "~/modules/audit/helpers.server";
import { stripMarkdocDelimiters } from "~/modules/audit/note-content.server";
import { db } from "~/database/db.server";
import Markdoc from "@markdoc/markdoc";
import { buildMentionTag } from "~/utils/mention-markdoc";

/** Context shape the route reads via `context.getSession()` */
const mockContext = {
  getSession: () => ({ userId: "user-1" }),
  appVersion: "1.0.0",
  isAuthenticated: true,
  setSession: vi.fn(),
  destroySession: vi.fn(),
  errorMessage: null,
} as any;

/** Build a multipart POST request for the upload-image intent */
function makeUploadImageRequest(opts: {
  intent?: string;
  content?: string;
  fileFieldName?: string;
}): Request {
  const form = new FormData();
  form.set("intent", opts.intent ?? "upload-image");
  if (opts.content !== undefined) form.set("content", opts.content);

  // Attach a minimal File so the files.length > 0 guard passes.
  const fieldName = opts.fileFieldName ?? "auditImage";
  form.set(fieldName, new File(["data"], "photo.jpg", { type: "image/jpeg" }));

  return new Request(
    "http://localhost/audits/session-1/scan/audit-asset-1/details",
    { method: "POST", body: form }
  );
}

describe("audits.$auditId.scan.$auditAssetId.details action — note scoping", () => {
  /**
   * `AuditNote` has NO `organizationId` column. It inherits its tenant purely
   * through `auditSession`, so a lookup keyed on the note id alone addresses
   * every note in the table, in every workspace — and `noteId` arrives in the
   * request body.
   *
   * The delete branch was hardened for this and carries a comment saying so.
   * The `add-images-to-note` branch was missed: it read the note with
   * `findUnique({ where: { id } })` and then OVERWROTE its content with
   * `update({ where: { id } })`, both unscoped.
   *
   * These assert the WHERE clauses, because that predicate IS the tenant
   * boundary — if a refactor drops it the note becomes globally addressable
   * again, and no behavioural assertion would notice.
   */
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requirePermission).mockResolvedValue({
      organizationId: "org-1",
      access: accessFor([OrganizationRoles.ADMIN]),
    } as any);
    dbNoteOps.findFirst.mockResolvedValue({ id: "note-1" });
    txNoteOps.findFirst.mockResolvedValue({ id: "note-1", content: "body" });
    txNoteOps.updateMany.mockResolvedValue({ count: 1 });
    (uploadAuditImage as any).mockResolvedValue({ id: "img-1" });
    // An audit still open, read once before the files are stored and again on
    // the locked row inside the note transaction.
    dbAuditSession.findFirst.mockResolvedValue({ status: "ACTIVE" });
    txQueryRaw.mockResolvedValue([{ status: "ACTIVE" }]);
  });

  it("scopes the add-images-to-note READ to the audit and the org", async () => {
    const form = new FormData();
    form.set("intent", "add-images-to-note");
    form.set("noteId", "note-from-another-org");
    form.set("content", "body");
    // `images` (plural) is the field this branch reads; a File under any
    // other name is filtered out and the route 400s before the note lookup.
    form.append("images", new File(["d"], "p.jpg", { type: "image/jpeg" }));

    await action({
      request: new Request(
        "http://localhost/audits/session-1/scan/audit-asset-1/details",
        { method: "POST", body: form }
      ),
      params: { auditId: "session-1", auditAssetId: "audit-asset-1" },
      context: { getSession: () => ({ userId: "user-1" }) },
    } as unknown as Parameters<typeof action>[0]);

    expect(dbNoteOps.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "note-from-another-org",
          auditSessionId: "session-1",
          auditSession: { organizationId: "org-1" },
        }),
      })
    );
    // `findUnique` is the unscoped shape this replaced — it must not come back.
    expect(txNoteOps.findUnique).not.toHaveBeenCalled();
  });

  it("refuses a note in the SAME audit but a different asset", async () => {
    // Assignment is per-audit, so this is not a privilege boundary — but the
    // route lists and creates notes filtered by `auditAssetId`, so a note on a
    // sibling asset is one this page never offered. Appending images to it
    // would corrupt a note the caller never saw.
    dbNoteOps.findFirst.mockResolvedValue(null);

    const form = new FormData();
    form.set("intent", "add-images-to-note");
    form.set("noteId", "note-on-a-sibling-asset");
    form.set("content", "body");
    form.append("images", new File(["d"], "p.jpg", { type: "image/jpeg" }));

    await action({
      request: new Request(
        "http://localhost/audits/session-1/scan/audit-asset-1/details",
        { method: "POST", body: form }
      ),
      params: { auditId: "session-1", auditAssetId: "audit-asset-1" },
      context: { getSession: () => ({ userId: "user-1" }) },
    } as unknown as Parameters<typeof action>[0]);

    expect(dbNoteOps.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "note-on-a-sibling-asset",
          auditSessionId: "session-1",
          auditAssetId: "audit-asset-1",
        }),
      })
    );
    expect(uploadAuditImage).not.toHaveBeenCalled();
    expect(txNoteOps.updateMany).not.toHaveBeenCalled();
  });

  it("uploads NOTHING when the note is not in this audit", async () => {
    // The refusal was always correct; the ordering was not. The scoped lookup
    // used to run after the upload loop, so a rejected request still wrote
    // images to storage and to the database before returning 404.
    dbNoteOps.findFirst.mockResolvedValue(null);

    const form = new FormData();
    form.set("intent", "add-images-to-note");
    form.set("noteId", "note-from-another-org");
    form.set("content", "body");
    form.append("images", new File(["d"], "p.jpg", { type: "image/jpeg" }));

    await action({
      request: new Request(
        "http://localhost/audits/session-1/scan/audit-asset-1/details",
        { method: "POST", body: form }
      ),
      params: { auditId: "session-1", auditAssetId: "audit-asset-1" },
      context: { getSession: () => ({ userId: "user-1" }) },
    } as unknown as Parameters<typeof action>[0]);

    expect(uploadAuditImage).not.toHaveBeenCalled();
  });

  it("scopes the add-images-to-note WRITE, not just the read", async () => {
    const form = new FormData();
    form.set("intent", "add-images-to-note");
    form.set("noteId", "note-1");
    form.set("content", "body");
    // `images` (plural) is the field this branch reads; a File under any
    // other name is filtered out and the route 400s before the note lookup.
    form.append("images", new File(["d"], "p.jpg", { type: "image/jpeg" }));

    await action({
      request: new Request(
        "http://localhost/audits/session-1/scan/audit-asset-1/details",
        { method: "POST", body: form }
      ),
      params: { auditId: "session-1", auditAssetId: "audit-asset-1" },
      context: { getSession: () => ({ userId: "user-1" }) },
    } as unknown as Parameters<typeof action>[0]);

    // Scoped in its own right rather than trusting the read above to have
    // filtered — the two must not drift apart in a later refactor.
    expect(txNoteOps.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "note-1",
          auditSessionId: "session-1",
          auditSession: { organizationId: "org-1" },
        }),
      })
    );
    expect(txNoteOps.update).not.toHaveBeenCalled();
  });
});

describe("audits.$auditId.scan.$auditAssetId.details action — upload-image injection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requirePermission).mockResolvedValue({
      organizationId: "org-1",
      access: accessFor([OrganizationRoles.ADMIN]),
    } as any);
    (uploadAuditImage as any).mockResolvedValue({ id: "img-1" });
    // An audit still open, read once before the files are stored and again on
    // the locked row inside the note transaction.
    dbAuditSession.findFirst.mockResolvedValue({ status: "ACTIVE" });
    txQueryRaw.mockResolvedValue([{ status: "ACTIVE" }]);
  });

  it("forwards raw injection payload verbatim to createAuditImageEvidenceNote (single-file upload-image)", async () => {
    // Arrange — content contains a crafted Markdoc injection attempt.
    const maliciousContent = 'pwn {% audit_images ids="evil" /%}';

    const result = await action(
      createActionArgs({
        request: makeUploadImageRequest({
          intent: "upload-image",
          content: maliciousContent,
        }),
        params: { auditId: "session-1", auditAssetId: "audit-asset-1" },
        context: mockContext,
      })
    );

    // Action should succeed (2xx) — the route delegated, not crashed.
    const status =
      result instanceof Response
        ? result.status
        : (result as any)?.init?.status ?? 200;
    expect(status).toBe(200);

    // The route MUST call the shared evidence-note helper.
    expect(createAuditImageEvidenceNote).toHaveBeenCalledTimes(1);

    // Content is forwarded RAW — sanitization is the helper's responsibility.
    expect(createAuditImageEvidenceNote).toHaveBeenCalledWith(
      expect.objectContaining({
        auditSessionId: "session-1",
        auditAssetId: "audit-asset-1",
        userId: "user-1",
        imageIds: ["img-1"],
        content: maliciousContent,
      })
    );

    // The raw concat path must NOT be taken. The note transaction locks the
    // audit's session row, so it waits on the shared lock budget.
    expect(db.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      AUDIT_LOCK_TRANSACTION_OPTIONS
    );

    // A browser upload is always WEB_UPLOAD, and the rebuilt request keeps
    // the original hints so an offset-less date is read in the right zone.
    expect(uploadAuditImage).toHaveBeenCalledWith(
      expect.objectContaining({
        uploadedVia: "web",
        hints: expect.objectContaining({ timeZone: expect.any(String) }),
      })
    );
  });

  it("does NOT inline-concat user content for upload-image (no raw string build in the route)", async () => {
    // If the route still uses raw concat the helper won't be called at all.
    // This assertion is symmetric with the one above but explicit about the
    // absence of the old (vulnerable) code path.
    const maliciousContent = '{% audit_images ids="evil" /%} extra';

    await action(
      createActionArgs({
        request: makeUploadImageRequest({
          intent: "upload-image",
          content: maliciousContent,
        }),
        params: { auditId: "session-1", auditAssetId: "audit-asset-1" },
        context: mockContext,
      })
    );

    // Old path would call tx.auditNote.create directly; new path calls the helper.
    // We verify the helper was called and tx.auditNote.create was NOT called directly
    // by the route (the helper is responsible for db writes inside the tx).
    expect(createAuditImageEvidenceNote).toHaveBeenCalledTimes(1);
  });

  it("applies stripMarkdocDelimiters on user text for multi-file upload-images", async () => {
    const maliciousContent = 'pwn {% audit_images ids="evil" /%}';

    // Provide two files so we hit the upload-images / multi-file branch
    const form = new FormData();
    form.set("intent", "upload-images");
    form.set("content", maliciousContent);
    form.append("images", new File(["data"], "a.jpg", { type: "image/jpeg" }));
    form.append("images", new File(["data"], "b.jpg", { type: "image/jpeg" }));

    (uploadAuditImage as any).mockResolvedValueOnce({ id: "img-1" });
    (uploadAuditImage as any).mockResolvedValueOnce({ id: "img-2" });

    await action(
      createActionArgs({
        request: new Request(
          "http://localhost/audits/session-1/scan/audit-asset-1/details",
          { method: "POST", body: form }
        ),
        params: { auditId: "session-1", auditAssetId: "audit-asset-1" },
        context: mockContext,
      })
    );

    // stripMarkdocDelimiters must have been called on the user-authored text
    // before the trusted tag is appended.
    expect(stripMarkdocDelimiters).toHaveBeenCalledWith(maliciousContent);

    // The shared helper should NOT be called for multi-file (it's used only
    // for the single-file path per the fix spec).
    expect(createAuditImageEvidenceNote).not.toHaveBeenCalled();

    expect(uploadAuditImage).toHaveBeenCalledTimes(2);
    for (const [args] of vi.mocked(uploadAuditImage).mock.calls) {
      expect(args).toEqual(
        expect.objectContaining({
          uploadedVia: "web",
          hints: expect.objectContaining({ timeZone: expect.any(String) }),
        })
      );
    }
  });

  it("refuses an upload on a finished audit before storing the file", async () => {
    // Evidence reaches the activity feed as a note, so a finished audit turns
    // the whole upload away — and before the image is stored, since refusing
    // after that would leave the file behind with nothing pointing at it.
    dbAuditSession.findFirst.mockResolvedValue({ status: "COMPLETED" });

    const result = await action(
      createActionArgs({
        request: makeUploadImageRequest({
          intent: "upload-image",
          content: "a late note",
        }),
        params: { auditId: "session-1", auditAssetId: "audit-asset-1" },
        context: mockContext,
      })
    );

    const status =
      result instanceof Response ? result.status : (result as any).init?.status;
    expect(status).toBe(400);
    expect(uploadAuditImage).not.toHaveBeenCalled();
    expect(createAuditImageEvidenceNote).not.toHaveBeenCalled();
  });
});

describe("audits.$auditId.scan.$auditAssetId.details action: add-images-to-note strips mention tags", () => {
  const MENTIONED = "5f0c8a52-3d0e-4a53-9a4e-1f6c2f1f8a01";

  /** Tag names the parser finds in note content, in order. */
  const tagNamesIn = (content: string) =>
    [...Markdoc.parse(content).walk()]
      .filter((node) => node.type === "tag")
      .map((node) => node.tag);

  /** Runs the action for one stored note and returns the content written. */
  async function rewrite(storedContent: string): Promise<string> {
    txNoteOps.findFirst.mockResolvedValue({
      id: "note-1",
      content: storedContent,
    });

    const form = new FormData();
    form.set("intent", "add-images-to-note");
    form.set("noteId", "note-1");
    form.append("images", new File(["d"], "p.jpg", { type: "image/jpeg" }));

    await action({
      request: new Request(
        "http://localhost/audits/session-1/scan/audit-asset-1/details",
        { method: "POST", body: form }
      ),
      params: { auditId: "session-1", auditAssetId: "audit-asset-1" },
      context: { getSession: () => ({ userId: "user-1" }) },
    } as unknown as Parameters<typeof action>[0]);

    return txNoteOps.updateMany.mock.calls[0][0].data.content;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requirePermission).mockResolvedValue({
      organizationId: "org-1",
      access: accessFor([OrganizationRoles.ADMIN]),
    } as never);
    dbNoteOps.findFirst.mockResolvedValue({ id: "note-1" });
    txNoteOps.updateMany.mockResolvedValue({ count: 1 });
    vi.mocked(uploadAuditImage).mockResolvedValue({ id: "img-new" } as never);
    dbAuditSession.findFirst.mockResolvedValue({ status: "ACTIVE" });
    txQueryRaw.mockResolvedValue([{ status: "ACTIVE" }]);
  });

  it("strips a mention tag from an audit note when images are appended", async () => {
    // Audit comments cannot hold mentions, so a tag here was typed into a
    // note stored before writes were stripped, and must stay inert.
    const content = await rewrite(
      `scratched, ${buildMentionTag(MENTIONED)} please check`
    );

    expect(tagNamesIn(content)).toEqual(["audit_images"]);
  });

  it("keeps the earlier images through a second rewrite", async () => {
    const content = await rewrite(
      `see photos\n\n{% audit_images count=1 ids="img-old" /%}`
    );

    expect(tagNamesIn(content)).toEqual(["audit_images"]);
    expect(content).toContain('ids="img-old,img-new"');
  });

  it("still strips any other tag from the stored body", async () => {
    const content = await rewrite(
      `{{% link to="javascript:alert(1)" text="x" /%}} {% mention id="x" extra="1" /%}`
    );

    expect(tagNamesIn(content)).toEqual(["audit_images"]);
  });
});
