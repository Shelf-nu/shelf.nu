/**
 * Out of service on the phone: which state a badge shows, what an asset's
 * card says, which action a member is offered, how a refused scan row is
 * marked, and the sentences the asset screen shows around taking an asset out
 * of service and putting it back.
 *
 * An out-of-service asset (`outOfServiceAt` set) takes nothing new: no custody,
 * no booking, no check-out. Anything already running can still end, so
 * release and check-in are never refused. The display rules and the refusal
 * sentences come from `@shelf/labels` (`assetDisplayState`, `kitDisplayState`,
 * `outOfServiceAssetsRefusal`, `kitsWithOutOfServiceAssetsRefusal`), shared
 * with the web. Everything here is cosmetic: the server refuses every new
 * start on the write (`assertAssetsAreInService` and
 * `assertKitsHaveNoOutOfServiceAssets` in the webapp).
 *
 * MIRROR: {@link bookingsHoldingAssetSentence} and
 * {@link takeOutOfServiceResult} copy the web's wording in
 * `apps/webapp/app/components/assets/take-out-of-service-dialog.tsx`
 * (`bookingsHoldingAssetSentence`) and
 * `apps/webapp/app/modules/asset/out-of-service-messages.ts`. The put-back
 * result and the out-of-service sentence of {@link reinstateConfirmMessage}
 * come from `@shelf/labels`, shared with the web.
 * {@link outOfServiceReasonError} mirrors the length rules of
 * `outOfServiceReasonSchema` in
 * `apps/webapp/app/modules/asset/out-of-service-schema.ts`; the server's own
 * answer is shown when it differs. Extraction target: `@shelf/labels`.
 *
 * This module must stay free of React Native, Expo and `@/` imports: its test
 * runs under Node's test runner.
 *
 * @see ./out-of-service.test.ts
 * @see {@link file://./archived-assets.ts} the archived counterpart
 * @see {@link file://../components/asset-status-badge.tsx} the badge
 */

import { calendarDayKey } from "@shelf/datetime";
import {
  ASSET_CHIP_LABELS,
  ASSET_DISPLAY_STATE_LABELS,
  ASSET_STATUS_LABELS,
  KIT_STATUS_LABELS,
  OUT_OF_SERVICE_ACTION_LABELS,
  OUT_OF_SERVICE_REASON_MAX_LENGTH,
  OUT_OF_SERVICE_REASON_MIN_LENGTH,
  OUT_OF_SERVICE_REFUSAL_REASON,
  PUT_BACK_IN_SERVICE_RESULT,
  assetDisplayState,
  isOutOfService,
  kitDisplayState,
  kitsWithOutOfServiceAssetsRefusal,
  outOfServiceAssetsRefusal,
  outOfServiceBookableLine,
  outOfServiceIsOverdue,
  reinstatedOutOfServiceSentence,
  type AssetStatusKey,
} from "@shelf/labels";

import type { TakeOutOfServicePayload } from "./api/types";
import { formatStatus } from "./constants";
import { isIndividualKitMember } from "./kit-member-custody";

/** The asset fields a status badge reads. */
export type AssetBadgeInputs = {
  /** The asset's live status, as the server sends it. */
  status: string;
  /** Absent (an older server) reads as active. */
  archivedAt?: string | null;
  /** Absent (a server without the state) reads as in service. */
  outOfServiceAt?: string | null;
};

/** The kit facts a status badge reads. */
export type KitBadgeInputs = {
  /** The kit's status, as the server sends it. */
  status: string;
  /** An active member is out of service. Archived members never count. */
  hasOutOfServiceMember: boolean;
};

/** What a status badge draws. */
export type StatusBadgeState = {
  /** The palette key: a status, `ARCHIVED` or `OUT_OF_SERVICE`. */
  state: string;
  /** The words in the badge. */
  label: string;
  /**
   * True when a red chip sits beside the badge: "Out of service" for an asset,
   * "Has out-of-service asset" for a kit.
   */
  outOfServiceChip: boolean;
};

/**
 * Whether a status is one this build knows. A newer server could send another.
 *
 * @param status - The status string from the payload
 */
function isAssetStatusKey(status: string): status is AssetStatusKey {
  return Object.prototype.hasOwnProperty.call(ASSET_STATUS_LABELS, status);
}

