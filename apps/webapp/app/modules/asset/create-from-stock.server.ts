/**
 * Create assets from stock.
 *
 * Takes N units out of a quantity-tracked pool and creates N individually
 * tracked assets from them, in one transaction:
 *
 * 1. The pool goes down by N through `applyQuantityAdjustment`, the locked
 *    path the Adjust dialog uses, so the same holds refuse it: the chosen
 *    source's units left, custody, kits, bookings and manual placements. The
 *    stock ledger records the units as `INDIVIDUALIZED`.
 * 2. The N assets are written in the same transaction, each with the pool's
 *    description, category, tags, booking availability, per-unit valuation
 *    and custom field values, plus the chosen model and the source location.
 * 3. One note on the pool links the new assets; one note on each new asset
 *    links back to the pool.
 *
 * A failure anywhere rolls all of it back, and the pool's row lock is held
 * from the check to the commit, so two people converting at once can never
 * take more units than are free. A chosen model's row is locked before the
 * pool's. The main image is copied after the commit, best effort, like a
 * duplicate's.
 *
 * @see {@link file://../consumption-log/service.server.ts} `applyQuantityAdjustment`
 * @see {@link file://../../routes/_layout+/assets.$assetId.overview.create-from-stock.tsx}
 */

import { AssetType, ErrorCorrection, Prisma } from "@prisma/client";
import type { Asset } from "@prisma/client";
import { sourceKey } from "@shelf/quantity-control";
import { db } from "~/database/db.server";
import { LONG_TRANSACTION_OPTIONS } from "~/database/transaction-options.server";
import { recordEvents } from "~/modules/activity-event/service.server";
import { planModelDefaultFill } from "~/modules/asset-model/defaults";
import { getAssetModelsDefaults } from "~/modules/asset-model/defaults.server";
import {
  loadCompetingHolds,
  peakOverWindow,
} from "~/modules/booking/sources/capacity.server";
import {
  assetModelNotFound,
  lockAssetModelPoolsForShrink,
} from "~/modules/booking-model-request/service.server";
import { checkAndNotifyLowStock } from "~/modules/consumption-log/low-stock.server";
import { lockAssetForQuantityUpdate } from "~/modules/consumption-log/quantity-lock.server";
import type { QuantityAdjustmentTxClient } from "~/modules/consumption-log/service.server";
import {
  applyQuantityAdjustment,
  writeAdjustmentLocationNotes,
} from "~/modules/consumption-log/service.server";
import {
  createAssetLocationMoveNotes,
  firstPlacementMove,
} from "~/modules/location-note/service.server";
import { createNotesPerAsset } from "~/modules/note/service.server";
import { USER_NAME_SELECT } from "~/modules/user/fields";
import { isDeadlockError, ShelfError } from "~/utils/error";
import type { ErrorLabel } from "~/utils/error";
import { id } from "~/utils/id/id.server";
import { Logger } from "~/utils/logger";
import {
  wrapAssetsWithDataForNote,
  wrapLinkForNote,
  wrapUserLinkForNote,
} from "~/utils/markdoc-wrappers";
import { threeDaysFromNow } from "~/utils/one-week-from-now";
import { readCommittedUnits } from "./availability-primitives.server";
import type { AssetsFromStockSource } from "./create-from-stock";
import {
  assetsFromStockTitles,
  DEFAULT_START_NUMBER,
  MAX_ASSETS_FROM_STOCK,
  MAX_START_NUMBER,
  MIN_ASSET_NAME_LENGTH,
} from "./create-from-stock";
import { getCreatedAtStamps } from "./created-at-stamps.server";
import { buildCustodySourceOptions } from "./custody-source";
import { loadCustodySources } from "./custody-source.server";
import { getNextSequentialIds } from "./sequential-id.server";
import {
  discardUnsavedAssetMainImage,
  uploadDuplicateAssetMainImage,
} from "./service.server";

const label: ErrorLabel = "Assets";

/** Attempts at the whole transaction when it loses to a concurrent writer. */
const MAX_ATTEMPTS = 3;

/**
 * "From now on" for the units bookings plan at a source. A date the booking
 * filter can hold: Prisma refuses to serialise the JS max date.
 */
const PLANNING_HORIZON = new Date("9999-12-31T00:00:00.000Z");

