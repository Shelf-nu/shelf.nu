---
description: Hand-copied webapp logic in the companion must be marked as a mirror, point at its source, and prefer extraction to packages/*. Companion is the only secondary app today — extend the glob when another appears.
paths:
  - "apps/companion/**"
---

# Cross-App Mirrors Need Provenance

The companion cannot import from `apps/webapp/app/**` (Remix-internal paths,
server-adjacent imports — Metro can't consume them). When it needs webapp
truth (permission matrices, enums, business constants), a hand-copied mirror
is sometimes the pragmatic choice — but every mirror MUST:

1. **Declare itself a mirror, never a source** — file-level JSDoc stating the
   canonical file it mirrors and that the server enforces the real rules.
2. **Mirror the EFFECTIVE behavior, not the raw data** — e.g. the server's
   `hasPermission()` short-circuits ADMIN/OWNER to allow-all; a copy of the
   raw `Role2PermissionMap` alone is wrong. Say so in a comment at the spot.
3. **Be UI-cosmetic only** — if a client copy ever gates anything the server
   does not independently enforce, that is a bug, not a mirror.
4. **Carry an extraction path** — when the mirrored thing is behavioral
   (matrix + resolution logic), the durable fix is a shared workspace package
   (`packages/*`, like `@shelf/database`). Note the intended package in the
   JSDoc so reviewers see the debt is tracked, not accidental.

```ts
// ❌ Bad — silent copy; reviewer can't tell drift from design
const ROLE_PERMISSIONS = { OWNER: { qr: ["read", "update"] } };

// ✅ Good — provenance + effective-behavior note + extraction path
/**
 * MIRROR of apps/webapp .../permission.data.ts — cosmetic UI gating only;
 * server enforces via requireMobilePermission. Encodes the EFFECTIVE result
 * (matrix + ADMIN/OWNER allow-all short-circuit). Extraction target:
 * @shelf/permissions (see PR #2753 discussion).
 */
