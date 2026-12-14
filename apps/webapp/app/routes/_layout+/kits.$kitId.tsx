import { AssetStatus, BarcodeType, type Prisma } from "@prisma/client";
import type {
  MetaFunction,
  LoaderFunctionArgs,
  ActionFunctionArgs,
  LinksFunction,
} from "react-router";
import {
  data,
  redirect,
  Outlet,
  useLoaderData,
  useMatches,
} from "react-router";
import { z } from "zod";
import { CustodyCard } from "~/components/assets/asset-custody-card";
import { CodePreview } from "~/components/code-preview/code-preview";
import ActionsDropdown from "~/components/kits/actions-dropdown";
import BookingActionsDropdown from "~/components/kits/booking-actions-dropdown";
import KitImage from "~/components/kits/kit-image";
import { KitStatusBadge } from "~/components/kits/kit-status-badge";
import Header from "~/components/layout/header";
import { RecordNavigation } from "~/components/layout/header/record-navigation";
import type { HeaderData } from "~/components/layout/header/types";
import HorizontalTabs from "~/components/layout/horizontal-tabs";
import { ScanDetails } from "~/components/location/scan-details";
import When from "~/components/when/when";
import { db } from "~/database/db.server";
import { useRecordNavigation } from "~/hooks/use-list-context";
import { useOrganizationRoles } from "~/hooks/use-organization-roles";
import { usePosition } from "~/hooks/use-position";
import { createBarcode } from "~/modules/barcode/service.server";
import {
  validateBarcodeValue,
  normalizeBarcodeValue,
} from "~/modules/barcode/validation";
import {
  LockSetChangedError,
  lockOrderedTransaction,
} from "~/modules/booking/out-of-service-guard.server";
import { getCustodyCardHolderUserId } from "~/modules/custody/utils";
import {
  KIT_MEMBER_OUT_OF_SERVICE_SELECT,
  outOfServiceKitMembers,
} from "~/modules/kit/out-of-service-members";
import {
  assertKitDeleteConfirmed,
  deleteKit,
  emitAssetKitDetachmentNotes,
  fetchAssetKitDetachmentImpact,
  getKit,
  getKitCurrentBooking,
  mergeStandaloneCollisionsForKitDetachment,
  preserveKitDrivenPlacements,
  relinkKitQrCode,
  removeKitSlicesFromPlanningBookings,
} from "~/modules/kit/service.server";
import { createNote } from "~/modules/note/service.server";

import { generateQrObj } from "~/modules/qr/utils.server";
import { getLastScanForViewer } from "~/modules/scan/service.server";
import type { RouteHandleWithName } from "~/modules/types";
import { getUserByID } from "~/modules/user/service.server";
import dropdownCss from "~/styles/actions-dropdown.css?url";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { formatUnitCount } from "~/utils/asset-quantity";
import { checkExhaustiveSwitch } from "~/utils/check-exhaustive-switch";
import { redactCustodianForViewer } from "~/utils/custody-visibility.server";
import { DeleteConfirmationSchema } from "~/utils/delete-confirmation";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import { payload, error, getParams, parseData } from "~/utils/http.server";
import { wrapLinkForNote, wrapUserLinkForNote } from "~/utils/markdoc-wrappers";
import { userCanViewSpecificCustody } from "~/utils/permissions/custody-and-bookings-permissions.validator.client";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { userHasPermission } from "~/utils/permissions/permission.validator.client";
import { useBarcodePermissions } from "~/utils/permissions/use-barcode-permissions";
import { requirePermission } from "~/utils/roles.server";
import { tw } from "~/utils/tw";

type KitWithOptionalBarcodes = ReturnType<
  typeof useLoaderData<typeof loader>
>["kit"] & {
  barcodes?: Array<{
    id: string;
    type: any;
    value: string;
  }>;
};

