/**
 * Tests for the booking check-out scan eligibility rules.
 *
 * These run under Node's test runner via tsx, so this file and the module it
 * tests must not import React Native, Expo, or `@/`-aliased paths.
 *
 * Two contracts carry most of the weight here. A quantity-tracked row is
 * judged by its remaining booked units and only falls back to the global
 * status when the server sent no count, so a partly-checked-out asset stays
 * scannable. And a kit's membership comes from the kit payload as well as the
 * booking rows, because a kit added from the phone is stored as standalone
 * rows whose `kitId` is null.
 *
 * @see ./booking-scan-eligibility.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  checkoutBlocker,
  checkoutBlockerAfterReread,
  eligibleKitMembers,
  eligibleKitMembersAfterReread,
  type CheckoutEligibilityContext,
} from "./booking-scan-eligibility";
import type { BookingAsset } from "./api/types";

function row(overrides: Partial<BookingAsset> & { id: string }): BookingAsset {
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

function ctxOf(
  rows: BookingAsset[],
  checkedInIds: string[] = []
): CheckoutEligibilityContext {
  return {
    bookedAssetIds: new Set(rows.map((r) => r.id)),
    checkedInAssetIds: new Set(checkedInIds),
    bookedAssets: rows,
  };
}

// ── checkoutBlocker ─────────────────────────────────────

test("accepts an available asset that is on the booking", () => {
  const ctx = ctxOf([row({ id: "a1" })]);
  assert.equal(checkoutBlocker({ id: "a1", title: "Tripod" }, ctx), null);
});

test("rejects an asset that is not on the booking", () => {
  const ctx = ctxOf([row({ id: "a1" })]);
  const blocker = checkoutBlocker({ id: "other", title: "Tripod" }, ctx);
  assert.equal(blocker?.title, "Not in This Booking");
  assert.match(blocker!.message, /not part of this booking/);
});

test("rejects an asset already returned on this booking", () => {
  const ctx = ctxOf([row({ id: "a1", status: "CHECKED_OUT" })], ["a1"]);
  assert.equal(
    checkoutBlocker({ id: "a1", title: "Tripod" }, ctx)?.title,
    "Already Returned"
  );
});

test("rejects an asset held in custody", () => {
  const ctx = ctxOf([row({ id: "a1", status: "IN_CUSTODY" })]);
  const blocker = checkoutBlocker({ id: "a1", title: "Tripod" }, ctx);
  assert.equal(blocker?.title, "In Custody");
  assert.match(blocker!.message, /release custody first/);
});

test("rejects an asset that is already checked out", () => {
  const ctx = ctxOf([row({ id: "a1", status: "CHECKED_OUT" })]);
  assert.equal(
    checkoutBlocker({ id: "a1", title: "Tripod" }, ctx)?.title,
    "Already Checked Out"
  );
});

test("accepts a quantity-tracked asset with units still to take", () => {
  const ctx = ctxOf([
    row({
      id: "qt1",
      status: "CHECKED_OUT",
      type: "QUANTITY_TRACKED",
      remainingToCheckOut: 3,
    }),
  ]);
  // Partly out already, so the global status reads CHECKED_OUT — the booked
  // units left are what decides.
  assert.equal(checkoutBlocker({ id: "qt1", title: "Cable" }, ctx), null);
});

test("rejects a quantity-tracked asset with no units left to take", () => {
  const ctx = ctxOf([
    row({
      id: "qt1",
      status: "AVAILABLE",
      type: "QUANTITY_TRACKED",
      remainingToCheckOut: 0,
    }),
  ]);
  const blocker = checkoutBlocker({ id: "qt1", title: "Cable" }, ctx);
  assert.equal(blocker?.title, "Already Checked Out");
  assert.match(blocker!.message, /no units left/);
});

test("takes remaining units even when some were already returned here", () => {
  // A partial check-in records the whole asset id, so the returned set says
  // nothing about how many units are still reserved.
  const ctx = ctxOf(
    [
      row({
        id: "qt1",
        status: "AVAILABLE",
        type: "QUANTITY_TRACKED",
        remainingToCheckOut: 2,
      }),
    ],
    ["qt1"]
  );
  assert.equal(checkoutBlocker({ id: "qt1", title: "Cable" }, ctx), null);
});

test("takes remaining units of a quantity-tracked asset held in custody", () => {
  // Custody on a pooled asset allocates some units to an operator; the server
  // rejects custody only for individual assets.
  const ctx = ctxOf([
    row({
      id: "qt1",
      status: "IN_CUSTODY",
      type: "QUANTITY_TRACKED",
      remainingToCheckOut: 4,
    }),
  ]);
  assert.equal(checkoutBlocker({ id: "qt1", title: "Cable" }, ctx), null);
});

test("falls back to status when a quantity-tracked row carries no count", () => {
  const ctx = ctxOf([
    row({ id: "qt1", status: "CHECKED_OUT", type: "QUANTITY_TRACKED" }),
  ]);
  assert.equal(
    checkoutBlocker({ id: "qt1", title: "Cable" }, ctx)?.title,
    "Already Checked Out"
  );
});

// ── eligibleKitMembers ──────────────────────────────────

const kit = { id: "kit-1", name: "Camera Rig", assets: [{ id: "a1" }] };

test("expands a kit into its bookable members", () => {
  const ctx = ctxOf([row({ id: "a1" }), row({ id: "a2" })]);
  const { eligible, reason } = eligibleKitMembers(kit, ctx, new Set());
  assert.equal(reason, null);
  assert.deepEqual(
    eligible.map((r) => r.id),
    ["a1"]
  );
});

test("finds a member through the kit payload when the row has no kit link", () => {
  // A kit added from the phone is stored as standalone rows, so `kitId` is
  // null on every member and only the kit's own payload names them.
  const ctx = ctxOf([row({ id: "a1", kitId: null })]);
  const { eligible } = eligibleKitMembers(kit, ctx, new Set());
  assert.deepEqual(
    eligible.map((r) => r.id),
    ["a1"]
  );
});

test("finds a member through the row's kit link when the payload omits it", () => {
  const ctx = ctxOf([row({ id: "a9", kitId: "kit-1" })]);
  const { eligible } = eligibleKitMembers(kit, ctx, new Set());
  assert.deepEqual(
    eligible.map((r) => r.id),
    ["a9"]
  );
});

test("reports a kit with no members on the booking", () => {
  const ctx = ctxOf([row({ id: "unrelated" })]);
  const { eligible, reason } = eligibleKitMembers(kit, ctx, new Set());
  assert.equal(eligible.length, 0);
  assert.equal(reason?.title, "Not in This Booking");
});

test("reports a kit whose members are all already checked out", () => {
  const ctx = ctxOf([row({ id: "a1", status: "CHECKED_OUT" })]);
  const { eligible, reason } = eligibleKitMembers(kit, ctx, new Set());
  assert.equal(eligible.length, 0);
  assert.equal(reason?.title, "Already Checked Out");
});

test("reports the members' own reason when a kit is blocked for one cause", () => {
  // Custody carries a remedy; reporting "already checked out" would send the
  // operator looking for the wrong thing.
  const ctx = ctxOf([row({ id: "a1", status: "IN_CUSTODY" })]);
  const { eligible, reason } = eligibleKitMembers(kit, ctx, new Set());
  assert.equal(eligible.length, 0);
  assert.equal(reason?.title, "In Custody");
  assert.match(reason!.message, /release custody first/);
});

test("falls back to a neutral reason when members are blocked differently", () => {
  const ctx = ctxOf(
    [
      row({ id: "a1", status: "IN_CUSTODY" }),
      row({ id: "a2", status: "CHECKED_OUT", kitId: "kit-1" }),
    ],
    []
  );
  const { eligible, reason } = eligibleKitMembers(
    { id: "kit-1", name: "Camera Rig", assets: [{ id: "a1" }, { id: "a2" }] },
    ctx,
    new Set()
  );
  assert.equal(eligible.length, 0);
  assert.equal(reason?.title, "Not Available");
});

test("reports a kit whose eligible members are already in the list", () => {
  const ctx = ctxOf([row({ id: "a1" })]);
  const { eligible, reason } = eligibleKitMembers(kit, ctx, new Set(["a1"]));
  assert.equal(eligible.length, 0);
  assert.equal(reason?.title, "Already Covered");
});

// ── Out of service ──────────────────────────────────────
//
// Nothing new may start on an out-of-service asset, so one still to go out is
// refused and its kit is refused whole, naming it. One already out, or back,
// is running and is not in the way. The rows carry `outOfServiceAt` as the
// booking detail sends it (`bookings.$bookingId.ts`, ASSET_OUT_OF_SERVICE_SELECT).

const OUT_AT = "2026-11-30T09:15:00.000Z";

test("rejects an out-of-service asset still to go out, with the server's words", () => {
  const ctx = ctxOf([row({ id: "a1", outOfServiceAt: OUT_AT })]);
  assert.deepEqual(checkoutBlocker({ id: "a1", title: "Drone" }, ctx), {
    title: "Out of Service",
    message:
      '"Drone" is out of service and cannot be checked out. Ask an admin or manager to put it back in service.',
  });
  assert.deepEqual(
    checkoutBlocker({ id: "a1", title: "Drone" }, { ...ctx, canPutBack: true })
      ?.message,
    '"Drone" is out of service and cannot be checked out. Put it back in service first.'
  );
});

test("names out of service ahead of custody, which releasing would not fix", () => {
  const ctx = ctxOf([
    row({ id: "a1", status: "IN_CUSTODY", outOfServiceAt: OUT_AT }),
  ]);
  assert.equal(
    checkoutBlocker({ id: "a1", title: "Drone" }, ctx)?.title,
    "Out of Service"
  );
});

test("an out-of-service asset already out or back keeps its own answer", () => {
  const out = ctxOf([
    row({
      id: "a1",
      status: "CHECKED_OUT",
      outOfServiceAt: OUT_AT,
      checkedOutOnBooking: true,
    }),
  ]);
  assert.equal(
    checkoutBlocker({ id: "a1", title: "Drone" }, out)?.title,
    "Already Checked Out"
  );
  const back = ctxOf([row({ id: "a1", outOfServiceAt: OUT_AT })], ["a1"]);
  assert.equal(
    checkoutBlocker({ id: "a1", title: "Drone" }, back)?.title,
    "Already Returned"
  );
});

test("refuses an out-of-service asset checked out on another booking as out of service", () => {
  // `status` comes from the other booking; this one has not sent it out.
  const ctx = ctxOf([
    row({
      id: "a1",
      status: "CHECKED_OUT",
      outOfServiceAt: OUT_AT,
      checkedOutOnBooking: false,
    }),
  ]);
  assert.equal(
    checkoutBlocker({ id: "a1", title: "Drone" }, ctx)?.title,
    "Out of Service"
  );
});

test("refuses on the scan's own out-of-service state when the booking row is older", () => {
  // The booking was loaded while the asset was in service; it was taken out
  // since, and the scan reads it as it is now.
  const ctx = ctxOf([row({ id: "a1" })]);
  assert.equal(
    checkoutBlocker({ id: "a1", title: "Drone", outOfServiceAt: OUT_AT }, ctx)
      ?.title,
    "Out of Service"
  );
  assert.equal(
    checkoutBlocker({ id: "a1", title: "Drone", outOfServiceAt: null }, ctx),
    null
  );
});

test("accepts a scan that says in service over a stale out-of-service row", () => {
  // The booking was loaded while the asset was out of service; it was put
  // back since, and the scan reads it as it is now.
  const ctx = ctxOf([row({ id: "a1", outOfServiceAt: OUT_AT })]);
  assert.equal(
    checkoutBlocker({ id: "a1", title: "Drone", outOfServiceAt: null }, ctx),
    null
  );
});

test("falls back to the booking row when the scan does not carry the state", () => {
  // A server that predates the state sends no `outOfServiceAt` on the scan.
  const outRow = ctxOf([row({ id: "a1", outOfServiceAt: OUT_AT })]);
  assert.equal(
    checkoutBlocker({ id: "a1", title: "Drone" }, outRow)?.title,
    "Out of Service"
  );
  const inRow = ctxOf([row({ id: "a1" })]);
  assert.equal(checkoutBlocker({ id: "a1", title: "Drone" }, inRow), null);
});

test("a row from a server without the state reads as in service", () => {
  const ctx = ctxOf([row({ id: "a1" })]);
  assert.equal(checkoutBlocker({ id: "a1", title: "Drone" }, ctx), null);
});

test("refuses the whole kit when a member still to go out is out of service", () => {
  const ctx = ctxOf([
    row({ id: "m1", title: "Camera", kitId: "kit-1" }),
    row({ id: "m2", title: "Drone", kitId: "kit-1", outOfServiceAt: OUT_AT }),
  ]);
  const result = eligibleKitMembers(
    { id: "kit-1", name: "Field kit", assets: [{ id: "m1" }, { id: "m2" }] },
    ctx,
    new Set()
  );
  assert.deepEqual(result, {
    eligible: [],
    reason: {
      title: "Out of Service",
      message:
        'Kit "Field kit" cannot be checked out because "Drone" is out of service. Remove the kit from the booking or ask an admin or manager to put it back in service.',
    },
  });
});

test("a kit member that is out of service but already out does not hold the rest back", () => {
  const ctx = ctxOf([
    row({ id: "m1", title: "Camera", kitId: "kit-1" }),
    row({
      id: "m2",
      title: "Drone",
      kitId: "kit-1",
      status: "CHECKED_OUT",
      outOfServiceAt: OUT_AT,
      checkedOutOnBooking: true,
    }),
  ]);
  const result = eligibleKitMembers(
    { id: "kit-1", name: "Field kit", assets: [{ id: "m1" }, { id: "m2" }] },
    ctx,
    new Set()
  );
  assert.equal(result.reason, null);
  assert.deepEqual(
    result.eligible.map((member) => member.id),
    ["m1"]
  );
});

test("refuses the whole kit on the kit scan's out-of-service list over older booking rows", () => {
  // The booking was loaded while the drone was in service; it was taken out
  // since, and the kit scan reads its members as they are now.
  const rows = [
    row({ id: "m1", title: "Camera", kitId: "kit-1" }),
    row({ id: "m2", title: "Drone", kitId: "kit-1" }),
  ];
  const scannedKit = {
    id: "kit-1",
    name: "Field kit",
    assets: [{ id: "m1" }, { id: "m2" }],
    outOfServiceAssets: [{ id: "m2", title: "Drone", outOfServiceAt: OUT_AT }],
  };
  assert.deepEqual(eligibleKitMembers(scannedKit, ctxOf(rows), new Set()), {
    eligible: [],
    reason: {
      title: "Out of Service",
      message:
        'Kit "Field kit" cannot be checked out because "Drone" is out of service. Remove the kit from the booking or ask an admin or manager to put it back in service.',
    },
  });

  // Whether this booking already sent the member out still comes from its row.
  const alreadyOut = eligibleKitMembers(
    scannedKit,
    ctxOf([
      rows[0],
      { ...rows[1], status: "CHECKED_OUT", checkedOutOnBooking: true },
    ]),
    new Set()
  );
  assert.equal(alreadyOut.reason, null);
  assert.deepEqual(
    alreadyOut.eligible.map((member) => member.id),
    ["m1"]
  );
});

test("refuses the whole kit over a member it gained without a row on this booking", () => {
  // The server judges a kit by its current members, so the lens counts
  // although this booking holds no row for it.
  const result = eligibleKitMembers(
    {
      id: "kit-1",
      name: "Field kit",
      assets: [{ id: "m1" }, { id: "m3" }],
      outOfServiceAssets: [{ id: "m3", title: "Lens", outOfServiceAt: OUT_AT }],
    },
    ctxOf([row({ id: "m1", title: "Camera", kitId: "kit-1" })]),
    new Set()
  );
  assert.deepEqual(result, {
    eligible: [],
    reason: {
      title: "Out of Service",
      message:
        'Kit "Field kit" cannot be checked out because "Lens" is out of service. Remove the kit from the booking or ask an admin or manager to put it back in service.',
    },
  });
});

test("takes every member when the kit scan lists none out of service over a stale row", () => {
  // The booking was loaded while the drone was out of service; it was put
  // back since. An empty list is an answer, not a missing one.
  const ctx = ctxOf([
    row({ id: "m1", title: "Camera", kitId: "kit-1" }),
    row({ id: "m2", title: "Drone", kitId: "kit-1", outOfServiceAt: OUT_AT }),
  ]);
  const result = eligibleKitMembers(
    {
      id: "kit-1",
      name: "Field kit",
      assets: [{ id: "m1" }, { id: "m2" }],
      outOfServiceAssets: [],
    },
    ctx,
    new Set()
  );
  assert.equal(result.reason, null);
  assert.deepEqual(
    result.eligible.map((member) => member.id),
    ["m1", "m2"]
  );
});

test("falls back to the booking rows when the kit scan does not carry the list", () => {
  // A server that predates the state sends no `outOfServiceAssets` on the kit.
  const scannedKit = {
    id: "kit-1",
    name: "Field kit",
    assets: [{ id: "m1" }, { id: "m2" }],
  };
  const outRow = eligibleKitMembers(
    scannedKit,
    ctxOf([
      row({ id: "m1", title: "Camera", kitId: "kit-1" }),
      row({ id: "m2", title: "Drone", kitId: "kit-1", outOfServiceAt: OUT_AT }),
    ]),
    new Set()
  );
  assert.equal(outRow.reason?.title, "Out of Service");
  assert.match(outRow.reason!.message, /"Drone" is out of service/);

  const inRows = eligibleKitMembers(
    scannedKit,
    ctxOf([
      row({ id: "m1", title: "Camera", kitId: "kit-1" }),
      row({ id: "m2", title: "Drone", kitId: "kit-1" }),
    ]),
    new Set()
  );
  assert.equal(inRows.reason, null);
  assert.deepEqual(
    inRows.eligible.map((member) => member.id),
    ["m1", "m2"]
  );
});

test("refuses a healthy kit member whose sibling on the booking is out of service, naming it", () => {
  const kit = { id: "kit-1", name: "Camera Kit" };
  const ctx = ctxOf([
    row({ id: "m1", title: "Body", kitId: "kit-1", kit }),
    row({
      id: "m2",
      title: "Lens",
      kitId: "kit-1",
      kit,
      outOfServiceAt: OUT_AT,
    }),
    row({ id: "a1" }),
  ]);
  const reason = checkoutBlocker({ id: "m1", title: "Body" }, ctx);
  assert.equal(reason?.title, "Out of Service");
  assert.match(reason!.message, /Camera Kit/);
  assert.match(reason!.message, /Lens/);
  assert.equal(checkoutBlocker({ id: "a1", title: "Asset a1" }, ctx), null);
});

test("lets a kit member go when its out-of-service sibling already went out on this booking", () => {
  const kit = { id: "kit-1", name: "Camera Kit" };
  const ctx = ctxOf([
    row({ id: "m1", kitId: "kit-1", kit }),
    row({
      id: "m2",
      kitId: "kit-1",
      kit,
      status: "CHECKED_OUT",
      outOfServiceAt: OUT_AT,
      checkedOutOnBooking: true,
    }),
  ]);
  assert.equal(checkoutBlocker({ id: "m1", title: "Body" }, ctx), null);
});

// ── checkoutBlockerAfterReread ──────────────────────────

/** A booking whose kit holds a healthy member and, maybe, a broken one. */
function kitBooking(lensOutOfService: boolean) {
  const kit = { id: "kit-1", name: "Camera Kit" };
  return ctxOf([
    row({ id: "m1", title: "Body", kitId: "kit-1", kit }),
    row({
      id: "m2",
      title: "Lens",
      kitId: "kit-1",
      kit,
      outOfServiceAt: lensOutOfService ? OUT_AT : null,
    }),
  ]);
}