/**
 * The kit form of {@link isAssetStatusKey}.
 *
 * @param status - The status string from the payload
 */
function isKitStatusKey(
  status: string
): status is keyof typeof KIT_STATUS_LABELS {
  return Object.prototype.hasOwnProperty.call(KIT_STATUS_LABELS, status);
}

/**
 * Which state an asset's badge shows, by the shared display rule: Archived
 * wins; Out of service replaces Available; an asset in custody or checked out
 * keeps its status and gets the chip.
 *
 * A status this build does not know keeps the server's own word (named by
 * `formatStatus`), with the chip when the asset is out of service, rather than
 * disappearing.
 *
 * @param asset - The status and the two state stamps
 * @returns The palette key, the words, and whether the chip shows
 */
export function assetBadgeState(asset: AssetBadgeInputs): StatusBadgeState {
  const { status, archivedAt, outOfServiceAt } = asset;
  if (isAssetStatusKey(status)) {
    const display = assetDisplayState({ status, archivedAt, outOfServiceAt });
    return {
      state: display.state,
      label: display.label,
      outOfServiceChip: display.outOfServiceChip,
    };
  }
  if (archivedAt) {
    return {
      state: "ARCHIVED",
      label: ASSET_DISPLAY_STATE_LABELS.ARCHIVED,
      outOfServiceChip: false,
    };
  }
  return {
    state: status,
    label: formatStatus(status),
    outOfServiceChip: isOutOfService(asset),
  };
}

/**
 * The words for an asset's state, in reading order: the badge label, then
 * "Out of service" when the chip shows. Screens join them for a screen-reader
 * label (", ") or a meta line (" • ").
 *
 * @param asset - The status and the two state stamps
 * @returns One or two phrases
 */
export function assetStateWords(asset: AssetBadgeInputs): string[] {
  const badge = assetBadgeState(asset);
  return badge.outOfServiceChip
    ? [badge.label, ASSET_DISPLAY_STATE_LABELS.OUT_OF_SERVICE]
    : [badge.label];
}

/**
 * Which state a kit's badge shows, by the shared display rule: an available
 * kit with an out-of-service member reads "Out of service"; a kit in custody
 * or checked out keeps its status and gets the chip.
 *
 * A status this build does not know keeps the server's own word, as in
 * {@link assetBadgeState}.
 *
 * @param kit - The kit's status and whether a member is out of service
 * @returns The palette key, the words, and whether the chip shows
 */
export function kitBadgeState({
  status,
  hasOutOfServiceMember,
}: KitBadgeInputs): StatusBadgeState {
  if (isKitStatusKey(status)) {
    return kitDisplayState({
      status,
      outOfServiceMemberCount: hasOutOfServiceMember ? 1 : 0,
    });
  }
  return {
    state: status,
    label: formatStatus(status),
    outOfServiceChip: hasOutOfServiceMember,
  };
}

/**
 * The words for a kit's state, in reading order: the badge label, then "Has
 * out-of-service asset" when the chip shows. Joined as
 * {@link assetStateWords} is.
 *
 * @param kit - The kit's status and whether a member is out of service
 * @returns One or two phrases
 */
export function kitStateWords(kit: KitBadgeInputs): string[] {
  const badge = kitBadgeState(kit);
  return badge.outOfServiceChip
    ? [badge.label, ASSET_CHIP_LABELS.KIT_HAS_OUT_OF_SERVICE_ASSET]
    : [badge.label];
}

/**
 * A scan-list row's state words. A row keeps the archived and out-of-service
 * facts as flags rather than stamps, so this turns them back into the badge's
 * inputs. The words only describe the row; which modes refuse it is decided by
 * the blockers in `batch-blockers.ts`.
 *
 * @param row - The row's type, live status and flags
 * @returns One or two phrases, as {@link assetStateWords} and
 *   {@link kitStateWords} give them
 */
export function scanRowStateWords(row: {
  type: "asset" | "kit";
  status: string;
  archived?: boolean;
  outOfService?: boolean;
  /** Kits only: an active member is out of service. */
  hasOutOfServiceAssets?: boolean;
}): string[] {
  if (row.type === "kit") {
    return kitStateWords({
      status: row.status,
      hasOutOfServiceMember: row.hasOutOfServiceAssets === true,
    });
  }
  // The flags stand for "a stamp is set"; the badge reads only whether it is.
  const SET = "set";
  return assetStateWords({
    status: row.status,
    archivedAt: row.archived ? SET : null,
    outOfServiceAt: row.outOfService ? SET : null,
  });
}

