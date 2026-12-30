/**
 * @shelf/labels — canonical user-facing label strings.
 *
 * Single source of truth for status/booking terminology shared by BOTH the
 * webapp (`apps/webapp`) and the companion app (`apps/companion`). Plain ESM
 * JS + a hand-written `index.d.ts` (no build step) so it loads unchanged in
 * Vite (web) and Metro (React Native) — Metro does not transform TS inside
 * node_modules, so this file is authored as .js on purpose. It is authored as
 * ESM (matching the `@shelf/database` sibling): Vite 7's dev-SSR module runner
 * evaluates inlined modules as ES modules and has no CommonJS `module` global,
 * so a `module.exports` here 500s the whole webapp dev server. Metro's Babel
 * transform lowers these `export const`s to CJS at bundle time, so RN is fine.
 *
 * Rule: never hard-code a status label string in either app. Import it here.
 * Web `userFriendlyAssetStatus` / `getQuantityBadgeLabelAndColor` and companion
 * `formatStatus` all read from these maps, so the phone can never show a
 * different word than the website.
 */

// Base asset status enum (AssetStatus in the Prisma schema).
export const ASSET_STATUS_LABELS = Object.freeze({
  AVAILABLE: "Available",
  IN_CUSTODY: "In custody",
  CHECKED_OUT: "Checked out",
});

// Quantity-aware asset status labels. A QUANTITY_TRACKED asset whose units are
// split across states derives its badge from the quantity breakdown, not the
// raw enum. These are the labels that helper can emit (web canonical: the
// quantity path in asset-status-badge/quantity-data.ts).
export const ASSET_QTY_STATUS_LABELS = Object.freeze({
  AVAILABLE: "Available",
  IN_CUSTODY: "In custody",
  PARTIAL_CUSTODY: "Partial custody",
  CHECKED_OUT: "Checked out",
  PARTIALLY_CHECKED_OUT: "Partially checked out",
  RESERVED: "Reserved",
  PARTIALLY_RESERVED: "Partially reserved",
});

// Labels for the quantity FIGURES on a pool (not its status badge).
//
// `FREE_NOW` is the physical count: total minus custody, kits and checked-out.
// It is deliberately NOT called "Available", three different things in this
// product were called that at once (this figure, the `Available` status badge,
// and the `Available to book` flag), and only this one is time-bound. Without
// the word "now" a row reading "Available 10" beside "Reserved 12" looks like a
// contradiction rather than two facts about different moments.
//
// It lives here because the figure is rendered on the assets index, the asset
// page, the reports PDF and the mobile asset screen. Renaming it in one place
// and not the others is worse than not renaming it at all: the same number ends
// up with two names in one product. One constant, one edit.
export const ASSET_QUANTITY_FIGURE_LABELS = Object.freeze({
  TOTAL: "Total quantity",
  FREE_NOW: "Free now",
  IN_CUSTODY: "In custody",
  RESERVED: "Reserved",
});

// Booking-context pseudo-statuses an asset row can show inside a booking
// (web canonical: the enum path in asset-status-badge/status-labels.ts).
export const ASSET_BOOKING_PSEUDO_STATUS_LABELS = Object.freeze({
  ALREADY_CHECKED_IN: "Already checked in",
  PARTIALLY_CHECKED_IN: "Partially checked in",
  PARTIALLY_CHECKED_OUT: "Partially checked out",
});

/**
 * How a kit's state is named, on the website and on the phone.
 *
 * - `AVAILABLE` — "Available": free to book or take.
 * - `IN_CUSTODY` — "In custody": someone is holding it.
 * - `CHECKED_OUT` — "Checked out": it is out on a booking.
 * - `PARTIALLY_CHECKED_IN` — "Already checked in".
 *
 * The first three are the persisted `KitStatus` enum. The fourth is not stored
 * anywhere: a booking derives it for a kit whose every member it holds has been
 * checked back in while the booking is still running. It reuses the asset
 * wording deliberately, so a kit and the members listed under it never describe
 * the same state in different words on one screen.
 *
 * The three enum entries are spelled out rather than spread from
 * {@link ASSET_STATUS_LABELS}, and must stay that way: `KitStatus` and
 * `AssetStatus` are separate database enums that happen to name the same three
 * states, and this map's KEY SET has to track `KitStatus` alone — a member
 * added to one enum has no business appearing on the other's badges. Their
 * WORDING, on the other hand, must match, because a booking lists a kit and the
 * assets inside it on one screen. The "a kit and an asset are named alike" test
 * holds those three strings together: reword both maps, or neither.
 */
export const KIT_STATUS_LABELS = Object.freeze({
  AVAILABLE: "Available",
  IN_CUSTODY: "In custody",
  CHECKED_OUT: "Checked out",
  PARTIALLY_CHECKED_IN: ASSET_BOOKING_PSEUDO_STATUS_LABELS.ALREADY_CHECKED_IN,
});

// Booking status enum (BookingStatus in the Prisma schema).
export const BOOKING_STATUS_LABELS = Object.freeze({
  DRAFT: "Draft",
  RESERVED: "Reserved",
  ONGOING: "Ongoing",
  OVERDUE: "Overdue",
  COMPLETE: "Complete",
  ARCHIVED: "Archived",
  CANCELLED: "Cancelled",
});

// Booking states derived from data rather than a BookingStatus value.
export const BOOKING_PSEUDO_STATUS_LABELS = Object.freeze({
  // A RESERVED booking whose approval is still outstanding.
  PENDING_APPROVAL: "Pending approval",
});

// Audit session status enum (AuditStatus in the Prisma schema).
export const AUDIT_STATUS_LABELS = Object.freeze({
  PENDING: "Pending",
  ACTIVE: "Active",
  COMPLETED: "Completed",
  CANCELLED: "Cancelled",
  ARCHIVED: "Archived",
});

// Who may act on an audit that has no specific assignee. One idea, three
// registers — a compact card line, the screen-reader variant that gets joined
// into a comma-separated announcement, and the prose used where there is room
// to explain (the web's "Not assigned" tooltip). They live together so the
// three can never say different things about who is allowed to scan.
//
// All three name every role that sees all audits (`audits.scope === "all"` in
// the role policy), because requireAuditAssignee lets exactly those roles scan
// an audit nobody is assigned to: owners, admins and managers.
// Pinned by the AUDIT_UNASSIGNED_LABELS tests in the webapp.
export const AUDIT_UNASSIGNED_LABELS = Object.freeze({
  SHORT: "Unassigned · owners, admins and managers can scan",
  A11Y: "unassigned, owners, admins and managers can scan",
  DETAIL:
    "Workspace owners, admins and managers can perform this audit because it has no specific assignee.",
});

// Per-asset audit status (AuditAssetStatus in the Prisma schema).
//
// PENDING reads "Not scanned" rather than "Expected": "Expected" is the name of
// the statistics tile that counts EVERY asset the audit covers, so the
// not-yet-scanned subset needs a word of its own.
//
// MISSING is only true once the audit is completed — that is when the
// completion flow turns unscanned rows into MISSING. Before completion, use
// PENDING's label. `auditAssetStatusLabel` below encodes that rule; call it
// instead of indexing this map directly.
export const AUDIT_ASSET_STATUS_LABELS = Object.freeze({
  PENDING: "Not scanned",
  FOUND: "Found",
  MISSING: "Missing",
  UNEXPECTED: "Unexpected",
});

// How an audit's result splits the expected lines it located. A quantity-
// tracked pool located with fewer units than expected is "Counted short" (a
// count of 0 included); one located without a count is "Not counted", which is
// not the same answer as a count of 0.
export const AUDIT_RESULT_LABELS = Object.freeze({
  countedShort: "Counted short",
  notCounted: "Not counted",
});

/**
 * Wording for an audit scan whose asset no longer exists.
 *
 * Deleting an asset leaves the scan row behind with nothing to name it but the
 * title captured at scan time, so these two strings are the only thing standing
 * between an auditor and an anonymous row. Both apps must say it the same way:
 * an audit is a historical record, and two surfaces describing the same
 * surviving row differently is exactly the drift this package exists to stop.
 *
 * `UNTITLED` covers a row scanned before the title was recorded by value —
 * there is no name left to qualify, so the row says only what it is.
 */
export const AUDIT_DELETED_ASSET_LABELS = Object.freeze({
  UNTITLED: "Deleted asset",
});

/**
 * Names a scan whose asset has been deleted, keeping the title it had when it
 * was scanned and marking it as gone.
 *
 * @param {string | null | undefined} title - the snapshotted title, if any
 * @returns {string} the row's display name
 */
export function auditDeletedAssetLabel(title) {
  const trimmed = typeof title === "string" ? title.trim() : "";
  return trimmed ? `${trimmed} (deleted)` : AUDIT_DELETED_ASSET_LABELS.UNTITLED;
}

