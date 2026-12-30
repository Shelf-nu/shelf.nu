/**
 * Workspace switch from a link
 *
 * A link from an email or a push notification can name its record's workspace
 * with `?orgId=`. For a signed-in member of that workspace, on a top-level page
 * navigation only (never a data request, prefetch, prerender, image or fetch), this
 * middleware selects the workspace, leaves a "Workspace switched" notice for
 * the next app page and redirects to the same URL without the parameter;
 * anyone else passes through untouched. A navigation from another site is
 * accepted on purpose, since a link clicked in webmail is one: what keeps it
 * safe is the membership check and the notice. In-app links never carry
 * `orgId`. The decision is the pure {@link workspaceSwitchTarget}.
 *
 * A speculative load (prefetch or prerender) of such a link never switches
 * and is never served the page either: while another workspace is selected it
 * is refused, so the browser has nothing to show in place of the navigation
 * that makes the switch (see {@link refuseSpeculativeLoad}). A speculative
 * load without `orgId` is not this middleware's business and passes through.
 *
 * @see {@link file://./index.ts} where it is mounted, after `protect`
 * @see {@link file://../app/modules/organization/context.server.ts} the selected-workspace cookie
 * @see {@link file://../app/utils/flash-notice.ts} the notice
 */
import { createMiddleware } from "hono/factory";
import { getSession } from "remix-hono/session";
import { db } from "~/database/db.server";
import {
  getSelectedOrganizationIdCookie,
  setSelectedOrganizationIdCookie,
} from "~/modules/organization/context.server";
import { isSelectableWorkspace } from "~/modules/organization/selectable-workspace";
import { env } from "~/utils/env";
import { ShelfError } from "~/utils/error";
import { serializeFlashNoticeCookie } from "~/utils/flash-notice";
import type { FlashNotice } from "~/utils/flash-notice";
import { Logger } from "~/utils/logger";
import { isPathWithin, normalizeRequestPath } from "./request-path";
import type { FlashData, SessionData } from "./session";
import { authSessionKey, SESSION_VALIDATED_KEY } from "./session";

/** The query parameter naming the workspace a link belongs to. */
export const WORKSPACE_PARAM = "orgId";

/** The shape of an organization id; anything else is not looked up. */
const ORGANIZATION_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Suffix of a single-fetch request for a page's data. */
const SINGLE_FETCH_SUFFIX = ".data";

/** Query parameter single fetch adds to name the routes it wants data for. */
const SINGLE_FETCH_ROUTES_PARAM = "_routes";

/** What a request asking for a workspace switch should be answered with. */
export type WorkspaceSwitchTarget = {
  /** The workspace the link names. */
  organizationId: string;
  /**
   * The page to send the browser to: the full path and query of the request,
   * without the workspace parameter.
   */
  location: string;
  /**
   * The same page with the workspace parameter kept: where a data request is
   * sent back to, as a document, when the workspace still has to be switched.
   */
  locationWithWorkspace: string;
  /** Whether the request is a single-fetch data request, not a document. */
  isDataRequest: boolean;
};

/**
 * Decides whether a GET request asks for a workspace switch, and where the
 * browser goes afterwards.
 *
 * API routes are left alone: the mobile API reads `orgId` itself, and no API
 * route is a page a link opens. So are the framework's own `/__` routes. Both
 * are recognised on the decoded path, the one the router matches, so a
 * percent-encoded spelling of `/api` is still an API route here.
 *
 * The returned locations are built from the path as the browser sent it and
 * always start with exactly one `/`, so they cannot be read as a link to
 * another host.
 *
 * @param url - The request URL
 * @param requestPath - The request path as `c.req.path` returns it: already
 *   percent-decoded by Hono
 * @returns The switch to make, or `null` when the request asks for none
 */
