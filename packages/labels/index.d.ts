/**
 * Type declarations for @shelf/labels (see index.js).
 * Hand-written to keep the package build-step-free.
 */
export declare const ASSET_STATUS_LABELS: {
  readonly AVAILABLE: "Available";
  readonly IN_CUSTODY: "In custody";
  readonly CHECKED_OUT: "Checked out";
};

export declare const ASSET_QTY_STATUS_LABELS: {
  readonly AVAILABLE: "Available";
  readonly IN_CUSTODY: "In custody";
  readonly PARTIAL_CUSTODY: "Partial custody";
  readonly CHECKED_OUT: "Checked out";
  readonly PARTIALLY_CHECKED_OUT: "Partially checked out";
  readonly RESERVED: "Reserved";
  readonly PARTIALLY_RESERVED: "Partially reserved";
};

/**
 * Labels for the quantity FIGURES on a pool. `FREE_NOW` is the physical count
 * and is rendered on four surfaces (assets index, asset page, reports PDF,
 * mobile asset screen), keep them reading from here so they cannot drift.
 */
export declare const ASSET_QUANTITY_FIGURE_LABELS: {
  readonly TOTAL: string;
  readonly FREE_NOW: string;
  readonly IN_CUSTODY: string;
  readonly RESERVED: string;
};

export declare const ASSET_BOOKING_PSEUDO_STATUS_LABELS: {
  readonly ALREADY_CHECKED_IN: "Already checked in";
  readonly PARTIALLY_CHECKED_IN: "Partially checked in";
  readonly PARTIALLY_CHECKED_OUT: "Partially checked out";
};

/**
 * How a kit's state is named, on the website and on the phone.
 *
 * `AVAILABLE`, `IN_CUSTODY` and `CHECKED_OUT` are the persisted `KitStatus`
 * enum; `PARTIALLY_CHECKED_IN` is derived by a booking for a kit whose every
 * member it holds has been checked back in while the booking still runs.
 *
 * The three enum entries carry the same wording as {@link ASSET_STATUS_LABELS}
 * without being spread from it — a booking shows a kit and the assets inside it
 * on one screen, so the strings must agree, while the key set must keep
 * tracking `KitStatus` alone.
 */
export declare const KIT_STATUS_LABELS: {
  readonly AVAILABLE: "Available";
  readonly IN_CUSTODY: "In custody";
  readonly CHECKED_OUT: "Checked out";
  readonly PARTIALLY_CHECKED_IN: "Already checked in";
};

export declare const BOOKING_STATUS_LABELS: {
  readonly DRAFT: "Draft";
  readonly RESERVED: "Reserved";
  readonly ONGOING: "Ongoing";
  readonly OVERDUE: "Overdue";
  readonly COMPLETE: "Complete";
  readonly ARCHIVED: "Archived";
  readonly CANCELLED: "Cancelled";
};

/** Booking states derived from data rather than a BookingStatus value. */
export declare const BOOKING_PSEUDO_STATUS_LABELS: {
  readonly PENDING_APPROVAL: "Pending approval";
};

/** Audit session lifecycle (AuditStatus in the Prisma schema). */
export declare const AUDIT_STATUS_LABELS: {
  readonly PENDING: "Pending";
  readonly ACTIVE: "Active";
  readonly COMPLETED: "Completed";
  readonly CANCELLED: "Cancelled";
  readonly ARCHIVED: "Archived";
};

/**
 * Who may act on an audit with no specific assignee, in the three registers the
 * two apps need: `SHORT` for a card's meta line, `A11Y` for the lowercase
 * fragment joined into a screen-reader announcement, `DETAIL` for the web's
 * explanatory tooltip. Kept together so they can never disagree.
 */
export declare const AUDIT_UNASSIGNED_LABELS: {
  readonly SHORT: "Unassigned · owners, admins and managers can scan";
  readonly A11Y: "unassigned, owners, admins and managers can scan";
  readonly DETAIL: "Workspace owners, admins and managers can perform this audit because it has no specific assignee.";
};

/**
 * Per-asset audit outcome (AuditAssetStatus in the Prisma schema).
 *
 * PENDING reads "Not scanned" rather than "Expected", which is the name of the
 * tile counting EVERY asset the audit covers. Prefer
 * {@link auditAssetStatusLabel} over indexing this map for PENDING, since only
 * that helper applies the completion rule.
 */
export declare const AUDIT_ASSET_STATUS_LABELS: {
  readonly PENDING: "Not scanned";
  readonly FOUND: "Found";
  readonly MISSING: "Missing";
  readonly UNEXPECTED: "Unexpected";
};

/**
 * How an audit's result splits the expected lines it located: a
 * quantity-tracked pool counted below what was expected (a count of 0
 * included), and one located without a count, which is not a count of 0.
 */
export declare const AUDIT_RESULT_LABELS: {
  readonly countedShort: "Counted short";
  readonly notCounted: "Not counted";
};

