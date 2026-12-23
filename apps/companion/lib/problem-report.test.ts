/**
 * Tests for the "Report an issue" form, its pre-send check, the entry on the
 * asset screen and the failure sentence.
 *
 * @see {@link file://./problem-report.ts}
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { reportProblemResult } from "./api/problem-report-payload";
import {
  EMPTY_REPORT_FORM,
  PROBLEM_REPORT_AUDIENCE,
  REPORT_SERVER_NEEDS_UPDATE,
  mayCloseReportSheet,
  problemReportTextError,
  reportFailureMessage,
  reportFormReducer,
  reportProblemEntry,
  shouldReloadAfterReport,
  startReportSend,
  type ReportFormState,
} from "./problem-report";
import { isUnconfirmedRequest } from "./request-outcome";

const editing = (text: string, error: string | null = null) =>
  ({ phase: "editing", text, error }) satisfies ReportFormState;
const sending = (text: string) =>
  ({ phase: "sending", text }) satisfies ReportFormState;
const sent = (emailed: boolean) =>
  ({ phase: "sent", emailed }) satisfies ReportFormState;

test("every opening starts empty, whatever the last opening left", () => {
  for (const state of [
    editing("Lens is cracked", "Describe the issue."),
    sent(true),
  ]) {
    assert.deepEqual(reportFormReducer(state, { type: "opened" }), {
      phase: "editing",
      text: "",
      error: null,
    });
  }
});

test("typing replaces the text and clears the shown error", () => {
  assert.deepEqual(
    reportFormReducer(
      editing("ab", "Describe the issue in at least 3 characters."),
      { type: "edited", text: "abc" }
    ),
    { phase: "editing", text: "abc", error: null }
  );
});

test("Send with text the server would refuse stays in editing with the reason", () => {
  assert.deepEqual(reportFormReducer(editing("  ab "), { type: "submitted" }), {
    phase: "editing",
    text: "  ab ",
    error: "Describe the issue in at least 3 characters.",
  });
  assert.deepEqual(
    reportFormReducer(EMPTY_REPORT_FORM, { type: "submitted" }),
    {
      phase: "editing",
      text: "",
      error: "Describe the issue in at least 3 characters.",
    }
  );
});

test("Send with valid text moves to sending with the text as typed", () => {
  assert.deepEqual(
    reportFormReducer(editing(" Lens is cracked "), { type: "submitted" }),
    { phase: "sending", text: " Lens is cracked " }
  );
});

test("a saved report moves to sent with the server's answer", () => {
  assert.deepEqual(
    reportFormReducer(sending("Lens is cracked"), {
      type: "accepted",
      emailed: false,
    }),
    { phase: "sent", emailed: false }
  );
});

test("a refused report goes back to editing with the text kept", () => {
  assert.deepEqual(
    reportFormReducer(sending("Lens is cracked"), {
      type: "refused",
      message: "You have reported 10 issues in the last hour. Try again later.",
    }),
    {
      phase: "editing",
      text: "Lens is cracked",
      error: "You have reported 10 issues in the last hour. Try again later.",
    }
  );
});

test("events that do not apply to the phase leave the form as it is", () => {
  const inFlight = sending("Lens is cracked");
  assert.equal(reportFormReducer(inFlight, { type: "submitted" }), inFlight);
  assert.equal(
    reportFormReducer(inFlight, { type: "edited", text: "x" }),
    inFlight
  );

  const done = sent(true);
  assert.equal(reportFormReducer(done, { type: "edited", text: "x" }), done);
  assert.equal(reportFormReducer(done, { type: "submitted" }), done);
  assert.equal(
    reportFormReducer(done, { type: "refused", message: "Late" }),
    done
  );

  // An answer that lands after the sheet reopened belongs to the old opening.
  const fresh = editing("");
  assert.equal(
    reportFormReducer(fresh, { type: "accepted", emailed: true }),
    fresh
  );
  assert.equal(
    reportFormReducer(fresh, { type: "refused", message: "Late" }),
    fresh
  );
});

test("the text check refuses what the server's schema refuses on length", () => {
  assert.equal(
    problemReportTextError("x".repeat(1001)),
    "Keep the description to 1,000 characters or fewer."
  );
  assert.equal(problemReportTextError("x".repeat(1000)), null);
  assert.equal(
    problemReportTextError("   ab   "),
    "Describe the issue in at least 3 characters."
  );
  assert.equal(
    problemReportTextError(""),
    "Describe the issue in at least 3 characters."
  );
  assert.equal(problemReportTextError(" abc "), null);
  // Over the maximum as typed, even when trimming would bring it under.
  assert.equal(
    problemReportTextError(`abc${" ".repeat(1000)}`),
    "Keep the description to 1,000 characters or fewer."
  );
});

test("the text check leaves Markdoc delimiters to the server", () => {
  assert.equal(problemReportTextError("{% %}"), null);
});

test("the audience is everyone the policy table emails about problem reports", () => {
  assert.equal(PROBLEM_REPORT_AUDIENCE, "owners, administrators and managers");
});

test("the entry is hidden where nobody would read the report", () => {
  const hidden = { kind: "hidden" };
  assert.deepEqual(
    reportProblemEntry({
      workspaceType: "PERSONAL",
      canReport: true,
      archivedReason: undefined,
    }),
    hidden
  );
  assert.deepEqual(
    reportProblemEntry({
      workspaceType: undefined,
      canReport: true,
      archivedReason: undefined,
    }),
    hidden
  );
  assert.deepEqual(
    reportProblemEntry({
      workspaceType: "TEAM",
      canReport: false,
      archivedReason: undefined,
    }),
    hidden
  );
});

test("the entry is off on an archived asset, with the reason", () => {
  assert.deepEqual(
    reportProblemEntry({
      workspaceType: "TEAM",
      canReport: true,
      archivedReason: "This asset is archived.",
    }),
    { kind: "disabled", reason: "This asset is archived." }
  );
});

test("the entry is on for a member with the grant in a team workspace", () => {
  assert.deepEqual(
    reportProblemEntry({
      workspaceType: "TEAM",
      canReport: true,
      archivedReason: undefined,
    }),
    { kind: "enabled" }
  );
});

test("a send with no readable answer never claims the report failed", () => {
  assert.equal(
    reportFailureMessage({
      error: "Request timed out. Check your connection.",
      canReadActivity: true,
    }),
    "Shelf did not confirm the report. Check your connection, then pull to refresh and look at the asset's activity before sending again."
  );
});

test("a member who cannot read activity is sent to an administrator", () => {
  assert.equal(
    reportFailureMessage({ error: null, canReadActivity: false }),
    "Shelf did not confirm the report. Check your connection, then ask a workspace administrator whether it arrived before sending again."
  );
});

test("a server or gateway error reads as unconfirmed, not refused", () => {
  assert.equal(
    reportFailureMessage({
      error: "Server error (504)",
      status: 504,
      canReadActivity: true,
    }),
    "Shelf did not confirm the report. Check your connection, then pull to refresh and look at the asset's activity before sending again."
  );
  assert.equal(
    reportFailureMessage({ error: "  ", status: 500, canReadActivity: false }),
    "Shelf did not confirm the report. Check your connection, then ask a workspace administrator whether it arrived before sending again."
  );
});

test("a refusal shows the server's message, or the fallback when it is blank", () => {
  assert.equal(
    reportFailureMessage({
      error: "You have reported 10 issues in the last hour. Try again later.",
      status: 429,
      canReadActivity: false,
    }),
    "You have reported 10 issues in the last hour. Try again later."
  );
  assert.equal(
    reportFailureMessage({ error: null, status: 400, canReadActivity: true }),
    "The issue could not be reported. Try again."
  );
});

test("only a send with no answer or a 5xx may have saved a report", () => {
  assert.equal(isUnconfirmedRequest({}), true);
  assert.equal(isUnconfirmedRequest({ status: 500 }), true);
  assert.equal(isUnconfirmedRequest({ status: 504 }), true);
  assert.equal(isUnconfirmedRequest({ status: 400 }), false);
  assert.equal(isUnconfirmedRequest({ status: 403 }), false);
  assert.equal(isUnconfirmedRequest({ status: 429 }), false);
});

test("a send that never left the phone shows its own reason, not unconfirmed", () => {
  // What apiFetch returns when the session fails its checks before the
  // request: no status, and the request was never made.
  const preflight = reportProblemResult({
    data: null,
    error: "Session expired. Please sign in again.",
    notSent: true,
  });

  assert.equal(isUnconfirmedRequest(preflight), false);
  assert.equal(
    reportFailureMessage({ ...preflight, canReadActivity: true }),
    "Session expired. Please sign in again."
  );
});

test("a timeout, offline, an unreadable 2xx and a 5xx stay unconfirmed", () => {
  const answers = [
    { data: null, error: "Request timed out. Check your connection." },
    { data: null, error: "Network error. Check your connection." },
    { data: { emailedRenamed: true }, error: null },
    { data: null, error: "Server error (502)", status: 502 },
  ];

  for (const answer of answers) {
    assert.equal(isUnconfirmedRequest(reportProblemResult(answer)), true);
  }
});

test("a server without the report route asks for an update", () => {
  const missing = reportProblemResult({
    data: null,
    error: "Server error (404)",
    status: 404,
  });
  const notAllowed = reportProblemResult({
    data: null,
    error: "Request failed (405)",
    status: 405,
  });

  assert.equal(
    reportFailureMessage({ ...missing, canReadActivity: true }),
    REPORT_SERVER_NEEDS_UPDATE
  );
  assert.equal(
    reportFailureMessage({ ...notAllowed, canReadActivity: false }),
    REPORT_SERVER_NEEDS_UPDATE
  );
});

test("the route's own 404 keeps its message", () => {
  const refused = reportProblemResult({
    data: null,
    error: "Asset not found",
    status: 404,
    errorDetails: { message: "Asset not found" },
  });

  assert.equal(
    reportFailureMessage({ ...refused, canReadActivity: true }),
    "Asset not found"
  );
});

test("the sheet closes in every phase but sending", () => {
  assert.equal(mayCloseReportSheet(editing("Broken hinge")), true);
  assert.equal(mayCloseReportSheet(sent(true)), true);
  assert.equal(mayCloseReportSheet(sending("Broken hinge")), false);
});

test("Send is ignored while a send is on its way, even before the form re-renders", () => {
  assert.deepEqual(startReportSend(editing("The hinge is broken"), true), {
    kind: "ignored",
  });
});

test("Send moves valid text to sending and holds text the server would refuse", () => {
  assert.deepEqual(startReportSend(editing("The hinge is broken"), false), {
    kind: "send",
    form: sending("The hinge is broken"),
    text: "The hinge is broken",
  });

  const held = startReportSend(editing("x"), false);
  assert.equal(held.kind, "held");
  assert.equal(held.kind === "held" && held.form.phase, "editing");
});

test("the screen reloads only after a send that may have saved a report", () => {
  // Saved: the screen reloads on success itself.
  assert.equal(shouldReloadAfterReport({ data: { emailed: true } }), false);
  // Unconfirmed: no answer.
  assert.equal(shouldReloadAfterReport({ data: null }), true);
  // Never left the phone.
  assert.equal(shouldReloadAfterReport({ data: null, notSent: true }), false);
  // Refused.
  assert.equal(shouldReloadAfterReport({ data: null, status: 429 }), false);
});
