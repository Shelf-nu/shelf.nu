/**
 * The payload of `/api/bookings/:bookingId/mention-candidates`, shared by the
 * route test that proves the route emits it and the editor test that proves
 * the picker reads it.
 *
 * @see {@link file://../routes-tests/api+/bookings.$bookingId.mention-candidates.test.ts}
 * @see {@link file://../../app/components/editor-v2/mention-helpers.test.ts}
 */
import type { MentionCandidatesPayload } from "~/routes/api+/bookings.$bookingId.mention-candidates";

/**
 * Two people the picker offers, sorted by name as the route sends them, and
 * the Admins group.
 */
export const MENTION_CANDIDATES_FIXTURE: MentionCandidatesPayload = {
  users: [
    { id: "user-sam", name: "Sam Example" },
    { id: "user-zoe", name: "Zoe Example" },
  ],
  groups: [
    {
      id: "group:admins",
      name: "Admins",
      description: "Owners, admins and managers",
    },
  ],
};
