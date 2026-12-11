/**
 * "Report an issue": the web action and the mobile route side by side.
 *
 * The phone must never accept what the web refuses. Each case below runs the
 * same request through both routes and asserts the same answer: the grant
 * check, the text rule, the service's refusals (an asset the member cannot
 * open, an archived asset, a Personal workspace) and the success payload.
 *
 * The service's own rules run against a real database in
 * `app/modules/problem-report/service.server.db.test.ts`.
 *
 * @see {@link file://../../../../app/routes/api+/mobile+/asset.report-problem.ts}
 * @see {@link file://../../../../app/routes/_layout+/assets.$assetId.report-problem.tsx}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// @vitest-environment node

// why: the mobile gates load the Supabase admin client and the real Prisma
// client; each case decides whether the grant check passes
vi.mock("~/modules/api/mobile-auth.server", () => ({
  requireMobileAuth: vi.fn(),
  requireOrganizationAccess: vi.fn(),
  requireMobilePermission: vi.fn(),
}));

// why: the web gate reads the membership from the database; each case decides
// whether the grant check passes
vi.mock("~/utils/roles.server", () => ({ requirePermission: vi.fn() }));

// why: the service writes a note and sends email through the database and the
// mailer; it has its own real-database suite, and here the question is only
// whether both routes hand it the same request and pass on the same answer
// The two halves are wired the way the real `reportAssetProblem` composes
// them (admit, then save), so every case can ask one question of both routes:
// what did the service receive? `admitProblemReport` is still a mock of its
// own, for the cases that ask what happens before the body is read.
vi.mock("~/modules/problem-report/service.server", () => {
  const reportAssetProblem = vi.fn();
  return {
    reportAssetProblem,
    admitProblemReport: vi.fn((who: Record<string, unknown>) =>
      Promise.resolve({ who })
    ),
    saveProblemReport: vi.fn(
      ({
        admission,
        ...report
      }: {
        admission: { who: Record<string, unknown> };
      }) => reportAssetProblem({ ...admission.who, ...report })
    ),
    PERSONAL_WORKSPACE_REFUSAL:
      "Report an issue is for team workspaces. A Personal workspace has no one else to report to.",
  };
});

const storage = vi.hoisted(() => ({
  uploadFile: vi.fn(),
  remove: vi.fn(),
}));

// why: storing a photo decodes it and writes two objects to Supabase Storage;
// the calls show what would be stored. The limits and the decoding run for
// real in `app/modules/problem-report/photos.server.test.ts`
vi.mock("~/utils/storage.server", async (importOriginal) => ({
  ...(await importOriginal<typeof StorageModule>()),
  uploadFile: storage.uploadFile,
}));

// why: removing a refused report's photos is a Supabase Storage request; the
// calls show which objects would be removed
vi.mock("~/integrations/supabase/client", () => ({
  getSupabaseAdmin: () => ({
    storage: { from: () => ({ remove: storage.remove }) },
  }),
}));

// why: the photo module imports the Prisma client for its reads; nothing in
// these cases reads through it
vi.mock("~/database/db.server", () => ({ db: {} }));

// why: the per-member write limit keeps its counters in process memory; each
// case decides whether it lets the request through
vi.mock("~/utils/rate-limit.server", () => ({
  enforceUserRateLimit: vi.fn(),
}));

// why: a refused web request raises a toast through the server-sent events
// emitter, which needs a live connection registry
vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));

import {
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import {
  PERSONAL_WORKSPACE_REFUSAL,
  admitProblemReport,
  reportAssetProblem,
} from "~/modules/problem-report/service.server";
import { action as mobileAction } from "~/routes/api+/mobile+/asset.report-problem";
import {
  action as webAction,
  loader as webLoader,
} from "~/routes/_layout+/assets.$assetId.report-problem";
import { ShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { enforceUserRateLimit } from "~/utils/rate-limit.server";
import { requirePermission } from "~/utils/roles.server";
import type * as StorageModule from "~/utils/storage.server";
import { mobileProblemReportContract } from "@helpers/mobile-problem-report-contract";

/** Shape of the `data()` result both actions return. */
type DataResult = {
  data: {
    emailed?: boolean;
    notifiedCount?: number;
    error?: { message: string } | null;
  };
  init: ResponseInit | null;
};

type Answer = { status: number; body: DataResult["data"] };

