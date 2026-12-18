import type {
  Barcode,
  Organization,
  User,
  Asset,
  Kit,
  Prisma,
} from "@prisma/client";
import { BarcodeType } from "@prisma/client";
import { db } from "~/database/db.server";
import type { ExtendedPrismaClient } from "~/database/db.server";
import { decodeCsvListCell } from "~/utils/csv-cells";
import type { ErrorLabel } from "~/utils/error";
import {
  ShelfError,
  maybeUniqueConstraintViolation,
  rethrowIfClientError,
  VALIDATION_ERROR,
  isLikeShelfError,
} from "~/utils/error";
import type { ValidationError } from "~/utils/http";
import {
  assertAssetsBelongToOrg,
  assertKitsBelongToOrg,
} from "~/utils/org-validation.server";
import { assertAssetsAreNotArchived } from "~/utils/org-validation.server";
import { MAX_BARCODES_PER_ITEM } from "./constants";
import {
  SHELF_QR_AS_EXTRA_CODE_MESSAGE,
  assertBarcodesAreNotShelfQr,
  findExistingShelfQrIds,
  getShelfQrCandidateId,
} from "./shelf-qr.server";
import { validateBarcodeValue, normalizeBarcodeValue } from "./validation";
import type { CreateAssetFromContentImportPayload } from "../asset/types";

export { assertBarcodesAreNotShelfQr };

const label: ErrorLabel = "Barcode";

export interface CreateBarcodeParams {
  type: BarcodeType;
  value: string;
  organizationId: Organization["id"];
  userId: User["id"];
  assetId?: Asset["id"];
  kitId?: Kit["id"];
}

export interface UpdateBarcodeParams {
  id: Barcode["id"];
  type?: BarcodeType;
  value?: string;
  organizationId: Organization["id"];
  assetId?: Asset["id"];
  kitId?: Kit["id"];
}

/**
 * Asserts that the asset or kit a new barcode will be attached to belongs to
 * the caller's workspace.
 *
 * The barcode row itself is written with the caller's `organizationId`, so
 * without this check a barcode in one workspace could point at another
 * workspace's asset or kit — and scanning it would resolve that foreign item.
 * Runs outside the callers' `try` blocks so its 400 reaches the user as-is
 * instead of being rewrapped as a generic barcode error.
 *
 * @throws {ShelfError} 400 when the asset or kit is not in `organizationId`
 */
async function assertBarcodeTargetBelongsToOrg({
  assetId,
  kitId,
  organizationId,
}: {
  assetId?: Asset["id"];
  kitId?: Kit["id"];
  organizationId: Organization["id"];
}) {
  if (assetId) {
    await assertAssetsBelongToOrg({ assetIds: [assetId], organizationId });
  }
  if (kitId) {
    await assertKitsBelongToOrg({ kitIds: [kitId], organizationId });
  }
}

/**
 * The slice of a Prisma client that {@link releaseUnattachedBarcodes} needs.
 * The root client and an interactive transaction client both satisfy it.
 * Derived from the extended client rather than the generated
 * `Prisma.TransactionClient`, because the extended client's delegates are not
 * assignable to the generated ones.
 */
export type BarcodeReleaseClient = Pick<ExtendedPrismaClient, "barcode">;

/**
 * Frees barcode values held by unattached rows, so the caller can write them.
 *
 * A barcode value is taken only while its row is attached to an asset or a
 * kit. Deleting an asset or kit leaves its barcode rows behind with both
 * links null (`onDelete: SetNull`), and those rows still occupy the
 * `[organizationId, value]` unique index. Every write of a barcode value
 * calls this first, in the same transaction as the write, so the next writer
 * takes the value with the type it submitted.
 *
 * Only rows that are in `organizationId`, carry one of the submitted values
 * and are attached to nothing are removed. Values match ignoring case:
 * barcode lookup finds a scanned value in its own case and in upper case, so
 * an unattached row that differs only in case would otherwise answer scans of
 * the new value. A value held by a live asset or
 * kit is left alone and still fails the caller's write on the unique index.
 * Scans that recorded a removed row keep their scanned `code`; their
 * `barcodeId` is nulled by the foreign key.
 *
 * Returns the query without awaiting it, so it can be an entry of a batch
 * transaction or be awaited inside an interactive one.
 *
 * @param client - The root client or the caller's transaction client
 * @param args.barcodes - The barcodes about to be written, as submitted
 * @param args.organizationId - The caller's workspace
 * @param args.keepIds - Rows the caller is about to update by id. They are
 *   never deleted, so the update still finds its row even when that row is
 *   unattached and already holds the submitted value.
 * @returns The pending delete of the matching unattached rows
 */
export function releaseUnattachedBarcodes(
  client: BarcodeReleaseClient,
  {
    barcodes,
    organizationId,
    keepIds = [],
  }: {
    barcodes: { type: BarcodeType; value: string }[];
    organizationId: Organization["id"];
    keepIds?: Barcode["id"][];
  }
) {
  return client.barcode.deleteMany({
    where: {
      organizationId,
      value: {
        in: barcodes.map(({ type, value }) =>
          normalizeBarcodeValue(type, value)
        ),
        mode: "insensitive",
      },
      assetId: null,
      kitId: null,
      ...(keepIds.length > 0 && { id: { notIn: keepIds } }),
    },
  });
}

/**
 * Locks the asset or kit row a barcode is added to, until the transaction
 * ends, so adds to one item run one after another. Asset and kit edits take
 * the same row lock when they update the item.
 *
 * @param tx - The interactive transaction the add runs in
 * @param target - The asset or the kit, scoped to its workspace
 */
