/**
 * Tests for the source editor model: the pending total the split must reach
 * and the MANUAL request built from the typed split.
 *
 * @see {@link file://./source-editor.ts}
 */

import { describe, expect, it } from "vitest";

import {
  checkSplit,
  initialSplitValues,
  isSplitLocked,
  pendingTotal,
  rebalanceThroughUnplaced,
  requiredPending,
  resolveManualSources,
  type SourceEditorData,
} from "./source-editor";
import { bookingSourcesInputSchema } from "./sources-input";

/**
 * A never-dispatched slice of 15: 8 at the warehouse, 7 unplaced. Both
 * sources have room to spare (20 free), so a test about the request is not
 * refused for asking a source for too much.
 */
function reservedEditor(
  overrides: Partial<SourceEditorData> = {}
): SourceEditorData {
  return {
    sliceId: "ba-1",
    mode: "AUTO",
    rows: [
      {
        key: "LOCATION:loc-1",
        locationId: "loc-1",
        label: "Demo Warehouse",
        pending: 8,
        out: 0,
        free: 20,
      },
      {
        key: "UNPLACED:",
        locationId: null,
        label: "Unplaced",
        pending: 7,
        out: 0,
        free: 20,
      },
    ],
    unassignedPending: 0,
    unknownOut: 0,
    stranded: [],
    ...overrides,
  };
}

describe("pendingTotal / requiredPending", () => {
  it("counts units waiting on Needs a location", () => {
    const editor = reservedEditor({ unassignedPending: 3 });
    expect(pendingTotal(editor)).toBe(18);
  });

  it("follows a quantity change", () => {
    expect(requiredPending(reservedEditor(), 2)).toBe(17);
    expect(requiredPending(reservedEditor(), -5)).toBe(10);
  });
});

describe("isSplitLocked", () => {
  it("locks the split while units sit at a former placement", () => {
    expect(isSplitLocked(reservedEditor())).toBe(false);
    expect(
      isSplitLocked(
        reservedEditor({
          stranded: [
            {
              key: "LOCATION:loc-gone",
              locationId: "loc-gone",
              label: "Old Shed",
              pending: 0,
              out: 2,
            },
          ],
        })
      )
    ).toBe(true);
  });
});

describe("initialSplitValues", () => {
  it("starts each input at the source's pending units", () => {
    expect(initialSplitValues(reservedEditor())).toEqual({
      "LOCATION:loc-1": "8",
      "UNPLACED:": "7",
    });
  });
});

