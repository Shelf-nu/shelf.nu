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
 * Two people the picker offers, sorted by name as the route sends them, with
 * the words they are matched on, and the Base users role group.
 */
export const MENTION_CANDIDATES_FIXTURE: MentionCandidatesPayload = {
  users: [
    {
      id: "user-sam",
      name: "Sam Example",
      terms: ["Sam Example", "Samuel", "Example", "samx", "Sammy"],
    },
    {
      id: "user-zoe",
      name: "Zoe Example",
      terms: ["Zoe Example", "Zoe", "Example", "zoe-e"],
    },
  ],
  roles: [{ id: "role:BASE", name: "Base users", terms: ["Base"] }],
};
