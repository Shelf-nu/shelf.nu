/**
 * Drift guards for the shared label and tone maps.
 *
 * The package exists so the webapp and the companion app cannot say — or now
 * colour — the same status differently. Nothing in either app fails to compile
 * when a status is missing from a map here: the companion resolves its badge
 * maps through a `Record<string, …>` cast, so a gap surfaces as an
 * `undefined` colour pair on a phone, not as a build error. These tests are
 * what turns that into a failure at commit time.
 *
 * The enum lists on the right-hand side are copied by hand from
 * `packages/database/prisma/schema.prisma`, following the same convention as
 * `@shelf/quantity-control`'s enum-parity guard — the package takes no
 * dependency on Prisma so that Metro can bundle it.
 *
 * @see {@link file://../database/prisma/schema.prisma}
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  matchMentionTerms,
  AUDIT_PHOTO_FLAG_LABELS,
  AUDIT_PHOTO_KEY,
  AUDIT_PHOTO_SOURCE_LABELS,
  describeAuditPhoto,
  ASSET_BOOKING_PSEUDO_STATUS_LABELS,
  ASSET_STATUS_LABELS,
  AUDIT_ASSET_STATUS_LABELS,
  AUDIT_RESULT_LABELS,
  AUDIT_ASSET_STATUS_TONES,
  AUDIT_RESULT_TONES,
  AUDIT_DELETED_ASSET_LABELS,
  AUDIT_STATUS_LABELS,
  AUDIT_STATUS_TONES,
  BOOKING_METHOD,
  DELETE_CONFIRMATION_FIELD,
  DELETE_CONSEQUENCE_LABELS,
  deleteConfirmationMatches,
  deleteConfirmationTarget,
  normalizeDeleteConfirmation,
  ASSET_TYPE_ADJECTIVES,
  ASSET_TYPE_LABELS,
  CONSUMPTION_TYPE_DESCRIPTIONS,
  CONSUMPTION_TYPE_LABELS,
  CLIENT_DECLARED_BOOKING_METHODS,
  EXPLICIT_REQUIREMENT_LABELS,
  EXPLICIT_REQUIREMENT_ROLE_LABELS,
  explicitRequirementSwitchDescription,
  KIT_MEMBERS_CUSTODY_BLOCKED_REASON,
  KIT_IN_USE_REINSTATE_REASON,
  KIT_STATUS_LABELS,
  auditAssetStatusLabel,
  auditCountLabel,
  auditDeletedAssetLabel,
  isAuditCompleted,
  kitMemberCustodyBlockedReason,
  kitMemberCustodyRefusal,
  kitMembersCustodyRefusal,
  archiveAssetBlockedReason,
  archivedAssetBlockedReason,
  archivedAssetsLeftOut,
  archivedAssetsRefusal,
  describeUnitsNotReturned,
  reservationNeedsLateUnits,
  UNITS_NOT_RETURNED_TITLE,
  unitsNotReturnedLabel,
  unitsNotReturnedSentence,
  kitWithoutActiveAssetsReason,
  kitsWithoutActiveAssetsRefusal,
  modelReservationsReduced,
  WITHHELD_CUSTODIAN_NAME,
  ASSET_CHIP_LABELS,
  ASSET_DISPLAY_STATE_LABELS,
  OUT_OF_SERVICE_ACTION_LABELS,
  OUT_OF_SERVICE_REASON_MAX_LENGTH,
  OUT_OF_SERVICE_REASON_MIN_LENGTH,
  OUT_OF_SERVICE_REFUSAL_REASON,
  PUT_BACK_IN_SERVICE_RESULT,
  alreadyInServiceRefusal,
  alreadyOutOfServiceRefusal,
  assetDisplayState,
  isOutOfService,
  kitDisplayState,
  kitsWithOutOfServiceAssetsRefusal,
  outOfServiceAssetsRefusal,
  outOfServiceBookableLine,
  outOfServiceIsOverdue,
  outOfServiceMemberNames,
  outOfServiceQuantityTrackedRefusal,
  reinstatedOutOfServiceSentence,
  toOutOfServiceDateString,
  PROBLEM_REPORT_LABELS,
  PROBLEM_REPORT_MESSAGES,
  problemReportPrompt,
  problemReportSentMessage,
} from "./index.js";

/** The tones both apps know how to resolve. Adding one means touching both. */
const STATUS_TONES = ["neutral", "info", "success", "warning", "danger"];

/** Compares two key lists as sets, so declaration order is free to change. */
function assertSameKeys(actual, expected) {
  assert.deepEqual(Object.keys(actual).sort(), [...expected].sort());
}

// ---------------------------------------------------------------------------
// Label maps vs the database enums
// ---------------------------------------------------------------------------

test("AUDIT_STATUS_LABELS covers the AuditStatus enum", () => {
  // enum AuditStatus { PENDING, ACTIVE, COMPLETED, CANCELLED, ARCHIVED }
  assertSameKeys(AUDIT_STATUS_LABELS, [
    "PENDING",
    "ACTIVE",
    "COMPLETED",
    "CANCELLED",
    "ARCHIVED",
  ]);
});

test("AUDIT_ASSET_STATUS_LABELS covers the AuditAssetStatus enum", () => {
  // enum AuditAssetStatus { PENDING, FOUND, MISSING, UNEXPECTED }
  assertSameKeys(AUDIT_ASSET_STATUS_LABELS, [
    "PENDING",
    "FOUND",
    "MISSING",
    "UNEXPECTED",
  ]);
});

test("AUDIT_RESULT_LABELS names the two splits of a located line", () => {
  assert.deepEqual(AUDIT_RESULT_LABELS, {
    countedShort: "Counted short",
    notCounted: "Not counted",
  });
});

test("KIT_STATUS_LABELS covers the KitStatus enum", () => {
  // enum KitStatus { AVAILABLE, IN_CUSTODY, CHECKED_OUT }
  // PARTIALLY_CHECKED_IN is not persisted: a booking derives it when every
  // member it holds has been checked back in.
  assertSameKeys(KIT_STATUS_LABELS, [
    "AVAILABLE",
    "IN_CUSTODY",
    "CHECKED_OUT",
    "PARTIALLY_CHECKED_IN",
  ]);
});

test("a kit and an asset say the same thing about being back", () => {
  assert.equal(
    KIT_STATUS_LABELS.PARTIALLY_CHECKED_IN,
    ASSET_BOOKING_PSEUDO_STATUS_LABELS.ALREADY_CHECKED_IN
  );
});

test("a kit and an asset are named alike", () => {
  // A booking lists a kit and the assets inside it on one screen, so the three
  // states both enums share have to read identically. The two maps stay
  // separate — their key sets follow different database enums — which is why
  // the agreement is pinned here rather than expressed as a spread.
  for (const status of ["AVAILABLE", "IN_CUSTODY", "CHECKED_OUT"]) {
    assert.equal(KIT_STATUS_LABELS[status], ASSET_STATUS_LABELS[status]);
  }
});

// ---------------------------------------------------------------------------
// Tone maps
// ---------------------------------------------------------------------------

test("every audit status has a tone", () => {
  assertSameKeys(AUDIT_STATUS_TONES, Object.keys(AUDIT_STATUS_LABELS));
});

test("every per-asset audit status has a tone", () => {
  assertSameKeys(
    AUDIT_ASSET_STATUS_TONES,
    Object.keys(AUDIT_ASSET_STATUS_LABELS)
  );
});

