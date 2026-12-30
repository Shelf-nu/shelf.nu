import { data, redirect } from "react-router";
import type { ActionFunctionArgs } from "react-router";
import { db } from "~/database/db.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import { error } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";
import {
  createBillingPortalSession,
  getOrCreateCustomerId,
} from "~/utils/stripe.server";

export async function action({ context, request }: ActionFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  try {
    await requirePermission({
      userId: authSession.userId,
      request,
      entity: PermissionEntity.subscription,
      action: PermissionAction.update,
    });

    const user = await db.user
      .findUniqueOrThrow({
        where: { id: authSession.userId },
        select: {
          email: true,
          firstName: true,
          lastName: true,
          displayName: true,
          customerId: true,
        },
      })
      .catch((cause) => {
        throw new ShelfError({
          cause,
          message:
            "Something went wrong fetching the user. Please try again or contact support.",
          additionalData: { userId },
          label: "Subscription",
        });
      });

    const customerId = await getOrCreateCustomerId({
      id: userId,
      ...user,
    });

    const { url } = await createBillingPortalSession({
      customerId,
    });

    // eslint-disable-next-line local-rules/no-unsafe-redirect -- why: Stripe's billing portal URL, returned by the Stripe API
    return redirect(url);
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(error(reason), { status: reason.status });
  }
}
