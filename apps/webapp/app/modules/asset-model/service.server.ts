import type { AssetModel, Organization, User } from "@prisma/client";
import { Prisma } from "@prisma/client";
import type { ExtendedPrismaClient } from "~/database/db.server";
import { db } from "~/database/db.server";
import { getSupabaseAdmin } from "~/integrations/supabase/client";
import type { RecordEventTxClient } from "~/modules/activity-event/service.server";
import { recordEvents } from "~/modules/activity-event/service.server";
import type { ModelDefaultsTxClient } from "~/modules/asset-model/defaults.server";
import {
  buildAssetModelChangeNote,
  resolveUserLink,
} from "~/modules/note/helpers.server";
import { createLoadUserForNotes } from "~/modules/note/load-user-for-notes.server";
import type { NotesTxClient } from "~/modules/note/service.server";
import { createNotes } from "~/modules/note/service.server";
import { ASSET_MAX_IMAGE_UPLOAD_SIZE, PUBLIC_BUCKET } from "~/utils/constants";
import {
  assertBulkDeleteConfirmed,
  assertDeleteConfirmedFor,
} from "~/utils/delete-confirmation.server";
import type { ErrorLabel } from "~/utils/error";
import {
  ShelfError,
  isLikeShelfError,
  maybeUniqueConstraintViolation,
  rethrowIfClientError,
} from "~/utils/error";
import { ALL_SELECTED_KEY } from "~/utils/list";
import { assertCategoryBelongsToOrg } from "~/utils/org-validation.server";
import { getFileUploadPath, parseFileFormData } from "~/utils/storage.server";
import type {
  CreateAssetFromContentImportPayload,
  ICustomFieldValueJson,
} from "../asset/types";

const label: ErrorLabel = "Asset Model";

/**
 * Creates a new asset model (template/grouping entity for assets).
 * Asset models provide default values when creating new assets from them.
 */
export async function createAssetModel({
  name,
  description,
  defaultCategoryId,
  defaultValuation,
  userId,
  organizationId,
}: Pick<AssetModel, "name" | "organizationId"> & {
  description?: string | null;
  defaultCategoryId?: string | null;
  defaultValuation?: number | null;
  userId: User["id"];
}) {
  // why: defaultCategoryId comes from form input and Prisma's foreign key
  // only proves the row exists, not that it belongs to this workspace —
  // without this the model would connect another tenant's category. Runs
  // outside the try so its 400 reaches the form instead of being rewritten
  // into the generic constraint-violation message.
  if (defaultCategoryId) {
    await assertCategoryBelongsToOrg({
      categoryId: defaultCategoryId,
      organizationId,
    });
  }

  try {
    return await db.assetModel.create({
      data: {
        name: name.trim(),
        description,
        defaultValuation,
        defaultCategory: defaultCategoryId
          ? { connect: { id: defaultCategoryId } }
          : undefined,
        createdBy: {
          connect: { id: userId },
        },
        organization: {
          connect: { id: organizationId },
        },
      },
    });
  } catch (cause) {
    throw maybeUniqueConstraintViolation(cause, "AssetModel", {
      additionalData: { userId, organizationId },
    });
  }
}

/**
 * Builds the asset models index where-clause for the active search.
 *
 * Shared by {@link getAssetModels}, which renders the list, and
 * {@link bulkDeleteAssetModels}, which expands a "select all" over it. They
 * must agree: the delete is permanent, so any difference removes models the
 * user never saw.
 *
 * @param params.organizationId - The caller's organization
 * @param params.search - The list's search term (the `s` param)
 * @returns A `Prisma.AssetModelWhereInput` scoped to the org and search
 */
function getAssetModelsWhereInput({
  organizationId,
  search,
}: {
  organizationId: Organization["id"];
  search?: string | null;
}): Prisma.AssetModelWhereInput {
  const where: Prisma.AssetModelWhereInput = { organizationId };

  if (search) {
    where.OR = [
      { name: { contains: search, mode: "insensitive" } },
      { description: { contains: search, mode: "insensitive" } },
    ];
  }

  return where;
}

