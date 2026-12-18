import { useMemo } from "react";
import {
  AUDIT_ASSET_STATUS_LABELS,
  AUDIT_UNASSIGNED_LABELS,
  auditAssetStatusLabel,
  isAuditCompleted,
} from "@shelf/labels";
import type {
  ActionFunctionArgs,
  LoaderFunctionArgs,
  MetaFunction,
} from "react-router";
import {
  data,
  redirect,
  useLoaderData,
  useRouteLoaderData,
} from "react-router";
import { z } from "zod";

import { AuditAssetListItem } from "~/components/audit/audit-asset-list-item";
import { AuditFindings } from "~/components/audit/audit-findings";
import { findingsListKey } from "~/components/audit/audit-findings-helpers";
import { AuditStatusBadgeWithOverdue } from "~/components/audit/audit-status-badge-with-overdue";
import { AuditStatusFilter } from "~/components/audit/audit-status-filter";
import BulkActionsDropdown from "~/components/audit/bulk-actions-dropdown";
import { BulkRemoveAssetsFromAuditSchema } from "~/components/audit/bulk-remove-assets-from-audit-dialog";
import { ViewInAssetIndexButton } from "~/components/audit/view-in-asset-index-button";
import { List } from "~/components/list";
import { Filters } from "~/components/list/filters";
import { Button } from "~/components/shared/button";
import { Card } from "~/components/shared/card";
import { DateS } from "~/components/shared/date";
import { InfoTooltip } from "~/components/shared/info-tooltip";
import { UserBadge } from "~/components/shared/user-badge";
import { Th } from "~/components/table";
import { db } from "~/database/db.server";
import { useSearchParams } from "~/hooks/search-params";
import { useOrganizationRoles } from "~/hooks/use-organization-roles";
import { custodySearchScopeFor } from "~/modules/asset/search-union.server";
import { getAuditFilterMetadata } from "~/modules/audit/audit-filter-utils";
import type { AuditFilterType } from "~/modules/audit/audit-filter-utils";
import { completeAuditWithImages } from "~/modules/audit/complete-audit-with-images.server";
import {
  getAuditFindingsPage,
  getAuditWideFindings,
} from "~/modules/audit/findings.server";
import type { AuditResultFigure } from "~/modules/audit/quantity";
import {
  auditResultFigures,
  describeAuditUnits,
  summarizeAudit,
} from "~/modules/audit/quantity";
import {
  getAuditSessionDetails,
  getAssetsForAuditSession,
  cancelAuditSession,
  requireAuditAssignee,
  requireAuditAssigneeForScopedViewer,
  removeAssetFromAudit,
  removeAssetsFromAudit,
} from "~/modules/audit/service.server";
import type { loader as auditLayoutLoader } from "~/routes/_layout+/audits.$auditId";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { getClientHint } from "~/utils/client-hints";
import { makeShelfError, ShelfError } from "~/utils/error";
import { error, getParams, parseData, payload } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { userHasPermission } from "~/utils/permissions/permission.validator.client";
import { requirePermission } from "~/utils/roles.server";
import { tw } from "~/utils/tw";
import { resolveUserDisplayName } from "~/utils/user";

const label = "Audit";

/**
 * Audit-status filter options: URL value -> the words the user reads.
 *
 * MISSING is completion-aware for the same reason the statistics tile is —
 * an expected asset is only "missing" once the audit is closed. Keys stay the
 * enum names so existing filtered links keep working.
 */
function buildAuditStatusItems(auditIsCompleted: boolean) {
  return {
    EXPECTED: "Expected",
    FOUND: AUDIT_ASSET_STATUS_LABELS.FOUND,
    MISSING: auditAssetStatusLabel("PENDING", auditIsCompleted),
    UNEXPECTED: AUDIT_ASSET_STATUS_LABELS.UNEXPECTED,
  };
}

export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: data ? appendToMetaTitle(data.header.title) : "Audit Overview" },
];

export const handle = {
  breadcrumb: () => "Overview",
};

