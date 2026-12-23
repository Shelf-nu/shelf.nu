/**
 * Tests for the batch scan blocker rules.
 *
 * These run under Node's test runner via tsx, so this file and the module it
 * tests must not import React Native, Expo, or `@/`-aliased paths.
 *
 * The add/fulfil split is the contract under test: a plain add sends kit
 * members through the kit ("scan the kit to add it as a whole"), while fulfil
 * matches CONCRETE units against the booking's model lines — an asset living
 * in a kit is a perfectly good fulfil scan, so that rule must not fire there.
 *
 * @see ./batch-blockers.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  blockerKeysFor,
  assetBlockerFacts,
  kitBlockerFacts,
  computeBlockers,
  type BlockableItem,
  type BookingBlockerContext,
} from "./batch-blockers";
import type { ScanQuantityFacts } from "./custody-scan-quantities";

const kitMember: BlockableItem = {
  qrId: "qr-1",
  type: "asset",
  targetId: "asset-1",
  title: "Dell Laptop",
  status: "AVAILABLE",
  kitId: "kit-9",
  hasAssetsInCustody: false,
  hasUnavailableAssets: false,
  availableToBook: true,
};

const ctx: BookingBlockerContext = {
  bookingStatus: "RESERVED",
  bookedAssetIds: new Set(),
};

test("booking_add blocks an asset that lives in a kit", () => {
  const groups = computeBlockers("booking_add", [kitMember], ctx);
  assert.ok(groups.some((g) => g.key === "asset-part-of-kit"));
});

test("booking_fulfil accepts an asset that lives in a kit", () => {
  const groups = computeBlockers("booking_fulfil", [kitMember], ctx);
  assert.equal(
    groups.find((g) => g.key === "asset-part-of-kit"),
    undefined
  );
});

test("booking_fulfil keeps the rules that are not about kit membership", () => {
  const notBookable: BlockableItem = {
    ...kitMember,
    qrId: "qr-2",
    targetId: "asset-2",
    kitId: null,
    availableToBook: false,
  };
  const groups = computeBlockers("booking_fulfil", [notBookable], ctx);
  assert.ok(groups.some((g) => g.key === "asset-not-bookable"));
});

// ── Custody modes ─────────────────────────────────────
//
// Every blocker the two custody modes can raise is pinned here, by id. A
// missing blocker is invisible: the row goes to the server, is skipped or
// refused there, and nothing on screen said it would be. Adding a blocker
// without a case below fails the manifest assertions.

/** Ids in display order, pinned so a new blocker needs a new case. */
const EXPECTED_ASSIGN_IDS = [
  "asset-archived",
  "kit-only-archived",
  "asset-out-of-service",
  "kit-has-out-of-service-assets",
  "qty-nothing-free",
  "asset-in-custody",
  "asset-checked-out",
  "asset-part-of-kit",
  "kit-in-custody",
  "kit-checked-out",
  "kit-has-assets-in-custody",
];

const EXPECTED_RELEASE_IDS = [
  "asset-archived",
  "qty-held-via-kit",
  "qty-nothing-held",
  "qty-several-holders",
  "asset-not-in-custody",
  "asset-part-of-kit",
  "kit-not-in-custody",
];

function asset(overrides: Partial<BlockableItem> = {}): BlockableItem {
  return {
    qrId: "qr-a",
    type: "asset",
    targetId: "asset-a",
    title: "Tripod",
    status: "AVAILABLE",
    kitId: null,
    assetType: "INDIVIDUAL",
    ...overrides,
  };
}

function kit(overrides: Partial<BlockableItem> = {}): BlockableItem {
  return {
    qrId: "qr-k",
    type: "kit",
    targetId: "kit-k",
    title: "Camera kit",
    status: "AVAILABLE",
    kitId: null,
    hasAssetsInCustody: false,
    ...overrides,
  };
}

