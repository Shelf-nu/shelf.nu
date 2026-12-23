/**
 * Hardware scan gates: the decisions the two scan screens make about scanner
 * input, as pure functions so each condition has a behaviour test.
 *
 * - When a screen's hidden field may hold focus (`*CatcherActive`).
 * - When the screen may take the next waiting code (`*CanTakeScan`).
 * - Why a booking submit must wait (`bookingSubmitRefusal`,
 *   `submitListChanged`).
 * - Whether a units sheet's row is still listed (`editedRowListed`).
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
export type BookingSubmitRefusal =
  | "refreshing"
  | "scanning"
  | "list-changed"
  | null;

/** A booking list row, as far as a submit request reads it. */
export type SubmitListRow = {
  type: string;
  targetId: string;
  bookingQuantity?: number | null;
};

/**
 * Whether the booking list differs from the one a submit's confirm dialog
 * was built from. The request is built from that earlier list, so a row a
 * scanner code added behind the dialog would not be sent, and the success
 * OK clears the list.
 *
 * @param shown - The list when the submit was tapped.
 * @param now - The list when the confirm is answered.
 * @returns True when a row was added, removed or its units changed.
 */
export function submitListChanged(
  shown: readonly SubmitListRow[],
  now: readonly SubmitListRow[]
): boolean {
  if (shown.length !== now.length) return true;
  const key = (row: SubmitListRow) =>
    `${row.type}:${row.targetId}:${row.bookingQuantity ?? ""}`;
  const counts = new Map<string, number>();
  for (const row of shown) {
    counts.set(key(row), (counts.get(key(row)) ?? 0) + 1);
  }
  for (const row of now) {
    const left = counts.get(key(row)) ?? 0;
    if (left === 0) return true;
    counts.set(key(row), left - 1);
  }
  return false;
}

/**
 * Whether a booking submit (add, fulfil, check-in, check-out) must wait.
 *
 * - "refreshing": the booking is being read again after a send, and the one
 *   in hand is from before it.
 * - "scanning": a scan is still being looked up, or a scanner code is
 *   waiting to be; the request takes the list as it is now, and the success
 *   OK clears the list, so that scan's row would be dropped unsent.
 * - "list-changed": the list changed after the submit was tapped (a code
 *   was looked up behind the confirm dialog); the request would leave the
 *   new row out.
 *
 * @param s - The refresh hold, the processing lock, units-sheet lookups,
 *   scanner codes not looked up yet, and whether the list changed since the
 *   submit was tapped.
 * @returns The reason to wait, or null when the submit may go.
 */
export function bookingSubmitRefusal(s: {
  refreshPending: boolean;
  processing: boolean;
  qtyLookups: number;
  backlog: number;
  listChanged: boolean;
}): BookingSubmitRefusal {
  if (s.refreshPending) return "refreshing";
  if (s.processing || s.qtyLookups > 0 || s.backlog > 0) return "scanning";
  if (s.listChanged) return "list-changed";
  return null;
}

/**
 * What a refused booking submit tells the operator.
 *
 * @param refusal - Why the submit must wait.
 * @returns The alert's title and message.
 */
export function submitRefusalAlert(
  refusal: Exclude<BookingSubmitRefusal, null>
): { title: string; message: string } {
  if (refusal === "refreshing") {
    return {
      title: "Refreshing booking",
      message: "Wait for the booking to refresh, then try again.",
    };
  }
  if (refusal === "list-changed") {
    return {
      title: "The list changed",
      message:
        "A scan was added after you tapped submit. Check the list, then submit again.",
    };
  }
  return {
    title: "Still reading a scan",
    message: "Wait for the last scan to finish, then try again.",
  };
}

/**
 * Whether the row a units sheet edits is still in the list. A row that leaves
 * the list (a save, a removal, a workspace switch) hides its sheet without
 * closing it.
 *
 * @param qrId - The edited row's code, or null when no sheet is open.
 * @param items - The list.
 * @returns True when a sheet is open and its row is listed.
 */
export function editedRowListed(
  qrId: string | null,
  items: readonly { qrId: string }[]
): boolean {
  return items.some((item) => item.qrId === qrId);
}