/**
 * The state an audit row names first on its meta line, or null for none. The
 * row keeps its audit outcome as its badge; that the asset is archived or out
 * of service is said beside it, archived first, as the badge rule orders them.
 *
 * @param row - An expected asset or a scan, as the audit detail sends it
 * @returns "Archived", "Out of service", or null
 */
export function auditRowStateWord(row: {
  archivedAt?: string | null;
  outOfServiceAt?: string | null;
}): string | null {
  if (row.archivedAt) return ASSET_DISPLAY_STATE_LABELS.ARCHIVED;
  if (isOutOfService(row)) return ASSET_DISPLAY_STATE_LABELS.OUT_OF_SERVICE;
  return null;
}

/**
 * The members of a kit that are out of service, as kit payloads list them.
 * An older server does not send the list; that reads as none.
 *
 * @param kit - Anything carrying `outOfServiceAssets`
 * @returns The list, empty when absent
 */
export function kitOutOfServiceAssets<T>(kit: {
  outOfServiceAssets?: readonly T[];
}): readonly T[] {
  return kit.outOfServiceAssets ?? [];
}

/**
 * Whether the booking picker holds a row back from being picked: an asset
 * that is out of service or has no units free, or a kit holding an
 * out-of-service member (a kit is booked whole). A row already selected is
 * never held back, so it can still be deselected.
 *
 * @param row.selected - Whether the row is in the selection
 * @param row.outOfService - The asset is out of service, or the kit holds one
 * @param row.noneFree - A quantity-tracked asset has no units free
 * @returns True when the row is shown disabled
 */
export function heldBackInPicker({
  selected,
  outOfService,
  noneFree = false,
}: {
  selected: boolean;
  outOfService: boolean;
  noneFree?: boolean;
}): boolean {
  return !selected && (outOfService || noneFree);
}

/**
 * A kit's active members that are out of service, for a kit payload that lists
 * every member with its stamps (the kit detail screen). Archived members never
 * count: a kit leaves them out of custody and bookings.
 *
 * @param members - Every member of the kit, archived ones included
 * @returns The active out-of-service members, in the order given
 */
export function activeOutOfServiceMembers<
  T extends { archivedAt?: string | null; outOfServiceAt?: string | null },
>(members: readonly T[]): T[] {
  return members.filter(
    (member) => !member.archivedAt && isOutOfService(member)
  );
}

/** What the asset screen's out-of-service card shows. */
export type OutOfServiceCard = {
  /** Why it is out of service; null when the payload has no reason. */
  reason: string | null;
  /** When it was taken out (ISO), for the "Since" line. */
  since: string;
  /**
   * Who took it out, by display name, for the "By" line. Null once that
   * member is gone, or from a server that does not send it: the line is then
   * left out, as on the web card.
   */
  by: string | null;
  /**
   * When it is expected back, a bare `YYYY-MM-DD` to format as a calendar
   * date, never as an instant. Null when no date was given.
   */
  expectedBack: string | null;
  /** True once the expected-back date has passed. */
  overdue: boolean;
  /**
   * Whether the asset comes back available for bookings, in the web card's
   * words. Null, and the line left out, for an archived asset (it cannot be
   * booked either way) and when the server does not send the switch.
   */
  comesBack: string | null;
};

/**
 * The out-of-service card for an asset, or null while it is in service.
 *
 * The expected-back date passes at midnight in the member's preference zone,
 * as on the web card (`getTodayInUserTimezone`), never at the device's.
 *
 * @param asset - The asset's out-of-service fields, and what decides whether
 *   it comes back bookable
 * @param clock.now - The current time
 * @param clock.timeZone - The member's preference zone (`prefs.timeZone`)
 * @returns The card's content, or null
 */
