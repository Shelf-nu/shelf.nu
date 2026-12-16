/**
 * Problem Report Photos
 *
 * The photos a member attaches to "Report an issue": receiving them with the
 * report's form, storing them, reading one back and removing the files.
 *
 * The files live in the private `assets` storage bucket under
 * `<organizationId>/problem-reports/`, and the `ProblemReportPhoto` rows hold
 * their object paths. No URL to a file is ever stored or sent to a browser:
 * the only way to a photo is {@link readProblemReportPhoto}, behind a route
 * that checks `problemReport: read`. A member who may send a report (every
 * role) may not be allowed to see it afterwards, their own photos included.
 *
 * Limits, all enforced here while the request is read: at most
 * `PROBLEM_REPORT_MAX_PHOTOS` files, each at most
 * {@link PROBLEM_REPORT_MAX_PHOTO_BYTES}, each a real image (decided from the
 * bytes, not the declared type). Every photo is re-encoded as WebP at most
 * 1200 pixels wide, which also drops its metadata (location included).
 *
 * @see {@link file://./service.server.ts} - saves the rows with the report
 * @see {@link file://../../routes/api+/problem-reports.$reportId.photos.$photoId.ts}
 */
import { Readable } from "node:stream";
import {
  FormDataParseError,
  MaxFilesExceededError,
  parseFormData,
  type FileUpload,
} from "@remix-run/form-data-parser";
import {
  PROBLEM_REPORT_MAX_PHOTO_MEGABYTES,
  PROBLEM_REPORT_MAX_PHOTOS,
  PROBLEM_REPORT_MESSAGES,
} from "@shelf/labels";
import { db } from "~/database/db.server";
import { getSupabaseAdmin } from "~/integrations/supabase/client";
import { isLikeShelfError, ShelfError } from "~/utils/error";
import { getMaxFileSizeExceededError } from "~/utils/form-data-parse-errors.server";
import { id } from "~/utils/id/id.server";
import { Logger } from "~/utils/logger";
import {
  findShelfErrorInCause,
  getThumbnailStoragePath,
  uploadFile,
} from "~/utils/storage.server";

const label = "Assets";

/** The private storage bucket the photos live in. */
const PHOTOS_BUCKET = "assets";

/** The multipart field every photo of a report is sent under. */
export const PROBLEM_REPORT_PHOTO_FIELD = "photo";

/** Largest photo file accepted, as uploaded. */
export const PROBLEM_REPORT_MAX_PHOTO_BYTES =
  PROBLEM_REPORT_MAX_PHOTO_MEGABYTES * 1024 * 1024;

/** Edge of the square preview, in pixels: twice the size it is drawn at. */
const THUMBNAIL_SIZE = 240;

/**
 * The most bytes one report request may carry: every photo at its limit, plus
 * room for the text and the multipart framing. The parser's own limits are
 * per part, so without this a body of many parts would be read whole.
 */
const MAX_FORM_BYTES =
  PROBLEM_REPORT_MAX_PHOTOS * PROBLEM_REPORT_MAX_PHOTO_BYTES + 1024 * 1024;

/** The most object paths the storage API removes in one request. */
const MAX_FILES_PER_REMOVE = 1000;

/** The two stored files of one photo, as object paths in the bucket. */
export type StoredProblemReportPhoto = {
  imagePath: string;
  thumbnailPath: string;
};

/** Which of a photo's two files to read. */
export type ProblemReportPhotoSize = "full" | "thumbnail";

/**
 * The folder a workspace's report photos are stored in. Every read checks a
 * row's path against it, so a row can never hand out another workspace's file.
 *
 * @param organizationId - The workspace
 * @returns The object path prefix, ending in `/`
 */
export function problemReportPhotoFolder(organizationId: string) {
  return `${organizationId}/problem-reports/`;
}