/**
 * Wording for an audit scan whose asset no longer exists.
 *
 * Deleting an asset leaves the scan row behind with nothing to name it but the
 * title captured at scan time, so both apps must say it the same way. Prefer
 * {@link auditDeletedAssetLabel} over indexing this map — only that helper
 * applies the "keep the snapshotted title" rule.
 */
export declare const AUDIT_DELETED_ASSET_LABELS: {
  readonly UNTITLED: "Deleted asset";
};

/**
 * Names a scan whose asset has been deleted, keeping the title it had when it
 * was scanned and marking it as gone.
 *
 * @param title - the snapshotted title, if any
 * @returns the row's display name
 */
export declare function auditDeletedAssetLabel(
  title: string | null | undefined
): string;

/** Enum keys of {@link AUDIT_ASSET_STATUS_LABELS} — the Prisma status values. */
export type AuditAssetStatusKey = keyof typeof AUDIT_ASSET_STATUS_LABELS;

/** Enum keys of {@link AUDIT_STATUS_LABELS} — the Prisma AuditStatus values. */
export type AuditStatusKey = keyof typeof AUDIT_STATUS_LABELS;

/** The user-facing strings those keys resolve to. */
export type AuditAssetStatusLabel =
  (typeof AUDIT_ASSET_STATUS_LABELS)[AuditAssetStatusKey];

/**
 * The single derivation of the completion flag every audit label depends on.
 *
 * Reads `completedAt`, never `status`: archiving a completed audit rewrites the
 * status to ARCHIVED while keeping the timestamp and the finalised counts, so a
 * status check relabels genuinely missing assets as "Not scanned" on archive.
 * An archived-CANCELLED audit was never concluded and correctly stays open.
 *
 * Accepts a `Date` (Prisma/web) or an ISO string (the companion's JSON), so
 * both apps can pass their session object straight in.
 *
 * @param audit - anything carrying the audit's `completedAt`
 * @returns true once the audit has been concluded
 */
export declare function isAuditCompleted(
  audit: { completedAt?: Date | string | null } | null | undefined
): boolean;

/**
 * Label for a per-asset audit status. An expected asset that has not been
 * scanned only becomes "Missing" once the audit is completed.
 *
 * @param status - the stored AuditAssetStatus
 * @param isAuditCompleted - derive this with {@link isAuditCompleted}, never
 *   from the audit's status
 * @returns the words to show for that status
 */
export declare function auditAssetStatusLabel(
  status: AuditAssetStatusKey,
  isAuditCompleted: boolean
): AuditAssetStatusLabel;

/**
 * Why a booking cannot be reserved yet: the rules web's Reserve button
 * disables on, in one register for every surface that states them (web
 * tooltip, mobile route 400, in-transaction guard, companion client note).
 *
 * These are the *reasons the button is blocked*. They are not the outcome of a
 * failed write: `reserveBooking`'s race-safe conflict check names the specific
 * offending assets and keeps its own richer message.
 */
export declare const BOOKING_RESERVE_BLOCKED_LABELS: {
  readonly NOTHING_TO_RESERVE: "Add assets or reserve at least one model on this booking before you reserve it.";
  readonly UNAVAILABLE_ASSETS: "This booking holds assets marked as unavailable. Remove them, or make them available again, before reserving.";
  readonly ALREADY_BOOKED: "This booking holds assets already booked for that period. Remove them, or change the dates, before reserving.";
  readonly START_PASSED: "The start time has passed. Move it later to reserve.";
};

/**
 * Refusal shown when emptying a RESERVED booking — the same zero-asset
 * invariant the Reserve guards defend, enforced on the removal side so it
 * cannot be reached from the other direction.
 *
 * RESERVED only: an empty DRAFT is normal work-in-progress, the terminal
 * statuses hold nothing, and ONGOING / OVERDUE bookings must stay emptiable so
 * a checked-out asset can still be pulled off a live booking.
 */
export declare const BOOKING_EMPTY_RESERVED_MESSAGE: "A reserved booking must keep at least one asset or model reservation. Cancel the booking instead, or add a replacement first.";

/**
 * The name a booking row carries in place of a custodian the viewer may not
 * see. Distinct from `null`, which means the booking has no custodian at all.
 */
export declare const WITHHELD_CUSTODIAN_NAME: "private";

/**
 * Title of the refusal and disabled reasons for custody of an individually
 * tracked kit member. Custody of such an asset comes from its kit. Shared by
 * the server's 400, the web menus and the companion asset screen.
 */
export declare const KIT_MEMBER_CUSTODY_BLOCKED_TITLE: "Asset is part of a kit";

/**
 * The reason a single kit member's "Assign custody" action is disabled.
 *
 * @param kitName - the name of the kit the asset belongs to
 */
export declare function kitMemberCustodyBlockedReason(kitName: string): string;

