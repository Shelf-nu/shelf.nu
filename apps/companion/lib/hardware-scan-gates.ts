/**
 * Hardware scan gates: the decisions the two scan screens make about scanner
 * input, and the small flows around them with their effects passed in, so
 * each condition has a behaviour test.
 *
 * - When a screen's hidden field may hold focus (`*CatcherActive`).
 * - When the screen may take the next waiting code (`*CanTakeScan`).
 * - Why a booking submit must wait (`bookingSubmitRefusal`,
 *   `submitListChanged`).
 * - Whether a units sheet's row is still listed (`editedRowListed`).
 * - Whether a list's first tap acts or closes the keyboard (`scanListTaps`).
 * - Whether the booking is still on its way (`createBookingLoad`).
 * - What follows a booking read after a send (`postSendNextStep`,
 *   `runPostSendRefresh`).
 * - How a booking read for the scanner ended (`readBookingForScanner`).
 * - The same-code reset a scanner press makes (`clearSameCodeMemory`).
 * - Alerts that hold scans, also when asked for in the background
 *   (`createHeldAlert`, `whenAppActive`).
 *
 * Every condition of a gate is a named, required field, so a screen that stops passing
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
  /** The booking a scan is judged against is not on screen yet. */
  bookingLoading: boolean;
  /** The last scan's error has just come up (`useRefusalHold`). */
  refusalShown: boolean;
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
    !s.refreshPending &&
    !s.bookingLoading &&
    !s.refusalShown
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
  /** The last scan's error has just come up (`useRefusalHold`). */
  refusalShown: boolean;
};

/**
 * Whether the audit scanner can take a waiting hardware code now.
 *
 * @param s - What is running on the screen.
 * @returns True when the next code may start.
 */