async function lockBarcodeTarget(
  tx: Pick<ExtendedPrismaClient, "$queryRaw">,
  {
    assetId,
    kitId,
    organizationId,
  }: {
    assetId?: Asset["id"];
    kitId?: Kit["id"];
    organizationId: Organization["id"];
  }
): Promise<void> {
  if (assetId) {
    await tx.$queryRaw`SELECT id FROM "Asset" WHERE id = ${assetId} AND "organizationId" = ${organizationId} FOR UPDATE`;
  } else if (kitId) {
    await tx.$queryRaw`SELECT id FROM "Kit" WHERE id = ${kitId} AND "organizationId" = ${organizationId} FOR UPDATE`;
  }
}

/**
 * Create a single barcode
 *
 * @throws {ShelfError} 400 when the target asset or kit is not in
 *   `organizationId`, the asset is archived, the item already holds
 *   {@link MAX_BARCODES_PER_ITEM} barcodes, or the value is already in use
 */
export async function createBarcode({
  type,
  value,
  organizationId,
  userId,
  assetId,
  kitId,
}: CreateBarcodeParams): Promise<Barcode> {
  await assertBarcodeTargetBelongsToOrg({ assetId, kitId, organizationId });

  try {
    // Validate barcode value format (preserve case for ExternalQR)
    const normalizedValue = normalizeBarcodeValue(type, value);
    const validationError = validateBarcodeValue(type, normalizedValue);
    if (validationError) {
      throw new ShelfError({
        cause: null,
        message: validationError,
        status: 400,
        additionalData: { type, value, organizationId },
        label,
      });
    }

    await assertBarcodesAreNotShelfQr([{ type, value: normalizedValue }]);

    return await db.$transaction(async (tx) => {
      // The item's row is locked first, so two adds to one item count and
      // insert one after the other and cannot both pass the ceiling.
      await lockBarcodeTarget(tx, { assetId, kitId, organizationId });

      // Archived assets are frozen. Read under the row lock, so an archive
      // that commits while this add is waiting is still refused.
      if (assetId) {
        await assertAssetsAreNotArchived(
          { assetIds: [assetId], organizationId },
          tx
        );
      }

      // The same ceiling the asset and kit forms apply when they add barcodes.
      const heldCount = await tx.barcode.count({
        where: {
          organizationId,
          ...(assetId && { assetId }),
          ...(kitId && { kitId }),
        },
      });
      if (heldCount >= MAX_BARCODES_PER_ITEM) {
        throw new ShelfError({
          cause: null,
          title: "Too many barcodes",
          message: `An item can have up to ${MAX_BARCODES_PER_ITEM} barcodes. Remove one, then add this one again.`,
          status: 400,
          additionalData: { assetId, kitId, organizationId },
          shouldBeCaptured: false,
          label,
        });
      }

      await releaseUnattachedBarcodes(tx, {
        barcodes: [{ type, value }],
        organizationId,
      });
      return tx.barcode.create({
        data: {
          type,
          value: normalizedValue, // Preserve case for ExternalQR, uppercase others
          organizationId,
          ...(assetId && { assetId }),
          ...(kitId && { kitId }),
        },
      });
    });
  } catch (cause) {
    // A refusal written for the user (400) reaches them as it is.
    rethrowIfClientError(cause);

    // If it's a Prisma unique constraint violation on barcode values,
    // use our detailed validation to provide specific field errors
    if (cause instanceof Error && "code" in cause && cause.code === "P2002") {
      const prismaError = cause as any;
      const target = prismaError.meta?.target;

      if (target && target.includes("value")) {
        // Use existing validation function for detailed error messages
        const relationshipType = assetId ? "asset" : "kit";
        await validateBarcodeUniqueness(
          [{ type, value }],
          organizationId,
          undefined, // No currentItemId for creates
          relationshipType as "asset" | "kit"
        );
      }
    }

    throw maybeUniqueConstraintViolation(cause, "Barcode", {
      ...valueConflictStatus(cause),
      additionalData: { type, value, organizationId, userId, assetId, kitId },
    });
  }
}

/**
 * Create multiple barcodes for an asset or kit using createMany for performance
 */
export async function createBarcodes({
  barcodes,
  organizationId,
  userId,
  assetId,
  kitId,
}: {
  barcodes: { type: BarcodeType; value: string }[];
  organizationId: Organization["id"];
  userId: User["id"];
  assetId?: Asset["id"];
  kitId?: Kit["id"];
}): Promise<void> {
  if (!barcodes || barcodes.length === 0) {
    return;
  }

  await assertBarcodeTargetBelongsToOrg({ assetId, kitId, organizationId });

  try {
    // Validate all barcode values first (preserve case for ExternalQR)
    for (const barcode of barcodes) {
      const normalizedValue = normalizeBarcodeValue(
        barcode.type,
        barcode.value
      );
      const validationError = validateBarcodeValue(
        barcode.type,
        normalizedValue
      );
      if (validationError) {
        throw new ShelfError({
          cause: null,
          message: `Invalid barcode "${barcode.value}": ${validationError}`,
          status: 400,
          additionalData: { barcodes, organizationId },
          label,
        });
      }
    }

    await assertBarcodesAreNotShelfQr(barcodes);

    // Let Prisma handle unique constraint violations for performance

    // Use createMany for bulk insert performance
    await db.$transaction([
      releaseUnattachedBarcodes(db, { barcodes, organizationId }),
      db.barcode.createMany({
        data: barcodes.map((barcode) => ({
          type: barcode.type,
          value: normalizeBarcodeValue(barcode.type, barcode.value),
          organizationId,
          ...(assetId && { assetId }),
          ...(kitId && { kitId }),
        })),
      }),
    ]);
  } catch (cause) {
    rethrowIfClientError(cause);

    // If it's a Prisma unique constraint violation on barcode values,
    // use our detailed validation to provide specific field errors
    if (cause instanceof Error && "code" in cause && cause.code === "P2002") {
      const prismaError = cause as any;
      const target = prismaError.meta?.target;

      if (target && target.includes("value")) {
        // Use existing validation function for detailed error messages
        const relationshipType = assetId ? "asset" : "kit";
        await validateBarcodeUniqueness(
          barcodes,
          organizationId,
          undefined, // No currentItemId for creates
          relationshipType as "asset" | "kit"
        );
      }
    }

    throw maybeUniqueConstraintViolation(cause, "Barcode", {
      ...valueConflictStatus(cause),
      additionalData: { barcodes, organizationId, userId, assetId, kitId },
    });
  }
}

