-- Booking source contract: check 2 looks up a group's LEGACY slices through
-- the booking-first indexes.
--
-- "BookingAsset" has no plain index on "bookingId". Its booking-first indexes
-- are the two partial uniques, "BookingAsset_manual_unique" ("bookingId",
-- "assetId") WHERE "assetKitId" IS NULL and "BookingAsset_kit_unique"
-- ("bookingId", "assetKitId") WHERE "assetKitId" IS NOT NULL. A lookup by
-- ("bookingId", "assetId") that says nothing about "assetKitId" can use
-- neither, so Postgres reads every slice of the asset in every booking through
-- "BookingAsset_assetId_idx" and filters by booking. Check 2 runs at COMMIT
-- for every converted group a transaction touches, so that cost grows with the
-- asset's whole booking history.
--
-- Check 2 runs as two lookups, one per partial index: standalone slices
-- ("assetKitId" IS NULL, through "BookingAsset_manual_unique") and kit slices
-- ("assetKitId" IS NOT NULL, through "BookingAsset_kit_unique" on its leading
-- "bookingId", so the scan stays within one booking's kit slices). Together
-- they cover every slice of the group, exactly as the single lookup did: the
-- kit half matches on the slice's own "assetId", never on the asset's kit
-- memberships, so a kit slice whose membership row belongs to another asset
-- is still caught.
--
-- Only check 2 changes. Every other statement of the function, and every
-- trigger that calls it, is as in 20261112100100_booking_source_contract.

-- Checks 2, 9 and 10 for one (booking, asset) group, on its final state.
CREATE OR REPLACE FUNCTION check_booking_source_group(p_booking_id text, p_asset_id text)
RETURNS void AS $$
DECLARE
  bad       record;
  share_ids text[];
BEGIN
  -- Deleting a booking removes its shares; its logs need no reconciliation.
  IF NOT EXISTS (SELECT 1 FROM "Booking" WHERE id = p_booking_id) THEN
    RETURN;
  END IF;

  -- An unconverted (LEGACY) group has nothing more to check.
  IF NOT booking_source_group_is_converted(p_booking_id, p_asset_id) THEN
    RETURN;
  END IF;

  -- Check 2: a converted group has no LEGACY slice. Standalone and kit slices
  -- are looked up separately so each lookup can use its partial index.
  IF EXISTS (
    SELECT 1 FROM "BookingAsset"
    WHERE "bookingId" = p_booking_id AND "assetId" = p_asset_id
      AND "assetKitId" IS NULL
      AND "sourceAllocation" = 'LEGACY'
  ) OR EXISTS (
    SELECT 1 FROM "BookingAsset"
    WHERE "bookingId" = p_booking_id AND "assetId" = p_asset_id
      AND "assetKitId" IS NOT NULL
      AND "sourceAllocation" = 'LEGACY'
  ) THEN
    RAISE EXCEPTION 'booking_source_check_2: converted group (booking %, asset %) has a LEGACY slice',
      p_booking_id, p_asset_id USING ERRCODE = 'check_violation';
  END IF;

  -- Check 9: every disposition log of the group is fully shared.
  SELECT l.id, l.quantity, COALESCE(sum(d.quantity), 0) AS shared
  INTO bad
  FROM "ConsumptionLog" l
  LEFT JOIN "BookingDispositionShare" d ON d."consumptionLogId" = l.id
  WHERE l."bookingId" = p_booking_id
    AND l."assetId" = p_asset_id
    AND booking_source_is_disposition(l.category::text)
  GROUP BY l.id, l.quantity
  HAVING COALESCE(sum(d.quantity), 0) <> l.quantity
  LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'booking_source_check_9: log % of group (booking %, asset %) has quantity % but shares of %',
      bad.id, p_booking_id, p_asset_id, bad.quantity, bad.shared
      USING ERRCODE = 'check_violation';
  END IF;

  -- Check 10 (and the share half of 6) for every share of the group.
  SELECT array_agg(d.id) INTO share_ids
  FROM "BookingDispositionShare" d
  WHERE d."bookingId" = p_booking_id AND d."assetId" = p_asset_id;

  PERFORM check_booking_source_shares(share_ids);
END;
$$ LANGUAGE plpgsql;
