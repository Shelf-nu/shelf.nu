/**
 * Tests for the booking detail's kit grouping rules.
 *
 * These run under Node's test runner via tsx, so this file and the module it
 * tests must not import React Native, Expo, or `@/`-aliased paths.
 *
 * The rules under test are the ones a screenshot cannot check: which kit a
 * quantity-tracked asset is grouped under when its slices disagree, what a
 * kit's badge says on a booking that is over, how a selection counts a kit as
 * one thing (on the button and in the check-out and check-in alerts), and when
 * a removal may name the kit instead of listing its assets.
 *
 * @see ./booking-kit-rows.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  bookingRowKey,
  buildBookingRows,
  countBookingBatch,
  countSelection,
  describeBatchConfirm,
  describeBatchResult,
  describeBatch,
  describeBookingRows,
  describeSelection,
  getBookingAssetState,
  isBookingAssetSelectable,
  keepSelectableSelection,
  resolveBookingKitBadge,
  resolveKitSelectionState,
  selectableKitMembers,
  splitRemovalSelection,
  unitsStillOut,
  type BookingRow,
  hasRowsSelectableForCheckout,
} from "./booking-kit-rows";
import type { BookingAsset, BookingKit } from "./api/types";

function asset(
  overrides: Partial<BookingAsset> & { id: string }
): BookingAsset {
  return {
    title: `Asset ${overrides.id}`,
    status: "AVAILABLE",
    mainImage: null,
    kitId: null,
    category: null,
    kit: null,
    ...overrides,
  };
}

type KitBadgeArgs = Parameters<typeof resolveBookingKitBadge>[0];

/**
 * The kit badge on a booking with no check-out sessions, unless the case
 * says otherwise.
 */
function kitBadge(
  args: Omit<KitBadgeArgs, "hasCheckoutSessions"> & {
    hasCheckoutSessions?: boolean;
  }
) {
  return resolveBookingKitBadge({ hasCheckoutSessions: false, ...args });
}

function inKit(id: string, kitId: string, name: string): BookingAsset {
  return asset({ id, kitId, kit: { id: kitId, name } });
}

const cameraKit: BookingKit = {
  id: "kit-1",
  name: "Camera Kit",
  status: "AVAILABLE",
  image: null,
  imageExpiration: null,
  category: null,
  location: null,
  assetCount: 2,
};

// ---------------------------------------------------------------------------
// Grouping
// ---------------------------------------------------------------------------

test("a kit's header takes the place of its first member", () => {
  const rows = buildBookingRows({
    assets: [
      asset({ id: "loose-1" }),
      inKit("m1", "kit-1", "Camera Kit"),
      inKit("m2", "kit-1", "Camera Kit"),
      asset({ id: "loose-2" }),
    ],
    kits: [cameraKit],
    expandedKitIds: new Set(),
  });

  assert.deepEqual(rows.map(bookingRowKey), [
    "asset:loose-1",
    "kit:kit-1",
    "asset:loose-2",
  ]);
});

test("expanding a kit lists its members under the header", () => {
  const rows = buildBookingRows({
    assets: [
      inKit("m1", "kit-1", "Camera Kit"),
      inKit("m2", "kit-1", "Camera Kit"),
    ],
    kits: [cameraKit],
    expandedKitIds: new Set(["kit-1"]),
  });

  assert.deepEqual(rows.map(bookingRowKey), [
    "kit:kit-1",
    "asset:m1",
    "asset:m2",
    "kit-end:kit-1",
  ]);
  assert.equal(
    rows.filter((row) => row.type === "asset").every((row) => row.inKit),
    true
  );
});

test("a header carries every member, expanded or not", () => {
  const [header] = buildBookingRows({
    assets: [
      inKit("m1", "kit-1", "Camera Kit"),
      inKit("m2", "kit-1", "Camera Kit"),
    ],
    kits: [cameraKit],
    expandedKitIds: new Set(),
  });

  assert.equal(header.type, "kit");
  assert.equal(header.type === "kit" && header.members.length, 2);
});

test("an asset whose slices disagree on a kit stays standalone", () => {
  // The server reports `kitId: null` for a quantity-tracked asset booked both
  // standalone and through a kit — there is no single kit to group it under.
  const rows = buildBookingRows({
    assets: [
      asset({
        id: "qt-1",
        type: "QUANTITY_TRACKED",
        kitId: null,
        kit: null,
        slices: [
          { bookingAssetId: "ba1", quantity: 2, assetKitId: null, kit: null },
          {
            bookingAssetId: "ba2",
            quantity: 3,
            assetKitId: "ak1",
            kit: { id: "kit-1", name: "Camera Kit" },
          },
        ],
      }),
    ],
    kits: [cameraKit],
    expandedKitIds: new Set(),
  });

  assert.deepEqual(rows.map(bookingRowKey), ["asset:qt-1"]);
});

test("interleaved kits keep their members in the order the server sent", () => {
  const rows = buildBookingRows({
    assets: [
      inKit("a1", "kit-1", "Camera Kit"),
      inKit("b1", "kit-2", "Rig"),
      inKit("a2", "kit-1", "Camera Kit"),
    ],
    kits: undefined,
    expandedKitIds: new Set(["kit-1", "kit-2"]),
  });

  assert.deepEqual(rows.map(bookingRowKey), [
    "kit:kit-1",
    "asset:a1",
    "asset:a2",
    "kit-end:kit-1",
    "kit:kit-2",
    "asset:b1",
    "kit-end:kit-2",
  ]);
});

test("a kit the server did not describe still gets a header", () => {
  const [header] = buildBookingRows({
    assets: [inKit("m1", "kit-1", "Camera Kit")],
    kits: undefined,
    expandedKitIds: new Set(),
  });

  assert.equal(header.type === "kit" && header.name, "Camera Kit");
  assert.equal(header.type === "kit" && header.kit, null);
});

// ---------------------------------------------------------------------------
// Counts
// ---------------------------------------------------------------------------

test("the count names assets and kits separately", () => {
  assert.equal(
    describeBookingRows({ standaloneAssetCount: 18, kitCount: 2 }),
    "18 assets and 2 kits"
  );
  assert.equal(
    describeBookingRows({ standaloneAssetCount: 1, kitCount: 1 }),
    "1 asset and 1 kit"
  );
});

test("a booking of nothing but kits does not mention assets", () => {
  assert.equal(
    describeBookingRows({ standaloneAssetCount: 0, kitCount: 2 }),
    "2 kits"
  );
});

test("a booking with no kits at all still says how many assets", () => {
  assert.equal(
    describeBookingRows({ standaloneAssetCount: 0, kitCount: 0 }),
    "0 assets"
  );
});

// ---------------------------------------------------------------------------
// The kit badge
// ---------------------------------------------------------------------------

test("without a kit record there is nothing to badge", () => {
  assert.equal(
    kitBadge({
      kit: null,
      members: [inKit("m1", "kit-1", "Camera Kit")],
      bookingStatus: "RESERVED",
      checkedInAssetIds: [],
    }),
    null
  );
});

test("a reserved booking shows the kit's own status", () => {
  assert.deepEqual(
    kitBadge({
      kit: { ...cameraKit, status: "CHECKED_OUT" },
      members: [inKit("m1", "kit-1", "Camera Kit")],
      bookingStatus: "RESERVED",
      checkedInAssetIds: [],
    }),
    { tone: "CHECKED_OUT", label: "Checked out", outOfServiceChip: false }
  );
});

