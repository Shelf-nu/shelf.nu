/**
 * Updates API
 *
 * Loader: the updates the current member can see, with Markdown parsed into a
 * Markdoc tree. Action: read and engagement intents posted by the Updates page
 * and the sidebar.
 *
 * Every call goes through the source service, so this route works the same
 * whether `config.updates.source` is the website feed or the `Update` table.
 *
 * @see {@link file://../../modules/update/source.server.ts}
 * @see {@link file://../../components/update/update-timeline-item.tsx}
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { data } from "react-router";
import { z } from "zod";
import {
  listUpdatesForUser,
  markAllUpdatesReadForUser,
  markUpdateReadForUser,
  trackUpdateClickForSource,
  trackUpdateViewsForSource,
} from "~/modules/update/source.server";
import { makeShelfError } from "~/utils/error";
import { parseData, payload } from "~/utils/http.server";
import { parseMarkdownToReact } from "~/utils/md";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";

/** The id of one update: a cuid in database mode, a page URL in feed mode. */
const updateIdField = z.string().min(1, "Update ID is required");

/**
 * Every intent the action accepts. `trackViews` sends its ids as one
 * comma-separated string.
 */
const UpdatesActionSchema = z.discriminatedUnion("intent", [
  z.object({ intent: z.literal("markAsRead"), updateId: updateIdField }),
  z.object({ intent: z.literal("trackClick"), updateId: updateIdField }),
  z.object({ intent: z.literal("clickUpdate"), updateId: updateIdField }),
  z.object({ intent: z.literal("markAllAsRead") }),
  z.object({
    intent: z.literal("trackViews"),
    updateIds: z
      .string()
      .transform((value) => value.split(",").filter(Boolean))
      .pipe(z.array(z.string()).min(1, "Update IDs are required")),
  }),
]);

export async function loader({ context, request }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  try {
    const { access } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.update,
      action: PermissionAction.read,
    });

    // `access.role` is `announcementRole(roles)` for every member with at
    // least one role: the same audience the layout badge counts.
    const updates = await listUpdatesForUser({
      userId,
      userRole: access.role,
    });

    return data(
      payload({
        updates: updates.map((update) => ({
          ...update,
          content: parseMarkdownToReact(update.content),
        })),
      })
    );
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    throw data(reason, { status: reason.status });
  }
}

export async function action({ context, request }: ActionFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  try {
    const { access } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.update,
      action: PermissionAction.read,
    });

    const parsed = parseData(await request.formData(), UpdatesActionSchema);

    switch (parsed.intent) {
      case "markAsRead": {
        await markUpdateReadForUser({
          userId,
          userRole: access.role,
          updateId: parsed.updateId,
        });
        return data(payload({ success: true }));
      }

      case "markAllAsRead": {
        await markAllUpdatesReadForUser({ userId, userRole: access.role });
        return data(payload({ success: true }));
      }

      case "trackClick": {
        await trackUpdateClickForSource(parsed.updateId);
        return data(payload({ success: true }));
      }

      case "clickUpdate": {
        // Marks the update read and counts the click.
        await markUpdateReadForUser({
          userId,
          userRole: access.role,
          updateId: parsed.updateId,
        });
        await trackUpdateClickForSource(parsed.updateId);
        return data(payload({ success: true }));
      }

      case "trackViews": {
        // Counts a view for each update shown when the popover opens.
        await trackUpdateViewsForSource(parsed.updateIds);
        return data(payload({ success: true }));
      }
    }
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    throw data(reason, { status: reason.status });
  }
}