test("every tone is one both apps can resolve", () => {
  for (const [status, tone] of [
    ...Object.entries(AUDIT_STATUS_TONES),
    ...Object.entries(AUDIT_ASSET_STATUS_TONES),
    ...Object.entries(AUDIT_RESULT_TONES),
  ]) {
    assert.ok(
      STATUS_TONES.includes(tone),
      `${status} has tone "${tone}", which no app maps to a colour`
    );
  }
});

test("every audit result label has a tone", () => {
  assertSameKeys(AUDIT_RESULT_TONES, Object.keys(AUDIT_RESULT_LABELS));
});

test("a pool counted short warns and one without a count stays neutral", () => {
  assert.equal(AUDIT_RESULT_TONES.countedShort, "warning");
  assert.equal(AUDIT_RESULT_TONES.notCounted, "neutral");
});

test("a missing asset outranks an unexpected one", () => {
  // The two apps painted these the opposite way round for a release. The
  // ranking is the whole reason the tones are shared, so it gets pinned:
  // absent equipment needs action, a surprise find is only filed wrong.
  assert.equal(AUDIT_ASSET_STATUS_TONES.MISSING, "danger");
  assert.equal(AUDIT_ASSET_STATUS_TONES.UNEXPECTED, "warning");
});

test("a not-yet-started audit is not an alarm", () => {
  // Urgency belongs to the due date beside the badge, not to PENDING itself.
  assert.equal(AUDIT_STATUS_TONES.PENDING, "neutral");
});

// ---------------------------------------------------------------------------
// Completion rule
// ---------------------------------------------------------------------------

test("an unscanned asset is only missing once the audit is closed", () => {
  assert.equal(auditAssetStatusLabel("PENDING", false), "Not scanned");
  assert.equal(auditAssetStatusLabel("PENDING", true), "Missing");
});

test("every other status reads the same either side of completion", () => {
  for (const status of ["FOUND", "MISSING", "UNEXPECTED"]) {
    assert.equal(
      auditAssetStatusLabel(status, false),
      AUDIT_ASSET_STATUS_LABELS[status]
    );
    assert.equal(
      auditAssetStatusLabel(status, true),
      AUDIT_ASSET_STATUS_LABELS[status]
    );
  }
});

test("completion is read from completedAt, in either apps' shape", () => {
  // The webapp passes a Date, the companion an ISO string over JSON.
  assert.equal(isAuditCompleted({ completedAt: new Date() }), true);
  assert.equal(isAuditCompleted({ completedAt: "2026-08-20T10:00:00Z" }), true);
  assert.equal(isAuditCompleted({ completedAt: null }), false);
  assert.equal(isAuditCompleted({}), false);
  assert.equal(isAuditCompleted(null), false);
  assert.equal(isAuditCompleted(undefined), false);
});

test("an archived audit that was completed stays completed", () => {
  // Archiving rewrites `status` but keeps the timestamp, which is why the
  // helper never looks at `status`.
  assert.equal(
    isAuditCompleted({ status: "ARCHIVED", completedAt: new Date() }),
    true
  );
  assert.equal(
    isAuditCompleted({ status: "ARCHIVED", completedAt: null }),
    false
  );
});

// ---------------------------------------------------------------------------
// The maps are shared state
// ---------------------------------------------------------------------------

test("the exported maps cannot be mutated by a consumer", () => {
  for (const map of [
    ASSET_STATUS_LABELS,
    KIT_STATUS_LABELS,
    AUDIT_STATUS_LABELS,
    AUDIT_ASSET_STATUS_LABELS,
    AUDIT_DELETED_ASSET_LABELS,
    AUDIT_STATUS_TONES,
    AUDIT_ASSET_STATUS_TONES,
    ASSET_DISPLAY_STATE_LABELS,
    ASSET_CHIP_LABELS,
    OUT_OF_SERVICE_ACTION_LABELS,
  ]) {
    assert.ok(Object.isFrozen(map));
  }
});

// ---------------------------------------------------------------------------
// Deleted-asset wording
// ---------------------------------------------------------------------------

test("a deleted asset keeps the title it was scanned under", () => {
  assert.equal(
    auditDeletedAssetLabel("Arri Fresnel 650"),
    "Arri Fresnel 650 (deleted)"
  );
});

test("a deleted asset with no snapshotted title says only what it is", () => {
  // A scan recorded before the title was captured by value has nothing left to
  // qualify, so the row must not read " (deleted)" with an empty name.
  for (const empty of [null, undefined, "", "   "]) {
    assert.equal(auditDeletedAssetLabel(empty), "Deleted asset");
  }
});

test("surrounding whitespace never reaches the rendered name", () => {
  assert.equal(auditDeletedAssetLabel("  Tripod  "), "Tripod (deleted)");
});

test("ASSET_TYPE maps cover the AssetType enum", () => {
  // enum AssetType { INDIVIDUAL, QUANTITY_TRACKED }
  assertSameKeys(ASSET_TYPE_LABELS, ["INDIVIDUAL", "QUANTITY_TRACKED"]);
  // The adjective is used wherever the label would sit in front of a noun, so
  // a missing one renders "undefined assets".
  assertSameKeys(ASSET_TYPE_ADJECTIVES, Object.keys(ASSET_TYPE_LABELS));
});

test("CONSUMPTION_TYPE maps cover the ConsumptionType enum", () => {
  // enum ConsumptionType { ONE_WAY, TWO_WAY }
  assertSameKeys(CONSUMPTION_TYPE_LABELS, ["ONE_WAY", "TWO_WAY"]);
  // A label without its description would render "Used up (one-way) —
  // undefined" wherever the two are joined.
  assertSameKeys(
    CONSUMPTION_TYPE_DESCRIPTIONS,
    Object.keys(CONSUMPTION_TYPE_LABELS)
  );
});

// ---------------------------------------------------------------------------
// Explicit check-in / check-out requirement
// ---------------------------------------------------------------------------

test("the two explicit-requirement cards say the same thing, verb aside", () => {
  const { CHECKIN, CHECKOUT } = EXPLICIT_REQUIREMENT_LABELS;
  // A reader who learned one card must be able to read the other without
  // re-reading it, so the sentences differ only in "check in" vs "check out".
  const sameShape = (a, b) =>
    a.replace(/check-in|check in/gi, "check-X") ===
    b.replace(/check-out|check out/gi, "check-X");
  assert.ok(sameShape(CHECKIN.TITLE, CHECKOUT.TITLE));
  assert.ok(sameShape(CHECKIN.EXEMPTION, CHECKOUT.EXEMPTION));
  assert.ok(sameShape(CHECKIN.PHONE_HINT, CHECKOUT.PHONE_HINT));
});

test("the exemption names both roles the switches never apply to", () => {
  for (const direction of ["CHECKIN", "CHECKOUT"]) {
    const sentence = EXPLICIT_REQUIREMENT_LABELS[direction].EXEMPTION;
    assert.match(sentence, /workspace owner is never restricted/);
    assert.match(sentence, /Base users cannot check (in|out)/);
  }
});

test("a switch description names its role and both explicit ways", () => {
  const admin = explicitRequirementSwitchDescription("CHECKIN", "ADMIN");
  assert.equal(
    admin,
    "Removes the one-click check-in for Admins and Managers. They check items in by scanning them or by selecting them from the list."
  );
  const selfService = explicitRequirementSwitchDescription(
    "CHECKOUT",
    "SELF_SERVICE"
  );
  assert.equal(
    selfService,
    "Removes the one-click check-out for Self Service users. They check items out by scanning them or by selecting them from the list."
  );
});

