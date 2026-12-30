import type { AssetIndexSettings } from "@prisma/client";
import { createCookie } from "react-router"; // or cloudflare/deno

import type { Cookie } from "react-router";
import type { AllowedPathname } from "~/hooks/search-params";
import {
  ADVANCED_ASSET_FILTER_COOKIE_SUFFIX,
  ALLOWED_FILTER_PATHNAMES,
  cleanParamsForFilterCookie,
  namesExactRecords,
} from "~/hooks/search-params";
import { hasUnknownEnumFilterValue } from "~/modules/asset/enum-filter-values";
import {
  countFilterValues,
  MAX_FILTER_LIST_VALUES,
  MAX_FILTER_VALUES_PER_REQUEST,
  splitFilterParam,
} from "~/modules/asset/filter-param";
import { advancedFilterFormatSchema } from "~/modules/asset/utils.server";
import type { Column } from "~/modules/asset-index-settings/helpers";
import { COOKIE_DOMAIN } from "./env";
import { getCurrentSearchParams } from "./http.server";
import { DEFAULT_PER_PAGE, isPerPageOption } from "./per-page";

// find cookie by name from request headers
export function getCookie(name: string, headers: Headers) {
  const cookie = headers.get("cookie");
  if (!cookie) return null;

  const match = cookie.match(new RegExp(`(^| )${name}=([^;]+)`));
  if (match) return match[2];
}

/**
 * Parse a cookie from a request
 * This function takes a cookie object and a request, and attempts to parse the cookie from the request headers.
 * If the cookie is not found or cannot be parsed, it returns null.
 * If the cookie is successfully parsed, it returns the parsed value.
 * @param cookie - The cookie object to parse
 * @param request - The request object containing headers
 * @returns The parsed cookie value or null if parsing fails
 */
export async function parseCookie<T>(
  cookie: Cookie,
  request: Request
): Promise<T | null> {
  const cookieHeader = request.headers.get("Cookie");
  const result = await cookie.parse(cookieHeader).catch(() => null);

  if (!result) {
    return null;
  }

  return result;
}

/**
 * Serialize a cookie for a response
 *
 */
export async function serializeCookie<T>(cookie: Cookie, value: T | null) {
  return cookie.serialize(value).catch(() => "");
}

/**
 * Serialize a cookie for deletion
 *
 */
export async function destroyCookie(cookie: Cookie) {
  return cookie.serialize("", { maxAge: 0 }).catch(() => "");
}

export function setCookie(cookieValue: string): [string, string] {
  return ["Set-Cookie", cookieValue];
}

/**
 * MOBILE SSO PKCE CHALLENGE COOKIE
 *
 * Carries the PKCE `code_challenge` (S256) across the native-app SSO round-trip.
 * A PKCE-capable companion build appends `?code_challenge=…` when it opens
 * `/sso-login`; the loader stashes it here so it survives the browser-session
 * redirect chain (Supabase → IdP → `/oauth/callback/mobile`), where it is bound
 * to the minted auth code and then cleared. HttpOnly + short-lived: it only
 * needs to outlive one SSO login. The value is a non-secret hash, so it is not
 * signed — tampering only breaks the attacker's own exchange.
 *
 * @see apps/webapp/app/routes/_auth+/sso-login.tsx — sets it
 * @see apps/webapp/app/routes/_auth+/oauth.callback_.mobile.tsx — reads + clears it
 */
export const mobilePkceChallengeCookie = createCookie("mobile_pkce_challenge", {
  path: "/",
  httpOnly: true,
  sameSite: "lax",
  secure: process.env.NODE_ENV === "production",
  maxAge: 60 * 10, // 10 min — must outlive the IdP login + the redirect chain
});

/**
 * SSO CODE VERIFIER COOKIE
 *
 * Holds the PKCE code verifier of an SSO sign-in this browser started, from
 * `/sso-login` until the callback trades Supabase's `?code=` for the session.
 * It is the secret half of the pair, so it is HttpOnly and lives only as long
 * as one sign-in. `sameSite: "lax"` because the browser arrives at the
 * callback through a top-level redirect from Supabase.
 *
 * Scoped to `/oauth`, never `/oauth/callback`: the callback pages post through
 * React Router, which sends the request to `/oauth/callback.data` (and
 * `/oauth/callback/mobile.data`), and a cookie scoped to `/oauth/callback` is
 * not sent there.
 *
 * @see apps/webapp/app/modules/auth/sso-pkce.server.ts
 */