/**
 * Fetches a paginated list of asset models for the given organization.
 *
 * Each model carries two counts. `_count.assets` is every asset linked to it,
 * archived ones included: the delete dialog warns about all of them, since
 * deleting the model unlinks archived assets too. `activeAssetCount` leaves
 * archived assets out, as every inventory count does, and is what the list
 * shows.
 *
 * With `withCustomFieldDefaults`, each model also carries its default custom
 * field values (`customFieldId` and `value` only). The asset form uses them to
 * pre-fill empty custom fields when a model is picked; it checks each value
 * against the field definitions it already loads, so no field rows are read
 * here.
 */
export async function getAssetModels(params: {
  organizationId: Organization["id"];
  /** Page number. Starts at 1 */
  page?: number;
  /** Items to be loaded per page */
  perPage?: number;
  search?: string | null;
  /** Also load each model's default custom field values. */
  withCustomFieldDefaults?: boolean;
  /**
   * A model that must be in the result even when it falls outside the page,
   * such as the one an asset being edited already has. A select shows its
   * value only if the value is among its options.
   *
   * When it is not on the page it is added first, ahead of the `updatedAt`
   * order, ignoring `search` and `page`, so the list can be `perPage + 1`
   * long. Meant for an unfiltered first page, such as the edit form's.
   */
  includeId?: string | null;
}) {
  const {
    organizationId,
    page = 1,
    perPage = 8,
    search,
    withCustomFieldDefaults = false,
    includeId,
  } = params;

  try {
    const skip = page > 1 ? (page - 1) * perPage : 0;
    const take = perPage >= 1 ? perPage : 8;

    const where = getAssetModelsWhereInput({ organizationId, search });

    const include = {
      _count: {
        select: { assets: true },
      },
      defaultCategory: {
        select: { id: true, name: true, color: true },
      },
    } as const;

    const [pageModels, totalAssetModels, includedModel] = await Promise.all([
      db.assetModel.findMany({
        skip,
        take,
        where,
        orderBy: { updatedAt: "desc" },
        include,
      }),

      db.assetModel.count({ where }),

      includeId
        ? db.assetModel.findFirst({
            where: { id: includeId, organizationId },
            include,
          })
        : null,
    ]);

    const assetModels =
      includedModel && !pageModels.some((m) => m.id === includedModel.id)
        ? [includedModel, ...pageModels]
        : pageModels;

    const modelIds = assetModels.map((model) => model.id);
    const [archivedCounts, fieldDefaults] = await Promise.all([
      modelIds.length > 0
        ? db.asset.groupBy({
            by: ["assetModelId"],
            where: {
              organizationId,
              assetModelId: { in: modelIds },
              archivedAt: { not: null },
            },
            _count: { _all: true },
          })
        : [],
      withCustomFieldDefaults && modelIds.length > 0
        ? db.assetModelCustomFieldDefault.findMany({
            where: { assetModelId: { in: modelIds } },
            select: { assetModelId: true, customFieldId: true, value: true },
          })
        : [],
    ]);
    const archivedByModelId = new Map(
      archivedCounts.map((row) => [row.assetModelId, row._count._all])
    );

    /** Default custom field values by model id, as the asset form reads them. */
    const defaultsByModelId = new Map<
      string,
      { customFieldId: string; value: ICustomFieldValueJson }[]
    >();
    for (const fieldDefault of fieldDefaults) {
      const list = defaultsByModelId.get(fieldDefault.assetModelId) ?? [];
      list.push({
        customFieldId: fieldDefault.customFieldId,
        value: fieldDefault.value as unknown as ICustomFieldValueJson,
      });
      defaultsByModelId.set(fieldDefault.assetModelId, list);
    }

    return {
      assetModels: assetModels.map((model) => ({
        ...model,
        activeAssetCount:
          model._count.assets - (archivedByModelId.get(model.id) ?? 0),
        ...(withCustomFieldDefaults && {
          customFieldDefaults: defaultsByModelId.get(model.id) ?? [],
        }),
      })),
      totalAssetModels,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while fetching the asset models",
      additionalData: { ...params },
      label,
    });
  }
}

