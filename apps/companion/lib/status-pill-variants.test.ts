/**
 * Tests for the status pill looks.
 *
 * Each case pins the exact styles one look draws with, so changing a number
 * is a deliberate visual change on every screen that uses the look.
 *
 * These run under Node's test runner via tsx, so this file and the module it
 * tests must not import React Native, Expo, or `@/`-aliased paths.
 *
 * @see ./status-pill-variants.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { statusChipStackStyle, statusPillStyles } from "./status-pill-variants";

test("a list row pill is the smallest: 6 by 2 padding, a 6pt dot, medium type", () => {
  assert.deepEqual(statusPillStyles("row"), {
    pill: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: 9999,
      gap: 4,
    },
    dot: { width: 6, height: 6, borderRadius: 3 },
    text: { fontSize: 12, fontWeight: "500" },
  });
});

test("a detail header pill pads 8 by 3 around a 6pt dot and medium type", () => {
  assert.deepEqual(statusPillStyles("header"), {
    pill: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 9999,
      gap: 4,
    },
    dot: { width: 6, height: 6, borderRadius: 3 },
    text: { fontSize: 12, fontWeight: "500" },
  });
});

test("a kits list pill pads 8 by 4, gaps 5, and sets semibold type", () => {
  assert.deepEqual(statusPillStyles("kitList"), {
    pill: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderRadius: 9999,
      gap: 5,
    },
    dot: { width: 6, height: 6, borderRadius: 3 },
    text: { fontSize: 12, fontWeight: "600" },
  });
});

test("a Home pill pads 8 by 3 around an 8pt dot and semibold type", () => {
  assert.deepEqual(statusPillStyles("home"), {
    pill: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 9999,
      gap: 4,
    },
    dot: { width: 8, height: 8, borderRadius: 4 },
    text: { fontSize: 12, fontWeight: "600" },
  });
});

test("beside a detail title the chip sits next to the pill and may wrap", () => {
  assert.deepEqual(statusChipStackStyle("header"), {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 4,
  });
});

test("on a list row the chip sits under the pill, right-aligned, so the title keeps its width", () => {
  for (const variant of ["row", "kitList", "home"] as const) {
    assert.deepEqual(
      statusChipStackStyle(variant),
      {
        flexDirection: "column",
        alignItems: "flex-end",
        flexWrap: "nowrap",
        gap: 4,
      },
      variant
    );
  }
});