test("the switch roles are exactly the two the rule can cover", () => {
  // OWNER is exempt and BASE holds no check-in or check-out permission, so a
  // switch for either would be a switch that changes nothing.
  assertSameKeys(EXPLICIT_REQUIREMENT_ROLE_LABELS, ["ADMIN", "SELF_SERVICE"]);
});

test("the kit-member custody reasons name the kit and give both ways out", () => {
  // The single-asset reason, the server refusal and the bulk reason are read
  // side by side (a disabled menu item, then the 400 from a direct request), so
  // all three must offer the same two ways out.
  const waysOut =
    /Assign custody to the kit, or remove (the asset|them) from the kit first\.$/;

  assert.equal(
    kitMemberCustodyBlockedReason("Camera Kit"),
    'This asset is part of kit "Camera Kit". Assign custody to the kit, or remove the asset from the kit first.'
  );
  assert.equal(
    kitMemberCustodyRefusal({ assetTitle: "Tripod", kitName: "Camera Kit" }),
    '"Tripod" is part of kit "Camera Kit". Assign custody to the kit, or remove the asset from the kit first.'
  );
  assert.match(kitMemberCustodyBlockedReason("Camera Kit"), waysOut);
  assert.match(
    kitMemberCustodyRefusal({ assetTitle: "Tripod", kitName: "Camera Kit" }),
    waysOut
  );
  assert.match(KIT_MEMBERS_CUSTODY_BLOCKED_REASON, waysOut);
});

test("the multi-member refusal counts the members and names the first three", () => {
  const member = (assetTitle) => ({ assetTitle, kitName: "Camera Kit" });

  assert.equal(
    kitMembersCustodyRefusal([member("Tripod")]),
    kitMemberCustodyRefusal(member("Tripod"))
  );
  assert.equal(
    kitMembersCustodyRefusal([member("Tripod"), member("Gimbal")]),
    '2 of the selected assets are part of a kit: "Tripod" and "Gimbal". Assign custody to the kit, or remove them from the kit first.'
  );
  assert.equal(
    kitMembersCustodyRefusal(
      ["Tripod", "Gimbal", "Mic", "Light", "Stand"].map(member)
    ),
    '5 of the selected assets are part of a kit: "Tripod", "Gimbal", "Mic" and 2 more. Assign custody to the kit, or remove them from the kit first.'
  );
});

test("an archived asset's disabled reason never offers a reinstate the reader lacks", () => {
  assert.equal(
    archivedAssetBlockedReason({ canReinstate: true }),
    "This asset is archived. Reinstate it to make changes."
  );
  assert.equal(
    archivedAssetBlockedReason({ canReinstate: true, action: "book" }),
    "This asset is archived. Reinstate it to book it."
  );
  for (const action of ["change", "book"]) {
    const reason = archivedAssetBlockedReason({ canReinstate: false, action });
    assert.equal(
      reason,
      "This asset is archived. Ask an admin to reinstate it."
    );
    assert.doesNotMatch(reason, /Reinstate it/);
  }
  // A reinstate held up by an in-use kit names the way out.
  assert.match(
    KIT_IN_USE_REINSTATE_REASON,
    /Release or check in the kit first/
  );
});

test("the archived refusal names the assets and the way out for this reader", () => {
  assert.equal(
    archivedAssetsRefusal({
      titles: ["Cam A"],
      fix: "reinstate",
      canReinstate: true,
    }),
    '"Cam A" is archived. Reinstate it to make changes.'
  );
  assert.equal(
    archivedAssetsRefusal({
      titles: ["Cam A"],
      fix: "reinstate",
      canReinstate: false,
    }),
    '"Cam A" is archived. Ask an admin to reinstate it.'
  );
  assert.equal(
    archivedAssetsRefusal({
      titles: ["Cam A", "Cam B"],
      fix: "remove-from-list",
      canReinstate: false,
    }),
    '"Cam A" and "Cam B" are archived. Remove them from the list and try again.'
  );
  assert.equal(
    archivedAssetsRefusal({
      titles: ["A", "B", "C", "D", "E"],
      fix: "remove-from-booking",
      canReinstate: true,
    }),
    '"A", "B", "C" and 2 more are archived. Remove them from the booking or reinstate them.'
  );
  assert.equal(
    archivedAssetsRefusal({
      titles: ["Cam A"],
      fix: "remove-from-booking",
      canReinstate: false,
    }),
    '"Cam A" is archived. Remove it from the booking or ask an admin to reinstate it.'
  );
});

test("left-out counts agree in number", () => {
  assert.equal(archivedAssetsLeftOut(1), "1 archived asset was left out.");
  assert.equal(archivedAssetsLeftOut(3), "3 archived assets were left out.");
});

test("a copied booking names the models it reserved short", () => {
  assert.equal(
    modelReservationsReduced([
      { assetModelName: "Camera", requested: 10, reserved: 6 },
    ]),
    "Only 6 of 10 × Camera could be reserved for the new dates."
  );
  assert.equal(
    modelReservationsReduced([
      { assetModelName: "Tripod", requested: 4, reserved: 0 },
    ]),
    "None of the 4 × Tripod could be reserved for the new dates."
  );
  assert.equal(
    modelReservationsReduced([
      { assetModelName: "Camera", requested: 10, reserved: 6 },
      { assetModelName: "Tripod", requested: 4, reserved: 0 },
    ]),
    "Fewer units are free for the new dates, so 2 models were reserved short: Camera (6 of 10), Tripod (0 of 4)."
  );
  assert.equal(
    modelReservationsReduced(
      ["A", "B", "C", "D", "E"].map((assetModelName) => ({
        assetModelName,
        requested: 2,
        reserved: 1,
      }))
    ),
    "Fewer units are free for the new dates, so 5 models were reserved short: A (1 of 2), B (1 of 2), C (1 of 2) and 2 more."
  );
});

test("a reservation that failed is worded as an error, not a shortfall", () => {
  assert.equal(
    modelReservationsReduced([
      { assetModelName: "Camera", requested: 4, reserved: 0, failed: true },
    ]),
    "Could not reserve 4 × Camera. Try again from the booking."
  );
  assert.equal(
    modelReservationsReduced([
      { assetModelName: "Camera", requested: 10, reserved: 6 },
      { assetModelName: "Tripod", requested: 2, reserved: 0, failed: true },
      { assetModelName: "Lens", requested: 1, reserved: 0, failed: true },
    ]),
    "Only 6 of 10 × Camera could be reserved for the new dates. Could not reserve 2 models (2 × Tripod, 1 × Lens). Try again from the booking."
  ); // Twenty models from one failed batch still fit in a toast: the first three
  // are named with their quantities, the rest counted.
  assert.equal(
    modelReservationsReduced(
      ["A", "B", "C", "D", "E"].map((assetModelName) => ({
        assetModelName,
        requested: 2,
        reserved: 0,
        failed: true,
      }))
    ),
    "Could not reserve 5 models (2 × A, 2 × B, 2 × C and 2 more). Try again from the booking."
  );
});