function quantityFacts(
  overrides: Partial<ScanQuantityFacts> = {}
): ScanQuantityFacts {
  return {
    assignable: 10,
    holders: [{ teamMemberId: "tm-1", units: 4 }],
    hasKitHeldUnits: false,
    unitOfMeasure: "pcs",
    consumable: false,
    ...overrides,
  };
}

/** A quantity row with free units AND units held by one person. */
function quantityRow(overrides: Partial<BlockableItem> = {}): BlockableItem {
  return asset({
    qrId: "qr-q",
    targetId: "asset-q",
    title: "Cable",
    assetType: "QUANTITY_TRACKED",
    quantityFacts: quantityFacts(),
    ...overrides,
  });
}

function idsFor(
  action: "assign_custody" | "release_custody",
  items: BlockableItem[]
) {
  return computeBlockers(action, items).map((g): string => g.key);
}

test("assign custody can raise exactly the pinned blockers", () => {
  assert.deepEqual(blockerKeysFor("assign_custody"), EXPECTED_ASSIGN_IDS);
});

test("release custody can raise exactly the pinned blockers", () => {
  assert.deepEqual(blockerKeysFor("release_custody"), EXPECTED_RELEASE_IDS);
});

test("healthy rows raise no custody blocker", () => {
  assert.deepEqual(
    idsFor("assign_custody", [asset(), kit(), quantityRow()]),
    []
  );
  assert.deepEqual(
    idsFor("release_custody", [
      asset({ status: "IN_CUSTODY" }),
      kit({ status: "IN_CUSTODY" }),
      quantityRow(),
    ]),
    []
  );
});

/** One row in the state that raises each assign id. */
const ASSIGN_CASES: Record<string, BlockableItem> = {
  "asset-archived": asset({ archived: true }),
  "kit-only-archived": kit({ assetCount: 0, archivedAssetCount: 2 }),
  "asset-out-of-service": asset({ outOfService: true }),
  "kit-has-out-of-service-assets": kit({ hasOutOfServiceAssets: true }),
  "qty-nothing-free": quantityRow({
    quantityFacts: quantityFacts({ assignable: 0 }),
  }),
  "asset-in-custody": asset({ status: "IN_CUSTODY" }),
  "asset-checked-out": asset({ status: "CHECKED_OUT" }),
  "asset-part-of-kit": asset({ kitId: "kit-9" }),
  "kit-in-custody": kit({ status: "IN_CUSTODY" }),
  "kit-checked-out": kit({ status: "CHECKED_OUT" }),
  "kit-has-assets-in-custody": kit({ hasAssetsInCustody: true }),
};

/** One row in the state that raises each release id. */
const RELEASE_CASES: Record<string, BlockableItem> = {
  "asset-archived": asset({ archived: true }),
  "qty-held-via-kit": quantityRow({
    quantityFacts: quantityFacts({ holders: [], hasKitHeldUnits: true }),
  }),
  "qty-nothing-held": quantityRow({
    quantityFacts: quantityFacts({ holders: [] }),
  }),
  "qty-several-holders": quantityRow({
    quantityFacts: quantityFacts({
      holders: [
        { teamMemberId: "tm-1", units: 2 },
        { teamMemberId: "tm-2", units: 3 },
      ],
    }),
  }),
  "asset-not-in-custody": asset({ status: "AVAILABLE" }),
  "asset-part-of-kit": asset({ status: "IN_CUSTODY", kitId: "kit-9" }),
  "kit-not-in-custody": kit({ status: "AVAILABLE" }),
};

test("every assign blocker has a case", () => {
  assert.deepEqual(Object.keys(ASSIGN_CASES), EXPECTED_ASSIGN_IDS);
});

test("every release blocker has a case", () => {
  assert.deepEqual(Object.keys(RELEASE_CASES), EXPECTED_RELEASE_IDS);
});

for (const [id, row] of Object.entries(ASSIGN_CASES)) {
  test(`assign custody raises ${id} for a row in that state`, () => {
    assert.ok(idsFor("assign_custody", [row]).includes(id));
  });
}

for (const [id, row] of Object.entries(RELEASE_CASES)) {
  test(`release custody raises ${id} for a row in that state`, () => {
    assert.ok(idsFor("release_custody", [row]).includes(id));
  });
}

