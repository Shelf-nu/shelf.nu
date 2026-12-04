/**
 * Issues (workspace list of problem reports).
 *
 * Every problem report in the workspace, open ones by default, with "Mark
 * resolved" and "Reopen". The loader needs `problemReport: read` and the
 * action `problemReport: update`: the roles that are emailed about a report.
 * Members without those grants get a 403 from both, so the report text never
 * reaches them from here.
 *
 * The action also serves the same buttons on the asset overview.
 *
 * @see {@link file://../../modules/problem-report/list.server.ts}
 * @see {@link file://../../modules/problem-report/resolution.server.ts}
 * @see {@link file://../../components/problem-report/reports-table.tsx}
 * @see {@link file://../../components/assets/asset-problem-reports-card.tsx}
 */
import { data } from "react-router";
import type {
  ActionFunctionArgs,
  LoaderFunctionArgs,
  MetaFunction,
} from "react-router";
import Header from "~/components/layout/header";
import type { HeaderData } from "~/components/layout/header/types";
import { ProblemReportsTable } from "~/components/problem-report/reports-table";
import { ProblemReportStatusFormSchema } from "~/components/problem-report/status";
import { getPaginatedProblemReports } from "~/modules/problem-report/list.server";
import { changeProblemReportStatus } from "~/modules/problem-report/resolution.server";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { setCookie, userPrefs } from "~/utils/cookies.server";
import { makeShelfError } from "~/utils/error";
import { error, parseData, payload } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";

/**
 * One page of the workspace's problem reports, in the shape `List` expects.
 *
 * @throws A 403 response for a member without `problemReport: read`
 */
export async function loader({ context, request }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  try {
    const { organizationId } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.problemReport,
      action: PermissionAction.read,
    });

    const {
      reports,
      totalReports,
      page,
      perPage,
      totalPages,
      search,
      status,
      cookie,
    } = await getPaginatedProblemReports({ organizationId, request });

    const header: HeaderData = { title: "Issues" };

    return data(
      payload({
        header,
        modelName: { singular: "issue", plural: "issues" },
        items: reports,
        totalItems: totalReports,
        page,
        perPage,
        totalPages,
        search,
        status,
        searchFieldLabel: "Search issues",
        searchFieldTooltip: {
          title: "Search issues",
          text: 'Search by the issue text or the asset name. Separate your keywords by a comma(,) to search with OR condition, up to 5 keywords. Put a keyword in double quotes, like "Lens", to find only an exact match.',
        },
      }),
      // Sends the page size back so the member's choice is remembered.
      { headers: [setCookie(await userPrefs.serialize(cookie))] }
    );
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    throw data(error(reason), { status: reason.status });
  }
}

/**
 * Marks a report resolved or reopens it.
 *
 * @returns `{ changed }`: false when the report was already in the requested
 *   state, which is a success, not a refusal. Or the refusal with its status.
 */
export async function action({ context, request }: ActionFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  try {
    const { organizationId } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.problemReport,
      action: PermissionAction.update,
    });

    const { reportId, intent } = parseData(
      await request.formData(),
      ProblemReportStatusFormSchema,
      { additionalData: { userId }, shouldBeCaptured: false }
    );

    const { changed } = await changeProblemReportStatus({
      reportId,
      organizationId,
      userId,
      change: intent,
    });

    return payload({ changed });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(error(reason), { status: reason.status });
  }
}

/** The page title. */
export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: appendToMetaTitle(data?.header.title) },
];

/** The page: its header and the list. */
export default function ProblemReports() {
  return (
    <>
      <Header
        subHeading={
          <>
            Issues members reported on assets with{" "}
            <b>{"Actions > Report an issue"}</b>. Mark an issue resolved once it
            is dealt with.
          </>
        }
      />
      <ProblemReportsTable />
    </>
  );
}
