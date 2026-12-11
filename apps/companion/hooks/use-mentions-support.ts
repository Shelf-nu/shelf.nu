/**
 * Whether the connected server has the mention and notification routes, for
 * the screens that show them (the booking's Activity row, the Home bell).
 *
 * Asks the unread-count route and keeps the server's answer
 * (`lib/mentions-support.ts`); a screen that renders before the answer sees
 * "unknown".
 *
 * @see {@link file://../lib/mentions-support.ts}
 */
import { useCallback, useSyncExternalStore } from "react";
import { useFocusEffect } from "expo-router";
import { api } from "@/lib/api";
import {
  knownMentionsSupport,
  mentionsSupportFromAnswer,
  rememberMentionsSupport,
  subscribeMentionsSupport,
  type MentionsSupport,
} from "@/lib/mentions-support";
import { useOrg } from "@/lib/org-context";
import { getActiveServer } from "@/lib/server/active-server";

/**
 * The connected server's mention support.
 *
 * Reads the kept answer and follows it: an answer any screen gets (the Home
 * bell's count, another screen's question) reaches every mounted screen.
 * While nothing is known, the screen asks each time it comes into view, so a
 * request that failed is asked again rather than leaving the screen without
 * its mention features until it remounts. Only a 404 is kept as
 * "unsupported".
 *
 * @returns "supported", "unsupported", or "unknown" while asking
 */
export function useMentionsSupport(): MentionsSupport {
  const { currentOrg } = useOrg();
  const orgId = currentOrg?.id ?? null;
  const baseUrl = getActiveServer().baseUrl;
  const support = useSyncExternalStore(subscribeMentionsSupport, () =>
    knownMentionsSupport(baseUrl)
  );

  useFocusEffect(
    useCallback(() => {
      if (!orgId || knownMentionsSupport(baseUrl) !== "unknown") return;
      // The kept answer tells this screen and every other one.
      void api.unreadNotificationCount(orgId).then((answer) => {
        rememberMentionsSupport(baseUrl, mentionsSupportFromAnswer(answer));
      });
    }, [baseUrl, orgId])
  );

  return support;
}