/**
 * Update a barcode
 */
export async function updateBarcode({
  id,
  type,
  value,
  organizationId,
  assetId,
  kitId,
}: UpdateBarcodeParams): Promise<Barcode> {
  try {
    const updateData: Partial<Pick<Barcode, "type" | "value">> = {};

    if (type !== undefined) {
      updateData.type = type;
    }

    if (value !== undefined && type !== undefined) {
      updateData.value = normalizeBarcodeValue(type, value);
    }

    // Validate new values if provided (preserve case for ExternalQR)
    if (type !== undefined && value !== undefined) {
      const normalizedValue = normalizeBarcodeValue(type, value);
      const validationError = validateBarcodeValue(type, normalizedValue);
      if (validationError) {
        throw new ShelfError({
          cause: null,
          message: validationError,
          status: 400,
          additionalData: { id, type, value, organizationId },
          label,
        });
      }

      if (
        type === BarcodeType.ExternalQR &&
        getShelfQrCandidateId(normalizedValue) !== null
      ) {
        const existing = await db.barcode.findFirst({
          where: { id, organizationId },
          select: { type: true, value: true },
        });
        const isUnchangedSavedRow =
          existing?.type === type && existing.value === normalizedValue;
        if (!isUnchangedSavedRow) {
          await assertBarcodesAreNotShelfQr([{ type, value: normalizedValue }]);
        }
      }
    }

    const updateArgs = { where: { id, organizationId }, data: updateData };

    // The value only changes when both type and value are given; otherwise
    // there is no value to free and the update runs on its own.
    if (type === undefined || value === undefined) {
      return await db.barcode.update(updateArgs);
    }

    const [, barcode] = await db.$transaction([
      releaseUnattachedBarcodes(db, {
        barcodes: [{ type, value }],
        organizationId,
        keepIds: [id],
      }),
      db.barcode.update(updateArgs),
    ]);
    return barcode;
  } catch (cause) {
    rethrowIfClientError(cause);

    // If it's a Prisma unique constraint violation on barcode values,
    // use our detailed validation to provide specific field errors
    if (cause instanceof Error && "code" in cause && cause.code === "P2002") {
      const prismaError = cause as any;
      const target = prismaError.meta?.target;

      if (target && target.includes("value") && value !== undefined) {
        const relationshipType = assetId ? "asset" : "kit";
        const currentItemId = assetId || kitId;

        await validateBarcodeUniqueness(
          [{ type: type || "Code128", value }], // Use provided type or default
          organizationId,
          currentItemId,
          relationshipType as "asset" | "kit"
        );
      }
    }

    throw maybeUniqueConstraintViolation(cause, "Barcode", {
      ...valueConflictStatus(cause),
      additionalData: { id, type, value, organizationId, assetId, kitId },
    });
  }
}

/**
 * Delete a barcode
 */
export async function deleteBarcode({
  id,
  organizationId,
}: {
  id: Barcode["id"];
  organizationId: Organization["id"];
}): Promise<void> {
  try {
    await db.barcode.delete({
      where: { id, organizationId },
    });
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Failed to delete barcode",
      additionalData: { id, organizationId },
      label,
    });
  }
}

/**
 * Delete all barcodes for an asset or kit
 */
export async function deleteBarcodes({
  assetId,
  kitId,
  organizationId,
}: {
  assetId?: Asset["id"];
  kitId?: Kit["id"];
  organizationId: Organization["id"];
}): Promise<void> {
  try {
    await db.barcode.deleteMany({
      where: {
        organizationId,
        ...(assetId && { assetId }),
        ...(kitId && { kitId }),
      },
    });
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Failed to delete barcodes",
      additionalData: { assetId, kitId, organizationId },
      label,
    });
  }
}

/**
 * Finds a barcode by value within an organization.
 *
 * The barcode must belong to the organization, and so must the asset or kit it
 * links to: a barcode linked to another workspace's item resolves to `null`,
 * so no caller can read or record a scan of that item.
 *
 * @param args.value - The scanned value; matched as given, then upper-cased
 * @param args.organizationId - The caller's workspace
 * @param args.include - Relations to load (asset and kit by default)
 * @returns The barcode, or null when none matches in this workspace
 */
export async function getBarcodeByValue<
  T = {
    asset: boolean;
    kit: boolean;
  },
>({
  value,
  organizationId,
  include,
}: {
  value: string;
  organizationId: Organization["id"];
  include?: T;
}): Promise<any> {
  try {
    // Try to find barcode with original case first (for ExternalQR), then uppercase (for other types)
    const barcode = await db.barcode.findFirst({
      where: {
        OR: [
          { value: value }, // Try original case first (ExternalQR)
          { value: value.toUpperCase() }, // Try uppercase (other barcode types)
        ],
        organizationId,
        AND: [
          { OR: [{ assetId: null }, { asset: { organizationId } }] },
          { OR: [{ kitId: null }, { kit: { organizationId } }] },
        ],
      },
      include: include || {
        asset: true,
        kit: true,
      },
    });
    return barcode;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Failed to find barcode",
      additionalData: { value, organizationId },
      label,
    });
  }
}

/**
 * Get all barcodes for an asset
 */
export async function getAssetBarcodes({
  assetId,
  organizationId,
}: {
  assetId: Asset["id"];
  organizationId: Organization["id"];
}): Promise<Barcode[]> {
  try {
    const barcodes = await db.barcode.findMany({
      where: {
        assetId,
        organizationId,
      },
      orderBy: {
        createdAt: "asc",
      },
    });
    return barcodes;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Failed to get asset barcodes",
      additionalData: { assetId, organizationId },
      label,
    });
  }
}

/**
 * Get all barcodes for a kit
 */
