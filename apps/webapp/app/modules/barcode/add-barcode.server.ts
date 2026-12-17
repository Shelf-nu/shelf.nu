/**
 * Add one barcode to an asset or a kit.
 *
 * The single server path for the web actions and the mobile API, so both apply
 * the same refusals: the workspace needs the Alternative Barcodes add-on, the
 * value must pass the type's rules, an archived asset is frozen, and a Shelf QR
 * code cannot be attached as an extra code. Every refusal is a `ShelfError`
 * whose `message` is the text the user reads.
 *
 * @see {@link file://./service.server.ts} - `createBarcode`, which writes the row
 * @see {@link file://./../../routes/_layout+/assets.$assetId.tsx}
 * @see {@link file://./../../routes/_layout+/kits.$kitId.tsx}
 */
import type { Barcode, BarcodeType } from "@prisma/client";
import { BarcodeType as BarcodeTypeEnum } from "@prisma/client";

import { db } from "~/database/db.server";
import { ShelfError, VALIDATION_ERROR } from "~/utils/error";
import type { ErrorLabel } from "~/utils/error";
import { assertAssetsAreNotArchived } from "~/utils/org-validation.server";
import { getShelfQrId } from "~/utils/qr-code";
import { canUseBarcodes } from "~/utils/subscription.server";

import { createBarcode } from "./service.server";
import { normalizeBarcodeValue, validateBarcodeValue } from "./validation";

const label: ErrorLabel = "Barcode";

/** The key `validateBarcodeUniqueness` files the first value's duplicate under. */
const FIRST_VALUE_ERROR_KEY = "barcodes[0].value";

/** The item a barcode is added to: exactly one of the two. */
export type BarcodeTarget = { assetId: string } | { kitId: string };

/**
 * Adds a barcode to an asset or a kit.
 *
 * Order: add-on, value rules, archived asset, Shelf QR, write. The target's
 * workspace membership, the per-item limit and the duplicate value are checked
 * by `createBarcode`; a named duplicate is lifted into `message` here.
 * `createBarcode` also reads the archive state again under its row lock; the
 * check here answers first, with the reinstate hint the reader's role allows.
 *
 * @param args.type - The barcode type
 * @param args.value - The value as typed or scanned; normalized for the type
 * @param args.organizationId - The caller's workspace
 * @param args.userId - The acting user
 * @param args.target - The asset or the kit to add to
 * @returns The created barcode
 * @throws {ShelfError} 403 when the workspace lacks the add-on; 400 for an
 *   invalid value, a Shelf QR code, an archived asset, an item outside the
 *   workspace, the per-item limit or a duplicate value
 */
export async function addBarcodeToItem({
  type,
  value,
  organizationId,
  userId,
  target,
}: {
  type: BarcodeType;
  value: string;
  organizationId: string;
  userId: string;
  target: BarcodeTarget;
}): Promise<Barcode> {
  const organization = await db.organization.findUnique({
    where: { id: organizationId },
    select: { barcodesEnabled: true },
  });
  if (!organization || !canUseBarcodes(organization)) {
    throw new ShelfError({
      cause: null,
      message: "Adding barcodes needs the Alternative Barcodes add-on.",
      status: 403,
      additionalData: { organizationId },
      shouldBeCaptured: false,
      label,
    });
  }

  const normalizedValue = normalizeBarcodeValue(type, value);
  const validationError = validateBarcodeValue(type, normalizedValue);
  if (validationError) {
    throw new ShelfError({
      cause: null,
      message: validationError,
      status: 400,
      additionalData: { type, organizationId },
      shouldBeCaptured: false,
      label,
    });
  }

  if ("assetId" in target) {
    // Archived assets are frozen; the guard's own error carries the reason.
    await assertAssetsAreNotArchived({
      assetIds: [target.assetId],
      organizationId,
      actorUserId: userId,
    });
  }

  if (type === BarcodeTypeEnum.ExternalQR) {
    await assertNotShelfQr(normalizedValue);
  }

  try {
    return await createBarcode({
      type,
      value: normalizedValue,
      organizationId,
      userId,
      ...("assetId" in target
        ? { assetId: target.assetId }
        : { kitId: target.kitId }),
    });
  } catch (cause) {
    // A duplicate names the item that holds the value; that sentence is the
    // one worth showing, not the generic "some values are in use".
    const duplicate = namedDuplicate(cause);
    if (duplicate) {
      throw new ShelfError({
        cause: duplicate.error,
        message: duplicate.message,
        status: duplicate.error.status ?? 400,
        additionalData: duplicate.error.additionalData,
        shouldBeCaptured: false,
        label,
      });
    }
    throw cause;
  }
}

/**
 * Refuses a value that is a Shelf QR code. Only a QR that exists counts: a
 * value shaped like a QR id with no row behind it is someone else's code.
 * The lookup spans workspaces because a QR code is unique across them.
 *
 * The value is trimmed for the check only, so a Shelf QR id or link pasted
 * with a stray space or newline is still recognised. The stored value is
 * left as it is.
 *
 * A Shelf QR link still opens its QR with a query string, a fragment or a
 * trailing slash added, so the value is also checked without them.
 *
 * @param value - The normalized ExternalQR value
 * @throws {ShelfError} 400 when the value is an existing Shelf QR code
 */
async function assertNotShelfQr(value: string): Promise<void> {
  const trimmed = value.trim();
  const qrId =
    getShelfQrId(trimmed) ?? getShelfQrId(withoutLinkExtras(trimmed));
  if (!qrId) return;

  const qr = await db.qr.findUnique({
    // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: only whether the id exists is used, never its data; a Shelf QR is refused whichever workspace owns it
    where: { id: qrId },
    select: { id: true },
  });
  if (qr) {
    throw new ShelfError({
      cause: null,
      message: "This is a Shelf QR code. It cannot be added as an extra code.",
      status: 400,
      shouldBeCaptured: false,
      label,
    });
  }
}

/**
 * Reads the named duplicate sentence out of a barcode-uniqueness error.
 *
 * @param cause - Whatever `createBarcode` threw
 * @returns The error with its sentence, or `null` when `cause` is not a
 *   `ShelfError` or carries no sentence
 */
function namedDuplicate(
  cause: unknown
): { error: ShelfError; message: string } | null {
  if (!(cause instanceof ShelfError)) return null;
  const errors = cause.additionalData?.[VALIDATION_ERROR];
  if (typeof errors !== "object" || errors === null) return null;
  const entry = (errors as Record<string, unknown>)[FIRST_VALUE_ERROR_KEY];
  if (typeof entry !== "object" || entry === null || !("message" in entry)) {
    return null;
  }
  return typeof entry.message === "string"
    ? { error: cause, message: entry.message }
    : null;
}

/**
 * A link without its query string, fragment and trailing slash. `getShelfQrId`
 * matches the exact link only, which the scanner relies on, so the looser
 * reading lives here.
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
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}
