/**
 * "Select all" against the advanced asset index, on a real database
 *
 * A bulk action on "Select all" finds its assets with a query of its own
 * (`buildAdvancedFilteredAssetIdsQuery`), which shares only the WHERE clause
 * with the query that lists them (`buildAdvancedAssetsQuery`). A WHERE that
 * reads a join one of them lacks fails in Postgres and nowhere else, so this
 * file runs both and compares what they return:
 *
 * - every custody filter, over individual assets with a holder, assets out on
 *   bookings and quantity pools with several holders;
 * - every filter the index offers, for every column and operator. The columns
 *   and operators come from the lists the filter picker reads, so a column
 *   added there is covered here without a new test.
 *
 * @see {@link file://./../../app/modules/asset/bulk-operations-helper.server.ts} `resolveAssetIdsForBulkOperation`
 * @see {@link file://./../../app/modules/asset/query.server.ts} `generateWhereClause`
 */

import type { AssetIndexSettings, CustomFieldType } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  COLUMNS_WITHOUT_FILTER,
  getUIFieldType,
} from "~/components/assets/assets-index/advanced-filters/helpers";
import { getOperatorsForFilter } from "~/components/assets/assets-index/advanced-filters/operator-selector";
import type {
  FilterFieldType,
  FilterOperator,
} from "~/components/assets/assets-index/advanced-filters/schema";
import { resolveAssetIdsForBulkOperation } from "~/modules/asset/bulk-operations-helper.server";
import type { BookableListScope } from "~/modules/asset/list-scope.server";
import { getAdvancedPaginatedAndFilterableAssets } from "~/modules/asset/service.server";
import {
  defaultFields,
  generateBarcodeColumns,
} from "~/modules/asset-index-settings/helpers";
import type { Column } from "~/modules/asset-index-settings/helpers";
import { ALL_SELECTED_KEY } from "~/utils/list";

import { disconnectTestDb, getTestDb } from "./client";
import { seedBooking, seedOrgWithPool } from "./fixtures";

/** One custom field column per type; the filters need no stored value. */
const customFieldColumns: Column[] = (
  [
    "TEXT",
    "MULTILINE_TEXT",
    "BOOLEAN",
    "DATE",
    "OPTION",
    "AMOUNT",
    "NUMBER",
  ] satisfies CustomFieldType[]
).map((cfType, index) => ({
  name: `cf_${cfType}`,
  visible: true,
  position: 100 + index,
  cfType,
}));

/** Every column the filter picker can offer. */
const filterableColumns: Column[] = [
  ...defaultFields,
  ...generateBarcodeColumns(),
  ...customFieldColumns,
].filter((column) => !COLUMNS_WITHOUT_FILTER.includes(column.name));

const settings = {
  mode: "ADVANCED",
  columns: filterableColumns,
} as unknown as AssetIndexSettings;

/** Ids of the committed fixture. */
let organizationId: string;
let ownerId: string;
/** A team member with no account. */
let noraId: string;
/** A team member with an account, and that account's user id. */
let omarId: string;
let omarUserId: string;
let ongoingBookingId: string;
let locationId: string;
/** Asset title by id, to read results as names. */
let titles: Map<string, string>;

/** The titles the advanced index lists for a filter URL, sorted. */
async function indexTitles(
  params: string,
  bookableScope: BookableListScope | null = null
): Promise<string[]> {
  const { assets } = await getAdvancedPaginatedAndFilterableAssets({
    request: new Request(`http://localhost:3000/assets?${params}`),
    organizationId,
    settings,
    filters: params,
    takeAll: true,
    bookableScope,
    honorArchivedView: true,
    lastAuditDateAccess: "available",
    custodySearchScope: "all",
  });
  return assets.map((asset) => asset.title).sort();
}