test("every member back on a running booking reads as already checked in", () => {
  assert.deepEqual(
    kitBadge({
      kit: cameraKit,
      members: [
        inKit("m1", "kit-1", "Camera Kit"),
        inKit("m2", "kit-1", "Camera Kit"),
      ],
      bookingStatus: "ONGOING",
      checkedInAssetIds: ["m1", "m2"],
    }),
    {
      tone: "PARTIALLY_CHECKED_IN",
      label: "Already checked in",
      outOfServiceChip: false,
    }
  );
});

test("one member still out keeps the kit on its own status", () => {
  assert.deepEqual(
    kitBadge({
      kit: { ...cameraKit, status: "CHECKED_OUT" },
      members: [
        inKit("m1", "kit-1", "Camera Kit"),
        inKit("m2", "kit-1", "Camera Kit"),
      ],
      bookingStatus: "ONGOING",
      checkedInAssetIds: ["m1"],
    }),
    { tone: "CHECKED_OUT", label: "Checked out", outOfServiceChip: false }
  );
});

test("a quantity-tracked member is back when no units are left to reconcile", () => {
  const member = { ...inKit("m1", "kit-1", "Camera Kit") };
  member.type = "QUANTITY_TRACKED";
  member.quantity = 5;
  member.remainingToCheckIn = 0;
  // remainingToCheckOut returns to the booked figure once units are back, so
  // reading it here would report a fully-returned member as never gone.
  member.remainingToCheckOut = 5;

  assert.deepEqual(
    kitBadge({
      kit: cameraKit,
      members: [member],
      bookingStatus: "OVERDUE",
      checkedInAssetIds: [],
    }),
    {
      tone: "PARTIALLY_CHECKED_IN",
      label: "Already checked in",
      outOfServiceChip: false,
    }
  );
});

test("a quantity-tracked member with units outstanding is not back", () => {
  const member = { ...inKit("m1", "kit-1", "Camera Kit") };
  member.type = "QUANTITY_TRACKED";
  member.quantity = 5;
  member.remainingToCheckIn = 2;

  assert.deepEqual(
    kitBadge({
      kit: cameraKit,
      members: [member],
      bookingStatus: "ONGOING",
      checkedInAssetIds: [],
    }),
    { tone: "AVAILABLE", label: "Available", outOfServiceChip: false }
  );
});

test("a finished booking with no check-out markers reads as returned", () => {
  // A single check-out action writes no per-slice records; the whole booking
  // went out.
  assert.deepEqual(
    kitBadge({
      kit: cameraKit,
      members: [inKit("m1", "kit-1", "Camera Kit")],
      bookingStatus: "COMPLETE",
      checkedInAssetIds: [],
      checkedOutAssetIds: [],
    }),
    { tone: "returned", label: "Returned", outOfServiceChip: false }
  );
});

test("a finished booking reads as returned when every member went out", () => {
  assert.deepEqual(
    kitBadge({
      kit: cameraKit,
      members: [
        inKit("m1", "kit-1", "Camera Kit"),
        inKit("m2", "kit-1", "Camera Kit"),
      ],
      bookingStatus: "ARCHIVED",
      checkedInAssetIds: [],
      checkedOutAssetIds: ["m1", "m2", "other"],
    }),
    { tone: "returned", label: "Returned", outOfServiceChip: false }
  );
});

test("a marker elsewhere on the booking leaves this kit's reading alone", () => {
  // Markers are per slice and the all-at-once check-out writes none, so a kit
  // no member of which carries one still reads as having gone out — however
  // many the rest of the booking has picked up since.
  assert.deepEqual(
    kitBadge({
      kit: cameraKit,
      members: [
        inKit("m1", "kit-1", "Camera Kit"),
        inKit("m2", "kit-1", "Camera Kit"),
      ],
      bookingStatus: "COMPLETE",
      checkedInAssetIds: [],
      checkedOutAssetIds: ["added-later"],
    }),
    { tone: "returned", label: "Returned", outOfServiceChip: false }
  );
});

/** A Camera Kit member that is out of service, as the booking detail sends it. */
const brokenMember = (id: string): BookingAsset => ({
  ...inKit(id, "kit-1", "Camera Kit"),
  outOfServiceAt: "2026-12-01T09:30:00.000Z",
});

test("an available kit with an out-of-service member reads Out of service, not Available", () => {
  assert.deepEqual(
    kitBadge({
      kit: cameraKit,
      members: [inKit("m1", "kit-1", "Camera Kit"), brokenMember("m2")],
      bookingStatus: "RESERVED",
      checkedInAssetIds: [],
    }),
    {
      tone: "OUT_OF_SERVICE",
      label: "Out of service",
      outOfServiceChip: false,
    }
  );
});

test("a held kit with an out-of-service member keeps its status and gets the chip", () => {
  for (const [status, label] of [
    ["CHECKED_OUT", "Checked out"],
    ["IN_CUSTODY", "In custody"],
  ] as const) {
    assert.deepEqual(
      kitBadge({
        kit: { ...cameraKit, status },
        members: [inKit("m1", "kit-1", "Camera Kit"), brokenMember("m2")],
        bookingStatus: "ONGOING",
        checkedInAssetIds: [],
      }),
      { tone: status, label, outOfServiceChip: true }
    );
  }
});

test("a kit already checked in keeps saying so, with the chip", () => {
  assert.deepEqual(
    kitBadge({
      kit: cameraKit,
      members: [brokenMember("m1")],
      bookingStatus: "ONGOING",
      checkedInAssetIds: ["m1"],
    }),
    {
      tone: "PARTIALLY_CHECKED_IN",
      label: "Already checked in",
      outOfServiceChip: true,
    }
  );
});

test("an archived out-of-service member does not mark its kit", () => {
  assert.deepEqual(
    kitBadge({
      kit: cameraKit,
      members: [
        inKit("m1", "kit-1", "Camera Kit"),
        { ...brokenMember("m2"), archivedAt: "2026-12-02T09:30:00.000Z" },
      ],
      bookingStatus: "RESERVED",
      checkedInAssetIds: [],
    }),
    { tone: "AVAILABLE", label: "Available", outOfServiceChip: false }
  );
});

test("a returned kit says Returned alone, whatever its members are now", () => {
  assert.deepEqual(
    kitBadge({
      kit: cameraKit,
      members: [brokenMember("m1")],
      bookingStatus: "COMPLETE",
      checkedInAssetIds: [],
      checkedOutAssetIds: ["m1"],
    }),
    { tone: "returned", label: "Returned", outOfServiceChip: false }
  );
});

test("with an out-of-service member and no markers, the check-out sessions decide", () => {
  const args = {
    kit: cameraKit,
    members: [inKit("m1", "kit-1", "Camera Kit"), brokenMember("m2")],
    bookingStatus: "COMPLETE",
    checkedInAssetIds: [],
    checkedOutAssetIds: [],
  };
  // No session: the kit left all at once and came back.
  assert.deepEqual(kitBadge({ ...args, hasCheckoutSessions: false }), {
    tone: "returned",
    label: "Returned",
    outOfServiceChip: false,
  });
  // Checked out by scan: the kit never left, so it shows its state now.
  assert.deepEqual(kitBadge({ ...args, hasCheckoutSessions: true }), {
    tone: "OUT_OF_SERVICE",
    label: "Out of service",
    outOfServiceChip: false,
  });
});

test("a kit that stayed behind on a finished booking shows its state now", () => {
  assert.deepEqual(
    kitBadge({
      kit: cameraKit,
      members: [inKit("m1", "kit-1", "Camera Kit"), brokenMember("m2")],
      bookingStatus: "COMPLETE",
      checkedInAssetIds: [],
      checkedOutAssetIds: ["m1"],
    }),
    {
      tone: "OUT_OF_SERVICE",
      label: "Out of service",
      outOfServiceChip: false,
    }
  );
});

