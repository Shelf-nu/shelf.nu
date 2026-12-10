import { BookingStatus } from "@prisma/client";
import type {
  SortingDirection,
  SortingOptions,
} from "~/components/list/filters/sort-by";
import type { ListItemData } from "~/components/list/list-item";
import {
  EXPIRED_BOOKINGS_FILTER,
  PENDING_APPROVAL_BOOKINGS_FILTER,
} from "~/modules/booking/constants";

/**
 * Resolves a list's sort from request input before it reaches Prisma.
 *
 * The column and direction come from the URL, so they are untrusted: a column
 * outside `allowed` would sort on anything the model has, and one Prisma does
 * not know fails the whole request. Keeps `orderBy` only when it is a key of
 * `allowed`, otherwise uses `fallback`, and sorts ascending only for an exact
 * `asc`.
 *
 * @param args.orderBy - The requested column, usually from `getParamsValues`
 * @param args.orderDirection - The requested direction
 * @param args.allowed - The columns this list sorts by, keyed by column name
 * @param args.fallback - The column to use when `orderBy` is not allowed
 * @returns A column from `allowed` and a direction Prisma accepts
 */
export function resolveListSort<TAllowed extends Record<string, unknown>>({
  orderBy,
  orderDirection,
  allowed,
  fallback,
}: {
  orderBy: string | null | undefined;
  orderDirection: string | null | undefined;
  allowed: TAllowed;
  fallback: keyof TAllowed & string;
}): { orderBy: keyof TAllowed & string; orderDirection: SortingDirection } {
  return {
    orderBy:
      orderBy && Object.prototype.hasOwnProperty.call(allowed, orderBy)
        ? orderBy
        : fallback,
    orderDirection: orderDirection === "asc" ? "asc" : "desc",
  };
}

export const getParamsValues = (searchParams: URLSearchParams) => ({
  page: Number(searchParams.get("page") || "1"),
  perPageParam: Number(searchParams.get("per_page") || 0),
  orderBy: (searchParams.get("orderBy") || "createdAt") as SortingOptions,
  orderDirection: (searchParams.get("orderDirection") ||
    "desc") as SortingDirection,
  search: searchParams.get("s") || null,
  categoriesIds: searchParams.getAll("category") || [],
  tagsIds: searchParams.getAll("tag") || [],
  bookingFrom: searchParams.get("bookingFrom")?.length
    ? new Date(searchParams.get("bookingFrom") as string)
    : null,
  bookingTo: searchParams.get("bookingTo")?.length
    ? new Date(searchParams.get("bookingTo") as string)
    : null,
  hideUnavailable: searchParams.get("hideUnavailable")?.length
    ? searchParams.get("hideUnavailable") == "true"
    : undefined,
  unhideAssetsBookigIds: searchParams.getAll("unhideAssetsBookigIds") || [],

  status: (() => {
    const raw = searchParams.get("status");
    if (!raw || raw === "ALL") return null;
    // "Expired" is the bookings list's derived option (RESERVED with the end
    // date passed), accepted beside the enum. See `EXPIRED_BOOKINGS_FILTER`.
    if (raw.toLowerCase() === EXPIRED_BOOKINGS_FILTER.toLowerCase()) {
      return EXPIRED_BOOKINGS_FILTER;
    }
    // "Pending approval" is the other derived option (RESERVED, not yet
    // approved). See `PENDING_APPROVAL_BOOKINGS_FILTER`.
    if (raw.toLowerCase() === PENDING_APPROVAL_BOOKINGS_FILTER.toLowerCase()) {
      return PENDING_APPROVAL_BOOKINGS_FILTER;
    }
    // Normalize to valid BookingStatus enum value (handles lowercase URLs)
    return (
      Object.values(BookingStatus).find(
        (s) => s.toLowerCase() === raw.toLowerCase()
      ) ?? null
    );
  })(),
  batch:
    searchParams.get("batch") === "ALL" // If the value is "ALL", we just remove the param
      ? null
      : (searchParams.get("batch") as string | null),
  locationIds: searchParams.getAll("location"),
  teamMemberIds: searchParams.getAll("teamMember") || [],
  tab: searchParams.get("tab") as "assets" | "kits",
  id: searchParams.getAll("id") || [],
  assetKitFilter: searchParams.get("assetKitFilter"),
  tags: searchParams.getAll("tag") || [],
});

export const ALL_SELECTED_KEY = "all-selected";

export function isSelectingAllItems(selectedItems: ListItemData[]) {
  return !!selectedItems.find((item) => item.id === ALL_SELECTED_KEY);
}
