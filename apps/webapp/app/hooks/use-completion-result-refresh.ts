/**
 * Completion Result Refresh
 *
 * Keeps the saved result in the scanner drawer's Complete Audit dialog
 * current. The audit layout's loader does not re-run after each scan saved
 * from the scanner (see its `shouldRevalidate`), so the result is read fresh
 * when the dialog opens and again when a scan saved while it is open leaves
 * the save queue. Until the latest of those reads is back, completion is
 * held and the dialog shows that its figures are being updated in place of
 * them, so it never shows or confirms a summary from before the latest scans.
 *
 * @see {@link file://./../components/audit/audit-drawer.tsx}
 * @see {@link file://./../routes/_layout+/audits.$auditId.tsx}
 */
import {
  startTransition,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

/**
 * Refreshes the Complete Audit dialog's result and says when to hold
 * completion for it.
 *
 * @param args.pendingScanCount - scans not saved yet; a drop while the dialog
 *   is open means one was saved, so the result is read again
 * @param args.revalidate - reads the saved result again (the router's
 *   revalidation), settling when the new result is in
 * @returns `isRefreshing`, true while completion should wait for a read, and
 *   `onDialogOpenChange`, to call on every open and close of the dialog
 */
export function useCompletionResultRefresh({
  pendingScanCount,
  revalidate,
}: {
  pendingScanCount: number;
  revalidate: () => Promise<void>;
}): { isRefreshing: boolean; onDialogOpenChange: (open: boolean) => void } {
  const [isReading, setIsReading] = useState(false);
  // Reads can overlap (one on opening, one per scan saved while open): only
  // the latest one to start may end the hold. The router settles a read when
  // its loaders are done; a loader that fails shows the page's error screen.
  const latestReadRef = useRef(0);
  const read = useCallback(() => {
    latestReadRef.current += 1;
    const thisRead = latestReadRef.current;
    setIsReading(true);
    void revalidate().finally(() => {
      if (latestReadRef.current !== thisRead) return;
      // In a transition, as the router delivers the new data: an urgent
      // update would render the end of the hold first, with the old result
      // still on screen.
      startTransition(() => setIsReading(false));
    });
  }, [revalidate]);

  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const onDialogOpenChange = useCallback(
    (open: boolean) => {
      setIsDialogOpen(open);
      if (open) read();
    },
    [read]
  );

  // The scanner keeps scanning while the dialog is open: when a scan saved
  // meanwhile leaves the queue, read the result again.
  const previousPendingRef = useRef(pendingScanCount);
  // In the render where such a scan leaves the queue, before the effect below
  // starts its read, completion is already held.
  const isReadDue =
    isDialogOpen && pendingScanCount < previousPendingRef.current;
  useEffect(() => {
    const wasPending = previousPendingRef.current;
    previousPendingRef.current = pendingScanCount;
    if (isDialogOpen && pendingScanCount < wasPending) read();
  }, [pendingScanCount, isDialogOpen, read]);

  return { isRefreshing: isReading || isReadDue, onDialogOpenChange };
}