/**
 * Fetches a single asset model by ID, scoped to the given organization.
 */
export async function getAssetModel({
  id,
  organizationId,
}: Pick<AssetModel, "id" | "organizationId">) {
  try {
    return await db.assetModel.findFirstOrThrow({
      where: { id, organizationId },
      include: {
        defaultCategory: {
          select: { id: true, name: true, color: true },
        },
        /**
         * How many of this model's assets currently show its cover image —
         * i.e. those with no image of their own. Surfaced on the edit form so
         * the user knows the blast radius before replacing the picture.
         */
        _count: { select: { assets: { where: { mainImage: null } } } },
      },
    });
  } catch (cause) {
    throw new ShelfError({
      cause,
      title: "Asset model not found",
      message:
        "The asset model you are trying to access does not exist or you do not have permission to access it.",
      additionalData: { id, organizationId },
      label,
    });
  }
}

/**
 * Updates an existing asset model's fields.
 *
 * @param tx - Optional transaction, so the model and its custom field
 *   defaults can be saved together
 */
export async function updateAssetModel(
  {
    id,
    organizationId,
    name,
    description,
    defaultCategoryId,
    defaultValuation,
  }: Pick<AssetModel, "id" | "organizationId"> & {
    name?: string;
    description?: string | null;
    defaultCategoryId?: string | null;
    defaultValuation?: number | null;
  },
  tx: ModelDefaultsTxClient = db
) {
  // why: defaultCategoryId comes from form input and Prisma's foreign key
  // only proves the row exists, not that it belongs to this workspace —
  // without this the model would connect another tenant's category. Runs
  // outside the try so its 400 reaches the form instead of being rewritten
  // into the generic constraint-violation message.
  if (defaultCategoryId) {
    await assertCategoryBelongsToOrg(
      {
        categoryId: defaultCategoryId,
        organizationId,
      },
      tx
    );
  }

  try {
    return await tx.assetModel.update({
      where: { id, organizationId },
      data: {
        name: name?.trim(),
        description,
        defaultValuation,
        defaultCategory: defaultCategoryId
          ? { connect: { id: defaultCategoryId } }
          : defaultCategoryId === null
          ? { disconnect: true }
          : undefined,
      },
    });
  } catch (cause) {
    throw maybeUniqueConstraintViolation(cause, "AssetModel", {
      additionalData: { id, organizationId, name },
    });
  }
}

/**
 * Uploads (or replaces) an asset model's cover image.
 *
 * The image is written to the PUBLIC `files` bucket and stored as a permanent
 * public URL — the same treatment `Location.imageUrl` gets. Nothing is copied
 * onto the model's assets: they resolve this URL at render time via
 * `resolveAssetImage`, so one upload serves every inheriting asset, the URL
 * never expires and needs no re-signing, and the browser caches a single
 * object for a whole page of same-model assets.
 *
 * No-ops when the submitted form carries no file, so a plain "Save" on the
 * model form never clears an existing image.
 *
 * @param params.request - The raw (un-consumed) multipart request
 * @param params.assetModelId - Model receiving the image
 * @param params.organizationId - Org scope for the write
 * @returns The stored public URL, or null when no file was submitted
 * @throws {ShelfError} If parsing, uploading or persisting fails
 * @see {@link file://./../asset/image-resolution.ts}
 */
