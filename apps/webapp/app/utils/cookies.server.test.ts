// @vitest-environment node
/**
 * Tests for the cookie helpers in `cookies.server.ts`.
 *
 * Two groups. The host-only `user-prefs` expiry shim: it clears a leftover
 * host-only cookie and is emitted only when `COOKIE_DOMAIN` is set, because
 * without a domain the real cookie is host-only too and the shim would delete
 * it. And the list filter cookies: what a request saves, restores, cleans and
 * forgets for the simple and the Advanced asset index.
 *
 * @see {@link file://./cookies.server.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  MAX_FILTER_LIST_VALUES,
  MAX_FILTER_VALUES_PER_REQUEST,
} from "~/modules/asset/filter-param";

// why: the shim reads `COOKIE_DOMAIN` per call, so a getter lets each test set
// the deployment shape without re-importing the module under test.
const envMock = vi.hoisted(() => ({ COOKIE_DOMAIN: undefined as unknown }));
vi.mock("./env", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("./env");
  return {
    ...actual,
    get COOKIE_DOMAIN() {
      return envMock.COOKIE_DOMAIN;
    },
  };
});

// why: cookies.server transitively imports asset/utils.server, which
// initializes Prisma at import time. The stand-in validates the
// `operator:value` grammar from the same operator list and splitter.
vi.mock("~/modules/asset/utils.server", async () => {
  const { filterOperatorSchema } = await import(
    "~/components/assets/assets-index/advanced-filters/schema"
  );
  const { splitFilterParam } = await import("~/modules/asset/filter-param");
  return {
    advancedFilterFormatSchema: {
      safeParse: (value: string) => {
        const [operator, filterValue] = splitFilterParam(value);
        return {
          success:
            filterValue !== undefined &&
            filterOperatorSchema.safeParse(operator).success,
        };
      },
    },
  };
});

const { expireHostOnlyUserPrefsCookie } = await import("./cookies.server");
const { isLastAuditDateParam } = await import(
  "~/modules/asset/last-audit-date-access"
);

describe("expireHostOnlyUserPrefsCookie", () => {
  beforeEach(() => {
    envMock.COOKIE_DOMAIN = undefined;
  });

  it("emits nothing when there is no cookie domain", () => {
    // The real cookie is host-only here, so the expiry would delete it. This
    // is the case that silently wiped preferences on every page load.
    expect(expireHostOnlyUserPrefsCookie()).toEqual([]);
  });

  it("expires the host-only leftover when the cookie is domain-scoped", () => {
    envMock.COOKIE_DOMAIN = ".shelf.nu";

    const headers = expireHostOnlyUserPrefsCookie();

    expect(headers).toHaveLength(1);
    const [name, value] = headers[0];
    expect(name).toBe("Set-Cookie");
    expect(value).toContain("Max-Age=0");
    // No Domain attribute: that is what makes it target the OLD cookie and
    // leave the domain-scoped one alone.
    expect(value).not.toMatch(/Domain=/i);
  });
});

const {
  createAdvancedAssetFilterCookie,
  createFilterCookie,
  expireListPreferenceCookies,
  getAdvancedFiltersFromRequest,
  getFiltersFromRequest,
  userPrefs,
} = await import("./cookies.server");

/**
 * Builds a request for a list page carrying the given cookies.
 *
 * @param url - The page URL, with whatever query the person typed
 * @param cookies - Raw `name=value` pairs for the Cookie header
 */
function listRequest(url: string, cookies: string[] = []) {
  return new Request(url, {
    headers: cookies.length ? { Cookie: cookies.join("; ") } : {},
  });
}

/**
 * Reads the value a `Set-Cookie` header stores, the way the next request
 * would send it back.
 *
 * @param setCookieHeader - The serialized `Set-Cookie` value
 */
function storedValue(setCookieHeader: string) {
  return setCookieHeader.split(";")[0];
}

/** The three simple list cookies, each as its index loader configures it. */
const SIMPLE_LISTS = [
  { name: "assetFilter_v2", path: "/" },
  { name: "bookingFilter_v2", path: "/" },
  { name: "kitFilter_v2", path: "/" },
] as const;