/**
 * The server's refusal when an assign request names a kit member.
 *
 * @param names - the asset's title and its kit's name
 */
export declare function kitMemberCustodyRefusal(names: {
  assetTitle: string;
  kitName: string;
}): string;

/**
 * The server's refusal when an assign request names several kit members: the
 * count plus the first few titles. One member reads exactly as
 * {@link kitMemberCustodyRefusal}.
 *
 * @param members - at least one kit member, with its title and kit's name
 */
export declare function kitMembersCustodyRefusal(
  members: { assetTitle: string; kitName: string }[]
): string;

/**
 * The reason a bulk "Assign custody" action is disabled when the selection
 * holds at least one kit member.
 */
export declare const KIT_MEMBERS_CUSTODY_BLOCKED_REASON: "Some of the selected assets are part of a kit. Assign custody to the kit, or remove them from the kit first.";

/**
 * Why "Reinstate" is refused for an archived asset whose kit is in custody or
 * checked out. Shared by the server refusal and the disabled menu action.
 */
export declare const KIT_IN_USE_REINSTATE_REASON: "This asset belongs to a kit that is in custody or checked out. Release or check in the kit first, then reinstate the asset.";

/**
 * Why an active asset cannot be archived yet, or `null` when it can: it is
 * quantity-tracked, checked out or in custody, or in a kit that is in use.
 * Both apps say it before the tap. The server refuses the first two itself;
 * the kit reason is checked only in the apps.
 *
 * @param state.isQuantityTracked - the asset tracks units, not one item
 * @param state.isInUse - checked out, or held in custody
 * @param state.isInUnavailableKit - a member of a kit that is not available
 */
export declare function archiveAssetBlockedReason(state: {
  isQuantityTracked: boolean;
  isInUse: boolean;
  isInUnavailableKit: boolean;
}): string | null;

/**
 * The `reason` the mobile API sends when archiving would leave a model
 * reservation short; the archive may be resent as confirmed.
 */
export declare const MODEL_SHORTFALL_REASON: "model_shortfall";

/**
 * What archiving does, after "They " (web) or the asset's title (phone) in the
 * text both apps show before archiving.
 */
export declare const ARCHIVE_EFFECT: "will be hidden from your lists and can't be booked or assigned custody.";

/** Words of the prompt both apps show for a model-reservation shortfall. */
export declare const ARCHIVE_SHORTFALL_LABELS: {
  readonly TITLE: "Model reservations affected";
  readonly CONFIRM: "Archive anyway";
};

/**
 * The reason an action on an archived asset is disabled. A reader who cannot
 * reinstate (no asset `archive` permission) is told to ask an admin.
 *
 * @param options.canReinstate - whether the reader holds the asset `archive` permission
 * @param options.action - what the disabled control does; defaults to "change"
 */
export declare function archivedAssetBlockedReason(options: {
  canReinstate: boolean;
  action?: "change" | "book";
}): string;

/** How an archived-assets refusal tells the reader to move on. */
export type ArchivedAssetsFix =
  | "reinstate"
  | "remove-from-list"
  | "remove-from-booking";

/**
 * The refusal when a request touches archived assets: names the first few
 * titles, then the way out for this request and this reader.
 *
 * @param options.titles - titles of the archived assets, at least one
 * @param options.fix - "reinstate" for a change to the asset itself,
 *   "remove-from-list" for a batch the reader built, "remove-from-booking" for
 *   a booking that holds them
 * @param options.canReinstate - whether the reader holds the asset `archive` permission
 */
export declare function archivedAssetsRefusal(options: {
  titles: string[];
  fix: ArchivedAssetsFix;
  canReinstate: boolean;
}): string;

/**
 * "1 archived asset was left out." / "2 archived assets were left out."
 *
 * @param count - archived assets left out, at least one
 */
export declare function archivedAssetsLeftOut(count: number): string;

/**
 * "Only 6 of 10 × Camera could be reserved for the new dates." for one model;
 * for several, names the first three with their counts and "and N more".
 * Entries marked `failed` could not be written at all and get their own
 * sentence, "Could not reserve 4 × Camera. Try again from the booking."
 *
 * @param models - at least one, each reserved below what was asked
 */
export declare function modelReservationsReduced(
  models: {
    assetModelName: string;
    requested: number;
    reserved: number;
    /** The reservation errored, as opposed to the pool being short. */
    failed?: boolean;
  }[]
): string;

/**
 * The refusal when kits with no active asset (only archived ones, or none) are
 * put into custody or booked.
 *
 * @param options.kits - at least one; `hasArchivedAssets` is false for an empty kit
 * @param options.action - what was refused
 */
export declare function kitsWithoutActiveAssetsRefusal(options: {
  kits: { name: string; hasArchivedAssets: boolean }[];
  action: "custody" | "booking";
}): string;

/**
 * The reason a kit's Book or custody action is disabled because the kit holds
 * no active asset.
 */