export async function getKitBarcodes({
  kitId,
  organizationId,
}: {
  kitId: Kit["id"];
  organizationId: Organization["id"];
}): Promise<Barcode[]> {
  try {
    const barcodes = await db.barcode.findMany({
      where: {
        kitId,
        organizationId,
      },
      orderBy: {
        createdAt: "asc",
      },
    });
    return barcodes;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Failed to get kit barcodes",
      additionalData: { kitId, organizationId },
      label,
    });
  }
}

/**
 * Replace all barcodes for an asset (used in updates)
 */
export async function replaceBarcodes({
  barcodes,
  assetId,
  kitId,
  organizationId,
  userId,
}: {
  barcodes: { type: BarcodeType; value: string }[];
  assetId?: Asset["id"];
  kitId?: Kit["id"];
  organizationId: Organization["id"];
  userId: User["id"];
}): Promise<void> {
  try {
    // Delete existing barcodes
    await deleteBarcodes({ assetId, kitId, organizationId });

    // Create new barcodes using createMany for performance
    if (barcodes && barcodes.length > 0) {
      await createBarcodes({
        barcodes,
        assetId,
        kitId,
        organizationId,
        userId,
      });
    }
  } catch (cause) {
    // If it's already a ShelfError with validation errors, re-throw as is
    if (
      cause instanceof ShelfError &&
      cause.additionalData?.[VALIDATION_ERROR]
    ) {
      throw cause;
    }

    throw new ShelfError({
      cause,
      message: "Failed to replace barcodes",
      additionalData: { barcodes, assetId, kitId, organizationId, userId },
      label,
    });
  }
}

/**
 * Validates that no submitted barcode value is held by another asset or kit
 * in the organization, and that none is submitted twice.
 *
 * Only rows attached to an asset or a kit count as holders: an unattached row
 * is free to take (see {@link releaseUnattachedBarcodes}), so it never appears
 * in an error. Each error names the asset or kit that holds the value.
 *
 * @param barcodes - The submitted barcodes, in form order
 * @param organizationId - The caller's workspace
 * @param currentItemId - The asset or kit being edited, whose own barcodes are
 *   not conflicts
 * @param relationshipType - Whether `currentItemId` is an asset or a kit
 * @throws {ShelfError} 400 with one field error per conflicting barcode
 */
export async function validateBarcodeUniqueness(
  barcodes: { id?: string; type: BarcodeType; value: string }[],
  organizationId: Organization["id"],
  currentItemId?: string,
  relationshipType?: "asset" | "kit"
): Promise<void> {
  const validationErrors: ValidationError<any> = {};

  // Check for duplicates within the submitted barcodes
  const duplicateIndexes = new Set<number>();
  const seenValues = new Map<string, number>();

  for (let i = 0; i < barcodes.length; i++) {
    const normalizedValue = normalizeBarcodeValue(
      barcodes[i].type,
      barcodes[i].value
    );

    if (seenValues.has(normalizedValue)) {
      // Mark both the first occurrence and current as duplicates
      const firstIndex = seenValues.get(normalizedValue)!;
      duplicateIndexes.add(firstIndex);
      duplicateIndexes.add(i);
    } else {
      seenValues.set(normalizedValue, i);
    }
  }

  // OPTIMIZED: Single query to get all existing barcodes with these values
  const submittedValues = barcodes.map((b) =>
    b.type === BarcodeType.ExternalQR ? b.value : b.value.toUpperCase()
  );

  const isEditing = !!currentItemId && !!relationshipType;
  const existingBarcodes = await db.barcode.findMany({
    where: {
      value: { in: submittedValues },
      organizationId,
    },
    include: {
      asset: { select: { title: true } },
      kit: { select: { name: true } },
    },
  });

  // Filter out the current item manually
  const filteredExistingBarcodes = isEditing
    ? existingBarcodes.filter((barcode) => {
        if (relationshipType === "asset") {
          return barcode.assetId !== currentItemId;
        } else {
          return barcode.kitId !== currentItemId;
        }
      })
    : existingBarcodes;

  // Map for O(1) lookup: value -> name of the asset or kit that holds it.
  // A row attached to neither has no holder, so its value is not in the map.
  const holderNameByValue = new Map<string, string>();
  filteredExistingBarcodes.forEach((barcode) => {
    const holderName = barcode.asset?.title ?? barcode.kit?.name;
    if (holderName !== undefined) {
      holderNameByValue.set(barcode.value, holderName);
    }
  });

  const unchangedIndexes = new Set<number>();
  if (isEditing) {
    const currentItemBarcodesById = new Map(
      existingBarcodes
        .filter((barcode) =>
          relationshipType === "asset"
            ? barcode.assetId === currentItemId
            : barcode.kitId === currentItemId
        )
        .map((barcode) => [barcode.id, barcode])
    );
    for (let i = 0; i < barcodes.length; i++) {
      const barcode = barcodes[i];
      if (!barcode.id) {
        continue;
      }
      const saved = currentItemBarcodesById.get(barcode.id);
      if (
        saved !== undefined &&
        saved.type === barcode.type &&
        saved.value === normalizeBarcodeValue(barcode.type, barcode.value)
      ) {
        unchangedIndexes.add(i);
      }
    }
  }

  const existingShelfQrIds = await findExistingShelfQrIds(
    barcodes.filter((_, index) => !unchangedIndexes.has(index))
  );

  // Check each submitted barcode against Shelf QRs and the holder map
  for (let i = 0; i < barcodes.length; i++) {
    const barcode = barcodes[i];
    if (!unchangedIndexes.has(i) && barcode.type === BarcodeType.ExternalQR) {
      const shelfQrId = getShelfQrCandidateId(barcode.value);
      if (shelfQrId && existingShelfQrIds.has(shelfQrId)) {
        validationErrors[`barcodes[${i}].value`] = {
          message: SHELF_QR_AS_EXTRA_CODE_MESSAGE,
        };
        continue;
      }
    }

    const normalizedValue = normalizeBarcodeValue(barcode.type, barcode.value);
    const itemName = holderNameByValue.get(normalizedValue);

    if (itemName !== undefined) {
      validationErrors[`barcodes[${i}].value`] = {
        message: `This barcode value is already used by "${itemName}"`,
      };
    } else if (duplicateIndexes.has(i)) {
      validationErrors[`barcodes[${i}].value`] = {
        message: "This barcode value is duplicated in the form",
      };
    }
  }

  if (Object.keys(validationErrors).length > 0) {
    const onlyShelfQr = Object.values(validationErrors).every(
      (entry) => entry?.message === SHELF_QR_AS_EXTRA_CODE_MESSAGE
    );
    throw new ShelfError({
      cause: null,
      message: onlyShelfQr
        ? SHELF_QR_AS_EXTRA_CODE_MESSAGE
        : "Some barcode values are already in use. Please use unique values.",
      status: 400,
      additionalData: { [VALIDATION_ERROR]: validationErrors },
      shouldBeCaptured: false,
      label,
    });
  }
}