test("reads the booking again when a sibling refuses, and lets the member go once it is back in service", async () => {
  let reads = 0;
  const result = await checkoutBlockerAfterReread(
    { id: "m1", title: "Body" },
    kitBooking(true),
    async () => {
      reads += 1;
      return kitBooking(false);
    }
  );
  assert.equal(reads, 1);
  assert.equal(result.blocker, null);
  assert.equal(result.ctx.bookedAssets[1].outOfServiceAt, null);
});

test("keeps the sibling refusal when the reread still shows it out of service", async () => {
  let reads = 0;
  const result = await checkoutBlockerAfterReread(
    { id: "m1", title: "Body" },
    kitBooking(true),
    async () => {
      reads += 1;
      return kitBooking(true);
    }
  );
  assert.equal(reads, 1);
  assert.equal(result.blocker?.title, "Out of Service");
  assert.match(result.blocker!.message, /Lens/);
});

test("keeps the sibling refusal when the reread fails", async () => {
  const stale = kitBooking(true);
  const result = await checkoutBlockerAfterReread(
    { id: "m1", title: "Body" },
    stale,
    async () => null
  );
  assert.equal(result.blocker?.title, "Out of Service");
  assert.equal(result.ctx, stale);
});

test("reads the booking again for the scanned asset's own out-of-service refusal", async () => {
  let reads = 0;
  // Refused from the rows as loaded; the reread shows it back in service.
  const result = await checkoutBlockerAfterReread(
    { id: "m2", title: "Lens" },
    kitBooking(true),
    async () => {
      reads += 1;
      return kitBooking(false);
    }
  );
  assert.equal(reads, 1);
  assert.equal(result.blocker, null);
});