describe("resolveManualSources", () => {
  it("builds a MANUAL request the schema accepts", () => {
    const result = resolveManualSources({
      editor: reservedEditor(),
      values: { "LOCATION:loc-1": "15", "UNPLACED:": "0" },
      quantityDelta: 0,
    });

    expect(result).toEqual({
      ok: true,
      input: {
        mode: "MANUAL",
        sources: [{ locationId: "loc-1", quantity: 15 }],
      },
    });
    if (result.ok) {
      expect(bookingSourcesInputSchema.safeParse(result.input).success).toBe(
        true
      );
    }
  });

  it("refuses a split that does not add up to the quantity", () => {
    const result = resolveManualSources({
      editor: reservedEditor(),
      values: { "LOCATION:loc-1": "5", "UNPLACED:": "5" },
      quantityDelta: 0,
    });

    expect(result).toEqual({
      ok: false,
      message: "The sources must add up to 15 units.",
    });
  });

  it("measures the split against the new quantity", () => {
    const result = resolveManualSources({
      editor: reservedEditor(),
      values: { "LOCATION:loc-1": "10", "UNPLACED:": "10" },
      quantityDelta: 5,
      unitLabel: "pcs",
    });

    expect(result.ok).toBe(true);
  });

  it("refuses fractions and negative numbers", () => {
    for (const bad of ["1.5", "-1", "abc"]) {
      const result = resolveManualSources({
        editor: reservedEditor(),
        values: { "LOCATION:loc-1": bad, "UNPLACED:": "7" },
        quantityDelta: 0,
      });
      expect(result.ok).toBe(false);
    }
  });

  it("refuses a blank input instead of reading it as 0", () => {
    const result = resolveManualSources({
      editor: reservedEditor(),
      values: { "LOCATION:loc-1": "15", "UNPLACED:": "  " },
      quantityDelta: 0,
    });

    expect(result).toEqual({
      ok: false,
      message: "Enter units for every source, 0 for none.",
    });
  });

  it("sends planned units (out plus pending) once units are out", () => {
    // ONGOING: 2 out from the warehouse, 6 pending there, 7 pending unplaced.
    const editor = reservedEditor({
      rows: [
        {
          key: "LOCATION:loc-1",
          locationId: "loc-1",
          label: "Demo Warehouse",
          pending: 6,
          out: 2,
          free: 20,
        },
        {
          key: "UNPLACED:",
          locationId: null,
          label: "Unplaced",
          pending: 7,
          out: 0,
          free: 20,
        },
      ],
    });

    const result = resolveManualSources({
      editor,
      values: { "LOCATION:loc-1": "0", "UNPLACED:": "13" },
      quantityDelta: 0,
    });

    expect(result).toEqual({
      ok: true,
      input: {
        mode: "MANUAL",
        sources: [
          { locationId: "loc-1", quantity: 2 },
          { locationId: null, quantity: 13 },
        ],
      },
    });
  });

  it("names the units still to go out when some are out", () => {
    const editor = reservedEditor({ unknownOut: 1 });
    const result = resolveManualSources({
      editor,
      values: { "LOCATION:loc-1": "1", "UNPLACED:": "1" },
      quantityDelta: 0,
    });

    expect(result).toEqual({
      ok: false,
      message: "The units still to go out must add up to 15.",
    });
  });

  it("asks for units waiting on Needs a location to be placed", () => {
    const editor = reservedEditor({ unassignedPending: 3 });
    const kept = resolveManualSources({
      editor,
      values: initialSplitValues(editor),
      quantityDelta: 0,
    });
    expect(kept.ok).toBe(false);

    const placed = resolveManualSources({
      editor,
      values: { "LOCATION:loc-1": "11", "UNPLACED:": "7" },
      quantityDelta: 0,
    });
    expect(placed.ok).toBe(true);
  });

  it("still sends one entry when nothing is left to place", () => {
    const editor = reservedEditor({
      rows: [
        {
          key: "LOCATION:loc-1",
          locationId: "loc-1",
          label: "Demo Warehouse",
          pending: 0,
          out: 0,
          free: 20,
        },
      ],
    });
    const result = resolveManualSources({
      editor,
      values: { "LOCATION:loc-1": "0" },
      quantityDelta: 0,
    });

    expect(result).toEqual({
      ok: true,
      input: {
        mode: "MANUAL",
        sources: [{ locationId: "loc-1", quantity: 0 }],
      },
    });
  });
});

/**
 * A draft slice of 6, all unplaced, on a pool with three loose sources:
 * Demo Studio has 2 free, Demo Warehouse 8, Unplaced 6 (the A3 setup).
 */
function draftEditor(): SourceEditorData {
  return {
    sliceId: "ba-ux1",
    mode: "AUTO",
    rows: [
      {
        key: "LOCATION:st",
        locationId: "st",
        label: "Demo Studio",
        pending: 0,
        out: 0,
        free: 2,
      },
      {
        key: "LOCATION:wh",
        locationId: "wh",
        label: "Demo Warehouse",
        pending: 4,
        out: 0,
        free: 8,
      },
      {
        key: "UNPLACED:",
        locationId: null,
        label: "Unplaced",
        pending: 6,
        out: 0,
        free: 6,
      },
    ],
    unassignedPending: 0,
    unknownOut: 0,
    stranded: [],
  };
}