export async function updateAssetModelImage({
  request,
  assetModelId,
  organizationId,
}: {
  request: Request;
  assetModelId: AssetModel["id"];
  organizationId: Organization["id"];
}): Promise<string | null> {
  try {
    const fileData = await parseFileFormData({
      request,
      bucketName: PUBLIC_BUCKET,
      newFileName: getFileUploadPath({
        organizationId,
        type: "asset-models",
        typeId: assetModelId,
      }),
      resizeOptions: {
        width: 800,
        withoutEnlargement: true,
      },
      /**
       * Generate the 108px thumbnail up front so inheriting assets render at
       * list sizes immediately, instead of every one of them shipping the
       * full-size original into a 108px cell.
       */
      generateThumbnail: true,
      thumbnailSize: 108,
      maxFileSize: ASSET_MAX_IMAGE_UPLOAD_SIZE,
    });

    const uploaded = fileData.get("image") as string | null;
    /** No file submitted — leave any existing image untouched. */
    if (!uploaded) {
      return null;
    }

    /**
     * With `generateThumbnail`, the parser returns a JSON blob carrying both
     * paths; without it, a bare path string. Handle both.
     */
    const { imagePath, thumbnailPath } = parseUploadedImagePaths(uploaded);

    const {
      data: { publicUrl: image },
    } = getSupabaseAdmin().storage.from(PUBLIC_BUCKET).getPublicUrl(imagePath);

    const thumbnailImage = thumbnailPath
      ? getSupabaseAdmin()
          .storage.from(PUBLIC_BUCKET)
          .getPublicUrl(thumbnailPath).data.publicUrl
      : null;

    /**
     * Org-scoped write: `organizationId` in the predicate means a model id
     * belonging to another workspace matches zero rows instead of being
     * overwritten.
     */
    await db.assetModel.update({
      where: { id: assetModelId, organizationId },
      data: { image, thumbnailImage },
    });

    return image;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: isLikeShelfError(cause)
        ? cause.message
        : "Something went wrong while updating the image for this asset model.",
      additionalData: { assetModelId, field: "image" },
      label,
    });
  }
}

/**
 * Unwraps what `parseFileFormData` returned for the uploaded image.
 *
 * With `generateThumbnail: true` the value is a JSON blob carrying both paths;
 * otherwise it is a bare storage path. Mirrors the unwrap in
 * `updateAssetMainImage` (`~/modules/asset/service.server`).
 *
 * @param uploaded - The raw value read off the parsed form data
 * @returns The full-size image path and, when present, its thumbnail path
 */
function parseUploadedImagePaths(uploaded: string): {
  imagePath: string;
  thumbnailPath: string | null;
} {
  try {
    const parsed = JSON.parse(uploaded) as {
      originalPath?: string;
      thumbnailPath?: string;
    };

    if (parsed.originalPath) {
      return {
        imagePath: parsed.originalPath,
        thumbnailPath: parsed.thumbnailPath ?? null,
      };
    }
  } catch {
    // Not JSON — the parser returned a bare path.
  }

  return { imagePath: uploaded, thumbnailPath: null };
}

/**
 * An asset about to be unlinked because the model it holds is being deleted.
 */
type AssetLosingItsModel = {
  id: string;
  assetModel: { id: string; name: string } | null;
};

/**
 * Emit the activity trail for assets whose model link a delete is about to
 * clear, in the delete's transaction before its `DELETE` (see
 * {@link recordUnlinksUnderModelLock}).
 *
 * `Asset.assetModelId` is `ON DELETE SET NULL`, so the unlink happens in the
 * database with no application write to hang a history entry off. Without this
 * the model disappears from every asset that held it and leaves nothing behind
 * — the same gap a plain removal already avoids, which is what makes a reader
 * distrust the whole log rather than one field. Emits the same
 * `ASSET_MODEL_CHANGED` event a removal does, per
 * `.claude/rules/bulk-event-parity.md`, which requires cascade side-effects to
 * be recorded too.
 *
 * Runs inside the delete's own transaction: a note written after the commit can
 * fail once the model is already gone, and the retry has nothing left to read.
 *
 * Notes are grouped by the model being left, since that is the only part of the
 * sentence that varies — one statement per model rather than one per asset.
 *
 * @param params.assets - Rows read under the model lock, before the delete;
 *   after it the link is gone
 * @param params.userLink - Rendered link to the acting user, resolved once
 * @param tx - The transaction the delete itself runs in
 */
