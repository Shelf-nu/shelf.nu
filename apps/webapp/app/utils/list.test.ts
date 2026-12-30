/**
 * Tests for the list search-param reader.
 *
 * @see {@link file://./list.ts}
 */
import { BookingStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";
import {
  EXPIRED_BOOKINGS_FILTER,
  PENDING_APPROVAL_BOOKINGS_FILTER,
} from "~/modules/booking/constants";
import { getParamsValues, resolveListSort, resolveNamedListSort } from "./list";

describe("getParamsValues status", () => {
  it("reads a stored booking status in any case", () => {
    expect(getParamsValues(new URLSearchParams("status=ongoing")).status).toBe(
      BookingStatus.ONGOING
    );
  });

  it("reads the bookings list's Expired option", () => {
    expect(getParamsValues(new URLSearchParams("status=EXPIRED")).status).toBe(
      EXPIRED_BOOKINGS_FILTER
    );
    expect(getParamsValues(new URLSearchParams("status=expired")).status).toBe(
      EXPIRED_BOOKINGS_FILTER
    );
  });

  it("reads the bookings list's Pending approval option", () => {
    expect(
      getParamsValues(new URLSearchParams("status=PENDING_APPROVAL")).status
    ).toBe(PENDING_APPROVAL_BOOKINGS_FILTER);
    expect(
      getParamsValues(new URLSearchParams("status=pending_approval")).status
    ).toBe(PENDING_APPROVAL_BOOKINGS_FILTER);
  });

  it("reads nothing for ALL or an unknown value", () => {
    expect(
      getParamsValues(new URLSearchParams("status=ALL")).status
    ).toBeNull();
    expect(
      getParamsValues(new URLSearchParams("status=whatever")).status
    ).toBeNull();
  });
});

describe("resolveListSort", () => {
  const allowed = { name: "Name", createdAt: "Date created" } as const;

  it("keeps an allowed column and an exact direction", () => {
    expect(
      resolveListSort({
        orderBy: "name",
        orderDirection: "asc",
        allowed,
        fallback: "createdAt",
      })
    ).toEqual({ orderBy: "name", orderDirection: "asc" });
  });

  it("falls back for a column outside the list", () => {
    expect(
      resolveListSort({
        orderBy: "passwordHash",
        orderDirection: "asc",
        allowed,
        fallback: "createdAt",
      }).orderBy
    ).toBe("createdAt");
  });

  it("does not treat inherited object keys as columns", () => {
    for (const orderBy of ["__proto__", "constructor", "toString", "", null]) {
      expect(
        resolveListSort({
          orderBy,
          orderDirection: "desc",
          allowed,
          fallback: "createdAt",
        }).orderBy
      ).toBe("createdAt");
    }
  });

  it("sorts descending for anything but an exact asc", () => {
    for (const orderDirection of ["ASC", "desc;--", "", null, undefined]) {
      expect(
        resolveListSort({
          orderBy: "name",
          orderDirection,
          allowed,
          fallback: "createdAt",
        }).orderDirection
      ).toBe("desc");
    }
  });

  it("uses the resolved column's own direction for an invalid one", () => {
    const resolve = (orderBy: string, orderDirection: string | null) =>
      resolveListSort({
        orderBy,
        orderDirection,
        allowed,
        fallback: "name",
        fallbackDirection: { name: "asc", createdAt: "desc" },
      });

    for (const invalid of [null, "", "DESC", "desc;--"]) {
      expect(resolve("name", invalid).orderDirection).toBe("asc");
      expect(resolve("createdAt", invalid).orderDirection).toBe("desc");
    }
    // An unknown column resolves to `name`, and takes the direction of `name`.
    expect(resolve("passwordHash", null)).toEqual({
      orderBy: "name",
      orderDirection: "asc",
    });
    // A valid direction always wins.
    expect(resolve("name", "desc").orderDirection).toBe("desc");
    expect(resolve("createdAt", "asc").orderDirection).toBe("asc");
  });
});

describe("resolveNamedListSort", () => {
  it("sorts A to Z when nothing is requested", () => {
    expect(resolveNamedListSort({})).toEqual({
      orderBy: "name",
      orderDirection: "asc",
    });
  });

  it("starts the date sorts newest first", () => {
    expect(resolveNamedListSort({ orderBy: "createdAt" })).toEqual({
      orderBy: "createdAt",
      orderDirection: "desc",
    });
    expect(resolveNamedListSort({ orderBy: "updatedAt" })).toEqual({
      orderBy: "updatedAt",
      orderDirection: "desc",
    });
  });
});
