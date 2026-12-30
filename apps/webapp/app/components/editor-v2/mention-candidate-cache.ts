/**
 * The mention picker's lists, kept between editors.
 *
 * Kept apart from the editor so the app shell can clear them without loading
 * the editor.
 *
 * @see {@link file://./hooks/use-mention-menu.ts} loads and shows the lists
 * @see {@link file://./../../routes/_layout+/_layout.tsx} says who is signed in
 */
import type { MentionCandidate } from "./types";

/**
 * Has an open editor load its list again.
 *
 * @param options.dropList - Whether the list on screen goes at once, as it
 *   was another person's; otherwise it stays until the new one arrives
 */
export type CandidateListener = (options?: { dropList: boolean }) => void;

/** The picker lists loaded in this browser tab, by picker route. */
export const candidateCache = new Map<
  string,
  { loadedAt: number; request: Promise<MentionCandidate[]> }
>();

/** Editors showing a list, told to load it again when it is forgotten. */
export const candidateListeners = new Map<string, Set<CandidateListener>>();

let cacheOwnerId: string | null = null;

/**
 * Keeps the loaded lists only for the signed-in user. Each list depends on who
 * asked for it, and another user can sign in without a page load, in this tab
 * or another. Their first page here drops the lists, and has every open editor
 * load its list again.
 *
 * @param userId - The signed-in user
 */
export function keepMentionCandidatesFor(userId: string) {
  const changed = cacheOwnerId !== null && cacheOwnerId !== userId;
  cacheOwnerId = userId;
  if (!changed) return;
  candidateCache.clear();
  for (const listeners of candidateListeners.values()) {
    for (const reload of listeners) reload({ dropList: true });
  }
}
