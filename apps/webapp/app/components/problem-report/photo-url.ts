/**
 * Problem Report Photo URL
 *
 * Where the browser fetches a photo attached to a problem report (an issue).
 * The photo route is the only way to a report photo: it checks
 * `problemReport: read` on every request, and the files sit in a private
 * bucket with no public or signed URL. Build every photo link with this
 * helper so no view points anywhere else.
 *
 * @see {@link file://../../routes/api+/problem-reports.$reportId.photos.$photoId.ts}
 * @see {@link file://./report-photos.tsx}
 */
import type { ProblemReportPhotoSize } from "~/modules/problem-report/photos.server";

/**
 * The URL of one report photo.
 *
 * @param reportId - The report the photo is attached to
 * @param photoId - The photo
 * @param size - `"full"` (the default) for the photo at most 1200 pixels wide,
 *   `"thumbnail"` for its 240 pixel square preview
 * @returns A same-origin path to the photo route
 */
export function problemReportPhotoUrl(
  reportId: string,
  photoId: string,
  size: ProblemReportPhotoSize = "full"
): string {
  const path = `/api/problem-reports/${encodeURIComponent(
    reportId
  )}/photos/${encodeURIComponent(photoId)}`;
  return size === "thumbnail" ? `${path}?size=thumbnail` : path;
}
