/**
 * Workspace switch from a link
 *
 * A link into the app can name the workspace its record lives in with an
 * `orgId` query parameter, as links in emails and push notifications do. A
 * member of several workspaces who opens such a link while another workspace
 * is selected would get a 404 for a record they can read. This middleware
 * selects the named workspace first and sends the browser to the same page
 * without the parameter, so every loader of that page runs in the right
 * workspace.
 *
 * Only a person opening a page switches the workspace. The selected-workspace
 * cookie is written for a top-level document navigation and for nothing else:
 * not for a single-fetch data request (a hover prefetch is one), not for an
 * image, a script or a `fetch()` that happens to name the URL. A data request
 * that would need a switch is answered with a document reload of the same
 * URL instead, so the browser makes the navigation that does switch. A
 * prefetch only stores that answer; nothing follows it.
 *
 * It only acts for a signed-in member of the named workspace. Anyone else
 * passes through untouched, so a link cannot push a person out of the
 * workspace they are in.
 *
 * The parameter never stays in the address bar. A person who already has the
 * named workspace selected is still sent to the clean URL: a tab left on
 * `?orgId=A` would otherwise switch them back to A at a later navigation,
 * after they chose another workspace elsewhere.
 *
 * A navigation from another site is accepted by design. The purpose is a link
 * opened from an email, and a link clicked in webmail is exactly that: a
 * top-level navigation from another site. Refusing those would break the
 * feature. What keeps it safe is that only a member is switched, only to a
 * workspace of their own, and that the switch is announced: the next app page
 * they see shows a "Workspace switched" notice naming the workspace.
 *
 * `orgId` is for links that arrive from outside the app: emails and push
 * notifications. A link inside the app has no use for it, since the reader is
 * already in the workspace.
 *
 * The decision is {@link workspaceSwitchTarget}, a pure function of the
 * request URL and path; the middleware adds the session, the membership
 * check, the navigation check and the cookie.
 *
 * @see {@link file://./index.ts} where it is mounted, after `protect`
 * @see {@link file://../app/modules/organization/context.server.ts} the selected-workspace cookie
 */
import { createMiddleware } from "hono/factory";
import { getSession } from "remix-hono/session";
import { db } from "~/database/db.server";
import {
  getSelectedOrganizationIdCookie,
  setSelectedOrganizationIdCookie,
} from "~/modules/organization/context.server";
import { env } from "~/utils/env";
import { ShelfError } from "~/utils/error";
import { serializeFlashNoticeCookie } from "~/utils/flash-notice";
import type { FlashNotice } from "~/utils/flash-notice";
import { Logger } from "~/utils/logger";
import { isPathWithin, normalizeRequestPath } from "./request-path";
import type { FlashData, SessionData } from "./session";
import { authSessionKey } from "./session";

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
    // The suffix is cut from the path as sent. A spelling that only decodes
    // to `.data` is not one the client makes, so it is left alone.
    if (!path.toLowerCase().endsWith(SINGLE_FETCH_SUFFIX)) return null;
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
 * Whether a request is a person opening a page: a top-level document
 * navigation, by the fetch metadata headers the browser sets and a page's
 * script cannot. A browser that sends no such headers (an old one, or any
 * browser on a plain-HTTP origin other than localhost) cannot be told apart,
 * so its request counts as a navigation.
 *
 * @param headers - The request headers
 * @returns `false` only when the browser says the request is something else
 */
export function isTopLevelNavigation(headers: Headers): boolean {
  const mode = headers.get("Sec-Fetch-Mode");
  if (mode === null) return true;
  return mode === "navigate" && headers.get("Sec-Fetch-Dest") === "document";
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
  const name =
    workspaceName.length > MAX_NOTICE_WORKSPACE_NAME_LENGTH
      ? `${workspaceName
          .slice(0, MAX_NOTICE_WORKSPACE_NAME_LENGTH)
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
 * - A member with another workspace selected, opening the page (see
 *   {@link isTopLevelNavigation}): the selected-workspace cookie is set, a
 *   notice naming the workspace is left for the next app page (a cookie the
 *   browser reads once, see `~/utils/flash-notice`), and the browser is
 *   redirected to the clean URL.
 * - The same member, but a single-fetch data request: no cookie. The answer
 *   is a document reload of the same URL, `orgId` included, which arrives
 *   here again as a navigation.
 * - Anything else (not a member, or a request that is neither a navigation
 *   nor a data request): passes through with the parameter in place.
 *
 * A document request is redirected with a 302, a single-fetch request with
 * the redirect React Router reads (204 + `X-Remix-Redirect`). Neither can
 * loop: the clean URL carries no `orgId`, and a document reload is never
 * answered with another reload.
 *
 * Mount it after `protect`, which has already turned away signed-out requests
 * to private pages. A failed membership lookup is logged and the request
 * continues in the current workspace.
 */
export function switchWorkspaceFromLink() {
  return createMiddleware(async (c, next) => {
    if (c.req.method !== "GET") return next();

    const target = workspaceSwitchTarget(new URL(c.req.url), c.req.path);
    if (!target) return next();

    const auth = getSession<SessionData, FlashData>(c).get(authSessionKey);
    if (!auth) return next();

    const { organizationId, isDataRequest } = target;
    const isNavigation =
      !isDataRequest && isTopLevelNavigation(c.req.raw.headers);
    if (!isDataRequest && !isNavigation) return next();

    /** What to answer: nothing, the clean URL, or a switch to make first. */
    let answer: "pass" | "clean" | "switch" = "pass";
    let setCookie: string | null = null;
    let noticeCookie: string | null = null;
    try {
      const selected = await getSelectedOrganizationIdCookie(c.req.raw);
      if (selected === organizationId) {
        answer = "clean";
      } else {
        const membership = await db.userOrganization.findFirst({
          where: { userId: auth.userId, organizationId },
          select: { organization: { select: { name: true } } },
        });
        if (membership) {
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
    return c.redirect(target.location);
  });
}