export function outOfServiceCard(
  asset: {
    outOfServiceAt?: string | null;
    outOfServiceReason?: string | null;
    outOfServiceUntil?: string | null;
    outOfServiceByName?: string | null;
    archivedAt?: string | null;
    availableToBook?: boolean;
    type?: string;
    kit?: { id: string } | null;
  },
  { now, timeZone }: { now: Date; timeZone: string }
): OutOfServiceCard | null {
  if (!asset.outOfServiceAt) return null;
  const expectedBack = asset.outOfServiceUntil ?? null;
  const { archivedAt, availableToBook } = asset;
  return {
    reason: asset.outOfServiceReason ?? null,
    since: asset.outOfServiceAt,
    // Absent on a server that does not send it: no "By" line, as when the
    // member is gone.
    by: asset.outOfServiceByName ?? null,
    expectedBack,
    overdue: outOfServiceIsOverdue({
      until: expectedBack,
      today: calendarDayKey(now, timeZone),
    }),
    comesBack:
      archivedAt || availableToBook === undefined
        ? null
        : outOfServiceBookableLine({
            availableToBook,
            isKitMember: isIndividualKitMember(asset),
          }),
  };
}

/** The two out-of-service actions the asset screen can offer. */
export type OutOfServiceAction = "take-out" | "put-back";

/**
 * Which out-of-service action an asset screen offers, or null for none.
 *
 * Only members holding `asset: out-of-service` (owners, admins, managers) get
 * one. An archived asset is frozen, so it gets neither. A payload without the
 * `outOfServiceAt` key comes from a server that does not know the state, whose
 * routes would not answer. Only individual assets can be taken out; one that
 * is already out can always be put back.
 *
 * @param args.canManage - Whether the member holds `asset: out-of-service`
 * @param args.asset - The asset as the detail payload sends it
 * @returns The action, or null
 */
export function outOfServiceActionFor({
  canManage,
  asset,
}: {
  canManage: boolean;
  asset: {
    archivedAt?: string | null;
    outOfServiceAt?: string | null;
    type?: string;
  };
}): OutOfServiceAction | null {
  if (!canManage || asset.archivedAt) return null;
  if (!("outOfServiceAt" in asset)) return null;
  if (isOutOfService(asset)) return "put-back";
  return asset.type === "QUANTITY_TRACKED" ? null : "take-out";
}

/** One entry of the asset screen's "More" menu. */
export type AssetMoreMenuItem = {
  key: OutOfServiceAction | "archive" | "delete";
  label: string;
  destructive: boolean;
};

/**
 * The asset screen's "More" menu, in order. The screen shows "More" only when
 * the list is not empty, so a manager, who may not delete, still reaches the
 * out-of-service action there. Archive sits before Delete, as on the web, so
 * the permanent action comes last.
 *
 * @param args.serviceAction - From {@link outOfServiceActionFor}
 * @param args.offerArchive - From `canOfferArchive` in `./asset-archive.ts`
 * @param args.canDelete - Whether the member holds `asset: delete`
 * @returns The entries, empty when the member has none
 */
export function assetMoreMenu({
  serviceAction,
  offerArchive,
  canDelete,
}: {
  serviceAction: OutOfServiceAction | null;
  offerArchive: boolean;
  canDelete: boolean;
}): AssetMoreMenuItem[] {
  const items: AssetMoreMenuItem[] = [];
  if (serviceAction === "take-out") {
    items.push({
      key: "take-out",
      label: OUT_OF_SERVICE_ACTION_LABELS.TAKE_OUT,
      destructive: false,
    });
  } else if (serviceAction === "put-back") {
    items.push({
      key: "put-back",
      label: OUT_OF_SERVICE_ACTION_LABELS.PUT_BACK,
      destructive: false,
    });
  }
  if (offerArchive) {
    items.push({ key: "archive", label: "Archive Asset", destructive: false });
  }
  if (canDelete) {
    items.push({ key: "delete", label: "Delete Asset", destructive: true });
  }
  return items;
}

/**
 * Whether the asset list's rows come from a server that knows the
 * out-of-service state: such a server sends the `outOfServiceAt` key on every
 * row, `null` included. A server without it does not, and would refuse the
 * `OUT_OF_SERVICE` status filter with a 400, so the filter chip is shown only
 * once a row has carried the key.
 *
 * @param rows - Asset list rows as received
 * @returns True when any row carries the key
 */
