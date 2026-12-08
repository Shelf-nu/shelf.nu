/**
 * Flash notice
 *
 * Shows a notice the server left for this page as the app's normal toast. A
 * redirect that changed something for the person (a link that switched their
 * workspace, for example) flashes the notice into the session; the layout
 * loader returns it on the one request that carries it.
 *
 * @see {@link file://./../../../server/session.ts} `FlashNotice`
 * @see {@link file://./../shared/toast.tsx} the toast it opens
 */
import { useEffect } from "react";
import { useSetAtom } from "jotai";
import { showNotificationAtom } from "~/atoms/notifications";

/** The notice as the layout loader returns it. */
export type FlashNoticeData = { title: string; message?: string };

/**
 * Opens the toast once for a notice, and renders nothing itself.
 *
 * @param props.notice - The notice from the layout loader, or `null` when the
 *   server left none
 */
export function FlashNoticeToast({
  notice,
}: {
  notice: FlashNoticeData | null | undefined;
}) {
  const showNotification = useSetAtom(showNotificationAtom);
  const title = notice?.title;
  const message = notice?.message;

  useEffect(() => {
    if (!title) return;
    showNotification({
      title,
      message: message ?? null,
      icon: { name: "success", variant: "success" },
      senderId: null,
    });
  }, [title, message, showNotification]);

  return null;
}