/** The titles "Select all" acts on for the same URL, sorted. */
async function selectAllTitles(
  params: string,
  bookableScope: BookableListScope | null = null
): Promise<string[]> {
  const ids = await resolveAssetIdsForBulkOperation({
    assetIds: [ALL_SELECTED_KEY],
    organizationId,
    currentSearchParams: params,
    settings,
    allowedTeamMemberIds: "all",
    lastAuditDateAccess: "available",
    bookableScope,
    custodySearchScope: "all",
    honorArchivedView: true,
  });
  return ids.map((id) => titles.get(id) ?? `unknown asset ${id}`).sort();
}

beforeAll(async () => {
  const db = getTestDb();

  // Batteries: a pool of 10 nobody holds, placed at one location.
  const seeded = await seedOrgWithPool(db, {
    total: 10,
    placements: [{ name: "Warehouse", quantity: 10 }],
  });
  ({ organizationId, userId: ownerId } = seeded);
  [locationId] = seeded.locationIds;
  await db.asset.update({
    where: { id: seeded.assetId, organizationId },
    data: { title: "Batteries pool" },
  });

  const omar = await db.user.create({
    data: { email: `omar-${organizationId}@example.com`, firstName: "Omar" },
    select: { id: true },
  });
  omarUserId = omar.id;
  const newTeamMember = async (name: string, userId?: string) =>
    (
      await db.teamMember.create({
        data: { name, organizationId, userId },
        select: { id: true },
      })
    ).id;
  noraId = await newTeamMember("Nora");
  omarId = await newTeamMember("Omar", omarUserId);

  const newAsset = async (
    title: string,
    data: {
      status?: "CHECKED_OUT" | "IN_CUSTODY";
      units?: number;
      minQuantity?: number;
      archivedAt?: Date;
      availableToBook?: boolean;
      heldBy?: { teamMemberId: string; quantity: number }[];
      tags?: string[];
    } = {}
  ) =>
    (
      await db.asset.create({
        data: {
          title,
          status: data.status,
          archivedAt: data.archivedAt,
          availableToBook: data.availableToBook,
          ...(data.units
            ? {
                type: "QUANTITY_TRACKED",
                quantity: data.units,
                minQuantity: data.minQuantity,
                consumptionType: "TWO_WAY",
              }
            : {}),
          custody: { create: data.heldBy },
          tags: {
            create: data.tags?.map((name) => ({
              name,
              userId: ownerId,
              organizationId,
            })),
          },
          userId: ownerId,
          organizationId,
        },
        select: { id: true },
      })
    ).id;

  await newAsset("Loose camera", { availableToBook: false });
  await newAsset("Held camera", {
    status: "IN_CUSTODY",
    heldBy: [{ teamMemberId: noraId, quantity: 1 }],
    tags: ["Studio", "Fragile"],
  });
  await newAsset("Handed camera", {
    status: "IN_CUSTODY",
    heldBy: [{ teamMemberId: omarId, quantity: 1 }],
  });
  const bookedOutId = await newAsset("Booked out camera", {
    status: "CHECKED_OUT",
  });
  const overdueId = await newAsset("Overdue camera", { status: "CHECKED_OUT" });
  const returnedId = await newAsset("Returned camera");
  const reservedId = await newAsset("Reserved camera");
  // 5 of 10 free, which is at the threshold: low on stock.
  await newAsset("Cables pool", {
    units: 10,
    minQuantity: 5,
    heldBy: [
      { teamMemberId: noraId, quantity: 2 },
      { teamMemberId: omarId, quantity: 3 },
    ],
    tags: ["Audio", "Spare"],
  });
  // 6 of 10 free, above the threshold.
  const tapeId = await newAsset("Tape pool", {
    units: 10,
    minQuantity: 5,
    status: "CHECKED_OUT",
  });
  await newAsset("Archived camera", {
    status: "IN_CUSTODY",
    heldBy: [{ teamMemberId: noraId, quantity: 1 }],
    archivedAt: new Date(),
  });

  const newBooking = async (
    status: "RESERVED" | "ONGOING" | "OVERDUE",
    custodian: { custodianTeamMemberId?: string; custodianUserId?: string },
    slices: { assetId: string; quantity: number; checkedOutQuantity?: number }[]
  ) => {
    const { bookingId } = await seedBooking(db, {
      organizationId,
      userId: ownerId,
      status,
      from: new Date("2026-01-10T09:00:00Z"),
      to: new Date("2026-01-20T17:00:00Z"),
      slices,
    });
    await db.booking.update({
      where: { id: bookingId, organizationId },
      data: custodian,
    });
    return bookingId;
  };
  // Out with Nora: the camera and 4 of the tape pool. Already back: Returned.
  ongoingBookingId = await newBooking(
    "ONGOING",
    { custodianTeamMemberId: noraId },
    [
      { assetId: bookedOutId, quantity: 1, checkedOutQuantity: 1 },
      { assetId: returnedId, quantity: 1, checkedOutQuantity: 1 },
      { assetId: tapeId, quantity: 4, checkedOutQuantity: 4 },
    ]
  );
  // The custodian is recorded on the user only, not on the team member.
  await newBooking("OVERDUE", { custodianUserId: omarUserId }, [
    { assetId: overdueId, quantity: 1, checkedOutQuantity: 1 },
  ]);
  await newBooking("RESERVED", { custodianTeamMemberId: noraId }, [
    { assetId: reservedId, quantity: 1 },
  ]);

  titles = new Map(
    (
      await db.asset.findMany({
        where: { organizationId },
        select: { id: true, title: true },
      })
    ).map((asset) => [asset.id, asset.title])
  );
});

