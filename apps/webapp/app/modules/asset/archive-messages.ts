/**
 * Archive Messages
 *
 * The success messages for archiving and reinstating assets, single and bulk.
 * Reinstating leaves an out-of-service asset out of service, and the
 * reinstate messages say so.
 * Pure, so every route words the same outcome the same way and the wording is
 * tested without a request.
 *
 * @see {@link file://./../../routes/_layout+/assets.$assetId.tsx} single archive
 * @see {@link file://./../../routes/api+/assets.bulk-archive.ts} bulk archive
 * @see {@link file://./../../routes/api+/mobile+/asset.archive.ts} phone archive
 */
import { reinstatedOutOfServiceSentence } from "@shelf/labels";
import { stillOutOfServiceSentence } from "./out-of-service-messages";

/** A draft booking that still holds an archived asset. */
type DraftBooking = { id: string; name: string };

/** How many draft bookings a message names before summarising the rest. */
const NAMED_DRAFTS = 2;

/**
 * The sentence that tells the archiver a draft still holds what they archived.
 * The draft can't be reserved until the asset is removed or reinstated, and
 * its owner would otherwise find out only at Reserve.
 *
 * @param drafts - Draft bookings holding the archived assets
 * @param count - How many assets were archived, for "it" or "they"
 * @returns A leading-space sentence, or "" when no draft holds them
 */
export function draftBookingsNote(drafts: DraftBooking[], count = 1): string {
  if (drafts.length === 0) return "";

  const subject = count === 1 ? "It is" : "Some are";
  const them = count === 1 ? "it is" : "they are";
  const named = drafts.slice(0, NAMED_DRAFTS).map((d) => `"${d.name}"`);
  const rest = drafts.length - named.length;
  const list =
    rest > 0 ? `${named.join(", ")} and ${rest} more` : named.join(" and ");

  return drafts.length === 1
    ? ` ${subject} still in the draft booking ${list}, which can't be reserved until ${them} removed.`
    : ` ${subject} still in ${drafts.length} draft bookings (${list}), which can't be reserved until ${them} removed.`;
}

/**
 * The message after archiving one asset: what archiving does, and the note on
 * any draft booking that still holds it. The web toast and the phone's
 * `POST /api/mobile/asset/archive` answer both use it, so the two read alike.
 *
 * @param drafts - Draft bookings holding the archived asset
 * @returns The full message, ending with the draft note when there is one
 */
export function archivedAssetMessage(drafts: DraftBooking[]): string {
  return `The asset is hidden from your lists and can't be booked. You can reinstate it any time.${draftBookingsNote(
    drafts
  )}`;
}

/**
 * The message for reinstating one asset. Archiving changes neither the
 * "available for bookings" switch nor the out-of-service state, so a
 * reinstated asset keeps both, and the message says which still holds it
 * back. Out of service is named first: it blocks custody too. Putting it back
 * is offered as the way to book it only when the switch allows booking.
 *
 * @param args.availableToBook - The asset's "available for bookings" switch
 * @param args.outOfService - Whether the asset is still out of service
 */
export function reinstateMessage({
  availableToBook,
  outOfService,
}: {
  availableToBook: boolean;
  outOfService: boolean;
}): string {
  if (outOfService) {
    return `The asset is active again. ${reinstatedOutOfServiceSentence({
      availableToBook,
    })}`;
  }
  return availableToBook
    ? "The asset is active again and available to book."
    : "The asset is active again. It is still marked as unavailable for bookings.";
}

/**
 * The sentence that says some reinstated assets are still out of service, or
 * "" when none are.
 *
 * @param count - Reinstated assets that are still out of service
 * @param reinstated - Assets reinstated, for "it" or "N of them"
 * @returns A leading-space sentence, or ""
 */
function stillOutOfServiceNote(count: number, reinstated: number): string {
  const sentence = stillOutOfServiceSentence(count, reinstated);
  return sentence ? ` ${sentence}` : "";
}

/**
 * Title, message and tone for a bulk archive or reinstate.
 *
 * A run that changed nothing is not a success, so it does not get the green
 * "archived" toast: it says nothing changed and why rows are skipped.
 *
 * @param args.action - "archive" or "reinstate"
 * @param args.changed - Assets archived or reinstated by this run
 * @param args.skipped - Selected assets left as they were
 * @param args.draftBookings - Drafts holding the archived assets (archive only)
 * @param args.stillOutOfService - Reinstated assets that are still out of
 *   service (reinstate only)
 */
export function bulkArchiveResultMessage({
  action,
  changed,
  skipped,
  draftBookings = [],
  stillOutOfService = 0,
}: {
  action: "archive" | "reinstate";
  changed: number;
  skipped: number;
  draftBookings?: DraftBooking[];
  stillOutOfService?: number;
}): { title: string; message: string; success: boolean } {
  const verb = action === "archive" ? "archived" : "reinstated";
  const skipReason =
    action === "archive"
      ? "checked out, in custody, in a reserved or checked-out booking, quantity-tracked, or already archived"
      : "not archived, or in a kit that is in custody or checked out";

  if (changed === 0) {
    return {
      title: `Nothing ${verb}`,
      message: `None of the ${skipped} selected ${
        skipped === 1 ? "asset" : "assets"
      } could be ${verb} (${skipReason}).`,
      success: false,
    };
  }

  const counts =
    skipped > 0
      ? `${changed} ${verb}, ${skipped} skipped (${skipReason}).`
      : `${changed} ${changed === 1 ? "asset" : "assets"} ${verb}.`;

  return {
    title: action === "archive" ? "Assets archived" : "Assets reinstated",
    message: `${counts}${
      action === "archive"
        ? draftBookingsNote(draftBookings, changed)
        : stillOutOfServiceNote(stillOutOfService, changed)
    }`,
    success: true,
  };
}
