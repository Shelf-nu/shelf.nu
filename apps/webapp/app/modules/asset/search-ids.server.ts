/**
 * Asset-search id resolver — the id-materializing half of asset search.
 *
 * Two of the three search surfaces resolve a search to a concrete list of
 * matching asset ids and feed it into a Prisma `id: { in: [...] }` clause:
 * the simple index (`getAssets`, `service.server.ts`) and the mobile assets
 * endpoint (`resolveMobileAssetSearchWhere`, `modules/api/mobile-asset-search.server.ts`).
 * Both used to inline the same `withPrismaRetry($queryRaw(buildAssetSearchUnion))`
 * → `rows.map((r) => r.id)` snippet; this module is the single shared
 * implementation, plus the bind-param ceiling guard both need.
 *
 * The **advanced index** (`generateWhereClause`, `query.server.ts`) deliberately
 * does NOT use this — it inlines the UNION as a raw `a."id" IN (<subquery>)`, so
 * it never materializes an id list and is not subject to the ceiling below.
 *
 * @see apps/webapp/app/modules/asset/search-union.server.ts (buildAssetSearchUnion)
 * @see apps/webapp/app/modules/asset/service.server.ts (getAssets)
 * @see apps/webapp/app/modules/api/mobile-asset-search.server.ts (resolveMobileAssetSearchWhere)
 */
import { Prisma } from "@prisma/client";
import { withPrismaRetry } from "@shelf/database";
import { db } from "~/database/db.server";
import {
  buildAssetSearchUnion,
  type AssetSearchIdRow,
  type CustodySearchScope,
} from "./search-union.server";
import { assertAssetSearchIdCeiling } from "./search.server";

/**
 * Resolves already-normalized search terms to the set of matching asset ids via
 * the shared org-scoped UNION ({@link buildAssetSearchUnion}) — index-driven,
 * org-scoped branches across all 11 search sources.
 *
 * Wrapped in `withPrismaRetry({ operationIsRead: true })` to declare what the
 * client extension cannot work out on its own: this raw statement is a pure
 * read. The extension classifies all raw SQL as a write and so retries it only
 * when the connection never opened, which would leave a transient pool blip
 * mid-flight (the SHELF-WEBAPP-227 class) surfacing as a hard error. The
 * extension steps aside while this wrapper runs, so the attempts are not
 * doubled. Guards the materialized set against the bind-param ceiling before
 * returning.
 *
 * @param params.organizationId - Tenant scope (bound as a literal in every branch).
 * @param params.terms - Non-empty list of trimmed, lowercased search terms.
 *   Callers must guard the empty case themselves (an empty search means "match
 *   nothing", expressed as `id: { in: [] }`, not "run the UNION").
 * @param params.custodySearchScope - Whose custody the custodian-name branch
 *   may match (see `custodySearchScopeFor`).
 * @param params.withinAssetIds - Limits the search to these assets. For a list
 *   that only ever shows a fixed set (an audit's assets): the filter runs
 *   inside the query, so the ceiling counts matches in that set and not in the
 *   whole workspace. Omit to search the workspace.
 * @returns The matching asset ids (may be empty).
 * @throws {ShelfError} 400 when the match set exceeds the bind-param ceiling.
 */
export async function resolveAssetSearchIds({
  organizationId,
  terms,
  custodySearchScope,
  withinAssetIds,
}: {
  organizationId: string;
  terms: string[];
  custodySearchScope: CustodySearchScope;
  withinAssetIds?: string[];
}): Promise<string[]> {
  // One array bind however many ids there are, so a large set never adds to
  // the statement's parameter count.
  const withinFilter = withinAssetIds
    ? Prisma.sql` WHERE "id" = ANY(${withinAssetIds}::text[])`
    : Prisma.empty;

  const rows = await withPrismaRetry(
    () =>
      db.$queryRaw<AssetSearchIdRow[]>(
        Prisma.sql`SELECT "id" FROM ${buildAssetSearchUnion({
          organizationId,
          terms,
          custodySearchScope,
        })} AS "search_ids"${withinFilter}`
      ),
    { operationIsRead: true }
  );

  assertAssetSearchIdCeiling(rows.length);

  return rows.map((row) => row.id);
}
