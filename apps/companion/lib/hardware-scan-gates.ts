/**
 * Hardware scan gates: the decisions the two scan screens make about scanner
 * input, as pure functions so each condition has a behaviour test.
 *
 * - When a screen's hidden field may hold focus (`*CatcherActive`).
 * - When the screen may take the next waiting code (`*CanTakeScan`).
 * - Why a booking submit must wait (`bookingSubmitRefusal`).
 * - What follows a booking read after a send (`postSendNextStep`).
 * - Which booking read may replace the context (`createReadSequence`).
 * - The same-code reset a scanner press makes (`clearSameCodeMemory`).
 *
 * Every condition is a named, required field, so a screen that stops passing
 * one fails the typecheck. React-free, for Node's test runner.
 *
 * @see {@link file://./hardware-scan-gates.test.ts}
 * @see {@link file://../components/scanner/scanner-screen.tsx}
 * @see {@link file://../app/(tabs)/audits/scan.tsx}
 */

/** What the Scan tab and booking scanner have open, for the hidden field. */
export type BookingScannerFocusState = {
  /** The screen is the one in front. */
  isFocused: boolean;
  /** The "Enter code" field is on screen (open and not hidden by a card). */
  manualEntryShown: boolean;
  showCustodyPicker: boolean;
  showLocationPicker: boolean;
  /** The booking units sheet (it has its own catcher). */
  qtyPromptOpen: boolean;
  /** The row units sheet (it has its own catcher). */
  quantityEditOpen: boolean;
  /** "Where do the units come from?" */
  sourcePromptOpen: boolean;
};

/**
 * Whether the Scan tab or booking scanner's hidden field may hold focus:
 * only while nothing else on screen asks for input. Sheets with their own
 * catcher take over while open.
 *
 * @param s - What the screen has open.
 * @returns True when the hidden field may hold focus.
 */
export function bookingScannerCatcherActive(
  s: BookingScannerFocusState
): boolean {
  return (
    s.isFocused &&
    !s.manualEntryShown &&
    !s.showCustodyPicker &&
    !s.showLocationPicker &&
    !s.qtyPromptOpen &&
    !s.quantityEditOpen &&
    !s.sourcePromptOpen
  );
}

/** What the audit scanner has open, for the hidden field. */
export type AuditScannerFocusState = {
  isFocused: boolean;
  /** The "Enter code" field is open. */
  manualEntryShown: boolean;
  /** The count sheet (it has its own catcher). */
  countSheetOpen: boolean;
  completeSheetOpen: boolean;
  /** The audit is being completed. */
  completing: boolean;
  evidenceOpen: boolean;
};

/**
 * Whether the audit scanner's hidden field may hold focus.
 *
 * @param s - What the screen has open.
 * @returns True when the hidden field may hold focus.
 */
export function auditCatcherActive(s: AuditScannerFocusState): boolean {
  return (
    s.isFocused &&
    !s.manualEntryShown &&
    !s.countSheetOpen &&
    !s.completeSheetOpen &&
    !s.completing &&
    !s.evidenceOpen
  );
}

/** What can keep the Scan tab or booking scanner from taking a scan now. */
export type BookingScannerBusyState = {
  /** A lookup holds the processing lock. */
  processing: boolean;
  /** Units sheets whose availability lookup is still running. */
  qtyLookups: number;
  /** A scan's units sheet is set to open but not on screen yet. */
  qtyPromptOpening: boolean;
  /** A booking result dialog waits for its OK, which clears the list. */
  ackPending: boolean;
  /** A batch or booking request is being sent. */
  sending: boolean;
  /** The booking is being read again after a send. */
  refreshPending: boolean;
};

/**
 * Whether the Scan tab or booking scanner can take a waiting hardware code
 * now. A code that cannot go yet waits in the queue; it is never refused.
 *
 * @param s - What is running on the screen.
 * @returns True when the next code may start.
 */
export function bookingScannerCanTakeScan(s: BookingScannerBusyState): boolean {
  return (
    !s.processing &&
    s.qtyLookups === 0 &&
    !s.qtyPromptOpening &&
    !s.ackPending &&
    !s.sending &&
    !s.refreshPending
  );
}