export function listCarriesOutOfService(rows: readonly object[]): boolean {
  return rows.some((row) => "outOfServiceAt" in row);
}

/**
 * Whether the kits list's server filters by "Out of service". It names the
 * statuses it accepts on every page, an empty one included. The kit rows cannot
 * answer this: a server can list a kit's out-of-service members and still fail
 * on `status=OUT_OF_SERVICE`, so a page without the names shows no chip.
 *
 * @param page - One page of `GET /api/mobile/kits`
 * @returns True when the "Out of service" filter chip may show
 */
export function kitListFiltersOutOfService(page: {
  statusFilters?: readonly string[];
}): boolean {
  return page.statusFilters?.includes("OUT_OF_SERVICE") ?? false;
}

/** The scan-list actions an out-of-service asset or kit is refused for. */
export type OutOfServiceScanAction =
  | "assign_custody"
  | "booking_add"
  | "booking_fulfil";

/**
 * The scan card's line when an out-of-service asset joins a scan list it
 * cannot leave. The row stays in the list, flagged by the
 * "asset-out-of-service" blocker, until it is removed.
 *
 * @param action - What the list is for
 * @returns One short sentence for the scan card
 */
export function outOfServiceScanNote(action: OutOfServiceScanAction): string {
  return action === "assign_custody"
    ? "Out of service, so it can't be put in custody."
    : "Out of service, so it can't be booked.";
}

/**
 * The asset and kit ids an API error names as out of service.
 *
 * Routes that start custody or a booking action refuse out-of-service assets
 * with `{ error: { message, reason: "out-of-service", outOfServiceAssetIds,
 * outOfServiceKitIds? } }`. Any other refusal names none.
 *
 * @param details - The `errorDetails` from `apiFetch`
 * @returns The refused ids, both empty when the error is about something else
 */
export function outOfServiceIdsFromError(
  details:
    | {
        reason?: string;
        outOfServiceAssetIds?: readonly string[];
        outOfServiceKitIds?: readonly string[];
      }
    | null
    | undefined
): { assetIds: string[]; kitIds: string[] } {
  if (details?.reason !== OUT_OF_SERVICE_REFUSAL_REASON) {
    return { assetIds: [], kitIds: [] };
  }
  return {
    assetIds: [...(details.outOfServiceAssetIds ?? [])],
    kitIds: [...(details.outOfServiceKitIds ?? [])],
  };
}

/** The part of a scan-list row {@link markOutOfServiceRows} reads and writes. */
type MarkableRow = {
  type: "asset" | "kit";
  /** Asset id for an asset row, kit id for a kit row. */
  targetId: string;
  /** The kit an asset row belongs to, if any. */
  kitId?: string | null;
  outOfService?: boolean;
  hasOutOfServiceAssets?: boolean;
  submitError?: string;
};

/**
 * Marks the rows an out-of-service refusal named: an asset row reads "Out of
 * service" and raises its blocker, a kit row raises the kit blocker, and both
 * carry the server's sentence word for word. A healthy asset row whose kit
 * the server refused (a kit goes out whole) carries the sentence too, so the
 * operator sees which scanned rows the kit holds back. The server refused the
 * whole request only on their account, so every other row loses any error an
 * earlier submit left on it.
 *
 * @param rows - The scan list
 * @param refused - From {@link outOfServiceIdsFromError}
 * @param message - The server's sentence
 * @returns The list with those rows marked; the same array when none are named
 */
export function markOutOfServiceRows<T extends MarkableRow>(
  rows: T[],
  refused: { assetIds: readonly string[]; kitIds: readonly string[] },
  message: string
): T[] {
  if (refused.assetIds.length === 0 && refused.kitIds.length === 0) {
    return rows;
  }
  const assetIds = new Set(refused.assetIds);
  const kitIds = new Set(refused.kitIds);
  return rows.map((row) => {
    if (row.type === "asset" && assetIds.has(row.targetId)) {
      return { ...row, outOfService: true, submitError: message };
    }
    if (row.type === "kit" && kitIds.has(row.targetId)) {
      return { ...row, hasOutOfServiceAssets: true, submitError: message };
    }
    if (row.type === "asset" && row.kitId && kitIds.has(row.kitId)) {
      return { ...row, submitError: message };
    }
    return row.submitError ? { ...row, submitError: undefined } : row;
  });
}