export async function loader({ context, request, params }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  const { kitId } = getParams(
    params,
    z.object({
      kitId: z.string(),
    })
  );

  try {
    const {
      organizationId,
      userOrganizations,
      currentOrganization,
      canUseBarcodes,
      access,
    } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.kit,
      action: PermissionAction.read,
    });

    const [kit, qrObj] = await Promise.all([
      getKit({
        id: kitId,
        organizationId,
        extraInclude: {
          assetKits: {
            // Archived members are out of service and left out of kit custody
            // and kit bookings (issue #382), so the page's availability badge,
            // Book and custody actions read the active members only. They
            // never sit on a live booking either, so the current booking and
            // the custody card lose nothing. `archivedMemberCount` below says
            // how many are hidden.
            where: { asset: { archivedAt: null } },
            select: {
              // The membership id is the kit-slice discriminator booked rows
              // point at (`BookingAsset.assetKitId`). `getKitCurrentBooking`
              // needs it to tell a booking that took THIS kit from one that
              // took the same pooled asset through another kit.
              id: true,
              asset: {
                select: {
                  // `id`, plus what names the members behind the header's
                  // out-of-service chip.
                  ...KIT_MEMBER_OUT_OF_SERVICE_SELECT,
                  status: true,
                  // `type` powers the qty-aware unavailability guard in
                  // ActionsDropdown — QUANTITY_TRACKED assets don't block
                  // kit-custody assign (Option B handles partial pools).
                  type: true,
                  custody: { select: { id: true } },
                  bookingAssets: {
                    where: {
                      booking: {
                        status: { in: ["ONGOING", "OVERDUE"] },
                      },
                    },
                    select: {
                      // Kit provenance of the booked slice: `assetKitId` is
                      // the live membership row it was booked under,
                      // `sourceKitId` the kit itself, which outlives a detach.
                      // Both NULL = a standalone free-pool slice that belongs
                      // to no kit.
                      assetKitId: true,
                      sourceKitId: true,
                      // Per-slice departure markers — the record of whether
                      // these units are out right now. A booking stays ONGOING
                      // while other assets are away, so its status alone does
                      // not say this kit is still gone.
                      checkedOutAt: true,
                      checkedInAt: true,
                      booking: {
                        select: {
                          id: true,
                          name: true,
                          from: true,
                          status: true,
                          // Only what the custody card and the redaction read:
                          // the names shown, and the ids that recognise a
                          // booking the viewer holds.
                          custodianTeamMember: {
                            select: { name: true, userId: true },
                          },
                          custodianUser: {
                            select: {
                              id: true,
                              firstName: true,
                              lastName: true,
                              displayName: true,
                              profilePicture: true,
                            },
                          },
                        },
                      },
                    },
                  },
                  availableToBook: true,
                },
              },
            },
          },
          qrCodes: true,
          ...(canUseBarcodes && {
            barcodes: {
              select: {
                id: true,
                type: true,
                value: true,
              },
            },
          }),
        },
        userOrganizations,
        request,
      }),
      generateQrObj({
        kitId,
        userId,
        organizationId,
      }),
    ]);

    /**
     * The latest scan of this kit, whichever code was scanned (QR or barcode).
     *
     * `getLastScanForViewer` applies the `scan:read` gate SERVER-SIDE and
     * returns null without it. The parsed scan carries the scanner's name and
     * email, GPS coordinates and user-agent; the component renders
     * `<ScanDetails>` behind the same check, but a client-side check only
     * hides the data: BASE and SELF_SERVICE hold `scan: []`, and a payload
     * built for them would carry all of it.
     */
    const lastScan = await getLastScanForViewer({
      target: { kitId: kit.id },
      userId,
      organizationId,
      // The caller's FULL role list, mirroring the asset route. Not the single
      // resolved `role` from requirePermission: passing one role would hand
      // `hasPermission` a narrower view of the membership than it has, which
      // is the `roles[0]` trap that bit the mobile audit guards.
      roles: userOrganizations.find((o) => o.organization.id === organizationId)
        ?.roles,
      workspace: access.workspaceGrants,
    });
    // `GET_KIT_STATIC_INCLUDES` selects `custody.custodian.user` down to
    // `email`, and this route is gated on `kit: read` — held by BASE and
    // SELF_SERVICE. A kit has ONE custody row, so the helper's object branch
    // applies here (assets carry an array). The current booking is derived
    // from the REDACTED kit: it is returned beside the kit, so reading the raw
    // one would ship the holders the redaction just emptied.
    const [redactedKit] = redactCustodianForViewer([kit], {
      canSeeAllCustody: access.custody.seeAll,
      userId,
    });
    const currentBooking = getKitCurrentBooking({
      id: redactedKit.id,
      assetKits: redactedKit.assetKits,
    });

    const header: HeaderData = {
      title: kit.name,
    };

    const modelName = {
      singular: "asset",
      plural: "assets",
    };

    /** Members left out of `kit.assetKits` above because they are archived. */
    const archivedMemberCount = await db.assetKit.count({
      where: { kitId, organizationId, asset: { archivedAt: { not: null } } },
    });

    return payload({
      kit: redactedKit,
      archivedMemberCount,
      currentBooking,
      header,
      modelName,
      qrObj,
      lastScan,
      currentOrganization,
      userId,
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { kitId, userId });
    throw data(error(reason), { status: reason.status });
  }
}

