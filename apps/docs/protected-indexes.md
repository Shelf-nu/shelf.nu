# Protected Indexes and Foreign Keys

## Overview

Some indexes and foreign keys exist only in hand-written migration SQL, not in
`schema.prisma`. `prisma migrate dev` diffs the schema against the database, sees
those objects as drift, and writes a `DROP` for them into the next generated
migration. Committed as it is, that migration would remove them in production.

`pnpm db:prepare-migration` runs a post-migration script right after Prisma
generates a migration. It strips the drops of every protected object from the
newest migration and prints what it kept.

## Protected indexes

- `_AssetToTag_asset_idx`: optimizes asset filtering by tags
- `BookingAssetSource_slice_kind_location_key`: one source row per booking
  slice, kind and location, `NULLS NOT DISTINCT` (Prisma cannot express it)
- `Mention_bookingNoteId_mentionedUserId_key`,
  `Mention_noteId_mentionedUserId_key`,
  `Mention_auditNoteId_mentionedUserId_key`,
  `Mention_locationNoteId_mentionedUserId_key`: partial unique indexes, one per
  comment table, that keep a person to one mention per comment
- `Notification_unread_idx`: partial index over unread notifications, for the
  unread count per recipient and workspace
- `RoleMention_bookingNoteId_role_key`, `RoleMention_noteId_role_key`,
  `RoleMention_auditNoteId_role_key`, `RoleMention_locationNoteId_role_key`:
  partial unique indexes, one per comment table, that keep a role to one role
  mention per comment

## Protected foreign keys

These columns deliberately have no Prisma `@relation`: adding one pushes the
extended client's generics past TypeScript's instantiation limit (TS2321). The
migration that adds each column creates its foreign key by hand, so the database
keeps the `ON DELETE` behaviour while Prisma does not know the key exists.

| Foreign key                                         | On delete of the target                                             |
| --------------------------------------------------- | ------------------------------------------------------------------- |
| `AssetModelCustomFieldDefault_customFieldId_fkey`   | `CASCADE`: the model's default goes with it                         |
| `BookingAsset_assetKitId_fkey`                      | `SET NULL`                                                          |
| `BookingAsset_bookingModelRequestId_fkey`           | `SET NULL`                                                          |
| `BookingAsset_sourceKitId_fkey`                     | `SET NULL`                                                          |
| `BookingAsset_sourceLocationId_fkey`                | `SET NULL`                                                          |
| `ConsumptionLog_bookingAssetId_fkey`                | `SET NULL`                                                          |
| `BookingAssetSource_bookingAssetId_fkey`            | `CASCADE`                                                           |
| `BookingAssetSource_locationId_fkey`                | `NO ACTION`: the delete fails while a source row names the location |
| `BookingAssetSource_organizationId_fkey`            | `CASCADE`                                                           |
| `BookingDispositionShare_consumptionLogId_fkey`     | `CASCADE`                                                           |
| `BookingDispositionShare_bookingId_fkey`            | `CASCADE`                                                           |
| `BookingDispositionShare_assetId_fkey`              | `CASCADE`                                                           |
| `BookingDispositionShare_bookingAssetId_fkey`       | `SET NULL`: the share becomes orphaned                              |
| `BookingDispositionShare_bookingAssetSourceId_fkey` | `SET NULL`                                                          |
| `BookingDispositionShare_organizationId_fkey`       | `CASCADE`                                                           |
| `Mention_auditNoteId_fkey`                          | `CASCADE`: a mention goes with its comment                          |
| `Mention_bookingNoteId_fkey`                        | `CASCADE`: a mention goes with its comment                          |
| `Mention_locationNoteId_fkey`                       | `CASCADE`: a mention goes with its comment                          |
| `Mention_mentionedUserId_fkey`                      | `CASCADE`                                                           |
| `Mention_noteId_fkey`                               | `CASCADE`: a mention goes with its comment                          |
| `Notification_recipientUserId_fkey`                 | `CASCADE`                                                           |
| `RoleMention_auditNoteId_fkey`                      | `CASCADE`: a role mention goes with its comment                     |
| `RoleMention_authorUserId_fkey`                     | `CASCADE`                                                           |
| `RoleMention_bookingNoteId_fkey`                    | `CASCADE`: a role mention goes with its comment                     |
| `RoleMention_locationNoteId_fkey`                   | `CASCADE`: a role mention goes with its comment                     |
| `RoleMention_noteId_fkey`                           | `CASCADE`: a role mention goes with its comment                     |

## Adding a new one

When a migration creates an index or a foreign key that the schema cannot
describe, add its name to `PROTECTED_INDEXES` or `PROTECTED_FOREIGN_KEYS` in
`packages/database/src/protected-indexes.ts` in the same PR.

For foreign keys this is enforced: `protected-indexes.test.ts` replays the
committed migrations and fails when one leaves a foreign key in the database
that is neither described by `schema.prisma` nor in the list. It also fails when
a listed key no longer exists, or has since been added to the schema.

## Important notes

- The script runs only after `db:prepare-migration` (and its staging variant).
  It does not run on `prisma migrate deploy`, and it only edits the newest
  migration.
- Still read every generated migration before committing it. The script only
  knows the names in its lists.
- Never drop a protected object by hand. To change one, write the migration
  yourself and update the list in the same PR.

The protection was introduced in
[#1546](https://github.com/Shelf-nu/shelf.nu/pull/1546).
