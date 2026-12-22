/**
 * Counts the writes to a piece of screen state that both reads and local
 * patches update, so a read that a later write overtook is not stored over
 * it. The scanner's booking context uses it: a booking read that started
 * before a submit patched the context (rows it sent out, checked in or saw
 * refused) answers from older data.
 *
 * @see {@link file://../components/scanner/scanner-screen.tsx}
 */

/** The counter a screen keeps for one piece of state. */
export type ContextWrites = {
  /** Call when a read starts; pass the answer to {@link ContextWrites.accept}. */
  begin: () => number;
  /** Call for a local write (a patch). Reads started before it go stale. */
  write: () => void;
  /**
   * Whether a read that started at `startedAt` may be stored. When it may,
   * storing it counts as a write, so reads started before it go stale too.
   */
  accept: (startedAt: number) => boolean;
};

/**
 * Creates a write counter.
 *
 * @returns The counter, starting with no writes
 */
export function createContextWrites(): ContextWrites {
  let writes = 0;
  return {
    begin: () => writes,
    write: () => {
      writes += 1;
    },
    accept: (startedAt) => {
      if (writes !== startedAt) return false;
      writes += 1;
      return true;
    },
  };
}
