/**
 * Shared Shelf QR detection for ExternalQR barcode writes and imports.
 *
 * Scanning gives Shelf QR codes priority over saved barcodes, so saving a Shelf
 * QR code as an ExternalQR creates a row that can never match on scan. Every
 * write path and import check calls into here so they refuse the same inputs
 * with the same message.
 */
import { BarcodeType } from "@prisma/client";

import { db } from "~/database/db.server";
import type { ErrorLabel } from "~/utils/error";
import { ShelfError, VALIDATION_ERROR } from "~/utils/error";
import type { ValidationError } from "~/utils/http";
import { getShelfQrId } from "~/utils/qr-code";

const label: ErrorLabel = "Barcode";

/** User-facing refusal shared by the add-barcode dialog, forms, and CSV import. */
export const SHELF_QR_AS_EXTRA_CODE_MESSAGE =
  "This is a Shelf QR code. It cannot be added as an extra code.";

/**
 * Strips query string, fragment, and trailing slashes from a URL so a Shelf QR
 * link with extras is still recognised as a Shelf QR.
 *
 * @param value - Trimmed barcode value
 * @returns The bare origin + pathname without trailing slashes, or `value`
 *   unchanged when it is not a URL
 */
function withoutLinkExtras(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value;
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * Extracts a candidate Shelf QR id from an ExternalQR value.
 *
 * Trims surrounding whitespace for the check only and also matches links with
 * a query string, a fragment, or a trailing slash.
 *
 * @param value - The ExternalQR value as submitted or normalised
 * @returns The candidate QR id, or `null` when the value does not look like a
 *   Shelf QR code
 */
export function getShelfQrCandidateId(value: string): string | null {
  const trimmed = value.trim();
  return getShelfQrId(trimmed) ?? getShelfQrId(withoutLinkExtras(trimmed));
}

/**
 * Looks up which Shelf QR ids referenced by ExternalQR entries actually exist.
 *
 * Only existing QR rows count: a value shaped like a QR id with no row behind
 * it is treated as someone else's code. The lookup spans workspaces because a
 * Shelf QR code is unique across them.
 *
 * @param barcodes - Candidate barcode entries
 * @returns Set of existing Shelf QR ids referenced by ExternalQR entries
 */
export async function findExistingShelfQrIds(
  barcodes: { type?: BarcodeType | null; value?: string | null }[]
): Promise<Set<string>> {
  const candidateIds = new Set<string>();
  for (const barcode of barcodes) {
    if (
      barcode.type !== BarcodeType.ExternalQR ||
      typeof barcode.value !== "string"
    ) {
      continue;
    }
    const qrId = getShelfQrCandidateId(barcode.value);
    if (qrId) {
      candidateIds.add(qrId);
    }
  }

  if (candidateIds.size === 0) {
    return new Set();
  }

  const existing = await db.qr.findMany({
    // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: only whether the id exists is used, never its data; a Shelf QR is refused whichever workspace owns it
    where: { id: { in: [...candidateIds] } },
    select: { id: true },
  });

  return new Set(existing.map((qr) => qr.id));
}

/**
 * Refuses any submitted ExternalQR barcode whose value resolves to an existing
 * Shelf QR code, attaching the refusal message to each offending barcode field.
 *
 * @param barcodes - Submitted barcodes in form order
 * @param options - Optional indexes to skip (for unchanged saved rows during edit)
 * @throws {ShelfError} 400 with field errors under `barcodes[i].value`
 */
export async function assertBarcodesAreNotShelfQr(
  barcodes: { type?: BarcodeType | null; value?: string | null }[],
  options?: { skipIndexes?: ReadonlySet<number> }
): Promise<void> {
  const skipIndexes = options?.skipIndexes;
  const toCheck = skipIndexes
    ? barcodes.filter((_, index) => !skipIndexes.has(index))
    : barcodes;
  const existingShelfQrIds = await findExistingShelfQrIds(toCheck);
  if (existingShelfQrIds.size === 0) {
    return;
  }

  const validationErrors: ValidationError<any> = {};
  for (let i = 0; i < barcodes.length; i++) {
    if (skipIndexes?.has(i)) {
      continue;
    }
    const barcode = barcodes[i];
    if (
      barcode.type !== BarcodeType.ExternalQR ||
      typeof barcode.value !== "string"
    ) {
      continue;
    }
    const qrId = getShelfQrCandidateId(barcode.value);
    if (qrId && existingShelfQrIds.has(qrId)) {
      validationErrors[`barcodes[${i}].value`] = {
        message: SHELF_QR_AS_EXTRA_CODE_MESSAGE,
      };
    }
  }

  if (Object.keys(validationErrors).length > 0) {
    throw new ShelfError({
      cause: null,
      message: SHELF_QR_AS_EXTRA_CODE_MESSAGE,
      status: 400,
      additionalData: { [VALIDATION_ERROR]: validationErrors },
      shouldBeCaptured: false,
      label,
    });
  }
}
