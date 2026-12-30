import { data, type LoaderFunctionArgs } from "react-router";
import { db } from "~/database/db.server";
import {
  requireMobileAuth,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { makeShelfError } from "~/utils/error";
import { sortByName } from "~/utils/sort-by-name";

/**
 * GET /api/mobile/categories
 *
 * Returns all categories for the organization, A to Z (lightweight list for
 * pickers).
 */
export async function loader({ request }: LoaderFunctionArgs) {
  try {
    const { user } = await requireMobileAuth(request);
    const organizationId = await requireOrganizationAccess(request, user.id);

    const categories = await db.category.findMany({
      where: { organizationId },
      select: {
        id: true,
        name: true,
        color: true,
        // Archived assets are out of service and not counted.
        _count: { select: { assets: { where: { archivedAt: null } } } },
      },
    });

    return data({
      categories: sortByName(categories).map((c) => ({
        id: c.id,
        name: c.name,
        color: c.color,
        assetCount: c._count.assets,
      })),
    });
  } catch (cause) {
    const reason = makeShelfError(cause);
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
