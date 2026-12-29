/**
 * Tests for the phone's out-of-service helpers.
 *
 * These run under Node's test runner via tsx, so this file and the module it
 * tests must not import React Native, Expo, or `@/`-aliased paths.
 *
 * The fixtures are the payloads the mobile API sends: `outOfServiceAt` as an
 * ISO string, `outOfServiceUntil` as a bare `YYYY-MM-DD`, and the error
 * envelope `mobileOutOfServiceRefusalFrom` builds. The producer side of the
 * audit rows is pinned in
 * `apps/webapp/test/routes-tests/api+/mobile.audits.auditId.out-of-service.test.ts`.
 *
 * @see ./out-of-service.ts
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { calendarDayKey } from "@shelf/datetime";

import {
  activeOutOfServiceMembers,
  assetBadgeState,
  assetMoreMenu,
  assetStateWords,
  auditRowStateWord,
  bookingOutOfServiceRefusal,
  bookingsHoldingAssetSentence,
  flagOutOfServiceRefusal,
  fullCheckoutButton,
  heldBackInPicker,
  progressiveCheckoutView,
  kitBadgeState,
  kitListFiltersOutOfService,
  kitOutOfServiceAssets,
  kitStateWords,
  listCarriesOutOfService,
  markOutOfServiceRows,
  outOfServiceActionFor,
  outOfServiceCard,
  outOfServiceIdsFromError,
  outOfServiceReasonError,
  outOfServiceScanNote,
  outOfServiceStillToGoOut,
  putBackInServiceConfirmMessage,
  reinstateConfirmMessage,
  scanRowStateWords,
  takeOutOfServiceBody,
  takeOutOfServiceResult,
} from "./out-of-service";
import type { KitsResponse } from "./api/types";

const OUT_AT = "2026-11-30T09:15:00.000Z";
const ARCHIVED_AT = "2026-10-09T13:44:00.000Z";

describe("the status badge", () => {
  test("an out-of-service asset nobody holds reads Out of service, never Available", () => {
    assert.deepEqual(
      assetBadgeState({
        status: "AVAILABLE",
        archivedAt: null,
        outOfServiceAt: OUT_AT,
      }),
      {
        state: "OUT_OF_SERVICE",
        label: "Out of service",
        outOfServiceChip: false,
      }
    );
  });

  test("a held out-of-service asset keeps its status and gets the chip", () => {
    for (const [status, label] of [
      ["IN_CUSTODY", "In custody"],
      ["CHECKED_OUT", "Checked out"],
    ]) {
      assert.deepEqual(
        assetBadgeState({ status, archivedAt: null, outOfServiceAt: OUT_AT }),
        { state: status, label, outOfServiceChip: true }
      );
    }
  });

  test("Archived wins over out of service, with no chip", () => {
    assert.deepEqual(
      assetBadgeState({
        status: "IN_CUSTODY",
        archivedAt: ARCHIVED_AT,
        outOfServiceAt: OUT_AT,
      }),
      { state: "ARCHIVED", label: "Archived", outOfServiceChip: false }
    );
  });

  test("an asset in service, or from a server without the state, reads its status", () => {
    assert.deepEqual(
      assetBadgeState({
        status: "AVAILABLE",
        archivedAt: null,
        outOfServiceAt: null,
      }),
      { state: "AVAILABLE", label: "Available", outOfServiceChip: false }
    );
    assert.deepEqual(assetBadgeState({ status: "IN_CUSTODY" }), {
      state: "IN_CUSTODY",
      label: "In custody",
      outOfServiceChip: false,
    });
  });

  test("a status this build does not know keeps the server's word", () => {
    assert.deepEqual(
      assetBadgeState({ status: "IN_REPAIR", outOfServiceAt: OUT_AT }),
      { state: "IN_REPAIR", label: "In repair", outOfServiceChip: true }
    );
    assert.deepEqual(
      assetBadgeState({ status: "IN_REPAIR", archivedAt: ARCHIVED_AT }),
      { state: "ARCHIVED", label: "Archived", outOfServiceChip: false }
    );
    // An inherited object key is not a status.
    assert.equal(
      assetBadgeState({ status: "constructor" }).label,
      "Constructor"
    );
  });

  test("the words a screen reader hears name the chip too", () => {
    assert.deepEqual(
      assetStateWords({ status: "IN_CUSTODY", outOfServiceAt: OUT_AT }),
      ["In custody", "Out of service"]
    );
    assert.deepEqual(
      assetStateWords({ status: "AVAILABLE", outOfServiceAt: OUT_AT }),
      ["Out of service"]
    );
  });

  test("a scan row's flags read like the stamps they stand for", () => {
    assert.deepEqual(
      scanRowStateWords({
        type: "asset",
        status: "AVAILABLE",
        outOfService: true,
      }),
      ["Out of service"]
    );
    assert.deepEqual(
      scanRowStateWords({
        type: "asset",
        status: "CHECKED_OUT",
        outOfService: true,
      }),
      ["Checked out", "Out of service"]
    );
    assert.deepEqual(
      scanRowStateWords({
        type: "asset",
        status: "AVAILABLE",
        archived: true,
        outOfService: true,
      }),
      ["Archived"]
    );
    assert.deepEqual(
      scanRowStateWords({
        type: "kit",
        status: "IN_CUSTODY",
        outOfService: true,
      }),
      ["In custody"]
    );
  });

  test("a kit scan row holding an out-of-service member reads as the kit badge does", () => {
    assert.deepEqual(
      scanRowStateWords({
        type: "kit",
        status: "AVAILABLE",
        hasOutOfServiceAssets: true,
      }),
      ["Out of service"]
    );
    assert.deepEqual(
      scanRowStateWords({
        type: "kit",
        status: "IN_CUSTODY",
        hasOutOfServiceAssets: true,
      }),
      ["In custody", "Has out-of-service asset"]
    );
  });

  test("a kit scan row with every member in service reads its status alone", () => {
    assert.deepEqual(
      scanRowStateWords({
        type: "kit",
        status: "AVAILABLE",
        hasOutOfServiceAssets: false,
      }),
      ["Available"]
    );
    // A server that does not send the flag reads as every member in service.
    assert.deepEqual(scanRowStateWords({ type: "kit", status: "AVAILABLE" }), [
      "Available",
    ]);
  });
});

describe("audit row", () => {
  test("an audit row names Archived first, then Out of service, from the audit payload", () => {
    // Expected-asset and scan rows as `GET /api/mobile/audits/:auditId` sends them.
    const expectedRows = [
      { id: "a1", archivedAt: null, outOfServiceAt: null },
      { id: "a2", archivedAt: null, outOfServiceAt: OUT_AT },
      { id: "a3", archivedAt: ARCHIVED_AT, outOfServiceAt: OUT_AT },
    ];
    assert.deepEqual(expectedRows.map(auditRowStateWord), [
      null,
      "Out of service",
      "Archived",
    ]);
  });

  test("an audit row from a server without the stamp names nothing", () => {
    assert.equal(auditRowStateWord({}), null);
  });
});

describe("kit badge", () => {
  test("an available kit with an out-of-service member reads Out of service, with no chip", () => {
    assert.deepEqual(
      kitBadgeState({ status: "AVAILABLE", hasOutOfServiceMember: true }),
      {
        state: "OUT_OF_SERVICE",
        label: "Out of service",
        outOfServiceChip: false,
      }
    );
  });

  test("In custody and Checked out win over Out of service, which becomes the chip", () => {
    assert.deepEqual(
      kitBadgeState({ status: "IN_CUSTODY", hasOutOfServiceMember: true }),
      { state: "IN_CUSTODY", label: "In custody", outOfServiceChip: true }
    );
    assert.deepEqual(
      kitBadgeState({ status: "CHECKED_OUT", hasOutOfServiceMember: true }),
      { state: "CHECKED_OUT", label: "Checked out", outOfServiceChip: true }
    );
  });

  test("a kit with every member in service shows its status", () => {
    assert.deepEqual(
      kitBadgeState({ status: "AVAILABLE", hasOutOfServiceMember: false }),
      { state: "AVAILABLE", label: "Available", outOfServiceChip: false }
    );
  });

  test("a kit status this build does not know keeps the server's word", () => {
    assert.deepEqual(
      kitBadgeState({ status: "IN_REPAIR", hasOutOfServiceMember: true }),
      { state: "IN_REPAIR", label: "In repair", outOfServiceChip: true }
    );
  });

  test("the words a screen reader hears name the chip too", () => {
    assert.deepEqual(
      kitStateWords({ status: "CHECKED_OUT", hasOutOfServiceMember: true }),
      ["Checked out", "Has out-of-service asset"]
    );
    assert.deepEqual(
      kitStateWords({ status: "AVAILABLE", hasOutOfServiceMember: true }),
      ["Out of service"]
    );
  });
});

describe("the kits list's Out of service chip", () => {
  /** An empty page as `GET /api/mobile/kits` answers without `statusFilters`. */
  const emptyPage: KitsResponse = {
    kits: [],
    page: 1,
    perPage: 20,
    totalCount: 0,
    totalPages: 0,
  };

  test("shows once the server names OUT_OF_SERVICE, even on an empty page", () => {
    assert.equal(
      kitListFiltersOutOfService({
        ...emptyPage,
        // The producer side is pinned in the webapp's
        // `test/routes-tests/api+/mobile+/kits.test.ts`.
        statusFilters: [
          "AVAILABLE",
          "IN_CUSTODY",
          "CHECKED_OUT",
          "OUT_OF_SERVICE",
        ],
      }),
      true
    );
  });

  test("stays away for a server that names a kit's out-of-service members but no filters", () => {
    const page: KitsResponse = {
      ...emptyPage,
      kits: [
        {
          id: "k1",
          name: "ZZ Camera Kit",
          status: "AVAILABLE",
          image: null,
          imageExpiration: null,
          _count: { assets: 2 },
          category: null,
          location: null,
          custody: null,
          outOfServiceAssets: [
            {
              id: "a2",
              title: "Drone",
              outOfServiceAt: OUT_AT,
              outOfServiceReason: null,
              outOfServiceUntil: null,
            },
          ],
        },
      ],
    };
    assert.equal(kitListFiltersOutOfService(page), false);
    assert.equal(
      kitListFiltersOutOfService({ ...page, statusFilters: ["AVAILABLE"] }),
      false
    );
  });
});