export function workspaceSwitchTarget(
  url: URL,
  requestPath: string
): WorkspaceSwitchTarget | null {
  const organizationId = url.searchParams.get(WORKSPACE_PARAM);
  if (!organizationId || !ORGANIZATION_ID.test(organizationId)) return null;

  const normalized = normalizeRequestPath(requestPath);
  if (isPathWithin(normalized, "/api") || normalized.startsWith("/__")) {
    return null;
  }

  const isDataRequest = normalized.endsWith(SINGLE_FETCH_SUFFIX);
  let path = url.pathname.replace(/^\/+/, "/");
  if (isDataRequest) {
    // The suffix is cut from the path as sent, matched case-sensitively as
    // React Router matches it. Any other spelling (`.DATA`, or one that only
    // decodes to `.data`) is not a request the client makes, so it is left
    // alone rather than answered with a redirect only single fetch reads.
    if (!path.endsWith(SINGLE_FETCH_SUFFIX)) return null;
    path = path.slice(0, -SINGLE_FETCH_SUFFIX.length);
    // Single fetch asks for the index page's data at `/_root.data`.
    if (normalizeRequestPath(path) === "/_root") path = "/";
  }

  const query = new URLSearchParams(url.searchParams);
  if (isDataRequest) query.delete(SINGLE_FETCH_ROUTES_PARAM);
  const withWorkspace = query.toString();
  query.delete(WORKSPACE_PARAM);
  const search = query.toString();

  return {
    organizationId,
    location: search ? `${path}?${search}` : path,
    locationWithWorkspace: `${path}?${withWorkspace}`,
    isDataRequest,
  };
}

/**
 * Headers a browser marks a speculative load with: `Sec-Purpose` (a list such
 * as `prefetch` or `prefetch;prerender`), `Purpose` in browsers that predate
 * it, and `X-Moz` in Firefox.
 */
const SPECULATIVE_LOAD_HEADERS = ["Sec-Purpose", "Purpose", "X-Moz"];

/** The word every speculative load carries in one of those headers. */
const PREFETCH_TOKEN = /\bprefetch\b/i;

/**
 * Whether the browser marks a request as a speculative load: a prefetch or a
 * prerender it makes before the person chose to open the page, and possibly
 * without them ever doing so.
 *
 * @param headers - The request headers
 * @returns `true` when one of {@link SPECULATIVE_LOAD_HEADERS} says `prefetch`
 */
export function isSpeculativeLoad(headers: Headers): boolean {
  return SPECULATIVE_LOAD_HEADERS.some((name) =>
    PREFETCH_TOKEN.test(headers.get(name) ?? "")
  );
}

/**
 * Whether a request is a person opening a page: a top-level document
 * navigation, by the fetch metadata headers the browser sets and a page's
 * script cannot. A browser that sends no such headers (an old one, or any
 * browser on a plain-HTTP origin other than localhost) is judged by its
 * `Accept` header instead: a page load asks for `text/html`, while an image,
 * script or stylesheet load does not, so an `<img>` pointing at a page URL
 * never counts as opening it.
 *
 * A speculative load is never one, whatever its fetch metadata says. A
 * prerender from the address bar, a speculation rule or a link prefetch
 * arrives as `navigate`/`document` with the person's cookies, before they
 * chose to open the page and possibly without them ever doing so. The browser
 * names it with `prefetch` in one of {@link SPECULATIVE_LOAD_HEADERS}, see
 * {@link isSpeculativeLoad}.
 *
 * @param headers - The request headers
 * @returns `false` when the browser says the request is something else, or
 *   that it is a speculative load
 */
export function isTopLevelNavigation(headers: Headers): boolean {
  if (isSpeculativeLoad(headers)) return false;

  const mode = headers.get("Sec-Fetch-Mode");
  if (mode === null) {
    return (headers.get("Accept") ?? "").toLowerCase().includes("text/html");
  }
  return mode === "navigate" && headers.get("Sec-Fetch-Dest") === "document";
}