test("a kit that never fully left a finished booking is not returned", () => {
  assert.deepEqual(
    kitBadge({
      kit: cameraKit,
      members: [
        inKit("m1", "kit-1", "Camera Kit"),
        inKit("m2", "kit-1", "Camera Kit"),
      ],
      bookingStatus: "COMPLETE",
      checkedInAssetIds: [],
      checkedOutAssetIds: ["m1"],
    }),
    { tone: "AVAILABLE", label: "Available", outOfServiceChip: false }
  );
});

test("on a booking checked out by scan, a kit with no marked member never left", () => {
  // With check-out sessions on the booking, a kit that went out was scanned
  // and carries markers. One without any stayed behind.
  for (const checkedOutAssetIds of [[], ["added-later"]]) {
    assert.deepEqual(
      kitBadge({
        kit: cameraKit,
        members: [
          inKit("m1", "kit-1", "Camera Kit"),
          inKit("m2", "kit-1", "Camera Kit"),
        ],
        bookingStatus: "COMPLETE",
        checkedInAssetIds: [],
        checkedOutAssetIds,
        hasCheckoutSessions: true,
      }),
      { tone: "AVAILABLE", label: "Available", outOfServiceChip: false }
    );
  }
});

test("on a booking checked out by scan, a kit whose members all went out is returned", () => {
  assert.deepEqual(
    kitBadge({
      kit: cameraKit,
      members: [
        inKit("m1", "kit-1", "Camera Kit"),
        inKit("m2", "kit-1", "Camera Kit"),
      ],
      bookingStatus: "COMPLETE",
      checkedInAssetIds: [],
      checkedOutAssetIds: ["m1", "m2"],
      hasCheckoutSessions: true,
    }),
    { tone: "returned", label: "Returned", outOfServiceChip: false }
  );
});

test("with no check-out sessions, a kit with no marked member went out all at once", () => {
  assert.deepEqual(
    kitBadge({
      kit: cameraKit,
      members: [inKit("m1", "kit-1", "Camera Kit")],
      bookingStatus: "COMPLETE",
      checkedInAssetIds: [],
      checkedOutAssetIds: [],
      hasCheckoutSessions: false,
    }),
    { tone: "returned", label: "Returned", outOfServiceChip: false }
  );
});

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

test("removal offers every row", () => {
  assert.equal(
    isBookingAssetSelectable(asset({ id: "a1" }), "remove", []),
    true
  );
});

test("check-out skips an asset that is already back", () => {
  assert.equal(
    isBookingAssetSelectable(asset({ id: "a1" }), "checkout", ["a1"]),
    false
  );
});

test("check-out offers a quantity-tracked asset with units still reserved", () => {
  assert.equal(
    isBookingAssetSelectable(
      asset({
        id: "a1",
        type: "QUANTITY_TRACKED",
        status: "AVAILABLE",
        remainingToCheckOut: 3,
      }),
      "checkout",
      []
    ),
    true
  );
});

test("a header reads as fully selected once its selectable members are", () => {
  const members = [
    asset({ id: "m1", status: "CHECKED_OUT" }),
    asset({ id: "m2", status: "AVAILABLE" }),
  ];
  // Only m1 is checkinable, so picking it alone is the whole selectable set.
  assert.equal(
    resolveKitSelectionState({
      members,
      selectMode: "checkin",
      selectedAssetIds: new Set(["m1"]),
      checkedInAssetIds: [],
    }),
    "all"
  );
});

test("a header reads as partly selected while a member is unpicked", () => {
  assert.equal(
    resolveKitSelectionState({
      members: [asset({ id: "m1" }), asset({ id: "m2" })],
      selectMode: "remove",
      selectedAssetIds: new Set(["m1"]),
      checkedInAssetIds: [],
    }),
    "some"
  );
});

test("a header whose members the mode cannot touch is unselectable", () => {
  assert.equal(
    resolveKitSelectionState({
      members: [asset({ id: "m1", status: "AVAILABLE" })],
      selectMode: "checkin",
      selectedAssetIds: new Set(),
      checkedInAssetIds: [],
    }),
    "unselectable"
  );
});

// ---------------------------------------------------------------------------
// Removal
// ---------------------------------------------------------------------------

function rowsFor(
  members: BookingAsset[],
  kit: BookingKit | null
): BookingRow[] {
  return [{ type: "kit", kitId: "kit-1", name: "Camera Kit", kit, members }];
}

test("a wholly selected kit the booking holds entirely travels as a kit", () => {
  const members = [
    inKit("m1", "kit-1", "Camera Kit"),
    inKit("m2", "kit-1", "Camera Kit"),
  ];
  assert.deepEqual(
    splitRemovalSelection({
      rows: rowsFor(members, cameraKit),
      selectedAssetIds: new Set(["m1", "m2"]),
    }),
    { assetIds: [], kitIds: ["kit-1"], standaloneAssetIds: [] }
  );
});

test("a kit the booking only partly holds travels as asset ids", () => {
  // The remove endpoint expands a kit to ALL its assets, so naming this kit
  // would drop the third member's rows, which nobody selected.
  const members = [
    inKit("m1", "kit-1", "Camera Kit"),
    inKit("m2", "kit-1", "Camera Kit"),
  ];
  assert.deepEqual(
    splitRemovalSelection({
      rows: rowsFor(members, { ...cameraKit, assetCount: 3 }),
      selectedAssetIds: new Set(["m1", "m2"]),
    }),
    { assetIds: ["m1", "m2"], kitIds: [], standaloneAssetIds: [] }
  );
});

test("a partly selected kit travels as asset ids", () => {
  const members = [
    inKit("m1", "kit-1", "Camera Kit"),
    inKit("m2", "kit-1", "Camera Kit"),
  ];
  assert.deepEqual(
    splitRemovalSelection({
      rows: rowsFor(members, cameraKit),
      selectedAssetIds: new Set(["m1"]),
    }),
    { assetIds: ["m1"], kitIds: [], standaloneAssetIds: [] }
  );
});

test("without kit records nothing travels as a kit", () => {
  const members = [
    inKit("m1", "kit-1", "Camera Kit"),
    inKit("m2", "kit-1", "Camera Kit"),
  ];
  assert.deepEqual(
    splitRemovalSelection({
      rows: rowsFor(members, null),
      selectedAssetIds: new Set(["m1", "m2"]),
    }),
    { assetIds: ["m1", "m2"], kitIds: [], standaloneAssetIds: [] }
  );
});

test("standalone assets picked alongside a kit keep their own ids", () => {
  const members = [
    inKit("m1", "kit-1", "Camera Kit"),
    inKit("m2", "kit-1", "Camera Kit"),
  ];
  const rows: BookingRow[] = [
    ...rowsFor(members, cameraKit),
    { type: "asset", item: asset({ id: "loose-1" }), inKit: false },
  ];
  const { assetIds, kitIds, standaloneAssetIds } = splitRemovalSelection({
    rows,
    selectedAssetIds: new Set(["m1", "m2", "loose-1"]),
  });
  assert.deepEqual(kitIds, ["kit-1"]);
  assert.deepEqual(assetIds, ["loose-1"]);
  assert.deepEqual(standaloneAssetIds, ["loose-1"]);
});

