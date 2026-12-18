/**
 * Source editor model
 *
 * The data and the pure rules behind the "From" section of the adjust
 * quantity dialog, where a standalone pool slice's units are split across
 * the pool's loose sources (its manual placements and Unplaced).
 *
 * The operator edits the units each source still has to send out (pending).
 * Units already out stay where they are, so the request this module builds
 * sends, per source, the planned units the server expects: out plus pending.
 * The pending units must add up to the slice's pending units after the
 * quantity change: units waiting on "Needs a location" must be placed, and
 * units out from an unknown source are never part of the split.
 *
 * Client-safe: no server imports, so the dialog and the loader share it.
 *
 * @see {@link file://./source-editor.server.ts} the loader-side reader
 * @see {@link file://./sources-input.ts} the request schema the result matches
 * @see {@link file://../../../components/booking/booking-source-editor.tsx} the UI
 */

import type { BookingSourcesInput } from "./sources-input";

/**
 * Key prefix of the fetcher that loads a slice's From section (followed by
 * the booking and asset ids). The section shows nothing until it loads, so
 * the global progress bar stays off for it.
 */
export const SOURCE_EDITOR_FETCHER_KEY_PREFIX = "adjust-booking-asset-sources-";

/** One loose source of the pool, as the From section shows it. */
export type SourceEditorRow = {
  /** Stable key: `LOCATION:{id}` or `UNPLACED:`. */
  key: string;
  /** The placement's location id, or null for Unplaced. */
  locationId: string | null;
  /** Location name, or "Unplaced". */
  label: string;
  /** Units this slice still has to send out from here. */
  pending: number;
  /** Units of this slice out from here right now (not editable). */
  out: number;
  /** Units free here over the booking window for this booking. */
  free: number;
};

/**
 * Units of the slice held at a location that is no longer a manual placement
 * of the pool. They cannot be named in a split, so the section is read-only
 * while any exist (see {@link isSplitLocked}).
 */
export type StrandedSource = {
  /** `LOCATION:{id}`. */
  key: string;
  locationId: string;
  /** Location name, or "Unknown location". */
  label: string;
  /** Units still to go out from there. */
  pending: number;
  /** Units out from there right now. */
  out: number;
};

/** What the From section needs for one standalone pool slice. */
export type SourceEditorData = {
  /** The slice (`BookingAsset.id`). */
  sliceId: string;
  /** How the slice's sources are chosen today. */
  mode: "AUTO" | "MANUAL";
  /** Every manual placement of the pool by name, then Unplaced. */
  rows: SourceEditorRow[];
  /** Pending units on "Needs a location", to be placed by the split. */
  unassignedPending: number;
  /** Units out from an unknown source: shown, never part of the split. */
  unknownOut: number;
  /** Units held at former placements; any entry locks the split. */
  stranded: StrandedSource[];
};

/**
 * True when the split cannot be edited by hand: some units sit at a
 * location that is no longer a placement, which a MANUAL request cannot
 * name. Only Auto (back to the allocation rule) is offered then.
 */
export function isSplitLocked(editor: SourceEditorData): boolean {
  return editor.stranded.length > 0;
}

/** Raw input text per source key, as typed by the operator. */
export type SourceSplitValues = Record<string, string>;

/** Pending units of the slice that the split places today. */
export function pendingTotal(editor: SourceEditorData): number {
  return (
    editor.rows.reduce((sum, row) => sum + row.pending, 0) +
    editor.unassignedPending
  );
}

/** True when some unit of the slice is out from one of its sources. */
export function hasUnitsOut(editor: SourceEditorData): boolean {
  return editor.rows.some((row) => row.out > 0) || editor.unknownOut > 0;
}

/**
 * Pending units the split must add up to once the quantity changes by
 * `quantityDelta` (an increase adds pending units, a decrease removes them).
 *
 * @param editor - The slice's editor data
 * @param quantityDelta - New quantity minus the current one
 * @returns The required total of the pending inputs
 */
export function requiredPending(
  editor: SourceEditorData,
  quantityDelta: number
): number {
  return pendingTotal(editor) + quantityDelta;
}

/**
 * The inputs' starting text: each source's pending units today.
 *
 * @param editor - The slice's editor data
 * @returns Input text per source key
 */