/**
 * The answer to a speculative load of a link whose workspace still has to be
 * switched: 503 with `Cache-Control: no-store` and no body.
 *
 * Serving the page would be wrong. A browser shows a prerendered or
 * prefetched page when the person opens the link, without asking the server
 * again, so the page would appear in the workspace selected before, with
 * `orgId` still in the address and no notice. Switching here would be wrong
 * too: nobody has opened the link yet.
 *
 * A browser keeps a speculative response only when its status is in the
 * 200-299 range once redirects are followed (and a prerender drops 204 and
 * 205 as well), so any other status makes it request the page again when the
 * person opens the link, and that request is the navigation that switches.
 * 503 is the status Chrome's prerender guide names for a server opting out.
 * It is not a redirect, so nothing is followed into the page, and unlike 204
 * it is refused by a prefetch as much as by a prerender. `no-store` keeps the
 * HTTP cache, and any cache in between, from handing it to that navigation.
 *
 * @returns The response that refuses the speculative load
 */
function refuseSpeculativeLoad(): Response {
  return new Response(null, {
    status: 503,
    headers: { "Cache-Control": "no-store" },
  });
}

/**
 * How long the switch notice may wait to be shown: as long as the
 * selected-workspace cookie it describes, so the person always learns of the
 * switch before they next work in the app, however they land.
 */
const SWITCH_NOTICE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

/**
 * Longest workspace name the notice quotes. Workspace names have no length
 * limit on the server, and a cookie over the browser's size limit is dropped,
 * which would lose the notice.
 */
const MAX_NOTICE_WORKSPACE_NAME_LENGTH = 80;

/**
 * The notice a person sees after a link switched their workspace.
 *
 * @param args.workspaceName - The name of the workspace now selected; a long
 *   one is shortened
 * @param args.userId - The person switched
 * @param args.organizationId - The workspace now selected
 * @returns The notice to leave for the next app page
 */
export function workspaceSwitchedNotice({
  workspaceName,
  userId,
  organizationId,
}: {
  workspaceName: string;
  userId: string;
  organizationId: string;
}): FlashNotice {
  // Cut by code point, not UTF-16 unit, so an emoji or other astral character
  // is never split into a lone surrogate.
  const characters = [...workspaceName];
  const name =
    characters.length > MAX_NOTICE_WORKSPACE_NAME_LENGTH
      ? `${characters
          .slice(0, MAX_NOTICE_WORKSPACE_NAME_LENGTH)
          .join("")
          .trimEnd()}...`
      : workspaceName;
  return {
    title: "Workspace switched",
    message: `You are now in ${name}.`,
    // Shown only to this person while this workspace is still selected.
    userId,
    organizationId,
  };
}

/**
 * Middleware that selects the workspace a link names before the page loads.
 *
 * For a GET request carrying `orgId`, from a signed-in person:
 * - Already has that workspace selected: redirected to the same path and
 *   query without the parameter. Nothing is written. The selected-workspace
 *   cookie is signed, so it proves the workspace is theirs without a query.
 * - A member who may select that workspace (see `isSelectableWorkspace`),
 *   with another workspace selected, opening the page (see
 *   {@link isTopLevelNavigation}): the selected-workspace cookie is set, a
 *   notice naming the workspace is left for the next app page (a cookie the
 *   browser reads once, see `~/utils/flash-notice`), and the browser is
 *   redirected to the clean URL.
 * - The same member, but a single-fetch data request: no cookie. The answer
 *   is a document reload of the same URL, `orgId` included, which arrives
 *   here again as a navigation.
 * - Another workspace selected, and a speculative load of the page (see
 *   {@link isSpeculativeLoad}): refused with {@link refuseSpeculativeLoad},
 *   whether or not the person is a member. Nothing is written and nothing is
 *   looked up. The browser discards the answer and asks again, as a
 *   navigation, when the person opens the link.
 * - Anything else (not a member, a workspace the person may not select such
 *   as an SSO user's personal one, or a request that is neither a navigation,
 *   a speculative load nor a data request, such as an image): passes through
 *   with the parameter in place.
 *
 * A request without `orgId` never gets past the first check, so ordinary
 * prefetching and prerendering of pages is untouched.
 *
 * A document request is redirected with a 302, a single-fetch request with
 * the redirect React Router reads (204 + `X-Remix-Redirect`). Neither can
 * loop: the clean URL carries no `orgId`, and a document reload is never
 * answered with another reload.
 *
 * Mount it after `protect`. It acts only on a request whose session `protect`
 * has checked with the auth server (`SESSION_VALIDATED_KEY`), which is every
 * signed-in request to a private page and none to a public page, where
 * `protect` skips that check. A failed membership lookup is logged and the
 * request continues in the current workspace.
 */