export const ssoCodeVerifierCookie = createCookie("sso_code_verifier", {
  path: "/oauth",
  httpOnly: true,
  sameSite: "lax",
  secure: process.env.NODE_ENV === "production",
  maxAge: 60 * 10, // must outlive the IdP login and the redirect chain
});

/**
 * The `Set-Cookie` value that stores a sign-in's code verifier.
 *
 * @param codeVerifier - The verifier `startSsoSignIn` returned
 * @returns The header value
 */
export function setSsoCodeVerifier(codeVerifier: string) {
  return ssoCodeVerifierCookie.serialize(codeVerifier);
}

/**
 * The `Set-Cookie` value that removes the code verifier once a callback has
 * used it or given up on it, so it is never presented twice.
 *
 * @returns The header value
 */
export function clearSsoCodeVerifier() {
  return ssoCodeVerifierCookie.serialize("", { maxAge: 0 });
}

/**
 * ACCOUNT SETUP REMINDER COOKIE
 *
 * Remembers, for this browser, until when the signed-in person's two-factor
 * reminder stays hidden, so the layout skips the database read on every page
 * load until then. The `AccountSetupReminder` row stays the source of truth:
 * without the cookie (another browser, cleared cookies) the layout reads the
 * row and writes the cookie again. It carries the user id, so another account
 * signed in on the same browser is never hidden by it.
 *
 * Not signed: changing it can only hide the holder's own reminder, never show
 * it early or affect anyone else.
 *
 * @see apps/webapp/app/modules/auth/mfa/setup-prompt.server.ts
 */
export const accountSetupReminderCookie = createCookie(
  "account-setup-reminder",
  {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
  }
);

/** USER PREFS COOKIE */

export const userPrefs = createCookie("user-prefs", {
  maxAge: 604_800, // one week
  sameSite: "lax" as const,
  domain: COOKIE_DOMAIN, // e.g. ".shelf.nu" — lets the marketing site detect signed-in users
});

/**
 * Expires the old host-only `user-prefs` cookie left over from before the
 * `domain` attribute was added, so a browser does not carry two cookies of the
 * same name for up to 7 days.
 *
 * Only emitted when {@link COOKIE_DOMAIN} is set. Without a domain the real
 * cookie IS host-only, so this would delete the very cookie the same response
 * is writing — which is every deployment that leaves `COOKIE_DOMAIN` unset,
 * local development included, where it silently discards every user preference
 * on each page load.
 *
 * Returns a list so a caller can spread it and emit nothing at all.
 *
 * @returns The expiry header, or an empty list when there is nothing to expire
 * @TODO Can be removed once every session predating the domain attribute has
 * aged out (the cookie's own lifetime is a week).
 */
export function expireHostOnlyUserPrefsCookie(): Array<[string, string]> {
  if (!COOKIE_DOMAIN) {
    return [];
  }

  return [["Set-Cookie", "user-prefs=; Path=/; Max-Age=0; SameSite=Lax"]];
}

/**
 * Resolves the page size to remember for a list request.
 *
 * A `per_page` from the URL is remembered only when the per-page menu offers
 * it. Otherwise the stored size stands, and a stored size the menu does not
 * offer falls back to the default.
 *
 * @param request - The list request, carrying the `user-prefs` cookie
 * @param perPageParam - `per_page` from the URL, 0 when absent
 * @returns The `user-prefs` value to serialize back, with a supported `perPage`
 */
export async function updateCookieWithPerPage(
  request: Request,
  perPageParam: number
) {
  const cookieHeader = request.headers.get("Cookie");
  const cookie = (await userPrefs.parse(cookieHeader)) || {};

  if (isPerPageOption(perPageParam)) {
    cookie.perPage = perPageParam;
  } else if (!isPerPageOption(cookie.perPage)) {
    cookie.perPage = DEFAULT_PER_PAGE;
  }
  return cookie;
}

/**
 * Makes sure `user-prefs` holds a supported page size on every page load, so
 * a missing or unsupported value is replaced with the default.
 *
 * @param request - The layout request, carrying the `user-prefs` cookie
 * @returns The `user-prefs` value to serialize back
 */
export async function initializePerPageCookieOnLayout(request: Request) {
  const cookieHeader = request.headers.get("Cookie");
  const cookie = (await userPrefs.parse(cookieHeader)) || {};
  if (!isPerPageOption(cookie.perPage)) {
    cookie.perPage = DEFAULT_PER_PAGE;
  }
  return cookie;
}