export async function loader({ context, request, params }: LoaderFunctionArgs) {
  const { userId } = context.getSession();
  const { auditId } = getParams(params, z.object({ auditId: z.string() }), {
    additionalData: { userId },
  });

  try {
    const permissionResult = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.audit,
      action: PermissionAction.read,
    });

    const { organizationId, userOrganizations, access } = permissionResult;

    const { session } = await getAuditSessionDetails({
      // Reads `session` only, so no photo is signed here.
      refreshExpectedAssetImages: false,
      id: auditId,
      organizationId,
      userOrganizations,
      request,
    });

    // Gate before anything else is read: every query below answers about this
    // audit's contents, including through its errors (the asset search refuses
    // a term that matches too many of the audit's assets).
    requireAuditAssigneeForScopedViewer({
      audit: session,
      userId,
      assignedOnly: !access.audits.seeAll,
      auditId,
    });

    // The asset list, and the first page of Findings: the list requests the
    // rest from `/api/audits/:auditId/findings` as it is scrolled.
    const [assetsData, findingsPage, auditWideFindings] = await Promise.all([
      getAssetsForAuditSession({
        request,
        organizationId,
        auditSessionId: auditId,
        custodySearchScope: custodySearchScopeFor({
          canSeeAllCustody: access.custody.seeAll,
          userId,
        }),
      }),
      getAuditFindingsPage({ auditSessionId: auditId, organizationId }),
      getAuditWideFindings({ auditSessionId: auditId, organizationId }),
    ]);

    const header = { title: `${session.name} · Overview` };

    // Only the creator or a caller who manages others' audits can remove
    // assets, and only from PENDING audits
    const isCreator = session.createdById === userId;
    const canRemoveAssets =
      (isCreator || access.policy.audits.manageOthers) &&
      session.status === "PENDING";

    return data(
      payload({
        session,
        canRemoveAssets,
        userId,
        header,
        findingsPage,
        auditWideFindings,
        ...assetsData,
        modelName: {
          singular: "asset",
          plural: "assets",
        },
      })
    );
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, auditId });
    throw data(error(reason), { status: reason.status });
  }
}

export async function action({ context, request, params }: ActionFunctionArgs) {
  const { userId } = context.getSession();
  const { auditId } = getParams(params, z.object({ auditId: z.string() }), {
    additionalData: { userId },
  });

  try {
    const { organizationId, access } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.audit,
      action: PermissionAction.update,
    });

    const formData = await request.clone().formData();
    const intent = formData.get("intent");

    /**
     * Intents whose own authorization rule is BROADER than assignment, and so
     * must not sit behind the assignment guard.
     *
     * `cancel-audit` is the only one today. `createAuditSession` does NOT
     * auto-assign the creator, while `cancelAuditSession` guarantees the
     * creator may always cancel — so gating it on assignment would lock a
     * BASE creator out of an audit they made themselves. The narrower
     * creator-or-admin rule inside the service is the correct gate there.
     */
    const INTENTS_WITH_THEIR_OWN_RULE = new Set(["cancel-audit"]);

    // Assignee-gated by DEFAULT: callers who see every audit may act on any
    // audit, everyone else only on audits assigned to them.
    //
    // Expressed as an exclusion rather than a list of guarded intents so the
    // default is fail-closed: a newly added intent inherits the guard instead
    // of silently escaping it. The loader's `canRemoveAssets` is display-only,
    // so `remove-asset` and `bulk-remove-assets` rely on this guard to stop an
    // unassigned member stripping assets out of an audit by direct POST.
    if (!INTENTS_WITH_THEIR_OWN_RULE.has(String(intent))) {
      await requireAuditAssignee({
        auditSessionId: auditId,
        organizationId,
        userId,
        assignedOnly: !access.audits.seeAll,
      });
    }

    if (intent === "complete-audit") {
      await completeAuditWithImages({
        request,
        auditSessionId: auditId,
        organizationId,
        userId,
      });

      return redirect(`/audits/${auditId}/overview`);
    }

    if (intent === "cancel-audit") {
      const hints = getClientHint(request);
      await cancelAuditSession({
        auditSessionId: auditId,
        organizationId,
        userId,
        canManageOthers: access.policy.audits.manageOthers,
        hints,
      });

      return redirect(`/audits/${auditId}/overview`);
    }

    if (intent === "remove-asset") {
      const auditAssetId = formData.get("auditAssetId") as string;

      if (!auditAssetId) {
        throw new ShelfError({
          cause: null,
          message: "Audit asset ID is required",
          additionalData: { intent },
          label,
          status: 400,
        });
      }

      await removeAssetFromAudit({
        auditId,
        auditAssetId,
        organizationId,
        userId,
      });

      return redirect(`/audits/${auditId}/overview`);
    }

    if (intent === "bulk-remove-assets") {
      const { assetIds } = parseData(formData, BulkRemoveAssetsFromAuditSchema);

      // Convert assetIds to auditAssetIds
      const auditAssets = await db.auditAsset.findMany({
        where: {
          auditSessionId: auditId,
          assetId: { in: assetIds },
        },
        select: { id: true },
      });

      const auditAssetIds = auditAssets.map((aa) => aa.id);

      if (auditAssetIds.length === 0) {
        throw new ShelfError({
          cause: null,
          message: "No matching assets found in audit",
          additionalData: { intent, assetIds },
          label,
          status: 400,
        });
      }

      await removeAssetsFromAudit({
        auditId,
        auditAssetIds,
        organizationId,
        userId,
      });

      return data(payload({ success: true }));
    }

    throw new ShelfError({
      cause: null,
      message: "Invalid action intent",
      additionalData: { intent },
      label,
      status: 400,
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, auditId });
    return data(error(reason), { status: reason.status });
  }
}