export declare function kitWithoutActiveAssetsReason(options: {
  hasArchivedAssets: boolean;
  action: "custody" | "booking";
}): string;

/** Enum keys of {@link ASSET_STATUS_LABELS}: the Prisma AssetStatus values. */
export type AssetStatusKey = keyof typeof ASSET_STATUS_LABELS;

/**
 * How an asset's state is named wherever one status badge is drawn: the three
 * `AssetStatus` values plus Archived and Out of service. Read the label from
 * {@link assetDisplayState} rather than indexing this map.
 */
export declare const ASSET_DISPLAY_STATE_LABELS: {
  readonly ARCHIVED: "Archived";
  readonly OUT_OF_SERVICE: "Out of service";
  readonly AVAILABLE: "Available";
  readonly IN_CUSTODY: "In custody";
  readonly CHECKED_OUT: "Checked out";
};

/** The states a status badge can show: keys of {@link ASSET_DISPLAY_STATE_LABELS}. */
export type AssetDisplayStateKey = keyof typeof ASSET_DISPLAY_STATE_LABELS;

/** One {@link AssetDisplayState} member: the state, its label, the chip flag. */
type AssetDisplayStateOf<
  State extends AssetDisplayStateKey,
  Chip extends boolean,
> = {
  state: State;
  label: (typeof ASSET_DISPLAY_STATE_LABELS)[State];
  outOfServiceChip: Chip;
};

/**
 * What {@link assetDisplayState} returns. The "Out of service" chip can only
 * sit beside a status that says someone holds the asset.
 */
export type AssetDisplayState =
  | AssetDisplayStateOf<"ARCHIVED", false>
  | AssetDisplayStateOf<"OUT_OF_SERVICE", false>
  | AssetDisplayStateOf<"AVAILABLE", false>
  | AssetDisplayStateOf<"IN_CUSTODY", boolean>
  | AssetDisplayStateOf<"CHECKED_OUT", boolean>;

/**
 * Small labelled chips drawn beside a status badge: `OUT_OF_SERVICE` beside a
 * held asset that is out of service, `NOT_BOOKABLE` for `availableToBook =
 * false` (not drawn when the asset is out of service), and
 * `KIT_HAS_OUT_OF_SERVICE_ASSET` beside a kit with an out-of-service member. A
 * badge that follows {@link kitDisplayState} draws that one only for a held
 * kit.
 */
export declare const ASSET_CHIP_LABELS: {
  readonly OUT_OF_SERVICE: "Out of service";
  readonly NOT_BOOKABLE: "Not bookable";
  readonly KIT_HAS_OUT_OF_SERVICE_ASSET: "Has out-of-service asset";
};

/** The two actions, as menus, buttons and dialog titles name them. */
export declare const OUT_OF_SERVICE_ACTION_LABELS: {
  readonly TAKE_OUT: "Take out of service";
  readonly PUT_BACK: "Put back in service";
};

/** Fewest characters the reason for taking an asset out of service may have. */
export declare const OUT_OF_SERVICE_REASON_MIN_LENGTH: 3;

/** Most characters the reason for taking an asset out of service may have. */
export declare const OUT_OF_SERVICE_REASON_MAX_LENGTH: 200;

/**
 * The `reason` an API refusal carries when it refuses out-of-service assets.
 * Never `"archived"`; a client that does not know it shows the `message`.
 */
export declare const OUT_OF_SERVICE_REFUSAL_REASON: "out-of-service";

/**
 * Whether an asset is out of service. `outOfServiceAt` absent (a server
 * without the state) reads as in service.
 *
 * @param asset - anything carrying `outOfServiceAt`
 */
export declare function isOutOfService(
  asset: { outOfServiceAt?: Date | string | null } | null | undefined
): boolean;

/**
 * Which state an asset's status badge shows. Archived wins (no chip); out of
 * service replaces Available; an asset in custody or checked out keeps its
 * status and gets `outOfServiceChip: true`; otherwise the status.
 *
 * @param asset - the status and the two state stamps; a stamp that is absent
 *   (an older server) reads as not set
 */
export declare function assetDisplayState(asset: {
  status: AssetStatusKey;
  archivedAt?: Date | string | null;
  outOfServiceAt?: Date | string | null;
}): AssetDisplayState;

/** The states a kit's status badge can show. */
export type KitDisplayStateKey =
  | "OUT_OF_SERVICE"
  | keyof typeof KIT_STATUS_LABELS;

/**
 * What {@link kitDisplayState} returns. The "Has out-of-service asset" chip
 * can only sit beside a status that says someone holds the kit.
 */