describe("checkSplit", () => {
  it("passes a split that adds up and fits everywhere", () => {
    const check = checkSplit({
      editor: draftEditor(),
      values: { "LOCATION:st": "2", "LOCATION:wh": "4", "UNPLACED:": "4" },
      required: 10,
      unitLabel: "pcs",
    });

    expect(check).toEqual({
      rows: {},
      total: null,
      typed: 10,
      blocking: false,
    });
  });

  it("blocks a source raised past its free units and names the limit", () => {
    const check = checkSplit({
      editor: draftEditor(),
      values: { "LOCATION:st": "4", "LOCATION:wh": "4", "UNPLACED:": "2" },
      required: 10,
      unitLabel: "pcs",
    });

    expect(check.rows["LOCATION:st"]).toEqual({
      kind: "over",
      message: "Only 2 free",
      blocking: true,
    });
    expect(check.blocking).toBe(true);
  });

  it("names the gap when the inputs do not add up", () => {
    const tooMany = checkSplit({
      editor: draftEditor(),
      values: { "LOCATION:st": "2", "LOCATION:wh": "4", "UNPLACED:": "6" },
      required: 10,
      unitLabel: "pcs",
    });
    expect(tooMany.total).toBe("2 pcs too many: the sources must add up to 10");
    expect(tooMany.blocking).toBe(true);

    const tooFew = checkSplit({
      editor: draftEditor(),
      values: { "LOCATION:st": "0", "LOCATION:wh": "4", "UNPLACED:": "3" },
      required: 10,
      unitLabel: "pcs",
    });
    expect(tooFew.total).toBe(
      "3 pcs still to assign: the sources must add up to 10"
    );
  });

  it("flags a blank input without counting it as 0", () => {
    const check = checkSplit({
      editor: draftEditor(),
      values: { "LOCATION:st": "", "LOCATION:wh": "4", "UNPLACED:": "6" },
      required: 10,
    });

    expect(check.rows["LOCATION:st"]?.kind).toBe("blank");
    // The total waits for every input to parse, so it does not pile on.
    expect(check.total).toBeNull();
    expect(check.blocking).toBe(true);
  });

  it("warns without blocking when a source was already short and is not raised", () => {
    const editor = draftEditor();
    editor.rows[0] = { ...editor.rows[0], pending: 7 };
    const check = checkSplit({
      editor,
      values: { "LOCATION:st": "7", "LOCATION:wh": "3", "UNPLACED:": "0" },
      required: 10,
    });

    expect(check.rows["LOCATION:st"]).toEqual({
      kind: "over",
      message: "Only 2 free",
      blocking: false,
    });
    expect(check.blocking).toBe(false);
  });
});

describe("rebalanceThroughUnplaced", () => {
  it("moves Unplaced by what a location gained", () => {
    expect(
      rebalanceThroughUnplaced({
        editor: draftEditor(),
        values: { "LOCATION:st": "2", "LOCATION:wh": "4", "UNPLACED:": "6" },
        changedKey: "LOCATION:st",
        required: 10,
      })
    ).toEqual({
      values: { "LOCATION:st": "2", "LOCATION:wh": "4", "UNPLACED:": "4" },
      unplacedTo: 4,
    });
  });

  it("never touches another location, and leaves Unplaced when it would go below 0", () => {
    const values = { "LOCATION:st": "2", "LOCATION:wh": "9", "UNPLACED:": "6" };
    expect(
      rebalanceThroughUnplaced({
        editor: draftEditor(),
        values,
        changedKey: "LOCATION:wh",
        required: 10,
      })
    ).toEqual({ values, unplacedTo: null });
  });

  it("leaves Unplaced alone when it would pass its free units", () => {
    const values = { "LOCATION:st": "0", "LOCATION:wh": "0", "UNPLACED:": "6" };
    expect(
      rebalanceThroughUnplaced({
        editor: draftEditor(),
        values,
        changedKey: "LOCATION:wh",
        required: 10,
      }).unplacedTo
    ).toBeNull();
  });

  it("does not move Unplaced for an edit to Unplaced itself or an unfinished input", () => {
    const editor = draftEditor();
    expect(
      rebalanceThroughUnplaced({
        editor,
        values: { "LOCATION:st": "0", "LOCATION:wh": "4", "UNPLACED:": "3" },
        changedKey: "UNPLACED:",
        required: 10,
      }).unplacedTo
    ).toBeNull();
    expect(
      rebalanceThroughUnplaced({
        editor,
        values: { "LOCATION:st": "", "LOCATION:wh": "4", "UNPLACED:": "6" },
        changedKey: "LOCATION:st",
        required: 10,
      }).unplacedTo
    ).toBeNull();
  });

  it("follows a new quantity when nothing named a source", () => {
    expect(
      rebalanceThroughUnplaced({
        editor: draftEditor(),
        values: { "LOCATION:st": "0", "LOCATION:wh": "4", "UNPLACED:": "6" },
        changedKey: null,
        required: 8,
      }).unplacedTo
    ).toBe(4);
  });
});

describe("resolveManualSources against free units", () => {
  it("refuses a source raised past its free units, even on a draft", () => {
    expect(
      resolveManualSources({
        editor: draftEditor(),
        values: { "LOCATION:st": "4", "LOCATION:wh": "4", "UNPLACED:": "2" },
        quantityDelta: 4,
        unitLabel: "pcs",
      })
    ).toEqual({
      ok: false,
      message: "Not enough at Demo Studio: only 2 pcs free.",
    });
  });
});