/**
 * Reads a "Report an issue" form, checks its text, stores its photos, and
 * hands both to `use`. When anything after the first stored file throws, every
 * file stored for this request is removed again, so a refused report leaves
 * nothing in storage.
 *
 * The order is the point: `read` runs on the text fields before any photo is
 * decoded or stored, so a report that would be refused for its text costs no
 * image work. Until then the photos are held in memory, which the count and
 * size limits bound.
 *
 * Call it only for a member already admitted to send a report
 * (`admitProblemReport`).
 *
 * A request that is not multipart (the form sent without photos by a client
 * that does not use multipart) is read as a plain form with no photos.
 *
 * @param args.request - The request carrying the form
 * @param args.organizationId - The reporter's workspace; names the folder
 * @param args.read - Validates the text fields and returns what `use` needs
 *   from them. Throws to refuse the report before anything is stored
 * @param use - Saves the report. Receives what `read` returned and the stored
 *   photos in the order they were attached
 * @returns What `use` returned
 * @throws {ShelfError} 400 for more than `PROBLEM_REPORT_MAX_PHOTOS` files, a
 *   file over the size limit, or a file that is not a readable image; or
 *   whatever `read` or `use` throws
 */
export async function withProblemReportUpload<TInput, TResult>(
  {
    request,
    organizationId,
    read,
  }: {
    request: Request;
    organizationId: string;
    read: (fields: FormData) => TInput;
  },
  use: (form: {
    input: TInput;
    photos: StoredProblemReportPhoto[];
  }) => Promise<TResult>
): Promise<TResult> {
  /** The attached photos, in order, held until the text is accepted. */
  const attached: Buffer[] = [];

  const hold = async (upload: FileUpload) => {
    // Files under any other field are never stored or returned.
    if (upload.fieldName !== PROBLEM_REPORT_PHOTO_FIELD) return undefined;
    // An empty file input still sends one nameless, empty file part.
    if (upload.size === 0) return undefined;
    if (!upload.type.startsWith("image/")) {
      throw new ShelfError({
        cause: null,
        title: "Not an image",
        message: PROBLEM_REPORT_MESSAGES.PHOTO_NOT_IMAGE,
        label,
        status: 400,
        shouldBeCaptured: false,
      });
    }
    attached.push(Buffer.from(await upload.arrayBuffer()));
    return undefined;
  };

  const input = read(await readForm(request, hold));

  /** Every path this request may have written, registered before the write. */
  const photos: StoredProblemReportPhoto[] = [];
  try {
    for (const bytes of attached) {
      // The name is ours alone: nothing the client sent reaches the path.
      const imagePath = `${problemReportPhotoFolder(organizationId)}${id(
        24
      )}.webp`;
      // Registered first, so a failure halfway through the two uploads still
      // removes whichever file was written.
      photos.push({
        imagePath,
        thumbnailPath: getThumbnailStoragePath(imagePath),
      });

      await uploadFile(Readable.from([bytes]), {
        filename: imagePath,
        // `uploadFile` always re-encodes to WebP, whatever was sent.
        contentType: "image/webp",
        bucketName: PHOTOS_BUCKET,
        resizeOptions: { width: 1200, withoutEnlargement: true },
        generateThumbnail: true,
        thumbnailSize: THUMBNAIL_SIZE,
      }).catch((cause: unknown) => {
        throw withoutStorageDetail(cause);
      });
    }
    return await use({ input, photos });
  } catch (cause) {
    await removeProblemReportPhotoFiles(photos);
    throw cause;
  }
}

/**
 * A failed photo upload as the reporter may see it. `uploadFile` puts the
 * object path and the bucket name in its error's `additionalData`, and an
 * error's `additionalData` is part of the response a route sends, so the
 * error thrown from here carries none. The original stays as the `cause`,
 * which is logged on the server and never sent.
 *
 * @param cause - What `uploadFile` threw
 * @returns The refusal (an unreadable image keeps its own 400 and message) or
 *   a plain failure, with no storage detail on it
 */