test("a member of an unnamed kit stops any kit being named", () => {
  // Naming a kit makes the endpoint read the bare ids beside it as
  // "delete the row with no kit". A member of a kit that is NOT named has no
  // such row, so it would be reported removed and quietly stay. The whole
  // selection travels as bare ids instead, which removes every slice.
  const audio = [
    inKit("a1", "kit-1", "Camera Kit"),
    inKit("a2", "kit-1", "Camera Kit"),
  ];
  const rig = [
    inKit("b1", "kit-2", "Rig"),
    inKit("b2", "kit-2", "Rig"),
    inKit("b3", "kit-2", "Rig"),
  ];
  const rows: BookingRow[] = [
    {
      type: "kit",
      kitId: "kit-1",
      name: "Camera Kit",
      kit: cameraKit,
      members: audio,
    },
    {
      type: "kit",
      kitId: "kit-2",
      name: "Rig",
      kit: { ...cameraKit, id: "kit-2", name: "Rig", assetCount: 3 },
      members: rig,
    },
  ];

  // Whole of kit-1 picked, plus ONE member of kit-2.
  const { assetIds, kitIds, standaloneAssetIds } = splitRemovalSelection({
    rows,
    selectedAssetIds: new Set(["a1", "a2", "b1"]),
  });

  assert.deepEqual(kitIds, []);
  assert.deepEqual(assetIds.sort(), ["a1", "a2", "b1"]);
  // The plain-ids path gives the distinction up: every slice of each is meant
  // to go, so nothing is scoped to a kit-less row.
  assert.deepEqual(standaloneAssetIds, []);
});

test("an asset shown standalone says so whatever else is picked", () => {
  // A quantity-tracked asset whose slices disagree gets a row of its own while
  // still holding kit-driven rows. Kit membership cannot see that, so the
  // explicit list is what tells the server the user ticked the loose row —
  // and it says the same thing whether or not an unrelated kit travels beside
  // it.
  const members = [
    inKit("m1", "kit-1", "Camera Kit"),
    inKit("m2", "kit-1", "Camera Kit"),
  ];
  const mixedSlices = asset({
    id: "qt-1",
    type: "QUANTITY_TRACKED",
    kitId: null,
    kit: null,
    slices: [
      { bookingAssetId: "ba1", quantity: 2, assetKitId: null, kit: null },
      {
        bookingAssetId: "ba2",
        quantity: 3,
        assetKitId: "ak-other",
        kit: { id: "kit-9", name: "Lighting" },
      },
    ],
  });
  const rows: BookingRow[] = [
    ...rowsFor(members, cameraKit),
    { type: "asset", item: mixedSlices, inKit: false },
  ];

  assert.deepEqual(
    splitRemovalSelection({
      rows,
      selectedAssetIds: new Set(["m1", "m2", "qt-1"]),
    }),
    { assetIds: ["qt-1"], kitIds: ["kit-1"], standaloneAssetIds: ["qt-1"] }
  );

  assert.deepEqual(
    splitRemovalSelection({ rows, selectedAssetIds: new Set(["qt-1"]) }),
    { assetIds: ["qt-1"], kitIds: [], standaloneAssetIds: ["qt-1"] }
  );
});

test("expanding a kit does not change what the removal posts", () => {
  // An expanded kit emits its members as asset rows as well. Those rows carry
  // `inKit`, so they are never counted as rows the asset holds in its own
  // right — a removal must read the same whether the kit is open or shut.
  const members = [
    inKit("m1", "kit-1", "Camera Kit"),
    inKit("m2", "kit-1", "Camera Kit"),
  ];
  const looseRow = {
    type: "asset" as const,
    item: asset({ id: "loose-1" }),
    inKit: false,
  };
  const collapsed: BookingRow[] = [...rowsFor(members, cameraKit), looseRow];
  const expanded: BookingRow[] = [
    ...rowsFor(members, cameraKit),
    { type: "asset", item: members[0], inKit: true },
    { type: "asset", item: members[1], inKit: true },
    { type: "kit-end", kitId: "kit-1" },
    looseRow,
  ];
  const selectedAssetIds = new Set(["m1", "m2", "loose-1"]);

  assert.deepEqual(
    splitRemovalSelection({ rows: expanded, selectedAssetIds }),
    splitRemovalSelection({ rows: collapsed, selectedAssetIds })
  );
  assert.deepEqual(
    splitRemovalSelection({ rows: expanded, selectedAssetIds }),
    {
      assetIds: ["loose-1"],
      kitIds: ["kit-1"],
      standaloneAssetIds: ["loose-1"],
    }
  );
});

test("a standalone asset beside a whole kit still lets the kit be named", () => {
  // The guard above must not fire for a genuinely loose asset — it has the
  // row the endpoint looks for.
  const members = [
    inKit("m1", "kit-1", "Camera Kit"),
    inKit("m2", "kit-1", "Camera Kit"),
  ];
  const rows: BookingRow[] = [
    ...rowsFor(members, cameraKit),
    { type: "asset", item: asset({ id: "loose-1" }), inKit: false },
  ];

  const { assetIds, kitIds, standaloneAssetIds } = splitRemovalSelection({
    rows,
    selectedAssetIds: new Set(["m1", "m2", "loose-1"]),
  });

  assert.deepEqual(kitIds, ["kit-1"]);
  assert.deepEqual(assetIds, ["loose-1"]);
  assert.deepEqual(standaloneAssetIds, ["loose-1"]);
});

// ---------------------------------------------------------------------------
// Selectability, remaining branches
// ---------------------------------------------------------------------------

test("nothing is selectable outside a selection mode", () => {
  assert.equal(isBookingAssetSelectable(asset({ id: "a1" }), null, []), false);
});

test("check-in offers a quantity-tracked asset with units still to reconcile", () => {
  assert.equal(
    isBookingAssetSelectable(
      asset({ id: "a1", type: "QUANTITY_TRACKED", remainingToCheckIn: 4 }),
      "checkin",
      []
    ),
    true
  );
});

test("check-in skips a quantity-tracked asset with nothing left to reconcile", () => {
  assert.equal(
    isBookingAssetSelectable(
      asset({ id: "a1", type: "QUANTITY_TRACKED", remainingToCheckIn: 0 }),
      "checkin",
      []
    ),
    false
  );
});

// ---------------------------------------------------------------------------
// Check-in eligibility by units actually out
// ---------------------------------------------------------------------------

/** A kit member booked `booked` units, with `out` sent and `back` returned. */
function qtyMember(
  id: string,
  booked: number,
  out: number,
  back: number
): BookingAsset {
  const member = { ...inKit(id, "kit-1", "Camera Kit") };
  member.type = "QUANTITY_TRACKED";
  member.quantity = booked;
  member.dispatchedUnitsTotal = out;
  member.dispositionedUnitsTotal = back;
  // Booked minus dispositioned, which is what the server sends and what the
  // old rule read. On a never-dispatched row it equals the booked quantity,
  // which is exactly the number that made the bug.
  member.remainingToCheckIn = Math.max(0, booked - back);
  return member;
}

test("units still out is what went out less what came back", () => {
  assert.equal(unitsStillOut(qtyMember("m1", 4, 3, 1)), 2);
});

test("units still out never goes negative", () => {
  assert.equal(unitsStillOut(qtyMember("m1", 4, 2, 3)), 0);
});

test("check-in skips a quantity-tracked asset that never went out", () => {
  // The reported bug: booked 4, nothing dispatched. `remainingToCheckIn` is 4
  // and offering on it got the server's "never checked out" refusal.
  const member = qtyMember("m1", 4, 0, 0);
  assert.equal(member.remainingToCheckIn, 4);
  assert.equal(isBookingAssetSelectable(member, "checkin", []), false);
});

