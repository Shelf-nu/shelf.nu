-- The Android notification channels the companion app reports creating.
-- Additive with a default, so existing rows read as "no channels reported"
-- and keep being sent on each category's fallback channel.
ALTER TABLE "PushToken" ADD COLUMN "channels" TEXT[] DEFAULT ARRAY[]::TEXT[];