/** What the dialog asks for. */
export type CreateAssetsFromStockInput = {
  /** The quantity-tracked pool the units come from. */
  poolId: string;
  organizationId: string;
  userId: string;
  /** How many units to take out, one asset each. */
  count: number;
  /**
   * Where the units come from and the new assets are placed: a location id
   * of one of the pool's placements, or the unplaced source.
   */
  source: string;
  /** The name typed in the dialog; several assets get a number after it. */
  title: string;
  /** The first number when there are several; 1 when left out. */
  startNumber?: number;
  /** An asset model for every new asset. */
  assetModelId?: string | null;
};

/** The assets made and where they were placed. */
export type CreateAssetsFromStockResult = {
  assets: { id: string; title: string }[];
  locationId: string | null;
};

/**
 * Creates `count` individually tracked assets from free units of a
 * quantity-tracked pool, and lowers the pool by the same amount. See the
 * module header for what is copied and why it is one transaction.
 *
 * @returns The new assets, in name order, and where they were placed
 * @throws {ShelfError} 400 when the pool is not quantity-tracked, is
 *   archived, the count, name or start number is out of range, or the
 *   source does not have that many free units; 404 when the pool, location
 *   or model is not in the workspace
 */
export async function createAssetsFromStock(
  input: CreateAssetsFromStockInput
): Promise<CreateAssetsFromStockResult> {
  const {
    poolId,
    organizationId,
    userId,
    count,
    source,
    startNumber = DEFAULT_START_NUMBER,
  } = input;
  const title = input.title.trim();

  if (!Number.isInteger(count) || count < 1 || count > MAX_ASSETS_FROM_STOCK) {
    throw new ShelfError({
      cause: null,
      message: `Choose between 1 and ${MAX_ASSETS_FROM_STOCK} assets.`,
      additionalData: { poolId, count },
      label,
      status: 400,
      shouldBeCaptured: false,
    });
  }
  if (title.length < MIN_ASSET_NAME_LENGTH) {
    throw new ShelfError({
      cause: null,
      message: `Enter a name of at least ${MIN_ASSET_NAME_LENGTH} characters.`,
      additionalData: { poolId },
      label,
      status: 400,
      shouldBeCaptured: false,
    });
  }
  if (
    !Number.isInteger(startNumber) ||
    startNumber < 0 ||
    startNumber > MAX_START_NUMBER
  ) {
    throw new ShelfError({
      cause: null,
      message: `Start at a whole number between 0 and ${MAX_START_NUMBER}.`,
      additionalData: { poolId, startNumber },
      label,
      status: 400,
      shouldBeCaptured: false,
    });
  }

  for (let attempt = 1; ; attempt++) {
    let converted: Awaited<ReturnType<typeof convertInTransaction>>;
    try {
      converted = await db.$transaction(
        (tx) => convertInTransaction(tx, { ...input, title, startNumber }),
        LONG_TRANSACTION_OPTIONS
      );
    } catch (cause) {
      // Both leave nothing behind: the transaction is rolled back, and what
      // reaches outside it (image copies, location lines, the low-stock mail)
      // only runs after a commit.
      const lostToAnotherWriter =
        isSequentialIdCollision(cause) || isDeadlockError(cause);
      if (lostToAnotherWriter && attempt < MAX_ATTEMPTS) continue;
      if (cause instanceof ShelfError) throw cause;
      throw new ShelfError({
        cause,
        message:
          "Something went wrong while creating assets from stock. Please try again or contact support.",
        additionalData: { poolId, organizationId, count, source },
        label,
      });
    }

    // Outside the retry: the conversion is saved, so nothing after the
    // commit may turn it into an error or a second attempt.
    const { pool, created, adjustment, actor } = converted;
    await afterCommit({ pool, created, adjustment, actor, userId, count });
    return {
      assets: created.map(({ id, title }) => ({ id, title })),
      locationId: adjustment.location.locationId,
    };
  }
}

/** A sequential id another writer took between allocation and insert. */
function isSequentialIdCollision(cause: unknown) {
  if (!(cause instanceof Prisma.PrismaClientKnownRequestError)) return false;
  const target = cause.meta?.target;
  return (
    cause.code === "P2002" &&
    (Array.isArray(target)
      ? target.includes("sequentialId")
      : String(target ?? "").includes("sequentialId"))
  );
}

/** The pool fields the new assets copy. */
const POOL_SELECT = {
  id: true,
  organizationId: true,
  title: true,
  type: true,
  unitOfMeasure: true,
  archivedAt: true,
  description: true,
  categoryId: true,
  valuation: true,
  availableToBook: true,
  mainImage: true,
  tags: { select: { id: true } },
  customFields: {
    where: { customField: { active: true, deletedAt: null } },
    select: { customFieldId: true, value: true },
  },
} satisfies Prisma.AssetSelect;

