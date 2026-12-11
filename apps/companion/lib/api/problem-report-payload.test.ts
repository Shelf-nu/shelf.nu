/**
 * The "Report an issue" requests (JSON, and multipart with photos) and
 * answers, checked against the samples the webapp's route test checks the
 * route against (`./contracts/problem-report.json`). The JSON is read as
 * `unknown` and goes through the same functions the API call uses, so a field
 * renamed on either side fails here.
 *
 * @see ./problem-report-payload.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { extractErrorDetails } from "./error-details";
import {
  appendReportProblemUpload,
  readReportProblemAnswer,
  reportProblemBody,
  reportProblemResult,
  reportProblemUploadPath,
} from "./problem-report-payload";

/** The samples as parsed JSON, with no type claimed. */
function samples(): Record<string, unknown> {
  const parsed: unknown = JSON.parse(
    readFileSync(join(__dirname, "contracts", "problem-report.json"), "utf8")
  );
  assert.ok(typeof parsed === "object" && parsed !== null);
  return { ...parsed };
}

/**
 * The multipart sample, checked field by field so a renamed or retyped key
 * fails here rather than reading as `undefined`.
 */
function photoRequestSample(): {
  query: Record<string, unknown>;
  fields: Record<string, unknown>;
  photoField: string;
  photoCount: number;
} {
  const sample = samples().photoRequest;
  assert.ok(typeof sample === "object" && sample !== null);
  const { query, fields, photoField, photoCount } = sample as Record<
    string,
    unknown
  >;
  assert.ok(typeof query === "object" && query !== null);
  assert.ok(typeof fields === "object" && fields !== null);
  assert.equal(typeof photoField, "string");
  assert.equal(typeof photoCount, "number");
  return {
    query: { ...query },
    fields: { ...fields },
    photoField: photoField as string,
    photoCount: photoCount as number,
  };
}

test("the body the app sends is the request sample", () => {
  assert.deepEqual(
    reportProblemBody("asset-1", "The battery does not charge."),
    samples().request
  );
});

test("a report with photos goes to the sample's query, with the workspace beside it", () => {
  const url = new URL(
    reportProblemUploadPath("org-1", "asset-1"),
    "https://shelf.test"
  );
  assert.equal(url.pathname, "/api/mobile/asset/report-problem");
  const { orgId, ...query } = Object.fromEntries(url.searchParams);
  assert.equal(orgId, "org-1");
  assert.deepEqual(query, { assetId: "asset-1" });
  assert.deepEqual(query, photoRequestSample().query);
});

test("the path encodes ids, so an id cannot add a query parameter", () => {
  const url = new URL(
    reportProblemUploadPath("org-1", "asset-1&orgId=org-2"),
    "https://shelf.test"
  );
  assert.deepEqual(url.searchParams.getAll("orgId"), ["org-1"]);
  assert.equal(url.searchParams.get("assetId"), "asset-1&orgId=org-2");
});

test("the multipart body is the photo request sample: the text, then each photo under one field", () => {
  const parts: [string, unknown][] = [];
  appendReportProblemUpload(
    {
      append: (name: string, value: string | Blob) => parts.push([name, value]),
    },
    "The battery does not charge.",
    [
      { uri: "file:///report-photo-a.jpg", mimeType: "image/jpeg" },
      { uri: "file:///report-photo-b.png", mimeType: "image/png" },
    ]
  );

  assert.deepEqual(parts, [
    ["content", "The battery does not charge."],
    [
      "photo",
      {
        uri: "file:///report-photo-a.jpg",
        type: "image/jpeg",
        name: "report-photo-1.jpg",
      },
    ],
    [
      "photo",
      {
        uri: "file:///report-photo-b.png",
        type: "image/png",
        name: "report-photo-2.png",
      },
    ],
  ]);

  const sample = photoRequestSample();
  const textFields = Object.keys(sample.fields);
  assert.deepEqual(
    parts.map(([name]) => name),
    [...textFields, ...Array(sample.photoCount).fill(sample.photoField)]
  );
  assert.deepEqual(
    Object.fromEntries(parts.slice(0, textFields.length)),
    sample.fields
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