async function recordAssetModelDeletionUnlinks(
  {
    assets,
    userId,
    userLink,
    organizationId,
  }: {
    assets: AssetLosingItsModel[];
    userId: User["id"];
    userLink: string;
    organizationId: Organization["id"];
  },
  tx: NotesTxClient & RecordEventTxClient
) {
  if (assets.length === 0) {
    return;
  }

  await recordEvents(
    assets.map((asset) => ({
      organizationId,
      actorUserId: userId,
      action: "ASSET_MODEL_CHANGED" as const,
      entityType: "ASSET" as const,
      entityId: asset.id,
      assetId: asset.id,
      field: "assetModelId",
      fromValue: asset.assetModel?.id ?? null,
      toValue: null,
    })),
    tx
  );

  const byModel = new Map<string, AssetLosingItsModel[]>();
  for (const asset of assets) {
    const key = asset.assetModel?.id ?? "";
    const group = byModel.get(key);
    if (group) {
      group.push(asset);
    } else {
      byModel.set(key, [asset]);
    }
  }

  for (const group of byModel.values()) {
    const content = buildAssetModelChangeNote({
      userLink,
      previous: group[0].assetModel,
      next: null,
      // The model is gone workspace-wide, so the note names the deletion and
      // renders the name unlinked — its page would 404.
      previousDeleted: true,
    });
    if (!content) {
      continue;
    }
    await createNotes(
      {
        content,
        type: "UPDATE",
        userId,
        assetIds: group.map((asset) => asset.id),
        organizationId,
      },
      tx
    );
  }
}

/**
 * Refuses a single asset model delete unless the user typed its name, as the delete
 * dialog asks. A asset model that is already gone passes, so the delete itself
 * reports it.
 *
 * @param params.id - The asset model to delete
 * @param params.organizationId - The caller's organization
 * @param params.confirmation - What the user typed in the dialog
 * @throws {ShelfError} 400 when the confirmation does not match
 */
export async function assertAssetModelDeleteConfirmed({
  id,
  organizationId,
  confirmation,
}: {
  id: string;
  organizationId: string;
  confirmation: string | null | undefined;
}) {
  await assertDeleteConfirmedFor({
    confirmation,
    findName: () =>
      db.assetModel
        .findFirst({ where: { id, organizationId }, select: { name: true } })
        .then((model) => model?.name ?? null),
    label,
  });
}

/**
 * Locks the models a delete removes, before it touches any of their assets.
 *
 * The delete reaches every asset of the model: `ON DELETE SET NULL` rewrites
 * each one, and the event and note written per asset take a key-share lock on
 * it through the foreign key. Archiving and taking an asset out of service
 * lock the asset's model and then the asset. Taking the model rows here,
 * first, puts the delete in that same order: models, then assets. Without it,
 * a delete holding one of those assets and waiting for the model would
 * deadlock with an archive holding the model and waiting for the asset.
 *
 * `FOR NO KEY UPDATE`, as the archive takes: it waits for, and is waited on
 * by, archives, out-of-service changes and reservations on the model, but not
 * the key-share lock a row pointing at the model takes. Linking assets to the
 * model locks those assets and then takes that key share, so with
 * `FOR UPDATE` here a delete holding the model and waiting on one of them
 * would deadlock with the link. The `DELETE` itself takes the full row lock
 * once the trail is written.
 *
 * Ids are locked in the byte order every model locker uses, scoped to the
 * workspace. A model already gone matches no row; the delete's own count
 * reports it.
 *
 * @param tx - The delete transaction, before its first write
 * @param assetModelIds - The models being deleted
 * @param organizationId - The caller's workspace
 */
async function lockAssetModelsForDelete(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  assetModelIds: string[],
  organizationId: string
): Promise<void> {
  const ids = [...new Set(assetModelIds)].sort();
  if (ids.length === 0) return;
  // Column names are literal: `AssetModel` declares no `@map`.
  await tx.$queryRaw`
    SELECT id FROM "AssetModel"
    WHERE id IN (${Prisma.join(ids)}) AND "organizationId" = ${organizationId}
    ORDER BY id COLLATE "C"
    FOR NO KEY UPDATE
  `;
}

