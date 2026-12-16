/**
 * The requests and the answer of `POST /api/mobile/asset/report-problem`.
 *
 * A report without photos is JSON (`{ assetId, content }`); a report with
 * photos is `multipart/form-data`, with `assetId` in the query, the text in a
 * `content` field and one file part per photo under `photo`.
 *
 * `apiFetch` and `apiUpload` only cast a response body to a type. These
 * functions build the requests the route parses and read its answer field by
 * field, so an answer of another shape (a newer or older server, an error
 * page behind a proxy) is an error and never a confirmation. `reportProblem`
 * in `./asset-mutations.ts` sends through them, and the contract test feeds
 * them the samples the webapp's route test checks the route against
 * (`./contracts/problem-report.json`).
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it.
 *
 * @see {@link file://./problem-report-payload.test.ts}
 * @see {@link file://../../../webapp/app/routes/api+/mobile+/asset.report-problem.ts}
 */
import { PROBLEM_REPORT_MESSAGES } from "@shelf/labels";

import type { ReportPhoto } from "../problem-report";
import type { ReportProblemResponse } from "./types";

/** What the report call answers, in the shape `apiFetch` returns. */
export type ReportProblemResult = {
  data: ReportProblemResponse | null;
  error: string | null;
  /**
   * The HTTP status of a refusal. Absent when no answer arrived (offline, a
   * timeout) and on a 2xx answer, whose status the transport does not pass
   * on.
   */
  status?: number;
};

/**
 * The request body for one report without photos.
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
 * The path of a report with photos. The asset travels in the query so the
 * server can admit the member before it reads any photo.
 *
 * @param orgId - The active workspace
 * @param assetId - The asset the report is about
 * @returns The path with its query, every value percent-encoded
 */
export function reportProblemUploadPath(
  orgId: string,
  assetId: string
): string {
  return `/api/mobile/asset/report-problem?${new URLSearchParams({
    orgId,
    assetId,
  })}`;
}

/**
 * Fills the multipart body of a report with photos: `content` first, then
 * each photo as a file part under `photo`, in the order they were attached.
 *
 * @param formData - The body to fill
 * @param content - The text as the member typed it; the server trims it
 * @param photos - The photos, at most `PROBLEM_REPORT_MAX_PHOTOS`
 */
export function appendReportProblemUpload(
  formData: Pick<FormData, "append">,
  content: string,
  photos: readonly ReportPhoto[]
): void {
  formData.append("content", content);
  photos.forEach(({ uri, mimeType }, index) => {
    // React Native's FormData takes an object with uri/type/name as a file.
    // The name is what makes the part a file to the server, which then
    // ignores it.
    formData.append("photo", {
      uri,
      type: mimeType,
      name: `report-photo-${index + 1}.${
        mimeType === "image/png" ? "png" : "jpg"
      }`,
    } as unknown as Blob);
  });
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
 * Turns the transport's answer (`apiFetch` for JSON, `apiUpload` for a report
 * with photos) into the report call's result. A body the reader refuses
 * becomes an error: the sheet must never say a report was saved on an answer
 * it could not read.
 *
 * @param answer - What `apiFetch` or `apiUpload` returned
 * @returns The typed answer, or an error with the answer's status
 */
export function reportProblemResult(answer: {
  data: unknown;
  error: string | null;
  status?: number;
}): ReportProblemResult {
  if (answer.error !== null) {
    return { data: null, error: answer.error, status: answer.status };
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