describe("kits", () => {
  const drone = {
    id: "a2",
    title: "Drone",
    outOfServiceAt: OUT_AT,
    outOfServiceReason: "Cracked propeller",
    outOfServiceUntil: "2026-12-15",
  };

  test("a kit payload's out-of-service members, none from an older server", () => {
    assert.deepEqual(kitOutOfServiceAssets({ outOfServiceAssets: [drone] }), [
      drone,
    ]);
    assert.deepEqual(kitOutOfServiceAssets({}), []);
  });

  test("the booking picker holds back an out-of-service asset or kit, and an asset with no units free", () => {
    assert.equal(
      heldBackInPicker({ selected: false, outOfService: true }),
      true
    );
    assert.equal(
      heldBackInPicker({
        selected: false,
        outOfService: false,
        noneFree: true,
      }),
      true
    );
    assert.equal(
      heldBackInPicker({ selected: false, outOfService: false }),
      false
    );
  });

  test("the booking picker never holds back a selected row, so it can be deselected", () => {
    assert.equal(
      heldBackInPicker({ selected: true, outOfService: true, noneFree: true }),
      false
    );
  });

  test("a kit's archived members never count as out of service", () => {
    const members = [
      { id: "a1", archivedAt: null, outOfServiceAt: null },
      { id: "a2", archivedAt: null, outOfServiceAt: OUT_AT },
      { id: "a3", archivedAt: ARCHIVED_AT, outOfServiceAt: OUT_AT },
      { id: "a4" },
    ];
    assert.deepEqual(
      activeOutOfServiceMembers(members).map((member) => member.id),
      ["a2"]
    );
  });
});