test("a quantity row with free units is not refused for its whole-row status", () => {
  // `status` and kit membership are whole-row facts: a pool reads IN_CUSTODY
  // or CHECKED_OUT while one unit is out, and sits in a kit while most of it
  // is free. Only the units this mode can move decide.
  for (const status of ["IN_CUSTODY", "CHECKED_OUT"]) {
    assert.deepEqual(
      idsFor("assign_custody", [quantityRow({ status, kitId: "kit-9" })]),
      []
    );
  }
});

test("a quantity row with held units is not refused for its whole-row status", () => {
  assert.deepEqual(
    idsFor("release_custody", [
      quantityRow({ status: "AVAILABLE", kitId: "kit-9" }),
    ]),
    []
  );
});

test("a quantity row without known units is blocked, never sent", () => {
  const unknown = quantityRow({ quantityFacts: undefined });
  assert.deepEqual(idsFor("assign_custody", [unknown]), ["qty-nothing-free"]);
  assert.deepEqual(idsFor("release_custody", [unknown]), ["qty-nothing-held"]);
});

test("a row from a server that sends no asset type keeps the whole-row rules", () => {
  assert.deepEqual(
    idsFor("assign_custody", [
      asset({ assetType: undefined, status: "IN_CUSTODY" }),
    ]),
    ["asset-in-custody"]
  );
});

test("each blocker removes only the rows it names", () => {
  const free = quantityRow({ qrId: "qr-free" });
  const empty = quantityRow({
    qrId: "qr-empty",
    targetId: "asset-empty",
    quantityFacts: quantityFacts({ assignable: 0 }),
  });
  const groups = computeBlockers("assign_custody", [free, empty]);
  assert.deepEqual(
    groups.map((g) => [g.key, g.qrIds]),
    [["qty-nothing-free", ["qr-empty"]]]
  );
  assert.equal(
    groups[0].message,
    "1 asset has no units available. Every unit is in custody, in a kit, or out on a booking."
  );
});

// ── Archived assets ───────────────────────────────────
//
// An archived asset is read-only and cannot be booked, in every batch mode.
// It raises its own blocker and nothing else, so the operator reads one reason
// for it rather than a list of side effects.

test("update location can raise the archived and quantity blockers", () => {
  assert.deepEqual(blockerKeysFor("update_location"), [
    "asset-archived",
    "qty-needs-placement",
  ]);
});

test("update location blocks a quantity-tracked asset it cannot place", () => {
  // The scan list has no unit count per row and the server moves whole
  // assets only, so the row would be skipped while the move reports success.
  const groups = computeBlockers("update_location", [
    quantityRow(),
    asset({ qrId: "qr-new", targetId: "asset-new" }),
  ]);
  assert.deepEqual(
    groups.map((g) => [g.key, g.qrIds, g.message]),
    [
      [
        "qty-needs-placement",
        ["qr-q"],
        "1 asset is quantity-tracked and needs a unit count per location.",
      ],
    ]
  );
});

test("update location flags an archived quantity-tracked asset as archived only", () => {
  assert.deepEqual(
    computeBlockers("update_location", [quantityRow({ archived: true })]).map(
      (g) => g.key
    ),
    ["asset-archived"]
  );
});

test("the booking modes raise the archived blocker first", () => {
  assert.equal(blockerKeysFor("booking_add", ctx)[0], "asset-archived");
  assert.equal(blockerKeysFor("booking_fulfil", ctx)[0], "asset-archived");
});

test("the booking modes block an archived row before the booking has loaded", () => {
  const archived = asset({ archived: true });
  assert.deepEqual(blockerKeysFor("booking_add"), [
    "asset-archived",
    "kit-only-archived",
    "asset-out-of-service",
    "kit-has-out-of-service-assets",
  ]);
  assert.deepEqual(blockerKeysFor("booking_fulfil"), [
    "asset-archived",
    "asset-out-of-service",
  ]);
  for (const action of ["booking_add", "booking_fulfil"] as const) {
    assert.deepEqual(
      computeBlockers(action, [archived]).map((g) => [g.key, g.qrIds]),
      [["asset-archived", ["qr-a"]]],
      action
    );
  }
});