export function auditCanTakeScan(s: AuditScannerBusyState): boolean {
  return (
    !s.processing && !s.recoveryPending && !s.completing && !s.refusalShown
  );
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
 * - "scanning": a scan is still being looked up, its units sheet waits for
 *   an answer, or a scanner code is waiting to be looked up; the request takes
 *   the list as it is now, and the success OK clears the list, so that scan's
 *   row would be dropped unsent.
 * - "list-changed": the list changed after the submit was tapped (a code
 *   was looked up behind the confirm dialog); the request would leave the
 *   new row out.
 *
 * A camera lookup does not hold up the tap on submit: mostly it is a listed
 * label read again. The confirm still waits for it, and refuses the row it
 * adds.
 *
 * @param s - The refresh hold, the processing lock, whether a camera lookup
 *   holds it while the submit is only tapped, units-sheet lookups, an
 *   open (or opening) units sheet, scanner codes not looked up yet, and
 *   whether the list changed since the submit was tapped.
 * @returns The reason to wait, or null when the submit may go.
 */
export function bookingSubmitRefusal(s: {
  refreshPending: boolean;
  processing: boolean;
  cameraLookupAtTap: boolean;
  qtyLookups: number;
  unitsSheetOpen: boolean;
  backlog: number;
  listChanged: boolean;
}): BookingSubmitRefusal {
  if (s.refreshPending) return "refreshing";
  const lookup = s.processing && !s.cameraLookupAtTap;
  if (lookup || s.qtyLookups > 0 || s.unitsSheetOpen || s.backlog > 0) {
    return "scanning";
  }
  if (s.listChanged) return "list-changed";
  return null;
}

/**
 * Whether the check-out source sheet keeps its answers when its confirm is
 * refused. A lookup that runs ends by itself; a waiting scanner code does not:
 * the queue stands still while the sheet is open. Any other reason goes back
 * to the list, to be checked again.
 *
 * @param refusal - Why the submit must wait.
 * @param backlog - Scanner codes not looked up yet.
 * @returns True when the sheet may stay open.
 */
export function sourceSheetStays(
  refusal: Exclude<BookingSubmitRefusal, null>,
  backlog: number
): boolean {
  return refusal === "scanning" && backlog === 0;
}

/**
 * What the operator reads when a scanner label did not arrive whole (see
 * `createKeystrokeCollector`): nothing was looked up.
 */
export const CUT_SCAN = {
  title: "Scan not complete",
  message: "Scan that label again.",
};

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

/** What createBookingLoad returns. */
export type BookingLoad = {
  /** Call with each booking read as it starts. */
  track: (read: Promise<BookingReadResult>) => void;
  /**
   * True while the newest read runs, and after it was applied: the answer is
   * then set but may not be on screen yet, so the caller also checks whether
   * the booking is there. False before any read and once the newest one
   * ended without a booking.
   */
  onItsWay: () => boolean;
};

/**
 * Tells a booking that is still on its way from one that failed to load.
 * Scanner codes wait for the first; for the second they go to the scan
 * handler, which says so and reads the booking again.
 *
 * @returns The tracker, with no read yet.
 */
export function createBookingLoad(): BookingLoad {
  let newest: Promise<BookingReadResult> | null = null;
  let onItsWay = false;
  return {
    track(read) {
      newest = read;
      onItsWay = true;
      void read.then((result) => {
        // An older read says nothing about the one that replaced it.
        if (newest === read) onItsWay = result === "applied";
      });
    },
    onItsWay: () => onItsWay,
  };
}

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
 * for, and `apply` takes it.
 *
 * @param read - Fetches the booking (a failed fetch resolves without data
 *   or rejects).
 * @param workspaceChanged - True when the workspace changed since the read
 *   was asked for.
 * @param apply - Sets the booking on screen; false when a newer read or a
 *   local patch overtook this one, which is then not set.
 * @returns How the read ended.
 */
export async function readBookingForScanner<T>({
  read,
  workspaceChanged,
  apply,
}: {
  read: () => Promise<{ data?: T | null }>;
  workspaceChanged: () => boolean;
  apply: (data: T) => boolean;
}): Promise<BookingReadResult> {
  let data: T | null | undefined;
  try {
    ({ data } = await read());
  } catch {
    // No data is a failed read, whichever way it failed.
  }
  if (!data || workspaceChanged()) {
    // A failed read leaves the previous booking in place.
    return "failed";
  }
  return apply(data) ? "applied" : "superseded";
}

/**
 * Runs the booking read that follows a send while scanner codes wait for it.
 * Scanner input and submits stay held from the start; the read repeats while
 * a newer read owns the booking. A failed read asks the operator to try
 * again or leave, never resuming on the booking from before the send. After a
 * workspace switch it changes nothing more: the switch dropped the waiting
 * codes and lifted this hold, and a hold set since belongs to another send.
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
    // The alert of a failed read can outlive the workspace it is about.
    if (p.workspaceChanged()) return;
    p.hold(true);
    p.setRefreshing(true);
    void p.read().then((result) => {
      // The scanner closed: its queue is gone and a message would land on
      // another screen.
      if (!p.stillMounted()) return;
      if (p.workspaceChanged()) return;
      p.setRefreshing(false);
      const step = postSendNextStep(result);
      // Applied: the screen lifts the hold in the commit that shows it.
      if (step === "await-commit") return;
      if (step === "read-again") {
        attempt();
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

/** The open alert that holds scans, or null when none does. */
export type AlertHold = { current: object | null };

/** React Native's `AlertButton`, without a dependency on React Native. */
type HeldButton = {
  text?: string;
  onPress?: () => void;
  style?: "default" | "cancel" | "destructive";
};

/** What `whenAppActive` needs of React Native's `AppState`. */
type AppActivity = {
  currentState?: string | null;
  addEventListener: (
    type: "change",
    listener: (next: string) => void
  ) => { remove: () => void };
};

/**
 * Runs `show` now, or once the app is back in front: Android can drop an
 * alert that is asked for in the background, without a word.
 *
 * @param app - React Native's `AppState`.
 * @param show - Shows the alert.
 */
export function whenAppActive(app: AppActivity, show: () => void): void {
  if (app.currentState !== "background" && app.currentState !== "inactive") {
    show();
    return;
  }
  const sub = app.addEventListener("change", (next) => {
    if (next !== "active") return;
    sub.remove();
    show();
  });
}

/**
 * Makes the function that shows an alert and holds scans until it is closed.
 *
 * The hold starts when the alert is asked for, also in the background: a
 * waiting code looked up before the result shows would be cleared by its OK.
 * Android can replace an alert with another one: then no button is pressed
 * and only `onDismiss` runs, and it can run after the next alert has set its
 * own hold, so an alert only ever releases its own.
 *
 * @param app - React Native's `AppState`.
 * @param alert - React Native's `Alert.alert`.
 * @returns Shows an alert and sets `hold` until it is closed.
 */
export function createHeldAlert(
  app: AppActivity,
  alert: (
    title: string,
    message: string,
    buttons: HeldButton[],
    options: { onDismiss: () => void }
  ) => void
) {
  return (
    hold: AlertHold,
    title: string,
    message: string,
    buttons: HeldButton[]
  ): void => {
    const own = {};
    hold.current = own;
    const release = () => {
      if (hold.current === own) hold.current = null;
    };
    const held = buttons.map((button) => ({
      ...button,
      onPress: () => {
        release();
        button.onPress?.();
      },
    }));
    whenAppActive(app, () =>
      alert(title, message, held, { onDismiss: release })
    );
  };
}
