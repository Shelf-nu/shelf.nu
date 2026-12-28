-- Check the manual placement total only on writes that can grow it.
--
-- `enforce_asset_location_sum_within_total` keeps
--   SUM(AssetLocation.quantity WHERE assetKitId IS NULL) <= Asset.quantity
-- for quantity-tracked assets. It is a deferred constraint trigger, so every
-- row event is checked against the asset's total at commit.
--
-- The total can legitimately sit above stock: when units held in custody or
-- out on a booking are consumed, lost or damaged and the asset is placed at
-- several locations, nothing records which location lost them, so the stock
-- decrease leaves the placements alone (`reconcileManualPlacementsForStockDecrease`
-- returns `ambiguous`) and the operator fixes them in Manage placements.
--
-- A row event that cannot raise the manual total is therefore never checked:
--   - DELETE: removes units from the total;
--   - a kit-driven row (assetKitId set): outside the manual total, and bounded
--     by `enforce_asset_kit_sum_within_total`;
--   - an UPDATE of a manual row of the same asset to the same or fewer units.
-- Otherwise lowering one placement, or moving a kit the asset belongs to,
-- would fail for as long as the total stayed above stock, and the commit that
-- lowers it is exactly the one that has to succeed.
--
-- Every write that adds manual units (INSERT of a manual row, a raised
-- quantity, a kit-driven row turned manual, a row moved to another asset) is
-- still checked against the final total.
CREATE OR REPLACE FUNCTION enforce_asset_location_sum_within_total()
RETURNS TRIGGER AS $$
DECLARE
  asset_total INT;
  pivot_sum   INT;
  asset_id    TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RETURN NULL;
  END IF;

  IF NEW."assetKitId" IS NOT NULL THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE'
     AND OLD."assetKitId" IS NULL
     AND NEW."assetId" = OLD."assetId"
     AND NEW.quantity <= OLD.quantity THEN
    RETURN NULL;
  END IF;

  asset_id := NEW."assetId";
  SELECT quantity INTO asset_total FROM "Asset" WHERE id = asset_id;

  -- INDIVIDUAL assets have asset_total = NULL. The single-row trigger
  -- already keeps the count at 1; nothing to enforce here.
  IF asset_total IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(SUM(quantity), 0) INTO pivot_sum
    FROM "AssetLocation"
    WHERE "assetId" = asset_id
      AND "assetKitId" IS NULL;

  IF pivot_sum > asset_total THEN
    RAISE EXCEPTION 'AssetLocation total % exceeds Asset.quantity % for asset %',
      pivot_sum, asset_total, asset_id USING ERRCODE = 'check_violation';
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
