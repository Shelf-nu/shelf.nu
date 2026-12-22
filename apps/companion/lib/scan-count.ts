/**
 * Scan counting: what one more scan of a quantity-tracked item does to its
 * count, and what the scan screens show about it.
 *
 * A scan of a quantity-tracked asset adds 1 unit to its row, and every repeat
 * scan of the same asset adds 1 more, up to the units the action can move. The
 * count is changed by hand on the count pad (`QuantityInputSheet` with
 * `entry="pad"`), never by a sheet that opens on a scan. The same rule serves
 * the Scan tab batch, the booking scanner (add, check-out, check-in) and the
 * audit, for camera and hardware scans alike.
 *
 * Also holds the two small helpers every scan card shares: the value a scan
 * read, made safe to show ({@link readValueForDisplay}), and the camera's
 * "still the same label" gate ({@link createCameraPresenceGate}).
 *
 * Pure (no React Native imports) so it runs under the Node test runner.
 *
 * @see {@link file://../components/scanner/scanner-screen.tsx}
 * @see {@link file://../app/(tabs)/audits/scan.tsx}
 * @see {@link file://../components/quantity-input-sheet.tsx}
 */
import { formatQuantity } from "./quantity-format";

/** What one more scan of a counted row does. */
export type ScanCountStep =
  /** The row now counts `value` units. */
  | { kind: "counted"; value: number }
  /** The row already counts every unit it can move; it stays at `value`. */
  | { kind: "at-limit"; value: number; max: number };

/**
 * The count after one more scan of a row.
 *
 * A row that has no count yet (its first scan) counts 1. Every later scan adds
 * 1, until the row counts `max`, the units the action can move: a scan past
 * that leaves the count where it is and reports the limit. A count above
 * `max`, which a lowered cap can leave behind, is pulled down to it.
 *
 * @param current - The row's count before this scan, or undefined for the
 *   first scan of the item.
 * @param max - The units this action can move for the row. Pass `Infinity`
 *   for a count with no ceiling (an audit counts what it finds).
 * @returns The new count, or the limit it stays at.
 */
export function countAfterScan(
  current: number | undefined,
  max: number
): ScanCountStep {
  const ceiling = Math.max(0, Math.floor(max));
  const base = current === undefined ? 0 : Math.max(0, Math.floor(current));
  if (base >= ceiling) {
    return { kind: "at-limit", value: Math.min(base, ceiling), max: ceiling };
  }
  return { kind: "counted", value: base + 1 };
}

/**
 * The message for a scan that would go past the units a row can move. It is
 * the count pad's own over-limit line, so a scan and a typed number read the
 * same.
 *
 * @param max - The units the row can move.
 * @param unitOfMeasure - The asset's display unit, if any.
 */
export function scanLimitMessage(
  max: number,
  unitOfMeasure: string | null | undefined
): string {
  return `Only ${formatQuantity(max, unitOfMeasure) ?? max} available.`;
}

/**
 * The result card line for a counted scan: the new count and that this scan
 * added one, e.g. "4 pcs (+1)".
 *
 * @param value - The row's count after the scan.
 * @param unitOfMeasure - The asset's display unit; "unit" or "units" when it
 *   has none.
 */
export function countedScanMessage(
  value: number,
  unitOfMeasure: string | null | undefined
): string {
  const unit = unitOfMeasure?.trim() || (value === 1 ? "unit" : "units");
  return `${formatQuantity(value, unit)} (+1)`;
}

/** The longest read value a scan card shows; longer values keep their end. */
export const READ_VALUE_MAX_LENGTH = 48;

/**
 * The value a scan read, ready to show on a "Not found" card.
 *
 * The raw value is whatever the camera or scanner produced, so it is made
 * safe for one line of text: control characters (a scanner's tab or line
 * break, a stray escape) are dropped, runs of whitespace become one space,
 * and the ends are trimmed. A value longer than {@link READ_VALUE_MAX_LENGTH}
 * keeps its END behind an ellipsis, because the end of a link or a code is
 * the part that tells two labels apart (".../qr/zz-404").
 *
 * @param raw - The value as scanned.
 * @returns The value to show, or null when nothing readable is left.
 */