/** What can keep the audit scanner from taking a scan now. */
export type AuditScannerBusyState = {
  /** A lookup (or an open count sheet) holds the processing lock. */
  processing: boolean;
  /** The Resume prompt is not answered yet; the scan handler drops scans. */
  recoveryPending: boolean;
  /** The audit is being completed. */
  completing: boolean;
};

/**
 * Whether the audit scanner can take a waiting hardware code now.
 *
 * @param s - What is running on the screen.
 * @returns True when the next code may start.
 */
export function auditCanTakeScan(s: AuditScannerBusyState): boolean {
  return !s.processing && !s.recoveryPending && !s.completing;
}

/** Why a booking submit must wait, if it must. */
export type BookingSubmitRefusal = "refreshing" | "scanning" | null;

/**
 * Whether a booking submit (add, fulfil, check-in, check-out) must wait.
 *
 * - "refreshing": the booking is being read again after a send, and the one
 *   in hand is from before it.
 * - "scanning": a scan is still being looked up; the request takes the list
 *   as it is now, and the success OK clears the list, so that scan's row
 *   would be dropped unsent.
 *
 * @param s - The refresh hold, the processing lock and units-sheet lookups.
 * @returns The reason to wait, or null when the submit may go.
 */
export function bookingSubmitRefusal(s: {
  refreshPending: boolean;
  processing: boolean;
  qtyLookups: number;
}): BookingSubmitRefusal {
  if (s.refreshPending) return "refreshing";
  if (s.processing || s.qtyLookups > 0) return "scanning";
  return null;
}

/** How a booking read ended. */
export type BookingReadResult = "applied" | "superseded" | "failed";

/** What the scanner does after a post-send booking read. */
export type PostSendStep = "await-commit" | "read-again" | "ask";

/**
 * The next step after the booking read a send started (scanner codes wait
 * for it).
 *
 * - "applied": the hold lifts in the commit that shows the new booking.
 * - "superseded": a newer read owns the context but may fail or carry
 *   nothing of this send, so read again as the newest.
 * - "failed": ask the operator to try again or go back; scanning never
 *   resumes on the booking from before the send.
 *
 * @param result - How the read ended.
 * @returns The next step.
 */
export function postSendNextStep(result: BookingReadResult): PostSendStep {
  if (result === "applied") return "await-commit";
  if (result === "superseded") return "read-again";
  return "ask";
}

/** Numbers booking reads so only the newest answer is applied. */
export type ReadSequence = {
  /** Starts a read and returns its number. */
  begin: () => number;
  /** True when no read was started after this one (and not abandoned). */
  isLatest: (read: number) => boolean;
  /**
   * Gives the number back after a failed read: a failed read must not make
   * an earlier read that succeeds look older than it is.
   */
  abandon: (read: number) => void;
  /**
   * Makes every read in flight older than what the screen now knows, after a
   * send whose result the screen applied itself: their answers predate it.
   */
  supersedeAll: () => void;
};

/**
 * Creates the read sequence for one screen.
 *
 * `lib/read-tracker.ts` answers the same "newest read applies" question for
 * the workspace context and also owns its loading state; this one has no
 * loading state but lets a failed read give its number back and lets a
 * screen outrank every read in flight after it applied a send itself.
 *
 * @returns The sequence.
 */
export function createReadSequence(): ReadSequence {
  let latest = 0;
  /** Reads started and not abandoned, newest last. */
  const live: number[] = [];
  return {
    begin() {
      latest += 1;
      live.push(latest);
      return latest;
    },
    isLatest(read) {
      return live.length > 0 && live[live.length - 1] === read;
    },
    abandon(read) {
      const i = live.indexOf(read);
      if (i !== -1) live.splice(i, 1);
    },
    supersedeAll() {
      // A number that no read holds: everything started before it is older.
      latest += 1;
      live.length = 0;
      live.push(latest);
    },
  };
}

/**
 * Makes the next scan of the same code count again. A scanner press is
 * deliberate, so the camera's same-code memory and its pending cooldown
 * timer are cleared before a hardware code is looked up; otherwise a second
 * press on the same label is silently ignored, or the old timer erases the
 * code mid-lookup.
 *
 * @param lastScan - The screen's same-code memory (`useScanCooldown`).
 * @param cancelCooldown - Cancels the cooldown timer.
 */
export function clearSameCodeMemory(
  lastScan: { current: string },
  cancelCooldown: () => void
): void {
  cancelCooldown();
  lastScan.current = "";
}