export type KitDisplayState =
  | {
      state: "OUT_OF_SERVICE";
      label: (typeof ASSET_DISPLAY_STATE_LABELS)["OUT_OF_SERVICE"];
      outOfServiceChip: false;
    }
  | {
      state: "AVAILABLE";
      label: (typeof KIT_STATUS_LABELS)["AVAILABLE"];
      outOfServiceChip: false;
    }
  | {
      state: "IN_CUSTODY" | "CHECKED_OUT" | "PARTIALLY_CHECKED_IN";
      label: string;
      outOfServiceChip: boolean;
    };

/**
 * Which state a kit's status badge shows, on the website and in the phone app.
 * An available kit with an out-of-service member reads "Out of service"; a kit
 * in custody, checked out or partly checked in keeps its status and gets
 * `outOfServiceChip: true`; otherwise the status.
 *
 * @param kit.status - the kit's status in the surface's context
 * @param kit.outOfServiceMemberCount - members out of service, archived ones
 *   left out
 */
export declare function kitDisplayState(kit: {
  status: keyof typeof KIT_STATUS_LABELS;
  outOfServiceMemberCount: number;
}): KitDisplayState;

/**
 * Names a kit's out-of-service members where the kit's state is shown: up to
 * five titles, then "and N more".
 *
 * @param titles - the members' titles
 */
export declare function outOfServiceMemberNames(
  titles: readonly string[]
): string;

/**
 * The expected-back date (`Asset.outOfServiceUntil`, a calendar date Prisma
 * hands over as UTC midnight) as a bare `YYYY-MM-DD`, read from its UTC parts.
 * A bare date passes through.
 *
 * @param value - a `Date` or ISO string holding a calendar date, or a bare date
 * @returns `YYYY-MM-DD`, or null when unset or unreadable
 */
export declare function toOutOfServiceDateString(
  value: Date | string | null | undefined
): string | null;

/**
 * Whether the expected-back date has passed (an asset due back today is not
 * overdue). Never reads the clock: the caller passes today in the viewer's
 * time zone.
 *
 * @param dates.until - the expected-back date, `YYYY-MM-DD`, or null when none
 * @param dates.today - the viewer's current date, `YYYY-MM-DD`
 * @throws {TypeError} when `today` is not a bare `YYYY-MM-DD` date
 */
export declare function outOfServiceIsOverdue(dates: {
  until: string | null | undefined;
  today: string;
}): boolean;

/** What an out-of-service refusal says was refused. */
export type OutOfServiceRefusedAction =
  | "custody"
  | "booking"
  | "reserve"
  | "checkout";

/** How an out-of-service refusal tells the reader to move on. */
export type OutOfServiceFix =
  | "put-back"
  | "remove-from-list"
  | "remove-from-booking";

/**
 * The refusal when a request would start something new on out-of-service
 * assets: names up to five titles (then "and N more"), what was refused, then
 * the way out for this request and this reader.
 *
 * @param options.titles - titles of the out-of-service assets, in the reader's order
 * @param options.action - what was refused
 * @param options.fix - "put-back" for a request about the asset itself,
 *   "remove-from-list" for a batch the reader built, "remove-from-booking" for
 *   a booking that holds them
 * @param options.canPutBack - whether the reader holds the asset `out-of-service` permission
 */
export declare function outOfServiceAssetsRefusal(options: {
  titles: string[];
  action: OutOfServiceRefusedAction;
  fix: OutOfServiceFix;
  canPutBack: boolean;
}): string;

/**
 * The refusal when kits are refused because members of theirs are out of
 * service. Names the kits and the members, up to five of each.
 *
 * @param options.kits - at least one, each with its out-of-service member titles
 * @param options.action - what was refused; "reserve" and "checkout" point at
 *   removing the kit from the booking
 * @param options.canPutBack - whether the reader holds the asset `out-of-service` permission
 */
export declare function kitsWithOutOfServiceAssetsRefusal(options: {
  kits: { name: string; outOfServiceTitles: string[] }[];
  action: OutOfServiceRefusedAction;
  canPutBack: boolean;
}): string;

/**
 * The refusal when a quantity-tracked asset is taken out of service.
 *
 * @param title - the asset's title
 */
export declare function outOfServiceQuantityTrackedRefusal(
  title: string
): string;

/**
 * The refusal when an asset already out of service is taken out again.
 *
 * @param title - the asset's title
 */
export declare function alreadyOutOfServiceRefusal(title: string): string;

/**
 * The refusal when an asset that is in service is put back in service.
 *
 * @param title - the asset's title
 */
export declare function alreadyInServiceRefusal(title: string): string;

/**
 * The result of putting one asset back in service, as the website's toast and
 * the phone's alert word it. It says only what the action changes; the confirm
 * before it names the asset and ends with the same `message`.
 */
export declare const PUT_BACK_IN_SERVICE_RESULT: {
  readonly title: "Asset back in service";
  readonly message: "Its reason and expected-back date are cleared.";
};

/**
 * The sentence for a reinstated asset that is still out of service, after the
 * one that says it is active again. Offers putting it back as the way to book
 * it only when its "Available for bookings" switch allows booking.
 *
 * @param args.availableToBook - the asset's "Available for bookings" switch
 */