/**
 * Refuses a save that would leave an asset or kit with more than
 * {@link MAX_BARCODES_PER_ITEM} barcodes by adding new ones. Saving writes one
 * statement per barcode while the item is locked, so the count needs a ceiling.
 *
 * On an edit, a barcode with an `id` is one the item already holds (the caller
 * checks that with {@link assertBarcodeIdsBelongToItem} and `updateBarcodes`),
 * and each id may appear once. An item that already holds more than the limit
 * can still be saved, and its barcodes removed; only adding is refused.
 *
 * @param params.barcodes - The barcodes the save leaves on the item
 * @param params.item - `"new"` when the save creates the item, so every
 *   barcode is new; `"existing"` when it edits one
 * @throws {ShelfError} 400 with a validation error on `barcodes` when an id is
 *   repeated, or when new barcodes would take the item past the limit
 */
export function assertBarcodeCountWithinLimit({
  barcodes,
  item,
}: {
  /** `value` is listed so any barcode shape is accepted, with or without an id. */
  barcodes: { id?: string; value?: string }[];
  item: "new" | "existing";
}): void {
  const refuse = (title: string, message: string) => {
    throw new ShelfError({
      cause: null,
      title,
      message,
      status: 400,
      additionalData: {
        [VALIDATION_ERROR]: { barcodes: { message } },
        submitted: barcodes.length,
      },
      shouldBeCaptured: false,
      label,
    });
  };

  if (item === "existing") {
    const ids = barcodes
      .map((barcode) => barcode.id)
      .filter((id): id is string => Boolean(id));
    if (new Set(ids).size !== ids.length) {
      refuse(
        "Barcode listed twice",
        "A barcode appears more than once on this form. Reload the page and try again."
      );
    }
  }

  if (barcodes.length <= MAX_BARCODES_PER_ITEM) return;

  const addsBarcodes =
    item === "new" || barcodes.some((barcode) => !barcode.id);
  if (addsBarcodes) {
    refuse(
      "Too many barcodes",
      `An item can have up to ${MAX_BARCODES_PER_ITEM} barcodes. Remove some, then save again.`
    );
  }
}

/**
 * Refuses a barcode whose value does not fit its type (length, characters).
 * Values are normalised first, preserving case for ExternalQR.
 *
 * @param barcodes - The submitted barcodes
 * @param organizationId - The workspace, for the error's context
 * @throws {ShelfError} 400 naming the first invalid barcode
 */
export function assertBarcodeValuesValid(
  barcodes: { type: BarcodeType; value: string }[],
  organizationId: Organization["id"]
): void {
  for (const barcode of barcodes) {
    const normalizedValue = normalizeBarcodeValue(barcode.type, barcode.value);
    const validationError = validateBarcodeValue(barcode.type, normalizedValue);
    if (validationError) {
      throw new ShelfError({
        cause: null,
        message: `Invalid barcode "${barcode.value}": ${validationError}`,
        status: 400,
        additionalData: { barcodes, organizationId },
        label,
      });
    }
  }
}

/**
 * Refuses submitted barcode ids that are not among the ids the item holds.
 * An edit form only ever sends the ids of the item's own barcodes, so any
 * other id is a barcode of another asset or kit, one deleted since the form
 * loaded, or one that does not exist. Writing it would change another item's
 * barcode, or fail part-way through the save.
 *
 * @param barcodes - The submitted barcodes; those without an id are new
 * @param heldIds - The ids of the barcodes the item holds now
 * @throws {ShelfError} 400 when a submitted id is not held
 */
function assertBarcodeIdsAreHeld(
  barcodes: { id?: string }[],
  heldIds: Set<string>
): void {
  const unknownIds = barcodes
    .map((barcode) => barcode.id)
    .filter((id): id is string => Boolean(id) && !heldIds.has(id!));
  if (unknownIds.length === 0) {
    return;
  }

  throw new ShelfError({
    cause: null,
    title: "Barcode not found",
    message:
      "A barcode on this form no longer belongs to this item. Reload the page and try again.",
    status: 400,
    additionalData: { unknownIds },
    shouldBeCaptured: false,
    label,
  });
}

/**
 * Refuses submitted barcode ids that do not belong to the asset or kit being
 * edited, before the caller writes anything. `updateBarcodes` repeats the
 * check against the rows it loads.
 *
 * @param params.barcodes - The submitted barcodes; those without an id are new
 * @param params.organizationId - The workspace
 * @param params.assetId - The asset being edited (or pass `kitId`)
 * @param params.kitId - The kit being edited (or pass `assetId`)
 * @throws {ShelfError} 400 when a submitted id is not one of the item's
 */
