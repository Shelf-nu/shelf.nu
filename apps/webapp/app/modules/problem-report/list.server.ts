/**
 * Problem Report Reads
 *
 * The two places that show problem reports (called issues on screen): the
 * workspace's Issues page and the open reports on an asset's overview. Both
 * hand out report text, so every caller must hold `problemReport: read`
 * first. That grant is
 * narrower than `asset: read`: a member who may open an asset, or send a
 * report, may not be allowed to read reports.
 *
 * A report is open while `resolvedAt` is null.
 *
 * @see {@link file://./resolution.server.ts} - marking a report resolved
 * @see {@link file://./status-filter.ts} - the list's views
 * @see {@link file://../../routes/_layout+/issues._index.tsx}
 * @see {@link file://../../routes/_layout+/assets.$assetId.overview.tsx}
 */
import type { Prisma } from "@prisma/client";
import { db } from "~/database/db.server";
import { USER_NAME_SELECT } from "~/modules/user/fields";
import { updateCookieWithPerPage } from "~/utils/cookies.server";
import { ShelfError } from "~/utils/error";
import { getCurrentSearchParams } from "~/utils/http.server";
import { getParamsValues } from "~/utils/list";
import { parseProblemReportSearch } from "./search-terms";
import { parseProblemReportStatusFilter } from "./status-filter";

const label = "Assets";

/**
 * The most comma-separated search terms the list honours; further terms are
 * ignored. The same bound the command palette search uses.
 */
export const PROBLEM_REPORT_SEARCH_MAX_TERMS = 5;

/**
 * The highest page number the list reads as given; anything above it, or not
 * a whole number, opens page 1. Keeps the row offset a number the database
 * accepts whatever the URL says.
 */
export const PROBLEM_REPORT_MAX_PAGE = 100_000;

/** The most open reports the asset overview lists before linking to the rest. */
export const ASSET_OVERVIEW_OPEN_REPORTS_LIMIT = 5;

/**
 * What a report row carries to the browser. The reporter and resolver are
 * named through `USER_NAME_SELECT`; no email leaves the server. Photos are
 * listed by id, in the order the member attached them.
 */
export const PROBLEM_REPORT_LIST_SELECT = {
  id: true,
  content: true,
  createdAt: true,
  resolvedAt: true,
  asset: { select: { id: true, title: true, archivedAt: true } },
  reporter: {
    select: { id: true, profilePicture: true, ...USER_NAME_SELECT },
  },
  resolvedBy: { select: { id: true, ...USER_NAME_SELECT } },
  // Ids only: a photo is fetched through the route that checks the grant
  // again, and its storage path never leaves the server.
  photos: {
    select: { id: true },
    orderBy: [{ position: "asc" }, { id: "asc" }],
  },
} as const satisfies Prisma.ProblemReportSelect;

/** One report as the list and the asset overview render it. */
export type ProblemReportListItem = Prisma.ProblemReportGetPayload<{
  select: typeof PROBLEM_REPORT_LIST_SELECT;
}>;

/**
 * One page of a workspace's problem reports, newest first.
 *
 * The view comes from `?status=` (open by default), the search from `?s=`
 * (report text or asset name; comma-separated terms match any, up to
 * {@link PROBLEM_REPORT_SEARCH_MAX_TERMS} of them), the page from
 * `?page=` and the page size from `?per_page=` or the member's saved choice.
 * Reports on archived assets are listed too: a report stays open until
 * someone resolves it, whatever happened to the asset since. A page number
 * past the end answers with the last page.
 *
 * @param args.organizationId - The workspace whose reports to list
 * @param args.request - The request, for the search params and the cookie
 * @returns The page of reports with the paging numbers the list needs, and
 *   `cookie`: the member's list preferences with the page size they chose,
 *   for the route to send back so the choice is remembered
 * @throws {ShelfError} If the reports cannot be read
 */
export async function getPaginatedProblemReports({
  organizationId,
  request,
}: {
  organizationId: string;
  request: Request;
}) {
  try {
    const searchParams = getCurrentSearchParams(request);
    const {
      page: rawPage,
      perPageParam,
      search,
    } = getParamsValues(searchParams);
    const status = parseProblemReportStatusFilter(searchParams.get("status"));

    const cookie = await updateCookieWithPerPage(request, perPageParam);
    const { perPage } = cookie;
    const take = perPage >= 1 && perPage <= 100 ? perPage : 20;
    const requestedPage =
      Number.isSafeInteger(rawPage) &&
      rawPage >= 1 &&
      rawPage <= PROBLEM_REPORT_MAX_PAGE
        ? rawPage
        : 1;

    const where: Prisma.ProblemReportWhereInput = { organizationId };
    if (status === "open") where.resolvedAt = null;
    if (status === "resolved") where.resolvedAt = { not: null };

    // Capped: every term adds two conditions to the query, and the number of
    // commas in a URL is the member's to choose. A quoted term matches the
    // whole value; see `search-terms.ts`.
    const terms = parseProblemReportSearch(
      search,
      PROBLEM_REPORT_SEARCH_MAX_TERMS
    );
    if (terms.length > 0) {
      where.OR = terms.flatMap(({ text, exact }) => {
        const match = exact
          ? { equals: text, mode: "insensitive" as const }
          : { contains: text, mode: "insensitive" as const };
        return [{ content: match }, { asset: { title: match } }];
      });
    }

    const readPage = (page: number) =>
      db.problemReport.findMany({
        where,
        take,
        skip: (page - 1) * take,
        select: PROBLEM_REPORT_LIST_SELECT,
        // `id` breaks ties so two reports saved in the same millisecond keep
        // one order across pages.
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      });

    let page = requestedPage;
    let [reports, totalReports] = await Promise.all([
      readPage(page),
      db.problemReport.count({ where }),
    ]);
    const totalPages = Math.ceil(totalReports / take);

    // A page past the end shows the last page instead of an empty list.
    // Resolving the only report on the last page of the open view leaves the
    // member on exactly such a page while earlier pages still hold reports.
    if (reports.length === 0 && totalReports > 0 && page > totalPages) {
      page = totalPages;
      reports = await readPage(page);
    }

    return {
      reports,
      totalReports,
      page,
      perPage: take,
      totalPages,
      search,
      status,
      cookie,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while getting the issues.",
      additionalData: { organizationId },
      label,
    });
  }
}

/**
 * The open reports on one asset, newest first, for the asset overview.
 *
 * At most {@link ASSET_OVERVIEW_OPEN_REPORTS_LIMIT} rows come back; `total`
 * is how many are open in all, so the card can say when there are more.
 *
 * @param args.assetId - The asset, already read in this workspace
 * @param args.organizationId - The viewer's workspace
 * @returns The newest open reports and how many are open in all
 * @throws {ShelfError} If the reports cannot be read
 */
export async function getOpenProblemReportsForAsset({
  assetId,
  organizationId,
}: {
  assetId: string;
  organizationId: string;
}) {
  try {
    const where: Prisma.ProblemReportWhereInput = {
      assetId,
      organizationId,
      resolvedAt: null,
    };
    const [reports, total] = await Promise.all([
      db.problemReport.findMany({
        where,
        take: ASSET_OVERVIEW_OPEN_REPORTS_LIMIT,
        select: PROBLEM_REPORT_LIST_SELECT,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      }),
      db.problemReport.count({ where }),
    ]);

    return { reports, total };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while getting the asset's issues.",
      additionalData: { assetId, organizationId },
      label,
    });
  }
}