/**
 * Writes the unlink trail for the assets a model delete's `ON DELETE SET NULL`
 * is about to unlink, which nothing records once the model row is gone. It
 * covers every asset that holds the model as of its second read; a link
 * committing after that read and before the `DELETE` is not recorded (see
 * "Read twice" below).
 *
 * Runs inside the delete's transaction, after {@link lockAssetModelsForDelete}
 * and before the `DELETE`:
 *
 * - **Trail before the `DELETE`.** The trail's inserts take a key-share lock
 *   on each asset, and wait for a link of assets to the model that holds one
 *   of them, while the delete holds only `FOR NO KEY UPDATE` on the model,
 *   which lets the link's own key share on the model through. So the link
 *   finishes first. The `DELETE` takes the full model lock; run before the
 *   trail, it would then wait on such an asset while the link waits on it.
 * - **Read twice.** The model lock does not stop another asset being linked
 *   to the model. The assets are read under the lock, their trail written,
 *   then read again: an asset linked while the trail was written gets its
 *   trail too. What remains is a link committing between the second read and
 *   the `DELETE`, two statements apart.
 *
 * No image cleanup is needed on those assets: they never stored a copy of the
 * model's image, so `resolveAssetImage` falls through to the placeholder.
 *
 * @param tx - The delete transaction, holding the model locks
 * @param args.assetModelIds - The models being deleted
 * @param args.organizationId - The caller's workspace
 * @param args.userId - The actor the events and notes name
 * @param args.userLink - Rendered link to the actor, resolved once
 */
async function recordUnlinksUnderModelLock(
  tx: Pick<ExtendedPrismaClient, "asset"> & NotesTxClient & RecordEventTxClient,
  {
    assetModelIds,
    organizationId,
    userId,
    userLink,
  }: {
    assetModelIds: string[];
    organizationId: string;
    userId: User["id"];
    userLink: string;
  }
): Promise<void> {
  if (assetModelIds.length === 0) return;
  const readAssets = (): Promise<AssetLosingItsModel[]> =>
    tx.asset.findMany({
      // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: ON DELETE SET NULL unlinks archived assets too, so their unlink history must be recorded
      where: { assetModelId: { in: assetModelIds }, organizationId },
      select: { id: true, assetModel: { select: { id: true, name: true } } },
    });

  const first = await readAssets();
  await recordAssetModelDeletionUnlinks(
    { assets: first, userId, userLink, organizationId },
    tx
  );

  const recorded = new Set(first.map((asset) => asset.id));
  const joinedSince = (await readAssets()).filter(
    (asset) => !recorded.has(asset.id)
  );
  await recordAssetModelDeletionUnlinks(
    { assets: joinedSince, userId, userLink, organizationId },
    tx
  );
}

/**
 * Deletes an asset model by ID, scoped to the given organization.
 */
export async function deleteAssetModel({
  id,
  organizationId,
  userId,
}: Pick<AssetModel, "id"> & {
  organizationId: Organization["id"];
  /** Actor for the unlink events and notes the delete cascades into */
  userId: User["id"];
}) {
  try {
    // Resolved outside the transaction: it can hit the user table, and every
    // note in this batch is written by the same person.
    const userLink = await resolveUserLink({
      userId,
      loadUserForNotes: createLoadUserForNotes(userId),
    });

    const result = await db.$transaction(
      async (tx) => {
        await lockAssetModelsForDelete(tx, [id], organizationId);
        await recordUnlinksUnderModelLock(tx, {
          assetModelIds: [id],
          organizationId,
          userId,
          userLink,
        });

        const deleted = await tx.assetModel.deleteMany({
          where: { id, organizationId },
        });

        if (deleted.count === 0) {
          throw new ShelfError({
            cause: null,
            title: "Asset model not found",
            message:
              "The asset model you are trying to delete does not exist or you do not have permission to delete it.",
            additionalData: { id, organizationId },
            label,
            status: 404,
          });
        }

        return deleted;
      },
      // One event and one note per asset the model holds, all inside the
      // delete. Prisma's 5s interactive default has aborted comparable asset
      // writes with P2028; 15s matches the ceiling those took.
      { timeout: 15000 }
    );

    return result;
  } catch (cause) {
    /** Re-throw ShelfErrors (e.g. the not-found check above) as-is */
    if (cause instanceof ShelfError) {
      throw cause;
    }

    throw new ShelfError({
      cause,
      message:
        "Something went wrong while deleting the asset model. Please try again or contact support.",
      additionalData: { id, organizationId },
      label,
    });
  }
}