test("an archived row is flagged in every batch mode, with the consequence named", () => {
  const archived = asset({ archived: true, title: "Old camera" });
  const messages = {
    assign_custody: "1 asset is archived and can't be put in custody.",
    release_custody: "1 asset is archived, so there is nothing to release.",
    update_location: "1 asset is archived and can't be moved.",
    booking_add: "1 asset is archived and can't be booked.",
    booking_fulfil: "1 asset is archived and can't be booked.",
  } as const;
  for (const [action, message] of Object.entries(messages)) {
    const groups = computeBlockers(
      action as keyof typeof messages,
      [archived],
      ctx
    );
    assert.deepEqual(
      groups.map((g) => [g.key, g.qrIds, g.message]),
      [["asset-archived", ["qr-a"], message]],
      action
    );
  }
});

test("an archived row raises no other blocker, whatever else is true of it", () => {
  // Not in custody and part of a kit: on a live row these raise two blockers.
  const archived = asset({ archived: true, kitId: "kit-9" });
  assert.deepEqual(idsFor("release_custody", [archived]), ["asset-archived"]);
  assert.deepEqual(idsFor("assign_custody", [archived]), ["asset-archived"]);
  assert.deepEqual(
    computeBlockers(
      "booking_add",
      [{ ...archived, availableToBook: false }],
      ctx
    ).map((g) => g.key),
    ["asset-archived"]
  );
});

test("only the archived rows are flagged; the active ones stay clean", () => {
  const archived = asset({
    qrId: "qr-old",
    targetId: "asset-old",
    archived: true,
  });
  const active = asset({ qrId: "qr-new", targetId: "asset-new" });
  const groups = computeBlockers("update_location", [archived, active]);
  assert.deepEqual(
    groups.map((g) => [g.key, g.qrIds, g.message]),
    [["asset-archived", ["qr-old"], "1 asset is archived and can't be moved."]]
  );
});

test("a row from a server that predates archiving reads as active", () => {
  assert.deepEqual(
    idsFor("assign_custody", [asset({ archived: undefined })]),
    []
  );
  assert.deepEqual(computeBlockers("update_location", [asset()]), []);
});

// ── Kits holding only archived assets ─────────────────
//
// Kit custody and kit bookings leave archived members out, so a kit whose
// every member is archived has nothing in it to hand over or book. The scanned
// kit payload lists active members only and counts the archived ones.

const onlyArchivedKit = kit({ assetCount: 0, archivedAssetCount: 2 });

test("a kit holding only archived assets is flagged when assigning custody and adding to a booking", () => {
  assert.deepEqual(
    computeBlockers("assign_custody", [onlyArchivedKit]).map((g) => [
      g.key,
      g.qrIds,
      g.message,
    ]),
    [
      [
        "kit-only-archived",
        ["qr-k"],
        "1 kit holds only archived assets. There is nothing in it to put into custody.",
      ],
    ]
  );
  // Flagged while the booking loads too: the rule reads nothing from it.
  for (const bookingCtx of [ctx, undefined]) {
    assert.deepEqual(
      computeBlockers("booking_add", [onlyArchivedKit], bookingCtx).map((g) => [
        g.key,
        g.message,
      ]),
      [
        [
          "kit-only-archived",
          "1 kit holds only archived assets. There is nothing in it to book.",
        ],
      ]
    );
  }
});

test("several such kits are counted in one line", () => {
  const second = kit({
    qrId: "qr-k2",
    targetId: "kit-k2",
    assetCount: 0,
    archivedAssetCount: 1,
  });
  assert.deepEqual(
    computeBlockers("assign_custody", [onlyArchivedKit, second]).map((g) => [
      g.qrIds,
      g.message,
    ]),
    [
      [
        ["qr-k", "qr-k2"],
        "2 kits hold only archived assets. There is nothing in them to put into custody.",
      ],
    ]
  );
});

