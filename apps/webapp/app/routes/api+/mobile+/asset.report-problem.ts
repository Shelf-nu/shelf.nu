/**
 * POST /api/mobile/asset/report-problem
 *
 * The mobile twin of the web "Report an issue" action. Same grant
 * (`problemReport: create`), same text rule and same service, so the phone
 * accepts and refuses exactly what the web does.
 *
 * Two request shapes, one answer:
 *
 * - JSON, a report without photos: body `{ assetId: string, content: string }`.
 * - `multipart/form-data`, a report with photos: `assetId` in the query
 *   string, the text in a `content` field and each photo in a `photo` file
 *   field. The asset is in the query so the member is admitted (grant, asset,
 *   hourly limit) before any of the body is read; photos are stored only
 *   after that, and removed again when the report is then refused.
 *
 * Returns: `{ emailed: boolean }`, whether the email went to anyone, or
 * `{ error: { message } }` with the refusal's status.
 *
 * @see {@link file://../../../modules/problem-report/photos.server.ts}
 * @see {@link file://../../../modules/problem-report/service.server.ts}
 * @see {@link file://../../_layout+/assets.$assetId.report-problem.tsx}
 */
import { data, type ActionFunctionArgs } from "react-router";
import { z } from "zod";
import {
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { parseMobileBody } from "~/modules/api/mobile-body.server";
import { withProblemReportUpload } from "~/modules/problem-report/photos.server";
import { problemReportContentSchema } from "~/modules/problem-report/schema";
import {
  admitProblemReport,
  reportAssetProblem,
  saveProblemReport,
} from "~/modules/problem-report/service.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { enforceUserRateLimit } from "~/utils/rate-limit.server";

/**
 * Saves a problem report sent from the phone and emails the workspace's
 * problem-report audience. See the file header for the body and the answer.
 */
export async function action({ request }: ActionFunctionArgs) {
  // Known once the caller is authenticated, so a refusal's log names them.
  let userId: string | undefined;
  try {
    const { user } = await requireMobileAuth(request);
    userId = user.id;
    await enforceUserRateLimit(user.id, "write");
    const organizationId = await requireOrganizationAccess(request, user.id);

    await requireMobilePermission({
      userId: user.id,
      organizationId,
      entity: PermissionEntity.problemReport,
      action: PermissionAction.create,
    });

    // Only whether anyone was emailed is answered: how many would tell a
    // member without access to the team list how many people run the
    // workspace.
    if (isMultipart(request)) {
      const assetId = readField(
        z.string().min(1, "Missing assetId query parameter"),
        new URL(request.url).searchParams.get("assetId") ?? ""
      );
      const admission = await admitProblemReport({
        assetId,
        organizationId,
        userId: user.id,
      });
      const { emailed } = await withProblemReportUpload(
        {
          request,
          organizationId,
          read: (fields) =>
            readField(
              problemReportContentSchema,
              fields.get("content") ?? undefined
            ),
        },
        ({ input: content, photos }) =>
          saveProblemReport({ admission, content, photos })
      );

      return data({ emailed });
    }

    const { assetId, content } = await parseMobileBody(
      z.object({
        assetId: z.string().min(1),
        content: problemReportContentSchema,
      }),
      request,
      "Assets"
    );

    const { emailed } = await reportAssetProblem({
      assetId,
      organizationId,
      userId: user.id,
      content,
    });

    return data({ emailed });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}

/** Whether the request carries a multipart form (a report with photos). */
function isMultipart(request: Request) {
  return (request.headers.get("content-type") ?? "")
    .toLowerCase()
    .startsWith("multipart/form-data");
}

/**
 * Validates one value of the multipart request, answering a violation the way
 * `parseMobileBody` answers one in a JSON body.
 *
 * @param schema - The rule for the value
 * @param value - The value as sent
 * @returns The validated value
 * @throws {ShelfError} 400 (not captured) with the rule's first message
 */
function readField<Schema extends z.ZodTypeAny>(
  schema: Schema,
  value: unknown
): z.infer<Schema> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new ShelfError({
    cause: parsed.error,
    message: parsed.error.issues[0]?.message ?? "Invalid request body.",
    label: "Assets",
    status: 400,
    shouldBeCaptured: false,
  });
}