type Pool = Prisma.AssetGetPayload<{ select: typeof POOL_SELECT }>;

type Created = Pick<Asset, "id" | "title" | "type" | "unitOfMeasure">;

/**
 * The stock item's activity note. The list of new assets ends its sentence,
 * because it reads "3 assets" on the web and "3 assets created" in the phone
 * app, which prints the tag's action word too.
 */
function poolNoteContent({
  actorLink,
  created,
}: {
  actorLink: string;
  created: Created[];
}) {
  const count = created.length;
  const what =
    count === 1
      ? "unit of this stock into an individual asset"
      : "units of this stock into individual assets";
  return `${actorLink} turned **${count}** ${what}: ${wrapAssetsWithDataForNote(
    created,
    "created"
  )}. The stock went down by **${count}**.`;
}

async function convertInTransaction(
  tx: QuantityAdjustmentTxClient,
  {
    poolId,
    organizationId,
    userId,
    count,
    source,
    title,
    startNumber,
    assetModelId,
  }: CreateAssetsFromStockInput
) {
  // Model row, then asset row: the order the check-out paths take the two in.
  // Inserting an asset with a model takes a key-share lock on the model's row,
  // so locking the pool first could deadlock with a check-out holding the
  // model. The lock on the model leaves key-share locks free, because linking
  // assets to a model takes the two the other way round: the selected assets,
  // this pool possibly among them, then a key-share lock on the model.
  // Also proves the model is in this workspace.
  if (assetModelId) {
    const lockedModels = await lockAssetModelPoolsForShrink(
      tx,
      [assetModelId],
      organizationId
    );
    if (!lockedModels.has(assetModelId)) throw assetModelNotFound();
  }
  // Every read below, and the adjustment's checks, see the pool as it is
  // until the commit.
  await lockAssetForQuantityUpdate(tx, poolId, organizationId);

  const pool: Pool = await tx.asset.findFirstOrThrow({
    // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: reads the archive state to refuse an archived pool with its own message
    where: { id: poolId, organizationId },
    select: POOL_SELECT,
  });

  if (pool.type !== AssetType.QUANTITY_TRACKED) {
    throw new ShelfError({
      cause: null,
      message: "Only quantity-tracked assets have stock to create assets from.",
      additionalData: { poolId },
      label,
      status: 400,
      shouldBeCaptured: false,
    });
  }
  if (pool.archivedAt) {
    throw new ShelfError({
      cause: null,
      title: "Asset is archived",
      message: "Reinstate this asset before creating assets from its stock.",
      additionalData: { poolId },
      label,
      status: 400,
      shouldBeCaptured: false,
    });
  }

  // Lowers the total at the source, under the same checks as a removal in
  // the Adjust dialog. Throws, and so rolls everything back, when the
  // source has fewer free units than asked for.
  const adjustment = await applyQuantityAdjustment(tx, {
    assetId: poolId,
    quantity: count,
    category: "INDIVIDUALIZED",
    direction: "subtract",
    userId,
    organizationId,
    locationId: source,
  });
  const locationId = adjustment.location.locationId;

  // A model's defaults fill what the pool leaves empty, as when an asset
  // joins a model anywhere else.
  let categoryId = pool.categoryId;
  let valuation = pool.valuation;
  const customFieldValues = pool.customFields.map((field) => ({
    customFieldId: field.customFieldId,
    value: field.value as Prisma.InputJsonValue,
  }));
  if (assetModelId) {
    const defaults = (
      await getAssetModelsDefaults(
        { assetModelIds: [assetModelId], organizationId },
        tx
      )
    ).get(assetModelId);
    if (defaults) {
      const fill = planModelDefaultFill({
        model: defaults,
        current: {
          categoryId,
          valuation,
          customFieldIdsWithValue: new Set(
            customFieldValues.map((field) => field.customFieldId)
          ),
        },
      });
      categoryId = fill.categoryId ?? categoryId;
      valuation = fill.valuation ?? valuation;
      for (const fieldDefault of fill.customFields) {
        customFieldValues.push({
          customFieldId: fieldDefault.customFieldId,
          value: fieldDefault.value as unknown as Prisma.InputJsonValue,
        });
      }
    }
  }

  const titles = assetsFromStockTitles(title, count, startNumber);
  const sequentialIds = await getNextSequentialIds(organizationId, count, tx);
  const createdAts = await getCreatedAtStamps(organizationId, count, tx);
  const created: Created[] = titles.map((assetTitle) => ({
    id: id(),
    title: assetTitle,
    type: AssetType.INDIVIDUAL,
    unitOfMeasure: null,
  }));
  const assetIds = created.map((asset) => asset.id);

  // One statement per table, plus one per tag of the pool, so the number of
  // queries the pool's lock is held for does not grow with the count. Each
  // asset ends up as `createAsset` would leave an individual asset.
  // @see {@link file://./service.server.ts} `createAsset`
  await tx.asset.createMany({
    data: created.map((asset, index) => ({
      id: asset.id,
      title: asset.title,
      description: pool.description,
      sequentialId: sequentialIds[index],
      createdAt: createdAts[index],
      type: AssetType.INDIVIDUAL,
      // The pool's valuation is per unit (its total value is valuation times
      // quantity), so each asset made from one unit carries it.
      valuation,
      availableToBook: pool.availableToBook,
      userId,
      organizationId,
      categoryId,
      assetModelId: assetModelId || null,
    })),
  });
  await tx.qr.createMany({
    data: assetIds.map((assetId) => ({
      id: id(),
      version: 0,
      errorCorrection: ErrorCorrection.L,
      userId,
      organizationId,
      assetId,
    })),
  });
  // The pool's own tags, so already in this workspace.
  for (const tag of pool.tags) {
    await tx.tag.update({
      where: { id: tag.id, organizationId },
      data: {
        assets: { connect: assetIds.map((assetId) => ({ id: assetId })) },
      },
    });
  }
  if (customFieldValues.length > 0) {
    await tx.assetCustomFieldValue.createMany({
      data: assetIds.flatMap((assetId) =>
        customFieldValues.map((field) => ({ ...field, assetId }))
      ),
    });
  }
  if (locationId) {
    await tx.assetLocation.createMany({
      data: assetIds.map((assetId) => ({
        assetId,
        locationId,
        organizationId,
        quantity: 1,
      })),
    });
  }

  await recordEvents(
    assetIds.flatMap((assetId) => [
      {
        organizationId,
        actorUserId: userId,
        action: "ASSET_CREATED" as const,
        entityType: "ASSET" as const,
        entityId: assetId,
        assetId,
      },
      ...(locationId
        ? [
            {
              organizationId,
              actorUserId: userId,
              action: "ASSET_LOCATION_CHANGED" as const,
              entityType: "ASSET" as const,
              entityId: assetId,
              assetId,
              locationId,
              field: "locationId",
              fromValue: null,
              toValue: locationId,
            },
          ]
        : []),
    ]),
    tx
  );

  const actor = await tx.user.findUniqueOrThrow({
    where: { id: userId },
    select: { id: true, ...USER_NAME_SELECT },
  });
  const actorLink = wrapUserLinkForNote(actor);
  const poolLink = wrapLinkForNote(`/assets/${pool.id}`, pool.title);

  await createNotesPerAsset(
    {
      notes: [
        {
          assetId: pool.id,
          content: poolNoteContent({ actorLink, created }),
        },
        ...assetIds.map((assetId) => ({
          assetId,
          content: `${actorLink} created this asset from the stock of ${poolLink}.`,
        })),
      ],
      type: "UPDATE",
      userId,
      organizationId,
    },
    tx
  );

  return { pool, created, adjustment, actor };
}