export function readValueForDisplay(raw: string): string | null {
  const cleaned = Array.from(raw)
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      // C0 and C1 control characters, DEL, zero-width characters, and the
      // bidi controls and marks that could reorder the text around them.
      const isControl =
        code < 0x20 ||
        (code >= 0x7f && code <= 0x9f) ||
        code === 0x061c ||
        (code >= 0x200b && code <= 0x200f) ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2060 && code <= 0x2069) ||
        code === 0xfeff;
      if (!isControl) return char;
      return code === 0x09 || code === 0x0a || code === 0x0d ? " " : "";
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  const chars = Array.from(cleaned);
  if (chars.length <= READ_VALUE_MAX_LENGTH) return cleaned;
  return `\u2026${chars
    .slice(chars.length - (READ_VALUE_MAX_LENGTH - 1))
    .join("")}`;
}

/**
 * The "Read: ..." line a not-found card adds under its message, or an empty
 * string when the scan read nothing showable.
 *
 * @param raw - The value as scanned.
 */
export function readValueLine(raw: string): string {
  const shown = readValueForDisplay(raw);
  return shown ? `Read: ${shown}` : "";
}

/**
 * A not-found card's message with the value the scan read in front of it,
 * e.g. "Read: .../qr/zz-404. Not in this workspace." A garbled value points at
 * a scanner's keyboard layout; a camera user sees what the lens picked up.
 *
 * @param raw - The value as scanned.
 * @param message - What the card says about the code.
 */
export function withReadValue(raw: string, message: string): string {
  const line = readValueLine(raw);
  if (!line) return message;
  return `${line}${/[.!?\u2026]$/.test(line) ? "" : "."} ${message}`;
}

/** The message of a not-found card for a code no workspace of yours has. */
export const NOT_IN_WORKSPACE_MESSAGE = "Not in this workspace.";

/**
 * How long a label must be out of the camera's view before the camera counts
 * it again. The camera reports a label in view many times a second, so this
 * sits well above the gap between two reports of one label.
 */
export const CAMERA_PRESENCE_GAP_MS = 1500;

/**
 * Tells a new camera scan from a label that is still in view.
 *
 * The camera reports every label it sees on every frame. With a count that
 * goes up on each scan, a label held in view must count once, and count again
 * only after it has left the view and come back. The gate remembers each code
 * the screen took and when the camera last reported it; a report within
 * {@link CAMERA_PRESENCE_GAP_MS} of the previous one is the same sighting.
 * Every code is tracked on its own, so two labels in view at once each count
 * once instead of taking turns.
 *
 * Hardware scans arm it too (see `take`): a label a trigger press counted must
 * not be counted again by the camera that also sees it.
 *
 * @param gapMs - How long a label must be gone to count again.
 */
export function createCameraPresenceGate(gapMs = CAMERA_PRESENCE_GAP_MS) {
  /** Taken codes, by code, with when the camera last reported each. */
  const seenAt = new Map<string, number>();
  return {
    /**
     * Whether a camera report is a taken label still in view. A report of a
     * taken code refreshes when it was last seen; codes not reported for the
     * gap have left the view and are forgotten.
     *
     * @param code - The value the camera reported.
     * @param now - The time of the report, in ms.
     */
    isStillInView(code: string, now: number): boolean {
      for (const [taken, at] of seenAt) {
        if (now - at >= gapMs) seenAt.delete(taken);
      }
      if (!seenAt.has(code)) return false;
      seenAt.set(code, now);
      return true;
    },
    /**
     * Records that the screen took a scan of `code`, from any source.
     *
     * @param code - The value the screen took.
     * @param now - When it took it, in ms.
     */
    take(code: string, now: number) {
      seenAt.set(code, now);
    },
  };
}

/** A key of the count pad: a digit, Clear, or delete the last digit. */
export type CountPadKey =
  | "0"
  | "1"
  | "2"
  | "3"
  | "4"
  | "5"
  | "6"
  | "7"
  | "8"
  | "9"
  | "clear"
  | "back";

/**
 * The longest number the count pad takes: enough for the audit's bound
 * (`MAX_AUDIT_COUNT`, ten digits). A number above a row's limit shows the
 * sheet's limit message, as a typed one does.
 */
export const COUNT_PAD_MAX_DIGITS = 10;

/**
 * The count pad's text after one key press.
 *
 * The pad opens on the row's current count. The first digit pressed starts a
 * new number in its place (`replace`), so tapping 1 then 0 on a pad showing 3
 * reads 10, not 310. Later digits append. Delete always removes the last
 * digit, so 12 then delete reads 1. Leading zeros are dropped, and the
 * number stops growing at {@link COUNT_PAD_MAX_DIGITS} digits. Whether the
 * number fits the row's limit is the sheet's check, as for a typed number.
 *
 * @param value - The pad's text before the press.
 * @param key - The key pressed.
 * @param replace - True until the first key press after the pad opened.
 * @returns The pad's text after the press.
 */