test("sends no request for a scan that goes through or any other refusal", async () => {
  let reads = 0;
  const reread = async () => {
    reads += 1;
    return null;
  };
  const healthy = await checkoutBlockerAfterReread(
    { id: "m1", title: "Body" },
    kitBooking(false),
    reread
  );
  assert.equal(healthy.blocker, null);
  const elsewhere = await checkoutBlockerAfterReread(
    { id: "other", title: "Tripod" },
    kitBooking(true),
    reread
  );
  assert.equal(elsewhere.blocker?.title, "Not in This Booking");
  assert.equal(reads, 0);
});

test("a kit booked as single assets brings back a removed member on each scan", () => {
  // Rows without a kitId: the kit scan alone says they are its members.
  const ctx = ctxOf([row({ id: "a" }), row({ id: "b" })]);
  const kit = { id: "kit-1", name: "Kit", assets: [{ id: "a" }, { id: "b" }] };
  const added = (listed: string[]) =>
    eligibleKitMembers(kit, ctx, new Set(listed)).eligible.map((r) => r.id);
  assert.deepEqual(added([]), ["a", "b"]);
  assert.deepEqual(added(["b"]), ["a"]);
  assert.deepEqual(added(["a"]), ["b"]);
});

// ── eligibleKitMembersAfterReread ───────────────────────