describe("the asset screen's card", () => {
  /** Noon UTC on `day`, for a member in UTC: today is `day`. */
  const at = (day: string) => ({
    now: new Date(`${day}T12:00:00.000Z`),
    timeZone: "UTC",
  });

  test("the expected-back date passes at midnight in the member's zone, not the device's", () => {
    // 10:30 UTC on 2 December is already 3 December on Kiritimati (UTC+14)
    // and still 2 December in Los Angeles, whatever zone the device is in. The
    // same instant gives each zone its own answer, so the device's zone cannot
    // be the one deciding.
    const now = new Date("2026-12-02T10:30:00.000Z");
    const asset = { outOfServiceAt: OUT_AT, outOfServiceUntil: "2026-12-02" };
    assert.equal(calendarDayKey(now, "Pacific/Kiritimati"), "2026-12-03");
    assert.equal(calendarDayKey(now, "America/Los_Angeles"), "2026-12-02");

    assert.equal(
      outOfServiceCard(asset, { now, timeZone: "Pacific/Kiritimati" })?.overdue,
      true
    );
    assert.equal(
      outOfServiceCard(asset, { now, timeZone: "America/Los_Angeles" })
        ?.overdue,
      false
    );
  });

  test("an asset in service, or from a server without the state, has no card", () => {
    assert.equal(
      outOfServiceCard({ outOfServiceAt: null }, at("2026-12-01")),
      null
    );
    assert.equal(outOfServiceCard({}, at("2026-12-01")), null);
  });

  test("the card carries the reason, since when and the bare expected-back date", () => {
    assert.deepEqual(
      outOfServiceCard(
        {
          outOfServiceAt: OUT_AT,
          outOfServiceReason: "Cracked propeller",
          outOfServiceUntil: "2026-12-15",
        },
        at("2026-12-01")
      ),
      {
        reason: "Cracked propeller",
        since: OUT_AT,
        by: null,
        expectedBack: "2026-12-15",
        overdue: false,
        comesBack: null,
      }
    );
  });

  test("the card says whether the asset comes back bookable, in the web card's words", () => {
    // `availableToBook`, `type` and `kit` as `api+/mobile+/assets.$assetId.ts`
    // sends them, pinned in
    // `apps/webapp/test/routes-tests/api+/mobile.assets.assetId.test.ts`.
    const comesBack = (asset: {
      availableToBook?: boolean;
      type?: string;
      kit?: { id: string } | null;
      archivedAt?: string | null;
    }) =>
      outOfServiceCard({ outOfServiceAt: OUT_AT, ...asset }, at("2026-12-01"))
        ?.comesBack;
    const kit = { id: "kit-1" };

    assert.equal(
      comesBack({ availableToBook: true, type: "INDIVIDUAL", kit: null }),
      "Comes back available for bookings."
    );
    assert.equal(
      comesBack({ availableToBook: true, type: "INDIVIDUAL", kit }),
      "Comes back available for bookings as part of its kit."
    );
    // A pool keeps units outside its kits, which are booked on their own.
    assert.equal(
      comesBack({ availableToBook: true, type: "QUANTITY_TRACKED", kit }),
      "Comes back available for bookings."
    );
    assert.equal(
      comesBack({ availableToBook: false, type: "INDIVIDUAL", kit }),
      'Comes back not bookable: "Available for bookings" is off.'
    );
  });

  test("the card leaves the bookable line out when it can't be told or doesn't hold", () => {
    // A server that does not send the switch.
    const noSwitch = { outOfServiceAt: OUT_AT, kit: null };
    assert.equal(outOfServiceCard(noSwitch, at("2026-12-01"))?.comesBack, null);
    // An archived asset can't be booked, back in service or not.
    const archived = {
      outOfServiceAt: OUT_AT,
      archivedAt: OUT_AT,
      availableToBook: true,
      kit: null,
    };
    assert.equal(outOfServiceCard(archived, at("2026-12-01"))?.comesBack, null);
  });

  test("the card names who took it out, as the detail payload sends it", () => {
    // The shape `api+/mobile+/assets.$assetId.ts` sends, pinned in
    // `apps/webapp/test/routes-tests/api+/mobile.assets.assetId.test.ts`.
    assert.equal(
      outOfServiceCard(
        {
          outOfServiceAt: OUT_AT,
          outOfServiceReason: "Cracked housing",
          outOfServiceUntil: null,
          outOfServiceByName: "Countess Ada",
        },
        at("2026-12-01")
      )?.by,
      "Countess Ada"
    );
  });

  test("the card names nobody once that member is gone, or on an older server", () => {
    const gone = { outOfServiceAt: OUT_AT, outOfServiceByName: null };
    assert.equal(outOfServiceCard(gone, at("2026-12-01"))?.by, null);
    assert.equal(
      outOfServiceCard({ outOfServiceAt: OUT_AT }, at("2026-12-01"))?.by,
      null
    );
  });

  test("the expected-back date reads overdue only once it has passed", () => {
    const asset = { outOfServiceAt: OUT_AT, outOfServiceUntil: "2026-12-01" };
    assert.equal(outOfServiceCard(asset, at("2026-12-01"))?.overdue, false);
    assert.equal(outOfServiceCard(asset, at("2026-12-02"))?.overdue, true);
    assert.equal(
      outOfServiceCard(
        { outOfServiceAt: OUT_AT, outOfServiceUntil: null },
        at("2027-01-01")
      )?.overdue,
      false
    );
  });
});