export function applyCountPadKey(
  value: string,
  key: CountPadKey,
  replace: boolean
): string {
  if (key === "clear") return "";
  if (key === "back") return value.slice(0, -1);
  const next = `${replace ? "" : value}${key}`.replace(/^0+(?=\d)/, "");
  return next.length > COUNT_PAD_MAX_DIGITS ? value : next;
}

/**
 * The flows where a row can be filled to its full amount in one tap ("All",
 * "Count all"), next to counting each scan: check-out (booked units still to
 * go), check-in (units still out) and custody release (units held). Some
 * operators scan every unit, others take the whole row; both are supported,
 * with no setting.
 */
export type FillableCountMode = "checkout" | "checkin" | "release";

/**
 * The result card line for a scan of a row that already counts its full
 * amount in a fillable flow, e.g. "All 12 pcs counted".
 *
 * @param max - The row's full amount.
 * @param unitOfMeasure - The asset's display unit, if any.
 */
export function allCountedMessage(
  max: number,
  unitOfMeasure: string | null | undefined
): string {
  return `All ${formatQuantity(max, unitOfMeasure) ?? max} counted`;
}

/** A counted row as the confirm step names it. */
export type CountedRowSummary = {
  title: string;
  /** The units this send moves. */
  value: number;
  /** The row's full amount. */
  max: number;
  unitOfMeasure?: string | null;
};

/** How each fillable flow names the units a send leaves behind. */
const PARTIAL_WORDING: Record<
  FillableCountMode,
  { verb: string; rest: string }
> = {
  checkout: { verb: "Checking out", rest: "stay on the booking" },
  checkin: { verb: "Checking in", rest: "stay out" },
  release: { verb: "Releasing", rest: "stay with them" },
};

/**
 * One line per row the send moves only part of, for the confirm step, e.g.
 * "Checking out 3 of 12 ZZ Batteries; 9 stay on the booking." Rows at their
 * full amount need no line. Nothing left behind is recorded as lost: the
 * units stay where they are.
 *
 * @param mode - The flow.
 * @param rows - The counted rows being sent.
 * @returns The lines, in list order; empty when every row is full.
 */
export function partialCountLines(
  mode: FillableCountMode,
  rows: readonly CountedRowSummary[]
): string[] {
  const { verb, rest } = PARTIAL_WORDING[mode];
  return rows
    .filter((row) => row.value < row.max)
    .map((row) => {
      const unit = row.unitOfMeasure?.trim() || null;
      const full = formatQuantity(row.max, unit) ?? String(row.max);
      const leftCount = row.max - row.value;
      const left = formatQuantity(leftCount, unit);
      // "1 stays", "9 stay": the verb agrees with the units left.
      const agreed = leftCount === 1 ? rest.replace(/^stay\b/, "stays") : rest;
      return `${verb} ${row.value} of ${full} ${row.title}; ${left} ${agreed}.`;
    });
}

/**
 * A confirm message with the partial-row lines under it.
 *
 * @param message - The confirm's own message.
 * @param lines - From {@link partialCountLines}.
 */
export function withPartialLines(message: string, lines: string[]): string {
  return lines.length > 0 ? `${message}\n\n${lines.join("\n")}` : message;
}

/**
 * Fills counted rows to their full amount: "All" on one row, "Count all" on
 * every row. A row with no full amount (not counted, or nothing to move) is
 * left as it is.
 *
 * @param rows - The list.
 * @param full - A row's full amount, or null when it is not counted.
 * @param set - The row with its count set to a value.
 * @param only - When given, only rows it accepts are filled ("All").
 * @returns The list with those rows at their full amount.
 */
export function fillToFull<T>(
  rows: readonly T[],
  full: (row: T) => number | null,
  set: (row: T, value: number) => T,
  only?: (row: T) => boolean
): T[] {
  return rows.map((row) => {
    if (only && !only(row)) return row;
    const amount = full(row);
    return amount !== null && amount > 0 ? set(row, amount) : row;
  });
}

/**
 * How many fillable rows count less than their full amount: "Count all" is
 * offered while this is above zero.
 *
 * @param rows - Each row's count and full amount, or none when not counted.
 */
export function rowsBelowFull(
  rows: readonly ({ value: number; max: number } | null | undefined)[]
): number {
  return rows.filter((row) => row != null && row.value < row.max).length;
}