test("a kit with an active member is not flagged, however many are archived", () => {
  const mixed = kit({ assetCount: 1, archivedAssetCount: 5 });
  assert.deepEqual(idsFor("assign_custody", [mixed]), []);
  assert.deepEqual(computeBlockers("booking_add", [mixed], ctx), []);
});

test("an empty kit, or one from a server that sends no counts, is not flagged", () => {
  // As on the web, this blocker is about archived members only.
  const empty = kit({ assetCount: 0, archivedAssetCount: 0 });
  const unknown = kit({ assetCount: undefined, archivedAssetCount: undefined });
  for (const row of [empty, unknown]) {
    assert.deepEqual(idsFor("assign_custody", [row]), []);
    assert.deepEqual(computeBlockers("booking_add", [row], ctx), []);
  }
});

test("releasing, moving or fulfilling does not flag a kit holding only archived assets", () => {
  // Release takes the kit back and a move keeps its members together; fulfil
  // matches concrete units, as the web fulfil drawer does.
  assert.deepEqual(
    computeBlockers("release_custody", [
      { ...onlyArchivedKit, status: "IN_CUSTODY" },
    ]),
    []
  );
  assert.deepEqual(computeBlockers("update_location", [onlyArchivedKit]), []);
  assert.deepEqual(
    computeBlockers("booking_fulfil", [onlyArchivedKit], ctx),
    []
  );
});

test("a scanned out-of-service asset's row raises the out-of-service blocker", () => {
  const facts = assetBlockerFacts({
    archivedAt: null,
    outOfServiceAt: "2026-12-17T09:00:00.000Z",
  });
  assert.deepEqual(facts, { archived: false, outOfService: true });
  assert.deepEqual(idsFor("assign_custody", [asset(facts)]), [
    "asset-out-of-service",
  ]);
});

test("a scanned asset in service and active raises neither state blocker", () => {
  const facts = assetBlockerFacts({ archivedAt: null, outOfServiceAt: null });
  assert.deepEqual(facts, { archived: false, outOfService: false });
  assert.deepEqual(idsFor("assign_custody", [asset(facts)]), []);
});

test("a scanned asset from a server without the state raises nothing for it", () => {
  assert.deepEqual(assetBlockerFacts({}), {
    archived: false,
    outOfService: false,
  });
});

test("a scanned kit's row carries the counts and flags the kit blockers read", () => {
  // The QR and barcode resolvers send active members in `assets` and
  // `_count`, and the archived ones as a count only.
  const facts = kitBlockerFacts({
    id: "kit-k",
    name: "Camera kit",
    status: "AVAILABLE",
    image: null,
    _count: { assets: 0 },
    archivedAssetCount: 2,
    assets: [],
  });
  assert.deepEqual(facts, {
    assetCount: 0,
    archivedAssetCount: 2,
    hasAssetsInCustody: false,
    hasUnavailableAssets: false,
    hasOutOfServiceAssets: false,
  });
  // Spread into a row, it raises the blocker end to end.
  assert.deepEqual(idsFor("assign_custody", [kit(facts)]), [
    "kit-only-archived",
  ]);
});

test("a scanned kit's active members decide its custody and availability flags", () => {
  const facts = kitBlockerFacts({
    id: "kit-k",
    name: "Camera kit",
    status: "AVAILABLE",
    image: null,
    _count: { assets: 2 },
    assets: [
      { id: "a1", status: "IN_CUSTODY", availableToBook: true },
      { id: "a2", status: "AVAILABLE", availableToBook: false },
    ],
  });
  assert.equal(facts.hasAssetsInCustody, true);
  assert.equal(facts.hasUnavailableAssets, true);
  assert.equal(facts.archivedAssetCount, undefined);
});