describe("the actions a member is offered", () => {
  const inService = {
    archivedAt: null,
    outOfServiceAt: null,
    type: "INDIVIDUAL",
  };

  test("a member with the grant can take an individual asset out, and put it back", () => {
    assert.equal(
      outOfServiceActionFor({ canManage: true, asset: inService }),
      "take-out"
    );
    assert.equal(
      outOfServiceActionFor({
        canManage: true,
        asset: { ...inService, outOfServiceAt: OUT_AT },
      }),
      "put-back"
    );
  });

  test("no action without the grant, on an archived asset, or on a pool", () => {
    assert.equal(
      outOfServiceActionFor({ canManage: false, asset: inService }),
      null
    );
    assert.equal(
      outOfServiceActionFor({
        canManage: true,
        asset: {
          ...inService,
          archivedAt: ARCHIVED_AT,
          outOfServiceAt: OUT_AT,
        },
      }),
      null
    );
    assert.equal(
      outOfServiceActionFor({
        canManage: true,
        asset: { ...inService, type: "QUANTITY_TRACKED" },
      }),
      null
    );
  });

  test("no action on a payload from a server without the state", () => {
    assert.equal(
      outOfServiceActionFor({
        canManage: true,
        asset: { archivedAt: null, type: "INDIVIDUAL" },
      }),
      null
    );
  });

  test("More lists the out-of-service action before Delete, and only what the member may do", () => {
    // A manager: the out-of-service grant, no delete.
    assert.deepEqual(
      assetMoreMenu({
        serviceAction: "take-out",
        offerArchive: false,
        canDelete: false,
      }),
      [{ key: "take-out", label: "Take out of service", destructive: false }]
    );
    // An owner on an out-of-service asset.
    assert.deepEqual(
      assetMoreMenu({
        serviceAction: "put-back",
        offerArchive: true,
        canDelete: true,
      }),
      [
        { key: "put-back", label: "Put back in service", destructive: false },
        { key: "archive", label: "Archive Asset", destructive: false },
        { key: "delete", label: "Delete Asset", destructive: true },
      ]
    );
    // An owner on an archived asset: Reinstate sits on its notice instead.
    assert.deepEqual(
      assetMoreMenu({
        serviceAction: null,
        offerArchive: false,
        canDelete: true,
      }),
      [{ key: "delete", label: "Delete Asset", destructive: true }]
    );
    // Base and Self service: nothing, so the screen shows no More.
    assert.deepEqual(
      assetMoreMenu({
        serviceAction: null,
        offerArchive: false,
        canDelete: false,
      }),
      []
    );
  });
});