/** Image copies run this many at a time, so a full batch stays well inside a request. */
const IMAGE_COPY_CONCURRENCY = 5;

/**
 * How long the request waits for image copies, well inside the platform's
 * request limit (100 s behind Cloudflare). Later copies finish after the
 * response; each one logs its own failure.
 */
const IMAGE_COPY_WAIT_MS = 20_000;

/**
 * Everything after the commit, best effort: the location timelines, the
 * copied main image and the low-stock check. The assets and the lower total
 * are saved; none of this can undo them.
 */
async function afterCommit({
  pool,
  created,
  adjustment,
  actor,
  userId,
  count,
}: {
  pool: Pool;
  created: Created[];
  adjustment: Awaited<ReturnType<typeof applyQuantityAdjustment>>;
  actor: Parameters<typeof createAssetLocationMoveNotes>[0]["actor"];
  userId: string;
  count: number;
}) {
  await writeAdjustmentLocationNotes({
    result: adjustment,
    userId,
    quantity: count,
    category: "INDIVIDUALIZED",
    direction: "subtract",
  });

  const { locationId, locationName } = adjustment.location;
  if (locationId) {
    try {
      await createAssetLocationMoveNotes({
        moves: created.map((asset) =>
          firstPlacementMove(
            asset,
            { id: locationId, name: locationName ?? "" },
            1
          )
        ),
        actor,
      });
    } catch (cause) {
      Logger.error(
        new ShelfError({
          cause,
          message: "Could not write the location line for assets from stock",
          additionalData: { poolId: pool.id, locationId },
          label,
        })
      );
    }
  }

  const mainImage = pool.mainImage;
  if (mainImage) {
    const copyImage = async (asset: Created) => {
      try {
        const copy = await uploadDuplicateAssetMainImage(
          mainImage,
          asset.id,
          userId
        );
        // A copy can finish after the response; it never replaces an
        // image someone set on the new asset in the meantime.
        const saved = await db.asset.updateMany({
          where: {
            id: asset.id,
            organizationId: pool.organizationId,
            mainImage: null,
            archivedAt: null,
          },
          data: {
            mainImage: copy.mainImage,
            mainImageExpiration: threeDaysFromNow(),
          },
        });
        if (saved.count === 0) {
          await discardUnsavedAssetMainImage({
            assetId: asset.id,
            organizationId: pool.organizationId,
            upload: { path: copy.path, thumbnailPath: null },
          });
        }
      } catch (cause) {
        Logger.error(
          new ShelfError({
            cause,
            message: "Skipping the image of an asset created from stock",
            additionalData: { assetId: asset.id, poolId: pool.id, userId },
            label,
          })
        );
      }
    };
    const copies = (async () => {
      for (let i = 0; i < created.length; i += IMAGE_COPY_CONCURRENCY) {
        await Promise.all(
          created.slice(i, i + IMAGE_COPY_CONCURRENCY).map(copyImage)
        );
      }
    })();
    // The conversion is saved, so the response never waits past the
    // deadline for pictures: copies still running finish on their own.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      copies,
      new Promise((resolve) => {
        timer = setTimeout(resolve, IMAGE_COPY_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  await checkAndNotifyLowStock({
    assetId: pool.id,
    userId,
    organizationId: adjustment.asset.organizationId,
  });
}

/** What the dialog shows before anything is submitted. */
export type AssetsFromStockChoices = {
  /** All of the pool's units, free or not. */
  total: number;
  /** Units no custody, kit or booking reservation holds. */
  free: number;
  /**
   * Where the units can come from: one option per placement, then
   * "Unplaced" when there are unplaced units. Each says how many it has left
   * and how many bookings plan to take from it.
   */
  options: AssetsFromStockSource[];
};

/**
 * Reads the dialog's numbers for a pool: the free units, the sources, and
 * what bookings plan to take from each source. The submit checks the free
 * units and the source's units left again under the pool's lock; planned
 * units only feed the dialog's warning. A booking slice that plans no source
 * (LEGACY) counts only for its units already out from a recorded location.
 *
 * @param args.assetId - A pool already org-verified by the caller's loader
 * @param args.organizationId - The caller's organization
 * @param args.total - `Asset.quantity`
 */
export async function getAssetsFromStockChoices({
  assetId,
  organizationId,
  total,
}: {
  assetId: string;
  organizationId: string;
  total: number;
}): Promise<AssetsFromStockChoices> {
  const window = { from: new Date(), to: PLANNING_HORIZON };
  const [{ state }, { committed }, holds] = await Promise.all([
    loadCustodySources(db, { assetId, total }),
    readCommittedUnits({ assetId, organizationId, tx: db }),
    loadCompetingHolds(db, { organizationId, assetIds: [assetId], window }),
  ]);
  const locations = await db.location.findMany({
    where: {
      id: { in: state.placements.map((p) => p.locationId) },
      organizationId,
    },
    select: { id: true, name: true, parent: { select: { name: true } } },
  });
  return {
    total,
    free: Math.max(0, total - committed),
    options: buildCustodySourceOptions(
      state,
      locations.map((l) => ({
        id: l.id,
        name: l.name,
        parentName: l.parent?.name ?? null,
      }))
    ).map((option) => {
      const key = sourceKey({
        kind: option.locationId ? "LOCATION" : "UNPLACED",
        locationId: option.locationId,
      });
      return {
        ...option,
        planned: peakOverWindow(
          holds.filter((hold) => hold.sourceKey === key),
          window
        ),
      };
    }),
  };
}
