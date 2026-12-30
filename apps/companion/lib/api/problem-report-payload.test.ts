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
import { mock, test } from "node:test";
import { isUnconfirmedRequest } from "../request-outcome";
import { extractErrorDetails } from "./error-details";
import {
  readReportProblemAnswer,
  reportProblemBody,
  reportProblemResult,
  REPORT_SEND_DEADLINE_MS,
  reportProblemRequest,
  sendReportWithDeadline,
  withReportDeadline,
  type ReportProblemSendOptions,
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

test("a send with no answer by the deadline settles as unconfirmed and aborts the request", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let aborts = 0;
    const never = new Promise<{ data: unknown; error: string | null }>(
      () => {}
    );

    const pending = withReportDeadline(never, {
      onDeadline: () => {
        aborts += 1;
      },
    });
    mock.timers.tick(REPORT_SEND_DEADLINE_MS);
    const answer = await pending;

    assert.equal(aborts, 1);
    assert.deepEqual(answer, { data: null, error: null });
    assert.equal(isUnconfirmedRequest(reportProblemResult(answer)), true);
  } finally {
    mock.timers.reset();
  }
});

test("an answer before the deadline passes through, clears the timer and aborts nothing", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let aborts = 0;

    const answer = await withReportDeadline(
      Promise.resolve({ data: { emailed: true }, error: null }),
      {
        onDeadline: () => {
          aborts += 1;
        },
      }
    );
    // A timer left pending would fire here and call onDeadline.
    mock.timers.tick(REPORT_SEND_DEADLINE_MS * 2);

    assert.deepEqual(answer, { data: { emailed: true }, error: null });
    assert.equal(aborts, 0);
  } finally {
    mock.timers.reset();
  }
});

test("a report is sent as a POST of its body, never retried", () => {
  assert.deepEqual(reportProblemRequest("asset-zz", "The hinge is broken"), {
    method: "POST",
    body: JSON.stringify({
      assetId: "asset-zz",
      content: "The hinge is broken",
    }),
    retry: false,
  });
});

test("a report that gets no answer is sent with a signal aborted once the deadline passes", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let sent: ReportProblemSendOptions | undefined;
    const pending = sendReportWithDeadline(
      // why: stands in for apiFetch; never settles, so the deadline wins.
      (options) => {
        sent = options;
        return new Promise<{ data: unknown; error: string | null }>(() => {});
      },
      "asset-zz",
      "The hinge is broken"
    );

    assert.ok(sent?.signal instanceof AbortSignal);
    assert.equal(sent?.retry, false);
    mock.timers.tick(REPORT_SEND_DEADLINE_MS - 1);
    assert.equal(sent?.signal.aborted, false);

    mock.timers.tick(1);
    assert.equal(sent?.signal.aborted, true);
    assert.deepEqual(await pending, { data: null, error: null });
  } finally {
    mock.timers.reset();
  }
});

test("a report answered in time keeps its signal and returns the answer", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let sent: ReportProblemSendOptions | undefined;
    const answer = await sendReportWithDeadline(
      // why: stands in for apiFetch; answers at once, before the deadline.
      (options) => {
        sent = options;
        return Promise.resolve({ data: { emailed: true }, error: null });
      },
      "asset-zz",
      "The hinge is broken"
    );
    mock.timers.tick(REPORT_SEND_DEADLINE_MS * 2);

    assert.deepEqual(answer, { data: { emailed: true }, error: null });
    assert.ok(sent?.signal instanceof AbortSignal);
    assert.equal(sent?.signal.aborted, false);
  } finally {
    mock.timers.reset();
  }
});