describe("the asset list's filter capability", () => {
  test("rows from a server that knows the state carry the key, null included", () => {
    assert.equal(
      listCarriesOutOfService([{ id: "a1", outOfServiceAt: null }]),
      true
    );
    assert.equal(listCarriesOutOfService([{ id: "a1" }]), false);
    assert.equal(listCarriesOutOfService([]), false);
  });
});

describe("scan lists", () => {
  test("the scan card says why an out-of-service asset cannot go", () => {
    assert.equal(
      outOfServiceScanNote("assign_custody"),
      "Out of service, so it can't be put in custody."
    );
    assert.equal(
      outOfServiceScanNote("booking_add"),
      "Out of service, so it can't be booked."
    );
    assert.equal(
      outOfServiceScanNote("booking_fulfil"),
      "Out of service, so it can't be booked."
    );
  });

  test("only an out-of-service refusal names out-of-service ids", () => {
    assert.deepEqual(
      outOfServiceIdsFromError({
        reason: "out-of-service",
        outOfServiceAssetIds: ["a1"],
        outOfServiceKitIds: ["k1"],
      }),
      { assetIds: ["a1"], kitIds: ["k1"] }
    );
    assert.deepEqual(
      outOfServiceIdsFromError({
        reason: "out-of-service",
        outOfServiceAssetIds: ["a1"],
      }),
      { assetIds: ["a1"], kitIds: [] }
    );
    // An archived refusal, another refusal, or no details: none.
    assert.deepEqual(
      outOfServiceIdsFromError({
        reason: "archived",
        outOfServiceAssetIds: ["a1"],
      }),
      { assetIds: [], kitIds: [] }
    );
    assert.deepEqual(outOfServiceIdsFromError(null), {
      assetIds: [],
      kitIds: [],
    });
  });

  test("a refusal marks the rows it names with the server's sentence and clears the rest", () => {
    const rows = [
      { type: "asset" as const, targetId: "a1" },
      { type: "asset" as const, targetId: "a2", submitError: "old" },
      { type: "kit" as const, targetId: "k1" },
      { type: "kit" as const, targetId: "k2" },
    ];
    assert.deepEqual(
      markOutOfServiceRows(rows, { assetIds: ["a1"], kitIds: ["k1"] }, "No."),
      [
        {
          type: "asset",
          targetId: "a1",
          outOfService: true,
          submitError: "No.",
        },
        { type: "asset", targetId: "a2", submitError: undefined },
        {
          type: "kit",
          targetId: "k1",
          hasOutOfServiceAssets: true,
          submitError: "No.",
        },
        { type: "kit", targetId: "k2" },
      ]
    );
    assert.equal(
      markOutOfServiceRows(rows, { assetIds: [], kitIds: [] }, "No."),
      rows
    );
  });

  test("a healthy asset row whose kit the server refused carries the sentence, without reading out of service", () => {
    const rows = [
      { type: "asset" as const, targetId: "m1", kitId: "k1" },
      { type: "asset" as const, targetId: "m9", kitId: "k9" },
      { type: "asset" as const, targetId: "a1", kitId: null },
    ];
    assert.deepEqual(
      markOutOfServiceRows(
        rows,
        { assetIds: [], kitIds: ["k1"] },
        "Kit held back."
      ),
      [
        {
          type: "asset",
          targetId: "m1",
          kitId: "k1",
          submitError: "Kit held back.",
        },
        { type: "asset", targetId: "m9", kitId: "k9" },
        { type: "asset", targetId: "a1", kitId: null },
      ]
    );
  });
});