// react-doctor:no-giant-component — deferred for follow-up refactor
export default function AuditOverview() {
  const {
    session,
    items,
    totalItems,
    findingsPage,
    auditWideFindings,
    canRemoveAssets,
  } = useLoaderData<typeof loader>();
  // The audit layout's loader already reads the audit's result for the
  // header's Complete Audit dialog; reading it here again would repeat the
  // query on every revalidation.
  const layoutResult = useRouteLoaderData<typeof auditLayoutLoader>(
    "routes/_layout+/audits.$auditId"
  )?.auditResult;

  // Every listed asset: the list is one page, so these are all of them.
  const assetIds = useMemo(() => items.map((item) => item.id), [items]);

  const [searchParams] = useSearchParams();
  const currentFilter = searchParams.get(
    "auditStatus"
  ) as AuditFilterType | null;
  // Show audit status column when "ALL" or "EXPECTED" filter is selected
  // - ALL: Shows status for all assets (Expected/Found/Missing/Unexpected)
  // - EXPECTED: Shows status for expected assets (Expected/Found or Missing/Found based on audit state)
  const showAuditStatusColumn =
    currentFilter === null ||
    currentFilter === "ALL" ||
    currentFilter === "EXPECTED";
  const assignedUsers = session.assignments;

  const expectedCount = session.expectedAssetCount || 0;
  const foundCount = session.foundAssetCount || 0;
  const missingCount = session.missingAssetCount || 0;
  // why: `missingAssetCount` is seeded with the FULL expected count when the
  // audit is created and only decrements as assets are found, so before the
  // audit is completed it is the not-yet-scanned count, not a missing count.
  // Labelling it "Missing" told users a brand-new audit was already missing
  // every one of its assets. The asset rows have always been completion-aware
  // (getAuditStatusLabel); this makes the tile agree with them.
  // The `completedAt`-not-`status` rule lives in `@shelf/labels` so every
  // surface in both apps derives it identically — see `isAuditCompleted`.
  const auditIsCompleted = isAuditCompleted(session);
  const unexpectedCount = session.unexpectedAssetCount || 0;
  // Without the layout's result the line counts stand alone: every located
  // line reads as found and there is no units line.
  const result =
    layoutResult ??
    summarizeAudit({
      lines: {
        expected: expectedCount,
        found: foundCount,
        missing: missingCount,
        unexpected: unexpectedCount,
      },
      rows: [],
    });
  const unitTotals = result.units;

  const filterMetadata = getAuditFilterMetadata(
    currentFilter,
    auditIsCompleted
  );

  return (
    <div className="mt-8 flex flex-col gap-6">
      {/*
        Two columns on large screens. The left column (Statistics above Audit
        Information) sets the row height; Findings fills the right column to
        exactly that height and scrolls inside its own card, so the asset list
        below starts at the same place however much was recorded.
      */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        {/* Left column: Statistics, then Audit Information */}
        <div className="flex min-w-0 flex-col gap-6">
          <div>
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-lg font-semibold">Statistics</h2>
              {currentFilter && currentFilter !== "ALL" && (
                <ClearFilterButton />
              )}
            </div>
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              {auditResultFigures(result, {
                isAuditCompleted: auditIsCompleted,
              }).map((figure) => {
                const filterType = STAT_FILTERS[figure.key];
                return (
                  <StatCard
                    key={figure.key}
                    label={figure.label}
                    value={figure.value}
                    filterType={filterType}
                    isActive={
                      filterType !== undefined && currentFilter === filterType
                    }
                  />
                );
              })}
            </div>
            {unitTotals ? (
              <p className="mt-3 text-sm text-gray-600">
                {describeAuditUnits(unitTotals)}
              </p>
            ) : null}
          </div>

          <div>
            <h2 className="mb-4 text-lg font-semibold">Audit Information</h2>
            <Card className="my-0 px-[-4] py-[-5] md:border">
              <ul className="item-information">
                <li className="w-full border-b-[1.1px] border-b-gray-100 p-4 last:border-b-0 md:flex">
                  <span className="w-2/5 text-[14px] font-medium text-gray-900">
                    Status
                  </span>
                  <div className="mt-1 w-3/5 text-[14px] text-gray-600 md:mt-0">
                    <AuditStatusBadgeWithOverdue
                      status={session.status}
                      dueDate={session.dueDate}
                    />
                  </div>
                </li>
                <li className="w-full border-b-[1.1px] border-b-gray-100 p-4 last:border-b-0 md:flex">
                  <span className="w-2/5 text-[14px] font-medium text-gray-900">
                    Created
                  </span>
                  <div className="mt-1 w-3/5 text-[14px] text-gray-600 md:mt-0">
                    <DateS date={session.createdAt} includeTime />
                  </div>
                </li>
                {session.dueDate && (
                  <li className="w-full border-b-[1.1px] border-b-gray-100 p-4 last:border-b-0 md:flex">
                    <span className="w-2/5 text-[14px] font-medium text-gray-900">
                      Due date
                    </span>
                    <div className="mt-1 w-3/5 text-[14px] text-gray-600 md:mt-0">
                      <DateS date={session.dueDate} includeTime />
                    </div>
                  </li>
                )}
                {session.startedAt && (
                  <li className="w-full border-b-[1.1px] border-b-gray-100 p-4 last:border-b-0 md:flex">
                    <span className="w-2/5 text-[14px] font-medium text-gray-900">
                      Started
                    </span>
                    <div className="mt-1 w-3/5 text-[14px] text-gray-600 md:mt-0">
                      <DateS date={session.startedAt} includeTime />
                    </div>
                  </li>
                )}
                {session.completedAt && (
                  <li className="w-full border-b-[1.1px] border-b-gray-100 p-4 last:border-b-0 md:flex">
                    <span className="w-2/5 text-[14px] font-medium text-gray-900">
                      Completed
                    </span>
                    <div className="mt-1 w-3/5 text-[14px] text-gray-600 md:mt-0">
                      <DateS date={session.completedAt} includeTime />
                    </div>
                  </li>
                )}
                <li className="w-full border-b-[1.1px] border-b-gray-100 p-4 last:border-b-0 md:flex">
                  <span className="w-2/5 text-[14px] font-medium text-gray-900">
                    Created by
                  </span>
                  <div className="mt-1 w-3/5 text-[14px] text-gray-600 md:mt-0">
                    <UserBadge
                      name={
                        resolveUserDisplayName(session.createdBy) ||
                        session.createdBy?.email ||
                        "Unknown"
                      }
                      img={
                        session.createdBy?.profilePicture ||
                        "/static/images/default_pfp.jpg"
                      }
                    />
                  </div>
                </li>
                <li className="w-full border-b-[1.1px] border-b-gray-100 p-4 last:border-b-0 md:flex">
                  <span className="w-2/5 text-[14px] font-medium text-gray-900">
                    Assigned to
                  </span>
                  <div className="mt-1 w-3/5 text-[14px] text-gray-600 md:mt-0">
                    <div className="flex flex-col gap-2">
                      {assignedUsers.length > 0 ? (
                        assignedUsers.map((assignment) => (
                          <UserBadge
                            key={assignment.id}
                            name={
                              resolveUserDisplayName(assignment.user) ||
                              assignment.user?.email ||
                              "Unknown"
                            }
                            img={
                              assignment.user?.profilePicture ||
                              "/static/images/default_pfp.jpg"
                            }
                          />
                        ))
                      ) : (
                        <span className="flex items-center gap-1">
                          Not assigned
                          <InfoTooltip
                            iconClassName="size-4"
                            content={
                              <p className="text-sm text-gray-600">
                                {AUDIT_UNASSIGNED_LABELS.DETAIL}
                              </p>
                            }
                          />
                        </span>
                      )}
                    </div>
                  </div>
                </li>
              </ul>
            </Card>
          </div>
        </div>

        {/* Right column: what people recorded while auditing. */}
        <AuditFindings
          // A first page with different contents (a note or photo added,
          // edited or removed) starts the list over with fresh data.
          key={findingsListKey(findingsPage)}
          auditId={session.id}
          firstPage={findingsPage}
          auditWide={auditWideFindings}
        />
      </div>

      {/* Assets List */}
      <div>
        <h2 className="mb-4 text-lg font-semibold">
          {filterMetadata.label} ({totalItems})
        </h2>
        <Filters
          className="responsive-filters mb-2"
          slots={{
            "left-of-search": (
              <AuditStatusFilter
                statusOptions={buildAuditStatusItems(auditIsCompleted)}
              />
            ),
          }}
        />
        <List
          ItemComponent={AuditAssetListItem}
          customEmptyStateContent={filterMetadata.emptyState}
          // The title carries the "View in asset list" link. Only with rows
          // listed: an empty list would show a link with nothing to open.
          titleContent={
            assetIds.length > 0 ? (
              <span className="inline-flex items-center gap-1">
                Assets
                <ViewInAssetIndexButton assetIds={assetIds} />
              </span>
            ) : undefined
          }
          // Rows are always selectable: a selection narrows "View in asset
          // list", and on a pending audit it also feeds the bulk remove. The
          // empty fragment keeps the checkboxes when there is no bulk menu.
          bulkActions={canRemoveAssets ? <BulkActionsDropdown /> : <></>}
          // Both controls act on the listed asset ids only; neither resolves
          // "Select all" across pages, so the list must not offer it.
          disableSelectAllItems
          headerChildren={
            <>
              {showAuditStatusColumn && (
                <Th className="whitespace-nowrap">Audit Status</Th>
              )}
              <Th>Location</Th>
              <CustodianHeader />
              <Th>Category</Th>
              <Th>Tags</Th>
              {canRemoveAssets && <Th className="w-[60px]" />}
            </>
          }
          className="overflow-x-visible md:overflow-x-auto"
        />
      </div>
    </div>
  );
}

// The audit asset row was extracted to its own component —
// `~/components/audit/audit-asset-list-item.tsx` (imported as
// `AuditAssetListItem` and passed to `List`). The previously-inline
// `AssetListItem` body that lived here is removed in favour of the
// extracted component so the route has one source of truth.
function ClearFilterButton() {
  const [, setSearchParams] = useSearchParams();

  const handleClick = () => {
    setSearchParams((prev) => {
      prev.delete("auditStatus");
      return prev;
    });
  };

  return (
    <Button
      type="button"
      variant="link-gray"
      className="text-sm "
      onClick={handleClick}
    >
      View all
    </Button>
  );
}

function CustodianHeader() {
  const roles = useOrganizationRoles();
  const canReadCustody = userHasPermission({
    roles,
    entity: PermissionEntity.custody,
    action: PermissionAction.read,
  });

  if (!canReadCustody) return null;

  return (
    <Th>
      <div className="flex items-center gap-1">
        Custodian
        <InfoTooltip
          iconClassName="size-4"
          content="The team member currently in custody of this asset."
        />
      </div>
    </Th>
  );
}

/**
 * The list filter behind each statistics figure. Counted short and Not
 * counted have none: their rows are found lines, which the Found filter
 * lists.
 */
const STAT_FILTERS: Partial<Record<AuditResultFigure["key"], AuditFilterType>> =
  {
    expected: "EXPECTED",
    found: "FOUND",
    missing: "MISSING",
    unexpected: "UNEXPECTED",
  };

/** One figure of the statistics row, a filter button when it has a filter. */
function StatCard({
  label,
  value,
  filterType,
  isActive,
}: {
  label: string;
  value: number;
  /** The list filter the card applies; a card without one is not a button. */
  filterType?: AuditFilterType;
  isActive: boolean;
}) {
  const [, setSearchParams] = useSearchParams();

  if (!filterType) {
    return (
      <div className="rounded-lg border border-gray-200 bg-white p-4 text-left text-gray-900">
        <div className="text-sm font-medium">{label}</div>
        <div className="mt-1 text-3xl font-bold">{value}</div>
      </div>
    );
  }

  const handleClick = () => {
    setSearchParams((prev) => {
      prev.set("auditStatus", filterType);
      return prev;
    });
  };

  return (
    <button
      onClick={handleClick}
      className={tw(
        "rounded-lg border p-4 text-left transition-all hover:shadow-md",
        isActive
          ? "border-gray-900 bg-gray-900 text-white"
          : "border-gray-200 bg-white text-gray-900 hover:border-gray-300"
      )}
    >
      <div className="text-sm font-medium">{label}</div>
      <div className="mt-1 text-3xl font-bold">{value}</div>
    </button>
  );
}