/**
 * Flags one scan-list row the server refused as out of service, keeping any
 * flag it already carried: an asset row reads "Out of service" and raises its
 * blocker, a kit row raises the kit blocker. Unlike
 * {@link markOutOfServiceRows} it leaves the row's error alone, for a submit
 * (custody) that sets each row's error from its own per-row answers.
 *
 * @param row - A row left on the scan list after the submit
 * @param refused - The asset and kit ids the server refused as out of service
 * @returns The row with its out-of-service flags set
 */
export function flagOutOfServiceRefusal<T extends MarkableRow>(
  row: T,
  refused: { assetIds: ReadonlySet<string>; kitIds: ReadonlySet<string> }
): T & { outOfService: boolean; hasOutOfServiceAssets: boolean } {
  return {
    ...row,
    outOfService:
      row.outOfService === true ||
      (row.type === "asset" && refused.assetIds.has(row.targetId)),
    hasOutOfServiceAssets:
      row.hasOutOfServiceAssets === true ||
      (row.type === "kit" && refused.kitIds.has(row.targetId)),
  };
}

/**
 * Whether an out-of-service booking row holds its booking back: this booking
 * has not sent it out yet, so reserving or checking it out would start
 * something new on it. A row this booking already sent out, back or not, is
 * running and may end.
 *
 * MIRROR of `isOutOfServiceAndStillToGoOut` in
 * `apps/webapp/app/modules/booking/unavailable-assets.ts`, which reads the
 * slice's `checkedOutAt`; `checkedOutOnBooking` is that marker on the row.
 * Never the asset's `status`: an asset checked out on another booking has not
 * gone out on this one. Cosmetic only: the server refuses Reserve and Check
 * out on the same terms. One effective difference: the server leaves an
 * archived asset to its archived rule, which the phone's check-out paths do
 * not draw, so here an archived one still holds the booking back, as the
 * server's refusal does. A row without `checkedOutOnBooking` (a server that
 * predates it, which also sends no out-of-service state) reads as not sent
 * out. Extraction target: a pure `packages/*` booking module.
 *
 * @param row - The booking row's out-of-service stamp, and whether this
 *   booking sent it out
 * @returns True when the row holds the booking back
 */
export function outOfServiceStillToGoOut(row: {
  outOfServiceAt?: string | null;
  checkedOutOnBooking?: boolean;
}): boolean {
  return isOutOfService(row) && row.checkedOutOnBooking !== true;
}

/** A booking row as {@link bookingOutOfServiceRefusal} reads it. */
type BookingRowFacts = {
  id: string;
  title: string;
  outOfServiceAt?: string | null;
  checkedOutOnBooking?: boolean;
  kit: { id: string; name: string } | null;
};

/**
 * Why a booking cannot be reserved or checked out because it holds
 * out-of-service assets still to go out, or null when it holds none. Kit
 * members are named under their kit, since a kit is booked and removed whole.
 * The words are the server's refusal for the same request.
 *
 * MIRROR of `outOfServiceBookingReason` in
 * `apps/webapp/app/modules/booking/unavailable-assets.ts`: same sentences,
 * and kits grouped by name as there, so two kits of one name read as one on
 * both surfaces.
 * Extraction target: `@shelf/labels`.
 *
 * @param args.assets - The booking's rows
 * @param args.action - "reserve" or "checkout"
 * @param args.canPutBack - Whether the member holds `asset: out-of-service`
 * @returns The sentence, or null
 */
export function bookingOutOfServiceRefusal({
  assets,
  action,
  canPutBack,
}: {
  assets: readonly BookingRowFacts[];
  action: "reserve" | "checkout";
  canPutBack: boolean;
}): string | null {
  const blocking = assets.filter(outOfServiceStillToGoOut);
  if (blocking.length === 0) return null;

  const standalone = blocking.filter((row) => !row.kit);
  const kits = new Map<
    string,
    { name: string; outOfServiceTitles: string[] }
  >();
  for (const row of blocking) {
    if (!row.kit) continue;
    const kit = kits.get(row.kit.name) ?? {
      name: row.kit.name,
      outOfServiceTitles: [],
    };
    kit.outOfServiceTitles.push(row.title);
    kits.set(row.kit.name, kit);
  }

  const sentences: string[] = [];
  if (standalone.length > 0) {
    sentences.push(
      outOfServiceAssetsRefusal({
        titles: standalone.map((row) => row.title),
        action,
        fix: "remove-from-booking",
        canPutBack,
      })
    );
  }
  if (kits.size > 0) {
    sentences.push(
      kitsWithOutOfServiceAssetsRefusal({
        kits: [...kits.values()],
        action,
        canPutBack,
      })
    );
  }
  return sentences.join(" ");
}

