/**
 * Whether the connected server has the mention and notification routes, for
 * the screens that show them (the booking's Activity row, the Home bell).
 *
 * Asks the unread-count route once per server and keeps the answer
 * (`lib/mentions-support.ts`); a screen that renders before the answer sees
 * "unknown".
 *
 * @see {@link file://../lib/mentions-support.ts}
 */
import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import {
  knownMentionsSupport,
  mentionsSupportFromAnswer,
  rememberMentionsSupport,
  type MentionsSupport,
} from "@/lib/mentions-support";
import { useOrg } from "@/lib/org-context";
import { getActiveServer } from "@/lib/server/active-server";

/**
 * The connected server's mention support.
 *
 * @returns "supported", "unsupported", or "unknown" while asking
 */
export function useMentionsSupport(): MentionsSupport {
  const { currentOrg } = useOrg();
  const orgId = currentOrg?.id ?? null;
  const baseUrl = getActiveServer().baseUrl;
  const [support, setSupport] = useState<MentionsSupport>(() =>
    knownMentionsSupport(baseUrl)
  );

  useEffect(() => {
    const cached = knownMentionsSupport(baseUrl);
    if (cached !== "unknown" || !orgId) {
      setSupport(cached);
      return;
    }
    let active = true;
    void api.unreadNotificationCount(orgId).then((answer) => {
      const next = mentionsSupportFromAnswer(answer);
      rememberMentionsSupport(baseUrl, next);
      if (active) setSupport(next);
    });
    return () => {
      active = false;
    };
  }, [baseUrl, orgId]);

  return support;
}