function unwrap(result: unknown): Answer {
  // `payload()` on the web success path returns the body without an init.
  if (result && typeof result === "object" && "init" in result) {
    const { data, init } = result as DataResult;
    return { status: init?.status ?? 200, body: data };
  }
  return { status: 200, body: result as DataResult["data"] };
}

async function callMobile(body: Record<string, unknown>) {
  const request = new Request(
    "http://localhost/api/mobile/asset/report-problem?orgId=org-1",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }
  );
  return unwrap(
    await mobileAction({ request, params: {}, context: {} } as never)
  );
}

async function callWeb({
  assetId,
  content,
}: {
  assetId: string;
  content?: string;
}) {
  const form = new FormData();
  if (content !== undefined) form.set("content", content);
  const request = new Request(
    `http://localhost/assets/${assetId}/report-problem`,
    { method: "POST", body: form }
  );
  return unwrap(
    await webAction({
      request,
      params: { assetId },
      context: { getSession: () => ({ userId: "user-1" }) },
    } as never)
  );
}

/** A small file part; storing is replaced, so the bytes are never decoded. */
function photoFile(name: string, type = "image/jpeg") {
  return new File([new Uint8Array([1, 2, 3])], name, { type });
}

/** The phone's request for a report with photos. */
async function callMobileWithPhotos({
  assetId,
  content,
  photos,
}: {
  assetId?: string;
  content?: string;
  photos: File[];
}) {
  const form = new FormData();
  if (content !== undefined) form.set("content", content);
  for (const photo of photos) form.append("photo", photo);
  const query = new URLSearchParams({ orgId: "org-1" });
  if (assetId !== undefined) query.set("assetId", assetId);
  const request = new Request(
    `http://localhost/api/mobile/asset/report-problem?${query}`,
    { method: "POST", body: form }
  );
  return unwrap(
    await mobileAction({ request, params: {}, context: {} } as never)
  );
}

/** The web dialog's request for a report with photos. */
async function callWebWithPhotos({
  assetId,
  content,
  photos,
}: {
  assetId: string;
  content?: string;
  photos: File[];
}) {
  const form = new FormData();
  if (content !== undefined) form.set("content", content);
  for (const photo of photos) form.append("photo", photo);
  const request = new Request(
    `http://localhost/assets/${assetId}/report-problem`,
    { method: "POST", body: form }
  );
  return unwrap(
    await webAction({
      request,
      params: { assetId },
      context: { getSession: () => ({ userId: "user-1" }) },
    } as never)
  );
}

/** Runs one request through both routes. */
async function callBoth(body: { assetId: string; content?: string }) {
  return { web: await callWeb(body), mobile: await callMobile(body) };
}

const denied = new ShelfError({
  cause: null,
  message: "You do not have permission to perform this action",
  label: "Permission",
  status: 403,
});

