/**
 * GET /api/problem-reports/:reportId/photos/:photoId
 *
 * Serves one photo of a problem report (an issue), or its square preview with
 * `?size=thumbnail`. This is the only way to a report photo: the files are in
 * a private bucket and no URL to one is ever handed out.
 *
 * The reader needs `problemReport: read` (the roles that are emailed about a
 * report). The photo is matched on the photo, its report and the reader's
 * workspace together, so an id from another workspace answers 404.
 *
 * The answer is `no-store`: no cache keeps it, the reader's own browser
 * included, so every view is a request the permission check answers. A
 * browser shared by two accounts never shows one of them the other's photo.
 *
 * @see {@link file://../../modules/problem-report/photos.server.ts}
 * @see {@link file://../../components/problem-report/report-photos.tsx}
 */
import { data, type LoaderFunctionArgs } from "react-router";
import { z } from "zod";
import { readProblemReportPhoto } from "~/modules/problem-report/photos.server";
import { makeShelfError } from "~/utils/error";
import { error, getParams } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";

/**
 * Streams the photo's WebP bytes.
 *
 * @throws A 403 response for a member without `problemReport: read`, a 404
 *   response when the photo is not on that report in their workspace
 */
export async function loader({ context, request, params }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;
  const { reportId, photoId } = getParams(
    params,
    z.object({ reportId: z.string(), photoId: z.string() }),
    { additionalData: { userId } }
  );

  try {
    const { organizationId } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.problemReport,
      action: PermissionAction.read,
    });

    const size =
      new URL(request.url).searchParams.get("size") === "thumbnail"
        ? "thumbnail"
        : "full";

    const photo = await readProblemReportPhoto({
      photoId,
      reportId,
      organizationId,
      size,
    });

    return new Response(photo, {
      headers: {
        // Every stored photo is re-encoded as WebP; the type is ours, not
        // the uploader's.
        "Content-Type": "image/webp",
        "Content-Length": String(photo.size),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": "inline",
      },
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, reportId, photoId });
    throw data(error(reason), { status: reason.status });
  }
}