```

Existing mirrors:

| Companion file                                                                                                                              | Canonical source                                                                                                                                                                                                                                                              | Extraction target                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `lib/booking-kit-rows.ts` → `describeBookingRows`                                                                                           | `apps/webapp/app/utils/booking-rows.ts`                                                                                                                                                                                                                                       | `@shelf/labels`                                       |
| `app/(tabs)/bookings/[id].tsx` → the `outstandingModelRequests` predicate                                                                   | `apps/webapp/app/utils/booking-model-requests.ts` → `getOutstandingModelRequests`                                                                                                                                                                                             | a pure `packages/*` booking module (none yet)         |
| `lib/display-codes.ts` → the code option labels                                                                                             | `apps/webapp/app/components/code-preview/code-preview.tsx`                                                                                                                                                                                                                    | `@shelf/labels`                                       |
| `components/shared/code-section.tsx` → `BWIP_FORMAT` / `IS_TWO_DIMENSIONAL`                                                                 | `apps/webapp/app/modules/barcode/bwip-format.ts`                                                                                                                                                                                                                              | a pure `packages/*` barcode module (none yet)         |
| `lib/booking-kit-rows.ts` → `unitsStillOut` + `getBookingAssetState`                                                                        | `apps/webapp/app/routes/api+/mobile+/bookings.$bookingId.ts` → the `unitsStillOut` bound, and `combineDispatchedWithStoredUnits`                                                                                                                                              | a pure `packages/*` booking module (none yet)         |
| `lib/booking-reservation-checkout.ts` → unassigned-units confirm copy                                                                       | `apps/webapp/app/components/booking/checkout-dialog.tsx` + `summarizeUnassignedUnits`                                                                                                                                                                                         | `@shelf/labels`                                       |
| `lib/booking-model-reservation.ts` → `modelReservationBounds` + `canCancelModelReservation`                                                 | `apps/webapp/app/utils/booking-model-requests.ts` + the upsert bounds in `booking-model-request/service.server.ts`                                                                                                                                                            | a pure `packages/*` booking module (none yet)         |
| `lib/custody-scan-quantities.ts` → `unitsFor` + the holder counts                                                                           | `apps/webapp/app/components/scanner/drawer/custody-scan-quantities.ts`                                                                                                                                                                                                        | `@shelf/quantity-control`                             |
| `lib/batch-blockers.ts` → the custody and update-location blockers                                                                          | `apps/webapp/app/components/scanner/drawer/uses/custody-blockers.tsx` and `location-scan-blockers.tsx`                                                                                                                                                                        | a pure `packages/*` scanner module (none yet)         |
| `lib/location-save.ts` → `sendLocationParts` + `rowsLeftAfterLocationSave`                                                                  | `apps/webapp/app/components/scanner/drawer/uses/update-location-result.ts` + `settleBulkSave` in `hooks/use-bulk-save-settle.ts`                                                                                                                                              | a pure `packages/*` scanner module (none yet)         |
| `lib/kit-member-custody.ts` → `kitMemberCustodyBlock`                                                                                       | `apps/webapp/app/modules/asset/utils.ts` → `isIndividualKitMember`                                                                                                                                                                                                            | a pure `packages/*` asset module (none yet)           |
| `lib/asset-description.ts` → `isAssetDescriptionTooLong` + the limit and message                                                            | `apps/webapp/app/utils/asset-description.ts` + `ASSET_DESCRIPTION_MAX_LENGTH` in `constants.ts`                                                                                                                                                                               | a pure `packages/*` limits module (none yet)          |
| `lib/model-reservation-shortfall.ts` → the shortfall notice + row chip                                                                      | `apps/webapp/app/components/booking/booking-model-reservations-section.tsx` → the header notice and `ShortfallChip`                                                                                                                                                           | `@shelf/labels`                                       |
| `lib/booking-extend.ts` → `newEndError`                                                                                                     | `modules/booking/service.server.ts` → `extendBooking`, and `ExtendBookingSchema`'s future-date check                                                                                                                                                                          | a pure `packages/*` booking module (none yet)         |
| `components/asset-edit/custom-field-input.tsx` → `OPTION_SEARCH_THRESHOLD` + the option filter                                              | `apps/webapp/app/components/assets/assets-index/advanced-filters/value-field.tsx` → `ENUM_SEARCH_THRESHOLD` + its filter                                                                                                                                                      | a pure `packages/*` custom-field module (none yet)    |
| `lib/push/routing.ts` → `PUSH_CATEGORIES` + `PushPayload`                                                                                   | `apps/webapp/app/modules/push/types.ts` + `toExpoMessage` in `modules/push/service.server.ts` (lands with PUSH-2)                                                                                                                                                             | a pure `packages/*` push module (none yet)            |
| `lib/push/preferences.ts` → `NotificationPreferences`                                                                                       | `apps/webapp/app/modules/push/types.ts` (lands with PUSH-2)                                                                                                                                                                                                                   | a pure `packages/*` push module (none yet)            |
| `lib/audit-scan-queue.ts` → `countTargetFor`                                                                                                | `apps/webapp/app/modules/audit/quantity.ts` → `expectedQuantityFor`                                                                                                                                                                                                           | `@shelf/quantity-control`                             |
| `lib/open-link.ts` → `WEB_ONLY_PAGES`                                                                                                       | the static routes beside `$id` routes in `apps/webapp/app/routes/_layout+/` (`assets.export`, `assets.import`, `kits.new`, ...)                                                                                                                                               | a pure `packages/*` routes module (none yet)          |
| `lib/qr-utils.ts` → `planScan` (which values are a Shelf QR)                                                                                | `apps/webapp/app/utils/qr-code.ts` → `isShelfQrCode`                                                                                                                                                                                                                          | a pure `packages/*` scanner module (none yet)         |
| `lib/workspace-access.ts` → `WORKSPACE_INACTIVE_REASON`                                                                                     | `apps/webapp/app/modules/api/mobile-auth.server.ts` → `MOBILE_WORKSPACE_INACTIVE_REASON`                                                                                                                                                                                      | a pure `packages/*` mobile-contract module (none yet) |
| `lib/out-of-service.ts` → `bookingsHoldingAssetSentence`, `takeOutOfServiceResult`, `outOfServiceReasonError`, `bookingOutOfServiceRefusal` | `components/assets/take-out-of-service-dialog.tsx`, `modules/asset/out-of-service-messages.ts`, `modules/asset/out-of-service-schema.ts` (`outOfServiceReasonSchema`) and `modules/booking/unavailable-assets.ts` (`outOfServiceBookingReason`), all under `apps/webapp/app/` | `@shelf/labels`                                       |

The permissions mirror is gone — it was extracted to `@shelf/permissions`
(packages/permissions). If you create a new mirror, add it to this table; when
you touch one, diff it against its canonical source before shipping.
