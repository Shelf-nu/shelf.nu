/* eslint-disable no-console */
/**
 * Protects database objects that `schema.prisma` does not describe from being
 * dropped by a generated migration.
 *
 * `prisma migrate dev` diffs the schema against the database. An index or a
 * foreign key that exists only in hand-written migration SQL looks like drift
 * to it, so a generated migration drops it. `db:prepare-migration` runs
 * `post-migration.ts` right after generating, which strips those drops from
 * the newest migration before anyone commits it.
 *
 * Add an object here whenever a migration creates one that the schema cannot
 * describe. `protected-indexes.test.ts` fails when a migration creates a
 * foreign key that is neither in the schema nor in this list.
 *
 * @see {@link file://./post-migration.ts}
 * @see {@link file://./../../../apps/docs/protected-indexes.md}
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

/**
 * Indexes created by hand-written migrations, kept for query performance.
 *
 * _AssetToTag_asset_idx: Optimizes tag filtering operations
 * PdfTemplate_*: partial and expression unique indexes Prisma cannot model
 * BookingAssetSource_slice_kind_location_key: a NULLS NOT DISTINCT unique
 * index Prisma cannot model
 * Mention_*: one partial unique per note link, one row per person and comment
 * RoleMention_*: one partial unique per note link, one row per role and comment
 * Notification_unread_idx: partial index for the unread count
 */
export const PROTECTED_INDEXES = [
  "_AssetToTag_asset_idx", // Critical for tag filtering performance
  // At most one default template per workspace and kind (partial unique).
  "PdfTemplate_one_default_per_organization_kind",
  // Template names unique per workspace and kind, ignoring case (lower(name)).
  "PdfTemplate_organizationId_kind_lower_name_key",
  // One source row per (slice, kind, location), NULLS NOT DISTINCT. Also the
  // index for BookingAssetSource_bookingAssetId_fkey.
  "BookingAssetSource_slice_kind_location_key",
  // One mention per person and comment, per note table (partial uniques).
  "Mention_bookingNoteId_mentionedUserId_key",
  "Mention_noteId_mentionedUserId_key",
  "Mention_auditNoteId_mentionedUserId_key",
  "Mention_locationNoteId_mentionedUserId_key",
  // Unread notifications per recipient and workspace (partial).
  "Notification_unread_idx",
  // One role mention per role and comment, per note table (partial uniques).
  "RoleMention_bookingNoteId_role_key",
  "RoleMention_noteId_role_key",
  "RoleMention_auditNoteId_role_key",
  "RoleMention_locationNoteId_role_key",
] as const;

/**
 * Foreign keys on plain columns that deliberately have no Prisma `@relation`.
 *
 * Each column is declared without a relation because adding one pushes the
 * extended client's generics past TypeScript's instantiation limit (TS2321).
 * The migration that adds the column creates the FK by hand, so the database
 * keeps its `ON DELETE` behaviour while Prisma does not know the FK exists.
 */
export const PROTECTED_FOREIGN_KEYS = [
  // Deleting a custom field removes the asset model defaults for it (CASCADE).
  "AssetModelCustomFieldDefault_customFieldId_fkey",
  // Booking slice provenance; each is SET NULL when its target is deleted.
  "BookingAsset_assetKitId_fkey",
  "BookingAsset_bookingModelRequestId_fkey",
  "BookingAsset_sourceKitId_fkey",
  "BookingAsset_sourceLocationId_fkey",
  // Which booking slice a consumption log row is attributed to (SET NULL).
  "ConsumptionLog_bookingAssetId_fkey",
  // Booking slice source rows: removed with their slice and workspace; a
  // location with source rows cannot be deleted (NO ACTION).
  "BookingAssetSource_bookingAssetId_fkey",
  "BookingAssetSource_locationId_fkey",
  "BookingAssetSource_organizationId_fkey",
  // Disposition shares: removed with their log, booking, asset and workspace;
  // orphaned (SET NULL) when their slice or source row is removed.
  "BookingDispositionShare_consumptionLogId_fkey",
  "BookingDispositionShare_bookingId_fkey",
  "BookingDispositionShare_assetId_fkey",
  "BookingDispositionShare_bookingAssetId_fkey",
  "BookingDispositionShare_bookingAssetSourceId_fkey",
  "BookingDispositionShare_organizationId_fkey",
  // A mention leaves with its comment and with the mentioned account, and a
  // notification with its recipient's account (all CASCADE).
  "Mention_mentionedUserId_fkey",
  "Mention_bookingNoteId_fkey",
  "Mention_noteId_fkey",
  "Mention_auditNoteId_fkey",
  "Mention_locationNoteId_fkey",
  "Notification_recipientUserId_fkey",
  // A role mention leaves with its comment and its author's account (CASCADE).
  "RoleMention_authorUserId_fkey",
  "RoleMention_bookingNoteId_fkey",
  "RoleMention_noteId_fkey",
  "RoleMention_auditNoteId_fkey",
  "RoleMention_locationNoteId_fkey",
] as const;

