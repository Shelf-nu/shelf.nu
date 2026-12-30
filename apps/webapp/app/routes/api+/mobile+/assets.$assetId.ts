/**
 * Mobile API route: asset detail.
 *
 * Serves the companion's asset screen: status, category, location, custody and
 * kit memberships, plus the detail-only fields that screen renders. Org-scoped
 * behind the mobile bearer auth, with custody holders filtered per viewer. A
 * lapsed asset photo URL is re-signed before the response is shaped.
 *
 * @see {@link file://./assets.ts} the list twin of this route
 * @see {@link file://./../../../modules/asset/service.server.ts} refreshExpiredAssetImages
 */
import { AssetStatus } from "@prisma/client";
import { toOutOfServiceDateString } from "@shelf/labels";
import { data, type LoaderFunctionArgs } from "react-router";
import { z } from "zod";
import { getQuantityData } from "~/components/assets/asset-status-badge/quantity-data";
import { db } from "~/database/db.server";
import {
  getMobileUserContext,
  requireMobileAuth,
  requireOrganizationAccess,
  shapeMobileAssetResponse,
} from "~/modules/api/mobile-auth.server";
import {
  filterMobileCustodyListForViewer,
  viewerCanSeeLegacyCustody,
} from "~/modules/api/mobile-custody-visibility.server";
import { buildCustodySourceEntries } from "~/modules/asset/custody-source";
import { getCustodySourceOptions } from "~/modules/asset/custody-source.server";
import { CURRENT_BOOKING_SLICE_FILTER } from "~/modules/asset/fields";
import { serializeImageExpiration } from "~/modules/asset/image-resolution";
import { ASSET_MODEL_IMAGE_SELECT } from "~/modules/asset/image-select";
import { getAssetQuantityRows } from "~/modules/asset/quantity-breakdown.server";
import {
  ASSET_IMAGE_RESIGN_LIMITS,
  refreshExpiredAssetImages,
} from "~/modules/asset/service.server";
import {
  isQuantityTracked,
  shapeMobileAssetPlacements,
} from "~/modules/asset/utils";
import {
  BARCODE_CODES_ORDER_BY,
  QR_CODES_ORDER_BY,
  resolveDisplayCode,
  serializeDisplayCode,
} from "~/modules/barcode/display";
import {
  getLinkTitles,
  linkTitlesByField,
} from "~/modules/link-preview/service.server";
import { USER_NAME_SELECT } from "~/modules/user/fields";
import {
  canSeeBooking,
  canSeeBookingCustodian,
  resolveBookingCustodianName,
} from "~/utils/booking-authorization.server";
import { makeShelfError } from "~/utils/error";
import { getParams } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { hasPermission } from "~/utils/permissions/permission.validator.server";
import { compareByName } from "~/utils/sort-by-name";
import { canUseBarcodes } from "~/utils/subscription.server";
import { resolveTeamMemberName, resolveUserDisplayName } from "~/utils/user";

/**
 * GET /api/mobile/assets/:assetId
 *
 * Returns full asset details including category, location, custody, and kit.
 * For an INDIVIDUAL asset checked out on a booking, `activeBooking` names that
 * booking and who holds the asset through it.
 *
 * A lapsed asset photo URL is re-signed, and the new URL written back to the
 * asset, before the response is shaped. `mainImageExpiration` is still sent
 * alongside it.
 */
