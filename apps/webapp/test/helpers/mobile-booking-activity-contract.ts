/**
 * The sample answers of the mobile booking comments route, read from the file
 * the companion's tests also read
 * (`apps/companion/lib/api/contracts/booking-activity.json`).
 *
 * The route test must emit exactly these samples; the companion reads the same
 * samples with the code its comments screen uses. A payload change that
 * updates one side only fails the other side's test.
 *
 * @see {@link file://../../../companion/lib/api/contracts/booking-activity.json}
 * @see {@link file://../routes-tests/api+/mobile+/bookings.$bookingId.activity.test.ts}
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CONTRACT_PATH = fileURLToPath(
  new URL(
    "../../../companion/lib/api/contracts/booking-activity.json",
    import.meta.url
  )
);

/** One comment, as the phone reads it. */
type ContractComment = {
  id: string;
  content: string;
  createdAt: string;
  author: { id: string; name: string } | null;
};

/** One page of comments, as the phone reads it. */
type ContractPage = {
  booking: { id: string; name: string };
  comments: ContractComment[];
  nextCursor: string | null;
  mentionNames: Record<string, string>;
};

/** The samples: each answer the phone reads. */
export type MobileBookingActivityContract = {
  /** A page with more after it: one comment with an author, one without. */
  firstPage: ContractPage;
  /** The page after the last comment. */
  lastPage: ContractPage;
  /**
   * A page with more after it: a comment that mentions a member and a role,
   * one that mentions someone who left, and one without a mention.
   */
  mentionsPage: ContractPage;
  /** The refusal for a booking the caller may not see. */
  refused: { error: { message: string } };
  /** The refusal for a booking the caller cannot open in this workspace. */
  notFound: { error: { message: string } };
};

/**
 * Reads the samples fresh, so a test cannot change them for the next.
 *
 * @returns The samples without the file's `$comment`
 */
export function mobileBookingActivityContract(): MobileBookingActivityContract {
  const { $comment: _comment, ...samples } = JSON.parse(
    readFileSync(CONTRACT_PATH, "utf8")
  ) as MobileBookingActivityContract & { $comment: string };
  return samples;
}
