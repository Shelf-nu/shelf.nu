import { DateTime } from "luxon";
import type { ActionFunctionArgs } from "react-router";
import { data } from "react-router";
import { z } from "zod";

import { resolveAssetIdsForBulkOperation } from "~/modules/asset/bulk-operations-helper.server";
import { lastAuditDateAccessFor } from "~/modules/asset/last-audit-date-access.server";
import { resolveBookableListScope } from "~/modules/asset/list-scope.server";
import { custodySearchScopeFor } from "~/modules/asset/search-union.server";
import { CurrentSearchParamsSchema } from "~/modules/asset/utils.server";
import { getAssetIndexSettings } from "~/modules/asset-index-settings/service.server";
import { resolveAssigneeUserIds } from "~/modules/audit/assignee-form";
import { sendAuditAssignedEmails } from "~/modules/audit/assignment-emails.server";
import { AUDIT_SCHEDULER_EVENTS_ENUM } from "~/modules/audit/constants";
import type { AuditUnitScopeMeta } from "~/modules/audit/context-helpers.server";
import {
  resolveAssetIdsForAudit,
  resolveAssetIdsForKitSelection,
  resolveAssetIdsForLocationSelection,
} from "~/modules/audit/context-helpers.server";
import {
  createAuditSession,
  scheduleNextAuditJob,
} from "~/modules/audit/service.server";
import { getClientHint } from "~/utils/client-hints";
import { DATE_TIME_FORMAT } from "~/utils/constants";
import { resolveUserFormatPrefsById } from "~/utils/date-format.server";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { badRequest, makeShelfError } from "~/utils/error";
import { assertIsPost, error, parseData, payload } from "~/utils/http.server";
import { ALL_SELECTED_KEY } from "~/utils/list";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";
import { MAX_LIST_ITEMS } from "~/utils/zod";

/**
 * Base schema with common audit fields shared across different entry points.
 * Used by both bulk selection (asset index) and context-based (location/kit/user) flows.
 */
export const BaseAuditSchema = z.object({
  name: z.string().trim().min(1, "Audit name is required"),
  description: z
    .string()
    .max(1000, "Description must be 1000 characters or fewer")
    .optional(),
  dueDate: z.string().optional(),
  // One `assignees[i]` entry per selected member, each a JSON blob from
  // AuditTeamMemberSelector; resolved to user ids by resolveAssigneeUserIds.
  assignees: z.array(z.string()).max(MAX_LIST_ITEMS).optional(),
  // Singular field, still accepted from older clients; merged into the list
  // by resolveAssigneeUserIds.
  assignee: z.string().optional(),
});

/**
 * Extended schema for the API endpoint. Supports two modes:
 * 1. Direct asset IDs - pass assetIds array (from asset index bulk selection)
 * 2. Context-based - pass contextType/contextId to fetch assets server-side
 */
export const StartAuditSchema = BaseAuditSchema.extend({
  // Asset IDs - required for bulk selection mode, optional for context mode
  assetIds: z.array(z.string()).max(MAX_LIST_ITEMS).optional(),
  // Context parameters - for starting audit from location/kit/user pages
  contextType: z.enum(["location", "kit", "user"]).optional(),
  contextId: z.string().optional(),
  contextName: z.string().optional(),
  // Location IDs - for the bulk "Create audit" action on the Locations index
  // (multi-select). May contain ALL_SELECTED_KEY when "select all" is active.
  locationIds: z.array(z.string()).max(MAX_LIST_ITEMS).optional(),
  // Kit IDs - for the bulk "Create audit" action on the Kits index
  // (multi-select). May contain ALL_SELECTED_KEY when "select all" is active.
  kitIds: z.array(z.string()).max(MAX_LIST_ITEMS).optional(),
  includeChildLocations: z.coerce.boolean().default(false),
}).refine(
  (data) => {
    // Must have assetIds, single-context params, a location multi-selection,
    // OR a kit multi-selection
    const hasAssetIds = data.assetIds && data.assetIds.length > 0;
    const hasContext = data.contextType && data.contextId;
    const hasLocationSelection =
      data.contextType === "location" &&
      !!data.locationIds &&
      data.locationIds.length > 0;
    const hasKitSelection =
      data.contextType === "kit" && !!data.kitIds && data.kitIds.length > 0;
    return hasAssetIds || hasContext || hasLocationSelection || hasKitSelection;
  },
  {
    message:
      "Provide assetIds, context parameters (contextType + contextId), a location selection (contextType=location + locationIds), or a kit selection (contextType=kit + kitIds).",
  }
);