/**
 * Attributes every list filter cookie is written with. Expiring one must use
 * the same path, so {@link expireFilterCookie} reads them from here too.
 *
 * No secrets: filter cookies are UI preferences, and unsigned cookies work
 * with RR7 single fetch.
 */
const FILTER_COOKIE_OPTIONS = {
  sameSite: "lax",
  secure: process.env.NODE_ENV === "production",
  maxAge: 60 * 60 * 24 * 365, // 1 year
} as const;

/**
 * Index FILTER COOKIE
 * This cookie is used to store the current search params for an index page.
 * It is used to persist filters across page loads. It never holds the typed
 * search, and signing out or in expires it (see {@link expireListPreferenceCookies}).
 * It is created with a 1 year max age and is stored in the root path of the organization.
 * The cookie is created with the organization ID and filter name to avoid conflicts between different organizations.
 * IMPORTANT: When using this to add new cookies, make sure to update ALLOWED_FILTER_PATHNAMES in useSearchParams hook
 *
 * @param orgId - The organization ID to create the cookie for
 * @param name - The name of the filter to create the cookie for
 * @param path - The path to set the cookie for, typically the root of the organization
 * @returns A cookie object that can be used to serialize and parse the filter data
 */
export const createFilterCookie = ({
  orgId,
  name,
  path,
}: {
  orgId: string;
  name: string;
  path: string;
}) => createCookie(`${orgId}_${name}`, { ...FILTER_COOKIE_OPTIONS, path });

/**
 * Serializes the expiry of a root-path list filter cookie.
 *
 * @param name - The full cookie name (`<orgId>_<suffix>`)
 * @returns The `Set-Cookie` value that deletes it
 */
function expireFilterCookie(name: string) {
  return createCookie(name, { ...FILTER_COOKIE_OPTIONS, path: "/" }).serialize(
    "",
    { maxAge: 0 }
  );
}

/**
 * Names of the cookies a request carries.
 *
 * @param cookieHeader - The request's Cookie header
 */
function getCookieNames(cookieHeader: string | null) {
  return new Set(
    (cookieHeader ?? "").split(";").map((pair) => pair.trim().split("=")[0])
  );
}

/**
 * The `Set-Cookie` value for a list whose URL has params: the cleaned filters
 * to remember, or an expiry when nothing is left to remember (a URL holding
 * only a search), so an older cookie cannot bring back filters the URL dropped.
 *
 * @param filterCookie - The list's filter cookie
 * @param cleanedFilters - The URL params after {@link cleanParamsForFilterCookie}
 * @param cookieHeader - The request's Cookie header
 * @returns The value to send, or null when there is nothing to write
 */
export async function serializeFilterCookieForUrl(
  filterCookie: Cookie,
  cleanedFilters: string,
  cookieHeader: string | null
) {
  if (cleanedFilters) {
    return filterCookie.serialize(cleanedFilters);
  }
  return getCookieNames(cookieHeader).has(filterCookie.name)
    ? expireFilterCookie(filterCookie.name)
    : null;
}

type FilterCookieConfig = {
  [K in AllowedPathname]: {
    name: (typeof ALLOWED_FILTER_PATHNAMES)[K];
    path: `/${K}` | "/"; // Allow root path for RR7 single fetch compatibility
  };
}[AllowedPathname];

/**
 * Gets and validates filters from request parameters
 * Ensures URL parameters match the expected filter format
 * @param request - The incoming request
 * @param organizationId - The organization ID for the request
 * @param cookie - The cookie configuration containing name and path
 * @returns Object containing filters, serialized cookie, and redirect status
 */