test("a kit with no active asset says whether it is empty or only archived", () => {
  assert.equal(
    kitsWithoutActiveAssetsRefusal({
      kits: [{ name: "Camera Kit", hasArchivedAssets: true }],
      action: "custody",
    }),
    'Kit "Camera Kit" holds only archived assets, so there is nothing to put into custody. Add an active asset to it, or have an admin reinstate one.'
  );
  assert.equal(
    kitsWithoutActiveAssetsRefusal({
      kits: [{ name: "Camera Kit", hasArchivedAssets: false }],
      action: "booking",
    }),
    'Kit "Camera Kit" has no assets, so there is nothing to book. Add assets to it first.'
  );
  assert.equal(
    kitsWithoutActiveAssetsRefusal({
      kits: ["A", "B", "C", "D"].map((name) => ({
        name,
        hasArchivedAssets: true,
      })),
      action: "custody",
    }),
    '4 kits have no active assets, so there is nothing to put into custody: "A", "B", "C" and 1 more. Add active assets to them first.'
  );
  assert.equal(
    kitWithoutActiveAssetsReason({
      hasArchivedAssets: true,
      action: "booking",
    }),
    "This kit holds only archived assets. Add an active asset to book this kit."
  );
  assert.equal(
    kitWithoutActiveAssetsReason({
      hasArchivedAssets: false,
      action: "custody",
    }),
    "This kit has no assets. Add assets to assign custody."
  );
});

test("the declarable booking methods are BOOKING_METHOD's values, never quick", () => {
  // The server validates the request field against the tuple and the app sends
  // BOOKING_METHOD values, so the two must list the same words.
  assert.deepEqual(
    [...CLIENT_DECLARED_BOOKING_METHODS].sort(),
    Object.values(BOOKING_METHOD).sort()
  );
  assert.equal(CLIENT_DECLARED_BOOKING_METHODS.includes("quick"), false);
});

test("a typed delete confirmation matches its name loosely but never blank", () => {
  // Case, edge whitespace and doubled spaces do not decide a delete.
  assert.equal(
    deleteConfirmationMatches("  camera   kit ", "Camera Kit"),
    true
  );
  // A composed é (NFC) and a decomposed one (NFD, as macOS can type it).
  assert.equal(deleteConfirmationMatches("Résumé", "Résumé"), true);
  // Counts are compared as text.
  assert.equal(deleteConfirmationMatches("12", 12), true);
  assert.equal(deleteConfirmationMatches(" 12 ", 12), true);
  // A different name, a prefix or a different count is refused.
  assert.equal(deleteConfirmationMatches("Camera", "Camera Kit"), false);
  assert.equal(deleteConfirmationMatches("11", 12), false);
  // Nothing typed never unlocks, whatever the name.
  assert.equal(deleteConfirmationMatches("", "Camera Kit"), false);
  assert.equal(deleteConfirmationMatches(undefined, "Camera Kit"), false);
  assert.equal(deleteConfirmationMatches("", ""), false);
  assert.equal(deleteConfirmationMatches("   ", "  "), false);
});

test("a nameless item is confirmed by typing the word delete", () => {
  for (const name of ["", "   ", "\u200B"]) {
    assert.equal(deleteConfirmationMatches("Delete ", name), true);
    assert.equal(deleteConfirmationMatches("delete", name), true);
    assert.equal(deleteConfirmationMatches("", name), false);
    assert.equal(deleteConfirmationMatches("  ", name), false);
    assert.equal(deleteConfirmationMatches(undefined, name), false);
  }
  // An item with a name still asks for the name, not the word.
  assert.equal(deleteConfirmationMatches("delete", "Camera Kit"), false);
});

test("what to type is the name or count, or the word delete for a nameless item", () => {
  assert.equal(deleteConfirmationTarget("Camera Kit"), "Camera Kit");
  assert.equal(deleteConfirmationTarget(12), "12");
  for (const name of ["", "   ", "\u200B", "\uFEFF "]) {
    assert.equal(deleteConfirmationTarget(name), "delete");
  }
});

test("an invisible character between a letter and its accent still matches the composed letter", () => {
  // "Cafe" + zero-width space + combining acute, shown as "Café"
  assert.equal(
    deleteConfirmationMatches("Caf\u00E9", "Cafe\u200B\u0301"),
    true
  );
  assert.equal(deleteConfirmationMatches("Cafe\u0301", "Caf\u00E9"), true);
});

test("invisible format characters in a stored name need not be typed", () => {
  // Zero-width space, non-joiner and joiner, and a byte order mark: none can
  // be seen in the instruction, so none is asked for.
  assert.equal(deleteConfirmationMatches("CameraKit", "Camera\u200BKit"), true);
  assert.equal(deleteConfirmationMatches("Tripod", "Tripod\u200B"), true);
  assert.equal(deleteConfirmationMatches("CameraKit", "Camera\u200CKit"), true);
  assert.equal(deleteConfirmationMatches("CameraKit", "Camera\u200DKit"), true);
  assert.equal(deleteConfirmationMatches("CameraKit", "Camera\uFEFFKit"), true);
  assert.equal(
    deleteConfirmationMatches("Camera Kit", "Camera \u200BKit"),
    true
  );
  // A pasted name that carries the character matches as well.
  assert.equal(
    deleteConfirmationMatches("Camera\u200BKit", "Camera\u200BKit"),
    true
  );
  assert.equal(deleteConfirmationMatches("Camera", "Camera\u200BKit"), false);
  // Soft hyphen, word joiner and a left-to-right mark are invisible too.
  assert.equal(deleteConfirmationMatches("CameraKit", "Camera\u00ADKit"), true);
  assert.equal(deleteConfirmationMatches("CameraKit", "Camera\u2060Kit"), true);
  assert.equal(deleteConfirmationMatches("CameraKit", "\u200ECameraKit"), true);
});

test("the confirmation field name is the one the bulk endpoints read", () => {
  assert.equal(DELETE_CONFIRMATION_FIELD, "confirmation");
  assert.equal(normalizeDeleteConfirmation(null), "");
});

test("each delete consequence says it is permanent", () => {
  for (const text of Object.values(DELETE_CONSEQUENCE_LABELS)) {
    assert.match(text, /permanently deletes/);
    assert.match(text, /This cannot be undone\.$/);
    // House rule: no em or en dashes in user-facing strings.
    assert.doesNotMatch(text, /[\u2013\u2014]/);
  }
});

test("a withheld custodian is a name, never the empty answer", () => {
  // Clients render `null` as "no custodian" and this string as "hidden", so it
  // must stay a non-empty string a row can carry in the name slot.
  assert.equal(typeof WITHHELD_CUSTODIAN_NAME, "string");
  assert.ok(WITHHELD_CUSTODIAN_NAME.trim().length > 0);
});

/** Formatters that show which one was used. */
const format = {
  dateTime: (value) => `dt(${new Date(value).toISOString().slice(0, 16)})`,
  // A year-only request returns the year; a tile request returns s(...), with
  // the year only when the caller asked for one.
  custom: (value, options) => {
    const iso = new Date(value).toISOString();
    if (!options.month) return iso.slice(0, 4);
    return `s(${iso.slice(options.year ? 0 : 5, 16)})`;
  },
};
const NOW = new Date("2026-10-28T12:00:00Z");
const describe = (photo) => describeAuditPhoto(photo, { format, now: NOW });

test("a camera photo taken just before upload is quiet: icon, date and time, no flag", () => {
  const photo = describe({
    captureSource: "CAMERA",
    capturedAt: "2026-10-28T10:56:00Z",
    createdAt: "2026-10-28T10:58:00Z",
  });

  assert.equal(photo.source, "CAMERA");
  assert.equal(photo.short, "s(10-28T10:56)");
  assert.equal(photo.flag, null);
  assert.equal(
    photo.detail,
    "Shelf app camera · dt(2026-10-28T10:56) · 2 min before upload"
  );
});

