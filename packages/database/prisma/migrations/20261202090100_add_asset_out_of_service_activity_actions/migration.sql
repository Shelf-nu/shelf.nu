-- Taking an asset out of service emits ASSET_OUT_OF_SERVICE, putting it back
-- emits ASSET_BACK_IN_SERVICE. The DB enum must know both or activityEvent
-- inserts fail with Postgres 22P02 (invalid input value for enum). Separate
-- migration because an added enum value can't be used in the same transaction
-- it's created in. Additive and idempotent (IF NOT EXISTS); nothing in this
-- migration uses the new values.

-- AlterEnum
ALTER TYPE "ActivityAction" ADD VALUE IF NOT EXISTS 'ASSET_OUT_OF_SERVICE';
ALTER TYPE "ActivityAction" ADD VALUE IF NOT EXISTS 'ASSET_BACK_IN_SERVICE';