/**
 * `keyboardShouldPersistTaps` for a list on a scan screen. While the hidden
 * field may hold focus, Android 10 and older treat it as an open keyboard,
 * and a list on the default setting swallows the first tap to close it, so
 * taps must reach the controls. Otherwise (the "Enter code" field is open)
 * the first tap only closes that keyboard, as on any other screen.
 *
 * @param fieldActive - The scan screen's hidden field may hold focus.
 * @returns The list's setting.
 */
export function scanListTaps(fieldActive: boolean): "always" | "never" {
  return fieldActive ? "always" : "never";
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

/**
 * Reads the booking for the scanner and applies the answer only when it is
 * still wanted: the read succeeded, the workspace is the one it was asked
 * for, and no later read owns the context.
 *
 * @param read - Fetches the booking (a failed fetch resolves without data
 *   or rejects).
 * @param reads - The screen's read sequence.
 * @param workspaceChanged - True when the workspace changed since the read
 *   was asked for.
 * @param apply - Sets the booking on screen.
 * @returns How the read ended.
 */
export async function readBookingForScanner<T>({
  read,
  reads,
  workspaceChanged,
  apply,
}: {
  read: () => Promise<{ data?: T | null }>;
  reads: ReadSequence;
  workspaceChanged: () => boolean;
  apply: (data: T) => void;
}): Promise<BookingReadResult> {
  const number = reads.begin();
  let data: T | null | undefined;
  try {
    ({ data } = await read());
  } catch {
    // No data is a failed read, whichever way it failed.
  }
  if (!data || workspaceChanged()) {
    // A failed read leaves the previous booking in place.
    reads.abandon(number);
    return "failed";
  }
  if (!reads.isLatest(number)) return "superseded";
  apply(data);
  return "applied";
}

/**
 * Runs the booking read that follows a send while scanner codes wait for it.
 * Scanner input and submits stay held from the start; the read repeats while
 * a newer read owns the booking. A failed read asks the operator to try
 * again or leave, never resuming on the booking from before the send, except
 * after a workspace switch, which already dropped the waiting codes.
 *
 * @param p.read - Reads the booking (`fetchBookingCtx`).
 * @param p.hold - Holds or releases scanner input and submits.
 * @param p.setRefreshing - Shows or hides "Refreshing booking...".
 * @param p.stillMounted - False once the scanner has closed.
 * @param p.workspaceChanged - True when the workspace changed since the send.
 * @param p.ask - Asks after a failed read; `retry` reads again.
 */
export function runPostSendRefresh(p: {
  read: () => Promise<BookingReadResult>;
  hold: (on: boolean) => void;
  setRefreshing: (on: boolean) => void;
  stillMounted: () => boolean;
  workspaceChanged: () => boolean;
  ask: (retry: () => void) => void;
}): void {
  const attempt = () => {
    p.hold(true);
    p.setRefreshing(true);
    void p.read().then((result) => {
      // The scanner closed: its queue is gone and a message would land on
      // another screen.
      if (!p.stillMounted()) return;
      p.setRefreshing(false);
      const step = postSendNextStep(result);
      // Applied: the screen lifts the hold in the commit that shows it.
      if (step === "await-commit") return;
      if (step === "read-again") {
        attempt();
        return;
      }
      if (p.workspaceChanged()) {
        p.hold(false);
        return;
      }
      p.ask(attempt);
    });
  };
  attempt();
}

/**
 * The message of the alert after a failed post-send read.
 *
 * @param unsent - Rows scanned since the send, discarded by going back.
 * @returns The message.
 */
export function refreshFailedMessage(unsent: number): string {
  const rows =
    unsent > 0
      ? ` and the ${unsent} item${unsent === 1 ? "" : "s"} scanned since`
      : "";
  return `Scans made during the send are waiting and run once it refreshes. Going back discards them${rows}.`;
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
      return live[live.length - 1] === read;
    },
    abandon(read) {
      const i = live.indexOf(read);
      if (i !== -1) live.splice(i, 1);
    },
    supersedeAll() {
      // No read in flight can be the newest any more; the next one started
      // is.
      live.length = 0;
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
