/**
 * Out-of-Service Messages
 *
 * The toasts for taking assets out of service, single and bulk, for putting
 * them back in bulk, and the "still out of service" sentence the reinstate and
 * custody release toasts share. Putting one asset back is answered with
 * `PUT_BACK_IN_SERVICE_RESULT` from `@shelf/labels`, which the phone shares.
 * Pure, so every route words the same outcome the same way and the wording is
 * tested without a request.
 *
 * @see {@link file://./../../routes/_layout+/assets.$assetId.tsx} single intents
 * @see {@link file://./../../routes/api+/assets.bulk-out-of-service.ts} bulk route
 * @see {@link file://./out-of-service.server.ts} where the counts come from
 */

/**
 * Selected assets a bulk change left as they were, by why.
 *
 * Skipped rows are not errors: a bulk change acts on what it can and reports
 * the rest, as bulk archive does.
 */
export type OutOfServiceSkipCounts = {
  /** Quantity-tracked assets: only individual assets have the state. */
  quantityTracked: number;
  /** Archived assets: frozen until reinstated. */
  archived: number;
  /** Assets already in the requested state. */
  unchanged: number;
  /** Assets deleted while the change was running. */
  deleted: number;
};

/** Which way a bulk change goes. */
type Direction = "take-out" | "put-back";

/**
 * The sentence that says model reservations are now short, or "" when none
 * are. No booking is changed and nothing is asked: the booking page shows the
 * shortfall to whoever opens it.
 *
 * @param count - Book-by-model reservations of the affected models that are
 *   short now, or null when they could not be counted
 * @returns A leading-space sentence, or ""
 */
function modelReservationsShortNote(count: number | null): string {
  if (count === null || count <= 0) return "";
  return count === 1
    ? " 1 model reservation is now short of units."
    : ` ${count} model reservations are now short of units.`;
}

/**
 * The sentence that says how many of the assets an action changed are still
 * out of service, or "" when none are. Reinstating and releasing custody both
 * leave the state as it is, so their toasts say it instead of "available".
 *
 * @param count - Changed assets that are still out of service
 * @param changed - Assets the action changed, for "It" or "N of them"
 * @returns The sentence, or ""
 */
export function stillOutOfServiceSentence(
  count: number,
  changed: number
): string {
  if (count <= 0) return "";
  if (changed === 1) return "It is still out of service.";
  return count === 1
    ? "1 of them is still out of service."
    : `${count} of them are still out of service.`;
}

/**
 * Title and message for taking one asset out of service.
 *
 * @param args.modelReservationsShort - Book-by-model reservations of the
 *   affected models that are short now
 */
export function takeOutOfServiceMessage({
  modelReservationsShort,
}: {
  modelReservationsShort: number | null;
}): { title: string; message: string } {
  return {
    title: "Asset out of service",
    message: `Nothing new can start on it until it is put back in service.${modelReservationsShortNote(
      modelReservationsShort
    )}`,
  };
}

/**
 * Names the skipped rows by reason: "2 quantity-tracked, 1 archived, 3
 * already out of service and 1 deleted".
 *
 * @param skipped - The per-reason counts, at least one above zero
 * @param direction - Which way the change went, for the "already" wording
 */
function skippedReasons(
  skipped: OutOfServiceSkipCounts,
  direction: Direction
): string {
  const parts = [
    skipped.quantityTracked > 0 &&
      `${skipped.quantityTracked} quantity-tracked`,
    skipped.archived > 0 && `${skipped.archived} archived`,
    skipped.unchanged > 0 &&
      `${skipped.unchanged} already ${
        direction === "take-out" ? "out of service" : "in service"
      }`,
    skipped.deleted > 0 && `${skipped.deleted} deleted`,
  ].filter((part): part is string => Boolean(part));
  if (parts.length === 1) return parts[0];
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * Title, message and tone for a bulk take-out or put-back.
 *
 * A run that changed nothing is not a success, so it does not get the green
 * toast: it says nothing changed and why.
 *
 * @param args.direction - "take-out" or "put-back"
 * @param args.changed - Assets this run changed
 * @param args.skipped - Selected assets left as they were, by why
 * @param args.modelReservationsShort - Book-by-model reservations of the
 *   affected models that are short now (take-out only)
 */
export function bulkOutOfServiceResultMessage({
  direction,
  changed,
  skipped,
  modelReservationsShort = 0,
}: {
  direction: Direction;
  changed: number;
  skipped: OutOfServiceSkipCounts;
  modelReservationsShort?: number | null;
}): { title: string; message: string; success: boolean } {
  const verb =
    direction === "take-out" ? "taken out of service" : "put back in service";
  const skippedCount =
    skipped.quantityTracked +
    skipped.archived +
    skipped.unchanged +
    skipped.deleted;
  const skippedNote =
    skippedCount > 0
      ? ` ${skippedCount} skipped (${skippedReasons(skipped, direction)}).`
      : "";

  if (changed === 0) {
    return {
      title: "Nothing changed",
      message: `None of the selected assets could be ${verb}.${skippedNote}`,
      success: false,
    };
  }

  return {
    title:
      direction === "take-out"
        ? "Assets out of service"
        : "Assets back in service",
    message: `${changed} ${
      changed === 1 ? "asset" : "assets"
    } ${verb}.${skippedNote}${
      direction === "take-out"
        ? modelReservationsShortNote(modelReservationsShort)
        : ""
    }`,
    success: true,
  };
}