test("a photo taken days before its upload is an old photo", () => {
  const photo = describe({
    captureSource: "LIBRARY",
    capturedAt: "2026-10-01T06:30:00Z",
    createdAt: "2026-10-28T10:52:00Z",
  });

  assert.equal(photo.flag, "OLD_PHOTO");
  assert.equal(photo.flagLabel, "Old photo");
  assert.equal(
    photo.detail,
    "Photo library · file says dt(2026-10-01T06:30) · 27 days before upload"
  );
});

test("a photo taken a year before upload is old, whatever the audit knows", () => {
  // why: the upload is the only reference, so a photo needs nothing but its
  // own two times to be checked.
  const photo = describe({
    captureSource: "LIBRARY",
    capturedAt: "2025-10-28T09:00:00Z",
    createdAt: "2026-10-28T09:00:00Z",
  });

  assert.equal(photo.flag, "OLD_PHOTO");
});

test("the gap reads in seconds, hours or days as it grows", () => {
  const gap = (capturedAt) =>
    describe({
      captureSource: "CAMERA",
      capturedAt,
      createdAt: "2026-10-28T10:00:00Z",
    }).detail.split(" · ")[2];

  assert.equal(gap("2026-10-28T09:59:30Z"), "under a minute before upload");
  assert.equal(gap("2026-10-28T05:00:00Z"), "5 h before upload");
  assert.equal(gap("2026-10-25T10:00:00Z"), "3 days before upload");
});

test("an upload from an app version that does not say how is still checked", () => {
  // why: older app versions send no source and, after their HEIC to JPEG
  // conversion, no date. The server stores PHONE for them, so they are not
  // mistaken for photos from before capture times were read.
  const photo = describe({
    captureSource: "PHONE",
    capturedAt: null,
    createdAt: "2026-10-28T10:52:00Z",
  });

  assert.equal(photo.sourceLabel, "Phone app");
  assert.equal(photo.flag, "NO_DATE");
});

test("a photo taken the evening before its upload is not flagged", () => {
  assert.equal(
    describe({
      captureSource: "LIBRARY",
      capturedAt: "2026-10-27T20:00:00Z",
      createdAt: "2026-10-28T10:52:00Z",
    }).flag,
    null
  );
});

test("a photo is old only once it was taken more than a day before its upload", () => {
  const flagFor = (capturedAt) =>
    describe({
      captureSource: "LIBRARY",
      capturedAt,
      createdAt: "2026-10-28T12:00:00Z",
    }).flag;

  assert.equal(flagFor("2026-10-27T13:00:00Z"), null); // 23 h
  assert.equal(flagFor("2026-10-27T12:00:00Z"), null); // exactly a day
  assert.equal(flagFor("2026-10-27T11:00:00Z"), "OLD_PHOTO"); // 25 h
});

test("the year shows only when the photo is from another year than its upload or today", () => {
  assert.equal(
    describe({
      captureSource: "LIBRARY",
      capturedAt: "2025-12-30T10:00:00Z",
      createdAt: "2026-10-28T10:52:00Z",
    }).short,
    "s(2025-12-30T10:00)"
  );
});

test("a new photo with no date is flagged, and never borrows its upload time", () => {
  const photo = describe({
    captureSource: "LIBRARY",
    capturedAt: null,
    createdAt: "2026-10-28T10:52:00Z",
  });

  assert.equal(photo.short, null);
  assert.equal(photo.flag, "NO_DATE");
  assert.equal(photo.detail, "Photo library · time taken unknown");
});

test("a camera photo with no EXIF date shows its upload time, and is flagged", () => {
  const photo = describe({
    captureSource: "CAMERA",
    capturedAt: null,
    createdAt: "2026-10-28T10:58:00Z",
  });

  assert.equal(photo.short, "s(10-28T10:58)");
  // why: the official app sends the camera's date, so a camera claim with no
  // date is what a modified client would send with an old, stripped picture.
  assert.equal(photo.flag, "NO_DATE");
  assert.equal(
    photo.detail,
    "Shelf app camera · uploaded dt(2026-10-28T10:58)"
  );
});

test("a photo from before capture times were read shows its upload time, unflagged", () => {
  // why: its date was never looked for. Flagging it would put "No date" on
  // every photo in every audit taken before this release.
  const photo = describe({
    captureSource: null,
    capturedAt: null,
    createdAt: "2026-08-19T16:27:00Z",
  });

  assert.equal(photo.flag, null);
  assert.equal(photo.short, "s(08-19T16:27)");
  assert.equal(photo.detail, "Uploaded dt(2026-08-19T16:27)");
});

test("no age flag without an upload time to measure against", () => {
  const photo = describeAuditPhoto(
    { captureSource: "LIBRARY", capturedAt: "2020-01-01T00:00:00Z" },
    { format, now: NOW }
  );

  assert.equal(photo.flag, null);
});

test("audit photo labels carry no dashes", () => {
  assert.deepEqual(Object.keys(AUDIT_PHOTO_SOURCE_LABELS), [
    "CAMERA",
    "LIBRARY",
    "WEB_UPLOAD",
    "PHONE",
  ]);
  for (const text of [
    ...Object.values(AUDIT_PHOTO_SOURCE_LABELS),
    ...Object.values(AUDIT_PHOTO_FLAG_LABELS),
    AUDIT_PHOTO_KEY,
  ]) {
    assert.doesNotMatch(text, /[\u2013\u2014]/);
  }
});

test("the printed key names every way a photo can reach Shelf", () => {
  for (const label of Object.values(AUDIT_PHOTO_SOURCE_LABELS)) {
    assert.ok(
      AUDIT_PHOTO_KEY.toLowerCase().includes(label.toLowerCase()),
      label
    );
  }
});

test("auditCountLabel: individual assets get no label", () => {
  assert.equal(
    auditCountLabel({ status: "FOUND", expectedQuantity: null }),
    null
  );
});

test("auditCountLabel: words each state of a quantity row", () => {
  const row = { expectedQuantity: 14, foundQuantity: 8 };
  assert.equal(
    auditCountLabel({ ...row, status: "FOUND" }, "pcs"),
    "8 of 14 pcs"
  );
  assert.equal(
    auditCountLabel({ ...row, status: "UNEXPECTED" }, "pcs"),
    "8 pcs counted"
  );
  assert.equal(
    auditCountLabel({
      status: "FOUND",
      expectedQuantity: 14,
      foundQuantity: null,
    }),
    "Not counted"
  );
  assert.equal(
    auditCountLabel({ status: "MISSING", expectedQuantity: 14 }, "pcs"),
    "0 of 14 pcs"
  );
  assert.equal(
    auditCountLabel({ status: "PENDING", expectedQuantity: 14 }),
    "14 units expected"
  );
});

test("auditCountLabel: the default unit literal is no unit, zero is a count", () => {
  assert.equal(
    auditCountLabel(
      { status: "FOUND", expectedQuantity: 14, foundQuantity: 0 },
      "units"
    ),
    "0 of 14"
  );
});

test("auditCountLabel: a surplus says how many more than expected", () => {
  assert.equal(
    auditCountLabel(
      { status: "FOUND", expectedQuantity: 14, foundQuantity: 16 },
      "pcs"
    ),
    "16 of 14 pcs (+2)"
  );
});