export declare function reinstatedOutOfServiceSentence(args: {
  availableToBook: boolean;
}): string;

/**
 * The out-of-service card's line for the asset's stored "Available for
 * bookings" switch, which putting it back leaves as it is: whether the asset
 * comes back bookable, and through its kit or on its own. Not for an archived
 * asset, which cannot be booked whatever its switch says.
 *
 * @param args.availableToBook - the stored switch
 * @param args.isKitMember - whether the asset is an individually tracked
 *   member of a kit, which is booked only through that kit
 */
export declare function outOfServiceBookableLine(args: {
  availableToBook: boolean;
  isKitMember: boolean;
}): string;

/**
 * Fewest characters a problem report ("Report an issue") may have, counted
 * after the text is trimmed.
 */
export declare const PROBLEM_REPORT_MIN_LENGTH: 3;

/** Most characters a problem report may have, counted as sent. */
export declare const PROBLEM_REPORT_MAX_LENGTH: 1000;

/** The words of the "Report an issue" form, in both apps. */
export declare const PROBLEM_REPORT_LABELS: {
  /** The menu row and button that open the form, and the form's title. */
  readonly ACTION: "Report an issue";
  /** The form's title once the report is saved. */
  readonly SENT_TITLE: "Issue reported";
  /** The text field's label. */
  readonly FIELD: "What is wrong?";
  readonly PLACEHOLDER: "For example: the battery does not charge.";
  readonly SEND: "Send";
  /** The send button while the report is on its way. */
  readonly SENDING: "Sending...";
};

/**
 * Why a problem report is refused. The first three are the server's own
 * validation messages; `FAILED` is shown when a refusal carries no message.
 */
export declare const PROBLEM_REPORT_MESSAGES: {
  readonly REQUIRED: "Describe the issue.";
  readonly TOO_SHORT: "Describe the issue in at least 3 characters.";
  readonly TOO_LONG: "Keep the description to 1,000 characters or fewer.";
  readonly FAILED: "The issue could not be reported. Try again.";
};

/**
 * The sentence above the report field, up to the asset's name. Each app
 * appends the asset title in bold and a full stop.
 *
 * @param audience - who is emailed, e.g. "owners, administrators and managers"
 */
export declare function problemReportPrompt(audience: string): string;

/**
 * The confirmation once a report is saved. Never says the emails arrived:
 * they go out after the server answers.
 *
 * @param args.emailed - the server's answer: whether anyone is being emailed
 * @param args.audience - who, as {@link problemReportPrompt} takes it
 */
export declare function problemReportSentMessage(args: {
  emailed: boolean;
  audience: string;
}): string;

/**
 * The semantic weight a status badge carries, independent of any palette. Each
 * app maps a tone onto its own colours (the webapp's fixed hex `BADGE_COLORS`,
 * the companion's light/dark theme), so the VALUES stay app-owned while the
 * DECISION is shared.
 *
 * neutral → grey · info → blue · success → green · warning → amber · danger → red
 */
export type StatusTone = "neutral" | "info" | "success" | "warning" | "danger";

/** Tone for each audit session status. */
export declare const AUDIT_STATUS_TONES: Readonly<
  Record<AuditStatusKey, StatusTone>
>;

/** Tone for each per-asset audit outcome, escalating neutral → danger. */
export declare const AUDIT_ASSET_STATUS_TONES: Readonly<
  Record<AuditAssetStatusKey, StatusTone>
>;

/** The message a scan save answers with (404) when the scanned asset is gone. */
export declare const AUDIT_SCAN_ASSET_NOT_FOUND_MESSAGE: string;

/** The message a scan save answers with (400) when the audit is completed or cancelled. */
export declare const AUDIT_CLOSED_TO_SCANS_MESSAGE: string;

/** Tone for each way an expected, located pool can read. */
export declare const AUDIT_RESULT_TONES: Readonly<
  Record<keyof typeof AUDIT_RESULT_LABELS, StatusTone>
>;

export declare const ASSET_TYPE_LABELS: {
  readonly INDIVIDUAL: "Individually tracked";
  readonly QUANTITY_TRACKED: "Tracked by quantity";
};

export declare const CONSUMPTION_TYPE_LABELS: {
  readonly ONE_WAY: "Used up (one-way)";
  readonly TWO_WAY: "Returnable (two-way)";
};

export declare const CONSUMPTION_TYPE_DESCRIPTIONS: {
  readonly ONE_WAY: "consumed and not returned";
  readonly TWO_WAY: "checked out and returned";
};

export declare const ASSET_TYPE_ADJECTIVES: {
  readonly INDIVIDUAL: "individually tracked";
  readonly QUANTITY_TRACKED: "quantity-tracked";
};

