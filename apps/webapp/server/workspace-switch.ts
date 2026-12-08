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
 * It only acts for a signed-in member of the named workspace. Anyone else
 * passes through untouched, so a link cannot push a person out of the
 * workspace they are in.
 *
 * The parameter never stays in the address bar. A person who already has the
 * named workspace selected is still sent to the clean URL: a tab left on
 * `?orgId=A` would otherwise switch them back to A at a later revalidation,
 * after they chose another workspace elsewhere.
 *
 * `orgId` is for links that arrive from outside the app: emails and push
 * notifications. Never put it on a link inside the app. Hovering such a link
 * prefetches its data, and that request alone would switch the workspace.
 *
 * The decision is {@link workspaceSwitchTarget}, a pure function of the
 * request URL; the middleware adds the session, the membership check and the
 * cookie.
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
import { ShelfError } from "~/utils/error";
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
  /** Whether the request is a single-fetch data request, not a document. */
  isDataRequest: boolean;
};

/**
 * Decides whether a GET request asks for a workspace switch, and where the
 * browser goes afterwards.
 *
 * API routes are left alone: the mobile API reads `orgId` itself, and no API
 * route is a page a link opens. So are the framework's own `/__` routes.
 *
 * The returned location always starts with exactly one `/`, so it cannot be
 * read as a link to another host.
 *
 * @param url - The request URL
 * @returns The switch to make, or `null` when the request asks for none
 */
export function workspaceSwitchTarget(url: URL): WorkspaceSwitchTarget | null {
  const organizationId = url.searchParams.get(WORKSPACE_PARAM);
  if (!organizationId || !ORGANIZATION_ID.test(organizationId)) return null;

  const normalized = normalizeRequestPath(url.pathname);
  if (isPathWithin(normalized, "/api") || normalized.startsWith("/__")) {
    return null;
  }

  const isDataRequest = normalized.endsWith(SINGLE_FETCH_SUFFIX);
  let path = url.pathname.replace(/^\/+/, "/");
  if (isDataRequest) {
    path = path.slice(0, -SINGLE_FETCH_SUFFIX.length);
    // Single fetch asks for the index page's data at `/_root.data`.
    if (normalizeRequestPath(path) === "/_root") path = "/";
  }

  const query = new URLSearchParams(url.searchParams);
  query.delete(WORKSPACE_PARAM);
  if (isDataRequest) query.delete(SINGLE_FETCH_ROUTES_PARAM);
  const search = query.toString();

  return {
    organizationId,
    location: search ? `${path}?${search}` : path,
    isDataRequest,
  };
}

/**
 * Middleware that selects the workspace a link names before the page loads.
 *
 * For a GET request carrying `orgId`, from a signed-in person:
 * - A member of that workspace who has another one selected: sets the
 *   selected-workspace cookie and redirects to the same path and query
 *   without the parameter. A single-fetch request gets a document reload
 *   with it, because every loader on the page has to run again in the new
 *   workspace.
 * - Someone who already has that workspace selected: the same redirect, with
 *   no cookie and no reload. The selected-workspace cookie is signed, so it
 *   proves the workspace is theirs without a query.
 * - Anyone else: the request passes through with the parameter in place.
 *
 * A document request is redirected with a 302, a single-fetch request with
 * the redirect React Router reads (204 + `X-Remix-Redirect`). The target
 * never carries `orgId`, so the redirect cannot loop.
 *
 * Mount it after `protect`, which has already turned away signed-out requests
 * to private pages. A failed membership lookup is logged and the request
 * continues in the current workspace.
 */
export function switchWorkspaceFromLink() {
  return createMiddleware(async (c, next) => {
    if (c.req.method !== "GET") return next();

    const target = workspaceSwitchTarget(new URL(c.req.url));
    if (!target) return next();

    const auth = getSession<SessionData, FlashData>(c).get(authSessionKey);
    if (!auth) return next();

    const { organizationId, location, isDataRequest } = target;
    let setCookie: string | null = null;
    let isTheirs = true;
    try {
      const selected = await getSelectedOrganizationIdCookie(c.req.raw);
      if (selected !== organizationId) {
        const membership = await db.userOrganization.findFirst({
          where: { userId: auth.userId, organizationId },
          select: { id: true },
        });
        isTheirs = membership !== null;
        if (isTheirs) {
          setCookie = await setSelectedOrganizationIdCookie(organizationId);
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
    if (!isTheirs) return next();

    if (isDataRequest) {
      return c.body(null, 204, {
        "X-Remix-Redirect": location,
        "X-Remix-Status": "302",
        ...(setCookie && {
          "Set-Cookie": setCookie,
          "X-Remix-Reload-Document": "true",
        }),
      });
    }
    if (setCookie) c.header("Set-Cookie", setCookie, { append: true });
    return c.redirect(location);
  });
}