test("archiveAssetBlockedReason names the first thing that stops an archive", () => {
  const state = {
    isQuantityTracked: false,
    isInUse: false,
    isInUnavailableKit: false,
  };
  assert.equal(archiveAssetBlockedReason(state), null);
  assert.equal(
    archiveAssetBlockedReason({ ...state, isInUnavailableKit: true }),
    "This asset is part of a kit that's currently in use."
  );
  assert.equal(
    archiveAssetBlockedReason({
      ...state,
      isInUse: true,
      isInUnavailableKit: true,
    }),
    "Check the asset in and release any custody before archiving it."
  );
  assert.equal(
    archiveAssetBlockedReason({
      isQuantityTracked: true,
      isInUse: true,
      isInUnavailableKit: true,
    }),
    "Quantity-tracked assets can't be archived yet."
  );
});

// ---------------------------------------------------------------------------
// Out of service
// ---------------------------------------------------------------------------

const TAKEN_OUT = new Date("2026-12-01T09:30:00.000Z");

test("archived wins over out of service, with no chip", () => {
  assert.deepEqual(
    assetDisplayState({
      status: "IN_CUSTODY",
      archivedAt: "2026-11-30T10:00:00.000Z",
      outOfServiceAt: TAKEN_OUT,
    }),
    { state: "ARCHIVED", label: "Archived", outOfServiceChip: false }
  );
});

test("out of service replaces Available, from a Date or from JSON", () => {
  for (const outOfServiceAt of [TAKEN_OUT, "2026-12-01T09:30:00.000Z"]) {
    assert.deepEqual(
      assetDisplayState({ status: "AVAILABLE", outOfServiceAt }),
      {
        state: "OUT_OF_SERVICE",
        label: "Out of service",
        outOfServiceChip: false,
      }
    );
  }
});

test("a held asset that is out of service keeps its status and gets the chip", () => {
  assert.deepEqual(
    assetDisplayState({ status: "IN_CUSTODY", outOfServiceAt: TAKEN_OUT }),
    { state: "IN_CUSTODY", label: "In custody", outOfServiceChip: true }
  );
  assert.deepEqual(
    assetDisplayState({ status: "CHECKED_OUT", outOfServiceAt: TAKEN_OUT }),
    { state: "CHECKED_OUT", label: "Checked out", outOfServiceChip: true }
  );
});

test("an asset in service shows its status; stamps an older server omits read as not set", () => {
  assert.deepEqual(
    assetDisplayState({
      status: "AVAILABLE",
      archivedAt: null,
      outOfServiceAt: null,
    }),
    { state: "AVAILABLE", label: "Available", outOfServiceChip: false }
  );
  assert.deepEqual(assetDisplayState({ status: "CHECKED_OUT" }), {
    state: "CHECKED_OUT",
    label: "Checked out",
    outOfServiceChip: false,
  });
});

test("the badge and the chip use the status words and each other's", () => {
  for (const status of ["AVAILABLE", "IN_CUSTODY", "CHECKED_OUT"]) {
    assert.equal(
      ASSET_DISPLAY_STATE_LABELS[status],
      ASSET_STATUS_LABELS[status]
    );
  }
  assert.equal(
    ASSET_CHIP_LABELS.OUT_OF_SERVICE,
    ASSET_DISPLAY_STATE_LABELS.OUT_OF_SERVICE
  );
});

test("the chips and actions are named as the product names them", () => {
  assert.deepEqual(
    { ...ASSET_CHIP_LABELS },
    {
      OUT_OF_SERVICE: "Out of service",
      NOT_BOOKABLE: "Not bookable",
      KIT_HAS_OUT_OF_SERVICE_ASSET: "Has out-of-service asset",
    }
  );
  assert.deepEqual(
    { ...OUT_OF_SERVICE_ACTION_LABELS },
    { TAKE_OUT: "Take out of service", PUT_BACK: "Put back in service" }
  );
});

test("isOutOfService reads the stamp in either app's shape", () => {
  assert.equal(isOutOfService({ outOfServiceAt: TAKEN_OUT }), true);
  assert.equal(
    isOutOfService({ outOfServiceAt: "2026-12-01T09:30:00.000Z" }),
    true
  );
  assert.equal(isOutOfService({ outOfServiceAt: null }), false);
  assert.equal(isOutOfService({}), false);
  assert.equal(isOutOfService(null), false);
  assert.equal(isOutOfService(undefined), false);
});

test("the expected-back date is read by its UTC date, never shifted a day", () => {
  // What Prisma hands over for a @db.Date column, and what JSON carries.
  assert.equal(
    toOutOfServiceDateString(new Date(Date.UTC(2026, 11, 15))),
    "2026-12-15"
  );
  assert.equal(
    toOutOfServiceDateString("2026-12-15T00:00:00.000Z"),
    "2026-12-15"
  );
  assert.equal(toOutOfServiceDateString("2026-12-15"), "2026-12-15");
  assert.equal(toOutOfServiceDateString(null), null);
  assert.equal(toOutOfServiceDateString(undefined), null);
  assert.equal(toOutOfServiceDateString(""), null);
  assert.equal(toOutOfServiceDateString("next week"), null);
});

test("an asset is overdue only once its expected-back date has passed", () => {
  const until = "2026-12-15";
  assert.equal(outOfServiceIsOverdue({ until, today: "2026-12-14" }), false);
  assert.equal(outOfServiceIsOverdue({ until, today: "2026-12-15" }), false);
  assert.equal(outOfServiceIsOverdue({ until, today: "2026-12-16" }), true);
  assert.equal(outOfServiceIsOverdue({ until, today: "2027-01-01" }), true);
  assert.equal(
    outOfServiceIsOverdue({
      until: "2026-12-15T00:00:00.000Z",
      today: "2026-12-16",
    }),
    true
  );
  assert.equal(
    outOfServiceIsOverdue({ until: null, today: "2026-12-16" }),
    false
  );
  assert.equal(
    outOfServiceIsOverdue({ until: undefined, today: "2026-12-16" }),
    false
  );
});

test("overdue never guesses today from an instant", () => {
  assert.throws(
    () =>
      outOfServiceIsOverdue({
        until: "2026-12-15",
        today: "2026-12-16T01:00:00.000Z",
      }),
    TypeError
  );
});

test("the reason bounds are 3 to 200 characters", () => {
  assert.equal(OUT_OF_SERVICE_REASON_MIN_LENGTH, 3);
  assert.equal(OUT_OF_SERVICE_REASON_MAX_LENGTH, 200);
});

test("the API refusal reason is its own wire value, never archived", () => {
  // Old phone builds branch on this value: changing it breaks them.
  assert.equal(OUT_OF_SERVICE_REFUSAL_REASON, "out-of-service");
  assert.notEqual(OUT_OF_SERVICE_REFUSAL_REASON, "archived");
});

test("the out-of-service refusal names the asset, what was refused and the way out", () => {
  assert.equal(
    outOfServiceAssetsRefusal({
      titles: ["Cam A"],
      action: "custody",
      fix: "put-back",
      canPutBack: true,
    }),
    '"Cam A" is out of service and cannot be put into custody. Put it back in service first.'
  );
  assert.equal(
    outOfServiceAssetsRefusal({
      titles: ["Cam A"],
      action: "custody",
      fix: "put-back",
      canPutBack: false,
    }),
    '"Cam A" is out of service and cannot be put into custody. Ask an admin or manager to put it back in service.'
  );
  assert.equal(
    outOfServiceAssetsRefusal({
      titles: ["Cam A"],
      action: "booking",
      fix: "put-back",
      canPutBack: true,
    }),
    '"Cam A" is out of service and cannot be added to a booking. Put it back in service first.'
  );
  assert.equal(
    outOfServiceAssetsRefusal({
      titles: ["Cam A"],
      action: "checkout",
      fix: "remove-from-booking",
      canPutBack: true,
    }),
    '"Cam A" is out of service and cannot be checked out. Remove it from the booking or put it back in service.'
  );
  assert.equal(
    outOfServiceAssetsRefusal({
      titles: ["Cam A"],
      action: "reserve",
      fix: "remove-from-booking",
      canPutBack: false,
    }),
    '"Cam A" is out of service and cannot be reserved. Remove it from the booking or ask an admin or manager to put it back in service.'
  );
});