afterAll(async () => {
  await disconnectTestDb();
});

/** With a person, or out on a booking. */
const IN_CUSTODY = [
  "Booked out camera",
  "Cables pool",
  "Handed camera",
  "Held camera",
  "Overdue camera",
  "Tape pool",
];
const WITHOUT_CUSTODY = [
  "Batteries pool",
  "Loose camera",
  "Reserved camera",
  "Returned camera",
];
const WITH_NORA = [
  "Booked out camera",
  "Cables pool",
  "Held camera",
  "Tape pool",
];
const WITH_OMAR = ["Cables pool", "Handed camera", "Overdue camera"];
const EVERY_ASSET = [...IN_CUSTODY, ...WITHOUT_CUSTODY];

describe("select all with a custody filter", () => {
  it.each<[string, () => string, string[]]>([
    ["is in custody", () => "is:in-custody", IN_CUSTODY],
    ["is without custody", () => "is:without-custody", WITHOUT_CUSTODY],
    ["is a team member", () => `is:${noraId}`, WITH_NORA],
    ["is a member with an account", () => `is:${omarId}`, WITH_OMAR],
    ["is not in custody", () => "isNot:in-custody", WITHOUT_CUSTODY],
    ["is not without custody", () => "isNot:without-custody", IN_CUSTODY],
    [
      "is not a team member",
      () => `isNot:${noraId}`,
      EVERY_ASSET.filter((title) => !WITH_NORA.includes(title)),
    ],
    ["contains any: in custody", () => "containsAny:in-custody", IN_CUSTODY],
    [
      "contains any: without custody",
      () => "containsAny:without-custody",
      WITHOUT_CUSTODY,
    ],
    [
      "contains any: two people",
      () => `containsAny:${noraId},${omarId}`,
      IN_CUSTODY,
    ],
    [
      "contains any: without custody or a person",
      () => `containsAny:without-custody,${omarId}`,
      [...WITHOUT_CUSTODY, ...WITH_OMAR],
    ],
    [
      "contains any: in custody or a person",
      () => `containsAny:in-custody,${omarId}`,
      IN_CUSTODY,
    ],
    [
      "contains any: in custody or without",
      () => "containsAny:in-custody,without-custody",
      EVERY_ASSET,
    ],
  ])("%s selects what the index lists", async (_name, filter, expected) => {
    const params = `custody=${filter()}`;
    const listed = await indexTitles(params);

    expect(listed).toEqual([...expected].sort());
    expect(await selectAllTitles(params)).toEqual(listed);
  });

  it("combines custody with a stock filter, the search and the list scope", async () => {
    const both = "custody=is:in-custody&available=gt:0";
    expect(await indexTitles(both)).toEqual(["Cables pool", "Tape pool"]);
    expect(await selectAllTitles(both)).toEqual(["Cables pool", "Tape pool"]);

    const searched = "custody=is:in-custody&s=camera";
    const cameras = IN_CUSTODY.filter((title) => title.endsWith("camera"));
    expect(await indexTitles(searched)).toEqual(cameras);
    expect(await selectAllTitles(searched)).toEqual(cameras);

    // Loose camera is not available for bookings, so a scoped list hides it.
    const scope = { holderUserId: omarUserId };
    const scoped = WITHOUT_CUSTODY.filter((title) => title !== "Loose camera");
    expect(await indexTitles("custody=is:without-custody", scope)).toEqual(
      scoped
    );
    expect(await selectAllTitles("custody=is:without-custody", scope)).toEqual(
      scoped
    );
  });

  it("selects the archived view the list shows", async () => {
    const params = "custody=is:in-custody&archived=archived";

    expect(await indexTitles(params)).toEqual(["Archived camera"]);
    expect(await selectAllTitles(params)).toEqual(["Archived camera"]);
  });
});