test("booking_add lets a quantity-tracked asset the booking holds through", () => {
  // Re-scanning it sets the booking's new total for the asset; the server
  // resizes the held slice rather than inserting a second one.
  const held = quantityRow({ targetId: "asset-q" });
  const booked: BookingBlockerContext = {
    ...ctx,
    bookedAssetIds: new Set(["asset-q"]),
  };
  assert.deepEqual(computeBlockers("booking_add", [held], booked), []);
});

test("booking_add still blocks an individual asset the booking holds", () => {
  const held = asset({ targetId: "asset-a" });
  const booked: BookingBlockerContext = {
    ...ctx,
    bookedAssetIds: new Set(["asset-a"]),
  };
  assert.deepEqual(
    computeBlockers("booking_add", [held], booked).map((g) => g.key),
    ["asset-already-in-booking"]
  );
});

test("booking_fulfil still blocks a quantity-tracked asset the booking holds", () => {
  // Fulfil assigns scanned units to reservations and sends no quantity, so a
  // held asset is not a resize there.
  const held = quantityRow({ targetId: "asset-q" });
  const booked: BookingBlockerContext = {
    ...ctx,
    bookedAssetIds: new Set(["asset-q"]),
  };
  assert.ok(
    computeBlockers("booking_fulfil", [held], booked).some(
      (g) => g.key === "asset-already-in-booking"
    )
  );
});

// ── Out-of-service assets ─────────────────────────────
//
// Nothing new may start on an out-of-service asset: no custody, no booking.
// Anything already running may end, so release and update location never
// raise it. Like an archived row, an out-of-service row raises its own blocker
// and nothing else where it is refused.

/** The booking-mode ids, pinned so a new blocker needs a new case. */
const EXPECTED_BOOKING_ADD_IDS = [
  "asset-archived",
  "kit-only-archived",
  "asset-out-of-service",
  "kit-has-out-of-service-assets",
  "asset-already-in-booking",
  "asset-part-of-kit",
  "asset-not-bookable",
  "kit-has-unavailable-assets",
];

const EXPECTED_BOOKING_FULFIL_IDS = [
  "asset-archived",
  "asset-out-of-service",
  "asset-already-in-booking",
  "asset-not-bookable",
  "kit-has-unavailable-assets",
];

test("adding to a reserved booking can raise exactly the pinned blockers", () => {
  assert.deepEqual(
    blockerKeysFor("booking_add", ctx),
    EXPECTED_BOOKING_ADD_IDS
  );
});

test("fulfilling a reserved booking can raise exactly the pinned blockers", () => {
  assert.deepEqual(
    blockerKeysFor("booking_fulfil", ctx),
    EXPECTED_BOOKING_FULFIL_IDS
  );
});

test("an out-of-service asset is flagged where it is refused, with the consequence named", () => {
  const broken = asset({ outOfService: true, title: "Drone" });
  const expected = {
    assign_custody: "1 asset is out of service and can't be put in custody.",
    booking_add: "1 asset is out of service and can't be booked.",
    booking_fulfil: "1 asset is out of service and can't be booked.",
  } as const;
  for (const [action, message] of Object.entries(expected)) {
    assert.deepEqual(
      computeBlockers(action as keyof typeof expected, [broken], ctx).map(
        (g) => [g.key, g.qrIds, g.message]
      ),
      [["asset-out-of-service", ["qr-a"], message]],
      action
    );
  }
});

test("the booking modes flag an out-of-service row before the booking has loaded", () => {
  const broken = asset({ outOfService: true });
  for (const action of ["booking_add", "booking_fulfil"] as const) {
    assert.deepEqual(
      computeBlockers(action, [broken]).map((g) => g.key),
      ["asset-out-of-service"],
      action
    );
  }
});

test("an out-of-service row raises no other blocker where it is refused", () => {
  // In custody, in a kit and not bookable: the one thing to do is remove it.
  const broken = asset({
    outOfService: true,
    status: "IN_CUSTODY",
    kitId: "kit-9",
    availableToBook: false,
  });
  assert.deepEqual(idsFor("assign_custody", [broken]), [
    "asset-out-of-service",
  ]);
  assert.deepEqual(
    computeBlockers("booking_add", [broken], {
      bookingStatus: "ONGOING",
      bookedAssetIds: new Set(["asset-a"]),
    }).map((g) => g.key),
    ["asset-out-of-service"]
  );
});

