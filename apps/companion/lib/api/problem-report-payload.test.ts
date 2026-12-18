/**
 * The "Report an issue" request and answers, checked against the samples the
 * webapp's route test checks the route against
 * (`./contracts/problem-report.json`). The JSON is read as `unknown` and goes
 * through the same functions the API call uses, so a field renamed on either
 * side fails here.
 *
 * @see ./problem-report-payload.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isUnconfirmedReport } from "../problem-report";
import { extractErrorDetails } from "./error-details";
import {
  readReportProblemAnswer,
  reportProblemBody,
  reportProblemResult,
  withReportDeadline,
} from "./problem-report-payload";

/** The samples as parsed JSON, with no type claimed. */
function samples(): Record<string, unknown> {
  const parsed: unknown = JSON.parse(
    readFileSync(join(__dirname, "contracts", "problem-report.json"), "utf8")
  );
  assert.ok(typeof parsed === "object" && parsed !== null);
  return { ...parsed };
}

test("the body the app sends is the request sample", () => {
  assert.deepEqual(
    reportProblemBody("asset-1", "The battery does not charge."),
    samples().request
  );
});

test("both saved answers read back whole", () => {
  const all = samples();
  assert.deepEqual(readReportProblemAnswer(all.accepted), { emailed: true });
  assert.deepEqual(readReportProblemAnswer(all.acceptedWithoutEmail), {
    emailed: false,
  });
});

test("renaming emailed makes the answer unreadable", () => {
  assert.equal(readReportProblemAnswer({ emailedRenamed: true }), null);
  assert.equal(readReportProblemAnswer({ emailed: "true" }), null);
  assert.equal(readReportProblemAnswer(null), null);
  assert.equal(readReportProblemAnswer([{ emailed: true }]), null);
});

test("a saved answer passes through with its data", () => {
  assert.deepEqual(
    reportProblemResult({ data: samples().accepted, error: null }),
    { data: { emailed: true }, error: null, status: undefined }
  );
});

test("an answer the app cannot read is an error, never a saved report", () => {
  assert.deepEqual(
    reportProblemResult({ data: { emailedRenamed: true }, error: null }),
    {
      data: null,
      error: "The issue could not be reported. Try again.",
      status: undefined,
    }
  );
  // A request the app abandoned answers with neither data nor error.
  assert.deepEqual(reportProblemResult({ data: null, error: null }), {
    data: null,
    error: "The issue could not be reported. Try again.",
    status: undefined,
  });
});

test("a refusal is read by the app's error reader and keeps its message and status", () => {
  // The refusal envelope, read by the reader `apiFetch` uses for it.
  const details = extractErrorDetails(samples().refused);
  assert.deepEqual(details, {
    message: "You have reported 10 issues in the last hour. Try again later.",
  });
  assert.equal(
    extractErrorDetails({ error: { messageRenamed: "Try again later." } }),
    null
  );
  assert.deepEqual(
    reportProblemResult({
      data: null,
      error: details?.message ?? null,
      status: 429,
    }),
    {
      data: null,
      error: "You have reported 10 issues in the last hour. Try again later.",
      status: 429,
    }
  );
});

test("a send with no answer by the deadline settles as unconfirmed", async () => {
  const never = new Promise<{ data: unknown; error: string | null }>(() => {});

  const answer = await withReportDeadline(never, 5);

  assert.deepEqual(answer, { data: null, error: null });
  assert.equal(isUnconfirmedReport(reportProblemResult(answer)), true);
});

test("an answer before the deadline passes through", async () => {
  const answer = await withReportDeadline(
    Promise.resolve({ data: { emailed: true }, error: null }),
    1000
  );

  assert.deepEqual(answer, { data: { emailed: true }, error: null });
});
