// @vitest-environment node
/**
 * Problem report photos: what is accepted, where it is stored, what is left
 * behind after a refusal, and who can read a photo back.
 *
 * The multipart parsing and the image decoding are the real ones, fed real
 * image bytes. Supabase Storage and the database are the two edges replaced.
 *
 * @see {@link file://./photos.server.ts}
 */
import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeShelfError } from "~/utils/error";

const mocks = vi.hoisted(() => ({
  upload: vi.fn(),
  remove: vi.fn(),
  download: vi.fn(),
  findFirst: vi.fn(),
  findMany: vi.fn(),
  loggerError: vi.fn(),
}));

// why: no storage server in tests; the calls show which objects would be
// written, removed and read, and in which bucket
vi.mock("~/integrations/supabase/client", () => ({
  getSupabaseAdmin: () => ({
    storage: {
      from: (bucket: string) => ({
        upload: (path: string, file: Buffer, options: unknown) =>
          mocks.upload(bucket, path, file, options),
        remove: (paths: string[]) => mocks.remove(bucket, paths),
        download: (path: string) => mocks.download(bucket, path),
      }),
    },
  }),
}));

// why: the photo rows are read from the database; each case decides what the
// lookup finds, and the calls show how it was scoped
vi.mock("~/database/db.server", () => ({
  db: {
    problemReportPhoto: {
      findFirst: mocks.findFirst,
      findMany: mocks.findMany,
    },
  },
}));

// why: a failed cleanup is logged, never thrown; the calls show it was caught
vi.mock("~/utils/logger", () => ({
  Logger: { error: mocks.loggerError, warn: vi.fn() },
}));

import {
  PROBLEM_REPORT_MAX_PHOTO_BYTES,
  getProblemReportPhotosDeletedWith,
  readProblemReportPhoto,
  removeProblemReportPhotoFiles,
  withProblemReportUpload,
} from "./photos.server";

/** A real JPEG of the given size. */
function jpeg(width = 1600, height = 900) {
  return sharp({
    create: { width, height, channels: 3, background: "#c0392b" },
  })
    .jpeg()
    .toBuffer();
}

function file(bytes: Uint8Array, name = "photo.jpg", type = "image/jpeg") {
  return new File([bytes as BlobPart], name, { type });
}

function upload(parts: [name: string, value: string | File][]) {
  const form = new FormData();
  for (const [name, value] of parts) form.append(name, value);
  return new Request("http://localhost/report", { method: "POST", body: form });
}

/** Runs an upload and returns what the report writer would receive. */
function receive(request: Request) {
  return withProblemReportUpload(
    {
      request,
      organizationId: "org-1",
      read: (fields) => fields.get("content"),
    },
    ({ input: content, photos }) => Promise.resolve({ content, photos })
  );
}