export async function assertBarcodeIdsBelongToItem({
  barcodes,
  organizationId,
  assetId,
  kitId,
}: {
  barcodes: { id?: string }[];
  organizationId: Organization["id"];
  assetId?: Asset["id"];
  kitId?: Kit["id"];
}): Promise<void> {
  const submittedIds = barcodes
    .map((barcode) => barcode.id)
    .filter((id): id is string => Boolean(id));
  if (submittedIds.length === 0) {
    return;
  }

  const held = await db.barcode.findMany({
    where: {
      id: { in: submittedIds },
      organizationId,
      ...(assetId && { assetId }),
      ...(kitId && { kitId }),
    },
    select: { id: true },
  });
  assertBarcodeIdsAreHeld(barcodes, new Set(held.map((barcode) => barcode.id)));
}

/**
 * The status for an error about to be reported as a unique-constraint
 * violation. A value already in use is the caller's mistake (400) even when
 * the item holding it can no longer be named; anything else keeps the default.
 *
 * @param cause - The error caught from the write
 * @returns `{ status: 400 }` for a barcode value conflict, otherwise nothing
 */
function valueConflictStatus(cause: unknown): { status?: 400 } {
  return isBarcodeValueConflict(cause) ? { status: 400 } : {};
}

/** Whether an error is Prisma's unique-constraint error on a barcode value. */
function isBarcodeValueConflict(cause: unknown): boolean {
  if (
    !(cause instanceof Error) ||
    !("code" in cause) ||
    cause.code !== "P2002"
  ) {
    return false;
  }
  const target = (cause as { meta?: { target?: unknown } }).meta?.target;
  return (
    (Array.isArray(target) || typeof target === "string") &&
    target.includes("value")
  );
}

/**
 * Turns a barcode value clash from `updateBarcodes` into the form's field
 * error naming the item that holds the value. Call it once the transaction
 * that wrote the barcodes has rolled back. Returns without throwing for any
 * other error, or when the clash is already gone.
 *
 * @param cause - The error the write threw
 * @param params.barcodes - The barcodes the edit submitted
 * @param params.organizationId - The item's workspace
 * @param params.assetId - The asset being edited (or `kitId`)
 * @param params.kitId - The kit being edited (or `assetId`)
 * @throws {ShelfError} The validation error naming the clashing value
 */
export async function explainBarcodeValueConflict(
  cause: unknown,
  {
    barcodes,
    organizationId,
    assetId,
    kitId,
  }: {
    barcodes: { type: BarcodeType; value: string }[];
    organizationId: Organization["id"];
    assetId?: Asset["id"];
    kitId?: Kit["id"];
  }
): Promise<void> {
  if (!isBarcodeValueConflict(cause)) {
    return;
  }
  await validateBarcodeUniqueness(
    barcodes,
    organizationId,
    assetId || kitId,
    assetId ? "asset" : "kit"
  );
}

/**
 * Replaces the barcodes of one asset or kit with the submitted list, matching
 * rows by id: submitted rows with an id are updated, rows without one are
 * created, and held rows missing from the list are deleted.
 *
 * Pass `tx` to write inside the caller's transaction, so the barcodes commit
 * or roll back with the rest of the edit. Without it the writes run in a
 * transaction of their own. With `tx`, a value another item holds is thrown
 * as Prisma's unique-constraint error: the caller turns it into the field
 * error with `explainBarcodeValueConflict` once its transaction has rolled
 * back, because a failed statement leaves the transaction unusable.
 *
 * @param params.barcodes - The full list the item should hold after the call
 * @param params.assetId - The asset being edited (or `kitId`)
 * @param params.kitId - The kit being edited (or `assetId`)
 * @param params.organizationId - The item's workspace
 * @param params.userId - The editor, for error context
 * @param params.tx - The caller's open transaction, when there is one
 * @throws {ShelfError} 400 for an invalid value or a barcode id the item does
 *   not hold; a validation error naming the field for a value another item
 *   holds
 */