/**
 * Resolves AssetModel references from a CSV-import payload to existing model
 * IDs, creating any that do not yet exist in the workspace.
 *
 * Mirrors the shape of `createCategoriesIfNotExists` / `createKitsIfNotExists`
 * so the CSV importer can drop this into the same `Promise.all` pre-resolve
 * batch. Match is case-insensitive on `name` (tolerates casing drift in
 * spreadsheets) but writes the trimmed original casing on create.
 *
 * @param params.data - Parsed CSV rows; each row may carry an `assetModel`
 *   string column referencing a model by name
 * @param params.userId - Authoring user for newly-created models
 * @param params.organizationId - Org scope; all reads + writes are filtered
 * @returns Record keyed by the original (un-trimmed) CSV `assetModel` string,
 *   value is the resolved `AssetModel.id`. Rows without an `assetModel` are
 *   skipped — callers should null-coalesce when looking up.
 * @throws {ShelfError} Wrapped error if a create / read fails
 */
/**
 * The asset model one imported row refers to.
 *
 * Reads {@link createAssetModelsIfNotExists}'s result, which is keyed by the
 * ORIGINAL cell, padding included, so the lookup uses the raw cell and only the
 * reported name is trimmed. Trimming before the lookup misses every padded row,
 * and the caller then raises "could not be resolved", which blames the CSV for
 * something the pre-resolve handled correctly.
 *
 * @param args.cell - The row's `assetModel` cell, exactly as the CSV had it.
 * @param args.models - The pre-resolved map from `createAssetModelsIfNotExists`.
 * @returns `name` is the trimmed model name for messages, or `null` when the row
 *   named no model. `id` is the resolved model id, or `undefined` when there is
 *   none, which for a non-null `name` means the pre-resolve missed the row.
 */
export function resolveImportedAssetModel({
  cell,
  models,
}: {
  cell?: string | null;
  models?: Record<string, string>;
}): { name: string | null; id: string | undefined } {
  const name = cell?.trim() || null;

  if (!name) {
    return { name: null, id: undefined };
  }

  // The raw cell is the key. A blank cell resolves to an empty id by design, and
  // `|| undefined` keeps that out of the caller's "unresolved" branch.
  return { name, id: (cell ? models?.[cell] : undefined) || undefined };
}

export async function createAssetModelsIfNotExists({
  data,
  userId,
  organizationId,
}: {
  data: CreateAssetFromContentImportPayload[];
  userId: User["id"];
  organizationId: Organization["id"];
}): Promise<Record<string, AssetModel["id"]>> {
  try {
    /** Build a Map keyed by the original (un-trimmed) CSV cell so callers
     * can look up by exactly what the row contained, mirroring the
     * `createCategoriesIfNotExists` contract. */
    const models = new Map<string, string>(
      data
        .filter((asset) => asset.assetModel)
        .map((asset) => [asset.assetModel as string, ""])
    );

    for (const [rawName] of models) {
      const trimmed = rawName.trim();
      if (trimmed === "") {
        models.set(rawName, "");
        continue;
      }

      const existing = await db.assetModel.findFirst({
        where: {
          name: { equals: trimmed, mode: "insensitive" },
          organizationId,
        },
      });

      if (existing) {
        models.set(rawName, existing.id);
      } else {
        const created = await db.assetModel.create({
          data: {
            name: trimmed,
            createdBy: { connect: { id: userId } },
            organization: { connect: { id: organizationId } },
          },
        });
        models.set(rawName, created.id);
      }
    }

    return Object.fromEntries(Array.from(models));
  } catch (cause) {
    throw new ShelfError({
      cause,
      message:
        "Something went wrong while creating asset models. Seems like some of the asset-model data in your import file is invalid. Please check and try again.",
      additionalData: { userId, organizationId },
      label,
      /** No need to capture those. They are mostly related to malformed CSV data */
      shouldBeCaptured: false,
    });
  }
}