test("check-in offers a quantity-tracked asset that is partly out", () => {
  assert.equal(
    isBookingAssetSelectable(qtyMember("m1", 4, 2, 0), "checkin", []),
    true
  );
});

test("check-in skips a quantity-tracked asset whose units are all back", () => {
  assert.equal(
    isBookingAssetSelectable(qtyMember("m1", 2, 2, 2), "checkin", []),
    false
  );
});

test("a kit whose member never went out is not offered for check-in", () => {
  assert.equal(
    resolveKitSelectionState({
      members: [qtyMember("m1", 4, 0, 0)],
      selectMode: "checkin",
      selectedAssetIds: new Set(),
      checkedInAssetIds: [],
    }),
    "unselectable"
  );
});

test("a kit whose member never went out still reads as Available", () => {
  // Never dispatched is not the same as back: the badge must not claim a
  // return that never happened.
  assert.deepEqual(
    kitBadge({
      kit: cameraKit,
      members: [qtyMember("m1", 4, 0, 0)],
      bookingStatus: "ONGOING",
      checkedInAssetIds: [],
    }),
    { tone: "AVAILABLE", label: "Available", outOfServiceChip: false }
  );
});

test("a kit whose units are all back reads as already checked in", () => {
  assert.deepEqual(
    kitBadge({
      kit: cameraKit,
      members: [qtyMember("m1", 2, 2, 2)],
      bookingStatus: "ONGOING",
      checkedInAssetIds: [],
    }),
    {
      tone: "PARTIALLY_CHECKED_IN",
      label: "Already checked in",
      outOfServiceChip: false,
    }
  );
});

test("units still out never exceeds what the endpoint will accept", () => {
  // A second trip inside one booking: 8 units have been sent out, 4 came back,
  // so 4 are physically out. `partialCheckinBooking` caps each claim at booked
  // minus everything dispositioned, which is 0 here, so those 4 cannot be
  // checked in yet and must not be offered.
  const member = qtyMember("m1", 4, 8, 4);
  assert.equal(member.remainingToCheckIn, 0);
  assert.equal(unitsStillOut(member), 0);
  assert.equal(isBookingAssetSelectable(member, "checkin", []), false);
});

test("a member on a second trip is not called back in", () => {
  // 4 booked, 8 sent out across two trips, 4 back. Reading the returns against
  // the booked quantity alone would call it done while the second trip is out.
  const member = qtyMember("m1", 4, 8, 4);
  assert.deepEqual(
    kitBadge({
      kit: cameraKit,
      members: [member],
      bookingStatus: "ONGOING",
      checkedInAssetIds: [],
    }),
    { tone: "AVAILABLE", label: "Available", outOfServiceChip: false }
  );
});

/**
 * The member ROW badge and the kit HEADER badge answer the same question from
 * the same counters, so no row may read "Returned" under a header that still
 * says the kit is out — and vice versa. Only a badge keyed on units can hold
 * that: the endpoint's remaining cap reaches zero on a second trip while the
 * units are still in the field.
 */
function rowAndHeaderAgree(member: BookingAsset): {
  rowSaysDone: boolean;
  headerSaysDone: boolean;
} {
  const state = getBookingAssetState({
    booked: member.quantity ?? 0,
    remOut: member.remainingToCheckOut,
    remIn: member.remainingToCheckIn,
    dispatched: member.dispatchedUnitsTotal,
    dispositioned: member.dispositionedUnitsTotal,
    bookingStatus: "ONGOING",
  });
  const badge = kitBadge({
    kit: cameraKit,
    members: [member],
    bookingStatus: "ONGOING",
    checkedInAssetIds: [],
  });
  return {
    rowSaysDone: state.key === "COMPLETE",
    headerSaysDone: badge?.tone === "PARTIALLY_CHECKED_IN",
  };
}

test("the row badge and the kit header agree on a never-dispatched member", () => {
  const { rowSaysDone, headerSaysDone } = rowAndHeaderAgree(
    qtyMember("m1", 4, 0, 0)
  );
  assert.equal(rowSaysDone, false);
  assert.equal(headerSaysDone, false);
});

test("the row badge and the kit header agree on a fully returned member", () => {
  const { rowSaysDone, headerSaysDone } = rowAndHeaderAgree(
    qtyMember("m1", 2, 2, 2)
  );
  assert.equal(rowSaysDone, true);
  assert.equal(headerSaysDone, true);
});

test("the row badge and the kit header agree on a member out a second time", () => {
  // 4 booked, 8 sent out across two trips, 4 back. Judged by the endpoint's
  // remaining cap the row reads "Returned" while the header still reads the
  // kit as out — the same screen claiming both.
  const member = qtyMember("m1", 4, 8, 4);
  assert.equal(member.remainingToCheckIn, 0);
  const { rowSaysDone, headerSaysDone } = rowAndHeaderAgree(member);
  assert.equal(rowSaysDone, false);
  assert.equal(headerSaysDone, false);
});

test("a member with units out reads as checked out on its row", () => {
  const state = getBookingAssetState({
    booked: 4,
    dispatched: 4,
    dispositioned: 0,
    bookingStatus: "ONGOING",
  });
  assert.equal(state.key, "ONGOING");
});

test("a partly dispatched member names how many units are out", () => {
  const state = getBookingAssetState({
    booked: 4,
    dispatched: 2,
    dispositioned: 0,
    bookingStatus: "ONGOING",
  });
  assert.equal(state.label, "2/4 out");
});

test("a never-dispatched member reads as reserved, not as out", () => {
  const state = getBookingAssetState({
    booked: 4,
    dispatched: 0,
    dispositioned: 0,
    bookingStatus: "ONGOING",
  });
  assert.equal(state.key, "RESERVED");
});

test("an older server without unit totals keeps the remaining-based badge", () => {
  const state = getBookingAssetState({
    booked: 4,
    remOut: 0,
    remIn: 0,
    bookingStatus: "ONGOING",
  });
  assert.equal(state.key, "COMPLETE");
});

test("check-out is unchanged by the units-out rule", () => {
  // A never-dispatched row is exactly what check-out is for.
  const member = qtyMember("m1", 4, 0, 0);
  member.remainingToCheckOut = 4;
  assert.equal(isBookingAssetSelectable(member, "checkout", []), true);
});

test("an older server without the two counters keeps the old rule", () => {
  const member = { ...inKit("m1", "kit-1", "Camera Kit") };
  member.type = "QUANTITY_TRACKED";
  member.quantity = 4;
  member.remainingToCheckIn = 4;

  assert.equal(unitsStillOut(member), 4);
  assert.equal(isBookingAssetSelectable(member, "checkin", []), true);
});

test("an older server judges a member back in by what is left to reconcile", () => {
  const member = { ...inKit("m1", "kit-1", "Camera Kit") };
  member.type = "QUANTITY_TRACKED";
  member.quantity = 5;
  member.remainingToCheckIn = 0;

  assert.deepEqual(
    kitBadge({
      kit: cameraKit,
      members: [member],
      bookingStatus: "ONGOING",
      checkedInAssetIds: [],
    }),
    {
      tone: "PARTIALLY_CHECKED_IN",
      label: "Already checked in",
      outOfServiceChip: false,
    }
  );
});

test("an individual row is judged by status, not by units", () => {
  const out = asset({ id: "a1", status: "CHECKED_OUT" });
  assert.equal(isBookingAssetSelectable(out, "checkin", []), true);
  assert.equal(isBookingAssetSelectable(out, "checkin", ["a1"]), false);
});