export function initialSplitValues(
  editor: SourceEditorData
): SourceSplitValues {
  return Object.fromEntries(
    editor.rows.map((row) => [row.key, String(row.pending)])
  );
}

/** Outcome of {@link resolveManualSources}. */
export type ResolvedSources =
  | { ok: true; input: BookingSourcesInput }
  | { ok: false; message: string };

/**
 * Checks the typed split and builds the MANUAL sources request.
 *
 * Every input must be a whole number of at least 0. A blank input is no
 * answer, not a zero, so it is refused rather than read as 0. The inputs
 * must add up to {@link requiredPending}, and no source may be raised past
 * its free units (see {@link checkSplit}). Each source is sent
 * with its planned units (out plus pending); sources with nothing planned
 * are left out, which the server reads as 0. When every source is empty the
 * first one is still sent, because the request needs at least one entry.
 *
 * @param args.editor - The slice's editor data
 * @param args.values - Input text per source key
 * @param args.quantityDelta - New quantity minus the current one
 * @param args.unitLabel - Unit word for the messages ("units", "pcs")
 * @returns The request, or the message to show
 */
export function resolveManualSources(args: {
  editor: SourceEditorData;
  values: SourceSplitValues;
  quantityDelta: number;
  unitLabel?: string;
}): ResolvedSources {
  const { editor, values, quantityDelta, unitLabel = "units" } = args;
  const required = requiredPending(editor, quantityDelta);
  if (required < 0) {
    return {
      ok: false,
      message: "The quantity cannot go below the units already out.",
    };
  }

  const entries: Array<{ locationId: string | null; quantity: number }> = [];
  let sum = 0;
  for (const row of editor.rows) {
    const text = (values[row.key] ?? "").trim();
    // Blank is decided before parsing: `Number("")` would turn it into 0.
    if (text === "") {
      return {
        ok: false,
        message: `Enter ${unitLabel} for every source, 0 for none.`,
      };
    }
    const pending = Number(text);
    if (!Number.isInteger(pending) || pending < 0) {
      return {
        ok: false,
        message: `Each source needs a whole number of ${unitLabel}, 0 or more.`,
      };
    }
    sum += pending;
    const planned = row.out + pending;
    if (planned > 0) {
      entries.push({ locationId: row.locationId, quantity: planned });
    }
  }

  // A source raised past its free units is refused here too, so the request
  // never reaches the server with a split the dialog shows as blocked.
  const issues = checkSplit({ editor, values, required, unitLabel }).rows;
  const over = editor.rows.find((row) => {
    const issue = issues[row.key];
    return issue?.kind === "over" && issue.blocking;
  });
  if (over) {
    return {
      ok: false,
      message: `Not enough at ${over.label}: only ${over.free} ${unitLabel} free.`,
    };
  }

  if (sum !== required) {
    return {
      ok: false,
      message: hasUnitsOut(editor)
        ? `The ${unitLabel} still to go out must add up to ${required}.`
        : `The sources must add up to ${required} ${unitLabel}.`,
    };
  }

  if (entries.length === 0 && editor.rows.length > 0) {
    entries.push({ locationId: editor.rows[0].locationId, quantity: 0 });
  }
  return { ok: true, input: { mode: "MANUAL", sources: entries } };
}

/** True for the Unplaced row, the source that absorbs a changed split. */
export function isUnplacedRow(row: SourceEditorRow): boolean {
  return row.locationId === null;
}

/** A problem with one source's input, shown under that input. */
export type SplitRowIssue = {
  /** "blank" or "invalid" input, or a source "over" its free units. */
  kind: "blank" | "invalid" | "over";
  message: string;
  /**
   * True when it stops Save: the source now plans more than it has free and
   * more than it planned when the dialog opened. A split that was already
   * short there stays saveable, so it can be lowered.
   */
  blocking: boolean;
};

/** Outcome of {@link checkSplit}, recomputed on every keystroke. */
export type SplitCheck = {
  /** Issues by source key; a source without one is absent. */
  rows: Record<string, SplitRowIssue>;
  /** The problem with the split as a whole, or null when it adds up. */
  total: string | null;
  /** Sum of the inputs that parse as whole numbers. */
  typed: number;
  /** True when anything stops Save. */
  blocking: boolean;
};