/**
 * Bulk deletes asset models by IDs or all models in the organization.
 * Supports the ALL_SELECTED_KEY pattern for select-all functionality.
 *
 * When ALL_SELECTED_KEY is present and `currentSearchParams` is provided,
 * the deletion is scoped to models matching the active search filters
 * (e.g. name/description search) rather than deleting every model in the org.
 *
 * @param assetModelIds - Array of model IDs to delete, or includes ALL_SELECTED_KEY
 * @param organizationId - Organization scope for the deletion
 * @param currentSearchParams - Serialized URLSearchParams string from the list view,
 *   used to scope ALL_SELECTED deletions to the current filter state
 */
export async function bulkDeleteAssetModels({
  assetModelIds,
  organizationId,
  currentSearchParams,
  userId,
  confirmation,
}: {
  assetModelIds: AssetModel["id"][];
  organizationId: Organization["id"];
  currentSearchParams?: string | null;
  /** Actor for the unlink events and notes the delete cascades into */
  userId: User["id"];
  /**
   * The number the user typed in the delete dialog. Must equal the number of
   * models this call removes, see {@link assertBulkDeleteConfirmed}.
   */
  confirmation: string | null | undefined;
}) {
  try {
    // A "select all" resolves through the index's own builder, so it removes
    // exactly the models the list shows for the active search.
    const where: Prisma.AssetModelWhereInput = assetModelIds.includes(
      ALL_SELECTED_KEY
    )
      ? getAssetModelsWhereInput({
          organizationId,
          search: new URLSearchParams(currentSearchParams ?? "").get("s"),
        })
      : { id: { in: assetModelIds }, organizationId };

    // The models, resolved once so the count confirmed is the count removed;
    // `where` may be a workspace-wide select-all. The assets that hold them
    // are read inside the transaction, and the limits of that read are in
    // recordUnlinksUnderModelLock.
    const modelsToDelete = await db.assetModel.findMany({
      where,
      select: { id: true },
    });

    // Before any write: the typed count must be the number about to go.
    assertBulkDeleteConfirmed({
      selectedIds: assetModelIds,
      confirmation,
      matchedCount: modelsToDelete.length,
      noun: { one: "asset model", many: "asset models" },
      label,
    });

    // Resolved outside the transaction: it can hit the user table, and every
    // note in this batch is written by the same person.
    const userLink = await resolveUserLink({
      userId,
      loadUserForNotes: createLoadUserForNotes(userId),
    });

    const modelIds = modelsToDelete.map((model) => model.id);
    return await db.$transaction(
      async (tx) => {
        await lockAssetModelsForDelete(tx, modelIds, organizationId);
        await recordUnlinksUnderModelLock(tx, {
          assetModelIds: modelIds,
          organizationId,
          userId,
          userLink,
        });

        // Scoped to the ids read above, so the count confirmed is the count
        // removed even if a model matching the search is added meanwhile.
        return tx.assetModel.deleteMany({
          where: { id: { in: modelIds }, organizationId },
        });
      },
      // A select-all spans the whole workspace, so this writes one event and
      // one note per asset in it. 15s matches the ceiling the comparable bulk
      // asset writes took after hitting P2028 on Prisma's 5s default.
      { timeout: 15000 }
    );
  } catch (cause) {
    // A refused confirmation carries the count to type in its additionalData.
    rethrowIfClientError(cause);

    throw new ShelfError({
      cause,
      message: "Something went wrong while bulk deleting asset models.",
      additionalData: { assetModelIds, organizationId },
      label,
    });
  }
}