/**
 * The ONE derivation of the "is this audit concluded?" flag every audit label
 * depends on. Read `completedAt`, never `status`.
 *
 * why: `completedAt` is the provenance — it is written only by the completion
 * flow and survives everything that happens afterwards. `status` does not:
 * archiving a completed audit rewrites it to ARCHIVED while keeping the
 * timestamp and the finalised counts, so a status check silently relabels
 * genuinely missing assets as "Not scanned" the moment someone archives. The
 * inverse holds too — an archived-CANCELLED audit was never concluded, and
 * `completedAt` correctly keeps it on the open-audit wording.
 *
 * Both apps and every surface within them must agree, so the rule lives here
 * next to the strings it feeds rather than being re-derived per component.
 *
 * @param {{ completedAt?: Date | string | null } | null | undefined} audit
 * @returns {boolean}
 */
export function isAuditCompleted(audit) {
  return audit?.completedAt != null;
}

/**
 * Resolves the user-facing label for an expected-but-unscanned asset.
 *
 * Nothing is "missing" until the audit is closed: while it is still running the
 * asset simply has not been reached yet. Both apps must apply this rule, so it
 * lives here next to the strings rather than in either app.
 *
 * @param {"PENDING"|"FOUND"|"MISSING"|"UNEXPECTED"} status
 * @param {boolean} isAuditCompleted - derive with {@link isAuditCompleted}
 * @returns {string}
 */
export function auditAssetStatusLabel(status, isAuditCompleted) {
  if (status === "PENDING") {
    return isAuditCompleted
      ? AUDIT_ASSET_STATUS_LABELS.MISSING
      : AUDIT_ASSET_STATUS_LABELS.PENDING;
  }
  return AUDIT_ASSET_STATUS_LABELS[status];
}

/**
 * The unit count of one audit row of a quantity-tracked asset, as every
 * surface in both apps prints it (scan lists, the audit overview, the receipt).
 *
 * A row of a quantity-tracked asset carries `expectedQuantity` (snapshotted
 * when the row is created) and `foundQuantity` (what the auditor counted).
 * Individual assets have neither, and get no label.
 *
 * - FOUND, counted: "8 of 14 pcs", or "16 of 14 pcs (+2)" for a surplus
 * - UNEXPECTED, counted: "8 pcs counted"
 * - FOUND or UNEXPECTED with no count (an app build without the count
 *   prompt): "Not counted"
 * - MISSING: "0 of 14 pcs"
 * - PENDING (not scanned while the audit runs): "14 pcs expected"
 *
 * @param {{ status: string, expectedQuantity?: number | null, foundQuantity?: number | null }} row
 * @param {string | null | undefined} [unit] - `Asset.unitOfMeasure`; the default
 *   literal "units" is treated as no unit
 * @returns {string | null} the label, or null for an individual asset
 */
export function auditCountLabel(row, unit) {
  if (row.expectedQuantity === null || row.expectedQuantity === undefined) {
    return null;
  }
  const named = unit && unit !== "units" ? unit : null;
  const suffix = named ? ` ${named}` : "";
  const unitWord = named ?? "units";
  const expected = row.expectedQuantity;
  const counted = row.foundQuantity !== null && row.foundQuantity !== undefined;

  switch (row.status) {
    case "FOUND": {
      if (!counted) return "Not counted";
      // A surplus is a finding too: say how many more than the record.
      const surplus = row.foundQuantity - expected;
      return `${row.foundQuantity} of ${expected}${suffix}${
        surplus > 0 ? ` (+${surplus})` : ""
      }`;
    }
    case "UNEXPECTED":
      return counted
        ? `${row.foundQuantity} ${unitWord} counted`
        : "Not counted";
    case "MISSING":
      return `0 of ${expected}${suffix}`;
    default:
      return `${expected} ${unitWord} expected`;
  }
}

// Why a booking cannot be reserved yet: the rules web's Reserve button
// disables on, in one register for every surface that states them: the web
// tooltip, the mobile route's 400, the in-transaction guard's 400 and the
// companion's client-side note.
//
// These are the *reasons the button is blocked*, not the outcome of a failed
// write: `reserveBooking`'s race-safe conflict check names the specific
// offending assets and deliberately keeps its own richer message.
export const BOOKING_RESERVE_BLOCKED_LABELS = Object.freeze({
  NOTHING_TO_RESERVE:
    "Add assets or reserve at least one model on this booking before you reserve it.",
  UNAVAILABLE_ASSETS:
    "This booking holds assets marked as unavailable. Remove them, or make them available again, before reserving.",
  ALREADY_BOOKED:
    "This booking holds assets already booked for that period. Remove them, or change the dates, before reserving.",
  START_PASSED: "The start time has passed. Move it later to reserve.",
});

// Refusal shown when emptying a RESERVED booking. Such a booking with nothing
// in it reserves nothing — the very state the Reserve guards exist to prevent —
// so the removal paths defend the same invariant rather than letting users
// reach it from the other side.
//
// RESERVED only, deliberately. An empty DRAFT is normal work-in-progress; a
// COMPLETE / ARCHIVED / CANCELLED booking is not holding anything any more; and
// ONGOING / OVERDUE bookings must stay emptiable, because pulling a
// checked-out asset off a live booking is a real correction flow (the service
// reconciles the asset's status when it happens).
export const BOOKING_EMPTY_RESERVED_MESSAGE =
  "A reserved booking must keep at least one asset or model reservation. Cancel the booking instead, or add a replacement first.";

// The name a booking row carries in place of a custodian the viewer may not
// see. The server sends it, the web badge draws it and the companion app draws
// it, so a withheld custodian reads the same everywhere. Distinct from `null`,
// which means the booking has no custodian at all: a client must tell the two
// apart, or an unassigned booking reads as a hidden one.
export const WITHHELD_CUSTODIAN_NAME = "private";

// Why an individually tracked asset that belongs to a kit cannot be put into
// custody on its own. Custody of such an asset comes from its kit: assign
// custody to the kit, or take the asset out of the kit first. One register for
// every surface that states the rule: the server's 400 on every assign path,
// the web asset page and assets index menus, and the companion asset screen.
//
// Quantity-tracked assets are not covered. A kit holds only a slice of a pool,
// and the units outside every kit can still be assigned on their own.
export const KIT_MEMBER_CUSTODY_BLOCKED_TITLE = "Asset is part of a kit";

/**
 * The reason a single kit member's "Assign custody" action is disabled.
 *
 * @param {string} kitName - the name of the kit the asset belongs to
 * @returns {string}
 */
export function kitMemberCustodyBlockedReason(kitName) {
  return `This asset is part of kit "${kitName}". Assign custody to the kit, or remove the asset from the kit first.`;
}

/**
 * The server's refusal when an assign request names a kit member.
 *
 * @param {{ assetTitle: string; kitName: string }} names
 * @returns {string}
 */
export function kitMemberCustodyRefusal({ assetTitle, kitName }) {
  return `"${assetTitle}" is part of kit "${kitName}". Assign custody to the kit, or remove the asset from the kit first.`;
}

/** How many kit members a refusal names before summarising the rest. */
const KIT_MEMBERS_NAMED_IN_REFUSAL = 3;

/**
 * The server's refusal when an assign request names several kit members.
 *
 * A "select all" request can hold many, and the operator cannot see which from
 * the menu, so the refusal gives the count and names the first few. One member
 * reads exactly as {@link kitMemberCustodyRefusal}.
 *
 * @param {{ assetTitle: string; kitName: string }[]} members - at least one
 * @returns {string}
 */
export function kitMembersCustodyRefusal(members) {
  if (members.length === 1) return kitMemberCustodyRefusal(members[0]);

  const named = members
    .slice(0, KIT_MEMBERS_NAMED_IN_REFUSAL)
    .map((m) => `"${m.assetTitle}"`);
  const rest = members.length - named.length;
  const list =
    rest > 0
      ? `${named.join(", ")} and ${rest} more`
      : `${named.slice(0, -1).join(", ")} and ${named[named.length - 1]}`;

  return `${members.length} of the selected assets are part of a kit: ${list}. Assign custody to the kit, or remove them from the kit first.`;
}

// The reason a bulk "Assign custody" action is disabled when the selection
// holds at least one kit member.
export const KIT_MEMBERS_CUSTODY_BLOCKED_REASON =
  "Some of the selected assets are part of a kit. Assign custody to the kit, or remove them from the kit first.";

// Why "Reinstate" is refused for an archived asset whose kit is in custody or
// checked out. The kit took its hold without this member, so reinstating it
// would leave an active member the kit does not account for. Shown by the
// server refusal and by the disabled Reinstate action alike.
export const KIT_IN_USE_REINSTATE_REASON =
  "This asset belongs to a kit that is in custody or checked out. Release or check in the kit first, then reinstate the asset.";

// Archived assets (`Asset.archivedAt`) are frozen: the only changes allowed
// are reinstate and permanent delete. Reinstating needs the asset `archive`
// permission (admins and owners), so every sentence below that says how to fix
// things is worded for the person reading it. A member who cannot reinstate is
// told to ask an admin, never to use a button they do not have. One register
// for the web tooltips, the server's refusals (which the companion shows
// verbatim) and the companion's own reasons.

/** How many assets or kits a refusal names before summarising the rest. */
const NAMED_IN_REFUSAL = 3;

