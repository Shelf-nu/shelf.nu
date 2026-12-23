/**
 * Out-of-Service Fields
 *
 * The shape every status badge caller hands {@link AssetStatusBadge} for the
 * out-of-service state, and the rule that picks what the badge's status slot
 * shows. Pure and client-safe.
 *
 * The badge takes the three columns as one REQUIRED prop whose keys are all
 * required, so a caller that does not pass them does not build. A query that
 * forgot to fetch them still compiles wherever its rows are typed loosely (raw
 * SQL, calendar projections, casts), and then a key is `undefined` at runtime.
 * {@link readOutOfServiceFields} treats that as the programming error it is:
 * it throws outside production and logs in production, so a missing select is
 * loud rather than silently drawn as "in service".
 *
 * @see {@link file://./asset-status-badge.tsx}
 * @see {@link file://../../../../../../packages/labels/index.d.ts} assetDisplayState
 */
import { AssetStatus } from "@prisma/client";
import { assetDisplayState, isOutOfService } from "@shelf/labels";
import type { ExtendedAssetStatus } from "~/utils/booking-assets";
import { Logger } from "~/utils/logger";

/**
 * An asset's out-of-service state as the badge reads it. Every key is present:
 * `null` means "not set", `undefined` means the query never fetched it.
 */
export type OutOfServiceFields = {
  /** When the asset was taken out of service; null while it is in service. */
  at: Date | string | null;
  /** Why it is out of service; null while it is in service. */
  reason: string | null;
  /**
   * The expected-back calendar date (`@db.Date`), null when none was given.
   * Read it through `toOutOfServiceDateString`, never as an instant.
   */
  until: Date | string | null;
};

/** The three `Asset` columns a row carries for the out-of-service state. */
export type OutOfServiceColumns = {
  outOfServiceAt: Date | string | null;
  outOfServiceReason: string | null;
  outOfServiceUntil: Date | string | null;
};

/**
 * Reads the three columns off an asset row into the badge's prop.
 *
 * The parameter is typed with every column required, so a row type that does
 * not carry them fails to build here.
 *
 * @param row - Any asset row that selected the three columns
 * @returns The badge's `outOfService` prop
 */
export function outOfServiceFieldsOf(
  row: OutOfServiceColumns
): OutOfServiceFields {
  return {
    at: row.outOfServiceAt,
    reason: row.outOfServiceReason,
    until: row.outOfServiceUntil,
  };
}

/** Fields already reported missing, so a list does not log once per render. */
const reportedMissing = new Set<string>();

/**
 * Reports a badge prop its caller's query never fetched: throws outside
 * production, logs once per `key` in production.
 *
 * @param message - What was missing and which select must carry it
 * @param key - Identifies the row, so a list logs it once
 * @throws {Error} Outside production, always
 */
export function reportUnfetchedBadgeData(message: string, key: string): void {
  if (process.env.NODE_ENV !== "production") {
    throw new Error(message);
  }
  if (!reportedMissing.has(key)) {
    reportedMissing.add(key);
    Logger.error(new Error(message));
  }
}

/**
 * Checks that a caller passed fetched values and returns the state to draw.
 *
 * A key that is `undefined` means the query feeding the caller never selected
 * the column. Outside production that throws, so the page under development
 * or test fails at the caller. In production it is logged once per asset and
 * the asset is drawn as in service, because a badge must never take a page
 * down.
 *
 * @param fields - The prop as the caller passed it
 * @param assetId - The asset, to name it in the error
 * @returns The fields when they were fetched and the asset is out of service,
 *   otherwise null (in service, or not fetched in production)
 * @throws {Error} Outside production, when any key is `undefined`
 */
export function readOutOfServiceFields(
  fields: OutOfServiceFields,
  assetId: string
): OutOfServiceFields | null {
  const missing = (["at", "reason", "until"] as const).filter(
    (key) => fields?.[key] === undefined
  );

  if (missing.length > 0) {
    reportUnfetchedBadgeData(
      `AssetStatusBadge for asset ${assetId} got no out-of-service ${missing.join(
        ", "
      )}: the query feeding this badge must select outOfServiceAt, outOfServiceReason and outOfServiceUntil.`,
      `asset:${assetId}`
    );
    return null;
  }

  return fields.at ? fields : null;
}

/**
 * What the badge's status slot shows.
 *
 * - `archived`: the "Archived" badge alone.
 * - `out-of-service`: "Out of service" in place of "Available".
 * - `status`: the status itself, with an "Out of service" chip beside it when
 *   `outOfServiceChip` is set (someone holds the asset).
 */
export type StatusSlot =
  | { kind: "archived" }
  | { kind: "out-of-service" }
  | { kind: "status"; outOfServiceChip: boolean };

/**
 * Picks the status slot by the shared display rule (`assetDisplayState`).
 *
 * Booking-context pseudo statuses (`PARTIALLY_CHECKED_IN` and the quantity
 * ones) are not `AssetStatus` values, so the shared rule cannot take them.
 * They follow the same principle: only an AVAILABLE slot is replaced, so a
 * pseudo status keeps its label and gets the chip.
 *
 * @param args.status - The status the caller shows, possibly a pseudo status
 * @param args.isArchived - Whether the asset is archived
 * @param args.outOfServiceAt - When it was taken out of service, null when in service
 * @returns The slot to draw
 */
export function resolveStatusSlot({
  status,
  isArchived,
  outOfServiceAt,
}: {
  status: ExtendedAssetStatus;
  isArchived: boolean;
  outOfServiceAt: Date | string | null;
}): StatusSlot {
  if (isArchived) return { kind: "archived" };

  if (!isAssetStatus(status)) {
    return {
      kind: "status",
      outOfServiceChip: isOutOfService({ outOfServiceAt }),
    };
  }

  const display = assetDisplayState({ status, outOfServiceAt });
  if (display.state === "OUT_OF_SERVICE") return { kind: "out-of-service" };
  return { kind: "status", outOfServiceChip: display.outOfServiceChip };
}

/** Whether a shown status is a stored `AssetStatus` rather than a pseudo one. */
function isAssetStatus(status: ExtendedAssetStatus): status is AssetStatus {
  return (Object.values(AssetStatus) as string[]).includes(status);
}
