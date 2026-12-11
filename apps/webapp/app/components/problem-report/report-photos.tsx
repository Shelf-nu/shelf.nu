/**
 * Problem Report Photos
 *
 * The photos a member attached to an issue, as a row of square thumbnails.
 * Each thumbnail is a link that opens the full photo in a new tab. Both the
 * thumbnail and the full photo come from the photo route, which checks the
 * reader's grant on every request.
 *
 * @see {@link file://./photo-url.ts}
 * @see {@link file://./report-details-dialog.tsx}
 * @see {@link file://../assets/asset-problem-reports-card.tsx}
 */
import type { ProblemReportListItem } from "~/modules/problem-report/list.server";
import { tw } from "~/utils/tw";
import { problemReportPhotoUrl } from "./photo-url";

/** Edge of a drawn thumbnail in pixels; the stored preview is three times it. */
const THUMBNAIL_EDGE = 80;

/** Props for {@link ProblemReportPhotos}. */
export type ProblemReportPhotosProps = {
  /** The report the photos belong to. */
  reportId: string;
  /** The report's photos, in the order the member attached them. */
  photos: ProblemReportListItem["photos"];
  /** The asset the report is about; names each photo for screen readers. */
  assetTitle: string;
  /** Extra classes for the list, such as its spacing in the parent. */
  className?: string;
};

/**
 * The thumbnails of a report's photos, or nothing when it has none.
 *
 * @param props - See {@link ProblemReportPhotosProps}
 */
export function ProblemReportPhotos({
  reportId,
  photos,
  assetTitle,
  className,
}: ProblemReportPhotosProps) {
  if (photos.length === 0) return null;

  return (
    <ul className={tw("flex flex-wrap gap-2", className)}>
      {photos.map((photo, index) => (
        <li key={photo.id}>
          <a
            href={problemReportPhotoUrl(reportId, photo.id)}
            target="_blank"
            rel="noreferrer"
            className="block rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-500"
          >
            {/* Fixed width and height reserve the space before the image
                arrives, so the text around it does not move. */}
            <img
              src={problemReportPhotoUrl(reportId, photo.id, "thumbnail")}
              // Screen readers already say it is an image, so the words
              // "photo" and "image" stay out of the alt text.
              alt={`Issue on ${assetTitle}, ${index + 1} of ${photos.length}`}
              width={THUMBNAIL_EDGE}
              height={THUMBNAIL_EDGE}
              loading="lazy"
              className="size-20 rounded border bg-gray-50 object-cover"
            />
            <span className="sr-only"> (opens full size in a new tab)</span>
          </a>
        </li>
      ))}
    </ul>
  );
}