export async function loader({ request, params }: LoaderFunctionArgs) {
  try {
    const { user } = await requireMobileAuth(request);
    const organizationId = await requireOrganizationAccess(request, user.id);
    const { assetId } = getParams(params, z.object({ assetId: z.string() }));

    // Custody visibility is permission-gated (web parity): viewers without
    // custody-view permission (SELF_SERVICE/BASE, unless the org overrides
    // allow) must not receive other holders' custody. Resolve the flags once
    // here; the filtering happens below, after shaping. `access.bookings.seeAll`
    // is the booking screen's own read gate, which `activeBooking.canOpen`
    // answers in advance.
    const { access, roles } = await getMobileUserContext(
      user.id,
      organizationId
    );

    // Activity notes are readable only with `note: read`, as on the web asset
    // page. Passing `roles` keeps this a static matrix lookup (no query). A
    // caller without it gets `notes: []`, so the response keeps its shape.
    const canReadNotes = await hasPermission({
      userId: user.id,
      organizationId,
      roles,
      workspace: access.workspaceGrants,
      entity: PermissionEntity.note,
      action: PermissionAction.read,
    });

    const storedAsset = await db.asset.findUnique({
      // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: the asset's own detail screen must still load an archived asset
      where: {
        // why: inline-scope to org so cross-org probes 404 — matches the
        // pattern used by every other mobile route.
        id: assetId,
        organizationId,
      },
      select: {
        id: true,
        title: true,
        description: true,
        status: true,
        mainImage: true,
        // The workspace-scoped "SAM-0017" ID. The detail screen shows it, as
        // the web asset overview does, because the scanner's manual entry
        // accepts it ("Enter QR, barcode, or SAM ID").
        sequentialId: true,
        /**
         * `name` drives the detail screen's Model row, as on the web asset
         * overview; the image columns feed the shaper's cover-image cascade.
         *
         * Merged into ONE key with a spread of the shared constant rather than
         * re-listing the image columns — same reasoning as
         * `modules/asset/fields.ts`. Hardcoding them here would silently drop a
         * future third image column on this surface only, while every other
         * surface kept resolving the cascade.
         */
        assetModel: {
          select: {
            name: true,
            ...ASSET_MODEL_IMAGE_SELECT.assetModel.select,
          },
        },
        mainImageExpiration: true,
        thumbnailImage: true,
        availableToBook: true,
        // The detail screen badges an archived asset and turns its actions off.
        archivedAt: true,
        // The out-of-service card: since when, why, by whom, and the
        // expected-back date, which the response sends as a bare `YYYY-MM-DD`.
        outOfServiceAt: true,
        outOfServiceReason: true,
        outOfServiceUntil: true,
        outOfServiceBy: { select: USER_NAME_SELECT },
        valuation: true,
        // Quantity fields (additive) — surfaced so the companion detail
        // screen can DISPLAY quantity. Null for INDIVIDUAL assets.
        type: true,
        quantity: true,
        minQuantity: true,
        unitOfMeasure: true,
        consumptionType: true,
        createdAt: true,
        updatedAt: true,
        userId: true,
        category: { select: { id: true, name: true, color: true } },
        // Select location through the pivot and synthesise the singular
        // `location` below so the mobile JSON contract stays flat. The
        // per-row `quantity` is the units placed at that location
        // (AssetLocation.quantity — NOT workspace stock). `assetKitId` +
        // `assetKit.kit` discriminate kit-driven rows so the `placements`
        // array can mark them read-only ("via kit ...") for the placements
        // editor.
        assetLocations: {
          select: {
            quantity: true,
            assetKitId: true,
            location: { select: { id: true, name: true } },
            assetKit: {
              select: { kit: { select: { id: true, name: true } } },
            },
          },
        },
        custody: {
          // Oldest-first so the flattened single custody + custodyList are
          // deterministic (the relation is otherwise unordered).
          orderBy: { createdAt: "asc" as const },
          select: {
            createdAt: true,
            // why: feeds the helper's many-aware `custodyList` (additive);
            // the detail screen's existing `custody` read is unchanged.
            quantity: true,
            // why: discriminates operator rows (null) from kit-allocated rows
            // so the shaper can compute `releasableQuantity` per holder.
            kitCustodyId: true,
            // why: the location each operator row's units were taken from,
            // for the additive `custodyList[].sources` below.
            location: { select: { id: true, name: true } },
            // why: tells unplaced units apart from a source never recorded
            // in those `sources` (both have a null location).
            sourceUnknown: true,
            custodian: {
              select: {
                id: true,
                name: true,
                // why: powers the server-side custody-visibility filter below
                // ("is this row the caller's own?"). Also web parity: the web
                // asset page ships custodian.userId to the client
                // (`CustodyCard` links the custodian's profile with it).
                userId: true,
                user: {
                  select: {
                    firstName: true,
                    lastName: true,
                    displayName: true,
                    email: true,
                    profilePicture: true,
                  },
                },
              },
            },
          },
        },
        assetKits: {
          select: {
            kit: { select: { id: true, name: true, status: true } },
          },
        },
        // The booking slice the asset is out on, read with the web asset
        // overview's filter so both name the same booking. Read only to build
        // `activeBooking` below; the rows themselves never reach the client.
        bookingAssets: {
          ...CURRENT_BOOKING_SLICE_FILTER,
          select: {
            booking: {
              select: {
                id: true,
                name: true,
                from: true,
                // Read by `canSeeBooking` for the draft rule.
                status: true,
                creatorId: true,
                custodianTeamMember: {
                  select: { id: true, name: true, userId: true },
                },
                custodianUser: { select: { id: true, ...USER_NAME_SELECT } },
              },
            },
          },
        },
        tags: { select: { id: true, name: true } },
        // Ordered so the resolver below and the app, which both read the
        // first entry, settle on the same code on every load.
        qrCodes: { orderBy: QR_CODES_ORDER_BY, select: { id: true } },
        // The asset's alternative codes, and the per-asset override that can
        // outrank the workspace preference. Both feed `resolveDisplayCode`
        // below so the detail screen shows the identifier this workspace
        // actually labels its assets with, not always the Shelf QR.
        preferredBarcodeId: true,
        barcodes: {
          orderBy: BARCODE_CODES_ORDER_BY,
          select: { id: true, type: true, value: true },
        },
        organization: {
          select: {
            currency: true,
            // Drive the display-code resolution below. Both are destructured
            // out of the response, so `asset.organization` keeps the
            // `{ currency }` shape the companion already reads.
            qrIdDisplayPreference: true,
            barcodesEnabled: true,
          },
        },
        notes: {
          select: {
            id: true,
            content: true,
            type: true,
            createdAt: true,
            user: {
              select: { firstName: true, lastName: true, displayName: true },
            },
          },
          orderBy: { createdAt: "desc" as const },
          // No rows for a caller without `note: read`; the field stays.
          take: canReadNotes ? 25 : 0,
        },
        customFields: {
          select: {
            id: true,
            value: true,
            customField: {
              select: {
                id: true,
                name: true,
                type: true,
                format: true,
                helpText: true,
                active: true,
              },
            },
          },
        },
      },
    });

    if (!storedAsset) {
      return data({ error: { message: "Asset not found" } }, { status: 404 });
    }

    // The values the screen shows: those of active fields.
    const shownValues = storedAsset.customFields.filter(
      ({ customField }) => customField.active
    );

    // Read together, neither depending on the other. `linkTitles` holds the
    // titles for the links in the values shown, and never throws.
    const [[refreshedAsset], linkTitles] = await Promise.all([
      refreshExpiredAssetImages([storedAsset], {
        organizationId,
        ...ASSET_IMAGE_RESIGN_LIMITS,
      }),
      getLinkTitles({ organizationId, values: shownValues }),
    ]);

    // The companion prints `custodian.name` as it arrives, in the custody
    // card and in every `custodyList` row. The stored `TeamMember.name` can
    // be empty for a registered member, so each holder is named here the way
    // the web names them: the user's display name first, the stored name for
    // a non-registered member.
    const asset = {
      ...refreshedAsset,
      custody: refreshedAsset.custody.map((row) => ({
        ...row,
        custodian: {
          ...row.custodian,
          name: resolveTeamMemberName(row.custodian),
        },
      })),
      // The companion lists the values in the order they arrive.
      customFields: [...refreshedAsset.customFields].sort((a, b) =>
        compareByName(a.customField, b.customField)
      ),
    };

    // Flatten kit / location / custody via the shared mobile shaper so the
    // legacy companion contract (`asset.kit`, `asset.kitId`, `asset.location`,
    // single-or-null `asset.custody`) is preserved. The helper expects a
    // narrower select than this detail route loads — we hand it a projected
    // view, then merge the detail-only fields (notes, customFields, tags,
    // qrCodes, organization, valuation, timestamps, etc.) back on top.
    //
    // why: the detail-endpoint selects a richer `custody` shape than the
    // helper (it includes `createdAt` + nested `custodian.user` for the
    // "Custody Since" + email rows on the asset detail screen) — so we
    // discard the helper's `custody` and re-attach the detail-shaped one
    // below. Same trick for `category` (detail loads id+name+color, helper
    // only types {name}).
    const flattened = shapeMobileAssetResponse({
      id: asset.id,
      title: asset.title,
      status: asset.status,
      // Part of the helper's param shape. This route serves its own copy from
      // `assetData` below, so the helper's is unused here.
      sequentialId: asset.sequentialId,
      mainImage: asset.mainImage,
      // Passed through so the helper can resolve the model-image cascade —
      // the detail screen renders the model's cover image for an asset that
      // has none of its own.
      thumbnailImage: asset.thumbnailImage,
      assetModel: asset.assetModel,
      availableToBook: asset.availableToBook,
      archivedAt: asset.archivedAt,
      outOfServiceAt: asset.outOfServiceAt,
      outOfServiceReason: asset.outOfServiceReason,
      outOfServiceUntil: asset.outOfServiceUntil,
      // Helper's `category` type is `{ name } | null`; widen-then-narrow.
      category: asset.category ? { name: asset.category.name } : null,
      // Quantity scalars the helper requires (this route only consumes
      // the helper's flattened kit/location below, but the param type must
      // be satisfied).
      type: asset.type,
      quantity: asset.quantity,
      minQuantity: asset.minQuantity,
      unitOfMeasure: asset.unitOfMeasure,
      consumptionType: asset.consumptionType,
      assetKits: asset.assetKits.map((ak) => ({
        kit: { id: ak.kit.id, name: ak.kit.name },
      })),
      assetLocations: asset.assetLocations,
      custody: asset.custody.map((c) => ({
        quantity: c.quantity,
        kitCustodyId: c.kitCustodyId,
        custodian: {
          id: c.custodian.id,
          name: c.custodian.name,
          userId: c.custodian.userId,
        },
      })),
    });

    // Quantity breakdown (additive). For QUANTITY_TRACKED assets we fetch the
    // per-booking/custody slices (with the effective ONGOING/OVERDUE math
    // applied by the shared helper) and reduce them via the same pure
    // `getQuantityData` the web badge uses. INDIVIDUAL assets skip the query
    // entirely and report `null`.
    let quantityBreakdown: {
      total: number;
      available: number;
      inCustody: number;
      reserved: number;
      checkedOut: number;
      custodyAvailable: number;
    } | null = null;
    /**
     * Units free to hand over right now, the figure the web labels "Free now":
     * total minus custody, units in kits and units out, from the availability
     * engine. Reservations are not subtracted. Sent for every QUANTITY_TRACKED
     * asset, including one whose `quantityBreakdown` is null because its units
     * sit only in kits; null for INDIVIDUAL assets.
     */
    let freeNow: number | null = null;
    /**
     * Where a pool's units can be taken from (additive). The same summary the
     * web asset page ships to its Assign dialog: `multiSource` is true only
     * for a pool placed at two or more locations, and `options` then lists
     * each location (and "Unplaced" when units are unplaced) with what it has
     * left. The app shows a "From location" picker from it; an older build
     * ignores the field and the server records no source.
     *
     * Not gated on custody permissions: the holder rows' source line reads
     * `multiSource` for every viewer. The options read skips the pool-wide
     * availability, which this loader already derives from the quantity rows.
     */
    let custodySources: Awaited<
      ReturnType<typeof getCustodySourceOptions>
    > | null = null;
    if (isQuantityTracked(asset)) {
      const [rows, sources] = await Promise.all([
        getAssetQuantityRows(db, {
          assetId,
          organizationId,
        }),
        getCustodySourceOptions({
          assetId,
          organizationId,
          total: asset.quantity ?? 0,
        }),
      ]);
      custodySources = sources;
      freeNow = rows.freeNow;
      const breakdown = getQuantityData(rows);
      quantityBreakdown = breakdown
        ? {
            total: breakdown.total,
            available: breakdown.available,
            inCustody: breakdown.inCustody,
            reserved: breakdown.reserved,
            checkedOut: breakdown.checkedOut,
            // Assign cap for the quantity-custody dialog. Mirrors
            // `checkOutQuantity`'s availability rule: total − in custody −
            // checked out on active bookings; RESERVED is deliberately NOT
            // subtracted (reservations re-validate at their own checkout).
            // Floored at 0 so a transiently over-allocated asset can't
            // render a negative cap.
            custodyAvailable: Math.max(
              0,
              breakdown.total - breakdown.inCustody - breakdown.checkedOut
            ),
          }
        : null;
    }

    // Strip internal user id and the raw pivot arrays the helper already
    // flattened; keep mainImageExpiration so the client can decide when to
    // call the refresh endpoint. Re-attach the richer detail-only custody +
    // category shapes that the companion's asset-detail screen reads.
    const {
      userId: _,
      assetLocations: __,
      assetKits: ___,
      // The image fields are dropped here on purpose — the helper already
      // resolved the cover-image cascade into flat fields, and shipping the
      // nested relation alongside them would give the client two sources of
      // truth for one decision. The model's identity is re-attached below as
      // `assetModel` so the detail screen can show it, the way web does.
      assetModel: detailAssetModel,
      custody: detailCustody,
      category: detailCategory,
      // Held back so the response can carry the RESOLVED code instead of the
      // raw inputs: `organization` is reshaped to `{ currency }`, `barcodes`
      // is add-on gated, and the override id is server-side only.
      organization: detailOrganization,
      barcodes: detailBarcodes,
      preferredBarcodeId: _preferredBarcodeId,
      // Read into `activeBooking` below; the raw rows stay on the server.
      bookingAssets: _bookingAssets,
      // Sent as `outOfServiceByName` below: the name, not the person's row.
      outOfServiceBy: detailOutOfServiceBy,
      ...assetData
    } = asset;

    // Which identifier this workspace labels its assets with. Same resolver
    // and precedence the web asset rows use — a per-asset override first, then
    // the workspace's `qrIdDisplayPreference`, then the Shelf QR — so a
    // workspace that prints Code 128 labels sees Code 128 here rather than a
    // QR it never uses.
    //
    // The entitlement passed in is the EFFECTIVE one from `canUseBarcodes`,
    // not the raw column: a self-hosted deployment has no billing to gate on
    // and holds every add-on, and would otherwise be pushed back to QR despite
    // having set a barcode preference. Every mobile route gates this way.
    const barcodesAllowed = canUseBarcodes(detailOrganization);
    const resolvedCode = resolveDisplayCode({
      entity: {
        sequentialId: asset.sequentialId,
        preferredBarcodeId: asset.preferredBarcodeId,
        qrCodes: asset.qrCodes,
        barcodes: detailBarcodes,
      },
      organization: {
        qrIdDisplayPreference: detailOrganization.qrIdDisplayPreference,
        barcodesEnabled: barcodesAllowed,
      },
      entityKind: "asset",
    });

    // The model's name only. The detail screen renders it as read-only text —
    // unlike web, mobile has no asset-model screen to link to — so shipping an
    // id nothing navigates to would work against the single-source-of-truth
    // narrowing the destructure above exists for.
    const assetModel = detailAssetModel
      ? { name: detailAssetModel.name }
      : null;

    // Custody visibility parity (server-side, since mobile clients are
    // untrusted): when the caller lacks custody-view permission, filter
    // `custodyList` to their OWN entries and report how many holders were
    // hidden — mirroring the web's `QuantityCustodyList` filter and hidden
    // count (its `canViewAllCustody` prop).
    const { custodyList: visibleCustodyList, custodyListOthersCount } =
      filterMobileCustodyListForViewer({
        custodyList: flattened.custodyList,
        custodyRows: detailCustody,
        viewerUserId: user.id,
        canSeeAllCustody: access.custody.seeAll,
      });

    /**
     * Additive: where each holder's operator units were taken from, one entry
     * per source (`locationId` null: the unplaced units, or with
     * `unrecorded: true` a source never recorded). Kit-inherited units are not
     * listed: they follow the kit. The app shows these only for a pool placed
     * at two or more distinct locations (count distinct manual `placements`),
     * and releases per source with the entry's `locationId`, or
     * `"unrecorded"` for an unrecorded entry.
     */
    const custodyList = visibleCustodyList.map((entry) => ({
      ...entry,
      sources: buildCustodySourceEntries(
        detailCustody.filter(
          (row) => !row.kitCustodyId && row.custodian.id === entry.custodian.id
        )
      ),
    }));

    // Legacy single `custody`: the web HIDES its single-custodian card from
    // viewers without custody-view permission unless they ARE the custodian —
    // assets.$assetId.overview.tsx:1757-1769 passes
    // hasPermission={userCanViewSpecificCustody(...)} and CustodyCard renders
    // nothing when !hasPermission (asset-custody-card.tsx:66-68). Mirror that
    // exactly: null the field when the caller may not see it.
    const primaryCustody = detailCustody[0] ?? null;
    const visibleCustody =
      primaryCustody &&
      viewerCanSeeLegacyCustody({
        custodianUserId: primaryCustody.custodian.userId,
        viewerUserId: user.id,
        canSeeAllCustody: access.custody.seeAll,
      })
        ? primaryCustody
        : null;

    // Custody held through a booking, for an asset checked out on one. A
    // booking checkout writes no Custody row, so this is the only way the
    // detail screen can say who has the asset. It matches the web asset
    // overview's CustodyCard:
    // - the asset must be CHECKED_OUT. Assets added to an ONGOING booking stay
    //   AVAILABLE until they are checked out, and the web shows no card then;
    // - the `bookingAssets` select above keeps only the slice that is out, and
    //   the first row is the booking, as on the web;
    // - INDIVIDUAL assets only. A quantity-tracked asset's custody is its
    //   quantity breakdown;
    // - only viewers who may see who holds it: everyone's custody, or a
    //   booking they hold themselves, through either custody link.
    const checkedOutOn =
      !isQuantityTracked(asset) && asset.status === AssetStatus.CHECKED_OUT
        ? asset.bookingAssets[0]?.booking ?? null
        : null;

    const activeBooking =
      checkedOutOn &&
      canSeeBookingCustodian({
        canSeeAllCustody: access.custody.seeAll,
        booking: checkedOutOn,
        userId: user.id,
      })
        ? {
            id: checkedOutOn.id,
            name: checkedOutOn.name,
            from: checkedOutOn.from,
            // The resolver every mobile booking surface names a holder with.
            custodianName: resolveBookingCustodianName({
              canSeeAllCustody: access.custody.seeAll,
              booking: checkedOutOn,
              userId: user.id,
            }),
            // Seeing custody and seeing bookings are separate workspace
            // overrides, so a viewer shown this booking may still be refused by
            // the booking screen. This is that screen's own gate, answered here
            // so the app only offers a tap that will open.
            canOpen: canSeeBooking({
              access,
              booking: {
                status: checkedOutOn.status,
                creatorId: checkedOutOn.creatorId,
                custodianUserId: checkedOutOn.custodianUser?.id ?? null,
                custodianTeamMember: checkedOutOn.custodianTeamMember,
              },
              userId: user.id,
            }),
          }
        : null;

    return data({
      asset: {
        ...assetData,
        // Empty for a caller without `note: read`: the query takes none.
        notes: assetData.notes,
        // why: `assetData` carries the RAW image columns. Take the resolved
        // ones from the helper so an asset with no image of its own renders
        // its model's cover image on the detail screen.
        mainImage: flattened.mainImage,
        thumbnailImage: flattened.thumbnailImage,
        imageSource: flattened.imageSource,
        mainImageExpiration: serializeImageExpiration(
          flattened.imageSource,
          assetData.mainImageExpiration
        ),
        // `status` lets the app say why a member of a kit in use cannot be
        // archived, as the web does; the shared shaper sends id and name.
        kit: flattened.kit && {
          ...flattened.kit,
          status: asset.assetKits[0].kit.status,
        },
        kitId: flattened.kitId,
        location: flattened.location,
        // why: `assetData` carries the raw `@db.Date` column, which JSON sends
        // as a UTC-midnight instant a phone west of UTC reads as the day
        // before. A bare `YYYY-MM-DD` replaces it, as the shaper sends it.
        outOfServiceUntil: toOutOfServiceDateString(
          assetData.outOfServiceUntil
        ),
        // Who took it out of service, for the card's "By" line, as the web
        // asset page names them. Null while in service and once that member
        // has been removed.
        outOfServiceByName: detailOutOfServiceBy
          ? resolveUserDisplayName(detailOutOfServiceBy) || null
          : null,
        // Placement metadata (additive). `placements` is the full per-row
        // breakdown (manual rows first, kit-driven rows marked `viaKit`) —
        // the detail screen's placements card and the placements editor
        // read it. `placementCount` + `locationQuantity` stay alongside for
        // app bundles that pre-date the editor and still drive the
        // single-location move sheet from them.
        placements: shapeMobileAssetPlacements(asset.assetLocations),
        placementCount: asset.assetLocations.length,
        locationQuantity:
          asset.assetLocations.find(
            (al) => al.location.id === flattened.location?.id
          )?.quantity ?? null,
        // Name only (no id, no image fields — see the destructure above).
        assetModel,
        // why: re-attach the detail-shape custody (with createdAt +
        // custodian.user) — the helper's narrower shape drops both.
        // Nulled when the caller lacks custody-view permission (see above).
        custody: visibleCustody,
        // Many-aware custody list (additive) — every visible holder + their
        // quantity, so the detail screen can show per-custodian quantities
        // for QUANTITY_TRACKED assets. Filtered to the caller's own entries
        // when they lack custody-view permission.
        custodyList,
        // Additive: number of holders hidden from this caller (0 when the
        // caller can see all custody) so the app can render "+N others".
        custodyListOthersCount,
        // Additive: the booking an INDIVIDUAL asset is checked out on and who
        // holds it through that booking; null otherwise (see above).
        activeBooking,
        // why: re-attach the wider category shape (id + color) the detail
        // endpoint loads — the helper only types {name}.
        category: detailCategory,
        // Aggregated quantity breakdown (additive). Null for INDIVIDUAL
        // assets and for QUANTITY_TRACKED assets with no custody/booking
        // activity (see getQuantityData's null contract).
        quantityBreakdown,
        // Free now (additive, see above). A top-level field, not part of
        // `quantityBreakdown`, so it arrives even when the breakdown is null.
        freeNow,
        // Where the pool's units can be taken from (additive, see above).
        // Null for INDIVIDUAL assets.
        custodySources,
        // Reshaped from the widened select above so the companion keeps
        // reading `asset.organization.currency` and nothing else.
        organization: { currency: detailOrganization.currency },
        // The identifier to SHOW for this asset, already resolved. Shipping
        // the decision rather than its inputs is what lets an installed build
        // inherit a workspace's preference with no app release — the same
        // reason the image cascade is resolved server-side.
        //
        // `label` names the code that is shown ("Code 128"), never the
        // preference, and `type` lets the client pick a renderer. On a
        // preference that could not be honoured (workspace wants Code 128, this
        // asset has none) `isFallback` is set and `fallbackNote` says why, so
        // the screen can explain itself instead of silently showing something
        // else. Null only when the asset has no resolvable code at all.
        displayCode: serializeDisplayCode(resolvedCode),
        // Every alternative code on the asset, so the detail screen can offer
        // the same code switcher the web preview does. Add-on gated: a
        // workspace without alternative barcodes must not receive barcode
        // rows, matching every other mobile barcode surface.
        barcodes: barcodesAllowed ? detailBarcodes : [],
        // Additive: page titles and workspace names for the links in
        // `customFields`, keyed by custom field id. Keyed on the server: the
        // phone's URL implementation cannot reproduce link keys for every
        // host (see `FieldLinkTitles` in @shelf/links).
        fieldLinkTitles: linkTitlesByField(shownValues, linkTitles),
      },
    });
  } catch (cause) {
    const reason = makeShelfError(cause);
    return data(
      { error: { message: reason.message } },
      { status: reason.status }
    );
  }
}