export declare const CONSUMPTION_TYPE_ADJECTIVES: {
  readonly ONE_WAY: "used up";
  readonly TWO_WAY: "returnable";
};

export declare const STOCK_STATUS_LABELS: {
  readonly SHORT: "Short";
  readonly NONE_FREE: "None free";
  readonly LOW: "Running low";
  readonly ENOUGH: "Enough";
};

/**
 * How the explicit check-in and check-out requirement is explained on the
 * website's settings cards and on the phone. The two directions carry the same
 * sentences with only the verb changed. `TITLE` names the card, `EXEMPTION` is
 * the always-visible sentence under its heading (the owner is never restricted,
 * Base users hold no check-in or check-out permission), `PHONE_HINT` is the one
 * line the companion renders where the one-tap button is hidden.
 */
export declare const EXPLICIT_REQUIREMENT_LABELS: {
  readonly CHECKIN: {
    readonly TITLE: "Check-in needs each item scanned or selected";
    readonly EXEMPTION: "The workspace owner is never restricted. Base users cannot check in.";
    readonly PHONE_HINT: "Your workspace requires each item to be scanned or selected to check in.";
  };
  readonly CHECKOUT: {
    readonly TITLE: "Check-out needs each item scanned or selected";
    readonly EXEMPTION: "The workspace owner is never restricted. Base users cannot check out.";
    readonly PHONE_HINT: "Your workspace requires each item to be scanned or selected to check out.";
  };
};

/** The card the explicit requirement is being described for. */
export type ExplicitRequirementDirection =
  keyof typeof EXPLICIT_REQUIREMENT_LABELS;

/** The two roles a switch can cover, named as the settings cards show them. */
export declare const EXPLICIT_REQUIREMENT_ROLE_LABELS: {
  readonly ADMIN: "Admins and Managers";
  readonly SELF_SERVICE: "Self Service users";
};

/** A role an explicit-requirement switch can cover. */
export type ExplicitRequirementRole =
  keyof typeof EXPLICIT_REQUIREMENT_ROLE_LABELS;

/**
 * Describes what one switch on an explicit-requirement card does for its role,
 * e.g. "Removes the one-click check-in for Admins and Managers. They check items in by
 * scanning them or by selecting them from the list."
 *
 * @param direction - which card the switch sits on
 * @param role - the role the switch covers
 */
export declare function explicitRequirementSwitchDescription(
  direction: ExplicitRequirementDirection,
  role: ExplicitRequirementRole
): string;

/**
 * The booking check-in / check-out methods an app may declare in a request
 * body. `quick` is server-only: the server records it for the one-click routes.
 */
export declare const BOOKING_METHOD: {
  readonly scanned: "scanned";
  readonly selected: "selected";
};

/** {@link BOOKING_METHOD} as a tuple, the shape a validation enum takes. */
export declare const CLIENT_DECLARED_BOOKING_METHODS: readonly [
  "scanned",
  "selected",
];

/** A method an app may declare on a check-in or check-out request. */
export type ClientDeclaredBookingMethod =
  (typeof CLIENT_DECLARED_BOOKING_METHODS)[number];

/** Name of the form field that carries a typed delete confirmation. */
export declare const DELETE_CONFIRMATION_FIELD: "confirmation";

/** The word a delete asks for when the item has no name to type. */
export declare const DELETE_CONFIRMATION_FALLBACK: "delete";

/**
 * Reduces a typed delete confirmation to the form it is compared in: format
 * characters (zero-width space, joiners, byte order mark) removed, then NFC,
 * trimmed, whitespace collapsed, lower-cased. `""` for null or undefined.
 */
export declare function normalizeDeleteConfirmation(value: unknown): string;

/**
 * What the user must type to confirm a delete: the item's name or count, or
 * {@link DELETE_CONFIRMATION_FALLBACK} when the name is blank once normalized.
 * Every surface shows this in its instruction.
 *
 * @param expected - the item's name, or the number of selected items
 */
export declare function deleteConfirmationTarget(
  expected: string | number
): string;

/**
 * Whether a typed confirmation unlocks a delete. Shared by the webapp dialogs,
 * the server guards and the companion's delete sheets. Compares against
 * {@link deleteConfirmationTarget}, which is never blank, so an empty input
 * confirms nothing.
 *
 * @param typed - what the user typed
 * @param expected - the item's name, or the number of selected items
 */
export declare function deleteConfirmationMatches(
  typed: unknown,
  expected: string | number
): boolean;

/** What a permanent delete removes, for the deletes both apps offer. */
export declare const DELETE_CONSEQUENCE_LABELS: {
  readonly ASSET: string;
  readonly BOOKING: string;
};

/**
 * The unit count of one audit row of a quantity-tracked asset ("8 of 14 pcs",
 * "16 of 14 pcs (+2)",
 * "Not counted", "0 of 14 pcs", "14 pcs expected"). Null for an individual
 * asset (no `expectedQuantity`).
 */
