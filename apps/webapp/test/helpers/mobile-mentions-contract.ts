/**
 * The sample payloads of the mobile mention and notification routes, read
 * from the file the companion's tests also read
 * (`apps/companion/lib/api/contracts/mentions.json`).
 *
 * A route test answers with the sample's data and must emit exactly the
 * sample; the companion feeds the same sample to the code that reads it. A
 * payload change that updates one side only fails the other side's test.
 *
 * @see {@link file://../../../companion/lib/api/contracts/mentions.json}
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CONTRACT_PATH = fileURLToPath(
  new URL("../../../companion/lib/api/contracts/mentions.json", import.meta.url)
);

/** One note of the booking activity sample. */
type ContractNote = {
  id: string;
  content: string;
  runs: { type: "text" | "mention"; text: string }[] | null;
  type: "COMMENT" | "UPDATE";
  createdAt: string;
  user: {
    id: string;
    displayName: string | null;
    firstName: string | null;
    lastName: string | null;
  } | null;
};

/** The samples, one per route answer. */
export type MobileMentionsContract = {
  bookingActivity: {
    notes: ContractNote[];
    unreadMentions: number;
    canComment: boolean;
  };
  bookingComment: { note: { id: string } };
  mentionCandidates: {
    users: { id: string; name: string }[];
    groups: { id: string; name: string; description: string }[];
  };
  /** The picker on a booking where the Admins group reaches nobody. */
  mentionCandidatesNoGroups: {
    users: { id: string; name: string }[];
    groups: { id: string; name: string; description: string }[];
  };
  notifications: {
    items: {
      id: string;
      unread: boolean;
      createdAt: string;
      actorName: string;
      groupName: string | null;
      booking: { id: string; name: string; noteId: string | null } | null;
      excerpt: string | null;
    }[];
    perPage: number;
    totalItems: number;
    nextCursor: string | null;
    unreadCount: number;
    listedAt: number;
  };
  notificationOpen: { bookingId: string | null; noteId: string | null };
  notificationsMarked: { marked: number };
  unreadCount: { unreadCount: number };
  markRecordRead: { marked: number };
};

/** Reads the samples fresh, so a test cannot change them for the next. */
export function mobileMentionsContract(): MobileMentionsContract {
  const { $comment: _comment, ...samples } = JSON.parse(
    readFileSync(CONTRACT_PATH, "utf8")
  ) as MobileMentionsContract & { $comment: string };
  return samples;
}