test("a header with nothing picked reads as none", () => {
  assert.equal(
    resolveKitSelectionState({
      members: [asset({ id: "m1" }), asset({ id: "m2" })],
      selectMode: "remove",
      selectedAssetIds: new Set(),
      checkedInAssetIds: [],
    }),
    "none"
  );
});

test("a batch names the kits before the assets", () => {
  assert.equal(
    describeBatch({ assetCount: 2, kitCount: 1 }),
    "1 kit and 2 assets"
  );
  assert.equal(
    describeBatch({ assetCount: 1, kitCount: 1 }),
    "1 kit and 1 asset"
  );
  assert.equal(describeBatch({ assetCount: 3, kitCount: 0 }), "3 assets");
  assert.equal(describeBatch({ assetCount: 0, kitCount: 2 }), "2 kits");
});

test("a batch with nothing to name still names assets", () => {
  assert.equal(describeBatch({ assetCount: 0, kitCount: 0 }), "0 assets");
});

// ---------------------------------------------------------------------------
// The floating action's label
// ---------------------------------------------------------------------------

test("a selection names kits before assets, joined by an ampersand", () => {
  assert.equal(
    describeSelection({ kitCount: 1, assetCount: 1 }),
    "1 Kit & 1 Asset"
  );
  assert.equal(
    describeSelection({ kitCount: 1, assetCount: 2 }),
    "1 Kit & 2 Assets"
  );
  assert.equal(
    describeSelection({ kitCount: 2, assetCount: 1 }),
    "2 Kits & 1 Asset"
  );
  assert.equal(
    describeSelection({ kitCount: 3, assetCount: 4 }),
    "3 Kits & 4 Assets"
  );
});

test("a selection of only kits does not mention assets", () => {
  assert.equal(describeSelection({ kitCount: 1, assetCount: 0 }), "1 Kit");
  assert.equal(describeSelection({ kitCount: 2, assetCount: 0 }), "2 Kits");
});

test("a selection of only assets does not mention kits", () => {
  assert.equal(describeSelection({ kitCount: 0, assetCount: 1 }), "1 Asset");
  assert.equal(describeSelection({ kitCount: 0, assetCount: 3 }), "3 Assets");
});

test("an empty selection still reads as a count", () => {
  assert.equal(describeSelection({ kitCount: 0, assetCount: 0 }), "0 Assets");
});

/** Two kits and a standalone asset, as the list renders them. */
function kitsAndLooseAsset(expandedKitIds: ReadonlySet<string>): BookingRow[] {
  return buildBookingRows({
    assets: [
      inKit("m1", "kit-1", "Camera Kit"),
      inKit("m2", "kit-1", "Camera Kit"),
      inKit("m3", "kit-1", "Camera Kit"),
      inKit("r1", "kit-2", "Rig"),
      inKit("r2", "kit-2", "Rig"),
      asset({ id: "loose-1" }),
      asset({ id: "loose-2" }),
    ],
    kits: [
      { ...cameraKit, assetCount: 3 },
      { ...cameraKit, id: "kit-2", name: "Rig", assetCount: 2 },
    ],
    expandedKitIds,
  });
}

test("a picked kit counts once, however many members it holds", () => {
  assert.deepEqual(
    countSelection({
      rows: kitsAndLooseAsset(new Set()),
      selectedAssetIds: new Set(["m1", "m2", "m3"]),
      selectMode: "checkout",
      checkedInAssetIds: [],
    }),
    { kitCount: 1, assetCount: 0 }
  );
});

test("a standalone asset beside a picked kit counts as one asset", () => {
  assert.deepEqual(
    countSelection({
      rows: kitsAndLooseAsset(new Set()),
      selectedAssetIds: new Set(["m1", "m2", "m3", "loose-1"]),
      selectMode: "checkout",
      checkedInAssetIds: [],
    }),
    { kitCount: 1, assetCount: 1 }
  );
});

test("every picked kit and every standalone asset is counted", () => {
  assert.deepEqual(
    countSelection({
      rows: kitsAndLooseAsset(new Set()),
      selectedAssetIds: new Set([
        "m1",
        "m2",
        "m3",
        "r1",
        "r2",
        "loose-1",
        "loose-2",
      ]),
      selectMode: "remove",
      checkedInAssetIds: [],
    }),
    { kitCount: 2, assetCount: 2 }
  );
});

test("opening a kit does not change what the selection counts", () => {
  const selectedAssetIds = new Set(["r1", "r2", "loose-2"]);
  const collapsed = countSelection({
    rows: kitsAndLooseAsset(new Set()),
    selectedAssetIds,
    selectMode: "checkout",
    checkedInAssetIds: [],
  });
  const expanded = countSelection({
    rows: kitsAndLooseAsset(new Set(["kit-1", "kit-2"])),
    selectedAssetIds,
    selectMode: "checkout",
    checkedInAssetIds: [],
  });
  assert.deepEqual(collapsed, { kitCount: 1, assetCount: 1 });
  assert.deepEqual(expanded, collapsed);
});

test("in check-in a kit counts once its outstanding members are picked", () => {
  // m1 is out; m2 never left, so check-in cannot act on it. Picking m1 alone
  // is the whole of what the header offers.
  const rows = buildBookingRows({
    assets: [
      asset({
        id: "m1",
        kitId: "kit-1",
        kit: { id: "kit-1", name: "Camera Kit" },
        status: "CHECKED_OUT",
      }),
      asset({
        id: "m2",
        kitId: "kit-1",
        kit: { id: "kit-1", name: "Camera Kit" },
        status: "AVAILABLE",
      }),
    ],
    kits: [cameraKit],
    expandedKitIds: new Set(),
  });
  assert.deepEqual(
    countSelection({
      rows,
      selectedAssetIds: new Set(["m1"]),
      selectMode: "checkin",
      checkedInAssetIds: [],
    }),
    { kitCount: 1, assetCount: 0 }
  );
});

test("members of a partly picked kit count as the assets they are", () => {
  // The header reads "some", so the kit is not picked whole; the label still
  // covers the member the submit will send.
  assert.deepEqual(
    countSelection({
      rows: kitsAndLooseAsset(new Set()),
      selectedAssetIds: new Set(["m1"]),
      selectMode: "remove",
      checkedInAssetIds: [],
    }),
    { kitCount: 0, assetCount: 1 }
  );
});

test("nothing picked counts nothing", () => {
  assert.deepEqual(
    countSelection({
      rows: kitsAndLooseAsset(new Set()),
      selectedAssetIds: new Set(),
      selectMode: "checkout",
      checkedInAssetIds: [],
    }),
    { kitCount: 0, assetCount: 0 }
  );
});

// ---------------------------------------------------------------------------
// A flat batch of ids, as the scanner holds one
// ---------------------------------------------------------------------------

/** A booking of a three-member kit and a standalone asset. */
const kitAndLooseAssetOnBooking: BookingAsset[] = [
  inKit("m1", "kit-1", "Camera Kit"),
  inKit("m2", "kit-1", "Camera Kit"),
  inKit("m3", "kit-1", "Camera Kit"),
  asset({ id: "loose-1" }),
];

test("a batch holding every member of a kit counts the kit once", () => {
  assert.deepEqual(
    countBookingBatch({
      assets: kitAndLooseAssetOnBooking,
      assetIds: ["m1", "m2", "m3", "loose-1"],
      selectMode: "checkout",
      checkedInAssetIds: [],
    }),
    { kitCount: 1, assetCount: 1 }
  );
});