test("the out-of-service refusal agrees in number and caps the names it lists", () => {
  assert.equal(
    outOfServiceAssetsRefusal({
      titles: ["Cam A", "Cam B"],
      action: "custody",
      fix: "remove-from-list",
      canPutBack: false,
    }),
    '"Cam A" and "Cam B" are out of service and cannot be put into custody. Remove them from the list and try again.'
  );
  assert.equal(
    outOfServiceAssetsRefusal({
      titles: ["A", "B", "C", "D", "E"],
      action: "reserve",
      fix: "remove-from-booking",
      canPutBack: true,
    }),
    '"A", "B", "C", "D" and "E" are out of service and cannot be reserved. Remove them from the booking or put them back in service.'
  );
  assert.equal(
    outOfServiceAssetsRefusal({
      titles: ["A", "B", "C", "D", "E", "F", "G"],
      action: "custody",
      fix: "remove-from-list",
      canPutBack: true,
    }),
    '"A", "B", "C", "D", "E" and 2 more are out of service and cannot be put into custody. Remove them from the list and try again.'
  );
  assert.equal(
    outOfServiceAssetsRefusal({
      titles: ["A", "B", "C"],
      action: "checkout",
      fix: "put-back",
      canPutBack: false,
    }),
    '"A", "B" and "C" are out of service and cannot be checked out. Ask an admin or manager to put them back in service.'
  );
  assert.equal(
    outOfServiceAssetsRefusal({
      titles: [],
      action: "booking",
      fix: "remove-from-list",
      canPutBack: true,
    }),
    "Some of these assets are out of service and cannot be added to a booking. Remove them from the list and try again."
  );
});

test("a kit is refused whole, naming the kit and its out-of-service members", () => {
  assert.equal(
    kitsWithOutOfServiceAssetsRefusal({
      kits: [{ name: "Camera Kit", outOfServiceTitles: ["Lens A"] }],
      action: "custody",
      canPutBack: true,
    }),
    'Kit "Camera Kit" cannot be put into custody because "Lens A" is out of service. Put it back in service or remove it from the kit first.'
  );
  assert.equal(
    kitsWithOutOfServiceAssetsRefusal({
      kits: [{ name: "Camera Kit", outOfServiceTitles: ["Lens A"] }],
      action: "booking",
      canPutBack: false,
    }),
    'Kit "Camera Kit" cannot be added to a booking because "Lens A" is out of service. Ask an admin or manager to put it back in service.'
  );
  assert.equal(
    kitsWithOutOfServiceAssetsRefusal({
      kits: [{ name: "Camera Kit", outOfServiceTitles: ["Lens A", "Lens B"] }],
      action: "checkout",
      canPutBack: false,
    }),
    'Kit "Camera Kit" cannot be checked out because "Lens A" and "Lens B" are out of service. Remove the kit from the booking or ask an admin or manager to put them back in service.'
  );
});

test("several kits are named together with their out-of-service members", () => {
  assert.equal(
    kitsWithOutOfServiceAssetsRefusal({
      kits: [
        { name: "Kit A", outOfServiceTitles: ["Lens A"] },
        {
          name: "Kit B",
          outOfServiceTitles: [
            "Lens B",
            "Lens C",
            "Lens D",
            "Lens E",
            "Lens F",
          ],
        },
      ],
      action: "reserve",
      canPutBack: true,
    }),
    'Kits "Kit A" and "Kit B" cannot be reserved because they hold assets that are out of service: "Lens A", "Lens B", "Lens C", "Lens D", "Lens E" and 1 more. Remove the kits from the booking or put them back in service.'
  );
  assert.equal(
    kitsWithOutOfServiceAssetsRefusal({
      kits: [
        { name: "Kit A", outOfServiceTitles: ["Lens A"] },
        { name: "Kit B", outOfServiceTitles: ["Lens B"] },
      ],
      action: "custody",
      canPutBack: true,
    }),
    'Kits "Kit A" and "Kit B" cannot be put into custody because they hold assets that are out of service: "Lens A" and "Lens B". Put them back in service or remove them from the kits first.'
  );
});

test("a quantity-tracked asset and a repeated change are refused by name", () => {
  assert.equal(
    outOfServiceQuantityTrackedRefusal("Cable pack"),
    '"Cable pack" is quantity-tracked and cannot be taken out of service. Only individually tracked assets can.'
  );
  assert.equal(
    alreadyOutOfServiceRefusal("Cam A"),
    '"Cam A" is already out of service.'
  );
  assert.equal(
    alreadyInServiceRefusal("Cam A"),
    '"Cam A" is already in service.'
  );
});

test("a reinstated asset that is still out of service is told what still holds it back", () => {
  assert.equal(
    reinstatedOutOfServiceSentence({ availableToBook: true }),
    "It is still out of service: put it back in service to book it or give custody."
  );
  // Putting it back would not make it bookable: its switch says no.
  assert.equal(
    reinstatedOutOfServiceSentence({ availableToBook: false }),
    "It is still out of service and marked as unavailable for bookings."
  );
});

test("the out-of-service card says whether the asset comes back bookable, and how", () => {
  assert.equal(
    outOfServiceBookableLine({ availableToBook: true, isKitMember: false }),
    "Comes back available for bookings."
  );
  assert.equal(
    outOfServiceBookableLine({ availableToBook: true, isKitMember: true }),
    "Comes back available for bookings as part of its kit."
  );
  // The switch is off: being in a kit does not change that.
  for (const isKitMember of [true, false]) {
    assert.equal(
      outOfServiceBookableLine({ availableToBook: false, isKitMember }),
      'Comes back not bookable: "Available for bookings" is off.'
    );
  }
});

test("out-of-service wording carries no dashes", () => {
  const sentences = [
    ...Object.values(ASSET_CHIP_LABELS),
    ...Object.values(OUT_OF_SERVICE_ACTION_LABELS),
    ...Object.values(PUT_BACK_IN_SERVICE_RESULT),
    ASSET_DISPLAY_STATE_LABELS.OUT_OF_SERVICE,
    outOfServiceQuantityTrackedRefusal("A"),
    alreadyOutOfServiceRefusal("A"),
    alreadyInServiceRefusal("A"),
    reinstatedOutOfServiceSentence({ availableToBook: true }),
    reinstatedOutOfServiceSentence({ availableToBook: false }),
    outOfServiceBookableLine({ availableToBook: true, isKitMember: false }),
    outOfServiceBookableLine({ availableToBook: true, isKitMember: true }),
    outOfServiceBookableLine({ availableToBook: false, isKitMember: false }),
  ];
  for (const action of ["custody", "booking", "reserve", "checkout"]) {
    for (const canPutBack of [true, false]) {
      for (const fix of [
        "put-back",
        "remove-from-list",
        "remove-from-booking",
      ]) {
        sentences.push(
          outOfServiceAssetsRefusal({
            titles: ["A", "B"],
            action,
            fix,
            canPutBack,
          })
        );
      }
      sentences.push(
        kitsWithOutOfServiceAssetsRefusal({
          kits: [{ name: "K", outOfServiceTitles: ["A"] }],
          action,
          canPutBack,
        })
      );
    }
  }
  assert.equal(sentences.length, 48);
  for (const text of sentences) {
    assert.doesNotMatch(text, /[\u2013\u2014]/);
  }
});

