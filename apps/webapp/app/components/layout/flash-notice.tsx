/**
 * Flash notice
 *
 * Shows, once, a notice the server left for the first page a person sees
 * after a redirect, as the app's normal toast. It reads the notice cookie when
 * the layout mounts in the browser, deletes it, and opens the toast when the
 * notice is for the signed-in user and the selected workspace.
 *
 * The layout mounts on every document load, and the notice cookie is only set
 * on a document redirect, so reading it on mount is enough.
 *
 * @see {@link file://./../../utils/flash-notice.ts} the cookie and why it is one
 * @see {@link file://./../shared/toast.tsx} the toast it opens
 */
import { useEffect } from "react";
import { useSetAtom } from "jotai";
import { showNotificationAtom } from "~/atoms/notifications";
import {
  FLASH_NOTICE_COOKIE,
  expireFlashNoticeCookie,
  flashNoticeApplies,
  readFlashNotice,
} from "~/utils/flash-notice";

/**
 * Opens the toast for a waiting notice, once. Renders nothing itself.
 *
 * @param props.userId - The signed-in user
 * @param props.organizationId - The selected workspace
 */
export function FlashNoticeToast({
  userId,
  organizationId,
}: {
  userId: string;
  organizationId: string;
}) {
  const showNotification = useSetAtom(showNotificationAtom);

  useEffect(() => {
    if (!document.cookie.includes(`${FLASH_NOTICE_COOKIE}=`)) return;
    const notice = readFlashNotice(document.cookie);
    // Delete first, a malformed value included, so it is never read twice.
    document.cookie = expireFlashNoticeCookie();
    if (!notice || !flashNoticeApplies(notice, { userId, organizationId })) {
      return;
    }

    showNotification({
      title: notice.title,
      message: notice.message ?? null,
      icon: { name: "success", variant: "success" },
      senderId: null,
    });
  }, [showNotification, userId, organizationId]);

  return null;
}
