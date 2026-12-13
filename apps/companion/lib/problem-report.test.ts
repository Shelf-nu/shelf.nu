/**
 * Tests for the "Report an issue" form, its pre-send check, the entry on the
 * asset screen and the failure sentence.
 *
 * @see {@link file://./problem-report.ts}
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canAddReportPhoto,
  EMPTY_REPORT_FORM,
  PROBLEM_REPORT_AUDIENCE,
  problemReportTextError,
  canSendReportPhotoUnconverted,
  readReportPhoto,
  reportFailureMessage,
  reportFormReducer,
  reportPhotoResize,
  reportProblemEntry,
  type ReportFormState,
  type ReportPhoto,
} from "./problem-report";

const photo = (n: number): ReportPhoto => ({
  uri: `file:///report-photo-${n}.jpg`,
  mimeType: "image/jpeg",
});
const editing = (
  text: string,
  error: string | null = null,
  photos: ReportPhoto[] = []
) => ({ phase: "editing", text, photos, error }) satisfies ReportFormState;
const sending = (text: string, photos: ReportPhoto[] = []) =>
  ({ phase: "sending", text, photos }) satisfies ReportFormState;
const sent = (emailed: boolean) =>
  ({ phase: "sent", emailed }) satisfies ReportFormState;

test("every opening starts empty, whatever the last opening left", () => {
  for (const state of [
    editing("Lens is cracked", "Describe the issue.", [photo(1), photo(2)]),
    sent(true),
  ]) {
    assert.deepEqual(reportFormReducer(state, { type: "opened" }), {
      phase: "editing",
      text: "",
      photos: [],
      error: null,
    });
  }
});

test("typing replaces the text, keeps the photos and clears the shown error", () => {
  assert.deepEqual(
    reportFormReducer(
      editing("ab", "Describe the issue in at least 3 characters.", [photo(1)]),
      { type: "edited", text: "abc" }
    ),
    {
      phase: "editing",
      text: "abc",
      photos: [{ uri: "file:///report-photo-1.jpg", mimeType: "image/jpeg" }],
      error: null,
    }
  );
});

test("an attached photo joins the end of the list and clears the shown error", () => {
  assert.deepEqual(
    reportFormReducer(
      editing("Lens is cracked", "Attach at most 3 photos.", [photo(1)]),
      { type: "photoAdded", photo: photo(2) }
    ),
    {
      phase: "editing",
      text: "Lens is cracked",
      photos: [
        { uri: "file:///report-photo-1.jpg", mimeType: "image/jpeg" },
        { uri: "file:///report-photo-2.jpg", mimeType: "image/jpeg" },
      ],
      error: null,
    }
  );
});

test("a fourth photo is refused and the form stays as it is", () => {
  const full = editing("Lens is cracked", null, [photo(1), photo(2), photo(3)]);
  assert.equal(
    reportFormReducer(full, { type: "photoAdded", photo: photo(4) }),
    full
  );
});

test("photos can be added until the cap, and only while editing", () => {
  assert.equal(canAddReportPhoto(EMPTY_REPORT_FORM), true);
  assert.equal(
    canAddReportPhoto(editing("", null, [photo(1), photo(2)])),
    true
  );
  assert.equal(
    canAddReportPhoto(editing("", null, [photo(1), photo(2), photo(3)])),
    false
  );
  assert.equal(canAddReportPhoto(sending("Lens is cracked")), false);
  assert.equal(canAddReportPhoto(sent(true)), false);
});

test("removing a photo drops only that photo and clears the shown error", () => {
  assert.deepEqual(
    reportFormReducer(
      editing("Lens is cracked", "Each photo must be 4 MB or smaller.", [
        photo(1),
        photo(2),
        photo(3),
      ]),
      { type: "photoRemoved", uri: "file:///report-photo-2.jpg" }
    ),
    {
      phase: "editing",
      text: "Lens is cracked",
      photos: [
        { uri: "file:///report-photo-1.jpg", mimeType: "image/jpeg" },
        { uri: "file:///report-photo-3.jpg", mimeType: "image/jpeg" },
      ],
      error: null,
    }
  );
});

test("a second tap on a remove button removes nothing more", () => {
  const once = reportFormReducer(
    editing("Lens is cracked", null, [photo(1), photo(2)]),
    { type: "photoRemoved", uri: "file:///report-photo-1.jpg" }
  );
  assert.equal(
    reportFormReducer(once, {
      type: "photoRemoved",
      uri: "file:///report-photo-1.jpg",
    }),
    once
  );
  assert.deepEqual(once, {
    phase: "editing",
    text: "Lens is cracked",
    photos: [{ uri: "file:///report-photo-2.jpg", mimeType: "image/jpeg" }],
    error: null,
  });
});

test("Send with text the server would refuse stays in editing with the reason and the photos", () => {
  assert.deepEqual(
    reportFormReducer(editing("  ab ", null, [photo(1)]), {
      type: "submitted",
    }),
    {
      phase: "editing",
      text: "  ab ",
      photos: [{ uri: "file:///report-photo-1.jpg", mimeType: "image/jpeg" }],
      error: "Describe the issue in at least 3 characters.",
    }
  );
  assert.deepEqual(
    reportFormReducer(EMPTY_REPORT_FORM, { type: "submitted" }),
    {
      phase: "editing",
      text: "",
      photos: [],
      error: "Describe the issue in at least 3 characters.",
    }
  );
});

test("Send with valid text moves to sending with the text as typed and the photos", () => {
  assert.deepEqual(
    reportFormReducer(
      editing(" Lens is cracked ", null, [photo(1), photo(2)]),
      {
        type: "submitted",
      }
    ),
    {
      phase: "sending",
      text: " Lens is cracked ",
      photos: [
        { uri: "file:///report-photo-1.jpg", mimeType: "image/jpeg" },
        { uri: "file:///report-photo-2.jpg", mimeType: "image/jpeg" },
      ],
    }
  );
});

test("a saved report moves to sent with the server's answer", () => {
  assert.deepEqual(
    reportFormReducer(sending("Lens is cracked", [photo(1)]), {
      type: "accepted",
      emailed: false,
    }),
    { phase: "sent", emailed: false }
  );
});

test("a refused report goes back to editing with the text and photos kept", () => {
  assert.deepEqual(
    reportFormReducer(sending("Lens is cracked", [photo(1), photo(2)]), {
      type: "refused",
      message: "Each photo must be 4 MB or smaller.",
    }),
    {
      phase: "editing",
      text: "Lens is cracked",
      photos: [
        { uri: "file:///report-photo-1.jpg", mimeType: "image/jpeg" },
        { uri: "file:///report-photo-2.jpg", mimeType: "image/jpeg" },
      ],
      error: "Each photo must be 4 MB or smaller.",
    }
  );
});

test("events that do not apply to the phase leave the form as it is", () => {
  const inFlight = sending("Lens is cracked", [photo(1)]);
  assert.equal(reportFormReducer(inFlight, { type: "submitted" }), inFlight);
  assert.equal(
    reportFormReducer(inFlight, { type: "edited", text: "x" }),
    inFlight
  );
  assert.equal(
    reportFormReducer(inFlight, { type: "photoAdded", photo: photo(2) }),
    inFlight
  );
  assert.equal(
    reportFormReducer(inFlight, {
      type: "photoRemoved",
      uri: "file:///report-photo-1.jpg",
    }),
    inFlight
  );

  const done = sent(true);
  assert.equal(reportFormReducer(done, { type: "edited", text: "x" }), done);
  assert.equal(
    reportFormReducer(done, { type: "photoAdded", photo: photo(1) }),
    done
  );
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

test("a picked file over the server's 4 MB is refused with the server's sentence", () => {
  assert.deepEqual(
    readReportPhoto({
      uri: "file:///big.jpg",
      mimeType: "image/jpeg",
      fileSize: 4 * 1024 * 1024 + 1,
    }),
    { refusal: "Each photo must be 4 MB or smaller." }
  );
});

test("a picked file at the limit, or of unknown size, becomes a photo", () => {
  assert.deepEqual(
    readReportPhoto({
      uri: "file:///edge.png",
      mimeType: "image/png",
      fileSize: 4 * 1024 * 1024,
    }),
    { photo: { uri: "file:///edge.png", mimeType: "image/png" } }
  );
  assert.deepEqual(
    readReportPhoto({ uri: "file:///copy.jpg", mimeType: "image/jpeg" }),
    { photo: { uri: "file:///copy.jpg", mimeType: "image/jpeg" } }
  );
});

test("a picked file without a type is sent as a JPEG", () => {
  assert.deepEqual(
    readReportPhoto({ uri: "file:///p.jpg", mimeType: null, fileSize: 10 }),
    { photo: { uri: "file:///p.jpg", mimeType: "image/jpeg" } }
  );
});

test("a large photo shrinks on its longest edge; a small one is left alone", () => {
  assert.deepEqual(reportPhotoResize({ width: 4032, height: 3024 }), {
    width: 2048,
  });
  assert.deepEqual(reportPhotoResize({ width: 3024, height: 4032 }), {
    height: 2048,
  });
  assert.deepEqual(reportPhotoResize({ width: 3000, height: 3000 }), {
    width: 2048,
  });
  assert.equal(reportPhotoResize({ width: 2048, height: 1536 }), null);
  assert.equal(reportPhotoResize({ width: 0, height: 0 }), null);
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
    "Shelf did not confirm the report. Check your connection, then look at the asset's activity before sending again."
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
    "Shelf did not confirm the report. Check your connection, then look at the asset's activity before sending again."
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

test("only a photo type the server reads may be sent without re-encoding", () => {
  assert.equal(canSendReportPhotoUnconverted("image/jpeg"), true);
  assert.equal(canSendReportPhotoUnconverted("IMAGE/PNG"), true);
  assert.equal(canSendReportPhotoUnconverted("image/heic"), false);
  assert.equal(canSendReportPhotoUnconverted(null), false);
  assert.equal(canSendReportPhotoUnconverted(undefined), false);
});