/**
 * Joins names for a sentence: `"A"`, `"A" and "B"`, `"A", "B", "C" and 2 more`.
 *
 * @param {string[]} names - at least one
 * @param {number} [limit] - how many to name before "and N more"; defaults to
 *   {@link NAMED_IN_REFUSAL}
 * @returns {string}
 */
function quotedNameList(names, limit = NAMED_IN_REFUSAL) {
  const named = names.slice(0, limit).map((name) => `"${name}"`);
  const rest = names.length - named.length;
  if (rest > 0) return `${named.join(", ")} and ${rest} more`;
  if (named.length === 1) return named[0];
  return `${named.slice(0, -1).join(", ")} and ${named[named.length - 1]}`;
}

/**
 * Why an active asset cannot be archived yet, or `null` when it can. Both apps
 * say it before the tap (the web as the disabled Archive item's tooltip, the
 * phone when the Archive item is tapped). The server (`archiveAsset`) refuses
 * the first two itself; the kit reason is checked only in the apps. Checked in
 * this order, so one reason shows.
 *
 * @param {{ isQuantityTracked: boolean; isInUse: boolean; isInUnavailableKit: boolean }} state -
 *   `isInUse` is checked out or held in custody; `isInUnavailableKit` is a
 *   member of a kit that is not available
 * @returns {string | null}
 */
export function archiveAssetBlockedReason({
  isQuantityTracked,
  isInUse,
  isInUnavailableKit,
}) {
  if (isQuantityTracked)
    return "Quantity-tracked assets can't be archived yet.";
  if (isInUse) {
    return "Check the asset in and release any custody before archiving it.";
  }
  if (isInUnavailableKit) {
    return "This asset is part of a kit that's currently in use.";
  }
  return null;
}

/**
 * The machine-readable `reason` the mobile API sends, beside its `message`,
 * when archiving would leave a model reservation short: the archive was
 * refused and rolled back, and may be resent as confirmed.
 */
export const MODEL_SHORTFALL_REASON = "model_shortfall";

/**
 * What archiving does, after "They " (web) or the asset's title (phone) in the
 * text both apps show before archiving.
 */
export const ARCHIVE_EFFECT =
  "will be hidden from your lists and can't be booked or assigned custody.";

/** Words of the prompt both apps show for a model-reservation shortfall. */
export const ARCHIVE_SHORTFALL_LABELS = Object.freeze({
  TITLE: "Model reservations affected",
  CONFIRM: "Archive anyway",
});

/**
 * The reason an action on an archived asset is disabled.
 *
 * @param {{ canReinstate: boolean; action?: "change" | "book" }} options -
 *   `canReinstate` is whether the reader holds the asset `archive` permission
 * @returns {string}
 */
export function archivedAssetBlockedReason({
  canReinstate,
  action = "change",
}) {
  if (!canReinstate) {
    return "This asset is archived. Ask an admin to reinstate it.";
  }
  return action === "book"
    ? "This asset is archived. Reinstate it to book it."
    : "This asset is archived. Reinstate it to make changes.";
}

/**
 * The refusal when a request touches archived assets. Names them, so the
 * person can find them in a long list or a scanner batch.
 *
 * - `"reinstate"`: a change to the asset itself (edit, custody, location).
 * - `"remove-from-list"`: a batch the person built (scanner, selection). The
 *   fix that works for every role is dropping the archived rows.
 * - `"remove-from-booking"`: a booking that holds them (reserve, check-out).
 *
 * @param {{ titles: string[]; fix: "reinstate" | "remove-from-list" | "remove-from-booking"; canReinstate: boolean }} options
 * @returns {string}
 */
export function archivedAssetsRefusal({ titles, fix, canReinstate }) {
  const count = titles.length;
  const them = count === 1 ? "it" : "them";
  const subject =
    count === 0
      ? "Some of these assets are archived."
      : `${quotedNameList(titles)} ${count === 1 ? "is" : "are"} archived.`;

  switch (fix) {
    case "remove-from-list":
      return `${subject} Remove ${them} from the list and try again.`;
    case "remove-from-booking":
      return canReinstate
        ? `${subject} Remove ${them} from the booking or reinstate ${them}.`
        : `${subject} Remove ${them} from the booking or ask an admin to reinstate ${them}.`;
    default:
      return canReinstate
        ? `${subject} Reinstate ${them} to make changes.`
        : `${subject} Ask an admin to reinstate ${them}.`;
  }
}

/**
 * The sentence added to a success message when archived kit members, or
 * archived assets of a copied booking, were left out.
 *
 * @param {number} count - archived assets left out, at least one
 * @returns {string}
 */
export function archivedAssetsLeftOut(count) {
  return `${count} archived ${
    count === 1 ? "asset was" : "assets were"
  } left out.`;
}

/** How many short models {@link modelReservationsReduced} names before "and N more". */
const REDUCED_MODELS_NAMED = 3;

/**
 * Names the first few models and "and N more".
 *
 * @param {string[]} names
 * @returns {string}
 */
function namedModels(names) {
  const more = names.length - REDUCED_MODELS_NAMED;
  return `${names.slice(0, REDUCED_MODELS_NAMED).join(", ")}${
    more > 0 ? ` and ${more} more` : ""
  }`;
}

/**
 * The sentence for models the new dates have too few units of.
 *
 * @param {{ assetModelName: string; requested: number; reserved: number }[]} models
 * @returns {string}
 */
function reservedShort(models) {
  if (models.length === 1) {
    const [{ assetModelName, requested, reserved }] = models;
    return reserved === 0
      ? `None of the ${requested} × ${assetModelName} could be reserved for the new dates.`
      : `Only ${reserved} of ${requested} × ${assetModelName} could be reserved for the new dates.`;
  }
  return `Fewer units are free for the new dates, so ${
    models.length
  } models were reserved short: ${namedModels(
    models.map((m) => `${m.assetModelName} (${m.reserved} of ${m.requested})`)
  )}.`;
}

/**
 * The sentence for models whose reservation could not be written at all. Says
 * nothing about availability, because the cause was an error, not the pool.
 *
 * @param {{ assetModelName: string; requested: number }[]} models
 * @returns {string}
 */
function reservationFailed(models) {
  if (models.length === 1) {
    const [{ assetModelName, requested }] = models;
    return `Could not reserve ${requested} × ${assetModelName}. Try again from the booking.`;
  }
  return `Could not reserve ${models.length} models (${namedModels(
    models.map((m) => `${m.requested} × ${m.assetModelName}`)
  )}). Try again from the booking.`;
}

/**
 * The sentences added to a success message when a copied booking could not
 * reserve every model unit the source had open: because the new dates have
 * fewer units free, or because the reservation could not be written
 * (`failed`), which is worded as an error to retry rather than as a shortfall.
 *
 * @param {{ assetModelName: string; requested: number; reserved: number; failed?: boolean }[]} models
 *   - at least one, each reserved below what was asked
 * @returns {string}
 */