describe("withProblemReportUpload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.upload.mockImplementation((_bucket: string, path: string) =>
      Promise.resolve({ data: { path }, error: null })
    );
    mocks.remove.mockResolvedValue({ error: null });
  });

  it("stores a photo as a resized WebP and a square preview in the workspace's folder of the private bucket", async () => {
    const { content, photos } = await receive(
      upload([
        ["content", "Lens is cracked"],
        ["photo", file(await jpeg(), "../../org-2/evil.jpg")],
      ])
    );

    expect(content).toBe("Lens is cracked");
    expect(photos).toHaveLength(1);
    expect(photos[0].imagePath).toMatch(
      /^org-1\/problem-reports\/[a-z0-9]{24}\.webp$/
    );
    expect(photos[0].thumbnailPath).toBe(
      photos[0].imagePath.replace(".webp", "-thumbnail.webp")
    );

    expect(mocks.upload).toHaveBeenCalledTimes(2);
    const [[bucket, path, full, options], [, thumbPath, thumbnail]] =
      mocks.upload.mock.calls;
    expect(bucket).toBe("assets");
    expect(path).toBe(photos[0].imagePath);
    expect(thumbPath).toBe(photos[0].thumbnailPath);
    expect(options).toMatchObject({ contentType: "image/webp", upsert: false });

    const stored = await sharp(full).metadata();
    expect(stored).toMatchObject({ format: "webp", width: 1200 });
    const preview = await sharp(thumbnail).metadata();
    expect(preview).toMatchObject({ format: "webp", width: 240, height: 240 });
  });

  it("keeps the photos in the order they were attached", async () => {
    const { photos } = await receive(
      upload([
        ["photo", file(await jpeg(40, 40), "a.jpg")],
        ["content", "Lens is cracked"],
        ["photo", file(await jpeg(80, 40), "b.jpg")],
      ])
    );

    expect(photos).toHaveLength(2);
    // Told apart by width: neither is wide enough to be resized.
    const widthStoredAt = async (imagePath: string) => {
      const call = mocks.upload.mock.calls.find(
        ([, path]) => path === imagePath
      );
      return (await sharp(call?.[2] as Buffer).metadata()).width;
    };
    expect(await widthStoredAt(photos[0].imagePath)).toBe(40);
    expect(await widthStoredAt(photos[1].imagePath)).toBe(80);
  });

  it("reads a multipart form whose media type is spelled in another case", async () => {
    const sent = upload([
      ["content", "Lens is cracked"],
      ["photo", file(await jpeg(40, 40))],
    ]);
    const body = Buffer.from(await sent.arrayBuffer());
    const contentType = (sent.headers.get("content-type") ?? "").replace(
      "multipart/form-data",
      "Multipart/Form-Data"
    );

    const { content, photos } = await receive(
      new Request("http://localhost/report", {
        method: "POST",
        headers: { "content-type": contentType },
        body,
      })
    );

    expect(content).toBe("Lens is cracked");
    expect(photos).toHaveLength(1);
  });

  it("refuses a body over the total limit while reading it, before anything is stored", async () => {
    // Many text parts, each under the per-part limit.
    const megabyte = "x".repeat(1024 * 1024);
    const parts: [string, string][] = Array.from({ length: 14 }, (_, i) => [
      `note${i}`,
      megabyte,
    ]);

    await expect(
      receive(upload([["content", "Lens is cracked"], ...parts]))
    ).rejects.toMatchObject({
      status: 400,
      title: "Report too large",
      shouldBeCaptured: false,
    });
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("answers 400 to a multipart body it cannot read", async () => {
    await expect(
      receive(
        new Request("http://localhost/report", {
          method: "POST",
          headers: { "content-type": "multipart/form-data" },
          body: "not a form",
        })
      )
    ).rejects.toMatchObject({ status: 400, shouldBeCaptured: false });
  });

  it("reads a form without photos, multipart or not, and stores nothing", async () => {
    const multipart = await receive(upload([["content", "Lens is cracked"]]));
    const urlEncoded = await receive(
      new Request("http://localhost/report", {
        method: "POST",
        body: new URLSearchParams({ content: "Lens is cracked" }),
      })
    );

    expect(multipart).toEqual({ content: "Lens is cracked", photos: [] });
    expect(urlEncoded).toEqual({ content: "Lens is cracked", photos: [] });
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("skips the empty part an untouched file input sends, and files under any other field", async () => {
    const { photos } = await receive(
      upload([
        ["content", "Lens is cracked"],
        ["photo", file(new Uint8Array(), "")],
        ["avatar", file(await jpeg(40, 40))],
      ])
    );

    expect(photos).toEqual([]);
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("refuses a fourth file before any of them is stored", async () => {
    const small = await jpeg(40, 40);

    await expect(
      receive(
        upload([
          ["photo", file(small)],
          ["photo", file(small)],
          ["photo", file(small)],
          ["photo", file(small)],
        ])
      )
    ).rejects.toMatchObject({
      status: 400,
      message: "Attach at most 3 photos.",
      shouldBeCaptured: false,
    });

    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("refuses a file over the size limit", async () => {
    const tooLarge = new Uint8Array(PROBLEM_REPORT_MAX_PHOTO_BYTES + 1);

    await expect(
      receive(upload([["photo", file(tooLarge)]]))
    ).rejects.toMatchObject({
      status: 400,
      message: "Each photo must be 4 MB or smaller.",
      shouldBeCaptured: false,
    });
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("refuses a file that does not claim to be an image", async () => {
    await expect(
      receive(
        upload([
          ["photo", file(await jpeg(40, 40), "a.pdf", "application/pdf")],
        ])
      )
    ).rejects.toMatchObject({
      status: 400,
      message: "Photos must be image files.",
    });
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("refuses bytes that are not an image whatever type they claim, and leaves nothing stored", async () => {
    const html = new TextEncoder().encode("<script>alert(1)</script>");

    await expect(
      receive(upload([["photo", file(html, "a.png", "image/png")]]))
    ).rejects.toMatchObject({ status: 400, shouldBeCaptured: false });
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a file that only pretends to be an image",
      () => new TextEncoder().encode("<script>alert(1)</script>"),
      400,
    ],
    ["a photo storage could not take", () => jpeg(40, 40), 500],
  ])(
    "answers %s without the storage path or the bucket name",
    async (_case, bytes, status) => {
      mocks.upload.mockResolvedValue({
        data: null,
        error: new Error("storage is down"),
      });

      const refusal = await receive(
        upload([["photo", file(await bytes(), "a.png", "image/png")]])
      ).catch((cause: unknown) => cause);

      // What a route sends of an error: its message, title, label and
      // additionalData, the last merged with the route's own by makeShelfError.
      const reason = makeShelfError(refusal, { userId: "user-1" });
      const sent = JSON.stringify({
        message: reason.message,
        title: reason.title,
        label: reason.label,
        additionalData: reason.additionalData,
      });

      expect(reason.status).toBe(status);
      expect(reason.additionalData).toEqual({ userId: "user-1" });
      expect(sent).not.toContain("problem-reports");
      expect(sent).not.toContain("org-1");
      expect(sent).not.toContain("bucketName");
      expect(sent).not.toContain('"assets"');
    }
  );

  it("stores nothing when the text is refused, however many photos came with it", async () => {
    const refusal = new Error("empty");
    const save = vi.fn();

    await expect(
      withProblemReportUpload(
        {
          request: upload([
            ["photo", file(await jpeg(40, 40))],
            ["content", ""],
            ["photo", file(await jpeg(40, 40))],
          ]),
          organizationId: "org-1",
          read: () => {
            throw refusal;
          },
        },
        save
      )
    ).rejects.toBe(refusal);

    expect(mocks.upload).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("removes the stored photos when the report is refused after the upload, and passes the refusal on", async () => {
    const refusal = new Error("refused");

    await expect(
      withProblemReportUpload(
        {
          request: upload([["photo", file(await jpeg(40, 40))]]),
          organizationId: "org-1",
          read: () => null,
        },
        () => Promise.reject(refusal)
      )
    ).rejects.toBe(refusal);

    expect(mocks.remove).toHaveBeenCalledTimes(1);
    expect(mocks.remove.mock.calls[0][1]).toEqual(
      mocks.upload.mock.calls.map(([, path]) => path)
    );
  });

  it("removes the photo when only its preview failed to store", async () => {
    mocks.upload.mockImplementation((_bucket: string, path: string) =>
      Promise.resolve(
        path.includes("thumbnail")
          ? { data: null, error: new Error("storage is down") }
          : { data: { path }, error: null }
      )
    );

    await expect(
      receive(upload([["photo", file(await jpeg(40, 40))]]))
    ).rejects.toBeDefined();

    const [, removed] = mocks.remove.mock.calls[0];
    expect(removed).toHaveLength(2);
    expect(removed[0]).toMatch(/^org-1\/problem-reports\//);
  });
});

describe("removeProblemReportPhotoFiles", () => {
  beforeEach(() => vi.clearAllMocks());

  it("asks storage for nothing when there is nothing to remove", async () => {
    await removeProblemReportPhotoFiles([]);

    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("logs a failed removal and never rejects", async () => {
    mocks.remove.mockResolvedValue({ error: new Error("storage is down") });

    await expect(
      removeProblemReportPhotoFiles([
        { imagePath: "org-1/problem-reports/a.webp", thumbnailPath: "t.webp" },
      ])
    ).resolves.toBeUndefined();
    expect(mocks.loggerError).toHaveBeenCalledTimes(1);
  });
});

describe("getProblemReportPhotosDeletedWith", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reads the photos of the reports on the assets, in the workspace", async () => {
    mocks.findMany.mockResolvedValue([]);

    await getProblemReportPhotosDeletedWith({
      organizationId: "org-1",
      assetIds: ["asset-1", "asset-2"],
    });

    expect(mocks.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: "org-1",
        problemReport: { assetId: { in: ["asset-1", "asset-2"] } },
      },
      select: { imagePath: true, thumbnailPath: true },
    });
  });

  it("reads the photos of the report a history note carries, in the workspace", async () => {
    mocks.findMany.mockResolvedValue([]);

    await getProblemReportPhotosDeletedWith({
      organizationId: "org-1",
      noteId: "note-1",
    });

    expect(mocks.findMany).toHaveBeenCalledWith({
      where: { organizationId: "org-1", problemReport: { noteId: "note-1" } },
      select: { imagePath: true, thumbnailPath: true },
    });
  });

  it("throws when the read fails, so nothing is deleted while the files cannot be found", async () => {
    mocks.findMany.mockRejectedValue(new Error("database is down"));

    await expect(
      getProblemReportPhotosDeletedWith({
        organizationId: "org-1",
        noteId: "note-1",
      })
    ).rejects.toThrow("database is down");
  });
});

describe("readProblemReportPhoto", () => {
  const ids = {
    photoId: "photo-1",
    reportId: "report-1",
    organizationId: "org-1",
  };
  const row = {
    imagePath: "org-1/problem-reports/a.webp",
    thumbnailPath: "org-1/problem-reports/a-thumbnail.webp",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.download.mockResolvedValue({ data: new Blob(["x"]), error: null });
  });

  it("matches the photo on itself, its report and the reader's workspace together", async () => {
    mocks.findFirst.mockResolvedValue(row);

    await readProblemReportPhoto({ ...ids, size: "full" });

    expect(mocks.findFirst).toHaveBeenCalledWith({
      where: {
        id: "photo-1",
        problemReportId: "report-1",
        organizationId: "org-1",
      },
      select: { imagePath: true, thumbnailPath: true },
    });
  });

  it.each([
    ["full", row.imagePath],
    ["thumbnail", row.thumbnailPath],
  ] as const)(
    "reads the %s file from the private bucket",
    async (size, path) => {
      mocks.findFirst.mockResolvedValue(row);

      await readProblemReportPhoto({ ...ids, size });

      expect(mocks.download.mock.calls).toEqual([["assets", path]]);
    }
  );

  it("answers 404 and reads no file when the photo is not on that report in the workspace", async () => {
    mocks.findFirst.mockResolvedValue(null);

    await expect(
      readProblemReportPhoto({ ...ids, size: "full" })
    ).rejects.toMatchObject({ status: 404, shouldBeCaptured: false });
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it("never reads a path outside the reader's workspace folder, even from a matching row", async () => {
    mocks.findFirst.mockResolvedValue({
      imagePath: "org-2/problem-reports/a.webp",
      thumbnailPath: "user-9/asset-9/main-image.webp",
    });

    for (const size of ["full", "thumbnail"] as const) {
      await expect(
        readProblemReportPhoto({ ...ids, size })
      ).rejects.toMatchObject({ status: 404 });
    }
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it("answers 404 when the file is gone", async () => {
    mocks.findFirst.mockResolvedValue(row);
    mocks.download.mockResolvedValue({
      data: null,
      error: new Error("Object not found"),
    });

    await expect(
      readProblemReportPhoto({ ...ids, size: "full" })
    ).rejects.toMatchObject({ status: 404 });
  });
});
