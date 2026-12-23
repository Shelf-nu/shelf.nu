/**
 * Shelf QR guard for alternative barcodes.
 *
 * A Shelf QR code cannot be stored as an `ExternalQR` barcode: every scanner
 * reads it as a Shelf QR first, so the stored barcode is never matched and the
 * item only looks linked. Every way of adding a barcode (the add-barcode
 * dialog, the mobile API, the asset and kit forms, the CSV import) asks this
 * module, so they all refuse the same values with the same sentence.
 *
 * @see {@link file://./add-barcode.server.ts} - one barcode, dialog and mobile
 * @see {@link file://./service.server.ts} - the forms and the import
 * @see {@link file://./../asset-import/code-problems.server.ts} - import row errors
 */
import { BarcodeType } from "@prisma/client";

import { db } from "~/database/db.server";
import type { ExtendedPrismaClient } from "~/database/db.server";
import { ShelfError, VALIDATION_ERROR } from "~/utils/error";
import type { ErrorLabel } from "~/utils/error";
import { getShelfQrId } from "~/utils/qr-code";

import { normalizeBarcodeValue } from "./validation";

const label: ErrorLabel = "Barcode";

/** A client that can read QR codes: the root client or a transaction. */
export type ShelfQrClient = Pick<ExtendedPrismaClient, "qr">;

/** The sentence every surface shows when a Shelf QR is offered as a barcode. */
export const SHELF_QR_AS_BARCODE_MESSAGE =
  "This is a Shelf QR code. It cannot be added as an extra code.";

/**
 * A link in the form that opens the same page: no query string, fragment or
 * trailing slash, percent escapes decoded, and the `/qr/` segment lowercased,
 * since the router matches routes case-insensitively. The id keeps its case:
 * a QR is looked up by its exact id. `getShelfQrId` matches the exact link
 * only, which the scanner relies on, so the looser reading lives here.
 *
 * @param value - The trimmed value
 * @returns The bare link, or the value unchanged when it is not a link
 */
function withoutLinkExtras(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value;
  }
  let path = url.pathname.replace(/\/+$/, "");
  try {
    path = decodeURIComponent(path);
  } catch {
    // A malformed escape stays as typed; it then matches no Shelf QR link.
  }
  return `${url.origin}${path.replace(/^\/qr\//i, "/qr/")}`;
}

/**
 * Reads the Shelf QR id a barcode value would be scanned as, if any.
 *
 * The value is trimmed for the reading only, so an id or link pasted with a
 * stray space or newline is still recognised. A Shelf QR link still opens its
 * QR with a query string, a fragment or a trailing slash added, so the value
 * is also read without them.
 *
 * @param value - The barcode value
 * @returns The QR id the value is shaped like, or `null`
 */
function shelfQrIdOf(value: string): string | null {
  const trimmed = value.trim();
  return getShelfQrId(trimmed) ?? getShelfQrId(withoutLinkExtras(trimmed));
}

/**
 * Finds which of the given values are Shelf QR codes.
 *
 * Only a QR that exists counts: a value shaped like a QR id with no row behind
 * it is someone else's code. The lookup spans workspaces because a QR code is
 * unique across them. No query runs when no value is shaped like a Shelf QR.
 *
 * @param values - Barcode values, as stored or as typed
 * @param client - The transaction the caller is in, so the lookup does not
 *   wait for a second connection; the root client otherwise
 * @returns The values (exactly as given) that are existing Shelf QR codes
 */
export async function findShelfQrValues(
  values: string[],
  client: ShelfQrClient = db
): Promise<Set<string>> {
  const qrIdByValue = new Map<string, string>();
  for (const value of values) {
    const qrId = shelfQrIdOf(value);
    if (qrId) {
      qrIdByValue.set(value, qrId);
    }
  }
  if (qrIdByValue.size === 0) {
    return new Set();
  }

  const codes = await client.qr.findMany({
    // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: only whether each id exists is used, never its data; a Shelf QR is refused whichever workspace owns it
    where: { id: { in: [...new Set(qrIdByValue.values())] } },
    select: { id: true },
  });
  const existingIds = new Set(codes.map((code) => code.id));

  return new Set(
    [...qrIdByValue]
      .filter(([, qrId]) => existingIds.has(qrId))
      .map(([value]) => value)
  );
}

/**
 * Refuses a submitted barcode list that holds a Shelf QR code as an
 * `ExternalQR`. The error carries one field error per offending barcode, keyed
 * `barcodes[<index>].value` like the uniqueness errors, so the form shows it
 * on the barcode's own field.
 *
 * A barcode the item already holds with the same value is left alone: the
 * guard stops new Shelf QR values, it does not block saving an item over a
 * row stored earlier.
 *
 * @param barcodes - The submitted barcodes, in form order
 * @param heldValueById - The item's stored barcode values by barcode id, when
 *   an existing item is being edited
 * @param client - The transaction the caller is in; the root client otherwise
 * @throws {ShelfError} 400 with a field error per Shelf QR value
 */
export async function assertNoShelfQrBarcodes(
  barcodes: { id?: string; type: BarcodeType; value: string }[],
  heldValueById?: Map<string, string>,
  client: ShelfQrClient = db
): Promise<void> {
  const candidates = barcodes
    .map((barcode, index) => ({
      index,
      id: barcode.id,
      type: barcode.type,
      value: barcode.value
        ? normalizeBarcodeValue(barcode.type, barcode.value)
        : "",
    }))
    .filter(
      ({ id, type, value }) =>
        type === BarcodeType.ExternalQR &&
        value !== "" &&
        !(id && heldValueById?.get(id) === value)
    );
  if (candidates.length === 0) {
    return;
  }

  const shelfQrValues = await findShelfQrValues(
    candidates.map(({ value }) => value),
    client
  );
  if (shelfQrValues.size === 0) {
    return;
  }

  /** Keyed `barcodes[<index>].value`, the form field each error belongs to. */
  const validationErrors: Record<string, { message: string }> = {};
  for (const { index, value } of candidates) {
    if (shelfQrValues.has(value)) {
      validationErrors[`barcodes[${index}].value`] = {
        message: SHELF_QR_AS_BARCODE_MESSAGE,
      };
    }
  }

  throw new ShelfError({
    cause: null,
    message: SHELF_QR_AS_BARCODE_MESSAGE,
    status: 400,
    additionalData: { [VALIDATION_ERROR]: validationErrors },
    shouldBeCaptured: false,
    label,
  });
}
