import { CustomFieldType, Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { locationDescendantsMock } from "@mocks/location-descendants";
import type { Filter } from "~/components/assets/assets-index/advanced-filters/schema";
import { ShelfError } from "~/utils/error";
import {
  MAX_FILTER_LIST_VALUES,
  MAX_FILTER_VALUES_PER_REQUEST,
} from "./filter-param";
import { parseFilters } from "./filter-parsing";
import {
  assetQueryFragment,
  LAST_AUDIT_DATE_SQL,
  assetQueryJoins,
  assetReturnFragment,
  buildAdvancedAssetsQuery,
  generateCustomFieldSelect,
  generateWhereClause,
  parseFiltersWithHierarchy,
  parseSortingOptions,
  POOL_AGGREGATE_JOIN,
  POOL_AVAILABLE_EXPR,
  POOL_STOCK_STATUS_EXPR,
} from "./query.server";
import type { Column } from "../asset-index-settings/helpers";

// why: mocking location descendants to avoid database queries during tests
vi.mock("~/modules/location/descendants.server", () => locationDescendantsMock);

const DEFAULT_FALLBACK_ORDER_BY =
  'ORDER BY "assetCreatedAt" DESC, "assetId" ASC';

describe("parseSortingOptions", () => {
  it("allows sorting by updatedAt", () => {
    const { orderByClause } = parseSortingOptions(["updatedAt:desc"]);

    // Explicit sorts carry a stable `"assetId" ASC` tiebreaker for deterministic
    // pagination across rows tied on the sort key.
    expect(orderByClause).toBe('ORDER BY "assetUpdatedAt" desc, "assetId" ASC');
  });

  // The inner clause feeds `ROW_NUMBER() OVER (ORDER BY ...)` in the
  // paginate-first rewrite: it must equal the full clause minus the leading
  // "ORDER BY " token, for both explicit and default sorts.
  it("exposes the inner order-by (no leading ORDER BY) for an explicit sort", () => {
    const { orderByClause, orderByInner } = parseSortingOptions([
      "updatedAt:desc",
    ]);
    expect(orderByInner).toBe('"assetUpdatedAt" desc, "assetId" ASC');
    expect(orderByClause).toBe(`ORDER BY ${orderByInner}`);
  });

  it("does not duplicate the assetId tiebreaker when the sort already uses id", () => {
    // `id` maps to the "assetId" column, so the tiebreaker must not be appended
    // again (otherwise ORDER BY would list "assetId" twice).
    const { orderByInner } = parseSortingOptions(["id:asc"]);
    expect(orderByInner).toBe('"assetId" asc');
    expect(orderByInner.match(/"assetId"/g)).toHaveLength(1);

    // Also deduped when id is a secondary sort term.
    const combo = parseSortingOptions(["name:asc", "id:desc"]).orderByInner;
    expect(combo.match(/"assetId"/g)).toHaveLength(1);
  });

  it("exposes the inner order-by for the default (no-sort) fallback", () => {
    const { orderByInner } = parseSortingOptions([]);
    expect(orderByInner).toBe('"assetCreatedAt" DESC, "assetId" ASC');
  });

  describe("direction validation", () => {
    it("normalizes uppercase DESC to desc", () => {
      const { orderByClause } = parseSortingOptions(["updatedAt:DESC"]);
      // Explicit sorts get a stable `"assetId" ASC` tiebreaker so paging is
      // deterministic across rows tied on the sort key.
      expect(orderByClause).toBe(
        'ORDER BY "assetUpdatedAt" desc, "assetId" ASC'
      );
    });

    it("normalizes mixed-case Desc to desc", () => {
      const { orderByClause } = parseSortingOptions(["updatedAt:Desc"]);
      expect(orderByClause).toBe(
        'ORDER BY "assetUpdatedAt" desc, "assetId" ASC'
      );
    });

    // Regression test for GHSA-69xv-wmgg-3qp3: SQL injection via direction.
    // Invalid directions must throw a 400 — the malicious SQL never reaches
    // the database and the user gets an explicit error instead of silently
    // sorting ascending.
    it("rejects SQL injection payloads in the direction", () => {
      expect(() =>
        parseSortingOptions(["updatedAt:asc; DROP TABLE Asset; --"])
      ).toThrow(ShelfError);
    });

    // Regression test using the exact PoC shape from the GHSA-69xv-wmgg-3qp3
    // report. The spec has one colon, so the entire "asc,(SELECT ...)"
    // string lands in `direction` and must be rejected.
    it("rejects the reporter's exact PoC subquery payload", () => {
      expect(() =>
        parseSortingOptions([
          "createdAt:asc,(SELECT CASE WHEN 1=2 THEN 1 ELSE 1/0 END)",
        ])
      ).toThrow(ShelfError);
    });

    it("throws on an unrecognized direction string", () => {
      expect(() => parseSortingOptions(["updatedAt:foobar"])).toThrow(
        ShelfError
      );
    });

    it("throws with HTTP 400 status on invalid direction", () => {
      try {
        parseSortingOptions(["updatedAt:nope"]);
        throw new Error("expected parseSortingOptions to throw");
      } catch (err) {
        expect(err).toBeInstanceOf(ShelfError);
        expect((err as ShelfError).status).toBe(400);
      }
    });

    it("defaults missing direction to asc", () => {
      const { orderByClause } = parseSortingOptions(["updatedAt"]);
      expect(orderByClause).toBe(
        'ORDER BY "assetUpdatedAt" asc, "assetId" ASC'
      );
    });

    it("defaults empty direction to asc", () => {
      const { orderByClause } = parseSortingOptions(["updatedAt:"]);
      expect(orderByClause).toBe(
        'ORDER BY "assetUpdatedAt" asc, "assetId" ASC'
      );
    });
  });

  describe("barcode field validation", () => {
    it("permits a known-good barcode column", () => {
      const { orderByClause } = parseSortingOptions(["barcode_Code128:asc"]);
      expect(orderByClause).toContain("barcode_Code128");
      expect(orderByClause).toContain("asc");
    });

    it("drops a barcode field whose suffix contains injection chars", () => {
      const { orderByClause } = parseSortingOptions([
        'barcode_Code128";DROP--:asc',
      ]);
      expect(orderByClause).toBe(DEFAULT_FALLBACK_ORDER_BY);
      expect(orderByClause).not.toContain("DROP");
    });

    it("drops a barcode field with empty suffix", () => {
      const { orderByClause } = parseSortingOptions(["barcode_:asc"]);
      expect(orderByClause).toBe(DEFAULT_FALLBACK_ORDER_BY);
    });

    it("drops a barcode field with whitespace in the suffix", () => {
      const { orderByClause } = parseSortingOptions(["barcode_Code 128:asc"]);
      expect(orderByClause).toBe(DEFAULT_FALLBACK_ORDER_BY);
    });
  });

  describe("custom field (cf_*) validation", () => {
    it("sorts by a simple custom field name", () => {
      const { orderByClause, customFieldSortings } = parseSortingOptions([
        "cf_Manufacturer:asc:TEXT",
      ]);
      expect(customFieldSortings).toEqual([
        {
          name: "Manufacturer",
          valueKey: "raw",
          alias: "cf_sort_0",
          fieldType: "TEXT",
        },
      ]);
      expect(orderByClause).toContain("cf_sort_0");
    });

    it.each([
      ["Weight (kg)", "NUMBER"],
      ["S/N", "TEXT"],
      ["Cost (USD)", "AMOUNT"],
      ["Kaufdatum", "DATE"],
      ["legit name", "TEXT"],
    ])(
      "sorts by the custom field %s whatever characters its name holds",
      (name, type) => {
        const { orderByClause, customFieldSortings } = parseSortingOptions([
          `cf_${name}:desc:${type}`,
        ]);
        expect(customFieldSortings).toHaveLength(1);
        // The name travels as data for the bound parameter, unchanged.
        expect(customFieldSortings[0].name).toBe(name);
        expect(customFieldSortings[0].alias).toBe("cf_sort_0");
        expect(orderByClause).not.toBe(DEFAULT_FALLBACK_ORDER_BY);
        expect(orderByClause).toContain("cf_sort_0");
        expect(orderByClause).not.toContain(name);
      }
    );

    it("keeps an injection attempt out of the SQL text", () => {
      const { orderByClause, customFieldSortings } = parseSortingOptions([
        "cf_x;DROP TABLE:asc:TEXT",
      ]);
      // Sorting on a field with that literal name is harmless: the name is
      // only ever a bound parameter, and the alias is fixed.
      expect(customFieldSortings[0]).toMatchObject({
        name: "x;DROP TABLE",
        alias: "cf_sort_0",
      });
      expect(orderByClause).not.toContain("DROP");
    });

    it.each([
      ["cf_Ratio: target:asc:NUMBER", "Ratio: target", "NUMBER"],
      ["cf_Ratio: target:desc", "Ratio: target", undefined],
      ["cf_a:b:c:asc:TEXT", "a:b:c", "TEXT"],
    ])(
      "keeps the colons of a custom field name in %s",
      (spec, name, fieldType) => {
        const { customFieldSortings } = parseSortingOptions([spec]);
        expect(customFieldSortings).toEqual([
          { name, valueKey: "raw", alias: "cf_sort_0", fieldType },
        ]);
      }
    );

    it("gives each custom field sort its own alias", () => {
      const { orderByClause, customFieldSortings } = parseSortingOptions([
        "cf_S/N:asc:TEXT",
        "name:asc",
        "cf_Weight (kg):desc:NUMBER",
      ]);
      expect(customFieldSortings.map((cf) => cf.alias)).toEqual([
        "cf_sort_0",
        "cf_sort_1",
      ]);
      expect(orderByClause.indexOf("cf_sort_0")).toBeLessThan(
        orderByClause.indexOf("cf_sort_1")
      );
    });

    it("skips a custom field sort with no name", () => {
      const { orderByClause, customFieldSortings } = parseSortingOptions([
        "cf_:asc:TEXT",
      ]);
      expect(customFieldSortings).toHaveLength(0);
      expect(orderByClause).toBe(DEFAULT_FALLBACK_ORDER_BY);
    });

    it("uses direct sort for DATE fields, empty values last", () => {
      const { orderByClause } = parseSortingOptions(["cf_x:asc:DATE"]);
      expect(orderByClause).toBe(
        'ORDER BY cf_sort_0 asc NULLS LAST, "assetId" ASC'
      );
    });

    it.each(["AMOUNT", "NUMBER"])(
      "sorts %s fields as numbers through a guarded cast",
      (type) => {
        const { orderByClause } = parseSortingOptions([`cf_x:desc:${type}`]);
        expect(orderByClause).toBe(
          `ORDER BY (CASE WHEN cf_sort_0 ~ '^\\s*[-+]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)\\s*$' THEN cf_sort_0::numeric END) desc NULLS LAST, "assetId" ASC`
        );
      }
    );

    it.each([
      ["name:asc:TEXT", "assetTitle"],
      ["cf_a:b:asc", "cf_sort_0"],
    ])("reads direction and type from the end of %s", (spec, column) => {
      const { orderByClause } = parseSortingOptions([spec]);
      expect(orderByClause).toContain(column);
    });

    it("keeps a trailing colon segment in the name when there is no type", () => {
      const { customFieldSortings } = parseSortingOptions(["cf_a:b:asc"]);
      expect(customFieldSortings[0]).toMatchObject({
        name: "a:b",
        fieldType: undefined,
      });
    });

    it("rejects an invalid direction after a custom field name", () => {
      expect(() => parseSortingOptions(["cf_x:bogus"])).toThrow(ShelfError);
    });

    it("falls through to natural sort for unknown fieldType", () => {
      const { orderByClause } = parseSortingOptions(["cf_x:asc:bogusType"]);
      expect(orderByClause).toContain(
        "LOWER(regexp_replace(NULLIF(cf_sort_0, '')"
      );
      expect(orderByClause).toContain("NULLIF(cf_sort_0, '') asc NULLS LAST");
    });
  });

  describe("mixed and edge cases", () => {
    it("emits valid terms while skipping invalid ones in the same array", () => {
      const { orderByClause, customFieldSortings } = parseSortingOptions([
        "updatedAt:desc",
        "barcode_x;DROP:asc",
        "name:asc",
      ]);
      expect(customFieldSortings).toHaveLength(0);
      expect(orderByClause).toContain('"assetUpdatedAt" desc');
      expect(orderByClause).toContain('"assetTitle"');
      expect(orderByClause).not.toContain("DROP");
    });

    it("falls back to default sort when every term is invalid", () => {
      const { orderByClause } = parseSortingOptions([
        "evil:asc",
        "alsoEvil:desc",
      ]);
      expect(orderByClause).toBe(DEFAULT_FALLBACK_ORDER_BY);
    });

    it("falls back to default sort for an empty input array", () => {
      const { orderByClause } = parseSortingOptions([]);
      expect(orderByClause).toBe(DEFAULT_FALLBACK_ORDER_BY);
    });

    it("uses sequential-id sort expression for sequentialId", () => {
      const { orderByClause } = parseSortingOptions(["sequentialId:asc"]);
      expect(orderByClause).toContain('"assetSequentialId"');
      expect(orderByClause).toContain("LPAD(SPLIT_PART");
    });

    it("sorts quantity as a plain number", () => {
      const { orderByInner } = parseSortingOptions(["quantity:desc"]);
      // A numeric column compare, so 10 sorts above 9.
      expect(orderByInner).toBe('"assetQuantity" desc, "assetId" ASC');
    });

    it.each(["asc", "desc"])(
      "sorts valuation %s by total value, individual assets' NULL quantity as 1, no value last",
      (direction) => {
        const { orderByInner } = parseSortingOptions([
          `valuation:${direction}`,
        ]);
        // Without the COALESCE, value × NULL is NULL and every individual
        // asset ties on the sort key.
        expect(orderByInner).toBe(
          `("assetValue" * COALESCE("assetQuantity", 1)) ${direction} NULLS LAST, "assetId" ASC`
        );
      }
    );

    it("sorts unit of measure with the natural text sort", () => {
      const { orderByInner } = parseSortingOptions(["unitOfMeasure:asc"]);
      expect(orderByInner).toContain(
        'LOWER(regexp_replace("assetUnitOfMeasure"'
      );
      expect(orderByInner).toContain('"assetUnitOfMeasure" asc');
      expect(orderByInner).toContain('"assetId" ASC');
    });

    it.each(["asc", "desc"])(
      "keeps assets without a unit last when sorting unit of measure %s",
      (direction) => {
        const { orderByInner } = parseSortingOptions([
          `unitOfMeasure:${direction}`,
        ]);
        // Individual assets have no unit; without NULLS LAST a descending
        // sort opens on pages of empty rows.
        expect(orderByInner).toContain(`)) ${direction} NULLS LAST`);
        expect(orderByInner).toContain(
          `"assetUnitOfMeasure" ${direction} NULLS LAST`
        );
      }
    );

    it("uses custody jsonb path for custody", () => {
      const { orderByClause } = parseSortingOptions(["custody:desc"]);
      // Regression (custody-sort no-op): the `custody` column is a jsonb
      // ARRAY (`Custody[]`) since the quantity-tracked multi-custodian
      // refactor, not a single object. `custody->>'name'` on an array
      // returns NULL for every row (asc == desc, only the id tiebreaker
      // orders), so we must index the first element: `custody->0->>'name'`.
      expect(orderByClause).toContain("custody->0->>'name'");
      // Guard against a regression back to the object-shaped key that
      // silently no-ops on the array.
      expect(orderByClause).not.toContain("custody->>'name'");
      expect(orderByClause).toContain("desc");
    });

    // Regression test: `in` walks the prototype chain, so without
    // Object.hasOwn() field names like "toString" or "constructor" would
    // resolve to inherited methods and produce broken SQL. Must fall through
    // to the unknown-field branch instead.
    it("does not match inherited Object.prototype keys via 'in'", () => {
      const inheritedKeys = [
        "toString",
        "constructor",
        "hasOwnProperty",
        "valueOf",
      ];
      for (const key of inheritedKeys) {
        const { orderByClause } = parseSortingOptions([`${key}:asc`]);
        expect(orderByClause).toBe(DEFAULT_FALLBACK_ORDER_BY);
      }
    });
  });
});

describe("generateCustomFieldSelect", () => {
  it("returns Prisma.empty for an empty input", () => {
    const result = generateCustomFieldSelect([]);
    // Prisma.empty has no strings/values to interpolate
    expect(result.strings.join("")).toBe("");
  });

  it("emits a SELECT subquery for a safe alias", () => {
    const result = generateCustomFieldSelect([
      { name: "Manufacturer", valueKey: "raw", alias: "cf_sort_0" },
    ]);
    expect(result.strings.join("?")).toContain("AS ");
    expect(result.strings.join("?")).toContain("cf_sort_0");
  });

  it("selects under the alias the ORDER BY sorts on, with the name bound", () => {
    const { orderByClause, customFieldSortings } = parseSortingOptions([
      "cf_Weight (kg):desc:NUMBER",
    ]);
    const result = generateCustomFieldSelect(customFieldSortings);
    const sqlText = result.strings.join("?");

    expect(sqlText).toContain("AS cf_sort_0");
    expect(orderByClause).toContain("cf_sort_0");
    expect(sqlText).not.toContain("Weight (kg)");
    expect(result.values).toContain("Weight (kg)");
  });

  it("reads values only from custom fields that are not deleted", () => {
    const result = generateCustomFieldSelect([
      { name: "S/N", valueKey: "raw", alias: "cf_sort_0" },
    ]);
    expect(result.strings.join("?")).toContain('cf."deletedAt" IS NULL');
  });

  // Defense-in-depth: even though parseSortingOptions already validates
  // aliases, generateCustomFieldSelect must not trust its input. A future
  // refactor or alternate caller must not be able to inject SQL via cf.alias.
  it("throws ShelfError when an alias contains unsafe characters", () => {
    expect(() =>
      generateCustomFieldSelect([
        { name: "x", valueKey: "raw", alias: "cf_x; DROP--" },
      ])
    ).toThrow(ShelfError);
  });

  it("throws ShelfError when an alias is empty", () => {
    expect(() =>
      generateCustomFieldSelect([{ name: "x", valueKey: "raw", alias: "" }])
    ).toThrow(ShelfError);
  });
});

/**
 * Helper to extract SQL string from Prisma.Sql object for testing
 * Joins the strings array to get a readable representation
 */
function getSqlString(sql: ReturnType<typeof generateWhereClause>): string {
  return sql.strings.join("?");
}

/** A search by a viewer who may see everyone's custody. */
function seeAllSearch(text: string) {
  return { text, custodySearchScope: "all" as const };
}

describe("generateWhereClause - search fail-closed", () => {
  const orgId = "org-1";

  it("matches nothing for typed input that yields zero terms", () => {
    // why: `?s=%20` arrives untrimmed as " " — truthy but zero terms. The
    // advanced path must fail closed like getAssets does in simple mode,
    // or the same search box answers differently per index mode.
    const result = generateWhereClause(orgId, seeAllSearch("   "), []);
    expect(getSqlString(result)).toContain("AND FALSE");
  });

  it("does not fail closed for a genuinely empty search", () => {
    const result = generateWhereClause(orgId, null, []);
    expect(getSqlString(result)).not.toContain("AND FALSE");
  });

  it("builds search conditions for real terms", () => {
    const result = generateWhereClause(orgId, seeAllSearch("tripod"), []);
    const sql = getSqlString(result);
    expect(sql).toContain("ILIKE");
    expect(sql).not.toContain("AND FALSE");
  });
});

describe("generateWhereClause - enum filter values", () => {
  const columns = [
    { name: "status" as const, visible: true, position: 0 },
    { name: "type" as const, visible: true, position: 1 },
  ];

  /** Runs the builder and returns what it threw, or null. */
  function thrownBy(query: string): ShelfError | null {
    try {
      generateWhereClause("org-1", null, parseFilters(query, columns));
      return null;
    } catch (error) {
      return error as ShelfError;
    }
  }

  it("answers an unknown status with a 400 naming the valid ones", () => {
    const error = thrownBy("status=is:ARCHIVED");
    expect(error).toBeInstanceOf(ShelfError);
    expect(error?.status).toBe(400);
    expect(error?.shouldBeCaptured).toBe(false);
    expect(error?.message).toContain('Unknown status "ARCHIVED"');
    expect(error?.message).toContain("AVAILABLE, IN_CUSTODY, CHECKED_OUT");
    expect(error?.message).toContain("archived=archived");
  });

  it.each(["status=isNot:LOST", "status=containsAny:AVAILABLE,LOST"])(
    "rejects an unknown value in %s",
    (query) => {
      const error = thrownBy(query);
      expect(error?.status).toBe(400);
      expect(error?.message).toContain('"LOST"');
      expect(error?.message).not.toContain("archived=archived");
    }
  );

  it.each(["type=is:KIT", "type=isNot:KIT"])(
    "answers an unknown asset type in %s with a 400",
    (query) => {
      const error = thrownBy(query);
      expect(error?.status).toBe(400);
      expect(error?.message).toContain("INDIVIDUAL, QUANTITY_TRACKED");
    }
  );

  it("quotes each unknown value on its own", () => {
    const error = thrownBy("status=containsAny:LOST,FOO");
    expect(error?.message).toContain('Unknown status "LOST", "FOO".');
  });

  it("ignores empty items in a status list", () => {
    const result = generateWhereClause(
      "org-1",
      null,
      parseFilters("status=containsAny:AVAILABLE,", columns)
    );
    expect(result.values).toContain("AVAILABLE");
    expect(result.values).not.toContain("");
  });

  it("still casts known values in the SQL", () => {
    const result = generateWhereClause(
      "org-1",
      null,
      parseFilters(
        "status=containsAny:AVAILABLE, IN_CUSTODY&type=is:INDIVIDUAL",
        columns
      )
    );
    expect(getSqlString(result)).toContain('::public."AssetStatus"[]');
    expect(getSqlString(result)).toContain('::public."AssetType"');
    expect(result.values).toEqual(
      expect.arrayContaining(["AVAILABLE", "IN_CUSTODY", "INDIVIDUAL"])
    );
  });
});

describe("generateWhereClause - status filter under the display rule", () => {
  const columns = [
    { name: "status" as const, visible: true, position: 0 },
    { name: "type" as const, visible: true, position: 1 },
  ];

  /** The where clause for an advanced filter URL. */
  function whereFor(query: string) {
    return generateWhereClause("org-1", null, parseFilters(query, columns));
  }

  it("matches every out-of-service asset for OUT_OF_SERVICE, never casting it to AssetStatus", () => {
    // why: once OUT_OF_SERVICE is an accepted value, reaching the
    // `::"AssetStatus"` cast would make Postgres fail the whole query.
    const result = whereFor("status=is:OUT_OF_SERVICE");
    const sql = getSqlString(result);

    expect(sql).toContain('AND a."outOfServiceAt" IS NOT NULL');
    expect(sql).not.toContain("a.status");
    expect(result.values).not.toContain("OUT_OF_SERVICE");
  });

  it("leaves out-of-service assets out of Available", () => {
    const result = whereFor("status=is:AVAILABLE");

    expect(getSqlString(result)).toContain(
      'AND (a.status = ?::public."AssetStatus" AND a."outOfServiceAt" IS NULL)'
    );
    expect(result.values).toContain("AVAILABLE");
  });

  it("reads 'is not Available' as held or out of service", () => {
    expect(getSqlString(whereFor("status=isNot:AVAILABLE"))).toContain(
      'AND (a.status != ?::public."AssetStatus" OR a."outOfServiceAt" IS NOT NULL)'
    );
  });

  it("reads 'is not Out of service' as in service, whatever the status", () => {
    const sql = getSqlString(whereFor("status=isNot:OUT_OF_SERVICE"));

    expect(sql).toContain('AND a."outOfServiceAt" IS NULL');
    expect(sql).not.toContain("a.status");
  });

  it("keeps a held status an equality that includes out-of-service assets", () => {
    const sql = getSqlString(whereFor("status=is:IN_CUSTODY"));

    expect(sql).toContain('AND a.status = ?::public."AssetStatus"');
    expect(sql).not.toContain("outOfServiceAt");
  });

  it("ORs a held status with Out of service in a list, casting only the held one", () => {
    const result = whereFor("status=containsAny:IN_CUSTODY,OUT_OF_SERVICE");

    expect(getSqlString(result)).toContain(
      'AND (a.status = ANY(ARRAY[?]::public."AssetStatus"[]) OR a."outOfServiceAt" IS NOT NULL)'
    );
    expect(result.values).toContain("IN_CUSTODY");
    expect(result.values).not.toContain("OUT_OF_SERVICE");
  });

  it("ORs Available's own predicate with the held statuses in a list", () => {
    const result = whereFor("status=containsAny:AVAILABLE,CHECKED_OUT");

    expect(getSqlString(result)).toContain(
      'AND (a.status = ANY(ARRAY[?]::public."AssetStatus"[]) OR (a.status = ?::public."AssetStatus" AND a."outOfServiceAt" IS NULL))'
    );
    expect(result.values).toEqual(
      expect.arrayContaining(["CHECKED_OUT", "AVAILABLE"])
    );
  });

  it("keeps a list of held statuses one array comparison", () => {
    const sql = getSqlString(
      whereFor("status=containsAny:IN_CUSTODY,CHECKED_OUT")
    );

    expect(sql).toContain(
      'AND a.status = ANY(ARRAY[?, ?]::public."AssetStatus"[])'
    );
    expect(sql).not.toContain("outOfServiceAt");
  });

  it("composes Out of service with another filter", () => {
    const sql = getSqlString(
      whereFor("status=is:OUT_OF_SERVICE&type=is:INDIVIDUAL")
    );

    expect(sql).toContain('AND a."outOfServiceAt" IS NOT NULL');
    expect(sql).toContain('::public."AssetType"');
  });

  it("still answers an unknown status with a 400 naming Out of service", () => {
    let thrown: unknown = null;
    try {
      whereFor("status=is:BROKEN");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ShelfError);
    expect((thrown as ShelfError).status).toBe(400);
    expect((thrown as ShelfError).message).toContain(
      "AVAILABLE, IN_CUSTODY, CHECKED_OUT, OUT_OF_SERVICE"
    );
  });
});

/** The unit of measure as the advanced index shows it. */
const VISIBLE_UNIT = `CASE WHEN a."type" = 'QUANTITY_TRACKED' THEN a."unitOfMeasure" ELSE NULL END`;

describe("generateWhereClause - quantity and unit of measure filters", () => {
  const columns = [
    { name: "quantity" as const, visible: true, position: 0 },
    { name: "unitOfMeasure" as const, visible: true, position: 1 },
  ];

  it("filters quantity as a number", () => {
    const filters = parseFilters("quantity=gt:9", columns);
    expect(filters[0]).toMatchObject({ name: "quantity", type: "number" });

    const result = generateWhereClause("org-1", null, filters);
    expect(getSqlString(result)).toContain('a."quantity"::float > ?');
    expect(result.values).toContain(9);
  });

  it("filters unit of measure as text", () => {
    const filters = parseFilters("unitOfMeasure=contains:pc", columns);
    expect(filters[0]).toMatchObject({ name: "unitOfMeasure", type: "string" });

    const result = generateWhereClause("org-1", null, filters);
    // Only quantity-tracked assets have a unit on the index, so an individual
    // asset with a stored unit never matches a unit filter.
    expect(getSqlString(result)).toContain(`${VISIBLE_UNIT} ILIKE ?`);
    expect(result.values).toContain("%pc%");
  });

  it("keeps assets without a unit when filtering unit of measure 'is not'", () => {
    const filters = parseFilters("unitOfMeasure=isNot:kg", columns);

    const result = generateWhereClause("org-1", null, filters);
    // `!=` never matches NULL, which would hide every asset without a unit.
    expect(getSqlString(result)).toContain(
      `${VISIBLE_UNIT} IS DISTINCT FROM ?`
    );
    expect(result.values).toContain("kg");
  });
});

describe("generateWhereClause - search routes through the org-scoped UNION", () => {
  const orgId = "org_1";

  it("routes a search term through the org-scoped UNION (a.id IN (...))", () => {
    const sql = getSqlString(
      generateWhereClause(orgId, seeAllSearch("widget"), [])
    );
    // search now narrows by matching-id set, not an inline multi-table OR
    expect(sql).toContain('a."id" IN (');
    expect(sql).toContain("UNION");
    // org-scoped inside the union
    expect(sql).toContain('"organizationId"');
    // the old top-level category/location ILIKE against the outer row is gone
    expect(sql).not.toContain("c.name ILIKE");
    expect(sql).not.toContain("l.name ILIKE");
  });

  it("matches custodian names only on the viewer's own custody when they may not see all custody", () => {
    const result = generateWhereClause(
      orgId,
      { text: "alice", custodySearchScope: { userId: "viewer-1" } },
      []
    );
    expect(getSqlString(result)).toContain('AND tm."userId" = ?');
    expect(result.values).toContain("viewer-1");
  });

  it("matches every custodian's name for a viewer who sees all custody", () => {
    const result = generateWhereClause(orgId, seeAllSearch("alice"), []);
    expect(getSqlString(result)).not.toContain('tm."userId" = ?');
    expect(result.values).not.toContain("viewer-1");
  });
});

describe("generateWhereClause - special filter values", () => {
  const orgId = "test-org-id";

  describe("custody filter with special values", () => {
    it("handles 'in-custody' with is operator (includes active bookings)", () => {
      const filter: Filter = {
        name: "custody",
        type: "enum",
        operator: "is",
        value: "in-custody",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      // Should check both direct custody AND active bookings
      // Only counts booking custody when asset is CHECKED_OUT
      expect(sql).toContain("jsonb_array_length(custody_agg.custody) > 0");
      expect(sql).toContain("a.status = 'CHECKED_OUT' AND EXISTS");
      expect(sql).toContain("Booking");
      expect(sql).toContain("ONGOING");
    });

    it("handles 'in-custody' with isNot operator (excludes both direct and booking custody)", () => {
      const filter: Filter = {
        name: "custody",
        type: "enum",
        operator: "isNot",
        value: "in-custody",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      // Should exclude both direct custody AND active bookings
      // Only counts booking custody when asset is CHECKED_OUT
      expect(sql).toContain("jsonb_array_length(custody_agg.custody) = 0");
      expect(sql).toContain("a.status = 'CHECKED_OUT' AND EXISTS");
      expect(sql).toContain("Booking");
    });

    it("handles 'without-custody' with is operator (excludes active bookings too)", () => {
      const filter: Filter = {
        name: "custody",
        type: "enum",
        operator: "is",
        value: "without-custody",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      // Should exclude both direct custody AND active bookings
      // Only counts booking custody when asset is CHECKED_OUT
      expect(sql).toContain("jsonb_array_length(custody_agg.custody) = 0");
      expect(sql).toContain("a.status = 'CHECKED_OUT' AND EXISTS");
      expect(sql).toContain("Booking");
    });

    it("handles containsAny with only 'in-custody' (includes active bookings)", () => {
      const filter: Filter = {
        name: "custody",
        type: "enum",
        operator: "containsAny",
        value: "in-custody",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      // Should check both direct custody AND active bookings
      // Only counts booking custody when asset is CHECKED_OUT
      expect(sql).toContain("jsonb_array_length(custody_agg.custody) > 0");
      expect(sql).toContain("a.status = 'CHECKED_OUT' AND EXISTS");
      expect(sql).toContain("Booking");
    });

    it("handles containsAny with 'in-custody' + specific IDs (subsumes to in-custody)", () => {
      const filter: Filter = {
        name: "custody",
        type: "enum",
        operator: "containsAny",
        value: "in-custody,specific-team-member-id",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      // "in-custody" subsumes specific IDs - checks for any custody (direct or booking)
      expect(sql).toContain("jsonb_array_length(custody_agg.custody) > 0");
      expect(sql).toContain("a.status = 'CHECKED_OUT' AND EXISTS");
      expect(sql).toContain("Booking");
      // Should NOT contain specific ID matching since in-custody covers all
      expect(sql).not.toContain("specific-team-member-id");
    });

    it("handles containsAny with both 'in-custody' and 'without-custody' (matches all)", () => {
      const filter: Filter = {
        name: "custody",
        type: "enum",
        operator: "containsAny",
        value: "in-custody,without-custody",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      // Should not add any custody-specific conditions (matches everything)
      expect(sql).not.toContain("jsonb_array_length(custody_agg.custody) = 0");
      expect(sql).not.toContain("jsonb_array_length(custody_agg.custody) > 0");
    });

    it("handles containsAny with 'without-custody' + specific IDs (OR logic)", () => {
      const filter: Filter = {
        name: "custody",
        type: "enum",
        operator: "containsAny",
        value: "without-custody,specific-team-member-id",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      // Should include both conditions: no custody OR specific custodian
      expect(sql).toContain("jsonb_array_length(custody_agg.custody) = 0");
      expect(sql).toContain("Custody");
    });
  });

  describe("location filter with special values", () => {
    it("handles 'in-location' with is operator", () => {
      const filter: Filter = {
        name: "location",
        type: "enum",
        operator: "is",
        value: "in-location",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      // An asset has a location iff at least one AssetLocation pivot row exists.
      expect(sql).toContain(
        'EXISTS (SELECT 1 FROM public."AssetLocation" al WHERE al."assetId" = a.id)'
      );
    });

    it("handles 'in-location' with isNot operator (inverts to no location)", () => {
      const filter: Filter = {
        name: "location",
        type: "enum",
        operator: "isNot",
        value: "in-location",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      expect(sql).toContain(
        'NOT EXISTS (SELECT 1 FROM public."AssetLocation" al WHERE al."assetId" = a.id)'
      );
    });

    it("handles 'without-location' with is operator", () => {
      const filter: Filter = {
        name: "location",
        type: "enum",
        operator: "is",
        value: "without-location",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      expect(sql).toContain(
        'NOT EXISTS (SELECT 1 FROM public."AssetLocation" al WHERE al."assetId" = a.id)'
      );
    });

    it("handles containsAny with only 'in-location'", () => {
      const filter: Filter = {
        name: "location",
        type: "enum",
        operator: "containsAny",
        value: "in-location",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      expect(sql).toContain(
        'EXISTS (SELECT 1 FROM public."AssetLocation" al WHERE al."assetId" = a.id)'
      );
    });

    it("handles containsAny with both 'in-location' and 'without-location' (matches all)", () => {
      const filter: Filter = {
        name: "location",
        type: "enum",
        operator: "containsAny",
        value: "in-location,without-location",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      // Should not add any location-specific conditions
      expect(sql).not.toContain('"AssetLocation"');
    });

    it("handles containsAny with 'without-location' + specific IDs (OR logic)", () => {
      const filter: Filter = {
        name: "location",
        type: "enum",
        operator: "containsAny",
        value: "without-location,specific-location-id",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      // Should include both branches: no AssetLocation row OR a row for the
      // specific location id.
      expect(sql).toContain(
        'NOT EXISTS (SELECT 1 FROM public."AssetLocation" al WHERE al."assetId" = a.id)'
      );
      expect(sql).toContain('"AssetLocation"');
      expect(sql).toContain('al."locationId" = ANY');
    });

    // why: regression test for SHELF-WEBAPP-1MY — a `withinHierarchy` location
    // filter pointing at a deleted/stale location expands to a `containsAny`
    // filter with an empty array of descendant ids. The builder must not call
    // `Prisma.join([])` (which throws) and should match no assets instead of
    // crashing the entire /assets index with a 500.
    it("handles containsAny with an empty array (expanded withinHierarchy to no descendants)", () => {
      const filter: Filter = {
        name: "location",
        type: "enum",
        operator: "containsAny",
        value: [],
      };

      expect(() => generateWhereClause(orgId, null, [filter])).not.toThrow();

      const sql = getSqlString(generateWhereClause(orgId, null, [filter]));
      // An empty location set matches no assets.
      expect(sql).toContain("1=0");
    });

    it("binds a location's whole sub-tree as one array, however many locations it holds", () => {
      // A `withinHierarchy` filter expands to every descendant id. One bound
      // array keeps the statement the same size for a tree of any depth.
      const descendantIds = Array.from(
        { length: 2000 },
        (_, index) => `loc-${index}`
      );
      const filter: Filter = {
        name: "location",
        type: "enum",
        operator: "containsAny",
        value: descendantIds,
      };

      const result = generateWhereClause(orgId, null, [filter]);

      expect(result.values).toContainEqual(descendantIds);
      expect(result.values.length).toBeLessThan(10);
    });

    it("handles containsAny with an empty string (no location ids) without throwing", () => {
      const filter: Filter = {
        name: "location",
        type: "enum",
        operator: "containsAny",
        value: "",
      };

      expect(() => generateWhereClause(orgId, null, [filter])).not.toThrow();

      const sql = getSqlString(generateWhereClause(orgId, null, [filter]));
      expect(sql).toContain("1=0");
    });
  });

  describe("kit filter with special values", () => {
    it("handles 'in-kit' with is operator", () => {
      const filter: Filter = {
        name: "kit",
        type: "enum",
        operator: "is",
        value: "in-kit",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      expect(sql).toContain('EXISTS (SELECT 1 FROM public."AssetKit" ak');
      expect(sql).toContain('ak."assetId" = a.id');
      expect(sql).not.toContain("NOT EXISTS");
    });

    it("handles 'in-kit' with isNot operator (inverts to not in kit)", () => {
      const filter: Filter = {
        name: "kit",
        type: "enum",
        operator: "isNot",
        value: "in-kit",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      expect(sql).toContain('NOT EXISTS (SELECT 1 FROM public."AssetKit" ak');
      expect(sql).toContain('ak."assetId" = a.id');
    });

    it("handles 'without-kit' with is operator", () => {
      const filter: Filter = {
        name: "kit",
        type: "enum",
        operator: "is",
        value: "without-kit",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      expect(sql).toContain('NOT EXISTS (SELECT 1 FROM public."AssetKit" ak');
      expect(sql).toContain('ak."assetId" = a.id');
    });

    it("handles containsAny with only 'in-kit'", () => {
      const filter: Filter = {
        name: "kit",
        type: "enum",
        operator: "containsAny",
        value: "in-kit",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      expect(sql).toContain('EXISTS (SELECT 1 FROM public."AssetKit" ak');
      expect(sql).toContain('ak."assetId" = a.id');
      expect(sql).not.toContain("NOT EXISTS");
    });

    it("handles containsAny with both 'in-kit' and 'without-kit' (matches all)", () => {
      const filter: Filter = {
        name: "kit",
        type: "enum",
        operator: "containsAny",
        value: "in-kit,without-kit",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      // Should not add any kit-specific conditions
      expect(sql).not.toContain('"AssetKit"');
    });

    it("handles containsAny with 'without-kit' + specific IDs (OR logic)", () => {
      const filter: Filter = {
        name: "kit",
        type: "enum",
        operator: "containsAny",
        value: "without-kit,specific-kit-id",
      };

      const result = generateWhereClause(orgId, null, [filter]);
      const sql = getSqlString(result);

      expect(sql).toContain('NOT EXISTS (SELECT 1 FROM public."AssetKit" ak');
      expect(sql).toContain('ak."kitId" = ANY');
    });
  });

  // why: regression coverage for SHELF-WEBAPP-1MY and its sibling branches. A
  // `containsAny` filter whose id list resolves to empty (e.g. a stale
  // `withinHierarchy` expansion, or an empty submitted value) must never call
  // `Prisma.join([])` (which throws and 500s the /assets index). Every such
  // branch should instead emit a no-match clause (`1=0`).
  describe("containsAny with an empty id set is non-fatal (matches nothing)", () => {
    const cases: { name: Filter["name"] }[] = [
      { name: "location" },
      { name: "category" },
      { name: "kit" },
      { name: "custody" },
      { name: "upcomingBookings" },
    ];

    for (const { name } of cases) {
      it(`handles empty containsAny for "${name}" without throwing`, () => {
        const filter = {
          name,
          type: "enum",
          operator: "containsAny",
          value: [] as string[],
        } as Filter;

        expect(() => generateWhereClause(orgId, null, [filter])).not.toThrow();
        expect(
          getSqlString(generateWhereClause(orgId, null, [filter]))
        ).toContain("1=0");
      });
    }
  });
});

/**
 * Custom-field OPTION values are free text: an option can legitimately contain a
 * double quote, a backslash or a comma. Binding them as parameters is the only
 * way to get them to Postgres intact — a hand-assembled `{"a","b"}` literal
 * cannot survive a value that contains the literal's own delimiters.
 */
describe("generateWhereClause - custom-field OPTION containsAny quoting", () => {
  const orgId = "org-1";

  /** Builds a containsAny OPTION filter over the given comma-joined values. */
  function optionFilter(value: string) {
    return {
      name: "cf_Size",
      type: "customField",
      fieldType: "OPTION",
      operator: "containsAny",
      value,
    } as Filter;
  }

  it("binds an option value containing a double quote as a parameter", () => {
    const result = generateWhereClause(orgId, null, [
      optionFilter('12" monitor,plain'),
    ]);

    expect(result.values).toContain('12" monitor');
    expect(result.values).toContain("plain");
  });

  it("does not assemble a Postgres array literal from the values", () => {
    const result = generateWhereClause(orgId, null, [
      optionFilter('12" monitor,plain'),
    ]);

    // The literal the old build produced. Postgres rejects it: the quote inside
    // the value closes the element early.
    expect(result.values).not.toContain('{"12" monitor","plain"}');
  });

  it("keeps a backslash in an option value intact", () => {
    const result = generateWhereClause(orgId, null, [
      optionFilter("back\\slash"),
    ]);

    expect(result.values).toContain("back\\slash");
  });

  it("still matches a plain single option", () => {
    const result = generateWhereClause(orgId, null, [optionFilter("Large")]);

    expect(result.values).toContain("Large");
    expect(getSqlString(result)).toContain("ANY(ARRAY[");
  });

  /**
   * An empty list has to stay valid SQL that matches nothing. A bare `ARRAY[]`
   * is a Postgres syntax error — the element type is not inferable — so the
   * cast is load-bearing, not decoration.
   */
  it("emits a typed empty array when there are no values to match", () => {
    const filter = {
      name: "cf_Size",
      type: "customField",
      fieldType: "OPTION",
      operator: "containsAny",
      value: [],
    } as unknown as Filter;

    const sql = getSqlString(generateWhereClause(orgId, null, [filter]));

    expect(sql).toContain("ANY(ARRAY[]::text[])");
  });
});

describe("generateWhereClause - built-in date filter timezone", () => {
  const orgId = "test-org-id";

  /**
   * Built-in date columns (createdAt, updatedAt, …) are Prisma-default
   * `DateTime` → Postgres `timestamp` WITHOUT time zone, storing the UTC instant
   * as a bare wall clock. To truncate to the calendar day the row DISPLAYS in
   * for a non-UTC user, the column is converted in TWO steps —
   * `AT TIME ZONE 'UTC'` (reinterpret the wall clock as a UTC instant) then
   * `AT TIME ZONE ${tz}` (to the user's wall clock) — before `::date`.
   *
   * A single `AT TIME ZONE ${tz}` is the bug this guards: it ASSUMES the stored
   * value is already in the user's zone, mis-shifting by the offset. Verified
   * against Postgres: an asset at `2026-07-20 23:00Z` (shows as Jul 21 in Tokyo)
   * truncates to Jul 20 under the single cast, Jul 21 under the double cast.
   *
   * The user tz is bound as a SQL parameter (`AT TIME ZONE $n`), so it surfaces
   * in `values`; the leading `'UTC'` is a fixed literal in the SQL text.
   */
  it("converts UTC→user-tz (double AT TIME ZONE) before truncating to a date", () => {
    const filter: Filter = {
      name: "createdAt",
      type: "date",
      operator: "is",
      value: "2026-07-20",
    };

    const result = generateWhereClause(
      orgId,
      null,
      [filter],
      undefined,
      null,
      "Asia/Tokyo"
    );

    // The two-step conversion — a single `AT TIME ZONE` would be the off-by-one
    // bug. The literal 'UTC' lives in the SQL text; the user tz is bound.
    expect(getSqlString(result)).toContain("AT TIME ZONE 'UTC' AT TIME ZONE");
    expect(result.values).toContain("Asia/Tokyo");
  });

  it("defaults the built-in date filter timezone to UTC when unspecified", () => {
    const filter: Filter = {
      name: "createdAt",
      type: "date",
      operator: "is",
      value: "2026-07-20",
    };

    const result = generateWhereClause(orgId, null, [filter]);

    expect(getSqlString(result)).toContain("AT TIME ZONE 'UTC' AT TIME ZONE");
    // The (defaulted) user tz is bound as a parameter.
    expect(result.values).toContain("UTC");
  });

  /**
   * Custom-field DATE values are stored date-only (no timezone), so their
   * filter must NOT be wrapped in AT TIME ZONE — doing so would be a no-op at
   * best and a cast error at worst. Regression guard for the deliberate carve-out.
   */
  it("does NOT apply AT TIME ZONE to a custom-field DATE filter", () => {
    const filter = {
      name: "cf_PurchaseDate",
      type: "customField",
      fieldType: "DATE",
      operator: "is",
      value: "2026-07-20",
    } as Filter;

    const result = generateWhereClause(
      orgId,
      null,
      [filter],
      undefined,
      null,
      "Asia/Tokyo"
    );

    expect(getSqlString(result)).not.toContain("AT TIME ZONE");
  });
});

describe("assetQueryFragment", () => {
  /**
   * Helper to extract SQL string from Prisma.Sql for testing.
   * Joins the strings array to get a readable representation.
   */
  function getFragmentSqlString(sql: ReturnType<typeof assetQueryFragment>) {
    return sql.strings.join("?");
  }

  it("includes a booking custodian's team member id, which the badge links to", () => {
    const sql = getFragmentSqlString(assetQueryFragment());

    expect(sql).toContain("'id', btm.id");
  });

  describe("asset model cover image", () => {
    // why: raw SQL is opaque to typecheck — Prisma.sql is just a string, and the
    // row type is a user-supplied cast. Asserting the column names is the only
    // cheap regression guard, and it also catches a template literal that got
    // truncated (e.g. by a stray backtick inside a SQL comment).
    it("projects the model's image columns off the existing am join", () => {
      const sql = getFragmentSqlString(assetQueryFragment());

      expect(sql).toContain('am.image AS "assetModelImage"');
      expect(sql).toContain(
        'am."thumbnailImage" AS "assetModelThumbnailImage"'
      );
    });

    it("keeps using the already-present AssetModel join", () => {
      const joins = assetQueryJoins.strings.join("?");
      const joinCount = joins.split('LEFT JOIN public."AssetModel" am').length;

      // Exactly one join — the image columns must not add a second one.
      expect(joinCount - 1).toBe(1);
    });
  });

  describe("custody output", () => {
    it("only includes booking custody when asset status is CHECKED_OUT", () => {
      const fragment = assetQueryFragment();
      const sql = getFragmentSqlString(fragment);

      // The CASE WHEN for booking-based custody must be guarded by CHECKED_OUT
      expect(sql).toContain(
        "WHEN b.id IS NOT NULL AND a.status = 'CHECKED_OUT' THEN"
      );
    });

    it("projects direct custody from the lateral aggregation", () => {
      const fragment = assetQueryFragment();
      const sql = getFragmentSqlString(fragment);

      // Direct custody now flows through the per-asset lateral
      // aggregation (custody_agg.custody) rather than a JOIN-based CASE
      // — this prevents per-custody-row duplication for qty-tracked
      // assets with multiple custodians (Issue A).
      expect(sql).toContain("custody_agg.custody");
      expect(sql).toContain("jsonb_array_length(custody_agg.custody) > 0");
    });

    it("does not gate the direct custody projection on CHECKED_OUT", () => {
      const fragment = assetQueryFragment();
      const sql = getFragmentSqlString(fragment);

      // Regression guard: the direct-custody branch must remain
      // independent of asset status.
      expect(sql).not.toContain(
        "jsonb_array_length(custody_agg.custody) > 0 AND a.status = 'CHECKED_OUT'"
      );
    });

    it("falls back to the NRM team-member name for booking custody", () => {
      // why: when the booking custodian is an NRM (TeamMember with no User),
      // Postgres CONCAT returns ' ' (a space, non-NULL) for the absent user, so
      // the old COALESCE(CONCAT(...), btm.name) never reached the NRM name and the
      // badge rendered blank. The name must be guarded on bu.id with a btm.name
      // fallback instead.
      const fragment = assetQueryFragment();
      const sql = getFragmentSqlString(fragment);

      // The buggy COALESCE(CONCAT(...)) pattern must be gone
      expect(sql).not.toContain('COALESCE(CONCAT(bu."firstName"');
      // Booking custody name must fall back to the team-member (NRM) name
      expect(sql).toContain("ELSE btm.name");
    });
  });

  describe("custody lateral aggregation (Issue A)", () => {
    /**
     * The lateral-subquery pattern (mirroring the barcodes lateral) is
     * what makes a single asset return one row regardless of how many
     * custody rows it has. Without this, the previous direct LEFT JOINs
     * on Custody + TeamMember + User caused the asset to be returned N
     * times for N custodians.
     */
    function getJoinsSqlString(sql: typeof assetQueryJoins) {
      return sql.strings.join("?");
    }

    it("aggregates custody rows via a lateral subquery, not direct JOINs", () => {
      const sql = getJoinsSqlString(assetQueryJoins);

      // The lateral aliased as `custody_agg` must exist
      expect(sql).toContain("LEFT JOIN LATERAL");
      expect(sql).toContain(") custody_agg ON TRUE");

      // jsonb_agg over Custody is what produces the multi-row array
      expect(sql).toContain("jsonb_agg(");
      expect(sql).toContain('FROM public."Custody" cu');
    });

    it("does not LEFT JOIN Custody at the outer level", () => {
      const sql = getJoinsSqlString(assetQueryJoins);

      // The outer-level direct join on Custody (`LEFT JOIN public."Custody"
      // cu ON cu."assetId" = a.id`) was the root cause of duplication.
      // It must now live exclusively inside the lateral subquery — the
      // outer query may no longer reference cu without a `FROM` clause.
      expect(sql).not.toMatch(
        /LEFT JOIN public\."Custody" cu ON cu\."assetId" = a\.id/
      );
    });

    it("keeps TeamMember/User joins scoped inside the custody lateral", () => {
      const sql = getJoinsSqlString(assetQueryJoins);

      // The outer query exposes `bu` (booking User) and `btm`
      // (booking TeamMember). It must NOT carry direct outer joins on
      // `tm` / `u` that hang off `cu` — those belong in the lateral.
      // Strip the lateral block then assert.
      const outerOnly = sql.replace(
        /LEFT JOIN LATERAL \([\s\S]*?\) custody_agg ON TRUE/,
        ""
      );
      expect(outerOnly).not.toMatch(
        /LEFT JOIN public\."TeamMember" tm ON cu\."teamMemberId" = tm\.id/
      );
      expect(outerOnly).not.toMatch(
        /LEFT JOIN public\."User" u ON tm\."userId" = u\.id/
      );
    });

    it("includes each custodian's team member id, which the badge links to", () => {
      const sql = getJoinsSqlString(assetQueryJoins);

      expect(sql).toContain("'id', tm.id");
    });

    it("includes per-custody quantity in the aggregated jsonb objects", () => {
      const sql = getJoinsSqlString(assetQueryJoins);

      // qty-tracked assets need the per-custody-row quantity exposed so
      // the UI can render `name (quantity)` for each custodian.
      expect(sql).toContain("'quantity', cu.quantity");
    });

    it("orders the custody aggregation deterministically for a stable primary", () => {
      const sql = getJoinsSqlString(assetQueryJoins);

      // The custody sort key (`custody->0->>'name'`) and the rendered badge
      // (formatCustodyList picks custody[0]) both rely on element 0 being
      // the primary custodian. jsonb_agg has an undefined input order without
      // an explicit ORDER BY, so a multi-custodian (qty-tracked) asset's
      // primary — and thus its sort key — could otherwise vary by plan and
      // disagree with the badge. Oldest-first (createdAt, id) matches the
      // kit/location primary-pick convention.
      expect(sql).toContain('ORDER BY cu."createdAt" ASC, cu.id ASC');
    });

    it("falls back to '[]'::jsonb when an asset has no custody rows", () => {
      const sql = getJoinsSqlString(assetQueryJoins);

      // COALESCE ensures custody_agg.custody is always an array, never
      // null — keeps the CASE branch in assetQueryFragment simple.
      expect(sql).toContain("COALESCE(");
      expect(sql).toContain("'[]'::jsonb");
    });
  });

  describe("barcodes aggregation ordering", () => {
    /**
     * Isolates the `barcodes` jsonb_agg block and collapses whitespace, so
     * the assertions survive a re-indent by prettier. The per-type
     * `barcode_<Type>` scalar columns further down carry the same ORDER BY,
     * so a whole-SQL `toContain` would pass even with the aggregate
     * unordered — the slice is what makes these tests meaningful.
     */
    function getBarcodesAggregateSql() {
      const sql = getFragmentSqlString(
        assetQueryFragment({ withBarcodes: true })
      );
      const start = sql.indexOf("jsonb_agg(");
      const end = sql.indexOf("AS barcodes", start);

      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);

      return sql.slice(start, end).replace(/\s+/g, " ");
    }

    it("orders the barcodes aggregation deterministically", () => {
      // BarcodeCell slices this array: barcodes.slice(0, 2) decides which
      // chips a user sees, and hiddenBarcodes[0] decides which code the "+N"
      // control previews. jsonb_agg has an undefined input order without an
      // explicit ORDER BY, so without this the visible pair could differ
      // between page loads for an asset with 3+ barcodes of one type.
      expect(getBarcodesAggregateSql()).toContain(
        `) ORDER BY b."createdAt" ASC, b.id ASC )`
      );
    });

    it("uses the same sort key as the per-type barcode scalar columns", () => {
      const sql = getFragmentSqlString(
        assetQueryFragment({ withBarcodes: true })
      );

      // The scalar columns pick their value with ORDER BY createdAt, id
      // LIMIT 1. Element 0 of the aggregated array has to be that same
      // barcode, or the rendered chip and the sort key disagree.
      expect(getBarcodesAggregateSql()).toContain(
        `ORDER BY b."createdAt" ASC, b.id ASC`
      );
      expect(sql).toContain(
        `WHERE b."assetId" = a.id AND b.type = 'Code128'
      ORDER BY b."createdAt" ASC, b.id ASC`
      );
    });
  });

  describe("withCustomFieldDefinitions option", () => {
    it("includes full definitions by default (matches AdvancedIndexAsset type)", () => {
      const fragment = assetQueryFragment();
      const sql = getFragmentSqlString(fragment);

      // Default should include all definition columns
      expect(sql).toContain("helpText");
      expect(sql).toContain("cf.required");
      expect(sql).toContain("cf.options");
      expect(sql).toContain("categories");
      expect(sql).toContain("_CategoryToCustomField");
      expect(sql).toContain("Category");
    });

    it("excludes full definitions when withCustomFieldDefinitions is false", () => {
      const fragment = assetQueryFragment({
        withCustomFieldDefinitions: false,
      });
      const sql = getFragmentSqlString(fragment);

      // Should include basic custom field columns
      expect(sql).toContain("customField");
      expect(sql).toContain("cf.id");
      expect(sql).toContain("cf.name");
      expect(sql).toContain("cf.type");

      // Should NOT include definition-only columns
      expect(sql).not.toContain("helpText");
      expect(sql).not.toContain("cf.required");
      expect(sql).not.toContain("cf.options");
      expect(sql).not.toContain("categories");
      expect(sql).not.toContain("_CategoryToCustomField");
    });
  });

  describe("withBookings option (availability view)", () => {
    /**
     * The availability calendar folds the per-(asset, booking) BookingAsset
     * pivot rows into one bar and needs each slice's `assetKitId`, booked
     * `quantity`, and resolved kit name. Typecheck cannot validate the raw SQL
     * (`Prisma.sql` is just a string to TS), so a wrong-column refactor would
     * only surface as a 500 — per .claude/rules/raw-sql-respects-prisma-map
     * item 4, guard the column/join names with a cheap string assertion.
     * (No @map trap here: BookingAsset.quantity/assetKitId and Kit.name are
     * unmapped, so the Prisma field names equal the DB column names.)
     */
    it("projects per-slice pivot columns and resolves kit name via joins", () => {
      const fragment = assetQueryFragment({ withBookings: true });
      const sql = getFragmentSqlString(fragment);

      // Per-slice pivot metadata the fold reads (booked units, kit membership).
      expect(sql).toContain('atb."assetKitId"');
      expect(sql).toContain('atb."quantity"');
      // Slice markers the returned rule reads: the bar of an asset that is
      // back from a live booking ends at its check-in, not the booking's end.
      expect(sql).toContain(`'checkedOutAt', atb."checkedOutAt"`);
      expect(sql).toContain(`'checkedInAt', atb."checkedInAt"`);
      // The upcoming-bookings popover marks a pending request from this.
      expect(sql).toContain(`'approvedAt', bk."approvedAt"`);
      // Kit name resolved through org-scoped AssetKit -> Kit joins, using
      // aliases (bk_ak/bk_kit) distinct from the outer query's own-kit ak/k.
      expect(sql).toContain("'kitName', bk_kit.name");
      expect(sql).toContain('LEFT JOIN public."AssetKit" bk_ak');
      // Org-scoped so a cross-org assetKitId resolves to NULL, never a leak.
      expect(sql).toContain('bk_ak."organizationId" = a."organizationId"');
      expect(sql).toContain(
        'LEFT JOIN public."Kit" bk_kit ON bk_ak."kitId" = bk_kit.id'
      );
    });

    it("omits the bookings subquery entirely when withBookings is false", () => {
      const fragment = assetQueryFragment();
      const sql = getFragmentSqlString(fragment);

      // Default (table views) must not pay for the availability-only subquery.
      expect(sql).not.toContain("AS bookings");
      expect(sql).not.toContain('atb."assetKitId"');
      expect(sql).not.toContain('atb."checkedInAt"');
      expect(sql).not.toContain("'kitName', bk_kit.name");
    });
  });

  describe("quantity-tracking fields projection (import-ready export)", () => {
    it("projects minQuantity and consumptionType by their mapped column names", () => {
      // why: Prisma.sql is an opaque string to TS, so a wrong/missing column
      // name only surfaces as a runtime 500. Guard the projection statically.
      const fragment = assetQueryFragment();
      const sql = getFragmentSqlString(fragment);

      expect(sql).toContain('a."minQuantity" AS "assetMinQuantity"');
      expect(sql).toContain('a."consumptionType" AS "assetConsumptionType"');
    });
  });
});

describe("generateWhereClause - barcode value case normalization", () => {
  const orgId = "test-org-id";

  /**
   * ExternalQR barcodes are stored with their original case (see
   * `normalizeBarcodeValue`), so an exact-match filter must NOT uppercase the
   * supplied value — otherwise `b.value = ...` never matches a lowercase code.
   * Regression test for the `is` operator dropping ExternalQR matches.
   */
  it("preserves original case for ExternalQR with the 'is' operator", () => {
    const filter: Filter = {
      name: "barcode_ExternalQR",
      type: "string",
      operator: "is",
      value: "813e1ae5",
    };

    const result = generateWhereClause(orgId, null, [filter]);

    // The interpolated value must keep its original case for ExternalQR
    expect(result.values).toContain("813e1ae5");
    expect(result.values).not.toContain("813E1AE5");
  });

  it("preserves original case for ExternalQR with the 'isNot' operator", () => {
    const filter: Filter = {
      name: "barcode_ExternalQR",
      type: "string",
      operator: "isNot",
      value: "813e1ae5",
    };

    const result = generateWhereClause(orgId, null, [filter]);

    expect(result.values).toContain("813e1ae5");
    expect(result.values).not.toContain("813E1AE5");
  });

  it("preserves original case for ExternalQR with the 'matchesAny' operator", () => {
    const filter: Filter = {
      name: "barcode_ExternalQR",
      type: "string",
      operator: "matchesAny",
      value: "813e1ae5,abc9Def0",
    };

    const result = generateWhereClause(orgId, null, [filter]);

    expect(result.values).toContain("813e1ae5");
    expect(result.values).toContain("abc9Def0");
  });

  /**
   * Non-ExternalQR barcode types (Code128, Code39, …) are stored uppercased,
   * so their exact-match filters must continue to uppercase the supplied value.
   */
  it("uppercases the value for Code128 with the 'is' operator", () => {
    const filter: Filter = {
      name: "barcode_Code128",
      type: "string",
      operator: "is",
      value: "abc123",
    };

    const result = generateWhereClause(orgId, null, [filter]);

    expect(result.values).toContain("ABC123");
    expect(result.values).not.toContain("abc123");
  });
});

describe("generateWhereClause - tag EXISTS-ification (slim-phase enabler)", () => {
  const orgId = "test-org-id";

  /**
   * The paginate-first rewrite drops the fanning `LEFT JOIN _AssetToTag + Tag`
   * from the cheap phase, so any tag reference in the WHERE clause must be a
   * self-contained per-asset EXISTS (not a bare `t.name`/`t.id` against an
   * outer join alias). These tests lock that shape.
   *
   * (Free-text search's own tag matching moved into the org-scoped UNION —
   * see the "search routes through the org-scoped UNION" describe below and
   * `search-union.server.test.ts` — so only filter-driven tag EXISTS-ification
   * remains here.)
   */
  it("EXISTS-ifies a single-tag `contains` filter", () => {
    const filter: Filter = {
      name: "tags",
      type: "array",
      operator: "contains",
      value: "tag-1",
    };
    const sql = getSqlString(generateWhereClause(orgId, null, [filter]));

    // No bare `t.id = ` against an outer alias; must be a scoped EXISTS whose
    // `t.id =` predicate lives inside a per-asset subquery. Tables are
    // schema-qualified (`public.`) to match the rest of the module.
    expect(sql).toContain('SELECT 1 FROM public."_AssetToTag" att');
    expect(sql).toContain('JOIN public."Tag" t ON att."B" = t.id');
    expect(sql).toContain('WHERE att."A" = a.id AND t.id =');
  });

  it("EXISTS-ifies a multi-tag `containsAny` filter", () => {
    const filter: Filter = {
      name: "tags",
      type: "array",
      operator: "containsAny",
      value: "tag-1,tag-2",
    };
    const sql = getSqlString(generateWhereClause(orgId, null, [filter]));

    expect(sql).toContain('WHERE att."A" = a.id AND t.id = ANY');
  });
});

describe("generateWhereClause - list scope", () => {
  const orgId = "test-org-id";

  it("lists every asset when there is no scope", () => {
    const sql = getSqlString(generateWhereClause(orgId, null, []));
    expect(sql).not.toContain("availableToBook");
  });

  it("keeps bookable assets and the ones the viewer holds", () => {
    const sql = getSqlString(
      generateWhereClause(orgId, null, [], undefined, { holderUserId: "u-1" })
    );
    expect(sql).toContain(`AND (a."availableToBook" = true OR EXISTS`);
    expect(sql).toContain(`FROM "Custody" scope_cu`);
  });
});

describe("generateWhereClause - lowStockOnly", () => {
  const orgId = "test-org-id";

  it("does NOT emit the low-stock predicate when the flag is unset", () => {
    const sql = getSqlString(generateWhereClause(orgId, null, []));
    expect(sql).not.toContain("QUANTITY_TRACKED");
    expect(sql).not.toContain("minQuantity");
  });

  it("does NOT emit the low-stock predicate when explicitly false", () => {
    // Args: (org, search, filters, assetIds, bookableScope, timeZone, lowStockOnly)
    const sql = getSqlString(
      generateWhereClause(orgId, null, [], undefined, null, "UTC", false)
    );
    expect(sql).not.toContain("QUANTITY_TRACKED");
    expect(sql).not.toContain("minQuantity");
  });

  it("emits the low-stock predicate when the flag is set", () => {
    const sql = getSqlString(
      generateWhereClause(orgId, null, [], undefined, null, "UTC", true)
    );
    expect(sql).toContain(`a."type" = 'QUANTITY_TRACKED'`);
    expect(sql).toContain(`a."minQuantity" IS NOT NULL`);
    // Compares AVAILABLE against the threshold, via the shared pool expression.
    expect(sql).toContain(`pool.in_custody`);
    expect(sql).toContain(`<= a."minQuantity"`);
  });

  it("compares AVAILABLE, not total quantity, against the threshold", () => {
    // why: this is the defect the unification closes, and a total-based
    // predicate would pass every other assertion in this file. The toggle used
    // to read `a."quantity" <= a."minQuantity"`, which disagreed with the
    // low-stock EMAIL (available-based) the moment any unit was in custody:
    // 6 total, 2 in custody, threshold 5 → the alert fired and this filter
    // could not find the row. Two of the three thresholded assets in the dev
    // workspace were invisible to the old predicate.
    const sql = getSqlString(
      generateWhereClause(orgId, null, [], undefined, null, "UTC", true)
    );
    expect(sql).not.toContain(`a."quantity" <= a."minQuantity"`);
  });
});

describe("generateWhereClause - Free now filter", () => {
  it("leaves individually-tracked assets out of a Free now number filter", () => {
    // why: an individual asset has no pool. Before the type guard its Free now
    // came out as 0, so "Free now is 0" listed every individual asset while
    // their cells showed a dash.
    const filter: Filter = {
      name: "available",
      type: "number",
      operator: "is",
      value: 0,
    };
    const sql = getSqlString(
      generateWhereClause("test-org-id", null, [filter])
    );

    expect(sql).toContain(
      `CASE WHEN a."type" = 'QUANTITY_TRACKED' THEN GREATEST(COALESCE(a.quantity, 0)`
    );
  });
});

describe("POOL_AGGREGATE_JOIN, the SQL twin of getAssetAvailability", () => {
  const sql = POOL_AGGREGATE_JOIN.strings.join("?");

  it("counts direct custody only, leaving kit-inherited rows to in_kits", () => {
    // A kit in custody writes Custody rows tagged kitCustodyId for its members;
    // those units are already in AssetKit.quantity. Summing both painted every
    // member of a kit in custody as None free.
    expect(sql).toContain(`cu_q."kitCustodyId" IS NULL`);
  });

  it("keeps kit-driven booking slices out of every booking figure", () => {
    // A booked kit writes BookingAsset rows tagged assetKitId for its members.
    // Reserved, checked-out, the peak and the top booking all read standalone
    // slices only; a member of a reserved kit read Short before this.
    expect(sql).toContain(`(ba."assetKitId" IS NULL) AS standalone`);
    expect(sql).toContain(
      `FROM slices WHERE standalone AND ahead AND status = 'RESERVED'), 0) AS reserved,`
    );
    expect(sql).toMatch(
      /FROM slices WHERE standalone AND ahead AND remaining > 0/
    );
  });

  it("counts what is still out as what left minus what came back", () => {
    // Mirror of computeUnitsStillOutBySlice. What left: the whole slice for an
    // all-at-once checkout, otherwise the larger of the session claims and the
    // stored counter.
    // One trip's reading: session claims, else the whole slice when the slice
    // itself is stamped as checked out. Never the asset's global status.
    expect(sql).toContain(
      `WHEN oc.claimed > 0 THEN LEAST(oc.quantity, oc.claimed)`
    );
    // A LEGACY slice stamped with no claim sent its whole booked quantity.
    // A converted slice never reaches this reading (see the next test).
    expect(sql).toContain(
      `WHEN oc.checked_out_at IS NOT NULL THEN oc.quantity`
    );
    expect(sql).toContain(`ba."sourceAllocation"::text AS mode`);
    expect(sql).not.toContain(`a.status = 'CHECKED_OUT'`);
    // The cumulative counter floors both readings, so a slice sent out a
    // second time, by either checkout, still counts.
    expect(sql).toMatch(/END,\s+oc\.counter\s+\)\s+END AS departed/);
    // What came back comes off the slice, never below zero or above booked.
    expect(sql).toContain(`LEAST(od.quantity, GREATEST(od.departed - (`);
    // Untagged claims and returns fill standalone slices first, then by id in
    // the byte order JavaScript compares these ids in.
    expect(sql).toContain(
      `ORDER BY NOT ob.standalone, ob.slice_id COLLATE "C"`
    );
    expect(sql).toContain(
      `ORDER BY NOT od.standalone, od.slice_id COLLATE "C"`
    );
  });

  it("counts a converted slice's departures from its counter alone", () => {
    // Mirror of computeDepartedUnitsBySlice: an untagged claim is spread by
    // each slice's current booked quantity, so a converted slice raised while
    // out would absorb a sibling's units. Its counter is exact.
    expect(sql).toMatch(
      /CASE\s+WHEN oc\.mode IN \('KIT', 'AUTO', 'MANUAL'\) THEN COALESCE\(oc\.counter, 0\)\s+ELSE GREATEST\(/
    );
    // What it sent, for the logged units it owes, is its counter too.
    expect(sql).toMatch(
      /WHEN act\.mode IN \('KIT', 'AUTO', 'MANUAL'\) THEN COALESCE\(act\.counter, 0\)\s+WHEN COALESCE\(act\.counter, 0\) > 0 THEN act\.counter/
    );
  });

  it("looks up each slice's booking by key rather than joining every active booking", () => {
    // Without the fence the planner joins every RESERVED / ONGOING / OVERDUE
    // booking in the database once per asset. Same result, several times the
    // cost on the Stock status sort, which runs this for every asset.
    expect(sql).toMatch(
      /CROSS JOIN LATERAL \(\s+SELECT b\.name, b\.status, b\."from", b\."to"\s+FROM public\."Booking" b\s+WHERE b\.id = ba\."bookingId"[\s\S]*?OFFSET 0\s+\) bk/
    );
  });

  it("nets the ledger against what each slice still owes, per slice", () => {
    expect(sql).toContain(
      `cl.category IN ('RETURN', 'CONSUME', 'LOSS', 'DAMAGE')`
    );
    // The units taken off a slice are the ones attributed to that slice. A
    // booking-wide total would let a return on a kit slice free the
    // standalone slice of the same booking.
    expect(sql).toContain(`act.quantity - COALESCE(logged.units, 0),`);
    expect(sql).toContain(`LEFT JOIN logged ON logged.slice_id = act.slice_id`);
    expect(sql).not.toContain("booked_logs");
  });

  it("never sizes a slice below the units it has out right now", () => {
    // `reservedUnitsStillHeld` in SQL: the counter is cumulative, so a slice
    // returned in full and sent out again still holds its second trip.
    expect(sql).toContain(
      `LEAST(act.quantity, GREATEST(COALESCE(act.counter, 0) - COALESCE(logged.units, 0), 0)),`
    );
  });

  it("places untagged logged units standalone first, each slice up to what it sent", () => {
    // The capacity is the slice's sent units, as `resolveSentUnits` reads
    // them, and the order is the one `compareSlicesForGreedyFill` defines.
    expect(sql).toMatch(
      /WHEN COALESCE\(act\.counter, 0\) > 0 THEN act\.counter\s+WHEN act\.checked_out_at IS NOT NULL THEN act\.quantity\s+ELSE 0\s+END AS sent/
    );
    expect(sql).toContain(
      `GREATEST(lb.disp_pool - COALESCE(SUM(GREATEST(lb.sent - lb.disp_tagged, 0)) OVER fill, 0), 0)`
    );
    expect(sql).toContain(
      `ORDER BY NOT lb.standalone, lb.slice_id COLLATE "C"`
    );
  });

  it("sweeps bookings as intervals for the peak, releases before claims at a tie", () => {
    // peakConcurrent in SQL: +qty at start, -qty at end, running sum ordered by
    // (t, delta) so a booking ending exactly when another starts never overlaps.
    expect(sql).toContain(
      `SUM(delta) OVER (ORDER BY t, delta ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)`
    );
    expect(sql).toContain(`GREATEST(COALESCE(from_at, now()), now()) AS t`);
    expect(sql).toContain(
      `CASE WHEN bk.status = 'OVERDUE' THEN 'infinity'::timestamptz ELSE bk."to" END AS end_at`
    );
    expect(sql).not.toContain("largest_booking");
  });
});

describe("buildAdvancedAssetsQuery", () => {
  /** Joins the raw SQL segments; interpolated values render as `?`. */
  function getQuerySqlString(sql: Prisma.Sql): string {
    return sql.strings.join("?");
  }

  /**
   * Assembles the query through the real builder + fragments, mirroring the
   * service call site so these assertions lock the shipped shape.
   */
  function build(overrides?: {
    sortBy?: string[];
    parsedFilters?: Filter[];
    withBookings?: boolean;
    withBarcodes?: boolean;
    search?: string | null;
  }): Prisma.Sql {
    const sortBy = overrides?.sortBy ?? [];
    const parsedFilters = overrides?.parsedFilters ?? [];
    const search = overrides?.search ?? null;
    const whereClause = generateWhereClause(
      "org-1",
      search === null ? null : seeAllSearch(search),
      parsedFilters
    );
    const { orderByInner, customFieldSortings } = parseSortingOptions(sortBy);
    return buildAdvancedAssetsQuery({
      whereClause,
      orderByInner,
      customFieldSortings,
      sortBy,
      parsedFilters,
      withBookings: overrides?.withBookings ?? false,
      withBarcodes: overrides?.withBarcodes ?? false,
      withLastAuditDate: false,
      paginationClause: Prisma.sql`LIMIT ${100} OFFSET ${0}`,
    });
  }

  it("emits the three-CTE + lateral paginate-first skeleton", () => {
    const sql = getQuerySqlString(build());

    expect(sql).toContain("WITH asset_query AS");
    expect(sql).toContain("sorted_asset_query AS");
    expect(sql).toContain("count_query AS");
    expect(sql).toContain("COUNT(*)::integer AS total_count");
    // Heavy projection runs once per page row via a correlated lateral.
    expect(sql).toContain("LEFT JOIN LATERAL");
    expect(sql).toContain('WHERE a.id = saq."assetId"');
  });

  it("freezes the sort into an integer ROW_NUMBER rank and replays it", () => {
    const sql = getQuerySqlString(build());

    // Default sort feeds the window; the array is ordered by the frozen rank.
    expect(sql).toContain(
      'ROW_NUMBER() OVER (ORDER BY "assetCreatedAt" DESC, "assetId" ASC)'
    );
    expect(sql).toContain('AS "__sortRank"');
    expect(sql).toContain('ORDER BY saq."__sortRank"');
  });

  it("keeps the slim cheap phase to id + light sort keys (no heavy projection)", () => {
    const sql = getQuerySqlString(build());

    // Base sort keys are always selected directly off the scan.
    expect(sql).toContain('a.value AS "assetValue"');
    expect(sql).toContain('a.quantity AS "assetQuantity"');
  });

  it("selects the unit of measure in the cheap phase so a unit sort can rank rows", () => {
    // The ROW_NUMBER window reads the sort alias from the cheap phase
    // (everything before `sorted_asset_query`); a missing alias is a
    // `column does not exist` error.
    const sql = getQuerySqlString(build({ sortBy: ["unitOfMeasure:asc"] }));
    const cheap = sql.slice(0, sql.indexOf("sorted_asset_query"));

    // The sort key is the unit the cell shows: none for individual assets.
    expect(cheap).toContain(`${VISIBLE_UNIT} AS "assetUnitOfMeasure"`);
    expect(sql).toContain('LOWER(regexp_replace("assetUnitOfMeasure"');
  });

  it("gates a name-sort column in the cheap phase on the active sort", () => {
    // The heavy projection always selects `k.name AS "kitName"` (for display),
    // so isolate the CHEAP phase (everything before `sorted_asset_query`) to
    // assert the gating: default sort omits the name joins/selects there — the
    // residual-O(N) fix — and sorting by one brings it back.
    const cheap = (overrides?: Parameters<typeof build>[0]) => {
      const sql = getQuerySqlString(build(overrides));
      return sql.slice(0, sql.indexOf("sorted_asset_query"));
    };
    const def = cheap({ sortBy: [] });
    expect(def).not.toContain('k.name AS "kitName"');
    expect(def).not.toContain('l.name AS "locationName"');

    expect(cheap({ sortBy: ["kit:asc"] })).toContain('k.name AS "kitName"');
    expect(cheap({ sortBy: ["location:asc"] })).toContain(
      'l.name AS "locationName"'
    );
  });

  it("omits the category/location joins when only search is active (default sort)", () => {
    // Search now narrows via `a."id" IN (<UNION>)` in the WHERE clause (see
    // generateWhereClause / buildAssetSearchUnion) instead of a top-level
    // `c.name ILIKE` / `l.name ILIKE`, so the slim cheap phase no longer
    // needs Category/Location joined just because a search is active.
    // Isolate the cheap phase (everything before `sorted_asset_query`) the
    // same way the name-sort gating test above does — the heavy per-row
    // lateral projection always joins Category/Location for the final
    // rendered row, so asserting on the full SQL would false-negative.
    const sql = getQuerySqlString(build({ search: "widget" }));
    const cheap = sql.slice(0, sql.indexOf("sorted_asset_query"));

    // CHEAP_CATEGORY_JOIN / CHEAP_LOCATION_JOIN's emitted SQL (query.server.ts)
    expect(cheap).not.toContain(
      'LEFT JOIN public."Category" c ON a."categoryId" = c.id'
    );
    expect(cheap).not.toContain('SELECT l.id, l.name, l."parentId"');

    // The search itself is still applied via the UNION in the WHERE clause.
    expect(cheap).toContain('a."id" IN (');
    expect(cheap).toContain("UNION");
  });

  it("injects the barcode sort-key selects only when a barcode sort is active", () => {
    // withBarcodes:false ⇒ the heavy phase omits barcode scalars, so any
    // `AS barcode_Code128` must come from the cheap phase's sort-key select.
    const withBarcodeSort = getQuerySqlString(
      build({ sortBy: ["barcode_Code128:asc"], withBarcodes: false })
    );
    expect(withBarcodeSort).toContain("AS barcode_Code128");

    const withoutBarcodeSort = getQuerySqlString(
      build({ sortBy: [], withBarcodes: false })
    );
    expect(withoutBarcodeSort).not.toContain("AS barcode_Code128");
  });

  it("selects a.value (never valuation) — respects the @map column", () => {
    const sql = getQuerySqlString(build());
    expect(sql).toContain('a.value AS "assetValue"');
    expect(sql).not.toContain("a.valuation");
  });

  it("sorts custody by the first array element with a deterministic primary", () => {
    // `custody` is a jsonb array; the sort key must index element 0
    // (`custody->0->>'name'`), and the cheap-phase custody aggregation must
    // order its jsonb_agg so element 0 is stable and matches the badge.
    const sql = getQuerySqlString(build({ sortBy: ["custody:asc"] }));

    // Array-indexed sort key (never the object-shaped no-op `custody->>'name'`).
    expect(sql).toContain("custody->0->>'name'");
    expect(sql).not.toContain("custody->>'name'");
    // Cheap-phase custody aggregation is injected for the sort and carries the
    // deterministic ordering (mirrors the heavy phase).
    expect(sql).toContain(") custody_agg ON TRUE");
    expect(sql).toContain('ORDER BY cu."createdAt" ASC, cu.id ASC');
  });

  // why: regression coverage for the "Created at is 6 hours ahead" report from a
  // UTC-6 workspace. Prisma maps `DateTime` to `TIMESTAMP(3)` *without* time
  // zone, and `jsonb_build_object` renders those with no zone designator
  // ("2026-07-27T19:42:46.459"). `new Date()` then reads that as LOCAL time, so
  // every non-UTC viewer saw a shifted clock in the advanced asset index while
  // the asset Activity tab (normal Prisma path) showed the truth. Assert the
  // shipped SQL stamps an explicit UTC marker on every such field — and, just as
  // importantly, that it leaves genuine `timestamptz` columns alone.
  describe("timestamp fields carry an explicit UTC designator in the JSON payload", () => {
    const UTC_ISO_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

    const wrappedFields: { jsonKey: string; column: string }[] = [
      { jsonKey: "createdAt", column: 'aq."assetCreatedAt"' },
      { jsonKey: "updatedAt", column: 'aq."assetUpdatedAt"' },
      {
        jsonKey: "mainImageExpiration",
        column: 'aq."assetMainImageExpiration"',
      },
      { jsonKey: "alertDateTime", column: 'ar."alertDateTime"' },
    ];

    for (const { jsonKey, column } of wrappedFields) {
      it(`wraps '${jsonKey}' so the client parses it as UTC`, () => {
        const sql = getQuerySqlString(build());

        expect(sql).toContain(
          `'${jsonKey}', to_char(${column}, ${UTC_ISO_FORMAT})`
        );
        // The bare column must not survive as the JSON value — that is the bug.
        // Matched up to the delimiter so this also holds for the last key in an
        // object (no trailing comma), e.g. `alertDateTime`.
        const bare = new RegExp(
          `'${jsonKey}',\\s*${column.replace(
            /[.*+?^${}()|[\]\\]/g,
            "\\$&"
          )}\\s*[,)\\n]`
        );
        expect(sql).not.toMatch(bare);
      });
    }

    it("pins the table aliases the wrapper hardcodes", () => {
      // `utcJsonTimestamp` builds its SQL with `Prisma.raw`, so typecheck cannot
      // see these references. Renaming either alias would 500 every /assets page
      // with `column aq.assetCreatedAt does not exist`; fail here instead.
      const sql = getQuerySqlString(build());

      expect(sql).toContain(") aq ON TRUE");
      expect(sql).toContain('FROM public."AssetReminder" ar');
    });

    it("does not wrap Booking.from/to — they are timestamptz and already correct", () => {
      // `to_char` on a timestamptz renders in the *session* TimeZone, so
      // wrapping these would make the payload depend on ambient server config.
      const sql = getQuerySqlString(build({ withBookings: true }));

      expect(sql).toContain(`'from', bk."from"`);
      expect(sql).toContain(`'to', bk."to"`);
      expect(sql).not.toContain(`to_char(bk."from"`);
      expect(sql).not.toContain(`to_char(bk."to"`);
    });

    it("keeps the sort keys as real timestamps, not formatted text", () => {
      // Ordering must stay on the typed column; formatting it would turn the
      // comparison into a lexicographic one on text.
      const sql = getQuerySqlString(build({ sortBy: ["createdAt:desc"] }));

      expect(sql).toContain('a."createdAt" AS "assetCreatedAt"');
      expect(sql).not.toContain('to_char(a."createdAt"');
    });
  });
});

describe("custodian display name", () => {
  /**
   * `displayName` replaces the legal name for users who set one. The advanced
   * index builds its custodian payload in raw SQL, which typecheck cannot read
   * — and a missing column here is invisible at runtime, because the row still
   * renders a perfectly plausible name: the user's legal one. Asserting the SQL
   * text is the only guard.
   */
  function fragmentSql() {
    return assetQueryFragment().strings.join("?");
  }

  it("selects displayName on the booking-derived custodian", () => {
    // `bu` is the custodian of the ONGOING/OVERDUE booking a CHECKED_OUT asset
    // is on — projected unconditionally, so it needs no options.
    expect(fragmentSql()).toContain(`'displayName', bu."displayName"`);
  });

  it("selects displayName on every booking custodian and creator", () => {
    // These three only exist in the bookings projection: the booking's
    // custodian team member's user, its custodian user, and its creator.
    const sql = assetQueryFragment({ withBookings: true }).strings.join("?");

    for (const alias of ["ctmu", "cu", "cr"]) {
      expect(sql).toContain(`'displayName', ${alias}."displayName"`);
    }
  });

  it("selects displayName on the direct-custody custodian", () => {
    // The per-asset custody lateral lives in the joins, not the fragment.
    expect(assetQueryJoins.strings.join("?")).toContain(
      `'displayName', u."displayName"`
    );
  });

  it("resolves the booking custodian name from displayName first", () => {
    const sql = fragmentSql();

    // NULLIF(TRIM(...)) so a blank display name falls through to the legal
    // name rather than rendering an empty chip.
    expect(sql).toContain(
      `COALESCE(NULLIF(TRIM(bu."displayName"), ''), TRIM(CONCAT(bu."firstName", ' ', bu."lastName")))`
    );
  });

  it("keeps the NRM guard on bu.id rather than on the name expression", () => {
    const sql = fragmentSql();

    // CONCAT ignores NULLs and yields '' for an NRM, so the name can never be
    // NULL — only `bu.id` distinguishes a registered user from an NRM.
    expect(sql).toContain("WHEN bu.id IS NOT NULL");
  });

  it("groups by displayName so the custodian columns stay aggregatable", () => {
    // Selecting a column without adding it to GROUP BY is a runtime Postgres
    // error, not a type error — so the two have to be asserted together.
    const { orderByInner } = parseSortingOptions([]);
    const sql = buildAdvancedAssetsQuery({
      whereClause: generateWhereClause("org-1", null, []),
      orderByInner,
      customFieldSortings: [],
      sortBy: [],
      parsedFilters: [],
      withBookings: false,
      withBarcodes: false,
      withLastAuditDate: false,
      paginationClause: Prisma.sql`LIMIT ${100} OFFSET ${0}`,
    }).strings.join("?");

    // Slice the clause out before asserting: `bu."displayName"` also appears in
    // the custody JSON projection and inside BOOKING_CUSTODIAN_NAME's COALESCE,
    // so a bare `toContain` over the whole query stays green even when the
    // grouping column is removed — which is the only thing this guards.
    // Anchor on `a.id`: the per-asset pool LATERAL carries its own GROUP BY
    // earlier in the text, and the outer clause is the one under test.
    const groupBy = sql.match(/GROUP BY a\.id[^\n]*/)?.[0] ?? "";

    expect(groupBy).toContain('bu."displayName"');
  });
});

describe("lastAuditDate", () => {
  const text = (sql: Prisma.Sql) => sql.strings.join("?");

  it("counts only finished audits inside the asset's workspace", () => {
    const sql = text(LAST_AUDIT_DATE_SQL);
    expect(sql).toContain("'COMPLETED'");
    expect(sql).toContain("'ARCHIVED'");
    expect(sql).toContain('MAX(s."completedAt")');
    expect(sql).toContain('s."organizationId" = a."organizationId"');
    expect(sql).not.toContain("'CANCELLED'");
    expect(sql).not.toContain("'PENDING'");
    expect(sql).not.toContain("'ACTIVE'");
  });

  it("excludes archived audits that were never completed", () => {
    expect(text(LAST_AUDIT_DATE_SQL)).toContain('"completedAt" IS NOT NULL');
  });

  it("selects the column only when withLastAuditDate is set", () => {
    expect(text(assetQueryFragment({ withLastAuditDate: true }))).toContain(
      'AS "lastAuditDate"'
    );
    expect(
      text(assetQueryFragment({ withLastAuditDate: false }))
    ).not.toContain('AS "lastAuditDate"');
    expect(text(assetQueryFragment())).not.toContain('AS "lastAuditDate"');
  });

  it("emits the JSON key only when withLastAuditDate is set", () => {
    expect(text(assetReturnFragment({ withLastAuditDate: true }))).toContain(
      "'lastAuditDate'"
    );
    expect(text(assetReturnFragment())).not.toContain("'lastAuditDate'");
  });
});

describe("lastAuditDate filter and sort", () => {
  const orgId = "org-1";
  const lastAuditFilter = (
    operator: Filter["operator"],
    value: Filter["value"]
  ): Filter => ({
    name: "lastAuditDate",
    type: "date",
    operator,
    value,
  });

  it("filters lastAuditDate in the user's timezone", () => {
    const result = generateWhereClause(
      orgId,
      null,
      [lastAuditFilter("is", "2026-07-21")],
      undefined,
      null,
      "Asia/Tokyo"
    );
    const sql = getSqlString(result);

    expect(sql).toContain('MAX(s."completedAt")');
    expect(sql).toContain("AT TIME ZONE 'UTC' AT TIME ZONE");
    expect(result.values).toContain("Asia/Tokyo");
  });

  it("matches never-audited assets with isEmpty", () => {
    const sql = getSqlString(
      generateWhereClause(orgId, null, [lastAuditFilter("isEmpty", "")])
    );

    expect(sql).toContain('MAX(s."completedAt")');
    expect(sql).toContain(") IS NULL");
  });

  it("excludes never-audited assets with before", () => {
    const sql = getSqlString(
      generateWhereClause(orgId, null, [
        lastAuditFilter("before", "2026-01-01"),
      ])
    );

    expect(sql).toContain("< ");
    // The base clause and the subquery carry their own IS NULL checks; what
    // must be absent is the never-audited predicate on the subquery itself.
    expect(sql).not.toContain(") IS NULL");
  });

  it("sorts lastAuditDate with NULLS LAST in both directions", () => {
    const asc = parseSortingOptions(["lastAuditDate:asc"]).orderByInner;
    const desc = parseSortingOptions(["lastAuditDate:desc"]).orderByInner;

    expect(asc).toContain('"lastAuditDate" asc NULLS LAST');
    expect(desc).toContain('"lastAuditDate" desc NULLS LAST');
    // The stable id tiebreaker still applies.
    expect(asc).toContain('"assetId" ASC');
  });

  it("selects the sort key in the slim CTE only when sorting by it", () => {
    const base = {
      whereClause: Prisma.sql`WHERE a."organizationId" = 'org-1'`,
      customFieldSortings: [],
      parsedFilters: [],
      withBookings: false,
      withBarcodes: false,
      withLastAuditDate: false,
      paginationClause: Prisma.sql`LIMIT 10 OFFSET 0`,
    };
    const slimCte = (sortBy: string[]) => {
      const sql = buildAdvancedAssetsQuery({
        ...base,
        sortBy,
        orderByInner: parseSortingOptions(sortBy).orderByInner,
      }).strings.join("?");
      return sql.slice(0, sql.indexOf("sorted_asset_query AS"));
    };

    expect(slimCte(["lastAuditDate:asc"])).toContain('AS "lastAuditDate"');
    expect(slimCte(["name:asc"])).not.toContain('AS "lastAuditDate"');
  });
});

describe("assetReturnFragment argument count", () => {
  /**
   * The top-level arguments of each `jsonb_build_object(` call in `sql`.
   * Nested calls and parenthesised expressions count as one argument.
   */
  function topLevelArgumentCounts(sql: string): number[] {
    const counts: number[] = [];
    const opener = "jsonb_build_object(";
    let index = sql.indexOf(opener);
    while (index !== -1) {
      let depth = 1;
      let args = 1;
      let inString = false;
      for (let i = index + opener.length; i < sql.length && depth > 0; i++) {
        const char = sql[i];
        if (char === "'" || char === '"') inString = !inString;
        if (inString) continue;
        if (char === "(") depth++;
        if (char === ")") depth--;
        if (char === "," && depth === 1) args++;
      }
      counts.push(args);
      index = sql.indexOf(opener, index + opener.length);
    }
    return counts;
  }

  it("keeps every jsonb_build_object call under Postgres's 100-argument cap", () => {
    // why: one object holding every asset key passed the cap once the stock
    // columns and the last audit date were both added, and the advanced index
    // failed with "cannot pass more than 100 arguments to a function".
    const sql = assetReturnFragment({
      withBookings: true,
      withBarcodes: true,
      withLastAuditDate: true,
    }).strings.join("?");

    const counts = topLevelArgumentCounts(sql);
    expect(counts.length).toBeGreaterThan(1);
    for (const count of counts) {
      expect(count).toBeLessThanOrEqual(100);
    }
  });
});

describe("out-of-service state in the advanced index payload", () => {
  // why: Prisma.sql is an opaque string to TS, so a wrong column name or a key
  // missing from the JSON only surfaces as a 500 or a silently absent badge.
  it("projects the three columns by their unmapped names", () => {
    const sql = assetQueryFragment().strings.join("?");

    expect(sql).toContain('a."outOfServiceAt" AS "assetOutOfServiceAt"');
    expect(sql).toContain(
      'a."outOfServiceReason" AS "assetOutOfServiceReason"'
    );
    expect(sql).toContain('a."outOfServiceUntil" AS "assetOutOfServiceUntil"');
  });

  it("returns them from the first jsonb_build_object, beside status", () => {
    const sql = assetReturnFragment().strings.join("?");
    const firstObject = sql.slice(0, sql.indexOf(") || jsonb_build_object("));

    expect(firstObject).toContain(
      "'status', aq.\"assetStatus\",\n          'outOfServiceAt', aq.\"assetOutOfServiceAt\",\n          'outOfServiceReason', aq.\"assetOutOfServiceReason\",\n          'outOfServiceUntil', aq.\"assetOutOfServiceUntil\","
    );
  });
});

describe("parseSortingOptions - pool columns", () => {
  it.each(["asc", "desc"])(
    "sorts Stock status %s by severity, with individual assets last",
    (direction) => {
      const { orderByInner } = parseSortingOptions([
        `stockStatus:${direction}`,
      ]);
      const sql = orderByInner.replace(/\s+/g, " ");

      expect(sql).toContain('CASE "assetStockStatus"');
      // Worst first: Short, then None free, Low, Enough, No threshold
      expect(sql).toContain("WHEN 'SHORT' THEN 0");
      expect(sql).toContain("WHEN 'NONE_FREE' THEN 1");
      expect(sql).toContain("WHEN 'LOW' THEN 2");
      expect(sql).toContain("WHEN 'ENOUGH' THEN 3");
      expect(sql).toContain("WHEN 'NO_THRESHOLD' THEN 4");
      expect(sql).toMatch(new RegExp(`END ${direction} NULLS LAST`));
    }
  );

  it.each([
    ["available", "assetAvailable"],
    ["reserved", "assetReservedDisplay"],
  ])(
    "sorts %s by its pool alias, with individual assets last",
    (column, alias) => {
      expect(parseSortingOptions([`${column}:asc`]).orderByInner).toContain(
        `"${alias}" asc NULLS LAST`
      );
      expect(parseSortingOptions([`${column}:desc`]).orderByInner).toContain(
        `"${alias}" desc NULLS LAST`
      );
    }
  );
});

describe("generateWhereClause - Stock status filter", () => {
  /** A Stock status filter with the given operator and value. */
  function stockStatusFilter(
    operator: Filter["operator"],
    value: string
  ): Filter {
    return { name: "stockStatus", type: "enum", operator, value };
  }

  it("matches one verdict with 'is'", () => {
    const result = generateWhereClause("org-1", null, [
      stockStatusFilter("is", "LOW"),
    ]);
    const sql = getSqlString(result);

    expect(sql).toContain("THEN 'SHORT'");
    expect(sql).toMatch(/END\) = \?/);
    expect(result.values).toContain("LOW");
  });

  it("keeps individual assets out of 'is not', since they have no verdict", () => {
    const result = generateWhereClause("org-1", null, [
      stockStatusFilter("isNot", "ENOUGH"),
    ]);
    const sql = getSqlString(result);

    expect(sql).toMatch(/END\) IS NOT NULL AND \(CASE/);
    expect(sql).toMatch(/END\) != \?/);
    expect(result.values).toContain("ENOUGH");
  });

  it("matches any of several verdicts with 'contains any'", () => {
    const result = generateWhereClause("org-1", null, [
      stockStatusFilter("containsAny", "SHORT, NONE_FREE"),
    ]);
    const sql = getSqlString(result);

    expect(sql).toMatch(/END\) = ANY\(ARRAY\[/);
    expect(result.values).toEqual(
      expect.arrayContaining(["SHORT", "NONE_FREE"])
    );
  });

  it("leaves the clause unchanged for an empty 'contains any'", () => {
    const base = generateWhereClause("org-1", null, []);
    const result = generateWhereClause("org-1", null, [
      stockStatusFilter("containsAny", ""),
    ]);

    expect(getSqlString(result)).toBe(getSqlString(base));
    expect(result.values).toEqual(base.values);
  });
});

describe("generateWhereClause - Reserved filter", () => {
  it("filters Reserved through the same expression the column shows", () => {
    const filter: Filter = {
      name: "reserved",
      type: "number",
      operator: "gt",
      value: 2,
    };
    const result = generateWhereClause("org-1", null, [filter]);

    expect(getSqlString(result)).toContain(
      `(CASE WHEN a.type = 'INDIVIDUAL' THEN pool.reserved_all ELSE pool.reserved END)::float > ?`
    );
    expect(result.values).toContain(2);
  });
});

describe("POOL_STOCK_STATUS_EXPR", () => {
  /** The expression with whitespace collapsed, for order assertions. */
  const sql = POOL_STOCK_STATUS_EXPR.sql.replace(/\s+/g, " ");

  it("judges the verdicts most urgent first", () => {
    // SHORT before NONE_FREE: an over-committed pool is usually also empty,
    // and the over-commitment is what needs acting on. NO_THRESHOLD before
    // ENOUGH: a pool with no floor must never read as fine.
    const order = [
      "'SHORT'",
      "'NONE_FREE'",
      "'LOW'",
      "'NO_THRESHOLD'",
      "'ENOUGH'",
    ].map((verdict) => sql.indexOf(verdict));

    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
  });

  it("gives individually-tracked assets no verdict", () => {
    expect(sql).toContain("WHEN a.type <> 'QUANTITY_TRACKED' THEN NULL");
  });

  it("judges SHORT on custody, kits and the booking peak against the total", () => {
    expect(sql).toContain(
      "WHEN (pool.in_custody + pool.in_kits + pool.peak_booked) > COALESCE(a.quantity, 0) THEN 'SHORT'"
    );
  });

  it("uses the same Free now arithmetic as the Free now column", () => {
    const freeNow =
      "GREATEST(COALESCE(a.quantity, 0) - pool.in_custody - pool.in_kits - pool.checked_out, 0)";

    expect(POOL_AVAILABLE_EXPR.sql).toContain(freeNow);
    expect(sql).toContain(`WHEN ${freeNow} <= 0 THEN 'NONE_FREE'`);
    expect(sql).toContain(
      `WHEN a."minQuantity" IS NOT NULL AND ${freeNow} <= a."minQuantity" THEN 'LOW'`
    );
  });
});

describe("parseFiltersWithHierarchy - list filter size", () => {
  const columns = [
    { name: "id", visible: true, position: 0 },
    { name: "description", visible: true, position: 1 },
    { name: "tags", visible: true, position: 2 },
    { name: "status", visible: true, position: 3 },
  ] as Column[];

  /** A comma-separated list of `count` distinct values. */
  const values = (count: number) =>
    Array.from({ length: count }, (_, index) => `v${index}`).join(",");

  it("accepts a list filter holding exactly the most values allowed", async () => {
    const filters = await parseFiltersWithHierarchy(
      `id=matchesAny:${values(MAX_FILTER_LIST_VALUES)}`,
      columns
    );

    expect(filters).toHaveLength(1);
  });

  it.each([
    ["id", "matchesAny"],
    ["description", "containsAny"],
    ["tags", "containsAll"],
    ["tags", "excludeAny"],
    ["status", "in"],
  ])(
    "refuses a %s %s filter that lists more values than allowed",
    async (field, operator) => {
      await expect(
        parseFiltersWithHierarchy(
          `${field}=${operator}:${values(MAX_FILTER_LIST_VALUES + 1)}`,
          columns
        )
      ).rejects.toMatchObject({ status: 400, shouldBeCaptured: false });
    }
  );

  it("refuses a request that repeats a filter past the total allowed", async () => {
    // Each repeat is within the per-filter cap; together they are not.
    const repeats = MAX_FILTER_VALUES_PER_REQUEST / MAX_FILTER_LIST_VALUES + 1;
    const query = Array.from(
      { length: repeats },
      () => `id=matchesAny:${values(MAX_FILTER_LIST_VALUES)}`
    ).join("&");

    await expect(
      parseFiltersWithHierarchy(query, columns)
    ).rejects.toMatchObject({ status: 400, shouldBeCaptured: false });
  });

  it("counts an OPTION list by its options, commas inside an option included", async () => {
    // An OPTION list arrives as a JSON array so an option's text survives.
    const options = Array.from(
      { length: MAX_FILTER_LIST_VALUES },
      (_, index) => `Red, size ${index}`
    );
    const filters = await parseFiltersWithHierarchy(
      new URLSearchParams({
        cf_colour: `containsAny:${JSON.stringify(options)}`,
      }).toString(),
      [
        {
          name: "cf_colour",
          visible: true,
          position: 0,
          cfType: CustomFieldType.OPTION,
        },
      ] as Column[]
    );

    expect(filters).toHaveLength(1);
  });

  it("counts a fixed column by its commas even when it carries an OPTION type", async () => {
    // Column settings are stored per user and can carry any type; only a
    // custom field's list is read as JSON by the query.
    const oneElement = JSON.stringify([values(MAX_FILTER_LIST_VALUES + 1)]);

    await expect(
      parseFiltersWithHierarchy(
        new URLSearchParams({
          description: `containsAny:${oneElement}`,
        }).toString(),
        [
          {
            name: "description",
            visible: true,
            position: 0,
            cfType: CustomFieldType.OPTION,
          },
        ] as Column[]
      )
    ).rejects.toMatchObject({ status: 400 });
  });

  it("still counts a JSON-looking list on a text field by its commas", async () => {
    // The query splits a text list on commas, so JSON brackets bound nothing.
    const oneElement = JSON.stringify([values(MAX_FILTER_LIST_VALUES + 1)]);

    await expect(
      parseFiltersWithHierarchy(
        new URLSearchParams({
          description: `containsAny:${oneElement}`,
        }).toString(),
        columns
      )
    ).rejects.toMatchObject({ status: 400 });
  });

  it("counts an empty OPTION list as a filter toward the request total", async () => {
    // `[]` names no value, but each such filter is still a subquery to build.
    const query = Array.from(
      { length: MAX_FILTER_VALUES_PER_REQUEST + 1 },
      () => "cf_colour=containsAny:[]"
    ).join("&");

    await expect(
      parseFiltersWithHierarchy(query, [
        {
          name: "cf_colour",
          visible: true,
          position: 0,
          cfType: CustomFieldType.OPTION,
        },
      ] as Column[])
    ).rejects.toMatchObject({ status: 400 });
  });

  it("does not count commas inside a single-value filter", async () => {
    // `contains` takes one value, commas and all; only the list operators
    // split on them.
    const filters = await parseFiltersWithHierarchy(
      `description=contains:${values(MAX_FILTER_LIST_VALUES + 1)}`,
      columns
    );

    expect(filters).toHaveLength(1);
  });
});