describe("bookings", () => {
  test("a row this booking has not sent out blocks; one it sent out, back or not, does not", () => {
    // `checkedOutOnBooking` as the booking detail sends it, from the slice
    // markers (`api+/mobile+/bookings.$bookingId.ts`).
    assert.equal(
      outOfServiceStillToGoOut({
        outOfServiceAt: OUT_AT,
        checkedOutOnBooking: false,
      }),
      true
    );
    assert.equal(
      outOfServiceStillToGoOut({
        outOfServiceAt: OUT_AT,
        checkedOutOnBooking: true,
      }),
      false
    );
    assert.equal(
      outOfServiceStillToGoOut({
        outOfServiceAt: null,
        checkedOutOnBooking: false,
      }),
      false
    );
    assert.equal(outOfServiceStillToGoOut({}), false);
  });

  test("an asset checked out on another booking has not gone out on this one", () => {
    // A booking row: `status` comes from the other booking.
    const outElsewhere = {
      status: "CHECKED_OUT",
      outOfServiceAt: OUT_AT,
      checkedOutOnBooking: false,
    };
    assert.equal(outOfServiceStillToGoOut(outElsewhere), true);
  });

  const row = (
    id: string,
    title: string,
    extra: {
      outOfServiceAt?: string | null;
      status?: string;
      checkedOutOnBooking?: boolean;
      kit?: { id: string; name: string } | null;
    } = {}
  ) => ({
    id,
    title,
    status: extra.status ?? "AVAILABLE",
    outOfServiceAt: extra.outOfServiceAt ?? null,
    checkedOutOnBooking: extra.checkedOutOnBooking ?? false,
    kit: extra.kit ?? null,
  });

  test("a booking holding none says nothing", () => {
    assert.equal(
      bookingOutOfServiceRefusal({
        assets: [row("a1", "Tripod")],
        action: "reserve",
        canPutBack: true,
      }),
      null
    );
  });

  test("standalone rows and kit members are named the way the server refuses them", () => {
    const fieldKit = { id: "k1", name: "Field kit" };
    assert.equal(
      bookingOutOfServiceRefusal({
        assets: [
          row("a1", "Drone", { outOfServiceAt: OUT_AT }),
          row("a2", "Tripod"),
          row("m1", "Light", { outOfServiceAt: OUT_AT, kit: fieldKit }),
          row("a3", "Gimbal", {
            outOfServiceAt: OUT_AT,
            status: "CHECKED_OUT",
            checkedOutOnBooking: true,
          }),
        ],
        action: "checkout",
        canPutBack: false,
      }),
      '"Drone" is out of service and cannot be checked out. Remove it from the booking or ask an admin or manager to put it back in service. ' +
        'Kit "Field kit" cannot be checked out because "Light" is out of service. Remove the kit from the booking or ask an admin or manager to put it back in service.'
    );
  });

  test("two kits of one name read as one kit, as on the web", () => {
    const message = bookingOutOfServiceRefusal({
      assets: [
        row("m1", "Light", {
          outOfServiceAt: OUT_AT,
          kit: { id: "k1", name: "Field kit" },
        }),
        row("m2", "Stand", {
          outOfServiceAt: OUT_AT,
          kit: { id: "k2", name: "Field kit" },
        }),
      ],
      action: "checkout",
      canPutBack: true,
    });
    assert.equal(message?.match(/Field kit/g)?.length, 1);
    assert.match(message!, /Light/);
    assert.match(message!, /Stand/);
  });

  test("Reserve on a draft names an asset checked out on another booking", () => {
    assert.equal(
      bookingOutOfServiceRefusal({
        assets: [
          row("a1", "Laptop", {
            outOfServiceAt: OUT_AT,
            status: "CHECKED_OUT",
            checkedOutOnBooking: false,
          }),
          row("a2", "Tripod", { outOfServiceAt: OUT_AT }),
        ],
        action: "reserve",
        canPutBack: true,
      }),
      '"Laptop" and "Tripod" are out of service and cannot be reserved. Remove them from the booking or put them back in service.'
    );
  });

  test("a member who may put it back is told so", () => {
    assert.equal(
      bookingOutOfServiceRefusal({
        assets: [row("a1", "Drone", { outOfServiceAt: OUT_AT })],
        action: "reserve",
        canPutBack: true,
      }),
      '"Drone" is out of service and cannot be reserved. Remove it from the booking or put it back in service.'
    );
  });
});