describe("Report an issue: web and mobile refuse the same requests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireMobileAuth).mockResolvedValue({
      user: { id: "user-1" },
    } as never);
    vi.mocked(requireOrganizationAccess).mockResolvedValue("org-1");
    vi.mocked(enforceUserRateLimit).mockResolvedValue(undefined);
    vi.mocked(requireMobilePermission).mockResolvedValue(undefined as never);
    vi.mocked(requirePermission).mockResolvedValue({
      organizationId: "org-1",
      userOrganizations: [{ organizationId: "org-1" }],
    } as never);
    vi.mocked(reportAssetProblem).mockResolvedValue({
      note: { id: "note-1" },
      emailed: true,
    } as never);
  });

  it("both check the problem-report grant", async () => {
    await callBoth({ assetId: "asset-1", content: "Lens is cracked" });

    const grant = {
      entity: PermissionEntity.problemReport,
      action: PermissionAction.create,
    };
    expect(requirePermission).toHaveBeenCalledWith(
      expect.objectContaining(grant)
    );
    expect(requireMobilePermission).toHaveBeenCalledWith(
      expect.objectContaining({ ...grant, organizationId: "org-1" })
    );
  });

  it("both apply the member's write limit", async () => {
    await callBoth({ assetId: "asset-1", content: "Lens is cracked" });

    expect(vi.mocked(enforceUserRateLimit).mock.calls).toEqual([
      ["user-1", "write"],
      ["user-1", "write"],
    ]);
  });

  it("both answer the write limit's refusal without reaching the report", async () => {
    vi.mocked(enforceUserRateLimit).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "Too many requests. Please slow down and try again.",
        label: "Rate limit",
        status: 429,
      })
    );

    const { web, mobile } = await callBoth({
      assetId: "asset-1",
      content: "Lens is cracked",
    });

    expect(web.status).toBe(429);
    expect(mobile.status).toBe(429);
    expect(reportAssetProblem).not.toHaveBeenCalled();
  });

  it("both refuse a member without the grant, before any report is written", async () => {
    vi.mocked(requirePermission).mockRejectedValue(denied);
    vi.mocked(requireMobilePermission).mockRejectedValue(denied);

    const { web, mobile } = await callBoth({
      assetId: "asset-1",
      content: "Lens is cracked",
    });

    expect(web.status).toBe(403);
    expect(mobile.status).toBe(403);
    expect(reportAssetProblem).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", undefined],
    ["blank", "   "],
    ["too short", "ab"],
    ["only Markdoc delimiters", "{% %}"],
    ["too long", "x".repeat(1001)],
  ])("both refuse text that is %s", async (_case, content) => {
    const { web, mobile } = await callBoth({ assetId: "asset-1", content });

    expect(web.status).toBe(400);
    expect(mobile.status).toBe(400);
    expect(reportAssetProblem).not.toHaveBeenCalled();
  });

  it.each([
    [
      "an asset the member cannot open",
      new ShelfError({
        cause: null,
        title: "Asset not found",
        message:
          "The asset you are trying to access does not exist or you do not have permission to access it.",
        label: "Assets",
        status: 404,
      }),
    ],
    [
      "an archived asset",
      new ShelfError({
        cause: null,
        title: "Asset is archived",
        message: "Camera is archived. Ask an administrator to reinstate it.",
        label: "Assets",
        status: 400,
      }),
    ],
    [
      "a member over the hourly limit",
      new ShelfError({
        cause: null,
        title: "Too many issues",
        message:
          "You have reported 10 issues in the last hour. Try again later.",
        label: "Assets",
        status: 429,
      }),
    ],
    [
      "a report while another from the member is still being saved",
      new ShelfError({
        cause: null,
        title: "Too many issues",
        message:
          "Another issue from you is still being sent. Try again in a moment.",
        label: "Assets",
        status: 429,
      }),
    ],
    [
      "a report in a Personal workspace",
      new ShelfError({
        cause: null,
        title: "Not available in a Personal workspace",
        message: PERSONAL_WORKSPACE_REFUSAL,
        label: "Assets",
        status: 400,
      }),
    ],
  ])("both pass on the service's refusal of %s", async (_case, refusal) => {
    vi.mocked(reportAssetProblem).mockRejectedValue(refusal);

    const { web, mobile } = await callBoth({
      assetId: "asset-1",
      content: "Lens is cracked",
    });

    expect(web.status).toBe(refusal.status);
    expect(mobile.status).toBe(refusal.status);
    expect(web.body.error?.message).toBe(refusal.message);
    expect(mobile.body.error?.message).toBe(refusal.message);
  });

  it("both hand the service the same trimmed report and answer with who was emailed", async () => {
    const { web, mobile } = await callBoth({
      assetId: "asset-1",
      content: "  Lens is cracked  ",
    });

    expect(web).toEqual({
      status: 200,
      body: expect.objectContaining({ emailed: true }),
    });
    expect(mobile).toEqual({ status: 200, body: { emailed: true } });

    const [webCall, mobileCall] = vi.mocked(reportAssetProblem).mock.calls;
    for (const [args] of [webCall, mobileCall]) {
      expect(args).toEqual(
        expect.objectContaining({
          assetId: "asset-1",
          organizationId: "org-1",
          userId: "user-1",
          content: "Lens is cracked",
        })
      );
    }
    // The web action passes the member's workspaces and the request, so an
    // asset in another of their workspaces answers like the asset page does.
    // The phone has no workspace switch and passes neither.
    expect(webCall[0]).toEqual(
      expect.objectContaining({
        userOrganizations: [{ organizationId: "org-1" }],
        request: expect.any(Request),
      })
    );
    expect(mobileCall[0]).not.toHaveProperty("userOrganizations");
    expect(mobileCall[0]).not.toHaveProperty("request");
  });

  describe("with photos", () => {
    const routes = [
      ["the web action", callWebWithPhotos],
      ["the mobile route", callMobileWithPhotos],
    ] as const;

    beforeEach(() => {
      storage.uploadFile.mockResolvedValue({});
      storage.remove.mockResolvedValue({ error: null });
    });

    it.each(routes)(
      "%s stores each photo in the workspace's own folder and hands the paths to the service",
      async (_route, call) => {
        const answer = await call({
          assetId: "asset-1",
          content: "Lens is cracked",
          photos: [photoFile("../../other-org/a.jpg"), photoFile("b.png")],
        });

        expect(answer.status).toBe(200);
        const [[args]] = vi.mocked(reportAssetProblem).mock.calls;
        expect(args).toEqual(
          expect.objectContaining({
            assetId: "asset-1",
            organizationId: "org-1",
            userId: "user-1",
            content: "Lens is cracked",
          })
        );
        expect(args.photos).toHaveLength(2);
        for (const photo of args.photos ?? []) {
          // Nothing of the client's filename reaches the path.
          expect(photo.imagePath).toMatch(
            /^org-1\/problem-reports\/[a-z0-9]{24}\.webp$/
          );
          expect(photo.thumbnailPath).toMatch(
            /^org-1\/problem-reports\/[a-z0-9]{24}-thumbnail\.webp$/
          );
        }
        expect(
          storage.uploadFile.mock.calls.map(([, options]) => options.filename)
        ).toEqual(args.photos?.map((photo) => photo.imagePath));
        expect(storage.remove).not.toHaveBeenCalled();
      }
    );

    it.each(routes)(
      "%s stores nothing for a member the service does not admit",
      async (_route, call) => {
        vi.mocked(admitProblemReport).mockRejectedValueOnce(
          new ShelfError({
            cause: null,
            message:
              "You have reported 10 issues in the last hour. Try again later.",
            label: "Assets",
            status: 429,
          })
        );

        const answer = await call({
          assetId: "asset-1",
          content: "Lens is cracked",
          photos: [photoFile("a.jpg")],
        });

        expect(answer.status).toBe(429);
        expect(storage.uploadFile).not.toHaveBeenCalled();
        expect(reportAssetProblem).not.toHaveBeenCalled();
      }
    );

    it.each(routes)(
      "%s refuses a fourth photo and removes the ones already stored",
      async (_route, call) => {
        const answer = await call({
          assetId: "asset-1",
          content: "Lens is cracked",
          photos: ["a", "b", "c", "d"].map((name) => photoFile(`${name}.jpg`)),
        });

        expect(answer.status).toBe(400);
        expect(answer.body.error?.message).toBe("Attach at most 3 photos.");
        expect(reportAssetProblem).not.toHaveBeenCalled();
        const stored = storage.uploadFile.mock.calls.map(
          ([, options]) => options.filename as string
        );
        expect(stored).toHaveLength(3);
        expect(storage.remove).toHaveBeenCalledTimes(1);
        expect(storage.remove.mock.calls[0][0]).toEqual(
          stored.flatMap((path) => [
            path,
            path.replace(".webp", "-thumbnail.webp"),
          ])
        );
      }
    );

    it.each(routes)(
      "%s refuses a file that is not an image and stores nothing",
      async (_route, call) => {
        const answer = await call({
          assetId: "asset-1",
          content: "Lens is cracked",
          photos: [photoFile("notes.pdf", "application/pdf")],
        });

        expect(answer.status).toBe(400);
        expect(answer.body.error?.message).toBe("Photos must be image files.");
        expect(storage.uploadFile).not.toHaveBeenCalled();
        expect(reportAssetProblem).not.toHaveBeenCalled();
      }
    );

    it.each(routes)(
      "%s removes the stored photos when the report is then refused",
      async (_route, call) => {
        // Text that fails the rule, then a refusal from the write itself.
        const short = await call({
          assetId: "asset-1",
          content: "ab",
          photos: [photoFile("a.jpg")],
        });
        expect(short.status).toBe(400);
        expect(reportAssetProblem).not.toHaveBeenCalled();
        expect(storage.remove).toHaveBeenCalledTimes(1);

        vi.mocked(reportAssetProblem).mockRejectedValueOnce(
          new ShelfError({
            cause: null,
            message:
              "Another issue from you is still being sent. Try again in a moment.",
            label: "Assets",
            status: 429,
          })
        );
        const refused = await call({
          assetId: "asset-1",
          content: "Lens is cracked",
          photos: [photoFile("a.jpg")],
        });
        expect(refused.status).toBe(429);
        expect(storage.remove).toHaveBeenCalledTimes(2);
        expect(storage.remove.mock.calls[1][0]).toHaveLength(2);
      }
    );

    it("the mobile route needs the asset in the query, so it can admit before it reads", async () => {
      const answer = await callMobileWithPhotos({
        content: "Lens is cracked",
        photos: [photoFile("a.jpg")],
      });

      expect(answer.status).toBe(400);
      expect(answer.body.error?.message).toBe(
        "Missing assetId query parameter"
      );
      expect(admitProblemReport).not.toHaveBeenCalled();
      expect(storage.uploadFile).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["the web action", callWeb],
    ["the mobile route", callMobile],
  ] as const)(
    "%s says only whether anyone was emailed, never how many",
    async (_route, call) => {
      for (const emailed of [true, false]) {
        vi.mocked(reportAssetProblem).mockResolvedValue({
          note: { id: "note-1" },
          emailed,
        } as never);

        const { status, body } = await call({
          assetId: "asset-1",
          content: "Lens is cracked",
        });

        expect(status).toBe(200);
        expect(body.emailed).toBe(emailed);
        expect(body).not.toHaveProperty("notifiedCount");
        // `error: null` is the web success envelope, nothing about the report.
        expect(Object.keys(body).filter((key) => key !== "error")).toEqual([
          "emailed",
        ]);
      }
    }
  );
});