/**
 * Values to filter an option or list column by: its special values and one id
 * or enum value. A column missing here fails its test below.
 */
const optionValues: Record<string, () => string[]> = {
  status: () => ["AVAILABLE", "IN_CUSTODY", "OUT_OF_SERVICE"],
  stockStatus: () => ["LOW", "NO_THRESHOLD"],
  type: () => ["INDIVIDUAL", "QUANTITY_TRACKED"],
  category: () => ["uncategorized", "some-category"],
  tags: () => ["untagged", "some-tag"],
  location: () => ["in-location", "without-location", locationId],
  kit: () => ["in-kit", "without-kit", "some-kit"],
  custody: () => ["in-custody", "without-custody", noraId],
  upcomingBookings: () => ["has-booking", "without-booking", ongoingBookingId],
  assetModel: () => ["without-model", "some-model"],
  cf_OPTION: () => ["Red"],
};

/** The values to try for one column under one operator. */
function valuesFor(
  column: Column,
  type: string,
  operator: FilterOperator
): string[] {
  switch (type) {
    case "boolean":
      return ["true"];
    case "number":
    case "amount":
      return [operator === "between" ? "0,5" : "5"];
    case "date":
      if (operator === "isEmpty") return [""];
      return ["between", "inDates"].includes(operator)
        ? ["2026-01-01,2026-02-01"]
        : ["2026-01-01"];
    case "enum":
    case "array": {
      const values = optionValues[column.name];
      if (!values) {
        throw new Error(`Add filter values for "${column.name}" above.`);
      }
      // One by one, and all together for the operators that take a list.
      return operator.startsWith("contains") || operator === "excludeAny"
        ? [...values(), values().join(","), values().slice(1).join(",")]
        : values();
    }
    default:
      return ["a", "a,b"];
  }
}

describe("select all with any filter the index offers", () => {
  it.each(filterableColumns.map((column) => [column.name, column] as const))(
    "%s: every operator selects what the index lists",
    async (_name, column) => {
      const type = getUIFieldType({ column });
      const operators = getOperatorsForFilter({
        name: column.name,
        type: type as FilterFieldType,
        operator: "is",
        value: "",
      });
      expect(operators.length).toBeGreaterThan(0);

      for (const operator of operators) {
        for (const value of valuesFor(column, type, operator)) {
          const params = new URLSearchParams({
            [column.name]: `${operator}:${value}`,
          }).toString();

          expect(await selectAllTitles(params), params).toEqual(
            await indexTitles(params)
          );
        }
      }
    }
  );

  it("low stock toggle selects what the index lists", async () => {
    const lowOnStock = ["Cables pool"];

    expect(await indexTitles("lowStockOnly=true")).toEqual(lowOnStock);
    expect(await selectAllTitles("lowStockOnly=true")).toEqual(lowOnStock);
  });
});
