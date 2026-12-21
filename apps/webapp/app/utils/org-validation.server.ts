/**
 * Cross-Org Ownership Guards
 *
 * Shelf is multi-tenant: every domain entity (asset, tag, team member, …) is
 * scoped to an `organizationId`. Whenever a mutation links or reads entities by
 * an ID that originated from request/form input, the server MUST prove those
 * IDs belong to the caller's organization — otherwise an attacker in Org A can
 * supply Org B's IDs (cross-org IDOR).
 *
 * These guards centralize that check so every link/connect path uses the exact
 * same, tested logic instead of re-implementing (and occasionally forgetting)
 * the `where: { id: { in }, organizationId }` count-compare. They throw a 400
 * `ShelfError` on any mismatch — we deliberately do NOT silently drop foreign
 * IDs, because that hides attacks and corrupts the user's intended action.
 *
 * Each guard is transaction-aware: pass the active `tx` so the validation runs
 * in the same transaction as the mutation it protects (consistent with the
 * `recordEvent`-in-tx convention).
 *
 * @see {@link file://./../modules/booking/service.server.ts} updateBookingAssets — the original org-scoped pattern these guards generalize
 */

import type {
  Asset,
  AssetModel,
  AuditAsset,
  AuditSession,
  Category,
  Kit,
  Location,
  Tag,
  TeamMember,
  User,
} from "@prisma/client";
import { Prisma, TagUseFor } from "@prisma/client";
import type {
  ArchivedAssetsFix,
  OutOfServiceFix,
  OutOfServiceRefusedAction,
} from "@shelf/labels";
import {
  OUT_OF_SERVICE_REFUSAL_REASON,
  archivedAssetsRefusal,
  outOfServiceAssetsRefusal,
} from "@shelf/labels";
import { db } from "~/database/db.server";
import { ShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { hasPermission } from "~/utils/permissions/permission.validator.server";

const label = "Request validation";

/**
 * Minimal Prisma surface these guards need. Both the extended top-level client
 * and an interactive transaction client satisfy this structurally, so callers
 * can pass either without type gymnastics (same approach as
 * `RecordEventTxClient`).
 */
export type OrgValidationTxClient = {
  asset: {
    findMany: (args: {
      where: {
        id: { in: string[] };
        organizationId: string;
        archivedAt?: { not: null } | null;
        outOfServiceAt?: { not: null };
      };
      select: { id: true; title?: true };
    }) => Promise<{ id: string; title?: string }[]>;
    count: (args: {
      where: {
        id: { in: string[] };
        organizationId: string;
        archivedAt: { not: null };
      };
    }) => Promise<number>;
  };
  tag: {
    findMany: (args: {
      where: {
        id: { in: string[] };
        organizationId: string;
        // Optional asset-assignability filter used by
        // `assertTagsAssignableToAssets` (useFor empty or includes ASSET).
        OR?: Array<{ useFor: { isEmpty: true } | { has: TagUseFor } }>;
      };
      select: { id: true };
    }) => Promise<{ id: string }[]>;
  };
  teamMember: {
    findFirst: (args: {
      where: { id: string; organizationId: string };
      select: { id: true; userId: true };
    }) => Promise<{ id: string; userId: string | null } | null>;
    findMany: (args: {
      where: { id: { in: string[] }; organizationId: string };
      select: { id: true };
    }) => Promise<{ id: string }[]>;
  };
  category: {
    findFirst: (args: {
      where: { id: string; organizationId: string };
      select: { id: true };
    }) => Promise<{ id: string } | null>;
    findMany: (args: {
      where: { id: { in: string[] }; organizationId: string };
      select: { id: true };
    }) => Promise<{ id: string }[]>;
  };
  location: {
    findFirst: (args: {
      where: { id: string; organizationId: string };
      select: { id: true };
    }) => Promise<{ id: string } | null>;
    findMany: (args: {
      where: { id: { in: string[] }; organizationId: string };
      select: { id: true };
    }) => Promise<{ id: string }[]>;
  };
  kit: {
    findMany: (args: {
      where: { id: { in: string[] }; organizationId: string };
      select: { id: true };
    }) => Promise<{ id: string }[]>;
  };
  customField: {
    findMany: (args: {
      where: { id: { in: string[] }; organizationId: string };
      select: { id: true };
    }) => Promise<{ id: string }[]>;
  };
  userOrganization: {
    findFirst: (args: {
      where: { userId: string; organizationId: string };
      select: { id: true };
    }) => Promise<{ id: string } | null>;
  };
  assetKit: {
    // `kitId` rides along so `assertAssetKitsBelongToOrg` can hand callers an
    // org-proven `assetKitId -> kitId` map without a second round-trip. The
    // `OR` form asks for each (membership, asset) pair a kit slice names.
    findMany: (args: {
      where: { organizationId: string; OR: { id: string; assetId: string }[] };
      select: { id: true; kitId: true };
    }) => Promise<{ id: string; kitId: string }[]>;
  };
  assetModel: {
    // `name` is selected (not just `id`) because the guard hands the row back —
    // see `assertAssetModelBelongsToOrg`, whose callers need the label and would
    // otherwise repeat the same query.
    findFirst: (args: {
      where: { id: string; organizationId: string };
      select: { id: true; name: true };
    }) => Promise<{ id: string; name: string } | null>;
    findMany: (args: {
      where: { id: { in: string[] }; organizationId: string };
      select: { id: true };
    }) => Promise<{ id: string }[]>;
  };
  auditSession: {
    findFirst: (args: {
      where: { id: string; organizationId: string };
      select: { id: true };
    }) => Promise<{ id: string } | null>;
  };
  auditAsset: {
    findFirst: (args: {
      where: {
        id: string;
        auditSessionId: string;
        auditSession: { organizationId: string };
      };
      select: { id: true };
    }) => Promise<{ id: string } | null>;
  };
  /** Row locks the guards take inside a transaction. */
  $queryRaw: (
    query: TemplateStringsArray | Prisma.Sql,
    ...values: unknown[]
  ) => Promise<unknown>;
};

/**
 * Asserts that every asset ID belongs to `organizationId`.
 *
 * Dedupes the input first so duplicate IDs don't inflate the expected count
 * (findMany returns unique rows). A no-op for an empty list.
 *
 * @param params.assetIds - Asset IDs sourced from request/form input
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @throws {ShelfError} 400 if any ID is missing or belongs to another org
 */
export async function assertAssetsBelongToOrg(
  {
    assetIds,
    organizationId,
  }: { assetIds: Asset["id"][]; organizationId: string },
  tx?: OrgValidationTxClient
): Promise<void> {
  if (assetIds.length === 0) return;

  const client = tx ?? db;
  const uniqueIds = [...new Set(assetIds)];

  const found = await client.asset.findMany({
    // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: org-ownership guard; archived assets still belong to the org and are refused by the archived guard instead
    where: { id: { in: uniqueIds }, organizationId },
    select: { id: true },
  });

  if (found.length !== uniqueIds.length) {
    throw new ShelfError({
      cause: null,
      title: "Invalid assets",
      message:
        "Some of the selected assets do not exist in your workspace. Please reload and try again.",
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: { organizationId },
    });
  }
}

/**
 * Asserts that none of the given assets are archived.
 *
 * Archived assets are frozen: the only allowed mutations are reinstate and
 * permanent delete (issue #382). Call this to server-enforce the UI's disabled
 * state on every OTHER asset mutation (edit, location, tags, category, kit-add,
 * availability, custody, bookings), so a crafted request can't change an
 * archived asset. Dedupes the input; a no-op for an empty list.
 *
 * The refusal names the archived assets (`archivedAssetsRefusal` in
 * `@shelf/labels`) and carries them in `additionalData` as
 * `archivedAssetIds` / `archivedAssetTitles` (same order, the input's order).
 * The way out it offers depends on `fix` and on whether the reader may
 * reinstate: pass `canReinstate` when the caller knows, or `actorUserId` to
 * look it up. With neither, the wording tells the reader to ask an admin, which
 * is true for every role.
 *
 * @param params.assetIds - Asset IDs sourced from request/form input
 * @param params.organizationId - The caller's (validated) organization ID
 * @param params.fix - How the reader moves on: "reinstate" for a change to the
 *   asset itself, "remove-from-list" for a batch they built,
 *   "remove-from-booking" for a booking that holds the assets. Defaults to
 *   "remove-from-list" for several assets and "reinstate" for one.
 * @param params.canReinstate - Whether the reader holds `asset: archive`
 * @param params.actorUserId - The acting user, read only on refusal to decide
 *   `canReinstate` when the caller did not pass it
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @throws {ShelfError} 400 if any of the assets is archived
 */
export async function assertAssetsAreNotArchived(
  {
    assetIds,
    organizationId,
    fix,
    canReinstate,
    actorUserId,
  }: {
    assetIds: Asset["id"][];
    organizationId: string;
    fix?: ArchivedAssetsFix;
    canReinstate?: boolean;
    actorUserId?: string;
  },
  tx?: OrgValidationTxClient
): Promise<void> {
  if (assetIds.length === 0) return;

  const client = tx ?? db;
  const uniqueIds = [...new Set(assetIds)];

  // The count is the common path (nothing archived); titles are read only
  // when there is something to refuse.
  const archivedCount = await client.asset.count({
    where: {
      id: { in: uniqueIds },
      organizationId,
      archivedAt: { not: null },
    },
  });

  if (archivedCount === 0) return;

  const archivedRows = await client.asset.findMany({
    where: { id: { in: uniqueIds }, organizationId, archivedAt: { not: null } },
    select: { id: true, title: true },
  });
  const titleById = new Map(
    archivedRows.map((row) => [row.id, row.title ?? ""])
  );
  // Input order, so the first assets named are the ones the reader listed first.
  const archivedAssetIds = uniqueIds.filter((id) => titleById.has(id));
  const archivedAssetTitles = archivedAssetIds.map(
    (id) => titleById.get(id) ?? ""
  );

  const readerCanReinstate =
    canReinstate ??
    (actorUserId
      ? await userCanReinstateAssets({ userId: actorUserId, organizationId })
      : false);

  throw new ShelfError({
    cause: null,
    title: "Asset is archived",
    message: archivedAssetsRefusal({
      titles: archivedAssetTitles,
      fix: fix ?? (uniqueIds.length > 1 ? "remove-from-list" : "reinstate"),
      canReinstate: readerCanReinstate,
    }),
    label,
    status: 400,
    shouldBeCaptured: false,
    additionalData: { organizationId, archivedAssetIds, archivedAssetTitles },
  });
}

/**
 * Whether a member may reinstate archived assets (`asset: archive`). Used only
 * to word a refusal, so a failed lookup answers `false`: the reader is then
 * told to ask an admin, which is never a dead end.
 *
 * @param params.userId - The member to check
 * @param params.organizationId - The workspace
 * @returns `true` when the member holds `asset: archive`
 */
export async function userCanReinstateAssets({
  userId,
  organizationId,
}: {
  userId: string;
  organizationId: string;
}): Promise<boolean> {
  try {
    return await hasPermission({
      userId,
      organizationId,
      entity: PermissionEntity.asset,
      action: PermissionAction.archive,
    });
  } catch {
    return false;
  }
}

/**
 * Asserts that none of the given assets are out of service.
 *
 * An out-of-service asset (`Asset.outOfServiceAt`) is broken, in repair or
 * waiting for inspection: nothing new may start on it. Call this on every path
 * that starts something (custody, adding to a booking, reserve, check-out),
 * never on a path that ends one (release, check-in). Dedupes the input; a
 * no-op for an empty list.
 *
 * Archived assets are ignored here even when they are also out of service:
 * {@link assertAssetsAreNotArchived} refuses them with its own sentence, so
 * call both. The refusal is a 400 (never 403) naming the assets
 * (`outOfServiceAssetsRefusal` in `@shelf/labels`, which owns how many it
 * names), and carries in `additionalData` the machine-readable `reason`
 * (`OUT_OF_SERVICE_REFUSAL_REASON`) with `outOfServiceAssetIds` /
 * `outOfServiceAssetTitles` (same order, the input's order), which
 * `~/modules/api/mobile-out-of-service.server` turns into a mobile envelope.
 *
 * @param params.assetIds - Asset IDs sourced from request/form input
 * @param params.organizationId - The caller's (validated) organization ID
 * @param params.action - What is refused: "custody", "booking", "reserve" or
 *   "checkout"
 * @param params.fix - How the reader moves on: "put-back" for a request about
 *   the asset itself, "remove-from-list" for a batch they built,
 *   "remove-from-booking" for a booking that holds the assets. Defaults to
 *   "remove-from-list" for several assets and "put-back" for one.
 * @param params.canPutBack - Whether the reader holds `asset: out-of-service`
 * @param params.actorUserId - The acting user, read only on refusal to decide
 *   `canPutBack` when the caller did not pass it
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @throws {ShelfError} 400 if any of the assets is out of service and not archived
 */
export async function assertAssetsAreInService(
  {
    assetIds,
    organizationId,
    action,
    fix,
    canPutBack,
    actorUserId,
  }: {
    assetIds: Asset["id"][];
    organizationId: string;
    action: OutOfServiceRefusedAction;
    fix?: OutOfServiceFix;
    canPutBack?: boolean;
    actorUserId?: string;
  },
  tx?: OrgValidationTxClient
): Promise<void> {
  if (assetIds.length === 0) return;

  const client = tx ?? db;
  const uniqueIds = [...new Set(assetIds)];

  const outOfServiceRows = await client.asset.findMany({
    where: {
      id: { in: uniqueIds },
      organizationId,
      archivedAt: null,
      outOfServiceAt: { not: null },
    },
    select: { id: true, title: true },
  });

  if (outOfServiceRows.length === 0) return;

  const titleById = new Map(
    outOfServiceRows.map((row) => [row.id, row.title ?? ""])
  );
  // Input order, so the first assets named are the ones the reader listed first.
  const outOfServiceAssetIds = uniqueIds.filter((id) => titleById.has(id));
  const outOfServiceAssetTitles = outOfServiceAssetIds.map(
    (id) => titleById.get(id) ?? ""
  );

  const readerCanPutBack =
    canPutBack ??
    (actorUserId
      ? await userCanPutAssetsBackInService({
          userId: actorUserId,
          organizationId,
        })
      : false);

  throw new ShelfError({
    cause: null,
    title: "Asset is out of service",
    message: outOfServiceAssetsRefusal({
      titles: outOfServiceAssetTitles,
      action,
      fix: fix ?? (uniqueIds.length > 1 ? "remove-from-list" : "put-back"),
      canPutBack: readerCanPutBack,
    }),
    label,
    status: 400,
    shouldBeCaptured: false,
    additionalData: {
      organizationId,
      reason: OUT_OF_SERVICE_REFUSAL_REASON,
      outOfServiceAssetIds,
      outOfServiceAssetTitles,
    },
  });
}

/**
 * Whether a member may put out-of-service assets back in service
 * (`asset: out-of-service`). Used only to word a refusal, so a failed lookup
 * answers `false`: the reader is then told to ask an admin or manager, which
 * is never a dead end.
 *
 * @param params.userId - The member to check
 * @param params.organizationId - The workspace
 * @returns `true` when the member holds `asset: out-of-service`
 */
export async function userCanPutAssetsBackInService({
  userId,
  organizationId,
}: {
  userId: string;
  organizationId: string;
}): Promise<boolean> {
  try {
    return await hasPermission({
      userId,
      organizationId,
      entity: PermissionEntity.asset,
      action: PermissionAction.outOfService,
    });
  } catch {
    return false;
  }
}

/**
 * Asserts that every `AssetKit` (kit-membership pivot) ID belongs to
 * `organizationId`.
 *
 * Used by the booking kit-add paths: `kitSlices` carry an `assetKitId` (the
 * kit-source discriminator) sourced from request/form input, which is written
 * straight onto `BookingAsset.assetKitId`. Without this guard a user in Org A
 * could attach Org B's `AssetKit.id` to their own booking row (cross-org
 * reference). Dedupes first; a no-op for an empty list.
 *
 * Each slice's `assetId` must be the membership's own asset: a slice is one
 * asset's units inside one kit, and nothing in the schema ties
 * `BookingAsset.assetId` to `AssetKit.assetId`, so a mismatched pair would
 * book one asset while drawing on another asset's kit slice.
 *
 * Also RETURNS the org-proven `assetKitId -> kitId` mapping the same query
 * already had to load. Booking write paths persist that kit id to
 * `BookingAsset.sourceKitId`, a column whose FK accepts any `Kit` row in any
 * organization — so deriving it from this map (rather than from the
 * request-supplied `kitSlices[].kitId`) is what keeps a caller in Org A from
 * stamping Org B's kit onto its own booking row. It also enforces the
 * schema's stated invariant that `sourceKitId` AGREES with `assetKitId`,
 * which no separate lookup could guarantee.
 *
 * @param params.kitSlices - The kit slices from request/form input: each
 *   slice's asset id and the `AssetKit` id it claims to come from
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @returns Map of `AssetKit.id` → owning `Kit.id`, one entry per validated ID
 *   (empty for an empty input list)
 * @throws {ShelfError} 400 if any ID is missing or belongs to another org, or
 *   if a slice's asset is not the membership's asset
 */
export async function assertAssetKitsBelongToOrg(
  {
    kitSlices,
    organizationId,
  }: {
    kitSlices: ReadonlyArray<{ assetId: string; assetKitId: string }>;
    organizationId: string;
  },
  tx?: OrgValidationTxClient
): Promise<Map<string, string>> {
  if (kitSlices.length === 0) return new Map();

  const client = tx ?? db;
  // One entry per distinct (membership, asset) pair. A membership row has one
  // asset, so it can satisfy at most one pair: two slices naming the same
  // membership with different assets leave one pair unmatched.
  const pairs = [
    ...new Map(
      kitSlices.map((s) => [
        `${s.assetKitId}\u0000${s.assetId}`,
        { id: s.assetKitId, assetId: s.assetId },
      ])
    ).values(),
  ];

  const found = await client.assetKit.findMany({
    where: { organizationId, OR: pairs },
    select: { id: true, kitId: true },
  });

  // A pair with no row is a membership in another workspace, one that does
  // not exist, or one that belongs to a different asset than the slice.
  if (found.length !== pairs.length) {
    throw new ShelfError({
      cause: null,
      title: "Invalid asset kits",
      message:
        "Some of the selected kit memberships do not exist in your workspace or belong to a different asset. Please reload and try again.",
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: { organizationId },
    });
  }

  // Every requested pair matched (the count check above proves it), so the
  // map is total over the slices' memberships: callers can treat a miss as
  // impossible.
  return new Map(found.map((ak) => [ak.id, ak.kitId]));
}

/**
 * Asserts that every kit ID belongs to `organizationId`.
 *
 * For bulk paths that accept a list of kit IDs from request/form input (e.g.
 * creating an audit from a multi-select on the Kits index). Dedupes the input
 * so duplicate IDs don't inflate the expected count. A no-op for an empty list.
 *
 * @param params.kitIds - Kit IDs sourced from request/form input
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @throws {ShelfError} 400 if any ID is missing or belongs to another org
 */
export async function assertKitsBelongToOrg(
  { kitIds, organizationId }: { kitIds: Kit["id"][]; organizationId: string },
  tx?: OrgValidationTxClient
): Promise<void> {
  if (kitIds.length === 0) return;

  const client = tx ?? db;
  const uniqueIds = [...new Set(kitIds)];

  const found = await client.kit.findMany({
    where: { id: { in: uniqueIds }, organizationId },
    select: { id: true },
  });

  if (found.length !== uniqueIds.length) {
    throw new ShelfError({
      cause: null,
      title: "Invalid kits",
      message:
        "Some of the selected kits do not exist in your workspace. Please reload and try again.",
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: { organizationId },
    });
  }
}

/**
 * Asserts that every location ID belongs to `organizationId`.
 *
 * Plural counterpart to {@link assertLocationBelongsToOrg}, for bulk paths that
 * accept a list of location IDs from request/form input (e.g. creating an audit
 * from a multi-select on the Locations index). Dedupes the input so duplicate
 * IDs don't inflate the expected count. A no-op for an empty list.
 *
 * @param params.locationIds - Location IDs sourced from request/form input
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @throws {ShelfError} 400 if any ID is missing or belongs to another org
 */
export async function assertLocationsBelongToOrg(
  {
    locationIds,
    organizationId,
  }: { locationIds: Location["id"][]; organizationId: string },
  tx?: OrgValidationTxClient
): Promise<void> {
  if (locationIds.length === 0) return;

  const client = tx ?? db;
  const uniqueIds = [...new Set(locationIds)];

  const found = await client.location.findMany({
    where: { id: { in: uniqueIds }, organizationId },
    select: { id: true },
  });

  if (found.length !== uniqueIds.length) {
    throw new ShelfError({
      cause: null,
      title: "Invalid locations",
      message:
        "Some of the selected locations do not exist in your workspace. Please reload and try again.",
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: { organizationId },
    });
  }
}

/**
 * Asserts that every custom-field ID belongs to `organizationId`.
 *
 * Asset custom-field *values* link a value row to a `CustomField` by id. Those
 * ids arrive from form/request input and are written via a nested Prisma
 * `create`/`updateMany` (`createAsset`/`updateAsset`), which has no org scoping
 * of its own — so a crafted foreign-org custom-field id would otherwise be
 * attached to the caller's asset (cross-org IDOR). Dedupes first; no-op for an
 * empty list.
 *
 * @param params.customFieldIds - Custom-field IDs sourced from request/form input
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @throws {ShelfError} 400 if any ID is missing or belongs to another org
 */
export async function assertCustomFieldsBelongToOrg(
  {
    customFieldIds,
    organizationId,
  }: { customFieldIds: string[]; organizationId: string },
  tx?: OrgValidationTxClient
): Promise<void> {
  if (customFieldIds.length === 0) return;

  const client = tx ?? db;
  const uniqueIds = [...new Set(customFieldIds)];

  const found = await client.customField.findMany({
    where: { id: { in: uniqueIds }, organizationId },
    select: { id: true },
  });

  if (found.length !== uniqueIds.length) {
    throw new ShelfError({
      cause: null,
      title: "Invalid custom fields",
      message:
        "Some of the selected custom fields do not exist in your workspace. Please reload and try again.",
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: { organizationId },
    });
  }
}

/**
 * Asserts that every tag ID belongs to `organizationId`.
 *
 * @param params.tagIds - Tag IDs sourced from request/form input
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @throws {ShelfError} 400 if any ID is missing or belongs to another org
 */
export async function assertTagsBelongToOrg(
  { tagIds, organizationId }: { tagIds: Tag["id"][]; organizationId: string },
  tx?: OrgValidationTxClient
): Promise<void> {
  if (tagIds.length === 0) return;

  const client = tx ?? db;
  const uniqueIds = [...new Set(tagIds)];

  const found = await client.tag.findMany({
    where: { id: { in: uniqueIds }, organizationId },
    select: { id: true },
  });

  if (found.length !== uniqueIds.length) {
    throw new ShelfError({
      cause: null,
      title: "Invalid tags",
      message:
        "Some of the selected tags do not exist in your workspace. Please reload and try again.",
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: { organizationId },
    });
  }
}

/**
 * Asserts that every tag id is BOTH owned by `organizationId` AND assignable to
 * assets (its `useFor` is empty or includes `ASSET`).
 *
 * Use this on asset create/update paths. {@link assertTagsBelongToOrg} only
 * proves org ownership, so on its own it would let a crafted request connect a
 * booking-only tag to an asset and break the asset-tag contract. Booking paths
 * keep using {@link assertTagsBelongToOrg}. The predicate mirrors
 * `getTagsForAssetTagsFilter` (the source the mobile picker reads from), so the
 * picker and the write path agree on what "asset-assignable" means.
 *
 * @param params.tagIds - Tag IDs sourced from request/form input
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @throws {ShelfError} 400 if any ID is missing, in another org, or not
 *   assignable to assets
 */
export async function assertTagsAssignableToAssets(
  { tagIds, organizationId }: { tagIds: Tag["id"][]; organizationId: string },
  tx?: OrgValidationTxClient
): Promise<void> {
  if (tagIds.length === 0) return;

  const client = tx ?? db;
  const uniqueIds = [...new Set(tagIds)];

  const found = await client.tag.findMany({
    where: {
      id: { in: uniqueIds },
      organizationId,
      // Asset-assignable = useFor empty (applies to every entity) or ASSET.
      OR: [{ useFor: { isEmpty: true } }, { useFor: { has: TagUseFor.ASSET } }],
    },
    select: { id: true },
  });

  if (found.length !== uniqueIds.length) {
    throw new ShelfError({
      cause: null,
      title: "Invalid tags",
      message:
        "Some of the selected tags can't be assigned to assets in your workspace. Please reload and try again.",
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: { organizationId },
    });
  }
}

/**
 * Asserts that a single team member belongs to `organizationId`.
 *
 * Returns the row's `userId` so a caller that links a user through the team
 * member (a booking custodian, for instance) reads it from the database rather
 * than from request input, which could pair the member with another user.
 *
 * @param params.teamMemberId - Team member ID sourced from request/form input
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @returns The team member's id and its linked user id (`null` for a
 *   non-registered member)
 * @throws {ShelfError} 400 if the team member is missing or in another org
 */
export async function assertTeamMemberBelongsToOrg(
  {
    teamMemberId,
    organizationId,
  }: { teamMemberId: TeamMember["id"]; organizationId: string },
  tx?: OrgValidationTxClient
): Promise<Pick<TeamMember, "id" | "userId">> {
  const client = tx ?? db;

  const found = await client.teamMember.findFirst({
    where: { id: teamMemberId, organizationId },
    select: { id: true, userId: true },
  });

  if (!found) {
    throw new ShelfError({
      cause: null,
      title: "Team member not found",
      message: "The selected team member could not be found in your workspace.",
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: { organizationId, teamMemberId },
    });
  }

  return found;
}

/**
 * Asserts that every category ID belongs to `organizationId`.
 *
 * Plural counterpart to the singular guard, for bulk paths that resolve many
 * category IDs at once (e.g. the background asset import). Dedupes the input so
 * duplicate IDs don't inflate the expected count. A no-op for an empty list.
 *
 * @param params.categoryIds - category IDs sourced from request/form input
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @throws {ShelfError} 400 if any ID is missing or belongs to another org
 */
export async function assertCategoriesBelongToOrg(
  {
    categoryIds,
    organizationId,
  }: { categoryIds: Category["id"][]; organizationId: string },
  tx?: OrgValidationTxClient
): Promise<void> {
  if (categoryIds.length === 0) return;

  const client = tx ?? db;
  const uniqueIds = [...new Set(categoryIds)];

  const found = await client.category.findMany({
    where: { id: { in: uniqueIds }, organizationId },
    select: { id: true },
  });

  if (found.length !== uniqueIds.length) {
    throw new ShelfError({
      cause: null,
      title: "Invalid categories",
      message:
        "Some of the selected categories do not exist in your workspace. Please reload and try again.",
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: { organizationId },
    });
  }
}

/**
 * Asserts that every team member ID belongs to `organizationId`.
 *
 * Plural counterpart to the singular guard, for bulk paths that resolve many
 * team member IDs at once (e.g. the background asset import). Dedupes the input so
 * duplicate IDs don't inflate the expected count. A no-op for an empty list.
 * Soft-deleted team members (`deletedAt` set) count as missing, as in every
 * other custody flow.
 *
 * @param params.teamMemberIds - team member IDs sourced from request/form input
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @throws {ShelfError} 400 if any ID is missing, soft-deleted or belongs to
 * another org
 */
export async function assertTeamMembersBelongToOrg(
  {
    teamMemberIds,
    organizationId,
  }: { teamMemberIds: TeamMember["id"][]; organizationId: string },
  tx?: OrgValidationTxClient
): Promise<void> {
  if (teamMemberIds.length === 0) return;

  const client = tx ?? db;
  const uniqueIds = [...new Set(teamMemberIds)];

  const found = await client.teamMember.findMany({
    where: { id: { in: uniqueIds }, organizationId, deletedAt: null },
    select: { id: true },
  });

  if (found.length !== uniqueIds.length) {
    throw new ShelfError({
      cause: null,
      title: "Invalid custodians",
      message:
        "Some of the selected custodians do not exist in your workspace. Please reload and try again.",
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: { organizationId },
    });
  }
}

/**
 * Asserts that a single category belongs to `organizationId`.
 *
 * @param params.categoryId - Category ID sourced from request/form input
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @throws {ShelfError} 400 if the category is missing or in another org
 */
export async function assertCategoryBelongsToOrg(
  {
    categoryId,
    organizationId,
  }: { categoryId: Category["id"]; organizationId: string },
  tx?: OrgValidationTxClient
): Promise<void> {
  const client = tx ?? db;

  const found = await client.category.findFirst({
    where: { id: categoryId, organizationId },
    select: { id: true },
  });

  if (!found) {
    throw new ShelfError({
      cause: null,
      title: "Invalid category",
      message:
        "The selected category could not be found in your workspace. Please reload and try again.",
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: { organizationId, categoryId },
    });
  }
}

/**
 * Asserts that a single location belongs to `organizationId`.
 *
 * @param params.locationId - Location ID sourced from request/form input
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @throws {ShelfError} 400 if the location is missing or in another org
 */
export async function assertLocationBelongsToOrg(
  {
    locationId,
    organizationId,
  }: { locationId: Location["id"]; organizationId: string },
  tx?: OrgValidationTxClient
): Promise<void> {
  const client = tx ?? db;

  const found = await client.location.findFirst({
    where: { id: locationId, organizationId },
    select: { id: true },
  });

  if (!found) {
    throw new ShelfError({
      cause: null,
      title: "Invalid location",
      message:
        "The selected location could not be found in your workspace. Please reload and try again.",
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: { organizationId, locationId },
    });
  }
}

/**
 * Asserts that a single AssetModel belongs to `organizationId`.
 *
 * Used by both single- and bulk-create-from-model paths and by the CSV
 * importer when an `assetModel` column resolves to an existing model ID
 * — never trust a model ID coming from form/request input until ownership
 * is proven.
 *
 * @param params.assetModelId - AssetModel ID sourced from request/form input
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @returns The org-scoped model row. `name` is selected so callers that need a
 *   label for a note or toast (e.g. `bulkUpdateAssetModel`) do not have to issue
 *   a second query with the same `{ id, organizationId }` predicate.
 * @throws {ShelfError} 404 if the model is missing or in another org
 */
export async function assertAssetModelBelongsToOrg(
  {
    assetModelId,
    organizationId,
  }: { assetModelId: AssetModel["id"]; organizationId: string },
  tx?: OrgValidationTxClient
): Promise<Pick<AssetModel, "id" | "name">> {
  const client = tx ?? db;

  const found = await client.assetModel.findFirst({
    where: { id: assetModelId, organizationId },
    select: { id: true, name: true },
  });

  if (!found) {
    throw new ShelfError({
      cause: null,
      title: "Invalid asset model",
      message:
        "The selected asset model could not be found in your workspace. Please reload and try again.",
      label,
      status: 404,
      shouldBeCaptured: false,
      additionalData: { organizationId, assetModelId },
    });
  }

  return found;
}

/**
 * Asserts that every asset-model ID belongs to `organizationId`.
 *
 * Model ids reach the server from a bulk selection — the asset index's model
 * view lets a user reserve units of several models on one booking — so they are
 * request input and carry no org of their own. Dedupes first so a repeated id
 * does not inflate the expected count; a no-op for an empty list.
 *
 * Returns nothing: callers reserve units by id and have the names already from
 * the selection they submitted. Use {@link assertAssetModelBelongsToOrg} when a
 * single model's label is needed for a note or toast.
 *
 * @param params.assetModelIds - AssetModel IDs sourced from request/form input
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @throws {ShelfError} 400 if any ID is missing or belongs to another org
 */
export async function assertAssetModelsBelongToOrg(
  {
    assetModelIds,
    organizationId,
  }: { assetModelIds: AssetModel["id"][]; organizationId: string },
  tx?: OrgValidationTxClient
): Promise<void> {
  if (assetModelIds.length === 0) return;

  const client = tx ?? db;
  const uniqueIds = [...new Set(assetModelIds)];

  const found = await client.assetModel.findMany({
    where: { id: { in: uniqueIds }, organizationId },
    select: { id: true },
  });

  if (found.length !== uniqueIds.length) {
    throw new ShelfError({
      cause: null,
      title: "Invalid asset models",
      message:
        "Some of the selected models do not exist in your workspace. Please reload and try again.",
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: { organizationId },
    });
  }
}

/**
 * Asserts that a user is a member of `organizationId` (via UserOrganization).
 *
 * Validates any request-supplied *user* ID before it is written: a booking's
 * custodian user (an org-valid `custodianTeamMemberId` does not prove the
 * paired `custodianUserId` is) and an audit's assignee. Without it a caller
 * could bind a foreign user and leak their name and email.
 *
 * @param params.userId - User ID sourced from request/form input
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @throws {ShelfError} 400 if the user is not a member of the organization
 */
export async function assertUserBelongsToOrg(
  { userId, organizationId }: { userId: User["id"]; organizationId: string },
  tx?: OrgValidationTxClient
): Promise<void> {
  const client = tx ?? db;

  const found = await client.userOrganization.findFirst({
    where: { userId, organizationId },
    select: { id: true },
  });

  if (!found) {
    throw new ShelfError({
      cause: null,
      title: "Invalid user",
      message:
        "The selected user is not a member of this workspace. Please reload and try again.",
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: { organizationId, userId },
    });
  }
}

/** Narrows a raw `{ userId }` row returned by `$queryRaw`. */
function isUserIdRow(row: unknown): row is { userId: string } {
  return (
    typeof row === "object" &&
    row !== null &&
    typeof (row as { userId?: unknown }).userId === "string"
  );
}

/**
 * Returns the users in `userIds` who are members of `organizationId`, in input
 * order and without duplicates, in one query. For callers that keep the
 * eligible members of a list instead of refusing it, such as an audit team
 * carried over to a duplicate.
 *
 * Inside a transaction it reads those membership rows with `FOR SHARE`, which
 * holds them until the transaction ends. Removing a member locks the same row `FOR UPDATE`
 * (`lockMembership`), so the two queue instead of crossing: whatever the
 * caller writes for a member who is being removed is either refused here or
 * committed before the removal runs, where its cleanup sees it.
 *
 * @param params.userIds - User IDs to check; an empty list returns [] without
 *   a query
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @returns The members among `userIds`
 */
export async function filterUsersInOrg(
  {
    userIds,
    organizationId,
  }: { userIds: User["id"][]; organizationId: string },
  tx?: OrgValidationTxClient
): Promise<User["id"][]> {
  const uniqueIds = Array.from(new Set(userIds));
  if (uniqueIds.length === 0) {
    return [];
  }

  let memberIds: Set<string>;
  if (tx) {
    // The locking statement is also the read: a second query would take a new
    // snapshot and could see a membership committed after these locks, which
    // nothing then holds. Sorted so two callers locking overlapping sets take
    // the rows in the same order.
    const locked = await tx.$queryRaw`
      SELECT "userId" FROM "UserOrganization"
      WHERE "organizationId" = ${organizationId}
        AND "userId" IN (${Prisma.join([...uniqueIds].sort())})
      ORDER BY "userId"
      FOR SHARE
    `;
    memberIds = new Set(
      (Array.isArray(locked) ? locked : []).flatMap((row: unknown) =>
        isUserIdRow(row) ? [row.userId] : []
      )
    );
  } else {
    const members = await db.userOrganization.findMany({
      where: { organizationId, userId: { in: uniqueIds } },
      select: { userId: true },
    });
    memberIds = new Set(members.map((member) => member.userId));
  }

  return uniqueIds.filter((id) => memberIds.has(id));
}

/**
 * Asserts that every user in `userIds` is a member of `organizationId`, in one
 * query. The plural of `assertUserBelongsToOrg`, for forms that pick several
 * people at once (an audit's assignees). Inside a transaction it share-locks
 * the membership rows, as {@link filterUsersInOrg} describes.
 *
 * @param params.userIds - User IDs sourced from request/form input; duplicates
 *   are ignored and an empty list passes without a query
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @throws {ShelfError} 400 if any user is not a member of the organization
 */
export async function assertUsersBelongToOrg(
  {
    userIds,
    organizationId,
  }: { userIds: User["id"][]; organizationId: string },
  tx?: OrgValidationTxClient
): Promise<void> {
  const uniqueIds = Array.from(new Set(userIds));
  const memberIds = new Set(
    await filterUsersInOrg({ userIds: uniqueIds, organizationId }, tx)
  );

  if (memberIds.size !== uniqueIds.length) {
    throw new ShelfError({
      cause: null,
      title: "Invalid user",
      message:
        "One or more selected users are no longer members of this workspace. Please reload and try again.",
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: {
        organizationId,
        unknownUserIds: uniqueIds.filter((id) => !memberIds.has(id)),
      },
    });
  }
}

/**
 * Asserts that an audit asset belongs to the given audit, in `organizationId`.
 *
 * An `AuditAsset` id is a reference into ONE audit. The database ties an
 * audit photo or note to an audit asset by id alone, so a request that names
 * audit A in its URL and an audit asset of audit B (or of another workspace's
 * audit) would file its evidence under B's asset, where B's viewers see it.
 * Check it before writing anything that carries the id.
 *
 * @param params.auditAssetId - AuditAsset ID sourced from request/form input
 * @param params.auditSessionId - The audit the caller was authorized for
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @throws {ShelfError} 400 if the audit asset is missing, in another audit or
 *   in another organization
 */
export async function assertAuditAssetBelongsToAudit(
  {
    auditAssetId,
    auditSessionId,
    organizationId,
  }: {
    auditAssetId: AuditAsset["id"];
    auditSessionId: AuditSession["id"];
    organizationId: string;
  },
  tx?: OrgValidationTxClient
): Promise<void> {
  const client = tx ?? db;

  const found = await client.auditAsset.findFirst({
    where: {
      id: auditAssetId,
      auditSessionId,
      auditSession: { organizationId },
    },
    select: { id: true },
  });

  if (!found) {
    throw new ShelfError({
      cause: null,
      title: "Invalid audit asset",
      message:
        "The selected asset could not be found in this audit. Please reload and try again.",
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: { organizationId, auditSessionId, auditAssetId },
    });
  }
}

/**
 * Asserts that an audit belongs to `organizationId`.
 *
 * An audit id usually arrives in the URL. Checking that the caller may act on
 * audits is not proof that THIS audit is theirs: a caller who sees every audit
 * skips the assignment lookup, and nothing else ties the id to the workspace
 * before a write that carries it.
 *
 * @param params.auditSessionId - Audit ID sourced from the URL or request
 * @param params.organizationId - The caller's (validated) organization ID
 * @param tx - Optional Prisma transaction client; defaults to the global `db`
 * @throws {ShelfError} 400 if the audit is missing or in another organization
 */
export async function assertAuditSessionBelongsToOrg(
  {
    auditSessionId,
    organizationId,
  }: { auditSessionId: AuditSession["id"]; organizationId: string },
  tx?: OrgValidationTxClient
): Promise<void> {
  const client = tx ?? db;

  const found = await client.auditSession.findFirst({
    where: { id: auditSessionId, organizationId },
    select: { id: true },
  });

  if (!found) {
    throw new ShelfError({
      cause: null,
      title: "Invalid audit",
      message:
        "This audit could not be found in your workspace. Please reload and try again.",
      label,
      status: 400,
      shouldBeCaptured: false,
      additionalData: { organizationId, auditSessionId },
    });
  }
}
