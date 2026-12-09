/**
 * Flash notice cookie
 *
 * A notice the server leaves for the next page a person sees, shown once as
 * the app's normal toast. It is for a redirect that changed something the
 * person did not change by hand, such as a link that switched their workspace.
 *
 * The notice travels in a short-lived cookie that only the browser reads.
 * The server writes it and never reads it, so a page that redirects again
 * before it renders (a list restoring its saved filters, a record opening its
 * default tab) cannot use it up: the first layout that mounts after the
 * redirects reads it, deletes it and shows the toast. A session flash would
 * be consumed by the first request that reads the session, which is often one
 * of those intermediate redirects.
 *
 * The value is the notice as JSON, percent-encoded. It is not signed: anything
 * that can set a cookie on this site can already do far more, and the notice
 * is shown as plain text. It carries nothing the person may not see.
 *
 * Shared by the server (which writes it) and the browser (which reads it), so
 * this module has no server imports.
 *
 * @see {@link file://./../components/layout/flash-notice.tsx} where it is shown
 * @see {@link file://./../../server/workspace-switch.ts} what sets it today
 */

/** The cookie's name. */
export const FLASH_NOTICE_COOKIE = "flash-notice";

/**
 * How long the notice waits, in seconds. Long enough for any chain of
 * redirects, short enough that a notice left behind by a redirect that ended
 * outside the app does not turn up on a much later visit.
 */
export const FLASH_NOTICE_MAX_AGE_SECONDS = 60;

/** Longest title and message kept; anything longer is not a notice of ours. */
const MAX_TITLE_LENGTH = 120;
const MAX_MESSAGE_LENGTH = 300;

/** A notice to show once on the next page. */
export type FlashNotice = {
  /** The toast's title. */
  title: string;
  /** Optional second line. Shown as text, never as markup. */
  message?: string;
};

/**
 * The `Set-Cookie` value that leaves a notice for the next page.
 *
 * Not `HttpOnly`: the browser has to read it. `SameSite=Lax` and `Path=/`, so
 * it reaches whatever page the redirects end on.
 *
 * @param notice - The notice to show
 * @param options.secure - Add `Secure`, as every cookie in production does
 * @returns The header value
 */
export function serializeFlashNoticeCookie(
  notice: FlashNotice,
  { secure }: { secure: boolean }
): string {
  const value = encodeURIComponent(JSON.stringify(notice));
  return [
    `${FLASH_NOTICE_COOKIE}=${value}`,
    "Path=/",
    `Max-Age=${FLASH_NOTICE_MAX_AGE_SECONDS}`,
    "SameSite=Lax",
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

/**
 * The cookie string that deletes the notice, for `document.cookie`.
 *
 * @returns The assignment that expires the cookie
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

  const { title, message } = parsed as Record<string, unknown>;
  if (typeof title !== "string" || !title || title.length > MAX_TITLE_LENGTH) {
    return null;
  }
  if (message === undefined) return { title };
  if (typeof message !== "string" || message.length > MAX_MESSAGE_LENGTH) {
    return null;
  }
  return { title, message };
}