function withoutStorageDetail(cause: unknown) {
  const refusal =
    isLikeShelfError(cause) && cause.status === 400 ? cause : null;
  return new ShelfError({
    cause,
    title: refusal?.title,
    message: refusal?.message ?? PROBLEM_REPORT_MESSAGES.FAILED,
    label,
    status: refusal ? 400 : 500,
    shouldBeCaptured: refusal ? false : undefined,
  });
}

/**
 * The request with its body cut off at {@link MAX_FORM_BYTES}, counted as it
 * is read (a `Content-Length` header is the sender's claim, not a limit), and
 * with the multipart media type in the spelling the parser recognises: media
 * types are case-insensitive, and the parser treats any other spelling as a
 * plain form whose files it never hands to the upload handler.
 *
 * @param request - The request carrying the form
 * @returns The request to parse, and whether reading it hit the limit
 */
function boundedFormRequest(request: Request) {
  let received = 0;
  let exceeded = false;
  if (!request.body) return { bounded: request, wasCutOff: () => exceeded };

  const body = request.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > MAX_FORM_BYTES) {
          exceeded = true;
          controller.error(new Error("Report form over the size limit"));
          return;
        }
        controller.enqueue(chunk);
      },
    })
  );
  const headers = new Headers(request.headers);
  const contentType = headers.get("content-type");
  if (contentType) {
    headers.set(
      "content-type",
      // Only the media type: the boundary parameter is case-sensitive.
      contentType.replace(/^\s*multipart\/form-data/i, "multipart/form-data")
    );
  }
  const bounded = new Request(request.url, {
    method: request.method,
    headers,
    body,
    // Required by Node for a streamed request body.
    duplex: "half",
  } as RequestInit);
  return { bounded, wasCutOff: () => exceeded };
}

/**
 * Parses the form with the photo limits, and turns the parser's own failures
 * into refusals the member can act on.
 */
async function readForm(
  request: Request,
  store: (upload: FileUpload) => Promise<string | undefined>
) {
  const { bounded, wasCutOff } = boundedFormRequest(request);
  try {
    return await parseFormData(
      bounded,
      {
        maxFileSize: PROBLEM_REPORT_MAX_PHOTO_BYTES,
        maxFiles: PROBLEM_REPORT_MAX_PHOTOS,
      },
      store
    );
  } catch (cause) {
    const refusal = (title: string, message: string) =>
      new ShelfError({
        cause,
        title,
        message,
        label,
        status: 400,
        shouldBeCaptured: false,
      });

    if (wasCutOff()) {
      throw refusal(
        "Report too large",
        PROBLEM_REPORT_MESSAGES.PHOTO_TOO_LARGE
      );
    }
    if (cause instanceof MaxFilesExceededError) {
      throw refusal("Too many photos", PROBLEM_REPORT_MESSAGES.TOO_MANY_PHOTOS);
    }
    if (getMaxFileSizeExceededError(cause)) {
      throw refusal("Photo too large", PROBLEM_REPORT_MESSAGES.PHOTO_TOO_LARGE);
    }
    // The parser wraps what the upload threw; the wrapped refusal (not an
    // image) is the answer.
    const nested = findShelfErrorInCause(cause);
    if (nested) throw nested;
    // What is left of the parser's own errors is a body it could not read (no
    // boundary, a part cut short): the sender's mistake, not the server's.
    if (cause instanceof FormDataParseError) {
      throw refusal("Unreadable form", PROBLEM_REPORT_MESSAGES.FAILED);
    }

    throw new ShelfError({
      cause,
      message: PROBLEM_REPORT_MESSAGES.FAILED,
      label,
    });
  }
}

/**
 * Removes stored photo files. Best effort: a failure is logged and never
 * rejects, because the caller's own work (a refusal, a delete) has already
 * been decided and a stale file can be removed later. A path that no longer
 * exists is not an error.
 *
 * @param photos - The photos whose two files to remove
 */
