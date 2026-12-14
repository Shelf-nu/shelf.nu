/**
 * Flash notice cookie
 *
 * A notice the server leaves for the next page a person sees, shown once as
 * the app's normal toast. It is for a redirect that changed something the
 * person did not change by hand, such as a link that switched their workspace.
 *
 * The notice travels in a cookie that only the browser reads. The server
 * writes it and never reads it, so a page that redirects again before it
 * renders (a list restoring its saved filters, a record opening its default
 * tab) cannot use it up: the first app page that mounts reads it, deletes it
 * and shows the toast. A session flash would be consumed by the first request
 * that reads the session, which is often one of those intermediate redirects.
 *
 * The cookie stays until an app page shows it, whatever page the redirects end
 * on: a sign-in page, a QR page or a "not found" page has no toast, and the
 * person sees the notice on the next app page they open. The writer chooses
 * how long that may be (see {@link serializeFlashNoticeCookie}).
 *
 * A notice can name the user it is for and the workspace it is about. It is
 * shown only to that user while that workspace is selected
 * ({@link flashNoticeApplies}); otherwise it is deleted unseen, so the next
 * person on a shared browser, or the same person after choosing another
 * workspace, is never told something that is not about them or no longer
 * true. The logout action deletes it too.
 *
 * The value is the notice as JSON, percent-encoded. It is not signed: anything
 * that can set a cookie on this site can already do far more, and the notice
 * is shown as plain text. It carries nothing the person may not see.
 *
 * Shared by the server (which writes it) and the browser (which reads it), so
 * this module has no server imports.
 *
 * @see {@link file://./../components/layout/flash-notice.tsx} where it is shown
 * @see {@link file://./../../server/workspace-switch.ts} what sets it
 */

/** The cookie's name. */
export const FLASH_NOTICE_COOKIE = "flash-notice";

/**
 * Longest title and message. The writer shortens longer text to fit, and the
 * reader treats anything longer as not a notice of ours, so a notice the
 * server writes is never one the browser drops.
 */
const MAX_TITLE_LENGTH = 120;
const MAX_MESSAGE_LENGTH = 300;

/**
 * Shortens text to at most `max` UTF-16 units, ending in `...` when it was
 * cut. It cuts between code points, never inside a surrogate pair, because a
 * lone surrogate makes `encodeURIComponent` throw.
 */
function fitWithin(text: string, max: number): string {
  if (text.length <= max) return text;
  let kept = "";
  for (const character of text) {
    if (kept.length + character.length > max - 3) break;
    kept += character;
  }
  return `${kept.trimEnd()}...`;
}

/** A notice to show once on the next page. */
export type FlashNotice = {
  /** The toast's title. */
  title: string;
  /** Optional second line. Shown as text, never as markup. */
  message?: string;
  /** Show it only to this signed-in user. */
  userId?: string;
  /** Show it only while this workspace is selected. */
  organizationId?: string;
};

/** The shape of a user or workspace id a notice may name. */
const NOTICE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The `Set-Cookie` value that leaves a notice for the next page.
 *
 * Not `HttpOnly`: the browser has to read it. `SameSite=Lax` and `Path=/`, so
 * it reaches whatever page the redirects end on. A title or message longer
 * than the reader accepts is shortened, never left for the reader to drop.
 *
 * @param notice - The notice to show
 * @param options.secure - Add `Secure`, as every cookie in production does
 * @param options.maxAgeSeconds - How long the notice may wait to be shown.
 *   For a notice about a change kept in another cookie, that cookie's own
 *   lifetime: the notice is true for as long as that cookie holds.
 * @returns The header value
 */
export function serializeFlashNoticeCookie(
  notice: FlashNotice,
  { secure, maxAgeSeconds }: { secure: boolean; maxAgeSeconds: number }
): string {
  const fitted: FlashNotice = {
    ...notice,
    title: fitWithin(notice.title, MAX_TITLE_LENGTH),
    ...(notice.message !== undefined && {
      message: fitWithin(notice.message, MAX_MESSAGE_LENGTH),
    }),
  };
  const value = encodeURIComponent(JSON.stringify(fitted));
  return [
    `${FLASH_NOTICE_COOKIE}=${value}`,
    "Path=/",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    "SameSite=Lax",
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

/**
 * The cookie value that deletes the notice: a `Set-Cookie` header value on the
 * server (the logout action sends it), or an assignment to `document.cookie`
 * in the browser (the layout, once it has shown the notice).
 *
 * @returns The value that expires the cookie
 */
export function expireFlashNoticeCookie(): string {
  return `${FLASH_NOTICE_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
}

/**
 * Reads the notice from a `Cookie` string, such as `document.cookie`.
 *
 * Anything that is not a well-formed notice (bad encoding, bad JSON, the wrong
 * shape, too long) reads as no notice.
 *
 * @param cookieString - All cookies, as `document.cookie` returns them
 * @returns The notice, or `null` when there is none
 */
export function readFlashNotice(
  cookieString: string | null | undefined
): FlashNotice | null {
  const prefix = `${FLASH_NOTICE_COOKIE}=`;
  const raw = (cookieString ?? "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
    ?.slice(prefix.length);
  if (!raw) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeURIComponent(raw));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  const { title, message, userId, organizationId } = parsed as Record<
    string,
    unknown
  >;
  if (typeof title !== "string" || !title || title.length > MAX_TITLE_LENGTH) {
    return null;
  }
  if (
    message !== undefined &&
    (typeof message !== "string" || message.length > MAX_MESSAGE_LENGTH)
  ) {
    return null;
  }
  for (const id of [userId, organizationId]) {
    if (id !== undefined && (typeof id !== "string" || !NOTICE_ID.test(id))) {
      return null;
    }
  }
  return {
    title,
    ...(typeof message === "string" && { message }),
    ...(typeof userId === "string" && { userId }),
    ...(typeof organizationId === "string" && { organizationId }),
  };
}

/**
 * Whether a notice is for the person now signed in, about the workspace now
 * selected. A notice that names neither applies to anyone.
 *
 * @param notice - The notice read from the cookie
 * @param current.userId - The signed-in user
 * @param current.organizationId - The selected workspace
 * @returns `true` when the notice may be shown
 */
export function flashNoticeApplies(
  notice: FlashNotice,
  current: { userId: string; organizationId: string }
): boolean {
  return (
    (notice.userId === undefined || notice.userId === current.userId) &&
    (notice.organizationId === undefined ||
      notice.organizationId === current.organizationId)
  );
}