/**
 * Checks the typed split as the operator types, so every problem shows
 * before Save: a blank or non-whole input, a source asked for more than it
 * has free, and inputs that do not add up to `required`.
 *
 * A source is over when its planned units (out plus pending) exceed its free
 * units, the same test the server applies. It blocks only when the operator
 * raised it, as the server refuses only a source whose plan grew.
 *
 * @param args.editor - The slice's editor data
 * @param args.values - Input text per source key
 * @param args.required - Units the inputs must add up to
 * @param args.unitLabel - Unit word for the messages ("units", "pcs")
 * @returns The issues, the typed total and whether Save is blocked
 */
export function checkSplit(args: {
  editor: SourceEditorData;
  values: SourceSplitValues;
  required: number;
  unitLabel?: string;
}): SplitCheck {
  const { editor, values, required, unitLabel = "units" } = args;
  const rows: Record<string, SplitRowIssue> = {};
  let typed = 0;
  let allParsed = true;

  for (const row of editor.rows) {
    const text = (values[row.key] ?? "").trim();
    // Blank is decided before parsing: `Number("")` would turn it into 0.
    if (text === "") {
      rows[row.key] = {
        kind: "blank",
        message: "Enter 0 for none",
        blocking: true,
      };
      allParsed = false;
      continue;
    }
    const pending = Number(text);
    if (!Number.isInteger(pending) || pending < 0) {
      rows[row.key] = {
        kind: "invalid",
        message: "Whole number, 0 or more",
        blocking: true,
      };
      allParsed = false;
      continue;
    }
    typed += pending;
    if (row.out + pending > row.free) {
      rows[row.key] = {
        kind: "over",
        message: `Only ${row.free} free`,
        blocking: pending > row.pending,
      };
    }
  }

  let total: string | null = null;
  if (required < 0) {
    total = "The quantity cannot go below the units already out.";
  } else if (allParsed && typed !== required) {
    const gap = Math.abs(typed - required);
    total =
      typed > required
        ? `${gap} ${unitLabel} too many: the sources must add up to ${required}`
        : `${gap} ${unitLabel} still to assign: the sources must add up to ${required}`;
  }

  return {
    rows,
    total,
    typed,
    blocking:
      total !== null ||
      !allParsed ||
      Object.values(rows).some((issue) => issue.blocking),
  };
}

/** Outcome of {@link rebalanceThroughUnplaced}. */
export type Rebalanced = {
  values: SourceSplitValues;
  /** Unplaced's new pending units, or null when it was left alone. */
  unplacedTo: number | null;
};

/**
 * Keeps the split adding up when the operator changes a location: Unplaced
 * takes the difference, since it is the pool's general bucket. Another
 * location the operator typed into is never changed.
 *
 * Unplaced is left alone when the change was to Unplaced itself, when an
 * input does not parse yet, or when the new figure would not fit: below 0,
 * or above Unplaced's free units (unless it is no more than Unplaced planned
 * when the dialog opened). The live check then says what to fix.
 *
 * @param args.editor - The slice's editor data
 * @param args.values - Input text per source key, after the change
 * @param args.changedKey - The source the operator changed, or null when the
 *   quantity changed
 * @param args.required - Units the inputs must add up to
 * @returns The values to keep, and Unplaced's new figure when it moved
 */
export function rebalanceThroughUnplaced(args: {
  editor: SourceEditorData;
  values: SourceSplitValues;
  changedKey: string | null;
  required: number;
}): Rebalanced {
  const { editor, values, changedKey, required } = args;
  const unplaced = editor.rows.find(isUnplacedRow);
  const unchanged = { values, unplacedTo: null };
  if (!unplaced || changedKey === unplaced.key || required < 0) {
    return unchanged;
  }

  let others = 0;
  for (const row of editor.rows) {
    if (row.key === unplaced.key) continue;
    const text = (values[row.key] ?? "").trim();
    const n = text === "" ? Number.NaN : Number(text);
    if (!Number.isInteger(n) || n < 0) return unchanged;
    others += n;
  }

  const target = required - others;
  const fits =
    target >= 0 &&
    (unplaced.out + target <= unplaced.free || target <= unplaced.pending);
  if (!fits || values[unplaced.key] === String(target)) return unchanged;
  return {
    values: { ...values, [unplaced.key]: String(target) },
    unplacedTo: target,
  };
}