/** The scanned Camera Kit, with what its scan says about its members. */
const scannedKit = (lensOutOfService: boolean) => ({
  id: "kit-1",
  name: "Camera Kit",
  assets: [{ id: "m1" }, { id: "m2" }],
  outOfServiceAssets: lensOutOfService
    ? [{ id: "m2", title: "Lens", outOfServiceAt: OUT_AT }]
    : [],
});

test("a kit refused as out of service reads the booking again and goes once the reread allows it", async () => {
  // The scan still says Lens is out of service; the reread shows it already
  // went out on this booking, so Body may follow.
  const kit = { id: "kit-1", name: "Camera Kit" };
  const went = ctxOf([
    row({ id: "m1", title: "Body", kitId: "kit-1", kit }),
    row({
      id: "m2",
      title: "Lens",
      kitId: "kit-1",
      kit,
      status: "CHECKED_OUT",
      outOfServiceAt: OUT_AT,
      checkedOutOnBooking: true,
    }),
  ]);
  let reads = 0;
  const result = await eligibleKitMembersAfterReread(
    scannedKit(true),
    kitBooking(true),
    new Set(),
    async () => {
      reads += 1;
      return went;
    }
  );
  assert.equal(reads, 1);
  assert.equal(result.reason, null);
  assert.deepEqual(
    result.eligible.map((member) => member.id),
    ["m1"]
  );
});

test("a kit refusal stays when the reread fails, and a kit that goes sends no request", async () => {
  let reads = 0;
  const reread = async () => {
    reads += 1;
    return null;
  };
  const refused = await eligibleKitMembersAfterReread(
    scannedKit(true),
    kitBooking(true),
    new Set(),
    reread
  );
  assert.equal(refused.reason?.title, "Out of Service");
  assert.equal(reads, 1);
  const healthy = await eligibleKitMembersAfterReread(
    scannedKit(false),
    kitBooking(false),
    new Set(),
    reread
  );
  assert.equal(healthy.reason, null);
  assert.equal(reads, 1);
  // A kit with no member on this booking: refused, and no request.
  const elsewhere = await eligibleKitMembersAfterReread(
    { id: "kit-9", name: "Other Kit", assets: [{ id: "x1" }] },
    kitBooking(true),
    new Set(),
    reread
  );
  assert.equal(elsewhere.reason?.title, "Not in This Booking");
  assert.equal(reads, 1);
});