describe("the take-out sheet and its results", () => {
  test("the bookings line, hidden for none", () => {
    assert.equal(bookingsHoldingAssetSentence(0), null);
    assert.equal(
      bookingsHoldingAssetSentence(1),
      "1 upcoming or ongoing booking holds this asset. It is not changed, but cannot be reserved or checked out until the asset is back in service."
    );
    assert.equal(
      bookingsHoldingAssetSentence(3),
      "3 upcoming or ongoing bookings hold this asset. They are not changed, but cannot be reserved or checked out until it is back in service."
    );
  });

  test("the result names the model reservations left short", () => {
    assert.deepEqual(takeOutOfServiceResult(0), {
      title: "Asset out of service",
      message: "Nothing new can start on it until it is put back in service.",
    });
    assert.equal(
      takeOutOfServiceResult(1).message,
      "Nothing new can start on it until it is put back in service. 1 model reservation is now short of units."
    );
    assert.equal(
      takeOutOfServiceResult(2).message,
      "Nothing new can start on it until it is put back in service. 2 model reservations are now short of units."
    );
  });

  test("the result says nothing about reservations when the server could not count them", () => {
    assert.deepEqual(takeOutOfServiceResult(null), {
      title: "Asset out of service",
      message: "Nothing new can start on it until it is put back in service.",
    });
  });

  test("the result reads the take-out response the server sends", () => {
    // The response `POST /api/mobile/asset/out-of-service` answers with.
    const response = {
      asset: {
        id: "a1",
        outOfServiceAt: OUT_AT,
        outOfServiceReason: "Cracked propeller",
        outOfServiceUntil: "2026-12-15",
      },
      modelReservationsShort: 2,
    };
    assert.match(
      takeOutOfServiceResult(response.modelReservationsShort).message,
      /2 model reservations are now short of units\.$/
    );
  });

  test("the Reinstate confirm stays true for an out-of-service asset", () => {
    assert.equal(
      reinstateConfirmMessage({
        title: "Drone",
        outOfService: true,
        availableToBook: true,
      }),
      '"Drone" becomes active again. It is still out of service: put it back in service to book it or give custody.'
    );
    assert.equal(
      reinstateConfirmMessage({
        title: "Drone",
        outOfService: false,
        availableToBook: true,
      }),
      '"Drone" becomes active again: it can be booked, moved and put in custody.'
    );
  });

  test("the Reinstate confirm does not offer putting it back as the way to book an asset whose switch says no", () => {
    assert.equal(
      reinstateConfirmMessage({
        title: "Drone",
        outOfService: true,
        availableToBook: false,
      }),
      '"Drone" becomes active again. It is still out of service and marked as unavailable for bookings.'
    );
  });

  test("the Put back confirm says only what putting it back changes", () => {
    assert.equal(
      putBackInServiceConfirmMessage("Drone"),
      '"Drone" goes back in service. Its reason and expected-back date are cleared.'
    );
  });

  test("the reason is checked as the server checks it", () => {
    assert.equal(
      outOfServiceReasonError(""),
      "Give a reason of at least 3 characters."
    );
    assert.equal(outOfServiceReasonError("  a  b  "), null);
    assert.equal(
      outOfServiceReasonError(" ab "),
      "Give a reason of at least 3 characters."
    );
    assert.equal(outOfServiceReasonError("x".repeat(200)), null);
    assert.equal(
      outOfServiceReasonError("x".repeat(201)),
      "Keep the reason to 200 characters or fewer."
    );
  });

  test("the request body carries the trimmed reason and a bare date or null", () => {
    assert.deepEqual(
      takeOutOfServiceBody({
        assetId: "a1",
        reason: "  Cracked \n propeller ",
        until: "2026-12-15",
      }),
      { assetId: "a1", reason: "Cracked propeller", until: "2026-12-15" }
    );
    assert.deepEqual(
      takeOutOfServiceBody({ assetId: "a1", reason: "Broken", until: "" }),
      { assetId: "a1", reason: "Broken", until: null }
    );
  });

  test("a NUL character in the reason counts as whitespace, as on the server", () => {
    assert.equal(
      takeOutOfServiceBody({
        assetId: "a1",
        reason: "Cracked\u0000\u0000propeller",
        until: "",
      }).reason,
      "Cracked propeller"
    );
    assert.equal(
      outOfServiceReasonError("\u0000ab\u0000"),
      "Give a reason of at least 3 characters."
    );
  });
});

