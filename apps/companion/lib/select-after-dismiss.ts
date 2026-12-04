/**
 * Holds a pick made inside a page-sheet picker until the sheet has finished
 * closing, then hands it to the caller.
 *
 * On iOS a native alert or another modal presented while a `<Modal
 * presentationStyle="pageSheet">` is still animating away can stall the UI
 * or leave an invisible window on top that swallows taps. Pickers whose
 * `onSelect` opens a confirm alert (assign custody) or a second sheet
 * (quantity) must therefore deliver the pick from the Modal's `onDismiss`,
 * not from the row tap.
 *
 * React Native fires `onDismiss` on iOS only, so Android delivers at once. A
 * fallback timer delivers the pick if the close event never arrives, so a
 * missed native event can never swallow a selection.
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it.
 *
 * @see {@link file://./select-after-dismiss.test.ts}
 * @see {@link file://./../components/team-member-picker.tsx}
 */

/**
 * Longest wait for the close event before the pick is delivered anyway.
 *
 * A page-sheet slide close normally ends in about 0.3 to 0.5s, so this leaves
 * two to three times that as headroom. The controller cannot tell a missed
 * `onDismiss` from a slow close: a close slower than this delivers the pick
 * while the sheet is still leaving. That rare overlap is accepted, because
 * having no fallback would silently drop the pick whenever the event is
 * missed. A longer delay narrows the overlap but makes a missed-event pick
 * feel slower.
 */
export const SELECT_AFTER_DISMISS_FALLBACK_MS = 1000;

/** Options for {@link createSelectAfterDismiss}. */
type SelectAfterDismissOptions<T> = {
  /** True where the platform reports the end of the close (iOS). */
  waitForDismiss: boolean;
  /** Receives the pick once it is safe to open an alert or another sheet. */
  deliver: (item: T) => void;
  /** Fallback delay; defaults to {@link SELECT_AFTER_DISMISS_FALLBACK_MS}. */
  fallbackMs?: number;
  /** Timer functions, injectable for tests. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

/** Controller returned by {@link createSelectAfterDismiss}. */
export type SelectAfterDismiss<T> = {
  /** Records a pick. The caller closes the sheet right after. */
  select: (item: T) => void;
  /** Call from the Modal's `onDismiss`: delivers a held pick, if any. */
  dismissed: () => void;
  /** Drops a held pick without delivering it (the picker is unmounting). */
  cancel: () => void;
};

/**
 * Creates the hold-until-closed controller for one picker instance.
 *
 * Only the first pick per close counts: a second tap while the sheet is
 * sliding away is ignored, so one gesture never opens two confirmations.
 *
 * @param options - Platform behavior, the delivery callback and timers
 * @returns The controller to wire into the picker
 */
export function createSelectAfterDismiss<T>({
  waitForDismiss,
  deliver,
  fallbackMs = SELECT_AFTER_DISMISS_FALLBACK_MS,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (handle) =>
    clearTimeout(handle as ReturnType<typeof setTimeout>),
}: SelectAfterDismissOptions<T>): SelectAfterDismiss<T> {
  let held: { item: T } | null = null;
  let timer: unknown = null;

  const disarm = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const flush = () => {
    disarm();
    const pick = held;
    held = null;
    if (pick) deliver(pick.item);
  };

  return {
    select(item) {
      if (!waitForDismiss) {
        deliver(item);
        return;
      }
      if (held) return;
      held = { item };
      timer = setTimer(flush, fallbackMs);
    },
    dismissed: flush,
    cancel() {
      disarm();
      held = null;
    },
  };
}