/**
 * The take-out sheet's line about bookings that hold the asset, or null when
 * none do. MIRROR of the web dialog's `bookingsHoldingAssetSentence`.
 *
 * @param count - Upcoming or ongoing bookings holding the asset
 * @returns The sentence, or null for zero
 */
export function bookingsHoldingAssetSentence(count: number): string | null {
  if (count <= 0) return null;
  return count === 1
    ? "1 upcoming or ongoing booking holds this asset. It is not changed, but cannot be reserved or checked out until the asset is back in service."
    : `${count} upcoming or ongoing bookings hold this asset. They are not changed, but cannot be reserved or checked out until it is back in service.`;
}

/**
 * The alert after taking an asset out of service, saying how many model
 * reservations of its model are short of units now. MIRROR of the web's
 * `takeOutOfServiceMessage`.
 *
 * @param modelReservationsShort - From the take-out response; null when the
 *   server could not count them, in which case nothing is said about them
 * @returns The alert's title and message
 */
export function takeOutOfServiceResult(modelReservationsShort: number | null): {
  title: string;
  message: string;
} {
  const short =
    modelReservationsShort == null || modelReservationsShort <= 0
      ? ""
      : modelReservationsShort === 1
      ? " 1 model reservation is now short of units."
      : ` ${modelReservationsShort} model reservations are now short of units.`;
  return {
    title: "Asset out of service",
    message: `Nothing new can start on it until it is put back in service.${short}`,
  };
}

/**
 * The Put back confirm's sentence. It says only what putting the asset back
 * changes, and ends with the result the alert after it shows
 * (`PUT_BACK_IN_SERVICE_RESULT` in `@shelf/labels`).
 *
 * @param title - The asset's title
 * @returns The sentence
 */
export function putBackInServiceConfirmMessage(title: string): string {
  return `"${title}" goes back in service. ${PUT_BACK_IN_SERVICE_RESULT.message}`;
}

/**
 * The Reinstate confirm's sentence. Reinstating leaves the out-of-service
 * state and the "Available for bookings" switch as they are, so for an asset
 * that is out of service it says so rather than promising it can be booked
 * again.
 *
 * @param args.title - The asset's title
 * @param args.outOfService - Whether the asset is out of service
 * @param args.availableToBook - The asset's "Available for bookings" switch
 * @returns The sentence
 */
export function reinstateConfirmMessage({
  title,
  outOfService,
  availableToBook,
}: {
  title: string;
  outOfService: boolean;
  availableToBook: boolean;
}): string {
  return outOfService
    ? `"${title}" becomes active again. ${reinstatedOutOfServiceSentence({
        availableToBook,
      })}`
    : `"${title}" becomes active again: it can be booked, moved and put in custody.`;
}

/**
 * A reason as the server stores it before its Markdoc clean-up: a NUL
 * character counts as whitespace (Postgres text cannot store it), runs of
 * whitespace become one space, and the ends are trimmed.
 *
 * @param text - What the member typed
 * @returns The normalized reason
 */
export function normalizeOutOfServiceReason(text: string): string {
  return text.replaceAll("\u0000", " ").replace(/\s+/g, " ").trim();
}

/**
 * The body of `POST /api/mobile/asset/out-of-service`: the reason as the
 * server stores it, and the date as a bare `YYYY-MM-DD` or null for none.
 *
 * @param args.assetId - The asset to take out
 * @param args.reason - What the member typed
 * @param args.until - The picked date, `""` or null for none
 * @returns The request body
 */
export function takeOutOfServiceBody({
  assetId,
  reason,
  until,
}: {
  assetId: string;
  reason: string;
  until: string | null;
}): TakeOutOfServicePayload {
  return {
    assetId,
    reason: normalizeOutOfServiceReason(reason),
    until: until ? until : null,
  };
}

