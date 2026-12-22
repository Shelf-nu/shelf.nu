/**
 * The sample request and answers of the mobile "Report an issue" route, read
 * from the file the companion's tests also read
 * (`apps/companion/lib/api/contracts/problem-report.json`).
 *
 * The route test posts the request sample and must emit exactly the answer
 * samples; the companion builds the same request and reads the same answers.
 * A payload change that updates one side only fails the other side's test.
 *
 * @see {@link file://../../../companion/lib/api/contracts/problem-report.json}
 * @see {@link file://../routes-tests/api+/mobile+/asset.report-problem.test.ts}
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CONTRACT_PATH = fileURLToPath(
  new URL(
    "../../../companion/lib/api/contracts/problem-report.json",
    import.meta.url
  )
);

/** The samples: the body the phone sends and each answer it reads. */
export type MobileProblemReportContract = {
  request: { assetId: string; content: string };
  /** The answer when the report is saved and someone is being emailed. */
  accepted: { emailed: boolean };
  /** The answer when the report is saved and nobody is emailed. */
  acceptedWithoutEmail: { emailed: boolean };
  /** A refusal, as the hourly cap words it. */
  refused: { error: { message: string } };
};

/**
 * Reads the samples fresh, so a test cannot change them for the next.
 *
 * @returns The samples without the file's `$comment`
 */
export function mobileProblemReportContract(): MobileProblemReportContract {
  const { $comment: _comment, ...samples } = JSON.parse(
    readFileSync(CONTRACT_PATH, "utf8")
  ) as MobileProblemReportContract & { $comment: string };
  return samples;
}
