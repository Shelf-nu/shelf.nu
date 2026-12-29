/**
 * useCodeEntryLocked
 *
 * Whether the wrong-code lock an action reported is still in force, kept
 * current while the page stays open. The lock ends at a known time and nothing
 * else re-renders a form left on screen, so the hook schedules one re-render
 * for that moment: the code fields and buttons come back by themselves.
 *
 * The server stays the authority on the lock. This only decides what the
 * controls look like.
 *
 * @see {@link file://./security-forms.ts} `isCodeEntryLocked`
 * @see {@link file://../../hooks/use-rerender-at.ts}
 */
import { useRerenderAt } from "~/hooks/use-rerender-at";
import { isCodeEntryLocked } from "./security-forms";

/**
 * Reports whether code entry is locked, and re-renders the caller when the
 * lock ends.
 *
 * @param lockedUntil - The lock end the action or loader returned (ISO 8601),
 *   if any
 * @returns `true` while the lock has not ended
 */
export function useCodeEntryLocked(
  lockedUntil: string | null | undefined
): boolean {
  useRerenderAt(lockedUntil ? new Date(lockedUntil) : null);
  return isCodeEntryLocked(lockedUntil);
}
