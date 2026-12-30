/**
 * Receives what someone did with the question "What made you start on the free
 * plan?": it appeared, they answered, or they closed it. Writes only the
 * signed-in user's own row.
 *
 * @see {@link file://./../../components/layout/free-plan-question.tsx}
 * @see {@link file://./../../modules/free-plan-question/service.server.ts}
 */
import { type ActionFunctionArgs, data } from "react-router";
import { freePlanQuestionSchema } from "~/modules/free-plan-question/schema";
import { recordFreePlanQuestion } from "~/modules/free-plan-question/service.server";
import { makeShelfError } from "~/utils/error";
import { assertIsPost, error, parseData, payload } from "~/utils/http.server";

/**
 * Stores one report from the card.
 *
 * @returns `{ success: true }`, or the validation or server error
 */
export async function action({ context, request }: ActionFunctionArgs) {
  const { userId } = context.getSession();

  try {
    assertIsPost(request);
    const report = parseData(await request.formData(), freePlanQuestionSchema);
    await recordFreePlanQuestion({ userId, report });
    return data(payload({ success: true }));
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    // The card shows a failed answer itself, and the other reports fail
    // quietly, so no toast.
    return data(error(reason, false), { status: reason.status });
  }
}