export function switchWorkspaceFromLink() {
  return createMiddleware(async (c, next) => {
    if (c.req.method !== "GET") return next();

    const target = workspaceSwitchTarget(new URL(c.req.url), c.req.path);
    if (!target) return next();

    // Only a session `protect` has just checked with the auth server: a public
    // page skips that check, so its session cookie may name an ended session.
    if (c.get(SESSION_VALIDATED_KEY) !== true) return next();
    const auth = getSession<SessionData, FlashData>(c).get(authSessionKey);
    if (!auth) return next();

    const { organizationId, isDataRequest } = target;
    const isSpeculative =
      !isDataRequest && isSpeculativeLoad(c.req.raw.headers);
    const isNavigation =
      !isDataRequest && isTopLevelNavigation(c.req.raw.headers);
    if (!isDataRequest && !isNavigation && !isSpeculative) return next();

    /**
     * What to answer: nothing, the clean URL, a refusal, or a switch to make
     * first.
     */
    let answer: "pass" | "clean" | "refuse" | "switch" = "pass";
    let setCookie: string | null = null;
    let noticeCookie: string | null = null;
    try {
      const selected = await getSelectedOrganizationIdCookie(c.req.raw);
      if (selected === organizationId) {
        answer = "clean";
      } else if (isSpeculative) {
        // Decided without the membership lookup: a speculative load costs no
        // query, and the navigation that follows makes the check.
        answer = "refuse";
      } else {
        const membership = await db.userOrganization.findFirst({
          where: { userId: auth.userId, organizationId },
          select: {
            organization: { select: { name: true, type: true } },
            user: { select: { sso: true } },
          },
        });
        // A workspace the workspace context would not keep selected (an SSO
        // user's personal one) is treated like one the person is not in.
        if (
          membership &&
          isSelectableWorkspace({
            isSsoUser: membership.user.sso,
            organizationType: membership.organization.type,
          })
        ) {
          answer = "switch";
          // Only a navigation writes the cookie, and every write is announced.
          if (isNavigation) {
            setCookie = await setSelectedOrganizationIdCookie(organizationId);
            noticeCookie = serializeFlashNoticeCookie(
              workspaceSwitchedNotice({
                workspaceName: membership.organization.name,
                userId: auth.userId,
                organizationId,
              }),
              {
                secure: env.NODE_ENV === "production",
                maxAgeSeconds: SWITCH_NOTICE_MAX_AGE_SECONDS,
              }
            );
          }
        }
      }
    } catch (cause) {
      Logger.error(
        new ShelfError({
          cause,
          message: "Could not switch workspace for a link.",
          additionalData: { userId: auth.userId, organizationId },
          label: "Organization",
        })
      );
      return next();
    }
    if (answer === "pass") return next();
    if (answer === "refuse") return refuseSpeculativeLoad();

    if (isDataRequest) {
      return c.body(null, 204, {
        "X-Remix-Status": "302",
        ...(answer === "clean"
          ? { "X-Remix-Redirect": target.location }
          : {
              "X-Remix-Redirect": target.locationWithWorkspace,
              "X-Remix-Reload-Document": "true",
            }),
      });
    }
    if (setCookie) c.header("Set-Cookie", setCookie, { append: true });
    if (noticeCookie) c.header("Set-Cookie", noticeCookie, { append: true });
    // eslint-disable-next-line local-rules/no-unsafe-redirect -- why: the request's own path, with leading slashes collapsed to one by workspaceSwitchTarget
    return c.redirect(target.location);
  });
}