/** Escapes a database object name for use inside a regular expression. */
function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Removes the statements that would drop a protected index or foreign key
 * from migration SQL, together with the `-- DropIndex` / `-- DropForeignKey`
 * comment Prisma writes above each one. Every other statement is kept.
 *
 * @param sql - The SQL of a generated migration
 * @returns The SQL without protected drops, and the names it kept from being dropped
 */
export function stripProtectedDrops(sql: string): {
  sql: string;
  protectedNames: string[];
} {
  let content = sql;
  const protectedNames: string[] = [];

  for (const index of PROTECTED_INDEXES) {
    // Prisma writes the index schema-qualified (`"public"."<name>"`).
    const pattern = new RegExp(
      `(?:-- DropIndex\\s*)?DROP INDEX\\s+(?:IF EXISTS\\s+)?(?:"[^"]+"\\.)?["']?${escapeRegExp(
        index
      )}["']?;[^\\S\\n]*\\n?`,
      "gi"
    );
    if (pattern.test(content)) {
      content = content.replace(pattern, "");
      protectedNames.push(index);
    }
  }

  for (const foreignKey of PROTECTED_FOREIGN_KEYS) {
    // Prisma writes the table schema-qualified (`"public"."<Table>"`).
    const pattern = new RegExp(
      `(?:-- DropForeignKey\\s*)?ALTER TABLE\\s+(?:"[^"]+"\\.)?"[^"]+"\\s+DROP CONSTRAINT\\s+(?:IF EXISTS\\s+)?"${escapeRegExp(
        foreignKey
      )}";[^\\S\\n]*\\n?`,
      "gi"
    );
    if (pattern.test(content)) {
      content = content.replace(pattern, "");
      protectedNames.push(foreignKey);
    }
  }

  if (protectedNames.length > 0) {
    // Each removed block leaves the blank line that separated it from the
    // next one; fold those so the migration reads as if Prisma wrote it.
    content = content
      .replace(/^\s+/, "")
      .replace(/\n(?:[^\S\n]*\n){2,}/g, "\n\n");
  }

  return { sql: content, protectedNames };
}

/**
 * Removes drops of protected indexes and foreign keys from the newest
 * migration file, in place.
 *
 * @throws {Error} If the migrations directory cannot be read or if migration files cannot be processed
 */
export function protectIndexesInMigration(): void {
  try {
    // Get the directory path using ESM compatible approach
    const currentFilePath = fileURLToPath(import.meta.url);
    const currentDir = path.dirname(currentFilePath);
    const migrationsDir = path.join(currentDir, "..", "prisma", "migrations");

    const migrations = fs
      .readdirSync(migrationsDir)
      .filter((file) =>
        fs.statSync(path.join(migrationsDir, file)).isDirectory()
      )
      .sort((a, b) => b.localeCompare(a)); // Get latest migration first

    const latestMigration = migrations[0];
    if (!latestMigration) {
      console.log("No migrations found to process");
      return;
    }

    const migrationPath = path.join(
      migrationsDir,
      latestMigration,
      "migration.sql"
    );
    if (!fs.existsSync(migrationPath)) {
      console.log(`No migration file found in ${latestMigration}`);
      return;
    }

    const { sql, protectedNames } = stripProtectedDrops(
      fs.readFileSync(migrationPath, "utf8")
    );

    if (protectedNames.length > 0) {
      fs.writeFileSync(migrationPath, sql);
      for (const name of protectedNames) {
        console.log(`Protected ${name} from being dropped`);
      }
      console.log(`Successfully processed migration ${latestMigration}`);
    } else {
      console.log("No protected indexes or foreign keys were dropped");
    }
  } catch (error) {
    console.error(
      "Failed to process migration for protected indexes and foreign keys:",
      error
    );
    throw error;
  }
}