export async function getFiltersFromRequest(
  request: Request,
  organizationId: string,
  cookie: FilterCookieConfig
) {
  // Get filters from URL query parameters (e.g., "status=AVAILABLE&s=laptop")
  let filters = getCurrentSearchParams(request).toString();
  const cookieHeader = request.headers.get("Cookie");

  const filterCookie = createFilterCookie({
    orgId: organizationId,
    name: cookie.name,
    path: cookie.path,
  });

  // CASE 1: URL has filters
  // Save them to cookie and return (no redirect needed, URL already has filters)
  if (filters) {
    // A link to exact records is a visit: it is answered as typed and leaves
    // the remembered filters untouched.
    if (namesExactRecords(filters)) {
      return { filters, serializedCookie: null };
    }

    // Remove pagination, one-off keys and the typed search before saving
    const serializedCookie = await serializeFilterCookieForUrl(
      filterCookie,
      cleanParamsForFilterCookie(filters),
      cookieHeader
    );

    // Return original filters for current request, cleaned version for cookie
    return { filters, serializedCookie };
  }
  // CASE 2: No URL filters, but cookie exists
  // Parse cookie and redirect to apply filters to URL
  else if (cookieHeader) {
    // Parse cookie to get saved filters
    filters = (await filterCookie.parse(cookieHeader)) || {};
    // Apply the same rule to what an older cookie may still hold
    const cleanedFilters = cleanParamsForFilterCookie(filters);

    // Redirect to add filters to URL if we have any
    return {
      filters: cleanedFilters,
      redirectNeeded: !!cleanedFilters,
    };
  }

  // CASE 3: No filters in URL and no cookie
  // Return empty state
  return { filters: "" };
}

/** ASSET FILTER COOKIE - ADVANCED MODE */
export const createAdvancedAssetFilterCookie = (orgId: string) =>
  createCookie(`${orgId}_${ADVANCED_ASSET_FILTER_COOKIE_SUFFIX}`, {
    ...FILTER_COOKIE_OPTIONS,
    path: "/", // Use root path so cookie is sent with RR7 single fetch .data requests
  });

/**
 * Simple-mode asset filter keys whose Advanced column has a different name,
 * mapped to that column and the operator one value is matched with.
 *
 * Several values become `containsAny`, the any-of match the simple index
 * applies to repeated keys. Both target columns read it as a comma-separated
 * list of ids.
 */
const SIMPLE_TO_ADVANCED_FILTER_ALIASES: Record<
  string,
  { column: string; single: "is" | "contains" }
> = {
  // The tags column matches one tag with `contains`, it has no `is`.
  tag: { column: "tags", single: "contains" },
  teamMember: { column: "custody", single: "is" },
};

/**
 * Normalize a filter param string for the Advanced-mode Assets index.
 *
 * Column filters not in operator form (e.g. `?location=<uuid>` emitted by
 * report drill-downs or external deep links) are promoted to `is:<value>`
 * so downstream filter parsing applies them rather than dropping them
 * silently.
 * Non-column params (page, search, etc.) pass through unchanged.
 *
 * Values that contain a `:` but fail operator validation are treated as
 * **malformed operator attempts** and dropped (unknown operators are
 * rejected). Otherwise downstream code would split
 * something like `?status=foo:AVAILABLE` into operator=`is`, value=`foo`
 * and try to cast `foo` to the AssetStatus enum at query time.
 *
 * Simple-mode keys that have no Advanced column of the same name are
 * translated to their column (see {@link SIMPLE_TO_ADVANCED_FILTER_ALIASES}),
 * so one link in the simple grammar opens filtered in either mode.
 *
 * Used by both the URL path (CASE 1) and the cookie path (CASE 2) of
 * {@link getAdvancedFiltersFromRequest}.
 */
function normalizeAdvancedFilterParams(
  filters: string,
  columnNames: string[],
  dropParam?: (key: string, value: string) => boolean
): URLSearchParams {
  const normalized = new URLSearchParams();
  const aliasedValues = new Map<string, string[]>();
  new URLSearchParams(filters).forEach((value, key) => {
    if (dropParam?.(key, value)) return;
    if (Object.hasOwn(SIMPLE_TO_ADVANCED_FILTER_ALIASES, key)) {
      // Bare values only: the simple grammar has no operators, so a `:` is
      // not something this alias can translate.
      if (value && !value.includes(":")) {
        aliasedValues.set(key, [...(aliasedValues.get(key) ?? []), value]);
      }
      return;
    }
    if (!columnNames.includes(key)) {
      normalized.append(key, value);
      return;
    }
    if (advancedFilterFormatSchema.safeParse(value).success) {
      normalized.append(key, value);
      return;
    }
    // Only promote unambiguous bare values. A `:` indicates the caller meant
    // operator form; if it didn't validate above, the operator is unknown and
    // the value is dropped rather than coerced.
    if (value && !value.includes(":")) {
      normalized.append(key, `is:${value}`);
    }
  });
  aliasedValues.forEach((values, key) => {
    const { column, single } = SIMPLE_TO_ADVANCED_FILTER_ALIASES[key];
    normalized.append(
      column,
      values.length === 1
        ? `${single}:${values[0]}`
        : `containsAny:${values.join(",")}`
    );
  });
  return normalized;
}

