import type { MentionCandidate } from "./types";

/**
 * The picker lists loaded in this browser tab, by picker route, and the
 * editors to tell when one is forgotten. Kept apart from the editor so the
 * app shell can clear it without loading the editor.
 */
export const candidateCache = new Map<
  string,
  { loadedAt: number; request: Promise<MentionCandidate[]> }
>();

/** Editors showing a list, told to load it again when it is forgotten. */
export const candidateListeners = new Map<string, Set<() => void>>();

let cacheOwnerId: string | null = null;

/**
 * Keeps the loaded lists only for the signed-in user. Signing out and in
 * again does not reload the page, and each list depends on who asked for it,
 * so another user on the same browser must not reuse it.
 *
 * @param userId - The signed-in user
 */
export function keepMentionCandidatesFor(userId: string) {
  if (cacheOwnerId !== null && cacheOwnerId !== userId) candidateCache.clear();
  cacheOwnerId = userId;
}
