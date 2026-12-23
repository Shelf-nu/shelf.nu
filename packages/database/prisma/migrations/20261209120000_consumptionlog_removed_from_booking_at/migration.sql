-- When the slice a ConsumptionLog was tagged with is removed from its
-- booking, the log stays on the booking for its history, but its units are
-- no longer the booking's to reconcile. This column marks those logs so the
-- booking's counts (units still out, remaining to check in, units held) skip
-- them, while activity, receipts, the stock ledger and reports keep them.
--
-- Nullable, no default: every existing log stays NULL. Logs already orphaned
-- by an earlier slice removal cannot be told apart from other untagged logs,
-- so they are left as they are.

ALTER TABLE "ConsumptionLog"
  ADD COLUMN "removedFromBookingAt" TIMESTAMP(3);
