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
 * answer at all, which reads as an unconfirmed send. When the deadline wins,
 * `onDeadline` runs so the caller can abort the request: a call still waiting
 * on its session read must not post a report the sheet already gave up on.
 * The timer is cleared once the answer arrives.
 *
 * @param answer - What `apiFetch` will return
 * @param options.deadlineMs - How long to wait; defaults to
 *   {@link REPORT_SEND_DEADLINE_MS}
 * @param options.onDeadline - Runs once if the deadline passes first
 * @returns The answer, or `{ data: null, error: null }` once the deadline passes
 */
export function withReportDeadline<
  T extends { data: unknown; error: string | null },
>(
  answer: Promise<T>,
  {
    deadlineMs = REPORT_SEND_DEADLINE_MS,
    onDeadline,
  }: { deadlineMs?: number; onDeadline?: () => void } = {}
): Promise<T | { data: null; error: null }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<{ data: null; error: null }>((resolve) => {
    timer = setTimeout(() => {
      onDeadline?.();
      resolve({ data: null, error: null });
    }, deadlineMs);
  });
  return Promise.race([answer, deadline]).finally(() => clearTimeout(timer));
}

/**
 * The request options of one report: a POST of {@link reportProblemBody},
 * never retried, because each call saves a report and emails people, so a
 * request that timed out after the server had written it would leave two.
 *
 * @param assetId - The asset the report is about
 * @param content - The text as typed
 * @returns The options for `apiFetch`, without the abort signal
 */
export function reportProblemRequest(
  assetId: string,
  content: string
): { method: "POST"; body: string; retry: false } {
  return {
    method: "POST",
    body: JSON.stringify(reportProblemBody(assetId, content)),
    retry: false,
  };
}

/** The options one report request is sent with: the POST and its signal. */
export type ReportProblemSendOptions = ReturnType<
  typeof reportProblemRequest
> & {
  signal: AbortSignal;
};

/**
 * Sends one report with its deadline: the request gets an abort signal, and
 * when the deadline passes first the signal is aborted, so a call still
 * waiting on its session read can never post a report the sheet already
 * showed as unconfirmed.
 *
 * Takes the fetch function as an argument (`apiFetch` in the app) so the
 * wiring is tested without the network.
 *
 * @param fetchReport - Sends the request with the given options
 * @param assetId - The asset the report is about
 * @param content - The text as typed
 * @param deadlineMs - How long to wait; defaults to {@link REPORT_SEND_DEADLINE_MS}
 * @returns The answer, or `{ data: null, error: null }` once the deadline passes
 */
export function sendReportWithDeadline<
  T extends { data: unknown; error: string | null },
>(
  fetchReport: (options: ReportProblemSendOptions) => Promise<T>,
  assetId: string,
  content: string,
  deadlineMs: number = REPORT_SEND_DEADLINE_MS
): Promise<T | { data: null; error: null }> {
  const controller = new AbortController();
  return withReportDeadline(
    fetchReport({
      ...reportProblemRequest(assetId, content),
      signal: controller.signal,
    }),
    { deadlineMs, onDeadline: () => controller.abort() }
  );
}