export async function updateBarcodes({
  barcodes,
  assetId,
  kitId,
  organizationId,
  userId,
  tx,
}: {
  barcodes: { id?: string; type: BarcodeType; value: string }[];
  assetId?: Asset["id"];
  kitId?: Kit["id"];
  organizationId: Organization["id"];
  userId: User["id"];
  tx?: BarcodeReleaseClient;
}): Promise<void> {
  const client = tx ?? db;
  try {
    assertBarcodeValuesValid(barcodes, organizationId);

    // Let Prisma handle unique constraint violations for performance

    // Get existing barcodes
    const existingBarcodes = await client.barcode.findMany({
      where: {
        organizationId,
        ...(assetId && { assetId }),
        ...(kitId && { kitId }),
      },
    });

    assertBarcodeIdsAreHeld(
      barcodes,
      new Set(existingBarcodes.map((barcode) => barcode.id))
    );

    const heldById = new Map(existingBarcodes.map((b) => [b.id, b]));
    const unchangedIndexes = new Set<number>();
    for (let i = 0; i < barcodes.length; i++) {
      const barcode = barcodes[i];
      if (!barcode.id) {
        continue;
      }
      const held = heldById.get(barcode.id);
      if (
        held !== undefined &&
        held.type === barcode.type &&
        held.value === normalizeBarcodeValue(barcode.type, barcode.value)
      ) {
        unchangedIndexes.add(i);
      }
    }
    await assertBarcodesAreNotShelfQr(barcodes, {
      skipIndexes: unchangedIndexes,
    });

    // Separate barcodes into updates and creates
    const barcodesToUpdate = barcodes.filter((barcode) => barcode.id);
    const barcodesToCreate = barcodes.filter((barcode) => !barcode.id);

    // Find barcodes to delete (existing ones not in the new list)
    const submittedIds = new Set(barcodes.map((b) => b.id).filter(Boolean));
    const barcodesToDelete = existingBarcodes.filter(
      (existing) => !submittedIds.has(existing.id)
    );

    // Barcodes whose value this item does not hold yet: new ones, and
    // existing ones whose value changes.
    const heldValueById = new Map(existingBarcodes.map((b) => [b.id, b.value]));
    const barcodesTakingAValue = barcodes.filter(
      (barcode) =>
        !barcode.id ||
        heldValueById.get(barcode.id) !==
          normalizeBarcodeValue(barcode.type, barcode.value)
    );

    const operations: Prisma.PrismaPromise<unknown>[] = [];

    // First, so a submitted value held by an unattached row is free before
    // the updates and creates below write it.
    if (barcodesTakingAValue.length > 0) {
      operations.push(
        releaseUnattachedBarcodes(client, {
          barcodes: barcodesTakingAValue,
          organizationId,
          keepIds: barcodesToUpdate.map((barcode) => barcode.id!),
        })
      );
    }

    // Removed barcodes go before the updates and creates, so a value dropped
    // from one row and added back on another is free when it is written.
    if (barcodesToDelete.length > 0) {
      operations.push(
        client.barcode.deleteMany({
          where: {
            id: { in: barcodesToDelete.map((b) => b.id) },
            organizationId, // Security: ensure we only delete from this org
            ...(assetId && { assetId }),
            ...(kitId && { kitId }),
          },
        })
      );
    }

    // Update existing barcodes
    for (const barcode of barcodesToUpdate) {
      operations.push(
        client.barcode.update({
          where: {
            id: barcode.id!,
            organizationId, // Security: ensure the barcode belongs to this org
            ...(assetId && { assetId }),
            ...(kitId && { kitId }),
          },
          data: {
            type: barcode.type,
            value: normalizeBarcodeValue(barcode.type, barcode.value),
          },
        })
      );
    }

    // Create new barcodes
    for (const barcode of barcodesToCreate) {
      operations.push(
        client.barcode.create({
          data: {
            type: barcode.type,
            value: normalizeBarcodeValue(barcode.type, barcode.value),
            organizationId,
            ...(assetId && { assetId }),
            ...(kitId && { kitId }),
          },
        })
      );
    }

    // The order above matters (releases and removals free values before the
    // writes take them), so inside a caller's transaction each query runs
    // only after the one before it has finished.
    if (tx) {
      for (const operation of operations) {
        await operation;
      }
    } else {
      await db.$transaction(operations);
    }
  } catch (cause) {
    // A refusal raised above (an invalid value, a barcode id the item does
    // not hold) already says what is wrong; keep it.
    if (isLikeShelfError(cause) && cause.status === 400) {
      throw cause;
    }
    if (isBarcodeValueConflict(cause)) {
      // Inside a caller's transaction the caller explains it after rollback.
      if (tx) {
        throw cause;
      }
      await explainBarcodeValueConflict(cause, {
        barcodes,
        organizationId,
        assetId,
        kitId,
      });
    }

    throw maybeUniqueConstraintViolation(cause, "Barcode", {
      additionalData: { barcodes, assetId, kitId, organizationId, userId },
    });
  }
}

/**
 * Extracts barcodes from import data and validates them for import
 * Similar to QR code import validation - checks for duplicates and organization ownership
 */
export type BarcodePerImportedAsset = {
  key: string;
  title: string;
  row: number;
  barcodes: { type: BarcodeType; value: string; existingId?: string }[];
};

/** Represents a barcode value that appears on multiple assets in the import data */
export type DuplicateBarcode = {
  /** The barcode value (e.g. "05743") */
  value: string;
  /** The assets that share this barcode value */
  assets: {
    /** Asset title from the CSV */
    title: string;
    /** The barcode type for this occurrence (e.g. "Code128", "EAN13") */
    type: BarcodeType;
    /** Row number in the CSV file (1-based, includes header) */
    row: number;
  }[];
};

/**
 * The five barcode CSV columns and the {@link BarcodeType} each maps to.
 *
 * Single source of truth for both the import entitlement guard (in
 * `createAssetsFromContentImport`) and {@link parseBarcodesFromImportData}.
 * Keeping them derived from one list prevents the two from drifting — the class
 * of bug where `ExternalQR`/`EAN13` were parsed but omitted from the guard, so
 * files carrying only those types imported and silently dropped the barcodes
 * when the destination workspace lacked the barcodes add-on.
 */
export const BARCODE_IMPORT_COLUMNS: { column: string; type: BarcodeType }[] = [
  { column: "barcode_Code128", type: "Code128" },
  { column: "barcode_Code39", type: "Code39" },
  { column: "barcode_DataMatrix", type: "DataMatrix" },
  { column: "barcode_ExternalQR", type: "ExternalQR" },
  { column: "barcode_EAN13", type: "EAN13" },
];

/**
 * Whether any row in a content-import payload carries a value in ANY barcode
 * column. Used by the import to reject barcode data when the workspace lacks
 * the barcodes add-on, rather than silently discarding it.
 *
 * @param data - The parsed content-import rows.
 * @returns True if at least one row has a non-empty barcode cell.
 */
export function importDataHasBarcodes(
  data: CreateAssetFromContentImportPayload[]
): boolean {
  return data.some((asset) =>
    BARCODE_IMPORT_COLUMNS.some(({ column }) => {
      // Match the parser: a whitespace-only cell is not barcode data, so it
      // mustn't trip the "barcodes disabled" 403 for those workspaces.
      const value = asset[column];
      return typeof value === "string" && value.trim() !== "";
    })
  );
}