test("a batch holding part of a kit counts the members as assets", () => {
  assert.deepEqual(
    countBookingBatch({
      assets: kitAndLooseAssetOnBooking,
      assetIds: ["m1", "loose-1"],
      selectMode: "checkout",
      checkedInAssetIds: [],
    }),
    { kitCount: 0, assetCount: 2 }
  );
});

test("a batch counts a kit whole when the rest of it cannot move", () => {
  // m3 went out in an earlier batch, so check-out can only act on m1 and m2.
  const assets = [
    inKit("m1", "kit-1", "Camera Kit"),
    inKit("m2", "kit-1", "Camera Kit"),
    { ...inKit("m3", "kit-1", "Camera Kit"), status: "CHECKED_OUT" },
  ];
  assert.deepEqual(
    countBookingBatch({
      assets,
      assetIds: ["m1", "m2"],
      selectMode: "checkout",
      checkedInAssetIds: [],
    }),
    { kitCount: 1, assetCount: 0 }
  );
});

test("a batch keeps counting its kit once its members are marked moved", () => {
  // The scanner marks a batch out as soon as the server accepts it, while the
  // list and its success message still name that batch.
  const markedOut = kitAndLooseAssetOnBooking.map((row) => ({
    ...row,
    status: "CHECKED_OUT",
  }));
  assert.deepEqual(
    countBookingBatch({
      assets: markedOut,
      assetIds: ["m1", "m2", "m3", "loose-1"],
      selectMode: "checkout",
      checkedInAssetIds: [],
    }),
    { kitCount: 1, assetCount: 1 }
  );
});

test("a batch still names a member as an asset once part of a kit is out", () => {
  // m1 went out with this batch; m2 and m3 can still go, so the kit is not
  // whole before the batch is marked moved, nor after.
  const assets = [
    { ...inKit("m1", "kit-1", "Camera Kit"), status: "CHECKED_OUT" },
    inKit("m2", "kit-1", "Camera Kit"),
    inKit("m3", "kit-1", "Camera Kit"),
  ];
  assert.deepEqual(
    countBookingBatch({
      assets,
      assetIds: ["m1"],
      selectMode: "checkout",
      checkedInAssetIds: [],
    }),
    { kitCount: 0, assetCount: 1 }
  );
});

test("a batch counts members the booking holds standalone as assets", () => {
  // No kit id on the rows: the booking lists them as assets of their own, so
  // the batch does too.
  assert.deepEqual(
    countBookingBatch({
      assets: [asset({ id: "m1" }), asset({ id: "m2" })],
      assetIds: ["m1", "m2"],
      selectMode: "checkout",
      checkedInAssetIds: [],
    }),
    { kitCount: 0, assetCount: 2 }
  );
});

// ---------------------------------------------------------------------------
// The check-out and check-in alerts
// ---------------------------------------------------------------------------

test("the confirm names the batch the way the button does", () => {
  assert.equal(
    describeBatchConfirm({
      direction: "checkout",
      counts: { kitCount: 1, assetCount: 1 },
    }),
    "Check out 1 kit and 1 asset?"
  );
  assert.equal(
    describeBatchConfirm({
      direction: "checkin",
      counts: { kitCount: 0, assetCount: 3 },
    }),
    "Check in 3 assets?"
  );
  assert.equal(
    describeBatchConfirm({
      direction: "checkout",
      counts: { kitCount: 2, assetCount: 0 },
    }),
    "Check out 2 kits?"
  );
  assert.equal(
    describeBatchConfirm({
      direction: "checkin",
      counts: { kitCount: 1, assetCount: 0 },
    }),
    "Check in 1 kit?"
  );
});

test("the confirm names the booking when it is given one", () => {
  assert.equal(
    describeBatchConfirm({
      direction: "checkout",
      counts: { kitCount: 1, assetCount: 1 },
      bookingName: "Film shoot",
    }),
    'Check out 1 kit and 1 asset for "Film shoot"?'
  );
  // A blank name is no name: the question still ends where the batch does.
  assert.equal(
    describeBatchConfirm({
      direction: "checkin",
      counts: { kitCount: 0, assetCount: 1 },
      bookingName: "  ",
    }),
    "Check in 1 asset?"
  );
});

test("a partial check-out names the batch and does not count the rest", () => {
  assert.equal(
    describeBatchResult({
      direction: "checkout",
      counts: { kitCount: 1, assetCount: 1 },
      isComplete: false,
      bookingName: "Film shoot",
    }),
    "1 kit and 1 asset checked out. The rest is still reserved."
  );
});

test("a partial check-in names the batch and does not count the rest", () => {
  assert.equal(
    describeBatchResult({
      direction: "checkin",
      counts: { kitCount: 2, assetCount: 0 },
      isComplete: false,
      bookingName: "Film shoot",
    }),
    "2 kits checked in. The rest is still checked out."
  );
});

test("a batch that completes the check-out speaks for the whole booking", () => {
  assert.equal(
    describeBatchResult({
      direction: "checkout",
      counts: { kitCount: 1, assetCount: 1 },
      isComplete: true,
      bookingName: "Film shoot",
    }),
    'All assets are now checked out for "Film shoot".'
  );
});

test("a batch that completes the check-in says the booking is complete", () => {
  assert.equal(
    describeBatchResult({
      direction: "checkin",
      counts: { kitCount: 1, assetCount: 1 },
      isComplete: true,
      bookingName: "Film shoot",
    }),
    'All assets checked in. "Film shoot" is now complete.'
  );
});

test("a completed batch without a booking name still reads as a sentence", () => {
  assert.equal(
    describeBatchResult({
      direction: "checkout",
      counts: { kitCount: 0, assetCount: 1 },
      isComplete: true,
      bookingName: "",
    }),
    "All assets are now checked out for this booking."
  );
  assert.equal(
    describeBatchResult({
      direction: "checkin",
      counts: { kitCount: 0, assetCount: 1 },
      isComplete: true,
    }),
    "All assets checked in. The booking is now complete."
  );
});

test("without the server's answer the result names the batch alone", () => {
  assert.equal(
    describeBatchResult({
      direction: "checkout",
      counts: { kitCount: 0, assetCount: 1 },
      isComplete: undefined,
    }),
    "1 asset checked out."
  );
  assert.equal(
    describeBatchResult({
      direction: "checkin",
      counts: { kitCount: 1, assetCount: 2 },
      isComplete: undefined,
    }),
    "1 kit and 2 assets checked in."
  );
});

test("names the server's count when it checked out fewer assets than were sent", () => {
  // The server skips an asset another check-out already took, so the batch as
  // counted did not all move: the message must not claim it did.
  assert.equal(
    describeBatchResult({
      direction: "checkout",
      counts: { kitCount: 1, assetCount: 1 },
      isComplete: false,
      bookingName: "Film shoot",
      assets: { sent: 4, moved: 3 },
    }),
    "3 assets checked out. 1 was already checked out. The rest is still reserved."
  );
});

test("keeps the batch's words when the server moved every asset it was sent", () => {
  assert.equal(
    describeBatchResult({
      direction: "checkout",
      counts: { kitCount: 1, assetCount: 1 },
      isComplete: false,
      assets: { sent: 4, moved: 4 },
    }),
    "1 kit and 1 asset checked out. The rest is still reserved."
  );
});

test("a batch that completes the booking still says so when some were already out", () => {
  // Nothing is left either way, so the whole-booking message stays true.
  assert.equal(
    describeBatchResult({
      direction: "checkout",
      counts: { kitCount: 0, assetCount: 3 },
      isComplete: true,
      bookingName: "Film shoot",
      assets: { sent: 3, moved: 1 },
    }),
    'All assets are now checked out for "Film shoot".'
  );
});

