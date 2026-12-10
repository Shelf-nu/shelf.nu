/**
 * Notification types
 *
 * The data shapes the notification module is built on. No server imports.
 *
 * @see {@link file://./service.server.ts} writing, delivering and reading notifications
 * @see {@link file://./worker.server.ts} the queue worker
 */

/** A job that delivers one notification. */
export type NotificationDeliveryJob = {
  /** The `Notification` row to deliver. */
  notificationId: string;
};

/**
 * A job that emails one person the mentions they have not read yet on one
 * booking. It carries no notification ids: what it sends is decided when it
 * runs, from the rows still unread then.
 */
export type MentionEmailJob = {
  kind: "mentionEmail";
  organizationId: string;
  recipientUserId: string;
  bookingId: string;
};

/** A job on the notification queue. */
/** A job that delivers several notifications, written together. */
export type NotificationBatchJob = {
  kind: "notificationBatch";
  /** The `Notification` rows to deliver. */
  notificationIds: string[];
};

export type NotificationJob =
  | NotificationDeliveryJob
  | NotificationBatchJob
  | MentionEmailJob;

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
 * The note refs mentions can be written for today: the kinds of record that
 * have a mention rule (see `MENTION_RULES`). A new kind joins this union in
 * the change that adds its rule.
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
  /**
   * The row has no source to check, or its kind of record has no rule. Such a
   * row cannot be written through the service, so this is a fail-closed
   * answer, not an expected one.
   */
  | "unsupported"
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