export async function removeProblemReportPhotoFiles(
  photos: StoredProblemReportPhoto[]
): Promise<void> {
  const paths = photos.flatMap((photo) => [
    photo.imagePath,
    photo.thumbnailPath,
  ]);

  for (let i = 0; i < paths.length; i += MAX_FILES_PER_REMOVE) {
    const chunk = paths.slice(i, i + MAX_FILES_PER_REMOVE);
    try {
      const { error } = await getSupabaseAdmin()
        .storage.from(PHOTOS_BUCKET)
        .remove(chunk);
      if (error) throw error;
    } catch (cause) {
      Logger.error(
        new ShelfError({
          cause,
          message: "Failed to remove problem report photo files",
          // The count traces the failure without logging the object keys.
          additionalData: { fileCount: chunk.length },
          label,
        })
      );
    }
  }
}

/**
 * The stored photos of every report the given rows will take with them when
 * they are deleted. Deleting a report's history note or its asset deletes the
 * report and its photo rows through the database's cascades, which leaves the
 * files behind: read them with this before the delete, and pass the result
 * to {@link removeProblemReportPhotoFiles} once the delete has committed.
 *
 * @param args.organizationId - The workspace the rows are deleted from
 * @param args.assetIds - Assets about to be deleted
 * @param args.noteId - A history note about to be deleted
 * @returns The photos to remove afterwards
 * @throws When the read fails. The caller must not delete then:
 *   once the rows are gone nothing knows where their files are
 */
export function getProblemReportPhotosDeletedWith({
  organizationId,
  assetIds,
  noteId,
}: {
  organizationId: string;
} & (
  | { assetIds: string[]; noteId?: undefined }
  | { noteId: string; assetIds?: undefined }
)): Promise<StoredProblemReportPhoto[]> {
  // Not caught: the caller's own handling of a failed delete covers it.
  return db.problemReportPhoto.findMany({
    where: {
      organizationId,
      problemReport: assetIds ? { assetId: { in: assetIds } } : { noteId },
    },
    select: { imagePath: true, thumbnailPath: true },
  });
}

/**
 * Reads one photo of one report for a member of the report's workspace.
 *
 * The caller must already hold `problemReport: read` in `organizationId`.
 * Both ids come from the URL, so the row is matched on the photo, its report
 * and the workspace together, and the stored path must sit in that
 * workspace's folder before any byte is read.
 *
 * @param args.photoId - The photo, from the URL
 * @param args.reportId - The report it must belong to, from the URL
 * @param args.organizationId - The reader's workspace
 * @param args.size - The stored photo or its square preview
 * @returns The WebP bytes
 * @throws {ShelfError} 404 when there is no such photo on that report in the
 *   workspace, with one message for every reason so ids cannot be probed
 */
export async function readProblemReportPhoto({
  photoId,
  reportId,
  organizationId,
  size,
}: {
  photoId: string;
  reportId: string;
  organizationId: string;
  size: ProblemReportPhotoSize;
}): Promise<Blob> {
  const notFound = (cause: unknown) =>
    new ShelfError({
      cause,
      title: "Photo not found",
      message: "This photo does not exist or you cannot see it.",
      additionalData: { photoId, reportId, organizationId },
      label,
      status: 404,
      shouldBeCaptured: false,
    });

  const photo = await db.problemReportPhoto.findFirst({
    where: { id: photoId, problemReportId: reportId, organizationId },
    select: { imagePath: true, thumbnailPath: true },
  });
  if (!photo) throw notFound(null);

  const path = size === "thumbnail" ? photo.thumbnailPath : photo.imagePath;
  if (!path.startsWith(problemReportPhotoFolder(organizationId))) {
    throw notFound(null);
  }

  const { data, error } = await getSupabaseAdmin()
    .storage.from(PHOTOS_BUCKET)
    .download(path);
  if (error || !data) throw notFound(error);

  return data;
}
