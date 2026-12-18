/**
 * The body and the answer of `POST /api/mobile/asset/report-problem`.
 *
 * `apiFetch` only casts a response body to a type. These functions build the
 * body the route parses and read its answer field by field, so an answer of
 * another shape (a newer or older server, an error page behind a proxy) is an
 * error and never a confirmation. `reportProblem` in `./asset-mutations.ts`
 * sends through them, and the contract test feeds them the samples the
 * webapp's route test checks the route against (`./contracts/problem-report.json`).
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it.
 *
 * @see {@link file://./problem-report-payload.test.ts}
 * @see {@link file://../../../webapp/app/routes/api+/mobile+/asset.report-problem.ts}
 */
import { PROBLEM_REPORT_MESSAGES } from "@shelf/labels";

import type { ReportProblemResponse } from "./types";

/** What the report call answers, in the shape `apiFetch` returns. */
export type ReportProblemResult = {
  data: ReportProblemResponse | null;
  error: string | null;
  /**
   * The HTTP status of a refusal. Absent when no answer arrived (offline, a
   * timeout) and on a 2xx answer, whose status `apiFetch` does not pass on.
   */
  status?: number;
  /** True when no request was made: the session failed its checks first. */
  notSent?: boolean;
  /**
   * True when the server answered 404 or 405 without the route's own error
   * body: a server too old to have the report route.
   */
  serverLacksRoute?: boolean;
};

/**
 * The request body for one report.
 *
 * @param assetId - The asset the report is about
 * @param content - The text as the member typed it; the server trims it
 * @returns The body, before `JSON.stringify`
 */
export function reportProblemBody(
  assetId: string,
  content: string
): { assetId: string; content: string } {
  return { assetId, content };
}

/**
 * Reads the route's success body.
 *
 * @param value - The parsed JSON body
 * @returns The answer, or null unless `emailed` is a boolean
 */
export function readReportProblemAnswer(
  value: unknown
): ReportProblemResponse | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const { emailed } = value as Record<string, unknown>;
  return typeof emailed === "boolean" ? { emailed } : null;
}

/**
 * Turns `apiFetch`'s answer into the report call's result. A body the reader
 * refuses becomes an error: the sheet must never say a report was saved on an
 * answer it could not read.
 *
 * @param answer - What `apiFetch` returned
 * @returns The typed answer, or an error with the answer's status, marked
 *   `notSent` when no request was made and `serverLacksRoute` when the server
 *   has no report route
 */
export function reportProblemResult(answer: {
  data: unknown;
  error: string | null;
  status?: number;
  errorDetails?: unknown;
  notSent?: boolean;
}): ReportProblemResult {
  if (answer.notSent) {
    return {
      data: null,
      error: answer.error ?? PROBLEM_REPORT_MESSAGES.FAILED,
      notSent: true,
    };
  }
  if (answer.error !== null) {
    // The route answers its own refusals, a 404 for an asset the member
    // cannot open included, with an error body. A 404 or 405 without one
    // comes from a server that does not have the route.
    const serverLacksRoute =
      (answer.status === 404 || answer.status === 405) && !answer.errorDetails;
    return {
      data: null,
      error: answer.error,
      status: answer.status,
      ...(serverLacksRoute ? { serverLacksRoute: true } : {}),
    };
  }
  const data = readReportProblemAnswer(answer.data);
  return data
    ? { data, error: null, status: answer.status }
    : {
        data: null,
        error: PROBLEM_REPORT_MESSAGES.FAILED,
        status: answer.status,
      };
}

/**
 * How long the sheet waits for a report's answer, session check included.
 * `apiFetch` times the request out after 20 s, but only once the session is
 * read; a session read that stalls would otherwise hold the sheet in its
 * sending state, where it cannot be closed.
 */
export const REPORT_SEND_DEADLINE_MS = 30_000;

/**
 * Settles with `answer` when it arrives before the deadline, else with no
 * answer at all, which reads as an unconfirmed send: the request may still go
 * out and save the report.
 *
 * @param answer - What `apiFetch` will return
 * @param deadlineMs - How long to wait
 * @returns The answer, or `{ data: null, error: null }` once the deadline passes
 */
export function withReportDeadline<
  T extends { data: unknown; error: string | null },
>(
  answer: Promise<T>,
  deadlineMs: number = REPORT_SEND_DEADLINE_MS
): Promise<T | { data: null; error: null }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<{ data: null; error: null }>((resolve) => {
    timer = setTimeout(() => resolve({ data: null, error: null }), deadlineMs);
  });
  return Promise.race([answer, deadline]).finally(() => clearTimeout(timer));
}