export function auditCountLabel(
  row: {
    status: string;
    expectedQuantity?: number | null;
    foundQuantity?: number | null;
  },
  unit?: string | null
): string | null;

/** How an audit photo reached Shelf, as `AuditImage.captureSource` stores it. */
export type AuditPhotoCaptureSource =
  | "CAMERA"
  | "LIBRARY"
  | "WEB_UPLOAD"
  | "PHONE";

/** The label for each audit photo capture source. */
export declare const AUDIT_PHOTO_SOURCE_LABELS: {
  readonly CAMERA: string;
  readonly LIBRARY: string;
  readonly WEB_UPLOAD: string;
  readonly PHONE: string;
};

/** A case on an audit photo a reviewer should check. */
export type AuditPhotoFlag = "OLD_PHOTO" | "NO_DATE";

/** The label for each audit photo flag. */
export declare const AUDIT_PHOTO_FLAG_LABELS: {
  readonly OLD_PHOTO: string;
  readonly NO_DATE: string;
};

/** How much older than its upload a photo may be before it is flagged. */
export declare const AUDIT_PHOTO_OLD_AFTER_MS: number;

/** One line explaining the icons and flags, for a printed receipt. */
export declare const AUDIT_PHOTO_KEY: string;

/** What both apps show for one audit photo. */
export type AuditPhotoDescription = {
  source: AuditPhotoCaptureSource | null;
  sourceLabel: string | null;
  /** Short date and time (year only when it differs from the upload's) */
  short: string | null;
  /** Set only when the photo needs a second look */
  flag: AuditPhotoFlag | null;
  flagLabel: string | null;
  /** The full sentence for the preview */
  detail: string;
};

/**
 * Describes one audit photo: quiet when it is fine (icon and short date and
 * time), "Old photo" when taken more than a day before it was uploaded, "No
 * date" when it has no time, and the full sentence for the preview. Photos
 * from before capture times were read show their upload time with no flag.
 *
 * @param photo - the `AuditImage` fields
 * @param options - the viewer's own formatters
 */
export declare function describeAuditPhoto(
  photo: {
    captureSource?: AuditPhotoCaptureSource | null;
    capturedAt?: string | Date | null;
    createdAt?: string | Date | null;
  },
  options: {
    /** The current time; defaults to now. A photo from another year shows it. */
    now?: Date;
    format: {
      dateTime: (value: string | Date) => string;
      /** The viewer's formatter with explicit `Intl` field options */
      custom: (
        value: string | Date,
        options: {
          year?: "numeric";
          month?: "short";
          day?: "numeric";
          hour?: "numeric";
          minute?: "2-digit";
        }
      ) => string;
    };
  }
): AuditPhotoDescription;

/**
 * How well one of a person's names matches what an author typed after "@" in
 * the mention picker. The best match of any term wins. See `index.js`.
 *
 * @param terms - The words the person can be found by
 * @param query - The text typed after "@", spaces included
 */
export function matchMentionTerms(
  terms: readonly string[],
  query: string
): "wordStart" | "anywhere" | null;

/**
 * Heading for the explanation of a model's late units: they count as
 * available for a later window while they are still out on a booking whose
 * end has passed.
 */
export declare const UNITS_NOT_RETURNED_TITLE: string;

/**
 * The short form of a model's late units, for a chip or a list row:
 * "2 not returned yet".
 *
 * @param count - Late units among the model's available ones
 */
export declare function unitsNotReturnedLabel(count: number): string;

/**
 * The words around the late bookings' names, split so a surface can put
 * links between them.
 *
 * @returns `lead` (what is late) and `tail` (what that means for the reader)
 */
export declare function describeUnitsNotReturned(options: {
  /** Late units among the available ones. */
  count: number;
  /** Bookings named after the lead; 0 when the reader may not see them. */
  bookingCount: number;
  /** Whether the reservation cannot be filled without the late units. */
  needed: boolean;
}): { lead: string; tail: string };

/**
 * The whole explanation of a model's late units as plain text, for a surface
 * that cannot link the bookings.
 */
export declare function unitsNotReturnedSentence(options: {
  /** Late units among the available ones. */
  count: number;
  /** The late bookings' names; empty when the reader may not see them. */
  bookingNames: string[];
  /** Whether the reservation cannot be filled without the late units. */
  needed: boolean;
}): string;

/**
 * Whether a reservation depends on a model's late units: the units the
 * booking would hold are more than the free units that are back.
 */
export declare function reservationNeedsLateUnits(options: {
  /** Units free for the booking's window, late ones included. */
  available: number;
  /** How many of the available units are not back. */
  lateUnits: number;
  /**
   * Units of the pool the booking already takes: the ones it holds by name
   * outside custody plus the reservation's unassigned ones.
   */
  footprint: number;
  /** Units being added on top of the footprint. Defaults to 0. */
  quantity?: number;
}): boolean;