/**
 * The Advanced filters worth remembering: the cookie-clean params without any
 * filter the query rejects, which is an unknown enum value (e.g.
 * `status=is:ARCHIVED`) or a list over the value limits (see
 * `MAX_FILTER_LIST_VALUES`). The URL that carries such a filter still reaches
 * the query and gets its explaining 400; only the cookie forgets it, so it is
 * never restored onto a plain `/assets`.
 *
 * @param params - Normalized Advanced filter params
 * @param columns - The index's columns, which say which filters are on an
 *   OPTION custom field (their lists are counted as the query reads them)
 * @returns The params string to store or restore
 */
function cleanAdvancedParamsForFilterCookie(
  params: string,
  columns: Column[]
): string {
  const optionColumns = new Set<string>(
    columns
      // A custom field column only: the query reads JSON for those alone.
      .filter((col) => col.name.startsWith("cf_") && col.cfType === "OPTION")
      .map((col) => col.name)
  );
  const searchParams = new URLSearchParams(cleanParamsForFilterCookie(params));
  const remembered = new URLSearchParams();
  let totalValues = 0;
  searchParams.forEach((value, key) => {
    if (hasUnknownEnumFilterValue(key, value)) return;
    const [operator, filterValue] = splitFilterParam(value);
    const count = countFilterValues(operator, filterValue, {
      optionList: optionColumns.has(key),
    });
    if (count > MAX_FILTER_LIST_VALUES) return;
    totalValues += count;
    remembered.append(key, value);
  });
  // Together over the request limit, no subset is the view the person built.
  return totalValues > MAX_FILTER_VALUES_PER_REQUEST
    ? ""
    : remembered.toString();
}

/**
 * Gets and validates advanced filters from request parameters
 * Ensures URL parameters match the expected advanced filter format
 * @param request - The incoming request
 * @param organizationId - The organization ID for the request
 * @param settings - The asset index settings containing column configuration
 * @param dropParam - Params the caller may not use. They are removed from both
 *   the URL (with a redirect) and a restored cookie.
 * @returns Object containing filters, serialized cookie, and redirect status.
 *   A redirect for URL filters carries no cookie: the cleaned URL it lands on
 *   is the request that saves the view. A URL cleaned down to nothing expires
 *   the cookie with the redirect, so the landing is the unfiltered index.
 */
export async function getAdvancedFiltersFromRequest(
  request: Request,
  organizationId: string,
  settings: AssetIndexSettings,
  dropParam?: (key: string, value: string) => boolean
): Promise<{
  filters: string | undefined;
  serializedCookie: string | undefined;
  redirectNeeded: boolean;
}> {
  // Get filters from URL query parameters
  let filters = getCurrentSearchParams(request).toString();
  const cookieHeader = request.headers.get("Cookie");
  const advancedAssetFilterCookie =
    createAdvancedAssetFilterCookie(organizationId);
  const columnNames = (settings.columns as Column[]).map((col) => col.name);

  // CASE 1: URL has filters
  // Validate them, save to cookie, and return (with redirect if validation changed params)
  if (filters) {
    const validatedParams = normalizeAdvancedFilterParams(
      filters,
      columnNames,
      dropParam
    );
    const validatedParamsString = validatedParams.toString();
    // Redirect needed if validation changed the params
    const redirectNeeded = validatedParamsString !== filters;
    // Nothing is saved in two cases. A link to exact records is a visit: it
    // is answered as typed and leaves the remembered filters untouched. And a
    // redirect only moves the browser to the cleaned URL: the request it
    // lands on saves the view, once the query has accepted it. Saving here
    // would replace the remembered view with one that may yet be refused.
    // A URL cleaned down to nothing is the exception. There is no filter left
    // to refuse, and a parameterless landing would restore the remembered
    // view in place of the unfiltered one that was asked for, so the
    // remembered view is expired here.
    const savesOnTheLandingRequest =
      redirectNeeded && validatedParamsString !== "";
    const serializedCookie =
      savesOnTheLandingRequest || namesExactRecords(validatedParamsString)
        ? null
        : await serializeFilterCookieForUrl(
            advancedAssetFilterCookie,
            cleanAdvancedParamsForFilterCookie(
              validatedParamsString,
              settings.columns as Column[]
            ),
            cookieHeader
          );

    return {
      filters: validatedParamsString,
      // Save validated filters to cookie for next visit
      serializedCookie: serializedCookie ?? undefined,
      redirectNeeded,
    };
  }
  // CASE 2: No URL filters, but cookie exists
  // Parse cookie, validate filters from it, and redirect to apply them to URL
  else if (cookieHeader) {
    // Parse the cookie to get saved filters
    filters = (await advancedAssetFilterCookie.parse(cookieHeader)) || "";

    if (filters) {
      const validatedParams = normalizeAdvancedFilterParams(
        filters,
        columnNames,
        dropParam
      );
      const validatedParamsString = validatedParams.toString();
      const cleanedFilters = cleanAdvancedParamsForFilterCookie(
        validatedParamsString,
        settings.columns as Column[]
      );

      return {
        filters: cleanedFilters || undefined,
        // Rewrite the cookie only when cleaning changed it: store what is
        // left, or expire it when nothing is (a cookie holding only a
        // rejected enum filter would otherwise be parsed and discarded on
        // every visit).
        serializedCookie:
          cleanedFilters === new URLSearchParams(filters).toString()
            ? undefined
            : (await serializeFilterCookieForUrl(
                advancedAssetFilterCookie,
                cleanedFilters,
                cookieHeader
              )) ?? undefined,
        // Redirect to apply filters to URL
        redirectNeeded: !!cleanedFilters,
      };
    }
  }

  // CASE 3: No filters in URL and no cookie
  // Return empty state, no redirect needed
  return {
    filters: "",
    serializedCookie: undefined,
    redirectNeeded: false,
  };
}