describe("filter cookies never keep the workspace a link named", () => {
  it.each(SIMPLE_LISTS)(
    "$name saves the filters without orgId",
    async (cookie) => {
      const { serializedCookie } = await getFiltersFromRequest(
        listRequest("http://localhost/list?orgId=org-2&status=ONGOING"),
        "org-1",
        cookie
      );

      const saved = await createFilterCookie({
        orgId: "org-1",
        ...cookie,
      }).parse(storedValue(serializedCookie as string));
      expect(saved).toBe("status=ONGOING");
    }
  );

  it.each(SIMPLE_LISTS)(
    "$name does not send a person back to the workspace an older cookie names",
    async (cookie) => {
      const stale = storedValue(
        await createFilterCookie({ orgId: "org-1", ...cookie }).serialize(
          "orgId=org-2"
        )
      );

      const { filters, redirectNeeded } = await getFiltersFromRequest(
        listRequest("http://localhost/list", [stale]),
        "org-1",
        cookie
      );

      expect(redirectNeeded).toBe(false);
      expect(filters).toBe("");
    }
  );
});

describe("filter cookies never keep a typed search", () => {
  it.each(SIMPLE_LISTS)(
    "$name saves the column filters and the page size, not the search",
    async (cookie) => {
      const { filters, serializedCookie } = await getFiltersFromRequest(
        listRequest(
          "http://localhost/list?s=ZZ+Test&status=ONGOING&per_page=2&page=3"
        ),
        "org-1",
        cookie
      );

      // The current page still searches: only the remembered copy drops it.
      expect(new URLSearchParams(filters).get("s")).toBe("ZZ Test");

      const saved = await createFilterCookie({
        orgId: "org-1",
        ...cookie,
      }).parse(storedValue(serializedCookie as string));
      expect(new URLSearchParams(saved)).toEqual(
        new URLSearchParams("status=ONGOING&per_page=2")
      );
    }
  );

  it.each(SIMPLE_LISTS)(
    "$name does not restore a search an older cookie still holds",
    async (cookie) => {
      const filterCookie = createFilterCookie({ orgId: "org-1", ...cookie });
      const stale = storedValue(
        await filterCookie.serialize("s=ZZ+Test&status=ONGOING")
      );

      const { filters, redirectNeeded } = await getFiltersFromRequest(
        listRequest("http://localhost/list", [stale]),
        "org-1",
        cookie
      );

      expect(redirectNeeded).toBe(true);
      expect(filters).toBe("status=ONGOING");
    }
  );

  it("does not redirect at all when the old cookie held only a search", async () => {
    const cookie = SIMPLE_LISTS[1];
    const stale = storedValue(
      await createFilterCookie({ orgId: "org-1", ...cookie }).serialize(
        "s=ZZ+Test"
      )
    );

    const { redirectNeeded } = await getFiltersFromRequest(
      listRequest("http://localhost/bookings", [stale]),
      "org-1",
      cookie
    );

    expect(redirectNeeded).toBe(false);
  });

  it("forgets the remembered filters when the URL holds only a search", async () => {
    const cookie = SIMPLE_LISTS[1];
    const filterCookie = createFilterCookie({ orgId: "org-1", ...cookie });
    const remembered = storedValue(
      await filterCookie.serialize("status=ONGOING")
    );

    const { serializedCookie } = await getFiltersFromRequest(
      listRequest("http://localhost/bookings?s=foo", [remembered]),
      "org-1",
      cookie
    );

    // Otherwise the next plain visit restores a status the URL dropped.
    expect(serializedCookie).toMatch(/^org-1_bookingFilter_v2=;.*Max-Age=0/);
    expect(serializedCookie).toMatch(/Path=\//);
  });

  it("writes nothing for a search-only URL when nothing is remembered", async () => {
    const { serializedCookie } = await getFiltersFromRequest(
      listRequest("http://localhost/bookings?s=foo"),
      "org-1",
      SIMPLE_LISTS[1]
    );

    expect(serializedCookie).toBeNull();
  });

  // Advanced mode: no configured columns, so `status` passes through as a
  // plain param and the test needs no column-format validation.
  const settings = { columns: [] } as never;

  it("the Advanced assets cookie saves the filters, not the search", async () => {
    const { serializedCookie } = await getAdvancedFiltersFromRequest(
      listRequest("http://localhost/assets?s=laptop&status=is:AVAILABLE"),
      "org-1",
      settings
    );

    const saved = await createAdvancedAssetFilterCookie("org-1").parse(
      storedValue(serializedCookie as string)
    );
    expect(new URLSearchParams(saved)).toEqual(
      new URLSearchParams("status=is:AVAILABLE")
    );
  });

  it("the Advanced assets cookie does not restore an older saved search", async () => {
    const stale = storedValue(
      await createAdvancedAssetFilterCookie("org-1").serialize(
        "s=laptop&status=is:AVAILABLE"
      )
    );

    const { filters, redirectNeeded } = await getAdvancedFiltersFromRequest(
      listRequest("http://localhost/assets", [stale]),
      "org-1",
      settings
    );

    expect(redirectNeeded).toBe(true);
    expect(filters).toBe("status=is%3AAVAILABLE");
  });

  it("drops params the caller may not use from the URL and the saved cookie", async () => {
    const { filters, redirectNeeded, serializedCookie } =
      await getAdvancedFiltersFromRequest(
        listRequest(
          "http://localhost/assets?lastAuditDate=isEmpty:&status=is:AVAILABLE&sortBy=lastAuditDate:asc&sortBy=name:desc"
        ),
        "org-1",
        settings,
        isLastAuditDateParam
      );

    expect(redirectNeeded).toBe(true);
    expect(new URLSearchParams(filters)).toEqual(
      new URLSearchParams("status=is:AVAILABLE&sortBy=name:desc")
    );
    // The redirect itself saves nothing.
    expect(serializedCookie).toBeUndefined();

    // The cleaned URL the redirect lands on is what gets saved.
    const landed = await getAdvancedFiltersFromRequest(
      listRequest(`http://localhost/assets?${filters}`),
      "org-1",
      settings,
      isLastAuditDateParam
    );
    expect(landed.redirectNeeded).toBe(false);
    const saved = await createAdvancedAssetFilterCookie("org-1").parse(
      storedValue(landed.serializedCookie as string)
    );
    expect(new URLSearchParams(saved)).toEqual(
      new URLSearchParams("status=is:AVAILABLE&sortBy=name:desc")
    );
  });

  it("forgets the remembered view when the URL is cleaned down to nothing", async () => {
    // A parameterless landing would otherwise restore the remembered view in
    // place of the unfiltered index the cleaned URL stands for.
    const remembered = storedValue(
      await createAdvancedAssetFilterCookie("org-1").serialize(
        "status=is:AVAILABLE"
      )
    );

    const { filters, redirectNeeded, serializedCookie } =
      await getAdvancedFiltersFromRequest(
        listRequest("http://localhost/assets?lastAuditDate=isEmpty:", [
          remembered,
        ]),
        "org-1",
        settings,
        isLastAuditDateParam
      );

    expect(redirectNeeded).toBe(true);
    expect(filters).toBe("");
    expect(serializedCookie).toMatch(
      /^org-1_advancedAssetFilter_v2=;.*Max-Age=0/
    );
  });

  it("leaves the remembered view alone while a URL is only being redirected", async () => {
    // The view behind the redirect has not been accepted by the query yet.
    const remembered = storedValue(
      await createAdvancedAssetFilterCookie("org-1").serialize(
        "status=is:AVAILABLE"
      )
    );

    const { redirectNeeded, serializedCookie } =
      await getAdvancedFiltersFromRequest(
        listRequest(
          "http://localhost/assets?lastAuditDate=isEmpty:&type=is:INDIVIDUAL",
          [remembered]
        ),
        "org-1",
        settings,
        isLastAuditDateParam
      );

    expect(redirectNeeded).toBe(true);
    expect(serializedCookie).toBeUndefined();
  });

  it("drops params the caller may not use from a restored cookie", async () => {
    const remembered = storedValue(
      await createAdvancedAssetFilterCookie("org-1").serialize(
        "lastAuditDate=before:2026-01-01&status=is:AVAILABLE"
      )
    );

    const { filters } = await getAdvancedFiltersFromRequest(
      listRequest("http://localhost/assets", [remembered]),
      "org-1",
      settings,
      isLastAuditDateParam
    );

    expect(filters).toBe("status=is%3AAVAILABLE");
  });

  it("the Advanced assets cookie is forgotten when the URL holds only a search", async () => {
    const remembered = storedValue(
      await createAdvancedAssetFilterCookie("org-1").serialize(
        "status=is:AVAILABLE"
      )
    );

    const { serializedCookie } = await getAdvancedFiltersFromRequest(
      listRequest("http://localhost/assets?s=laptop", [remembered]),
      "org-1",
      settings
    );

    expect(serializedCookie).toMatch(
      /^org-1_advancedAssetFilter_v2=;.*Max-Age=0/
    );
  });
});

describe("a link to exact assets is a visit, not a remembered filter", () => {
  const cookie = SIMPLE_LISTS[0];
  const settings = { columns: [] } as never;
  const linked = "http://localhost/assets?id=matchesAny:a1,a2&archived=all";

  it("the simple assets cookie is left as it was", async () => {
    const remembered = storedValue(
      await createFilterCookie({ orgId: "org-1", ...cookie }).serialize(
        "status=AVAILABLE"
      )
    );

    const { filters, serializedCookie } = await getFiltersFromRequest(
      listRequest(linked, [remembered]),
      "org-1",
      cookie
    );

    // The linked list is still answered as typed.
    expect(new URLSearchParams(filters).get("id")).toBe("matchesAny:a1,a2");
    expect(serializedCookie).toBeNull();
  });

  it("the Advanced assets cookie is left as it was", async () => {
    const { filters, serializedCookie } = await getAdvancedFiltersFromRequest(
      listRequest(linked),
      "org-1",
      settings
    );

    expect(new URLSearchParams(filters).get("id")).toBe("matchesAny:a1,a2");
    expect(serializedCookie).toBeUndefined();
  });

  it("an older cookie that holds an id filter is restored without it", async () => {
    const stale = storedValue(
      await createFilterCookie({ orgId: "org-1", ...cookie }).serialize(
        "id=matchesAny:a1,a2&status=AVAILABLE"
      )
    );

    const { filters, redirectNeeded } = await getFiltersFromRequest(
      listRequest("http://localhost/assets", [stale]),
      "org-1",
      cookie
    );

    expect(redirectNeeded).toBe(true);
    expect(filters).toBe("status=AVAILABLE");
  });
});

describe("the Advanced assets index reads simple-mode filter links", () => {
  const settings = {
    columns: [{ name: "category" }, { name: "tags" }, { name: "custody" }],
  } as never;

  /** Normalizes a URL query and returns the params the redirect lands on. */
  async function normalized(query: string) {
    const { filters, redirectNeeded } = await getAdvancedFiltersFromRequest(
      listRequest(`http://localhost/assets?${query}`),
      "org-1",
      settings
    );
    return { params: new URLSearchParams(filters), redirectNeeded };
  }

  it("promotes a bare column value to `is`", async () => {
    const { params, redirectNeeded } = await normalized("category=cat-1");

    expect(redirectNeeded).toBe(true);
    expect(params).toEqual(new URLSearchParams("category=is:cat-1"));
  });

  it("translates `tag` to the tags column", async () => {
    const { params } = await normalized("tag=tag-1");

    expect(params).toEqual(new URLSearchParams("tags=contains:tag-1"));
  });

  it("translates `teamMember` to the custody column", async () => {
    const { params } = await normalized("teamMember=tm-1");

    expect(params).toEqual(new URLSearchParams("custody=is:tm-1"));
  });

  it("matches any of several values, like the simple index", async () => {
    const { params } = await normalized(
      "tag=tag-1&tag=tag-2&teamMember=tm-1&teamMember=tm-2"
    );

    expect(params).toEqual(
      new URLSearchParams(
        "tags=containsAny:tag-1,tag-2&custody=containsAny:tm-1,tm-2"
      )
    );
  });

  it("keeps other filters alongside the translated ones", async () => {
    const { params } = await normalized("tag=tag-1&status=is:AVAILABLE&page=2");

    expect(params.get("tags")).toBe("contains:tag-1");
    expect(params.get("status")).toBe("is:AVAILABLE");
    expect(params.get("page")).toBe("2");
  });

  it("drops blank and operator-form values of a simple-only key", async () => {
    const { params } = await normalized("tag=&teamMember=is:tm-1");

    expect(params.toString()).toBe("");
  });

  it("translates a simple-mode key restored from the saved filters", async () => {
    const saved = storedValue(
      await createAdvancedAssetFilterCookie("org-1").serialize("tag=tag-1")
    );

    const { filters } = await getAdvancedFiltersFromRequest(
      listRequest("http://localhost/assets", [saved]),
      "org-1",
      settings
    );

    expect(new URLSearchParams(filters)).toEqual(
      new URLSearchParams("tags=contains:tag-1")
    );
  });

  it("leaves an already-Advanced URL untouched", async () => {
    const { params, redirectNeeded } = await normalized(
      "tags=contains:tag-1&custody=is:tm-1"
    );

    expect(redirectNeeded).toBe(false);
    expect(params).toEqual(
      new URLSearchParams("tags=contains:tag-1&custody=is:tm-1")
    );
  });
});

describe("the Advanced assets cookie never keeps a filter list the query refuses", () => {
  const settings = { columns: [{ name: "tags" }, { name: "type" }] } as never;

  /** The filters the cookie holds after answering `query`. */
  const savedAfter = async (query: string) => {
    const { serializedCookie } = await getAdvancedFiltersFromRequest(
      listRequest(`http://localhost/assets?${query}`),
      "org-1",
      settings
    );
    return new URLSearchParams(
      await createAdvancedAssetFilterCookie("org-1").parse(
        storedValue(serializedCookie as string)
      )
    );
  };

  /** A comma-separated list of `count` values. */
  const values = (count: number) =>
    Array.from({ length: count }, (_, index) => `t${index}`).join(",");

  it("saves only the filters within the per-filter limit", async () => {
    // Restoring the long list would put its 400 back on every visit to the
    // list, with no page left to clear it from.
    const saved = await savedAfter(
      `tags=containsAny:${values(
        MAX_FILTER_LIST_VALUES + 1
      )}&type=is:INDIVIDUAL`
    );

    expect(saved).toEqual(new URLSearchParams("type=is:INDIVIDUAL"));
  });

  it("keeps an OPTION list at the limit whose options hold commas", async () => {
    const options = Array.from(
      { length: MAX_FILTER_LIST_VALUES },
      (_, index) => `Red, size ${index}`
    );
    const query = new URLSearchParams({
      cf_colour: `containsAny:${JSON.stringify(options)}`,
    }).toString();

    const { serializedCookie } = await getAdvancedFiltersFromRequest(
      listRequest(`http://localhost/assets?${query}`),
      "org-1",
      { columns: [{ name: "cf_colour", cfType: "OPTION" }] } as never
    );

    const saved = new URLSearchParams(
      await createAdvancedAssetFilterCookie("org-1").parse(
        storedValue(serializedCookie as string)
      )
    );
    expect(saved.get("cf_colour")).toContain("Red, size 0");
  });

  it("drops an over-limit list on a fixed column that carries an OPTION type", async () => {
    const oneElement = JSON.stringify([values(MAX_FILTER_LIST_VALUES + 1)]);
    const query = new URLSearchParams({
      tags: `containsAny:${oneElement}`,
      type: "is:INDIVIDUAL",
    }).toString();

    const { serializedCookie } = await getAdvancedFiltersFromRequest(
      listRequest(`http://localhost/assets?${query}`),
      "org-1",
      {
        columns: [{ name: "tags", cfType: "OPTION" }, { name: "type" }],
      } as never
    );

    const saved = new URLSearchParams(
      await createAdvancedAssetFilterCookie("org-1").parse(
        storedValue(serializedCookie as string)
      )
    );
    expect(saved).toEqual(new URLSearchParams("type=is:INDIVIDUAL"));
  });

  it("saves nothing when the filters together pass the request limit", async () => {
    const repeats = MAX_FILTER_VALUES_PER_REQUEST / MAX_FILTER_LIST_VALUES + 1;
    const query = Array.from(
      { length: repeats },
      () => `tags=containsAny:${values(MAX_FILTER_LIST_VALUES)}`
    ).join("&");

    const { serializedCookie } = await getAdvancedFiltersFromRequest(
      listRequest(`http://localhost/assets?${query}`),
      "org-1",
      settings
    );

    // With no filters worth keeping and none saved before, no cookie is set.
    expect(serializedCookie).toBeFalsy();
  });
});

describe("the Advanced assets cookie never keeps an enum value the query rejects", () => {
  const settings = { columns: [{ name: "status" }, { name: "type" }] } as never;

  it("answers the bad URL as typed but saves only the valid filters", async () => {
    const { filters, serializedCookie } = await getAdvancedFiltersFromRequest(
      listRequest(
        "http://localhost/assets?status=is:ARCHIVED&type=is:INDIVIDUAL"
      ),
      "org-1",
      settings
    );

    // The query still sees the bad value, so the person gets the 400 that
    // explains it.
    expect(new URLSearchParams(filters).get("status")).toBe("is:ARCHIVED");
    const saved = await createAdvancedAssetFilterCookie("org-1").parse(
      storedValue(serializedCookie as string)
    );
    expect(new URLSearchParams(saved)).toEqual(
      new URLSearchParams("type=is:INDIVIDUAL")
    );
  });

  it("keeps the saved filters when a bad value arrives in a URL that is redirected", async () => {
    // The simple-grammar value is rewritten with a redirect. The query refuses
    // the URL it lands on, so the remembered view must still be there.
    const remembered = storedValue(
      await createAdvancedAssetFilterCookie("org-1").serialize(
        "status=is:AVAILABLE"
      )
    );

    const { redirectNeeded, serializedCookie } =
      await getAdvancedFiltersFromRequest(
        listRequest("http://localhost/assets?status=ARCHIVED", [remembered]),
        "org-1",
        settings
      );

    expect(redirectNeeded).toBe(true);
    expect(serializedCookie).toBeUndefined();
  });

  it("forgets the saved filters when the bad value was all the URL held", async () => {
    const remembered = storedValue(
      await createAdvancedAssetFilterCookie("org-1").serialize(
        "status=is:AVAILABLE"
      )
    );

    const { serializedCookie } = await getAdvancedFiltersFromRequest(
      listRequest("http://localhost/assets?status=is:ARCHIVED", [remembered]),
      "org-1",
      settings
    );

    expect(serializedCookie).toMatch(
      /^org-1_advancedAssetFilter_v2=;.*Max-Age=0/
    );
  });

  it("drops a containsAny filter when any of its values is rejected", async () => {
    // The query rejects the whole filter, so none of it is worth remembering.
    const { serializedCookie } = await getAdvancedFiltersFromRequest(
      listRequest(
        "http://localhost/assets?status=containsAny:AVAILABLE,archived&type=is:INDIVIDUAL"
      ),
      "org-1",
      settings
    );

    const saved = await createAdvancedAssetFilterCookie("org-1").parse(
      storedValue(serializedCookie as string)
    );
    expect(new URLSearchParams(saved)).toEqual(
      new URLSearchParams("type=is:INDIVIDUAL")
    );
  });

  it("keeps an enum filter whose values are all accepted", async () => {
    const { serializedCookie } = await getAdvancedFiltersFromRequest(
      listRequest(
        "http://localhost/assets?status=containsAny:AVAILABLE,IN_CUSTODY&type=isNot:INDIVIDUAL"
      ),
      "org-1",
      settings
    );

    const saved = await createAdvancedAssetFilterCookie("org-1").parse(
      storedValue(serializedCookie as string)
    );
    expect(new URLSearchParams(saved)).toEqual(
      new URLSearchParams(
        "status=containsAny:AVAILABLE,IN_CUSTODY&type=isNot:INDIVIDUAL"
      )
    );
  });

  it("restores a cookie that already holds a rejected value without it", async () => {
    const stuck = storedValue(
      await createAdvancedAssetFilterCookie("org-1").serialize(
        "status=is:ARCHIVED&type=is:INDIVIDUAL"
      )
    );

    const { filters, redirectNeeded, serializedCookie } =
      await getAdvancedFiltersFromRequest(
        listRequest("http://localhost/assets", [stuck]),
        "org-1",
        settings
      );

    expect(redirectNeeded).toBe(true);
    expect(new URLSearchParams(filters)).toEqual(
      new URLSearchParams("type=is:INDIVIDUAL")
    );
    const saved = await createAdvancedAssetFilterCookie("org-1").parse(
      storedValue(serializedCookie as string)
    );
    expect(new URLSearchParams(saved)).toEqual(
      new URLSearchParams("type=is:INDIVIDUAL")
    );
  });

  it("restores nothing when the rejected value was all the cookie held", async () => {
    const stuck = storedValue(
      await createAdvancedAssetFilterCookie("org-1").serialize(
        "status=is:ARCHIVED"
      )
    );

    const { filters, redirectNeeded, serializedCookie } =
      await getAdvancedFiltersFromRequest(
        listRequest("http://localhost/assets", [stuck]),
        "org-1",
        settings
      );

    expect(redirectNeeded).toBe(false);
    expect(filters).toBeUndefined();
    expect(serializedCookie).toMatch(
      /^org-1_advancedAssetFilter_v2=;.*Max-Age=0/
    );
  });

  it("does not rewrite a restored cookie that needed no cleaning", async () => {
    const remembered = storedValue(
      await createAdvancedAssetFilterCookie("org-1").serialize(
        "status=is:AVAILABLE"
      )
    );

    const { serializedCookie } = await getAdvancedFiltersFromRequest(
      listRequest("http://localhost/assets", [remembered]),
      "org-1",
      settings
    );

    expect(serializedCookie).toBeUndefined();
  });
});

describe("filter cookies keep the Out of service status filter", () => {
  it("the simple assets cookie remembers status=OUT_OF_SERVICE and restores it", async () => {
    const cookie = SIMPLE_LISTS[0];
    const { serializedCookie } = await getFiltersFromRequest(
      listRequest("http://localhost/assets?status=OUT_OF_SERVICE"),
      "org-1",
      cookie
    );
    const filterCookie = createFilterCookie({ orgId: "org-1", ...cookie });
    expect(
      await filterCookie.parse(storedValue(serializedCookie as string))
    ).toBe("status=OUT_OF_SERVICE");

    const { filters, redirectNeeded } = await getFiltersFromRequest(
      listRequest("http://localhost/assets", [
        storedValue(serializedCookie as string),
      ]),
      "org-1",
      cookie
    );
    expect(redirectNeeded).toBe(true);
    expect(filters).toBe("status=OUT_OF_SERVICE");
  });

  it("the Advanced assets cookie saves a simple-grammar link to Out of service as `is`", async () => {
    const statusColumn = { columns: [{ name: "status" }] } as never;
    const { filters } = await getAdvancedFiltersFromRequest(
      listRequest("http://localhost/assets?status=OUT_OF_SERVICE"),
      "org-1",
      statusColumn
    );

    expect(new URLSearchParams(filters)).toEqual(
      new URLSearchParams("status=is:OUT_OF_SERVICE")
    );
    // The rewritten URL the redirect lands on is the request that saves.
    const { serializedCookie } = await getAdvancedFiltersFromRequest(
      listRequest(`http://localhost/assets?${filters}`),
      "org-1",
      statusColumn
    );
    const saved = await createAdvancedAssetFilterCookie("org-1").parse(
      storedValue(serializedCookie as string)
    );
    expect(new URLSearchParams(saved)).toEqual(
      new URLSearchParams("status=is:OUT_OF_SERVICE")
    );
  });

  it("the Advanced assets cookie restores a list holding Out of service unchanged", async () => {
    const remembered = storedValue(
      await createAdvancedAssetFilterCookie("org-1").serialize(
        "status=containsAny:AVAILABLE,OUT_OF_SERVICE"
      )
    );

    const { filters, redirectNeeded, serializedCookie } =
      await getAdvancedFiltersFromRequest(
        listRequest("http://localhost/assets", [remembered]),
        "org-1",
        { columns: [{ name: "status" }] } as never
      );

    expect(redirectNeeded).toBe(true);
    expect(new URLSearchParams(filters)).toEqual(
      new URLSearchParams("status=containsAny:AVAILABLE,OUT_OF_SERVICE")
    );
    // Nothing needed cleaning, so the cookie is not rewritten.
    expect(serializedCookie).toBeUndefined();
  });
});

describe("expireListPreferenceCookies", () => {
  beforeEach(() => {
    envMock.COOKIE_DOMAIN = undefined;
  });

  /**
   * Collects the cookie names the headers expire.
   *
   * @param headers - The `Set-Cookie` tuples returned by the helper
   */
  function expiredNames(headers: Array<[string, string]>) {
    return headers
      .filter(([, value]) => /Max-Age=0/i.test(value))
      .map(([, value]) => value.split("=")[0]);
  }

  it("expires every list filter cookie of every workspace and the user prefs", async () => {
    const headers = await expireListPreferenceCookies(
      listRequest("http://localhost/logout", [
        "org-1_assetFilter_v2=YQ%3D%3D",
        "org-1_advancedAssetFilter_v2=YQ%3D%3D",
        "org-2_bookingFilter_v2=YQ%3D%3D",
        "org-3_kitFilter_v2=YQ%3D%3D",
        "user-prefs=eyJwZXJQYWdlIjoyfQ%3D%3D",
        "__session=keep-me",
        "selected-organization-id=org-1",
      ]),
      { event: "sign-out" }
    );

    expect(headers.every(([name]) => name === "Set-Cookie")).toBe(true);
    expect(expiredNames(headers).sort()).toEqual(
      [
        "org-1_advancedAssetFilter_v2",
        "org-1_assetFilter_v2",
        "org-2_bookingFilter_v2",
        "org-3_kitFilter_v2",
        "user-prefs",
      ].sort()
    );
    // Filter cookies live on the root path; an expiry on any other path
    // would leave them in place.
    headers
      .filter(([, value]) => value.includes("Filter_v2"))
      .forEach(([, value]) => expect(value).toMatch(/Path=\//));
  });

  it("also expires the host-only user prefs leftover when the cookie is domain-scoped", async () => {
    envMock.COOKIE_DOMAIN = ".shelf.nu";

    const headers = await expireListPreferenceCookies(
      listRequest("http://localhost/logout", ["user-prefs=x"]),
      { event: "sign-out" }
    );

    // One expiry for the real cookie, one for the host-only leftover.
    expect(expiredNames(headers)).toEqual(["user-prefs", "user-prefs"]);
  });

  it("sends nothing when the browser remembers no list settings", async () => {
    const headers = await expireListPreferenceCookies(
      listRequest("http://localhost/logout", ["__session=keep-me"]),
      { event: "sign-out" }
    );

    expect(headers).toEqual([]);
  });

  /**
   * Reads the user prefs a `Set-Cookie` value stores.
   *
   * @param headers - The `Set-Cookie` tuples returned by the helper
   */
  async function storedUserPrefs(headers: Array<[string, string]>) {
    const header = headers.find(([, value]) => value.startsWith("user-prefs="));
    return userPrefs.parse(storedValue(header?.[1] ?? ""));
  }

  it("on sign-in keeps the person's own UI choices and forgets the page size", async () => {
    const prefs = storedValue(
      await userPrefs.serialize({
        perPage: 2,
        minimizedSidebar: true,
        skipOnboardingChecklist: "skipped",
      })
    );

    const headers = await expireListPreferenceCookies(
      listRequest("http://localhost/login", [
        "org-1_bookingFilter_v2=YQ%3D%3D",
        prefs,
      ]),
      { event: "sign-in" }
    );

    expect(expiredNames(headers)).toEqual(["org-1_bookingFilter_v2"]);
    expect(await storedUserPrefs(headers)).toEqual({
      minimizedSidebar: true,
      skipOnboardingChecklist: "skipped",
    });
  });

  it("on sign-in expires the user prefs when the page size was all they held", async () => {
    const prefs = storedValue(await userPrefs.serialize({ perPage: 2 }));

    const headers = await expireListPreferenceCookies(
      listRequest("http://localhost/login", [prefs]),
      { event: "sign-in" }
    );

    expect(expiredNames(headers)).toEqual(["user-prefs"]);
  });

  it("on sign-out expires the person's UI choices too", async () => {
    const prefs = storedValue(
      await userPrefs.serialize({ perPage: 2, minimizedSidebar: true })
    );

    const headers = await expireListPreferenceCookies(
      listRequest("http://localhost/logout", [prefs]),
      { event: "sign-out" }
    );

    expect(expiredNames(headers)).toEqual(["user-prefs"]);
  });
});

const { initializePerPageCookieOnLayout, updateCookieWithPerPage } =
  await import("./cookies.server");

/**
 * Builds a request whose `user-prefs` cookie holds the given page size.
 *
 * @param perPage - The stored page size, or undefined for no cookie
 */
async function prefsRequest(perPage?: number) {
  const cookie =
    perPage === undefined
      ? []
      : [storedValue(await userPrefs.serialize({ perPage }))];
  return listRequest("http://localhost/locations", cookie);
}

describe("the remembered page size is always one the list offers", () => {
  it("saves a size the per-page menu offers", async () => {
    const cookie = await updateCookieWithPerPage(await prefsRequest(20), 50);

    expect(cookie.perPage).toBe(50);
  });

  it("ignores a size from the URL the menu does not offer", async () => {
    const cookie = await updateCookieWithPerPage(await prefsRequest(50), 3);

    // The person's own choice stands.
    expect(cookie.perPage).toBe(50);
  });

  it("puts a stuck unsupported size back to the default", async () => {
    const cookie = await updateCookieWithPerPage(await prefsRequest(2), 0);

    expect(cookie.perPage).toBe(20);
  });

  it("starts at the default when nothing is stored", async () => {
    const cookie = await updateCookieWithPerPage(await prefsRequest(), 0);

    expect(cookie.perPage).toBe(20);
  });

  it("the layout also puts a stuck size back to the default", async () => {
    const cookie = await initializePerPageCookieOnLayout(await prefsRequest(2));

    expect(cookie.perPage).toBe(20);
  });

  it("the layout keeps a supported size", async () => {
    const cookie = await initializePerPageCookieOnLayout(
      await prefsRequest(100)
    );

    expect(cookie.perPage).toBe(100);
  });
});