/**
 * What is wrong with a reason before it is sent, or null when it fits. The
 * length is checked as typed first, then after {@link
 * normalizeOutOfServiceReason}, the order the server checks in.
 *
 * @param text - What the member typed
 * @returns The sentence to show under the field, or null
 */
export function outOfServiceReasonError(text: string): string | null {
  if (text.length > OUT_OF_SERVICE_REASON_MAX_LENGTH) {
    return `Keep the reason to ${OUT_OF_SERVICE_REASON_MAX_LENGTH} characters or fewer.`;
  }
  if (
    normalizeOutOfServiceReason(text).length < OUT_OF_SERVICE_REASON_MIN_LENGTH
  ) {
    return `Give a reason of at least ${OUT_OF_SERVICE_REASON_MIN_LENGTH} characters.`;
  }
  return null;
}

/** How the booking screen draws "Check Out All Assets". */
export type FullCheckoutButton = "hidden" | "enabled" | "blocked";

/**
 * How the booking screen draws "Check Out All Assets": hidden, enabled, or
 * disabled with the out-of-service sentence above it.
 *
 * The server turns `canCheckout` off when a kit on the booking holds an
 * out-of-service member still to go out, so that flag alone would hide the
 * button and its reason. A caller who may check this booking out therefore
 * sees the disabled button with the sentence whenever one is set.
 *
 * @param args.status - The booking's status; only RESERVED offers it
 * @param args.canCheckout - The server's answer for a full check-out
 * @param args.canQuickCheckout - False when the workspace makes this role
 *   check out by scan or selection
 * @param args.mayCheckOut - Whether the caller may check this booking out
 *   at all (permission, write rule, approval, assets left)
 * @param args.outOfServiceReason - From {@link bookingOutOfServiceRefusal}
 * @returns How to draw the button
 */
export function fullCheckoutButton({
  status,
  canCheckout,
  canQuickCheckout,
  mayCheckOut,
  outOfServiceReason,
}: {
  status: string;
  canCheckout: boolean;
  canQuickCheckout: boolean;
  mayCheckOut: boolean;
  outOfServiceReason: string | null;
}): FullCheckoutButton {
  if (status !== "RESERVED" || !canQuickCheckout) return "hidden";
  if (outOfServiceReason) {
    return canCheckout || mayCheckOut ? "blocked" : "hidden";
  }
  return canCheckout ? "enabled" : "hidden";
}

/** What the booking screen's progressive check-out controls show. */
export type ProgressiveCheckoutView = {
  /** "Scan to Check Out": open whenever progressive check-out is. */
  scan: boolean;
  /** "Select to Check Out": only when a row can be ticked, or to cancel. */
  select: boolean;
  /** The out-of-service sentence to show beside them, or null. */
  reason: string | null;
};

/**
 * What the progressive check-out controls show, as the web does for an
 * underway booking: "Scan to check out" stays open for the rest, and the
 * out-of-service sentence says why some items cannot go. "Select to Check
 * Out" is offered only when some row can be ticked (or to cancel a selection
 * in progress). The sentence is not repeated when "Check Out All Assets"
 * already shows it.
 *
 * @param args.canUseProgressiveCheckout - Whether this caller may check out
 *   progressively on this booking now
 * @param args.anyRowSelectable - From `hasRowsSelectableForCheckout`
 * @param args.selecting - Whether check-out selection is open
 * @param args.outOfServiceReason - From {@link bookingOutOfServiceRefusal}
 * @param args.fullButton - From {@link fullCheckoutButton}
 * @returns What to show
 */
export function progressiveCheckoutView({
  canUseProgressiveCheckout,
  anyRowSelectable,
  selecting,
  outOfServiceReason,
  fullButton,
}: {
  canUseProgressiveCheckout: boolean;
  anyRowSelectable: boolean;
  selecting: boolean;
  outOfServiceReason: string | null;
  fullButton: FullCheckoutButton;
}): ProgressiveCheckoutView {
  if (!canUseProgressiveCheckout) {
    return { scan: false, select: false, reason: null };
  }
  return {
    scan: true,
    select: selecting || anyRowSelectable,
    reason: fullButton === "blocked" ? null : outOfServiceReason,
  };
}