/** Name suffixes of every list filter cookie, simple and Advanced. */
const LIST_FILTER_COOKIE_SUFFIXES = [
  ...Object.values(ALLOWED_FILTER_PATHNAMES),
  ADVANCED_ASSET_FILTER_COOKIE_SUFFIX,
];

/**
 * Whether a cookie name is a list filter cookie (`<orgId>_<suffix>`).
 *
 * @param name - A cookie name from the request
 */
function isListFilterCookieName(name: string) {
  return LIST_FILTER_COOKIE_SUFFIXES.some((suffix) =>
    name.endsWith(`_${suffix}`)
  );
}

/**
 * Expires the list preferences this browser remembers, which are not tied to
 * an account: the filter cookies of the assets (simple and Advanced), bookings
 * and kits lists for every workspace, and the page size in `user-prefs`.
 *
 * - **Sign-out** expires the whole `user-prefs` cookie: the next person on the
 *   browser also gets the default sidebar, scanner camera, onboarding
 *   checklist and banners.
 * - **Sign-in** drops only `perPage` from `user-prefs` and keeps the other UI
 *   choices, so a person signing in again keeps their own. It still resets the
 *   lists, which covers a session that ended without a sign-out.
 *
 * Only cookies the request carries are touched. Filter cookies are named per
 * workspace, so the Cookie header is where they are found; they all live on the
 * root path, which every request carries.
 *
 * @param request - The sign-out or sign-in request
 * @param options.event - Whether the response signs a person out or in
 * @returns `Set-Cookie` tuples to spread into the response headers
 */
export async function expireListPreferenceCookies(
  request: Request,
  { event }: { event: "sign-in" | "sign-out" }
): Promise<Array<[string, string]>> {
  const cookieHeader = request.headers.get("Cookie");
  const cookieNames = getCookieNames(cookieHeader);

  const filterExpiries = await Promise.all(
    [...cookieNames]
      .filter(isListFilterCookieName)
      .map(async (name) => setCookie(await expireFilterCookie(name)))
  );

  if (!cookieNames.has(userPrefs.name)) {
    return filterExpiries;
  }

  const prefs: unknown = await userPrefs.parse(cookieHeader);
  const keptPrefs =
    event === "sign-in" && prefs && typeof prefs === "object"
      ? { ...(prefs as Record<string, unknown>) }
      : {};
  delete keptPrefs.perPage;

  // Rewriting keeps the deployment's cookie domain from `userPrefs`
  if (Object.keys(keptPrefs).length > 0) {
    return [...filterExpiries, setCookie(await userPrefs.serialize(keptPrefs))];
  }

  // `userPrefs` carries the deployment's cookie domain, so this expiry reaches
  // the domain-scoped cookie; the shim clears a host-only leftover.
  return [
    ...filterExpiries,
    setCookie(await userPrefs.serialize({}, { maxAge: 0 })),
    ...expireHostOnlyUserPrefsCookie(),
  ];
}
