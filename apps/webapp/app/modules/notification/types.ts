/**
 * Notification types
 *
 * The data shapes the notification module is built on. No server imports.
 *
 * @see {@link file://./service.server.ts} writing, delivering and reading notifications
 * @see {@link file://./worker.server.ts} the queue worker
 */

/**
 * The `fanOut` job: writes the mentions of one role mention (`@Base users`)
 * for every member of that role who may be told, in batches, and pushes to
 * the people it added. Queued once per `RoleMention` after the comment
 * commits.
 */
export type MentionFanOutJob = {
  kind: "fanOut";
  /** The `RoleMention` row to fan out. */
  roleMentionId: string;
  /** The comment the role mention is in, for the logs. */
  bookingNoteId: string;
  /** The workspace it is in, for scoping every read and for the logs. */
  organizationId: string;
};

/**
 * The `email` job: ten minutes after a comment, emails each person it
 * mentions who has not read it yet, one email per person listing every unread
 * mention of theirs on that booking.
 */
export type MentionEmailJob = {
  kind: "email";
  /** The workspace the comment is in. */
  organizationId: string;
  /** The comment whose recipients this job emails. */
  bookingNoteId: string;
  /** The role mention that queued it, when the fan-out job did; for logs. */
  roleMentionId?: string;
  /**
   * Where an earlier run of this comment's job stopped: it handles only
   * recipients whose user id sorts after this one. A run handles at most
   * `MAX_RECIPIENTS_PER_EMAIL_JOB` people and queues the rest as a follow-on
   * job with this set, so no run grows with the size of a role.
   */
  afterRecipientUserId?: string;
};

/**
 * Every mention job: `fanOut` on the mention queue, `email` on the mention
 * email queue.
 */
export type MentionJob = MentionFanOutJob | MentionEmailJob;

/**
 * The comment a mention is in and the record that comment is on. One variant
 * per note table; the two ids are always written together.
 */
export type MentionNoteRef =
  | { bookingNoteId: string; bookingId: string }
  | { noteId: string; assetId: string }
  | { auditNoteId: string; auditSessionId: string }
  | { locationNoteId: string; locationId: string };

/**
 * The note refs mentions can be written for: the kinds of record that have a
 * mention rule (see `MENTION_RULES`). A new kind joins this union in the
 * change that adds its rule.
 */
export type SupportedMentionNoteRef = Extract<
  MentionNoteRef,
  { bookingNoteId: string }
>;

/** The record a notification is about, for marking everything on it read. */
export type NotificationRecordRef =
  | { bookingId: string }
  | { assetId: string }
  | { auditSessionId: string }
  | { locationId: string };

/** Why a notification is not delivered to its recipient. */
export type NotificationSkipReason =
  /** The recipient is no longer a member of the workspace. */
  | "notAMember"
  /** The record the comment was on is gone. */
  | "recordGone"
  /** The recipient wrote the comment, or may no longer read that activity. */
  | "notEligible";

/**
 * The answer of the check made right before delivery: whether the recipient
 * is still told at all, and through which channels.
 */
export type NotificationDeliveryCheck =
  | { deliver: false; reason: NotificationSkipReason }
  | {
      deliver: true;
      /**
       * Whether the recipient wants a push for a mention: their push master
       * switch and their `mentions` switch are both on.
       */
      push: boolean;
      /** Whether the recipient's mention email switch is on. */
      email: boolean;
    };
