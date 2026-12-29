/**
 * Kit membership guard for service tests whose database mock echoes
 * `AssetKit` rows by id.
 *
 * `assertAssetKitsBelongToOrg` compares each kit slice's `assetId` with the
 * membership row's own `assetId`. An echo mock answers `where: { id: { in } }`
 * and cannot know which asset each id belongs to, so this wraps the REAL guard
 * with a client that fills a row's missing `assetId` from the slices the caller
 * sent. A row that carries its own `assetId` keeps it, so a test can still
 * return a mismatched row and expect the refusal; missing rows still fail.
 *
 * @example
 * vitest.mock("~/utils/org-validation.server", async (importOriginal) =>
 *   withSliceAssetsKitGuard(await importOriginal())
 * );
 *
 * @see {@link file://./../../app/utils/org-validation.server.ts}
 */
import type * as OrgValidation from "~/utils/org-validation.server";

type OrgValidationModule = typeof OrgValidation;
type KitGuardArgs = Parameters<
  OrgValidationModule["assertAssetKitsBelongToOrg"]
>;

/**
 * The org-validation module with `assertAssetKitsBelongToOrg` wrapped as
 * described in the file header. Every other export is the real one.
 *
 * @param actual - The real `~/utils/org-validation.server` module
 * @returns The module to hand `vitest.mock`
 */
export function withSliceAssetsKitGuard(
  actual: OrgValidationModule
): OrgValidationModule {
  return {
    ...actual,
    assertAssetKitsBelongToOrg: async (
      args: KitGuardArgs[0],
      tx?: KitGuardArgs[1]
    ) => {
      if (!tx) return actual.assertAssetKitsBelongToOrg(args, tx);
      const assetIdOf = new Map(
        args.kitSlices.map((slice) => [slice.assetKitId, slice.assetId])
      );
      const client: NonNullable<KitGuardArgs[1]> = {
        ...tx,
        assetKit: {
          ...tx.assetKit,
          findMany: async (query) =>
            (await tx.assetKit.findMany(query)).map((row) => ({
              ...row,
              assetId: row.assetId ?? assetIdOf.get(row.id) ?? "",
            })),
        },
      };
      return actual.assertAssetKitsBelongToOrg(args, client);
    },
  };
}