export function modelReservationsReduced(models) {
  const short = models.filter((m) => !m.failed);
  const failed = models.filter((m) => m.failed);
  return [
    short.length > 0 ? reservedShort(short) : null,
    failed.length > 0 ? reservationFailed(failed) : null,
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * The refusal when kits with no active asset are put into custody or booked.
 * Such a kit would be held or booked while nothing in it is.
 *
 * @param {{ kits: { name: string; hasArchivedAssets: boolean }[]; action: "custody" | "booking" }} options
 *   - `kits`: at least one; `hasArchivedAssets` is false for an empty kit
 * @returns {string}
 */
export function kitsWithoutActiveAssetsRefusal({ kits, action }) {
  const verb = action === "custody" ? "put into custody" : "book";
  if (kits.length === 1) {
    const [kit] = kits;
    return kit.hasArchivedAssets
      ? `Kit "${kit.name}" holds only archived assets, so there is nothing to ${verb}. Add an active asset to it, or have an admin reinstate one.`
      : `Kit "${kit.name}" has no assets, so there is nothing to ${verb}. Add assets to it first.`;
  }
  return `${
    kits.length
  } kits have no active assets, so there is nothing to ${verb}: ${quotedNameList(
    kits.map((kit) => kit.name)
  )}. Add active assets to them first.`;
}

/**
 * The reason a kit's Book or custody action is disabled because the kit holds
 * no active asset.
 *
 * @param {{ hasArchivedAssets: boolean; action: "custody" | "booking" }} options
 * @returns {string}
 */
export function kitWithoutActiveAssetsReason({ hasArchivedAssets, action }) {
  const goal = action === "custody" ? "assign custody" : "book this kit";
  return hasArchivedAssets
    ? `This kit holds only archived assets. Add an active asset to ${goal}.`
    : `This kit has no assets. Add assets to ${goal}.`;
}

// Out of service (`Asset.outOfServiceAt`): an asset that is broken, in repair
// or waiting for inspection. A state beside the status, like Archived: nothing
// new (custody, booking, reservation, check-out) may start on it, and anything
// already running may still end. Owners, admins and managers take an asset out
// of service and put it back (the asset `out-of-service` permission); every
// sentence below that says how to fix things is worded for the person reading
// it, and a member who cannot put an asset back is told who can. One register
// for both apps' badges, tooltips and dialogs and for the server's refusals,
// which the companion shows verbatim.

/**
 * How an asset's state is named wherever one status badge is drawn, on the
 * website and on the phone: the three `AssetStatus` values plus the two states
 * kept beside the status, Archived and Out of service. {@link assetDisplayState}
 * picks which one an asset shows; read the label from its result rather than
 * indexing this map.
 */
export const ASSET_DISPLAY_STATE_LABELS = Object.freeze({
  ARCHIVED: "Archived",
  OUT_OF_SERVICE: "Out of service",
  ...ASSET_STATUS_LABELS,
});

/**
 * Small labelled chips drawn beside a status badge.
 *
 * - `OUT_OF_SERVICE`: beside "In custody" or "Checked out" when the asset is
 *   out of service while someone holds it ({@link assetDisplayState} returns
 *   `outOfServiceChip: true`). The same words as the state.
 * - `NOT_BOOKABLE`: an asset whose "Available for bookings" switch
 *   (`availableToBook`) is off. Not drawn for an asset that is out of service,
 *   whose state already says it cannot be used.
 * - `KIT_HAS_OUT_OF_SERVICE_ASSET`: beside a kit's status when at least one
 *   member is out of service. A kit has no out-of-service column of its own. A
 *   badge that follows {@link kitDisplayState}, as both apps' kit badges do,
 *   draws it only for a held kit (`outOfServiceChip: true`).
 */
export const ASSET_CHIP_LABELS = Object.freeze({
  OUT_OF_SERVICE: ASSET_DISPLAY_STATE_LABELS.OUT_OF_SERVICE,
  NOT_BOOKABLE: "Not bookable",
  KIT_HAS_OUT_OF_SERVICE_ASSET: "Has out-of-service asset",
});

/** The two actions, as menus, buttons and dialog titles name them. */
export const OUT_OF_SERVICE_ACTION_LABELS = Object.freeze({
  TAKE_OUT: "Take out of service",
  PUT_BACK: "Put back in service",
});

/**
 * Fewest characters the reason for taking an asset out of service may have.
 * Both apps and the server validate the reason against this bound and
 * {@link OUT_OF_SERVICE_REASON_MAX_LENGTH}.
 */
export const OUT_OF_SERVICE_REASON_MIN_LENGTH = 3;

/** Most characters the reason for taking an asset out of service may have. */
export const OUT_OF_SERVICE_REASON_MAX_LENGTH = 200;

/**
 * The machine-readable `reason` an API refusal carries, beside its `message`,
 * when it refuses assets because they are out of service. Distinct from the
 * archived refusal's `"archived"`: a client branching on the reason must never
 * read an out-of-service asset as archived. A client that does not know this
 * reason shows the `message`, a complete sentence.
 */
export const OUT_OF_SERVICE_REFUSAL_REASON = "out-of-service";

/**
 * Whether an asset is out of service.
 *
 * @param {{ outOfServiceAt?: Date | string | null } | null | undefined} asset -
 *   anything carrying `outOfServiceAt`; absent (a server without the state)
 *   reads as in service
 * @returns {boolean}
 */
export function isOutOfService(asset) {
  return Boolean(asset?.outOfServiceAt);
}

/**
 * Which state an asset's status badge shows, and whether an "Out of service"
 * chip sits beside it. One rule for every surface in both apps:
 *
 * - Archived wins, with no chip: an archived asset is frozen whatever else is
 *   true of it.
 * - Out of service replaces Available: the badge never calls a broken asset
 *   available.
 * - An asset in custody or checked out keeps its status, so the badge still
 *   says that someone holds it, and `outOfServiceChip` is true.
 * - Otherwise the status itself.
 *
 * @param {{
 *   status: "AVAILABLE" | "IN_CUSTODY" | "CHECKED_OUT",
 *   archivedAt?: Date | string | null,
 *   outOfServiceAt?: Date | string | null,
 * }} asset - `archivedAt` or `outOfServiceAt` absent (an older server) reads
 *   as not set
 * @returns {{
 *   state: "ARCHIVED" | "OUT_OF_SERVICE" | "AVAILABLE" | "IN_CUSTODY" | "CHECKED_OUT",
 *   label: string,
 *   outOfServiceChip: boolean,
 * }}
 */
export function assetDisplayState(asset) {
  if (asset.archivedAt) {
    return {
      state: "ARCHIVED",
      label: ASSET_DISPLAY_STATE_LABELS.ARCHIVED,
      outOfServiceChip: false,
    };
  }
  const outOfService = isOutOfService(asset);
  if (outOfService && asset.status === "AVAILABLE") {
    return {
      state: "OUT_OF_SERVICE",
      label: ASSET_DISPLAY_STATE_LABELS.OUT_OF_SERVICE,
      outOfServiceChip: false,
    };
  }
  return {
    state: asset.status,
    label: ASSET_DISPLAY_STATE_LABELS[asset.status],
    outOfServiceChip: outOfService,
  };
}

/**
 * Which state a kit's status badge shows, and whether the "Has out-of-service
 * asset" chip sits beside it, for the kit badges of the website and the phone
 * app. The kit form of {@link assetDisplayState}: a kit has no out-of-service
 * column, so the state comes from its members.
 *
 * - An available kit with an out-of-service member reads "Out of service": it
 *   cannot be booked, checked out or given custody, so the badge never calls it
 *   available.
 * - A kit in custody, checked out or partly checked in keeps its status, so the
 *   badge still says that someone holds it, and `outOfServiceChip` is true.
 * - Otherwise the status itself.
 *
 * Pass only members that are not archived: an archived member never blocks the
 * kit.
 *
 * @param {{
 *   status: "AVAILABLE" | "IN_CUSTODY" | "CHECKED_OUT" | "PARTIALLY_CHECKED_IN",
 *   outOfServiceMemberCount: number,
 * }} kit - the kit's status in the surface's context (`PARTIALLY_CHECKED_IN`
 *   only inside a booking) and how many of its members are out of service
 * @returns {{
 *   state: "OUT_OF_SERVICE" | "AVAILABLE" | "IN_CUSTODY" | "CHECKED_OUT" | "PARTIALLY_CHECKED_IN",
 *   label: string,
 *   outOfServiceChip: boolean,
 * }}
 */
export function kitDisplayState({ status, outOfServiceMemberCount }) {
  const outOfService = outOfServiceMemberCount > 0;
  if (outOfService && status === "AVAILABLE") {
    return {
      state: "OUT_OF_SERVICE",
      label: ASSET_DISPLAY_STATE_LABELS.OUT_OF_SERVICE,
      outOfServiceChip: false,
    };
  }
  return {
    state: status,
    label: KIT_STATUS_LABELS[status],
    outOfServiceChip: outOfService,
  };
}

/** How many members {@link outOfServiceMemberNames} names before the count. */
const OUT_OF_SERVICE_MEMBERS_NAMED = 5;

/**
 * Names a kit's out-of-service members where the kit's state is shown: the
 * website's badge tooltip and the phone app's booking picker. Up to five
 * titles, then "and N more".
 *
 * @param {readonly string[]} titles - the members' titles
 * @returns {string}
 */
export function outOfServiceMemberNames(titles) {
  const named = titles.slice(0, OUT_OF_SERVICE_MEMBERS_NAMED).join(", ");
  const more = titles.length - OUT_OF_SERVICE_MEMBERS_NAMED;
  return more > 0 ? `${named} and ${more} more` : named;
}

/** A calendar date with no time: `YYYY-MM-DD`. */
const BARE_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The expected-back date (`Asset.outOfServiceUntil`) as a bare `YYYY-MM-DD`.
 *
 * The column is a calendar date that Prisma hands over as UTC midnight, and
 * JSON carries as `"2026-12-15T00:00:00.000Z"`. Read in a time zone west of UTC
 * that instant is the day before, so the date is taken from its UTC parts. A
 * bare date string passes through unchanged. Format the result as a calendar
 * date, never as an instant.
 *
 * @param {Date | string | null | undefined} value - a `Date` or ISO string
 *   holding a calendar date, or a bare date
 * @returns {string | null} `YYYY-MM-DD`, or null when unset or unreadable
 */
export function toOutOfServiceDateString(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "string" && BARE_DATE.test(value)) return value;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

/**
 * Whether the expected-back date has passed. The date itself is still due, so
 * an asset expected back today is not overdue until tomorrow. Nothing else
 * happens when the date passes; this only decides how it reads.
 *
 * `today` is the caller's, in the viewer's time zone: this function never reads
 * the clock, so the server and both apps decide alike.
 *
 * @param {{ until: string | null | undefined; today: string }} dates -
 *   `until` is the expected-back date as {@link toOutOfServiceDateString}
 *   returns it (null when none was given); `today` is the viewer's current
 *   date, both `YYYY-MM-DD`
 * @returns {boolean}
 * @throws {TypeError} when `today` is not a bare `YYYY-MM-DD` date
 */
export function outOfServiceIsOverdue({ until, today }) {
  if (typeof today !== "string" || !BARE_DATE.test(today)) {
    throw new TypeError(
      `outOfServiceIsOverdue: today must be a YYYY-MM-DD date in the viewer's time zone, got ${String(
        today
      )}`
    );
  }
  const due = toOutOfServiceDateString(until);
  return due !== null && due < today;
}

/** Who a member without the permission is told to ask to put an asset back. */
const CAN_PUT_BACK = "an admin or manager";

/**
 * How many assets or kits an out-of-service refusal names before "and N more".
 * More than other refusals name: a bulk selection or a scanner batch can hold
 * several broken assets, and each one named is one less to hunt for.
 */
const NAMED_IN_OUT_OF_SERVICE_REFUSAL = 5;

/** What a refusal says cannot happen, by the action that was refused. */
const OUT_OF_SERVICE_REFUSED = Object.freeze({
  custody: "put into custody",
  booking: "added to a booking",
  reserve: "reserved",
  checkout: "checked out",
});

/**
 * The refusal when a request would start something new on out-of-service
 * assets. Names them, so the person can find them in a long list, a booking or
 * a scanner batch, and ends with the way out for this request and this reader.
 *
 * `action` is what was refused: `"custody"` (assign custody, take custody),
 * `"booking"` (add to a booking), `"reserve"` or `"checkout"` (a booking that
 * holds them). `fix` is how the reader moves on:
 *
 * - `"put-back"`: a request about the asset itself. Put it back in service.
 * - `"remove-from-list"`: a batch the person built (scanner, selection). The
 *   fix that works for every role is dropping the out-of-service rows.
 * - `"remove-from-booking"`: a booking that holds them.
 *
 * @param {{
 *   titles: string[],
 *   action: "custody" | "booking" | "reserve" | "checkout",
 *   fix: "put-back" | "remove-from-list" | "remove-from-booking",
 *   canPutBack: boolean,
 * }} options - `titles` of the out-of-service assets, in the order the reader
 *   listed them; `canPutBack` is whether the reader holds the asset
 *   `out-of-service` permission
 * @returns {string}
 */
export function outOfServiceAssetsRefusal({ titles, action, fix, canPutBack }) {
  const count = titles.length;
  const them = count === 1 ? "it" : "them";
  const subject =
    count === 0
      ? "Some of these assets are"
      : `${quotedNameList(titles, NAMED_IN_OUT_OF_SERVICE_REFUSAL)} ${
          count === 1 ? "is" : "are"
        }`;
  const refused = `${subject} out of service and cannot be ${OUT_OF_SERVICE_REFUSED[action]}.`;

  switch (fix) {
    case "remove-from-list":
      return `${refused} Remove ${them} from the list and try again.`;
    case "remove-from-booking":
      return canPutBack
        ? `${refused} Remove ${them} from the booking or put ${them} back in service.`
        : `${refused} Remove ${them} from the booking or ask ${CAN_PUT_BACK} to put ${them} back in service.`;
    default:
      return canPutBack
        ? `${refused} Put ${them} back in service first.`
        : `${refused} Ask ${CAN_PUT_BACK} to put ${them} back in service.`;
  }
}

/**
 * The refusal when kits are put into custody, added to a booking, reserved or
 * checked out while members of theirs are out of service. The whole kit is
 * refused; the sentence names the kit and the members, so nobody has to hunt
 * for which asset holds it up.
 *
 * For a booking that already holds the kit (`"reserve"`, `"checkout"`) the way
 * out is removing the kit from the booking, since a kit is booked whole.
 *
 * @param {{
 *   kits: { name: string, outOfServiceTitles: string[] }[],
 *   action: "custody" | "booking" | "reserve" | "checkout",
 *   canPutBack: boolean,
 * }} options - `kits`: at least one, each with the titles of its members that
 *   are out of service (at least one); `canPutBack` is whether the reader holds
 *   the asset `out-of-service` permission
 * @returns {string}
 */
export function kitsWithOutOfServiceAssetsRefusal({
  kits,
  action,
  canPutBack,
}) {
  const refused = OUT_OF_SERVICE_REFUSED[action];
  const inBooking = action === "reserve" || action === "checkout";
  const oneKit = kits.length === 1;
  const titles = kits.flatMap((kit) => kit.outOfServiceTitles);
  const them = titles.length === 1 ? "it" : "them";
  const kitWord = oneKit ? "kit" : "kits";

  const sentence = oneKit
    ? `Kit "${kits[0].name}" cannot be ${refused} because ${quotedNameList(
        titles,
        NAMED_IN_OUT_OF_SERVICE_REFUSAL
      )} ${titles.length === 1 ? "is" : "are"} out of service.`
    : `Kits ${quotedNameList(
        kits.map((kit) => kit.name),
        NAMED_IN_OUT_OF_SERVICE_REFUSAL
      )} cannot be ${refused} because they hold assets that are out of service: ${quotedNameList(
        titles,
        NAMED_IN_OUT_OF_SERVICE_REFUSAL
      )}.`;

  if (inBooking) {
    return canPutBack
      ? `${sentence} Remove the ${kitWord} from the booking or put ${them} back in service.`
      : `${sentence} Remove the ${kitWord} from the booking or ask ${CAN_PUT_BACK} to put ${them} back in service.`;
  }
  return canPutBack
    ? `${sentence} Put ${them} back in service or remove ${them} from the ${kitWord} first.`
    : `${sentence} Ask ${CAN_PUT_BACK} to put ${them} back in service.`;
}

/**
 * The refusal when a quantity-tracked asset is taken out of service. Only
 * individually tracked assets have the state; bulk requests skip such assets
 * instead of refusing.
 *
 * @param {string} title - the asset's title
 * @returns {string}
 */
export function outOfServiceQuantityTrackedRefusal(title) {
  return `"${title}" is ${ASSET_TYPE_ADJECTIVES.QUANTITY_TRACKED} and cannot be taken out of service. Only ${ASSET_TYPE_ADJECTIVES.INDIVIDUAL} assets can.`;
}

/**
 * The refusal when an asset that is already out of service is taken out of
 * service again.
 *
 * @param {string} title - the asset's title
 * @returns {string}
 */
export function alreadyOutOfServiceRefusal(title) {
  return `"${title}" is already out of service.`;
}

/**
 * The refusal when an asset that is in service is put back in service.
 *
 * @param {string} title - the asset's title
 * @returns {string}
 */
export function alreadyInServiceRefusal(title) {
  return `"${title}" is already in service.`;
}

/**
 * The result of putting one asset back in service, as the website's toast and
 * the phone's alert word it. It says only what the action changes: whether the
 * asset can then be booked also depends on its "Available for bookings" switch,
 * which putting it back leaves as it is. The confirm before it names the asset
 * and ends with the same `message`.
 */
export const PUT_BACK_IN_SERVICE_RESULT = Object.freeze({
  title: "Asset back in service",
  message: "Its reason and expected-back date are cleared.",
});

/**
 * The sentence for a reinstated asset that is still out of service, after the
 * one that says it is active again. Reinstating leaves both the out-of-service
 * state and the "Available for bookings" switch as they are, so the sentence
 * offers putting it back as the way to book it only when the switch allows
 * booking.
 *
 * @param {{ availableToBook: boolean }} args - the asset's "Available for
 *   bookings" switch
 * @returns {string}
 */
export function reinstatedOutOfServiceSentence({ availableToBook }) {
  return availableToBook
    ? "It is still out of service: put it back in service to book it or give custody."
    : "It is still out of service and marked as unavailable for bookings.";
}

/**
 * The out-of-service card's line for the asset's stored "Available for
 * bookings" switch, which putting it back leaves as it is. With the switch off
 * it warns that the asset returns not bookable. With it on the line says how
 * the asset can be booked: an individually tracked kit member only through its
 * kit, any other asset on its own.
 *
 * Not for an archived asset, which cannot be booked whatever its switch says.
 *
 * @param {{ availableToBook: boolean, isKitMember: boolean }} args - the
 *   stored switch, and whether the asset is booked through a kit
 * @returns {string}
 */
export function outOfServiceBookableLine({ availableToBook, isKitMember }) {
  if (!availableToBook) {
    return 'Comes back not bookable: "Available for bookings" is off.';
  }
  return isKitMember
    ? "Comes back available for bookings as part of its kit."
    : "Comes back available for bookings.";
}

/**
 * Fewest characters a problem report ("Report an issue") may have, counted
 * after the text is trimmed. The server's `problemReportContentSchema`
 * enforces it; both apps check it before sending.
 */
export const PROBLEM_REPORT_MIN_LENGTH = 3;

/**
 * Most characters a problem report may have, counted as sent. The note the
 * server stores is longer: it adds the reporter and escapes the text.
 */
export const PROBLEM_REPORT_MAX_LENGTH = 1000;

/**
 * The words of the "Report an issue" form, as the website's dialog and the
 * phone's sheet show them.
 */
export const PROBLEM_REPORT_LABELS = Object.freeze({
  /** The menu row and button that open the form, and the form's title. */
  ACTION: "Report an issue",
  /** The form's title once the report is saved. */
  SENT_TITLE: "Issue reported",
  /** The text field's label. */
  FIELD: "What is wrong?",
  PLACEHOLDER: "For example: the battery does not charge.",
  SEND: "Send",
  /** The send button while the report is on its way. */
  SENDING: "Sending...",
});

/**
 * Why a problem report is refused. The first three are the server's own
 * validation messages, so a refusal reads the same whichever side caught it.
 * `FAILED` is shown when a refusal carries no message of its own.
 */
export const PROBLEM_REPORT_MESSAGES = Object.freeze({
  REQUIRED: "Describe the issue.",
  TOO_SHORT: `Describe the issue in at least ${PROBLEM_REPORT_MIN_LENGTH} characters.`,
  TOO_LONG: `Keep the description to ${PROBLEM_REPORT_MAX_LENGTH.toLocaleString(
    "en-US"
  )} characters or fewer.`,
  FAILED: "The issue could not be reported. Try again.",
});

/**
 * The sentence above the report field, up to the asset's name. Each app
 * appends the asset title in bold and a full stop.
 *
 * @param {string} audience - who is emailed, as `describeRoleAudience` in
 *   `@shelf/permissions` words it, e.g. "owners, administrators and managers"
 * @returns {string}
 */
export function problemReportPrompt(audience) {
  return `Tell the ${audience} of this workspace what is wrong with`;
}

/**
 * The confirmation once a report is saved. The emails go out after the
 * server answers, so the sentence never says they arrived.
 *
 * @param {{ emailed: boolean; audience: string }} args - `emailed` is the
 *   server's answer: whether anyone is being emailed. `audience` is who, as
 *   {@link problemReportPrompt} takes it.
 * @returns {string}
 */
export function problemReportSentMessage({ emailed, audience }) {
  return emailed
    ? `The issue is saved in the asset's history and is being emailed to the ${audience} of this workspace.`
    : "The issue is saved in the asset's history. No email was sent.";
}

/**
 * The semantic weight a status badge carries, independent of any palette.
 *
 * The two apps cannot share colour VALUES — the webapp has one fixed hex
 * palette (`BADGE_COLORS`), the companion resolves every colour twice, once for
 * light mode and once for dark — so they share the DECISION instead: which
 * status deserves which weight. Each app resolves a tone against its own
 * palette, and the two resolvers must stay visually equivalent:
 *
 *   neutral → grey      no signal; nothing has happened yet
 *   info    → blue      in progress, nothing wrong
 *   success → green     the good outcome
 *   warning → amber     worth attention, nothing lost
 *   danger  → red       something is wrong and someone must act
 *
 * Resolvers: `toneBadgeColors` (`apps/webapp/app/utils/status-tone-colors.ts`)
 * and `buildToneBadge` (`apps/companion/lib/theme-colors.ts`).
 */

/** @typedef {"neutral"|"info"|"success"|"warning"|"danger"} StatusTone */

/**
 * Tone for each audit session status.
 *
 * Only a running audit (info) and a finished one (success) carry a signal; an
 * audit nobody has started yet, or one that ended without running, is neutral.
 * Urgency is not encoded here at all — both apps signal a late audit through
 * the due date beside the badge (the web adds an "Overdue" badge, the companion
 * reddens the due line), so the status badge itself stays a plain statement of
 * where the audit is.
 */
export const AUDIT_STATUS_TONES = Object.freeze({
  PENDING: "neutral",
  ACTIVE: "info",
  COMPLETED: "success",
  CANCELLED: "neutral",
  ARCHIVED: "neutral",
});

/**
 * Tone for each per-asset audit outcome, read as one escalating scale: neutral
 * (not reached yet) → success (found) → warning → danger.
 *
 * MISSING outranks UNEXPECTED. An asset that should be here and is not may be
 * lost or stolen and someone has to act on it; an unexpected asset is a
 * surprise, but it is physically in the auditor's hands and merely filed wrong.
 */
export const AUDIT_ASSET_STATUS_TONES = Object.freeze({
  PENDING: "neutral",
  FOUND: "success",
  MISSING: "danger",
  UNEXPECTED: "warning",
});

/**
 * The message a scan save answers with (404) when the scanned asset is gone
 * from the workspace: deleted, or never in it. The phone tells this refusal
 * apart from the other 404s of the save (the audit itself not found) by this
 * text, so the server sends it and the phone compares with it.
 */
export const AUDIT_SCAN_ASSET_NOT_FOUND_MESSAGE =
  "The scanned asset could not be found in this workspace. It may have been deleted or belong to a different organization.";

/**
 * The message a scan save answers with (400) when the audit is completed or
 * cancelled: its figures are final, so a scan that reaches it late is
 * refused. The phone tells this refusal apart from a failure worth retrying
 * by this text, so the server sends it and the phone compares with it.
 */
export const AUDIT_CLOSED_TO_SCANS_MESSAGE =
  "This audit is completed or cancelled. Scans can no longer be added.";

/**
 * Tone for each way an expected, located pool can read
 * ({@link AUDIT_RESULT_LABELS}). A pool counted short is located with units
 * short, so it warns like the statistic that counts it; a pool without a
 * count has nothing to judge yet, so it stays neutral like a row not scanned.
 */
export const AUDIT_RESULT_TONES = Object.freeze({
  countedShort: "warning",
  notCounted: "neutral",
});

/**
 * How an asset's tracking method is named, on the website and on the phone.
 *
 * These are the words the tracking-method picker shows. The CSV importer names
 * the same concepts, but a CSV cell must hold the raw enum member, so an import
 * message pairs the literal value with the label rather than replacing it.
 */
export const ASSET_TYPE_LABELS = Object.freeze({
  INDIVIDUAL: "Individually tracked",
  QUANTITY_TRACKED: "Tracked by quantity",
});

/**
 * How a quantity-tracked asset's consumption behaviour is named.
 *
 * The parenthetical restates the enum member in words, because "used up" and
 * "returnable" are the concepts while ONE_WAY and TWO_WAY are what the data
 * holds — someone reading a CSV template and someone reading the asset form
 * have to arrive at the same place.
 */
export const CONSUMPTION_TYPE_LABELS = Object.freeze({
  ONE_WAY: "Used up (one-way)",
  TWO_WAY: "Returnable (two-way)",
});

/**
 * What each consumption type means for the stock, as a clause that follows its
 * label. Kept apart from the label so a surface can show the name alone.
 */
export const CONSUMPTION_TYPE_DESCRIPTIONS = Object.freeze({
  ONE_WAY: "consumed and not returned",
  TWO_WAY: "checked out and returned",
});

/**
 * The same tracking methods used attributively, as in "quantity-tracked
 * assets". {@link ASSET_TYPE_LABELS} names the method — the title of the
 * picker card — and reads wrongly in front of a noun; this reads wrongly as a
 * title. Both are needed, and the bulk dialogs already use these words.
 */
export const ASSET_TYPE_ADJECTIVES = Object.freeze({
  INDIVIDUAL: "individually tracked",
  QUANTITY_TRACKED: "quantity-tracked",
});

/**
 * The same consumption types used attributively, as in "used up items".
 * {@link CONSUMPTION_TYPE_LABELS} names the option as the picker titles it and
 * carries a parenthetical that is redundant next to the raw value, so prose
 * that already shows ONE_WAY or TWO_WAY uses these instead.
 */
export const CONSUMPTION_TYPE_ADJECTIVES = Object.freeze({
  ONE_WAY: "used up",
  TWO_WAY: "returnable",
});

// Stock-status verdicts for the assets-index `Stock status` column. Derived
// per QUANTITY_TRACKED asset by `POOL_STOCK_STATUS_EXPR` in the webapp's
// modules/asset/query.server.ts, over the `STOCK_STATUSES` values in
// @shelf/quantity-control; INDIVIDUAL assets get no verdict and render blank.
//
// Deliberately NOT stock-shop words. Shelf serves two cohorts and one of them
// rents returnable equipment: "Out of stock" on a fully booked camera pool is
// both the wrong noun and the wrong instruction (buy more vs. wait for the
// return). NONE_FREE / LOW / ENOUGH read correctly for a consumable and for a
// pooled asset alike. NO_THRESHOLD has no label on purpose, the cell renders
// an em dash, because a badge there reads as a level, and "nobody set a floor"
// is the absence of an opinion, not a healthy one.
export const STOCK_STATUS_LABELS = Object.freeze({
  SHORT: "Short",
  NONE_FREE: "None free",
  LOW: "Running low",
  ENOUGH: "Enough",
});

/**
 * How the explicit check-in and check-out requirement is explained, on the
 * website's two settings cards and on the phone where the quick button is
 * hidden by it.
 *
 * The two directions carry the same sentences with only the verb changed, so a
 * reader who learned one card can read the other without re-reading it. The
 * exemption is stated in full on every surface: the workspace owner is never
 * restricted by either switch, and Base users hold no booking check-in or
 * check-out permission at all, so neither switch applies to them.
 *
 * `TITLE` names the card, `EXEMPTION` is the sentence every card shows below
 * its heading, `PHONE_HINT` is the one line the companion renders where the
 * one-tap button is hidden. Per-role switch text comes from
 * {@link explicitRequirementSwitchDescription}.
 */
export const EXPLICIT_REQUIREMENT_LABELS = Object.freeze({
  CHECKIN: Object.freeze({
    TITLE: "Check-in needs each item scanned or selected",
    EXEMPTION:
      "The workspace owner is never restricted. Base users cannot check in.",
    PHONE_HINT:
      "Your workspace requires each item to be scanned or selected to check in.",
  }),
  CHECKOUT: Object.freeze({
    TITLE: "Check-out needs each item scanned or selected",
    EXEMPTION:
      "The workspace owner is never restricted. Base users cannot check out.",
    PHONE_HINT:
      "Your workspace requires each item to be scanned or selected to check out.",
  }),
});

/**
 * The two switches the explicit requirement can be turned on with, named as
 * the settings cards show them. The ADMIN switch also covers Managers, whose
 * policy reads the same setting. OWNER and BASE are absent on purpose: see the
 * exemption sentence in {@link EXPLICIT_REQUIREMENT_LABELS}.
 */
export const EXPLICIT_REQUIREMENT_ROLE_LABELS = Object.freeze({
  ADMIN: "Admins and Managers",
  SELF_SERVICE: "Self Service users",
});

/**
 * Describes what one switch on an explicit-requirement card does for its role.
 *
 * @param {"CHECKIN"|"CHECKOUT"} direction - which card the switch sits on
 * @param {"ADMIN"|"SELF_SERVICE"} role - the role the switch covers
 * @returns {string} e.g. "Removes the one-click check-in for Admins and Managers. They check
 *   items in by scanning them or by selecting them from the list."
 */
export function explicitRequirementSwitchDescription(direction, role) {
  const roleLabel = EXPLICIT_REQUIREMENT_ROLE_LABELS[role];
  if (direction === "CHECKIN") {
    return `Removes the one-click check-in for ${roleLabel}. They check items in by scanning them or by selecting them from the list.`;
  }
  return `Removes the one-click check-out for ${roleLabel}. They check items out by scanning them or by selecting them from the list.`;
}

/**
 * The booking check-in / check-out methods an app may declare in a request
 * body, keyed by themselves so call sites read `BOOKING_METHOD.scanned`.
 *
 * `scanned` is an item that went through a scanner, `selected` an item ticked
 * in a list. `quick` (the one-click whole-booking action) is not among them:
 * the server knows which routes are the one-click actions and records that
 * itself, so a client cannot label a scan as quick or the other way round.
 *
 * Shared because the server validates the field against exactly this list and
 * the companion sends it: a value one side renames without the other would
 * refuse every check-in and check-out from the phone.
 */
export const BOOKING_METHOD = Object.freeze({
  scanned: "scanned",
  selected: "selected",
});

/** {@link BOOKING_METHOD} as a tuple, the shape a validation enum takes. */
export const CLIENT_DECLARED_BOOKING_METHODS = Object.freeze([
  BOOKING_METHOD.scanned,
  BOOKING_METHOD.selected,
]);

/**
 * Name of the form field that carries a typed delete confirmation. The bulk
 * delete endpoints read it, and every confirm dialog posts it under this name.
 */
export const DELETE_CONFIRMATION_FIELD = "confirmation";

/**
 * The word a delete asks for when the item has no name to type: a blank title,
 * or one made only of spaces or invisible characters.
 */
export const DELETE_CONFIRMATION_FALLBACK = "delete";

/**
 * The invisible format characters a delete confirmation ignores: soft hyphen,
 * Arabic letter mark, Mongolian vowel separator, zero-width space, joiners and
 * direction marks, bidi embeddings and isolates, word joiner and invisible
 * operators, byte order mark, and interlinear annotation marks.
 *
 * Spelled out rather than written as `\p{Cf}`: the companion bundles this
 * package for Hermes, and an explicit class compiles on every engine both apps
 * support.
 */
const INVISIBLE_FORMAT_CHARACTERS =
  /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]/g;

/**
 * Reduces a typed delete confirmation to the form it is compared in.
 *
 * Drops {@link INVISIBLE_FORMAT_CHARACTERS} (zero-width space, joiners, byte
 * order mark and the like) first: the instruction cannot show them, so they
 * are never asked for. Then Unicode NFC, after the drop so a letter and an
 * accent that sat on either side of an invisible character still compose: a
 * macOS keyboard can emit a decomposed "é" while the stored name holds the
 * composed one, and the two would never match. Then trims, collapses runs of
 * whitespace (a title with a double space must not demand one) and
 * lower-cases. The point of the field is a deliberate act, not a spelling
 * test.
 *
 * @param {unknown} value - what the user typed, or the expected name or count
 * @returns {string} the comparable form; "" for null or undefined
 */
export function normalizeDeleteConfirmation(value) {
  return String(value ?? "")
    .replace(INVISIBLE_FORMAT_CHARACTERS, "")
    .normalize("NFC")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/**
 * What the user must type to confirm a delete: the item's name or count, or
 * {@link DELETE_CONFIRMATION_FALLBACK} when the name is blank once normalized.
 * Every surface shows this in its instruction rather than the raw name, which
 * can be blank.
 *
 * @param {string | number} expected - the item's name, or the number of
 *   selected items for a bulk delete
 * @returns {string} the text to show and to type
 */
export function deleteConfirmationTarget(expected) {
  return normalizeDeleteConfirmation(expected)
    ? String(expected)
    : DELETE_CONFIRMATION_FALLBACK;
}

/**
 * Whether a typed confirmation unlocks a delete.
 *
 * One rule for every surface: the webapp dialogs, the server guards and the
 * companion's delete sheets all call this, so the button the user sees
 * enabled is never refused by the server for a spelling difference. The typed
 * value is compared with {@link deleteConfirmationTarget}, which is never
 * blank, so an empty input confirms nothing, a nameless item included.
 *
 * @param {unknown} typed - what the user typed
 * @param {string | number} expected - the item's name, or the number of
 *   selected items for a bulk delete
 * @returns {boolean} true when they match after normalization
 */
export function deleteConfirmationMatches(typed, expected) {
  return (
    normalizeDeleteConfirmation(typed) ===
    normalizeDeleteConfirmation(deleteConfirmationTarget(expected))
  );
}

/**
 * What a permanent delete removes, for the deletes both apps offer. The
 * webapp's delete dialogs and the companion's delete sheets show these, so a
 * user reads the same consequences on either device.
 */
export const DELETE_CONSEQUENCE_LABELS = Object.freeze({
  ASSET:
    "This permanently deletes the asset and everything recorded on it: notes, custody, reminders and custom field values. It is removed from every booking, kit and audit it was part of, past and upcoming, and its QR code is unlinked. This cannot be undone.",
  BOOKING:
    "This permanently deletes the booking with its notes, model reservations and check-in and check-out history. If it is ongoing or overdue, its assets become available. This cannot be undone.",
});

/**
 * How an audit photo reached Shelf, as `AuditImage.captureSource` stores it.
 * `CAMERA` is a photo the phone app reports it took with its own camera, which
 * cannot hand back an old picture; `LIBRARY` was picked from the phone's photo
 * library; `WEB_UPLOAD` came through the web app, which cannot tell a camera
 * shot from a file; `PHONE` came from a version of the phone app that does
 * not say which. Photos from before this field have none.
 */
export const AUDIT_PHOTO_SOURCE_LABELS = Object.freeze({
  CAMERA: "Shelf app camera",
  LIBRARY: "Photo library",
  WEB_UPLOAD: "Web upload",
  PHONE: "Phone app",
});

/** The date and time a photo tile shows, before the year is added. */
const SHORT_DATE_TIME = Object.freeze({
  day: "numeric",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
});

/** The flags an audit photo can carry: the cases a reviewer should check. */
export const AUDIT_PHOTO_FLAG_LABELS = Object.freeze({
  OLD_PHOTO: "Old photo",
  NO_DATE: "No date",
});

/**
 * How much older than its upload a photo may be before it is flagged. A photo
 * taken the evening before and added in the morning is normal; one taken days
 * before is a picture that was not taken when it was added as evidence.
 */
export const AUDIT_PHOTO_OLD_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * One line that explains the icons and flags, for a printed receipt where
 * nothing can be hovered.
 */
export const AUDIT_PHOTO_KEY =
  "Each photo shows how it reached Shelf (Shelf app camera, photo library, web upload or phone app) and when it was taken. Old photo: taken more than a day before it was uploaded. No date: the photo carries no capture time.";

/** A duration in the largest whole unit a reader would use. */
function describeGap(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} days`;
}

/** Reads a date-ish value as epoch milliseconds, or null. */
function toMs(value) {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Everything both apps show for one audit photo, so the web, the receipt PDF
 * and the companion read the same.
 *
 * Quiet when a photo is fine, a flag when it is not: a normal photo gets an
 * icon and a short date and time; only an old photo or one with no date gets
 * a flag. The full sentence is for the preview, where there is room.
 *
 * - "Old photo": taken more than {@link AUDIT_PHOTO_OLD_AFTER_MS} before it
 *   was uploaded. That is the case audit photos exist to catch, a picture
 *   that was not taken when it was added as evidence. The upload is the only
 *   reference: an audit can run for days, so its start or a scan time would
 *   flag photos taken during the audit.
 * - "No date": the photo carries no capture time.
 * - A photo uploaded before Shelf read capture times (no source, no date) is
 *   shown by its upload time with no flag: its date was never looked for, so
 *   calling it missing would flag every photo in every older audit.
 * - A camera photo with no EXIF date shows its upload time, labelled as such
 *   (a photo taken in the app is uploaded minutes later at most), and is still
 *   flagged "No date": the official app sends the camera's date, so a camera
 *   claim without one is not to be trusted quietly.
 *
 * @param {{
 *   captureSource?: "CAMERA" | "LIBRARY" | "WEB_UPLOAD" | "PHONE" | null,
 *   capturedAt?: string | Date | null,
 *   createdAt?: string | Date | null,
 * }} photo - the `AuditImage` fields
 * @param {{
 *   format: {
 *     dateTime: (value: string | Date) => string,
 *     custom: (value: string | Date, options: object) => string,
 *   },
 *   now?: Date,
 * }} options - the viewer's own formatters, and the current time (a photo
 *   from another year shows its year)
 * @returns {{
 *   source: "CAMERA" | "LIBRARY" | "WEB_UPLOAD" | "PHONE" | null,
 *   sourceLabel: string | null,
 *   short: string | null,
 *   flag: "OLD_PHOTO" | "NO_DATE" | null,
 *   flagLabel: string | null,
 *   detail: string,
 * }}
 */
export function describeAuditPhoto(photo, { format, now = new Date() }) {
  const source = AUDIT_PHOTO_SOURCE_LABELS[photo.captureSource]
    ? photo.captureSource
    : null;
  const sourceLabel = source ? AUDIT_PHOTO_SOURCE_LABELS[source] : null;

  const capturedMs = toMs(photo.capturedAt);
  const uploadedMs = toMs(photo.createdAt);
  // The year shows only when it differs from the upload's, compared in the
  // viewer's own zone so the server and the browser decide alike.
  const yearOf = (value) => format.custom(value, { year: "numeric" });
  const uploadYear = photo.createdAt ? yearOf(photo.createdAt) : null;
  const thisYear = yearOf(now);
  const short = (value) => {
    const year = yearOf(value);
    return format.custom(
      value,
      year !== thisYear || (uploadYear && year !== uploadYear)
        ? { ...SHORT_DATE_TIME, year: "numeric" }
        : SHORT_DATE_TIME
    );
  };

  // Uploaded before Shelf read capture times: show it as it always was.
  if (!source && capturedMs === null) {
    return {
      source: null,
      sourceLabel: null,
      short: uploadedMs !== null ? short(photo.createdAt) : null,
      flag: null,
      flagLabel: null,
      detail:
        uploadedMs !== null
          ? `Uploaded ${format.dateTime(photo.createdAt)}`
          : "Time taken unknown",
    };
  }

  const usesUploadTime =
    capturedMs === null && source === "CAMERA" && uploadedMs !== null;
  const shownValue =
    capturedMs !== null
      ? photo.capturedAt
      : usesUploadTime
      ? photo.createdAt
      : null;

  // A photo with no capture time is flagged even when a camera photo shows its
  // upload time: a camera claim with no date is exactly what a modified client
  // would send with an old, stripped picture.
  let flag = null;
  if (capturedMs === null) flag = "NO_DATE";
  else if (
    uploadedMs !== null &&
    uploadedMs - capturedMs > AUDIT_PHOTO_OLD_AFTER_MS
  ) {
    flag = "OLD_PHOTO";
  }

  let when;
  if (!shownValue) when = "time taken unknown";
  else if (usesUploadTime) when = `uploaded ${format.dateTime(shownValue)}`;
  else if (source === "CAMERA") when = format.dateTime(shownValue);
  else if (source) when = `file says ${format.dateTime(shownValue)}`;
  else when = `taken ${format.dateTime(shownValue)}`;

  let relation = null;
  if (capturedMs !== null && uploadedMs !== null && uploadedMs >= capturedMs) {
    relation = `${describeGap(uploadedMs - capturedMs)} before upload`;
  }

  const sentence = [sourceLabel, when, relation].filter(Boolean).join(" · ");
  return {
    source,
    sourceLabel,
    short: shownValue ? short(shownValue) : null,
    flag,
    flagLabel: flag ? AUDIT_PHOTO_FLAG_LABELS[flag] : null,
    detail: sentence.charAt(0).toUpperCase() + sentence.slice(1),
  };
}

/**
 * How well one of a person's names matches what an author typed after "@" in
 * the mention picker: `"wordStart"`, `"anywhere"` or `null`. It lives here so
 * a phone picker, when one is built, offers the same people for the same
 * text as the web one.
 *
 * Every term (display name, first name, last name, both together, username,
 * the name the workspace knows them by) is lowercased and its spaces
 * collapsed, then matched; the best match of any term wins. A one-word query
 * matches a term with a word that starts with it (`wordStart`), or failing
 * that a term that holds it anywhere. A query that holds a space is a phrase:
 * the term must hold all of it, in order, at a word start. Its trailing space
 * counts, so "sam " matches "Sam Example" and not a person named only "Sam":
 * the text typed after a complete name is the rest of the sentence.
 *
 * @param {readonly string[]} terms - The words the person can be found by
 * @param {string} query - The text typed after "@", spaces included
 * @returns {"wordStart" | "anywhere" | null}
 */
export function matchMentionTerms(terms, query) {
  const needle = normalizeMentionText(query).trimStart();
  if (!needle) return "wordStart";
  let best = null;
  for (const term of terms) {
    const name = normalizeMentionText(term).trim();
    if (!name) continue;
    if (needle.includes(" ")) {
      if (name.startsWith(needle) || name.includes(` ${needle}`)) {
        return "wordStart";
      }
      continue;
    }
    if (name.split(" ").some((word) => word.startsWith(needle))) {
      return "wordStart";
    }
    if (name.includes(needle)) best = "anywhere";
  }
  return best;
}

/** Lowercases and collapses every run of whitespace to one space. */
function normalizeMentionText(text) {
  return String(text).toLocaleLowerCase().replace(/\s+/g, " ");
}

/* -------------------------------------------------------------------------- */
/*                Model units that are available but not back yet              */
/* -------------------------------------------------------------------------- */

/**
 * Heading for the explanation of a model's late units: they count as
 * available for a later window while they are still out on a booking whose
 * end has passed.
 */
export const UNITS_NOT_RETURNED_TITLE = "Available, but not back yet";

/**
 * The short form, for a chip or a list row.
 *
 * @param {number} count - Late units among the model's available ones
 * @returns {string} "2 not returned yet"
 */
export function unitsNotReturnedLabel(count) {
  return `${count} not returned yet`;
}

/**
 * The words around the late bookings' names, split so a surface can put
 * links between them.
 *
 * @param {{ count: number; bookingCount: number; needed: boolean }} options
 *   `count`: late units among the available ones. `bookingCount`: bookings
 *   named after the lead (0 when the reader may not see them). `needed`:
 *   whether the reservation cannot be filled without the late units.
 * @returns {{ lead: string; tail: string }} `lead` says what is late, `tail`
 *   what that means for the reader
 */
export function describeUnitsNotReturned({ count, bookingCount, needed }) {
  const one = count === 1;
  const where = bookingCount > 1 ? "bookings" : "a booking";
  const verb = one ? "is" : "are";
  const lead = `${count} of the available units ${verb} still out on ${where} that should have ended`;
  const tail = needed
    ? `This reservation needs ${one ? "it" : "them"} back before it starts.`
    : `${one ? "It is" : "They are"} expected back before this booking starts.`;
  return { lead, tail };
}

/**
 * The whole explanation as plain text, for a surface that cannot link the
 * bookings.
 *
 * @param {{ count: number; bookingNames: string[]; needed: boolean }} options
 *   `bookingNames` is empty when the reader may not see the bookings.
 * @returns {string} "1 of the available units is still out on a booking that
 *   should have ended: Booking A. It is expected back before this booking
 *   starts."
 */
export function unitsNotReturnedSentence({ count, bookingNames, needed }) {
  const { lead, tail } = describeUnitsNotReturned({
    count,
    bookingCount: bookingNames.length,
    needed,
  });
  const names = bookingNames.length > 0 ? `: ${bookingNames.join(", ")}` : "";
  return `${lead}${names}. ${tail}`;
}

/**
 * Whether a reservation depends on a model's late units: the units the
 * booking would hold are more than the free units that are back.
 *
 * @param {{ available: number; lateUnits: number; footprint: number; quantity?: number }} options
 *   `available`: units free for the booking's window, late ones included.
 *   `lateUnits`: how many of those are not back. `footprint`: units of the
 *   pool the booking already takes (named ones outside custody plus the
 *   reservation's unassigned ones). `quantity`: units being added on top.
 * @returns {boolean}
 */
export function reservationNeedsLateUnits({
  available,
  lateUnits,
  footprint,
  quantity = 0,
}) {
  return lateUnits > 0 && footprint + quantity > available - lateUnits;
}
