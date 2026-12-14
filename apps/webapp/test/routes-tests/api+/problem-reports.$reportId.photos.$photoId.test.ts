// @vitest-environment node
/**
 * The one route that serves a problem report photo: who it answers, what it
 * asks the photo module for, and how the answer may be cached.
 *
 * @see {@link file://../../../app/routes/api+/problem-reports.$reportId.photos.$photoId.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// why: the grant check reads the membership from the database; each case
// decides whether the reader holds `problemReport: read`
vi.mock("~/utils/roles.server", () => ({ requirePermission: vi.fn() }));

// why: the read goes to the database and to storage; its own scoping is
// tested in `app/modules/problem-report/photos.server.test.ts`, and here the
// question is what the route asks it for
vi.mock("~/modules/problem-report/photos.server", () => ({
  readProblemReportPhoto: vi.fn(),
}));

import { readProblemReportPhoto } from "~/modules/problem-report/photos.server";
import { loader } from "~/routes/api+/problem-reports.$reportId.photos.$photoId";
import { ShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";

function call(query = "") {
  return loader({
    request: new Request(
      `http://localhost/api/problem-reports/report-1/photos/photo-1${query}`
    ),
    params: { reportId: "report-1", photoId: "photo-1" },
    context: { getSession: () => ({ userId: "user-1" }) },
  } as never);
}

/** The response a refused loader throws. */
async function refusalOf(run: Promise<unknown>) {
  try {
    await run;
  } catch (thrown) {
    return thrown as { init: ResponseInit | null };
  }
  throw new Error("The loader answered instead of refusing");
}

describe("GET /api/problem-reports/:reportId/photos/:photoId", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requirePermission).mockResolvedValue({
      organizationId: "org-1",
    } as never);
    vi.mocked(readProblemReportPhoto).mockResolvedValue(
      new Blob(["webp-bytes"])
    );
  });

  it("needs the grant to read problem reports, and reads nothing without it", async () => {
    vi.mocked(requirePermission).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "You do not have permission to perform this action",
        label: "Permission",
        status: 403,
      })
    );

    const refusal = await refusalOf(call());

    expect(refusal.init?.status).toBe(403);
    expect(requirePermission).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        entity: PermissionEntity.problemReport,
        action: PermissionAction.read,
      })
    );
    expect(readProblemReportPhoto).not.toHaveBeenCalled();
  });

  it("asks for the photo on that report in the reader's own workspace", async () => {
    await call();

    expect(readProblemReportPhoto).toHaveBeenCalledWith({
      photoId: "photo-1",
      reportId: "report-1",
      organizationId: "org-1",
      size: "full",
    });
  });

  it.each([
    ["?size=thumbnail", "thumbnail"],
    ["?size=full", "full"],
    ["?size=../../etc", "full"],
  ])("reads %s as the %s file", async (query, size) => {
    await call(query);

    expect(vi.mocked(readProblemReportPhoto).mock.calls[0][0].size).toBe(size);
  });

  it("answers the bytes as WebP that no cache may keep, the full photo and the preview alike", async () => {
    const response = await call();
    const preview = await call("?size=thumbnail");

    expect(await response.text()).toBe("webp-bytes");
    expect(response.headers.get("Content-Type")).toBe("image/webp");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(preview.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("passes on the 404 for a photo that is not the reader's to see", async () => {
    vi.mocked(readProblemReportPhoto).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "This photo does not exist or you cannot see it.",
        label: "Assets",
        status: 404,
        shouldBeCaptured: false,
      })
    );

    expect((await refusalOf(call())).init?.status).toBe(404);
  });
});