export const links: LinksFunction = () => [
  { rel: "stylesheet", href: dropdownCss },
];

export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: appendToMetaTitle(data?.header?.title) },
];

export const handle = {
  breadcrumb: () => "single",
};

export async function action({ context, request, params }: ActionFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  const { kitId } = getParams(params, z.object({ kitId: z.string() }), {
    additionalData: { userId },
  });

  try {
    const formData = await request.formData();
    const { intent } = parseData(
      formData,
      z.object({
        intent: z.enum([
          "removeAsset",
          "delete",
          "add-barcode",
          "relink-qr-code",
        ]),
      })
    );

    const intent2ActionMap: { [K in typeof intent]: PermissionAction } = {
      delete: PermissionAction.delete,
      removeAsset: PermissionAction.update,
      "add-barcode": PermissionAction.update,
      "relink-qr-code": PermissionAction.update,
    };

    const { organizationId } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.kit,
      action: intent2ActionMap[intent],
    });

    const user = await getUserByID(userId, {
      select: {
        id: true,
        firstName: true,
        lastName: true,
        displayName: true,
      } satisfies Prisma.UserSelect,
    });

    switch (intent) {
      case "delete": {
        // The dialog asks for the kit's name; refuse a request that skipped it.
        const { confirmation } = parseData(formData, DeleteConfirmationSchema);
        await assertKitDeleteConfirmed({
          id: kitId,
          organizationId,
          confirmation,
        });

        // Also removes the kit's stored image file. The image is read from
        // the kit row, never from the request.
        await deleteKit({ id: kitId, organizationId, actorUserId: userId });

        sendNotification({
          title: "Kit deleted",
          message: "Your kit has been deleted successfully",
          icon: { name: "trash", variant: "error" },
          senderId: authSession.userId,
        });

        return redirect("/kits");
      }
      case "removeAsset": {
        const { assetId } = parseData(
          formData,
          z.object({
            assetId: z.string(),
          }),
          { additionalData: { userId, organizationId, kitId } }
        );

        /**
         * Wrap the kit disconnect + custody cleanup + status flip in a
         * single transaction so that:
         *   1. only the kit-allocated Custody row is removed (operator-
         *      assigned custody on the same asset is preserved), and
         *   2. the asset's status is only flipped back to AVAILABLE when
         *      no custody rows remain — if operator custody still exists
         *      on the asset, status stays IN_CUSTODY.
         *
         * The AssetKit row is deleted at the end, which cascades
         * `ON DELETE SET NULL` to any BookingAsset rows holding this
         * kit-driven slice. Before that fires we resolve the rare case
         * where a standalone slice already exists for the same
         * `(bookingId, assetId)` — merging the kit qty into the
         * standalone row so the SET NULL doesn't trip
         * `BookingAsset_manual_unique`. Detachment notes get the kit /
         * asset names from a snapshot taken before the merge.
         */
        const { kit, detachmentImpact, slice } = await lockOrderedTransaction(
          async (tx) => {
            const assetKitRows = await tx.assetKit.findMany({
              // `kitId` comes from the URL: scoped to the workspace, so a
              // foreign kit id reads nothing and the helpers below touch
              // nothing.
              where: { kitId, assetId, organizationId },
              // type + unitOfMeasure label the qty-tracked unit count in
              // the membership-remove note ("removed 50 units from …");
              // quantity is the per-row AssetKit.quantity actually being
              // detached (NOT Asset.quantity). Captured before the
              // deleteMany below so the note can render after the tx
              // commits without re-querying.
              select: {
                id: true,
                quantity: true,
                asset: {
                  select: { type: true, unitOfMeasure: true },
                },
              },
            });
            const assetKitIds = assetKitRows.map((ak: { id: string }) => ak.id);
            // Nothing to remove: the asset left the kit since the page
            // loaded. Refused before any write, so the delete, the custody
            // cleanup and the note below only ever run for a membership that
            // went through the cleanup under the kit lock.
            if (assetKitIds.length === 0) {
              throw new ShelfError({
                cause: null,
                message:
                  "This asset is no longer in this kit. Please refresh the page.",
                additionalData: { kitId, assetId, userId },
                label: "Kit",
                status: 400,
                shouldBeCaptured: false,
              });
            }
            // Runs FIRST: a booking that hasn't started tracks the kit's
            // contents, so its slice is deleted rather than demoted to
            // standalone. Neither the impact snapshot nor the collision merge
            // should see a row that is about to disappear.
            //
            // Its first lock in this transaction: it locks the planning
            // bookings that lose the slice, then the kit and the asset, in
            // the lock order (`out-of-service-guard.server.ts`).
            await removeKitSlicesFromPlanningBookings(tx, assetKitIds, {
              actorUserId: userId,
              organizationId,
            });
            // The delete below matches by asset, so it must remove exactly
            // the memberships that went through the cleanup above. Read again
            // after that call's locks, the kit row among them: a membership
            // that changed in between runs the whole transaction again.
            const membershipsUnderLock = await tx.assetKit.findMany({
              where: { kitId, assetId },
              select: { id: true },
            });
            const cleanedIds = new Set(assetKitIds);
            if (
              membershipsUnderLock.length !== assetKitIds.length ||
              membershipsUnderLock.some(
                (ak: { id: string }) => !cleanedIds.has(ak.id)
              )
            ) {
              throw new LockSetChangedError();
            }
            const impact = await fetchAssetKitDetachmentImpact(tx, assetKitIds);
            await mergeStandaloneCollisionsForKitDetachment(
              tx,
              assetKitIds,
              organizationId
            );
            // `AssetLocation.assetKit` is `onDelete: Cascade`, so the
            // `assetKits: { deleteMany }` below takes the kit-driven placement
            // with it. An INDIVIDUAL member keeps its placement: this call
            // converts its kit-driven row to a manual placement first. A
            // QUANTITY_TRACKED member's kit-driven row goes by the cascade, and
            // those units become unplaced.
            await preserveKitDrivenPlacements(tx, assetKitIds);

            const updatedKit = await tx.kit.update({
              where: { id: kitId, organizationId },
              data: {
                // Remove the pivot row that links this asset to the kit.
                assetKits: { deleteMany: { assetId } },
              },
              select: {
                name: true,
                custody: { select: { id: true, custodianId: true } },
              },
            });

            /**
             * If kit was in custody then we have to clean up the kit-
             * allocated custody row on the asset. Filter the deleteMany by
             * `kitCustodyId` so operator-assigned custody on the same asset
             * (e.g. someone holding 10 of 50 batteries directly) is left
             * untouched.
             */
            if (updatedKit.custody?.id) {
              await tx.custody.deleteMany({
                where: { assetId, kitCustodyId: updatedKit.custody.id },
              });

              // After removing only the kit-allocated rows, check whether
              // any custody rows remain for this asset. The asset should
              // only flip back to AVAILABLE if no custody is left.
              const remainingCustody = await tx.custody.count({
                where: { assetId },
              });

              if (remainingCustody === 0) {
                // `status: { not: CHECKED_OUT }` — removing an asset from a
                // custodied kit must not put it back on the shelf while it is
                // still out on a booking. `Asset.status` is a single column, so
                // the unguarded write erased `CHECKED_OUT` and the asset stopped
                // counting as off the shelf. Precedence
                // (`CHECKED_OUT` > `IN_CUSTODY` > `AVAILABLE`) matches
                // `reconcileAssetStatusForBookingExit`.
                await tx.asset.updateMany({
                  where: {
                    id: assetId,
                    organizationId,
                    status: { not: AssetStatus.CHECKED_OUT },
                  },
                  data: { status: AssetStatus.AVAILABLE },
                });
              }
            }

            // Snapshot the (single) AssetKit slice being detached for the
            // post-tx note. `assetKitRows[0]` is the only matching row
            // (composite unique on AssetKit (assetId, kitId) guarantees ≤ 1).
            const detachedSlice = assetKitRows[0] ?? null;

            return {
              kit: updatedKit,
              detachmentImpact: impact,
              slice: detachedSlice,
            };
          }
        );

        await emitAssetKitDetachmentNotes({
          impact: detachmentImpact,
          actor: { ...user, id: userId },
          organizationId,
        });

        const actor = wrapUserLinkForNote({ ...user, id: userId });
        const kitLink = wrapLinkForNote(`/kits/${kitId}`, kit.name.trim());

        // Qty-tracked: name the per-row AssetKit.quantity actually
        // detached ("removed 50 units from Camera Kit"); INDIVIDUAL keeps
        // the original countless wording. Mirrors the singular path in
        // `createKitChangeNote` (note/service.server.ts) and the bulk
        // remove path in `bulkRemoveAssetsFromKits`.
        const count = slice?.asset
          ? formatUnitCount(slice.asset, slice.quantity)
          : null;
        await createNote({
          content: count
            ? `${actor} removed ${count} from ${kitLink}.`
            : `${actor} removed the asset from ${kitLink}.`,
          type: "UPDATE",
          userId,
          assetId,
          organizationId,
        });

        sendNotification({
          title: "Asset removed",
          message: "Your asset has been removed from the kit",
          icon: { name: "success", variant: "success" },
          senderId: authSession.userId,
        });

        return payload({ kit });
      }

      case "add-barcode": {
        const { barcodeType, barcodeValue } = parseData(
          formData,
          z.object({
            barcodeType: z.nativeEnum(BarcodeType),
            barcodeValue: z.string().min(1, "Barcode value is required"),
          })
        );

        // Validate barcode value
        const normalizedValue = normalizeBarcodeValue(
          barcodeType,
          barcodeValue
        );
        const validationError = validateBarcodeValue(
          barcodeType,
          normalizedValue
        );

        if (validationError) {
          return data(payload({ error: validationError }), { status: 400 });
        }

        try {
          await createBarcode({
            type: barcodeType,
            value: normalizedValue,
            organizationId,
            userId,
            kitId,
          });

          sendNotification({
            title: "Barcode added",
            message: "Barcode has been added to your kit successfully",
            icon: { name: "success", variant: "success" },
            senderId: authSession.userId,
          });

          return payload({ success: true });
        } catch (cause) {
          // Handle constraint violations and other barcode creation errors
          const reason = makeShelfError(cause);

          // Extract specific validation errors if they exist
          const validationErrors = reason.additionalData
            ?.validationErrors as any;
          if (validationErrors && validationErrors["barcodes[0].value"]) {
            return data(
              payload({ error: validationErrors["barcodes[0].value"].message }),
              {
                status: reason.status,
              }
            );
          }

          return data(payload({ error: reason.message }), {
            status: reason.status,
          });
        }
      }

      case "relink-qr-code": {
        const { newQrId } = parseData(
          formData,
          z.object({ newQrId: z.string() })
        );

        await relinkKitQrCode({
          qrId: newQrId,
          kitId,
          organizationId,
          userId,
        });

        sendNotification({
          title: "QR Relinked",
          message: "A new qr code has been linked to your kit.",
          icon: { name: "success", variant: "success" },
          senderId: authSession.userId,
        });

        return payload({ success: true });
      }

      default: {
        checkExhaustiveSwitch(intent);
        return payload(null);
      }
    }
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, kitId });
    return data(error(reason), { status: reason.status });
  }
}