describe("fullCheckoutButton", () => {
  const base = {
    status: "RESERVED",
    canCheckout: true,
    canQuickCheckout: true,
    mayCheckOut: true,
    outOfServiceReason: null,
  };

  test("a booking the server lets go out shows the button enabled", () => {
    assert.equal(fullCheckoutButton(base), "enabled");
  });

  test("a standalone out-of-service asset shows the button blocked", () => {
    assert.equal(
      fullCheckoutButton({ ...base, outOfServiceReason: "Held back." }),
      "blocked"
    );
  });

  test("a kit with an out-of-service member shows the button blocked though the server sends canCheckout false", () => {
    assert.equal(
      fullCheckoutButton({
        ...base,
        canCheckout: false,
        outOfServiceReason: "Camera Kit holds Lens 1.",
      }),
      "blocked"
    );
  });

  test("a caller who may not check the booking out sees nothing", () => {
    assert.equal(
      fullCheckoutButton({
        ...base,
        canCheckout: false,
        mayCheckOut: false,
        outOfServiceReason: "Held back.",
      }),
      "hidden"
    );
  });

  test("a booking the server refuses for another reason shows nothing", () => {
    assert.equal(fullCheckoutButton({ ...base, canCheckout: false }), "hidden");
  });

  test("a booking the server lets go out shows blocked when an out-of-service reason is set, even for a caller the phone's own gate would not offer it", () => {
    assert.equal(
      fullCheckoutButton({
        ...base,
        canCheckout: true,
        mayCheckOut: false,
        outOfServiceReason: "x",
      }),
      "blocked"
    );
  });

  test("only a RESERVED booking offers it", () => {
    assert.equal(fullCheckoutButton({ ...base, status: "ONGOING" }), "hidden");
  });

  test("a role that must scan or select sees no button", () => {
    assert.equal(
      fullCheckoutButton({
        ...base,
        canQuickCheckout: false,
        outOfServiceReason: "Held back.",
      }),
      "hidden"
    );
  });
});

describe("flagOutOfServiceRefusal", () => {
  const refused = {
    assetIds: new Set(["a1"]),
    kitIds: new Set(["k1"]),
  };

  test("flags a refused asset row and a refused kit row, keeping their errors", () => {
    assert.deepEqual(
      flagOutOfServiceRefusal(
        { type: "asset", targetId: "a1", submitError: "Refused." },
        refused
      ),
      {
        type: "asset",
        targetId: "a1",
        submitError: "Refused.",
        outOfService: true,
        hasOutOfServiceAssets: false,
      }
    );
    assert.equal(
      flagOutOfServiceRefusal({ type: "kit", targetId: "k1" }, refused)
        .hasOutOfServiceAssets,
      true
    );
  });

  test("leaves other rows unflagged and keeps a flag a row already had", () => {
    const other = flagOutOfServiceRefusal(
      { type: "asset", targetId: "a2" },
      refused
    );
    assert.equal(other.outOfService, false);
    assert.equal(
      flagOutOfServiceRefusal(
        { type: "asset", targetId: "a2", outOfService: true },
        refused
      ).outOfService,
      true
    );
    assert.equal(
      flagOutOfServiceRefusal({ type: "kit", targetId: "a1" }, refused)
        .hasOutOfServiceAssets,
      false
    );
  });
});

describe("progressiveCheckoutView", () => {
  const base = {
    canUseProgressiveCheckout: true,
    anyRowSelectable: true,
    selecting: false,
    outOfServiceReason: null,
    fullButton: "hidden" as const,
  };

  test("an underway booking with out-of-service rows left shows the sentence and keeps scan open", () => {
    assert.deepEqual(
      progressiveCheckoutView({ ...base, outOfServiceReason: "Held back." }),
      { scan: true, select: true, reason: "Held back." }
    );
  });

  test("no row that can be ticked offers no selection, but scan stays", () => {
    assert.deepEqual(
      progressiveCheckoutView({
        ...base,
        anyRowSelectable: false,
        outOfServiceReason: "Held back.",
      }),
      { scan: true, select: false, reason: "Held back." }
    );
  });

  test("a selection in progress can always be cancelled", () => {
    assert.equal(
      progressiveCheckoutView({
        ...base,
        anyRowSelectable: false,
        selecting: true,
      }).select,
      true
    );
  });

  test("the sentence is not repeated when Check Out All already shows it", () => {
    assert.equal(
      progressiveCheckoutView({
        ...base,
        outOfServiceReason: "Held back.",
        fullButton: "blocked",
      }).reason,
      null
    );
  });

  test("a caller who may not check out progressively sees nothing", () => {
    assert.deepEqual(
      progressiveCheckoutView({
        ...base,
        canUseProgressiveCheckout: false,
        outOfServiceReason: "Held back.",
      }),
      { scan: false, select: false, reason: null }
    );
  });
});