export async function action({ request, context }: ActionFunctionArgs) {
  const { userId } = context.getSession();

  try {
    assertIsPost(request);

    const {
      organizationId,
      canUseBarcodes,
      role,
      access,
      currentOrganization,
    } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.audit,
      action: PermissionAction.create,
    });

    const formData = await request.formData();
    const hints = getClientHint(request);

    const {
      name,
      description,
      assetIds: directAssetIds,
      assignees,
      assignee,
      contextType,
      contextId,
      contextName,
      locationIds,
      kitIds,
      includeChildLocations,
      currentSearchParams,
    } = parseData(formData, StartAuditSchema.and(CurrentSearchParamsSchema), {
      additionalData: { organizationId, userId },
    });

    // Determine if we're selecting all asset rows across multiple pages
    const isSelectingAllAssets =
      directAssetIds && directAssetIds.includes(ALL_SELECTED_KEY);

    let assetIds: string[];
    // Unit scope kept in the audit's `scopeMeta`; none for an audit of the index.
    let unitScope: AuditUnitScopeMeta = null;

    // Resolve the acting user's timezone AT MOST ONCE. Both the select-all id
    // resolution and the due-date parse below can need it on the same submit;
    // memoizing means a select-all + due-date start issues a single lookup,
    // while a start needing neither issues none.
    let cachedTimeZone: string | undefined;
    const getUserTimeZone = async () => {
      if (cachedTimeZone === undefined) {
        cachedTimeZone = (await resolveUserFormatPrefsById(userId, hints))
          .timeZone;
      }
      return cachedTimeZone;
    };

    if (contextType === "location" && locationIds && locationIds.length > 0) {
      // Bulk "Create audit" from the Locations index (multi-select). Resolve
      // the union of assets across the selected locations server-side — handles
      // "select all" (honoring the list filter) and asserts explicit IDs.
      const selection = await resolveAssetIdsForLocationSelection({
        organizationId,
        locationIds,
        currentSearchParams,
      });
      assetIds = selection.assetIds;
      // A location audit keeps its scope: quantity-tracked assets then expect
      // only the units placed in the selected locations.
      unitScope = { locationIds: selection.locationIds };
    } else if (contextType === "kit" && kitIds && kitIds.length > 0) {
      // Bulk "Create audit" from the Kits index (multi-select). Resolve the
      // union of assets across the selected kits server-side — handles "select
      // all" (honoring the list filter) and asserts explicit IDs.
      const selection = await resolveAssetIdsForKitSelection({
        organizationId,
        kitIds,
        currentSearchParams,
      });
      assetIds = selection.assetIds;
      // A kit audit expects only the units inside the selected kits.
      unitScope = { kitIds: selection.kitIds };
    } else if (isSelectingAllAssets) {
      // When "Select All" is used, resolve IDs using bulk operation helper
      // which handles both simple and advanced filter modes
      const settings = await getAssetIndexSettings({
        userId,
        organizationId,
        canUseBarcodes,
        role,
      });

      // Acting user's timezone: the select-all set is resolved from the current
      // date filters, which must truncate the day in the user's tz (avoids an
      // off-by-one for non-UTC users).
      const timeZone = await getUserTimeZone();

      assetIds = await resolveAssetIdsForBulkOperation({
        assetIds: directAssetIds,
        organizationId,
        currentSearchParams,
        settings,
        timeZone,
        custodySearchScope: custodySearchScopeFor({
          canSeeAllCustody: access.custody.seeAll,
          userId,
        }),
        // Gated on `audit: create`, which neither BASE nor SELF_SERVICE holds,
        // so the caller may pick any custodian in the workspace.
        allowedTeamMemberIds: "all",
        lastAuditDateAccess: lastAuditDateAccessFor(
          access,
          currentOrganization
        ),
        bookableScope: resolveBookableListScope({ access, userId }),
        // An audit is expected to cover a whole workspace; the audit service
        // writes its asset rows in bounded chunks instead.
        unbounded: true,
      });
    } else {
      // Resolve asset IDs from either direct input or context
      // A location, kit or custody page gives the audit its unit scope.
      ({ assetIds, unitScope } = await resolveAssetIdsForAudit({
        organizationId,
        directAssetIds,
        contextType,
        contextId,
        contextName,
        includeChildLocations,
      }));
    }

    const sanitizedDescription = description?.trim() || undefined;

    // Convert dueDate from the acting user's stored timezone preference to UTC.
    // Get raw value from formData (not parsed Zod value) to ensure proper
    // timezone handling. Parse against the SAME resolved timezone that date
    // DISPLAY uses (the user's `timeZone` preference), NOT the browser hint —
    // otherwise a browser/preference zone mismatch offsets the stored instant
    // (e.g. pref Europe/London, browser UTC+3: typed 15:48 stored as 12:48Z
    // instead of 14:48Z).
    const dueDateString = formData.get("dueDate")?.toString();
    // Resolve the acting user's timezone preference lazily — only when a due
    // date was actually submitted (no date → no parse → no DB lookup needed).
    const dueDateUTC = dueDateString
      ? DateTime.fromFormat(dueDateString, DATE_TIME_FORMAT, {
          zone: await getUserTimeZone(),
        }).toJSDate()
      : undefined;
    if (dueDateUTC && dueDateUTC <= new Date()) {
      throw badRequest("Due date must be in the future.", {
        additionalData: {
          validationErrors: {
            dueDate: { message: "Due date must be in the future" },
          },
        },
      });
    }

    const assigneeIds = resolveAssigneeUserIds(assignees, assignee);

    const { session, incomplete } = await createAuditSession({
      name,
      description: sanitizedDescription,
      assetIds,
      organizationId,
      createdById: userId,
      assigneeIds,
      dueDate: dueDateUTC,
      scopeMeta: unitScope,
    });

    // Everyone assigned other than the creator gets the assignment email.
    // Fire-and-forget: the helper logs its own failures.
    void sendAuditAssignedEmails({
      auditId: session.id,
      organizationId,
      recipientUserIds: assigneeIds.filter((id) => id !== userId),
      hints,
    });

    // Schedule reminders if due date is set
    if (session.dueDate && session.dueDate > new Date()) {
      // Calculate when to send the first reminder (24h before due date)
      const when24h = new Date(session.dueDate.getTime() - 24 * 60 * 60 * 1000);

      // Only schedule if 24h reminder is in the future
      if (when24h > new Date()) {
        await scheduleNextAuditJob({
          data: {
            id: session.id,
            hints,
            eventType: AUDIT_SCHEDULER_EVENTS_ENUM.reminder24h,
          },
          when: when24h,
        });
      } else {
        // If less than 24h until due date, start with appropriate reminder
        const when4h = new Date(session.dueDate.getTime() - 4 * 60 * 60 * 1000);
        const when1h = new Date(session.dueDate.getTime() - 1 * 60 * 60 * 1000);

        if (when4h > new Date()) {
          await scheduleNextAuditJob({
            data: {
              id: session.id,
              hints,
              eventType: AUDIT_SCHEDULER_EVENTS_ENUM.reminder4h,
            },
            when: when4h,
          });
        } else if (when1h > new Date()) {
          await scheduleNextAuditJob({
            data: {
              id: session.id,
              hints,
              eventType: AUDIT_SCHEDULER_EVENTS_ENUM.reminder1h,
            },
            when: when1h,
          });
        } else {
          // Already past all reminders, schedule overdue notice
          await scheduleNextAuditJob({
            data: {
              id: session.id,
              hints,
              eventType: AUDIT_SCHEDULER_EVENTS_ENUM.overdueNotice,
            },
            when: session.dueDate,
          });
        }
      }
    }

    // The audit exists but some asset rows failed: say so, and open the
    // overview, where the creator can add the rest.
    if (incomplete) {
      sendNotification({
        title: "Audit created without every asset",
        message: `The audit was created with ${incomplete.addedCount} of ${incomplete.expectedCount} assets. Add the remaining assets to it before you start.`,
        icon: { name: "x", variant: "error" },
        senderId: userId,
      });
    }

    // Creator among the assignees (or nobody assigned): straight to the scanner.
    // Assigned only to other people: the overview, so the creator can watch.
    const isAssignedToOther =
      assigneeIds.length > 0 && !assigneeIds.includes(userId);
    const redirectPath = isAssignedToOther || incomplete ? "overview" : "scan";

    return data(
      payload({
        success: true,
        redirectTo: `/audits/${session.id}/${redirectPath}`,
      })
    );
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(error(reason), { status: reason.status });
  }
}