export default function KitDetails() {
  usePosition();
  const { kit, currentBooking, qrObj, lastScan, userId, currentOrganization } =
    useLoaderData<typeof loader>();
  const roles = useOrganizationRoles();
  const { canUseBarcodes } = useBarcodePermissions();

  const kitHasUnavailableAssets = kit.assetKits.some(
    (ak) => !ak.asset.availableToBook
  );

  const items = [
    { to: "assets", content: "Assets" },
    { to: "overview", content: "Overview" },
    { to: "bookings", content: "Bookings" },
  ];

  const matches = useMatches();
  const currentRoute: RouteHandleWithName = matches[matches.length - 1];

  /**When we are on the kit.scan-assets route, we render an outlet on the whole layout.
   * On the .assets and .bookings routes, we render the outlet only on the left column
   */
  const shouldRenderFullOutlet =
    currentRoute?.handle?.name === "kit.scan-assets";

  const recordNavigation = useRecordNavigation({
    entity: "kit",
    id: kit.id,
    enabled: !shouldRenderFullOutlet,
  });

  return shouldRenderFullOutlet ? (
    <Outlet />
  ) : (
    <>
      <Header
        subHeading={
          <KitStatusBadge
            status={kit.status}
            availableToBook={!kitHasUnavailableAssets}
            outOfServiceMembers={outOfServiceKitMembers(
              kit.assetKits.map((ak) => ak.asset)
            )}
          />
        }
        slots={{
          "left-of-title": (
            <KitImage
              kit={{
                kitId: kit.id,
                image: kit.image,
                imageExpiration: kit.imageExpiration,
                alt: kit.name,
              }}
              className={tw("mr-4 size-14 rounded border object-cover")}
              withPreview
            />
          ),
        }}
      >
        <When
          truthy={userHasPermission({
            roles,
            entity: PermissionEntity.kit,
            action: [PermissionAction.update, PermissionAction.custody],
          })}
        >
          <ActionsDropdown />
        </When>
        <BookingActionsDropdown />
        <RecordNavigation navigation={recordNavigation} />
      </Header>

      <HorizontalTabs items={items} />

      <div className="mt-4 block md:mx-0 lg:flex">
        {/* Left column */}
        <div className="flex-1 md:overflow-hidden">
          <Outlet />
        </div>

        {/* Right column */}
        <div className="w-full md:w-[360px] lg:ml-4">
          {/* Kit Custody */}
          <When truthy={!!kit.custody || !!currentBooking}>
            <CustodyCard
              className="mt-0"
              booking={currentBooking || undefined}
              hasPermission={userCanViewSpecificCustody({
                roles,
                // The holder the card shows, so a viewer always sees custody
                // that is their own — including a booking they hold.
                custodianUserId: getCustodyCardHolderUserId({
                  custody: kit.custody ? [kit.custody] : null,
                  booking: currentBooking,
                  viewerUserId: userId,
                }),
                organization: currentOrganization,
                currentUserId: userId,
              })}
              custody={kit.custody ? [kit.custody] : null}
            />
          </When>

          <CodePreview
            qrObj={qrObj}
            barcodes={
              canUseBarcodes
                ? (kit as KitWithOptionalBarcodes).barcodes || []
                : []
            }
            item={{
              id: kit.id,
              name: kit.name,
              type: "kit",
            }}
          />
          {userHasPermission({
            roles,
            entity: PermissionEntity.scan,
            action: PermissionAction.read,
          }) ? (
            <ScanDetails
              lastScan={lastScan}
              target={{ kitId: kit.id }}
              itemName={kit.name}
            />
          ) : null}
        </div>
      </div>
    </>
  );
}