export async function parseBarcodesFromImportData({
  data,
  userId,
  organizationId,
}: {
  data: CreateAssetFromContentImportPayload[];
  userId: User["id"];
  organizationId: Organization["id"];
}) {
  try {
    const barcodePerAsset: BarcodePerImportedAsset[] = [];

    // Extract barcode data from each asset
    data.forEach((asset, index) => {
      const assetBarcodes: { type: BarcodeType; value: string }[] = [];

      BARCODE_IMPORT_COLUMNS.forEach(({ column, type }) => {
        const columnValue = asset[column];
        if (
          columnValue &&
          typeof columnValue === "string" &&
          columnValue.trim()
        ) {
          // One cell may carry several barcodes of this type. A value may
          // itself contain a comma, so it is read back quote-aware — see
          // `decodeCsvListCell`.
          const values = decodeCsvListCell(columnValue);
          values.forEach((value) => {
            // Validate barcode format (preserve case for ExternalQR)
            const normalizedValue = normalizeBarcodeValue(type, value);
            const validationError = validateBarcodeValue(type, normalizedValue);
            if (validationError) {
              throw new ShelfError({
                cause: null,
                message: `Invalid ${type} barcode "${value}" for asset "${asset.title}": ${validationError}`,
                additionalData: { asset: asset.title, type, value },
                label,
                shouldBeCaptured: false,
              });
            }
            assetBarcodes.push({ type, value: normalizedValue });
          });
        }
      });

      // The same ceiling the asset form applies.
      if (assetBarcodes.length > MAX_BARCODES_PER_ITEM) {
        throw new ShelfError({
          cause: null,
          title: "Too many barcodes",
          message: `Asset "${asset.title}" (row ${index + 2}) has ${
            assetBarcodes.length
          } barcodes. An asset can have up to ${MAX_BARCODES_PER_ITEM}.`,
          additionalData: { asset: asset.title, count: assetBarcodes.length },
          status: 400,
          label,
          shouldBeCaptured: false,
        });
      }

      // Only add to results if asset has barcodes
      if (assetBarcodes.length > 0) {
        barcodePerAsset.push({
          key: asset.key,
          title: asset.title,
          row: index + 2, // +1 for header row, +1 for 0-based index
          barcodes: assetBarcodes,
        });
      }
    });

    if (barcodePerAsset.length === 0) {
      return []; // No barcodes to validate
    }

    const existingShelfQrIds = await findExistingShelfQrIds(
      barcodePerAsset.flatMap((asset) => asset.barcodes)
    );
    if (existingShelfQrIds.size > 0) {
      for (const asset of barcodePerAsset) {
        for (const barcode of asset.barcodes) {
          if (barcode.type !== BarcodeType.ExternalQR) continue;
          const qrId = getShelfQrCandidateId(barcode.value);
          if (qrId && existingShelfQrIds.has(qrId)) {
            throw new ShelfError({
              cause: null,
              title: "Shelf QR code",
              message: SHELF_QR_AS_EXTRA_CODE_MESSAGE,
              status: 400,
              additionalData: {
                asset: asset.title,
                row: asset.row,
                type: barcode.type,
                value: barcode.value,
              },
              label,
              shouldBeCaptured: false,
            });
          }
        }
      }
    }

    // Collect all barcode values and track which assets use each
    const allBarcodeValues: string[] = [];
    const barcodeAssetsMap = new Map<
      string,
      { title: string; type: BarcodeType; row: number }[]
    >();

    barcodePerAsset.forEach((asset) => {
      asset.barcodes.forEach((barcode) => {
        allBarcodeValues.push(barcode.value);
        const existing = barcodeAssetsMap.get(barcode.value);
        const entry = {
          title: asset.title,
          type: barcode.type,
          row: asset.row,
        };
        if (existing) {
          existing.push(entry);
        } else {
          barcodeAssetsMap.set(barcode.value, [entry]);
        }
      });
    });

    // Check for duplicates within the import data
    const duplicateBarcodes: DuplicateBarcode[] = [];
    for (const [value, assets] of barcodeAssetsMap) {
      if (assets.length > 1) {
        duplicateBarcodes.push({
          value,
          assets,
        });
      }
    }

    if (duplicateBarcodes.length > 0) {
      throw new ShelfError({
        cause: null,
        title: "Duplicate barcodes in import data",
        message:
          "Some barcodes appear multiple times in the import data. Each barcode must be unique.",
        additionalData: { duplicateBarcodes },
        label,
        shouldBeCaptured: false,
      });
    }

    // Check existing barcodes in the current organization only
    const existingBarcodes = await db.barcode.findMany({
      where: {
        value: { in: allBarcodeValues },
        organizationId, // Only check within current organization
      },
      include: {
        asset: { select: { title: true } },
        kit: { select: { name: true } },
      },
    });

    // Check for barcodes already linked to assets or kits in this organization
    const linkedBarcodes = existingBarcodes.filter(
      (barcode) => barcode.assetId || barcode.kitId
    );

    if (linkedBarcodes.length > 0) {
      const linkedDetails = linkedBarcodes.map((barcode) => {
        const sources = barcodeAssetsMap.get(barcode.value);
        const linkedTo =
          barcode.asset?.title || barcode.kit?.name || "Unknown item";
        return `${barcode.value} (${sources?.[0]?.type}) - already linked to "${linkedTo}"`;
      });

      throw new ShelfError({
        cause: null,
        message: `Some barcodes are already linked to other assets or kits in your organization. Please use unlinked barcodes: ${linkedDetails.join(
          ", "
        )}`,
        additionalData: { linkedBarcodes: linkedDetails },
        label,
        shouldBeCaptured: false,
      });
    }

    // Create a map of existing orphaned barcodes that can be reused
    const orphanedBarcodeMap = new Map<string, string>();
    existingBarcodes
      .filter((barcode) => !barcode.assetId && !barcode.kitId) // Only orphaned barcodes
      .forEach((barcode) => {
        orphanedBarcodeMap.set(barcode.value, barcode.id);
      });

    // Add existing IDs to barcodes that can be reused
    return barcodePerAsset.map((asset) => ({
      ...asset,
      barcodes: asset.barcodes.map((barcode) => ({
        ...barcode,
        existingId: orphanedBarcodeMap.get(barcode.value),
      })),
    }));
  } catch (cause) {
    const isShelfError = isLikeShelfError(cause);
    throw new ShelfError({
      cause,
      message: isShelfError
        ? cause.message
        : "Failed to process barcodes from import data",
      additionalData: {
        data: data.length,
        userId,
        organizationId,
        ...(isShelfError && cause.additionalData),
      },
      label,
    });
  }
}