describe("Report an issue: the mobile route keeps the phone's contract", () => {
  // The samples the companion's tests build and read
  // (apps/companion/lib/api/contracts/problem-report.json).
  const contract = mobileProblemReportContract();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireMobileAuth).mockResolvedValue({
      user: { id: "user-1" },
    } as never);
    vi.mocked(requireOrganizationAccess).mockResolvedValue("org-1");
    vi.mocked(enforceUserRateLimit).mockResolvedValue(undefined);
    vi.mocked(requireMobilePermission).mockResolvedValue(undefined as never);
  });

  it("hands the service the asset and text of the phone's request", async () => {
    vi.mocked(reportAssetProblem).mockResolvedValue({
      note: { id: "note-1" },
      emailed: true,
    } as never);

    await callMobile(contract.request);

    expect(vi.mocked(reportAssetProblem).mock.calls).toEqual([
      [
        {
          assetId: "asset-1",
          organizationId: "org-1",
          userId: "user-1",
          content: "The battery does not charge.",
        },
      ],
    ]);
  });

  it("reads the phone's request for a report with photos", async () => {
    storage.uploadFile.mockResolvedValue({});
    vi.mocked(reportAssetProblem).mockResolvedValue({
      note: { id: "note-1" },
      emailed: true,
    } as never);
    const { query, fields, photoField, photoCount } = contract.photoRequest;

    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.set(name, value);
    for (let i = 0; i < photoCount; i += 1) {
      form.append(photoField, photoFile(`photo-${i}.jpg`));
    }
    const request = new Request(
      `http://localhost/api/mobile/asset/report-problem?${new URLSearchParams({
        orgId: "org-1",
        ...query,
      })}`,
      { method: "POST", body: form }
    );
    const answer = unwrap(
      await mobileAction({ request, params: {}, context: {} } as never)
    );

    expect(answer).toEqual({ status: 200, body: contract.accepted });
    const [[args]] = vi.mocked(reportAssetProblem).mock.calls;
    expect(args).toEqual({
      assetId: "asset-1",
      organizationId: "org-1",
      userId: "user-1",
      content: "The battery does not charge.",
      photos: expect.any(Array),
    });
    expect(args.photos).toHaveLength(photoCount);
  });

  it.each([
    ["accepted", true],
    ["acceptedWithoutEmail", false],
  ] as const)(
    "answers a saved report with exactly the %s sample",
    async (sample, emailed) => {
      vi.mocked(reportAssetProblem).mockResolvedValue({
        note: { id: "note-1" },
        emailed,
      } as never);

      const answer = await callMobile(contract.request);

      expect(answer).toEqual({ status: 200, body: contract[sample] });
    }
  );

  it("answers the hourly cap with exactly the refused sample and its status", async () => {
    vi.mocked(reportAssetProblem).mockRejectedValue(
      new ShelfError({
        cause: null,
        title: "Too many issues",
        message: contract.refused.error.message,
        label: "Assets",
        status: 429,
      })
    );

    const answer = await callMobile(contract.request);

    expect(answer).toEqual({ status: 429, body: contract.refused });
  });
});

describe("Report an issue: the web route has no page of its own", () => {
  it("sends a direct visit back to the asset page", () => {
    const response = webLoader({
      params: { assetId: "asset-1" },
    } as never);

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/assets/asset-1");
  });
});
