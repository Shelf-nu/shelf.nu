/**
 * Decides which read of a piece of screen state may be stored, when reads
 * and local patches both update it. Each read takes a ticket when it starts.
 * A read is stored only if it started after the last stored read and after
 * the last local write, so a read that answers late never replaces a newer
 * read or a patch made after it started. The scanner's booking context uses
 * it: a booking read that started before a submit patched the context (rows
 * it sent out, checked in or saw refused) answers from older data.
 *
 * @see {@link file://../components/scanner/scanner-screen.tsx}
 */

/** The counter a screen keeps for one piece of state. */
export type ContextWrites = {
  /** Call when a read starts; pass its ticket to {@link ContextWrites.accept}. */
  begin: () => number;
  /** Call for a local write (a patch). Every read started before it goes stale. */
  write: () => void;
  /**
   * Whether the read holding `ticket` may be stored: it started after the
   * last stored read and after the last local write. When it may, reads that
   * started before it go stale.
   */
  accept: (ticket: number) => boolean;
};

/**
 * Creates a write counter.
 *
 * @returns The counter, with no reads or writes yet
 */
export function createContextWrites(): ContextWrites {
  // The last ticket handed out.
  let lastTicket = 0;
  // Tickets at or below this are stale.
  let floor = 0;
  return {
    begin: () => {
      lastTicket += 1;
      return lastTicket;
    },
    write: () => {
      floor = lastTicket;
    },
    accept: (ticket) => {
      if (ticket <= floor) return false;
      floor = ticket;
      return true;
    },
  };
}