test("the mention picker finds a person by any of their names", () => {
  const terms = [
    "Sam Example",
    "Sam",
    "Example",
    "Sam Example",
    "clx9z3k2p0001abcd1234efgh",
    "Samuel E.",
  ];
  assert.equal(matchMentionTerms(terms, "sam"), "wordStart");
  assert.equal(matchMentionTerms(terms, "EXAMPLE"), "wordStart");
  assert.equal(matchMentionTerms(terms, "samuel"), "wordStart");
  assert.equal(matchMentionTerms(terms, "clx9z"), "wordStart");
  assert.equal(matchMentionTerms(terms, "ampl"), "anywhere");
  assert.equal(matchMentionTerms(terms, "sam ex"), "wordStart");
  assert.equal(matchMentionTerms(terms, "zoe"), null);
  assert.equal(matchMentionTerms(["Sam"], "sam "), null);
  assert.equal(matchMentionTerms(terms, ""), "wordStart");
});

// ---------------------------------------------------------------------------
// kitDisplayState
// ---------------------------------------------------------------------------

test("an available kit with an out-of-service member reads Out of service, with no chip", () => {
  assert.deepEqual(
    kitDisplayState({ status: "AVAILABLE", outOfServiceMemberCount: 1 }),
    {
      state: "OUT_OF_SERVICE",
      label: "Out of service",
      outOfServiceChip: false,
    }
  );
});

test("a held kit with an out-of-service member keeps its status and gets the chip", () => {
  for (const [status, label] of [
    ["IN_CUSTODY", "In custody"],
    ["CHECKED_OUT", "Checked out"],
    ["PARTIALLY_CHECKED_IN", "Already checked in"],
  ]) {
    assert.deepEqual(kitDisplayState({ status, outOfServiceMemberCount: 2 }), {
      state: status,
      label: KIT_STATUS_LABELS[status],
      outOfServiceChip: true,
    });
    assert.equal(KIT_STATUS_LABELS[status], label);
  }
});

test("a kit with no out-of-service member shows its status", () => {
  for (const status of Object.keys(KIT_STATUS_LABELS)) {
    assert.deepEqual(kitDisplayState({ status, outOfServiceMemberCount: 0 }), {
      state: status,
      label: KIT_STATUS_LABELS[status],
      outOfServiceChip: false,
    });
  }
});

test("a kit and an asset that are out of service read the same", () => {
  assert.equal(
    kitDisplayState({ status: "AVAILABLE", outOfServiceMemberCount: 1 }).label,
    assetDisplayState({ status: "AVAILABLE", outOfServiceAt: new Date() }).label
  );
});

test("a kit's out-of-service members are named up to five, then counted", () => {
  assert.equal(outOfServiceMemberNames(["A"]), "A");
  assert.equal(
    outOfServiceMemberNames(["A", "B", "C", "D", "E"]),
    "A, B, C, D, E"
  );
  assert.equal(
    outOfServiceMemberNames(["A", "B", "C", "D", "E", "F"]),
    "A, B, C, D, E and 1 more"
  );
  assert.equal(
    outOfServiceMemberNames(["A", "B", "C", "D", "E", "F", "G"]),
    "A, B, C, D, E and 2 more"
  );
});

// ---------------------------------------------------------------------------
// Report an issue
// ---------------------------------------------------------------------------

test("the problem report length messages name the bounds the way people write numbers", () => {
  assert.equal(
    PROBLEM_REPORT_MESSAGES.TOO_SHORT,
    "Describe the issue in at least 3 characters."
  );
  assert.equal(
    PROBLEM_REPORT_MESSAGES.TOO_LONG,
    "Keep the description to 1,000 characters or fewer."
  );
});

test("the problem report prompt names who is told, up to the asset's name", () => {
  assert.equal(
    problemReportPrompt("owners, administrators and managers"),
    "Tell the owners, administrators and managers of this workspace what is wrong with"
  );
});

test("the problem report confirmation says who is emailed, or that nobody is", () => {
  assert.equal(
    problemReportSentMessage({
      emailed: true,
      audience: "owners, administrators and managers",
    }),
    "The issue is saved in the asset's history and is being emailed to the owners, administrators and managers of this workspace."
  );
  assert.equal(
    problemReportSentMessage({ emailed: false, audience: "owners" }),
    "The issue is saved in the asset's history. No email was sent."
  );
});

test("problem report wording carries no dashes", () => {
  const sentences = [
    ...Object.values(PROBLEM_REPORT_LABELS),
    ...Object.values(PROBLEM_REPORT_MESSAGES),
    problemReportPrompt("owners"),
    problemReportSentMessage({ emailed: true, audience: "owners" }),
    problemReportSentMessage({ emailed: false, audience: "owners" }),
  ];
  assert.equal(sentences.length, 13);
  for (const text of sentences) {
    assert.doesNotMatch(text, /[\u2013\u2014]/);
  }
});

test("one late unit is described in the singular", () => {
  assert.deepEqual(
    describeUnitsNotReturned({ count: 1, bookingCount: 1, needed: false }),
    {
      lead: "1 of the available units is still out on a booking that should have ended",
      tail: "It is expected back before this booking starts.",
    }
  );
});

test("several late units on several bookings are described in the plural", () => {
  assert.deepEqual(
    describeUnitsNotReturned({ count: 2, bookingCount: 2, needed: false }),
    {
      lead: "2 of the available units are still out on bookings that should have ended",
      tail: "They are expected back before this booking starts.",
    }
  );
});

test("a reservation that cannot be filled without the late units says so", () => {
  assert.equal(
    describeUnitsNotReturned({ count: 2, bookingCount: 0, needed: true }).tail,
    "This reservation needs them back before it starts."
  );
  assert.equal(
    describeUnitsNotReturned({ count: 1, bookingCount: 0, needed: true }).tail,
    "This reservation needs it back before it starts."
  );
});

test("the plain sentence names the late bookings only when it is given them", () => {
  assert.equal(
    unitsNotReturnedSentence({
      count: 2,
      bookingNames: ["Booking A", "Booking B"],
      needed: false,
    }),
    "2 of the available units are still out on bookings that should have ended: Booking A, Booking B. They are expected back before this booking starts."
  );
  assert.equal(
    unitsNotReturnedSentence({ count: 1, bookingNames: [], needed: true }),
    "1 of the available units is still out on a booking that should have ended. This reservation needs it back before it starts."
  );
});

test("the short late-units label counts the units", () => {
  assert.equal(unitsNotReturnedLabel(2), "2 not returned yet");
  assert.equal(UNITS_NOT_RETURNED_TITLE, "Available, but not back yet");
});

test("a reservation needs the late units once it passes the units that are back", () => {
  // Three free, one of them late: two are on the shelf.
  const pool = { available: 3, lateUnits: 1 };
  assert.equal(reservationNeedsLateUnits({ ...pool, footprint: 2 }), false);
  assert.equal(reservationNeedsLateUnits({ ...pool, footprint: 3 }), true);
  assert.equal(
    reservationNeedsLateUnits({ ...pool, footprint: 1, quantity: 2 }),
    true
  );
  // No late unit, nothing to depend on, however full the pool is.
  assert.equal(
    reservationNeedsLateUnits({ available: 1, lateUnits: 0, footprint: 5 }),
    false
  );
});
