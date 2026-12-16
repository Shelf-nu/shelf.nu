/**
 * Report an issue with an asset (web).
 *
 * The action behind the "Report an issue" dialog in the asset page's Actions
 * menu. Every role holds `problemReport: create`; the asset rules (the member
 * can open it, it is not archived) and the email live in the shared service,
 * which the mobile route calls too.
 *
 * The form is multipart and may carry photos under `photo`. The member is
 * admitted first (grant, asset, hourly limit); only then is the body read and
 * are the photos stored, and they are removed again when the report is
 * refused after that.
 *
 * @see {@link file://../../modules/problem-report/service.server.ts}
 * @see {@link file://../../modules/problem-report/photos.server.ts}
 * @see {@link file://../../components/assets/report-problem-dialog.tsx}
 * @see {@link file://../api+/mobile+/asset.report-problem.ts}
 * @see {@link file://../../../test/routes-tests/api+/mobile+/asset.report-problem.test.ts}
 *   tests this action side by side with the mobile route
 */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { data, redirect } from "react-router";
import { z } from "zod";
import { withProblemReportUpload } from "~/modules/problem-report/photos.server";
import { ProblemReportFormSchema } from "~/modules/problem-report/schema";
import {
  admitProblemReport,
  saveProblemReport,
} from "~/modules/problem-report/service.server";
import { makeShelfError } from "~/utils/error";
import { error, getParams, parseData, payload } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { enforceUserRateLimit } from "~/utils/rate-limit.server";
import { requirePermission } from "~/utils/roles.server";

/** There is no page here: the dialog lives on the asset page. */
export function loader({ params }: LoaderFunctionArgs) {
  const { assetId } = getParams(params, z.object({ assetId: z.string() }));

  return redirect(`/assets/${assetId}`);
}

/**
 * Saves the report on the asset and emails the people who run the workspace.
 *
 * @returns `{ emailed }` on success (whether anyone was emailed, never how
 *   many: that would tell a member without access to the team list how many
 *   people run the workspace), or the refusal with its status
 */
export async function action({ context, request, params }: ActionFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;
  const { assetId } = getParams(params, z.object({ assetId: z.string() }), {
    additionalData: { userId },
  });

  try {
    // The per-member write limit the mobile routes apply, before any database
    // work. It is one budget across web and phone, on purpose: a member who
    // has just made 60 phone writes in a minute waits up to a minute to report.
    await enforceUserRateLimit(userId, "write");

    const { organizationId, userOrganizations } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.problemReport,
      action: PermissionAction.create,
    });

    // Before the body is read: nothing is stored for a member who is refused.
    const admission = await admitProblemReport({
      assetId,
      organizationId,
      userId,
      userOrganizations,
      request,
    });

    const { emailed } = await withProblemReportUpload(
      {
        request,
        organizationId,
        read: (fields) =>
          parseData(fields, ProblemReportFormSchema, {
            additionalData: { userId, assetId },
            shouldBeCaptured: false,
          }),
      },
      ({ input, photos }) =>
        saveProblemReport({ admission, content: input.content, photos })
    );

    return payload({ emailed });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, assetId });
    return data(error(reason), { status: reason.status });
  }
}