test("names what moved without the server's answer on whether anything is left", () => {
  assert.equal(
    describeBatchResult({
      direction: "checkout",
      counts: { kitCount: 0, assetCount: 3 },
      isComplete: undefined,
      assets: { sent: 3, moved: 1 },
    }),
    "1 asset checked out. 2 were already checked out."
  );
});

// ── Out of service ──────────────────────────────────────
//
// Nothing new may start on an out-of-service asset, so check-out never offers
// one still to go out, and a kit holding one is held back whole. Check-in and
// removal are unchanged: anything already running may end. The rows carry
// `outOfServiceAt` as the booking detail sends it.

const OUT_AT = "2026-11-30T09:15:00.000Z";

test("check-out never offers an out-of-service asset still to go out", () => {
  const broken = asset({ id: "a1", outOfServiceAt: OUT_AT });
  assert.equal(isBookingAssetSelectable(broken, "checkout", []), false);
  // It can still be removed from the booking.
  assert.equal(isBookingAssetSelectable(broken, "remove", []), true);
});

test("check-in still offers an out-of-service asset that is out", () => {
  const out = asset({
    id: "a1",
    status: "CHECKED_OUT",
    outOfServiceAt: OUT_AT,
  });
  assert.equal(isBookingAssetSelectable(out, "checkin", []), true);
});

test("a row from a server without the state is offered as before", () => {
  assert.equal(
    isBookingAssetSelectable(asset({ id: "a1" }), "checkout", []),
    true
  );
});

test("a kit with an out-of-service member still to go out cannot be picked for check-out", () => {
  const members = [
    inKit("m1", "kit-1", "Camera Kit"),
    { ...inKit("m2", "kit-1", "Camera Kit"), outOfServiceAt: OUT_AT },
  ];
  assert.deepEqual(selectableKitMembers(members, "checkout", []), []);
  assert.equal(
    resolveKitSelectionState({
      members,
      selectMode: "checkout",
      selectedAssetIds: new Set(),
      checkedInAssetIds: [],
    }),
    "unselectable"
  );
  // Removing the kit, or checking in what went out, is unaffected.
  assert.deepEqual(
    selectableKitMembers(members, "remove", []).map((member) => member.id),
    ["m1", "m2"]
  );
});

test("a kit whose out-of-service member is already out still offers the rest", () => {
  const members = [
    inKit("m1", "kit-1", "Camera Kit"),
    {
      ...inKit("m2", "kit-1", "Camera Kit"),
      status: "CHECKED_OUT",
      outOfServiceAt: OUT_AT,
      checkedOutOnBooking: true,
    },
  ];
  assert.deepEqual(
    selectableKitMembers(members, "checkout", []).map((member) => member.id),
    ["m1"]
  );
});

test("a kit whose out-of-service member is out on another booking cannot be picked for check-out", () => {
  // Checked out elsewhere, so `status` says CHECKED_OUT, but this booking has
  // not sent it out: it is still to go out here.
  const members = [
    inKit("m1", "kit-1", "Camera Kit"),
    {
      ...inKit("m2", "kit-1", "Camera Kit"),
      status: "CHECKED_OUT",
      outOfServiceAt: OUT_AT,
      checkedOutOnBooking: false,
    },
  ];
  assert.deepEqual(selectableKitMembers(members, "checkout", []), []);
});

// ---------------------------------------------------------------------------
// Keeping a selection across a reload
// ---------------------------------------------------------------------------

test("a reload keeps the picked rows that can still be checked out", () => {
  const kept = keepSelectableSelection(
    new Set(["a1", "a2"]),
    [asset({ id: "a1" }), asset({ id: "a2" }), asset({ id: "a3" })],
    "checkout",
    []
  );
  assert.deepEqual([...kept], ["a1", "a2"]);
});

test("a reload drops a picked row taken out of service, gone out, or removed", () => {
  const kept = keepSelectableSelection(
    new Set(["a1", "a2", "a3", "gone"]),
    [
      asset({ id: "a1" }),
      asset({ id: "a2", outOfServiceAt: "2026-12-17T09:00:00.000Z" }),
      asset({ id: "a3", status: "CHECKED_OUT" }),
    ],
    "checkout",
    []
  );
  assert.deepEqual([...kept], ["a1"]);
});

test("a reload drops a whole kit once one of its members is out of service", () => {
  const kept = keepSelectableSelection(
    new Set(["m1", "m2", "a1"]),
    [
      inKit("m1", "kit-1", "Camera Kit"),
      {
        ...inKit("m2", "kit-1", "Camera Kit"),
        outOfServiceAt: "2026-12-17T09:00:00.000Z",
      },
      asset({ id: "a1" }),
    ],
    "checkout",
    []
  );
  assert.deepEqual([...kept], ["a1"]);
});

test("a check-in reload drops a picked row that is already back", () => {
  const kept = keepSelectableSelection(
    new Set(["a1", "a2"]),
    [
      asset({ id: "a1", status: "CHECKED_OUT" }),
      asset({ id: "a2", status: "CHECKED_OUT" }),
    ],
    "checkin",
    ["a2"]
  );
  assert.deepEqual([...kept], ["a1"]);
});

test("a reload keeps a kit picked whole", () => {
  const kept = keepSelectableSelection(
    new Set(["m1", "m2"]),
    [inKit("m1", "kit-1", "Camera Kit"), inKit("m2", "kit-1", "Camera Kit")],
    "checkout",
    []
  );
  assert.deepEqual([...kept].sort(), ["m1", "m2"]);
});

test("a reload that adds a member to a picked kit drops the kit's picks", () => {
  const kept = keepSelectableSelection(
    new Set(["m1", "m2", "a1"]),
    [
      inKit("m1", "kit-1", "Camera Kit"),
      inKit("m2", "kit-1", "Camera Kit"),
      inKit("m3", "kit-1", "Camera Kit"),
      asset({ id: "a1" }),
    ],
    "checkout",
    []
  );
  assert.deepEqual([...kept], ["a1"]);
});

test("a reload that leaves selection mode keeps nothing", () => {
  assert.equal(
    keepSelectableSelection(new Set(["a1"]), [asset({ id: "a1" })], null, [])
      .size,
    0
  );
});

// ---------------------------------------------------------------------------
// Whether check-out selection has a row to offer
// ---------------------------------------------------------------------------

test("a booking with a row still to go out offers selection", () => {
  assert.equal(
    hasRowsSelectableForCheckout(
      [asset({ id: "a1" }), asset({ id: "a2", status: "CHECKED_OUT" })],
      []
    ),
    true
  );
});

test("a booking whose only rows left are out of service offers none", () => {
  assert.equal(
    hasRowsSelectableForCheckout(
      [
        asset({ id: "a1", outOfServiceAt: "2026-12-17T09:00:00.000Z" }),
        asset({ id: "a2", status: "CHECKED_OUT" }),
      ],
      []
    ),
    false
  );
});

test("a kit held back by an out-of-service member offers none of its members", () => {
  assert.equal(
    hasRowsSelectableForCheckout(
      [
        inKit("m1", "kit-1", "Camera Kit"),
        {
          ...inKit("m2", "kit-1", "Camera Kit"),
          outOfServiceAt: "2026-12-17T09:00:00.000Z",
        },
      ],
      []
    ),
    false
  );
});

test("a kit with members still to go out offers selection", () => {
  assert.equal(
    hasRowsSelectableForCheckout([inKit("m1", "kit-1", "Camera Kit")], []),
    true
  );
});