test("an out-of-service asset in custody can still be released and moved", () => {
  const held = asset({ outOfService: true, status: "IN_CUSTODY" });
  assert.deepEqual(blockerKeysFor("release_custody"), EXPECTED_RELEASE_IDS);
  assert.deepEqual(idsFor("release_custody", [held]), []);
  assert.deepEqual(computeBlockers("update_location", [held]), []);
});

test("an archived out-of-service row reads as archived only", () => {
  const both = asset({ archived: true, outOfService: true });
  assert.deepEqual(idsFor("assign_custody", [both]), ["asset-archived"]);
  assert.deepEqual(
    computeBlockers("booking_fulfil", [both], ctx).map((g) => g.key),
    ["asset-archived"]
  );
});

test("only the out-of-service rows are flagged; the rest stay clean", () => {
  const broken = asset({
    qrId: "qr-broken",
    targetId: "asset-broken",
    outOfService: true,
  });
  const fine = asset({ qrId: "qr-fine", targetId: "asset-fine" });
  assert.deepEqual(
    computeBlockers("assign_custody", [broken, fine]).map((g) => [
      g.key,
      g.qrIds,
    ]),
    [["asset-out-of-service", ["qr-broken"]]]
  );
});

test("a row from a server without the state reads as in service", () => {
  assert.deepEqual(
    idsFor("assign_custody", [asset({ outOfService: undefined })]),
    []
  );
});

test("a kit holding an out-of-service asset is refused for custody and adding, not for release or a move", () => {
  const broken = kit({ hasOutOfServiceAssets: true });
  assert.deepEqual(
    computeBlockers("assign_custody", [broken]).map((g) => [g.key, g.message]),
    [
      [
        "kit-has-out-of-service-assets",
        "1 kit is holding assets that are out of service, so it can't be put in custody.",
      ],
    ]
  );
  assert.deepEqual(
    computeBlockers(
      "booking_add",
      [broken, { ...broken, qrId: "qr-k2" }],
      ctx
    ).map((g) => [g.key, g.message]),
    [
      [
        "kit-has-out-of-service-assets",
        "2 kits are holding assets that are out of service, so they can't be booked.",
      ],
    ]
  );
  assert.deepEqual(
    computeBlockers("release_custody", [{ ...broken, status: "IN_CUSTODY" }]),
    []
  );
  assert.deepEqual(computeBlockers("update_location", [broken]), []);
});

test("a scanned kit's out-of-service members set its flag", () => {
  // `outOfServiceAssets` as `shapeMobileKitResponse` sends it: active members
  // only, each with its title and dates.
  const facts = kitBlockerFacts({
    id: "kit-k",
    name: "Camera kit",
    status: "AVAILABLE",
    image: null,
    _count: { assets: 2 },
    assets: [
      { id: "a1", status: "AVAILABLE", availableToBook: true },
      { id: "a2", status: "AVAILABLE", availableToBook: true },
    ],
    outOfServiceAssets: [
      {
        id: "a2",
        title: "Drone",
        outOfServiceAt: "2026-11-30T09:15:00.000Z",
        outOfServiceReason: "Cracked propeller",
        outOfServiceUntil: "2026-12-15",
      },
    ],
  });
  assert.equal(facts.hasOutOfServiceAssets, true);
  assert.deepEqual(idsFor("assign_custody", [kit(facts)]), [
    "kit-has-out-of-service-assets",
  ]);
});

test("a scanned kit from a server without the state reads as having none", () => {
  const facts = kitBlockerFacts({
    id: "kit-k",
    name: "Camera kit",
    status: "AVAILABLE",
    image: null,
    _count: { assets: 1 },
    assets: [{ id: "a1", status: "AVAILABLE", availableToBook: true }],
  });
  assert.equal(facts.hasOutOfServiceAssets, false);
});
