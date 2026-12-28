import type { ReactNode } from "react";
import { useMemo } from "react";
import type { Prisma } from "@prisma/client";
import type {
  MetaFunction,
  LoaderFunctionArgs,
  LinksFunction,
} from "react-router";
import { data, redirect, Link, useLoaderData } from "react-router";
import { AssetCodeBadge } from "~/components/assets/asset-code-badge";
import { useKitAvailabilityData } from "~/components/assets/assets-index/use-kit-availability-data";
import { AvailabilityViewToggle } from "~/components/assets/assets-index/view-toggle";
import { CategoryBadge } from "~/components/assets/category-badge";
import { LazyAvailabilityCalendar } from "~/components/availability-calendar/availability-calendar.lazy";
import { ResourceTitleLink } from "~/components/availability-calendar/resource-title-link";
import { StatusFilter } from "~/components/booking/status-filter";
import DynamicDropdown from "~/components/dynamic-dropdown/dynamic-dropdown";
import { ChevronRight } from "~/components/icons/library";
import BulkActionsDropdown from "~/components/kits/bulk-actions-dropdown";
import KitImage from "~/components/kits/kit-image";
import KitQuickActions from "~/components/kits/kit-quick-actions";
import { KitStatusBadge } from "~/components/kits/kit-status-badge";
import Header from "~/components/layout/header";
import LineBreakText from "~/components/layout/line-break-text";
import { List } from "~/components/list";
import { ListContentWrapper } from "~/components/list/content-wrapper";
import { Filters } from "~/components/list/filters";
import { Pagination } from "~/components/list/pagination";
import { LocationBadge } from "~/components/location/location-badge";
import { Button } from "~/components/shared/button";
import { Card } from "~/components/shared/card";
import { GrayBadge } from "~/components/shared/gray-badge";
import { InfoTooltip } from "~/components/shared/info-tooltip";
import { Td, Th } from "~/components/table";
import { TeamMemberBadge } from "~/components/user/team-member-badge";
import { db } from "~/database/db.server";
import { useAssetIndexView } from "~/hooks/use-asset-index-view";
import { useCurrentOrganization } from "~/hooks/use-current-organization";
import {
  type ListContextLinkState,
  useListContextLinkState,
} from "~/hooks/use-list-context";
import { useOrganizationRoles } from "~/hooks/use-organization-roles";
import { LOCATION_WITH_HIERARCHY } from "~/modules/asset/fields";
import { getLocationsForCreateAndEdit } from "~/modules/asset/service.server";
import type { EntityForCodeResolution } from "~/modules/barcode/display";
import { resolveDisplayCode } from "~/modules/barcode/display";
import {
  KIT_MEMBER_OUT_OF_SERVICE_SELECT,
  outOfServiceKitMembers,
} from "~/modules/kit/out-of-service-members";
import {
  getPaginatedAndFilterableKits,
  updateKitsWithBookingCustodians,
} from "~/modules/kit/service.server";
import {
  KIT_STATUS_FILTER_ITEMS,
  KIT_STATUS_FILTER_LABELS,
} from "~/modules/kit/status-filter";
import type { KITS_INCLUDE_FIELDS } from "~/modules/kit/types";
import { LIST_DETAIL_PATH } from "~/modules/list-navigation/list-context";
import calendarStyles from "~/styles/layout/calendar.css?url";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { getFiltersFromRequest, setCookie } from "~/utils/cookies.server";
import { redactCustodianForViewer } from "~/utils/custody-visibility.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import { computeHasActiveFilters } from "~/utils/filter-params";
import { payload, error, getCurrentSearchParams } from "~/utils/http.server";
import type { OrganizationPermissionSettings } from "~/utils/permissions/custody-and-bookings-permissions.validator.client";
import { userHasCustodyViewPermission } from "~/utils/permissions/custody-and-bookings-permissions.validator.client";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { userHasPermission } from "~/utils/permissions/permission.validator.client";
import { requirePermission } from "~/utils/roles.server";
import { tw } from "~/utils/tw";
import { resolveTeamMemberName } from "~/utils/user";
import type { MergeInclude } from "~/utils/utils";

export type KitIndexLoaderData = typeof loader;

export const links: LinksFunction = () => [
  { rel: "stylesheet", href: calendarStyles },
];

export async function loader({ context, request }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  try {
    const { organizationId, access } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.kit,
      action: PermissionAction.read,
    });
    const assignsSelfOnly = access.custody.assign === "self";

    const searchParams = getCurrentSearchParams(request);
    const hasActiveFilters = computeHasActiveFilters(searchParams);
    const view = searchParams.get("view") ?? "table";
    const {
      filters,
      redirectNeeded,
      serializedCookie: filtersCookie,
    } = await getFiltersFromRequest(request, organizationId, {
      name: "kitFilter_v2",
      path: "/", // Use root path so cookie is sent with RR7 single fetch .data requests
    });

    /** We only do that when we are on the index page */
    if (filters && redirectNeeded) {
      const cookieParams = new URLSearchParams(filters);
      return redirect(`/kits?${cookieParams.toString()}`);
    }

    /**
     * Custody scope for the custodian picker, shared by its rows AND its count
     * so the two cannot disagree — the same rule `custody-filter` resolves on
     * the search endpoint.
     */
    const custodianFilterWhere = {
      deletedAt: null,
      organizationId,
      userId: !access.custody.seeAll ? userId : undefined,
    };

    let [
      { kits, totalKits, perPage, page, totalPages, search },
      teamMembers,
      totalTeamMembers,
      { locations, totalLocations },
    ] = await Promise.all([
      getPaginatedAndFilterableKits({
        request,
        organizationId,
        // Governs `?teamMember=`: a viewer who may not see all custody may
        // only ever filter this list by their own custody.
        canSeeAllCustody: access.custody.seeAll,
        userId,
        extraInclude: {
          qrCodes: { select: { id: true } },
          // Active members only: an archived member is left out of the kit's
          // bookings, so it must not mark the kit unavailable to book.
          assetKits: {
            where: { asset: { archivedAt: null } },
            select: {
              // AssetKit.id surfaces the kit-slice discriminator. The
              // consumer filters `bookingAssets[].assetKitId === ak.id`
              // so a QT asset shared between Kit A and Kit B only emits
              // each booking on its own kit's calendar — without this,
              // every kit containing the pooled asset would show every
              // booking of it (Codex review #2676 P2).
              id: true,
              asset: {
                select: {
                  // `id` is in the member select too, for the out-of-service
                  // chip that names the members.
                  ...KIT_MEMBER_OUT_OF_SERVICE_SELECT,
                  availableToBook: true,
                  status: true,
                  // Bulk "Assign custody" leaves quantity-tracked members out
                  // of its held-member check.
                  type: true,
                  // Post-Phase-3a: bookings reach assets through the
                  // BookingAsset pivot (Asset.bookings was removed).
                  // useKitAvailabilityData reads
                  // asset.bookingAssets[].booking — see
                  // components/assets/assets-index/use-kit-availability-data.ts.
                  // The pre-pivot `bookings: { ... }` select here threw a
                  // PrismaClientValidationError on every kit search with
                  // ?view=availability (Sentry SHELF-WEBAPP-1P1).
                  ...(view === "availability" && {
                    // why: out of this rule — a kit bar means "every member
                    // slice returned", which needs a per-kit fold this select
                    // does not carry, so kit bars keep the booking's period.
                    bookingAssets: {
                      where: {
                        booking: {
                          status: { in: ["RESERVED", "ONGOING", "OVERDUE"] },
                        },
                      },
                      select: {
                        // Discriminator for per-kit attribution in the
                        // consumer. NULL = standalone slice (not bound
                        // to a kit) — those are filtered out so they
                        // don't pollute any kit's availability calendar.
                        assetKitId: true,
                        booking: {
                          select: {
                            id: true,
                            name: true,
                            status: true,
                            from: true,
                            to: true,
                            description: true,
                            // FK column the consumer reads directly
                            // (bookingWithRelations.custodianUserId in the
                            // useKitAvailabilityData hook). Without it the
                            // field was undefined at runtime — CodeRabbit
                            // review #2676.
                            //
                            // NOTE: do NOT select `kitId` here — `Booking`
                            // has no `kitId` scalar (a booking spans kits via
                            // BookingAsset, not a direct FK). Selecting it
                            // throws PrismaClientValidationError and 500s the
                            // whole kits index (Sentry SHELF-WEBAPP-1P1). The
                            // hook derives the resource id from the kit it's
                            // iterating (`kitId: kit.id`), so the DB never
                            // needs to supply it.
                            custodianUserId: true,
                            // Narrowed from `true` on both: that shipped the
                            // whole TeamMember row and the ENTIRE User row —
                            // email, Stripe `customerId`, billing flags — to
                            // render a name and an avatar on the availability
                            // calendar.
                            custodianTeamMember: {
                              select: { id: true, name: true, userId: true },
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
                  }),
                },
              },
            },
          },
          category: true,
          location: LOCATION_WITH_HIERARCHY,
        },
      }),
      db.teamMember
        .findMany({
          where: custodianFilterWhere,
          include: { user: true },
          orderBy: { userId: "asc" },
          take: searchParams.get("getAll") === "teamMember" ? undefined : 12,
        })
        .catch((cause) => {
          throw new ShelfError({
            cause,
            message:
              "Something went wrong while fetching team members. Please try again or contact support.",
            additionalData: { userId, organizationId },
            label: "Assets",
          });
        }),
      // Same `where` as the rows above: counting unscoped while the rows are
      // scoped puts the workspace's team-member total in a restricted user's
      // loader payload, and makes the picker's "showing N out of M" disagree
      // with what the search endpoint returns.
      db.teamMember.count({ where: custodianFilterWhere }),
      getLocationsForCreateAndEdit({
        organizationId,
        request,
      }),
    ]);

    const currentUserTeamMember = assignsSelfOnly
      ? teamMembers.find((tm) => tm.userId === userId) ?? null
      : null;

    if (totalPages !== 0 && page > totalPages) {
      return redirect("/kits");
    }

    kits = await updateKitsWithBookingCustodians(kits);

    const header = {
      title: "Kits",
    };

    const modelName = {
      singular: "kit",
      plural: "kits",
    };

    return data(
      payload({
        header,
        // `TeamMemberBadge` only decides whether to DRAW the custodian; the
        // name and `user.email` shipped in this payload regardless, so a
        // restricted viewer read them straight out of `/kits.data` while the
        // page showed "private". Redact server-side.
        items: redactCustodianForViewer(kits, {
          canSeeAllCustody: access.custody.seeAll,
          userId,
        }),
        page,
        totalItems: totalKits,
        totalPages,
        perPage,
        modelName,
        search,
        hasActiveFilters,
        searchFieldLabel: "Search kits",
        teamMembers,
        totalTeamMembers,
        currentUserTeamMember,
        searchFieldTooltip: {
          title: "Search your kits database",
          text: "Search kits based on name or description.",
        },
        locations,
        totalLocations,
      }),
      {
        headers: [...(filtersCookie ? [setCookie(filtersCookie)] : [])],
      }
    );
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    throw data(error(reason), { status: reason.status });
  }
}

export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: appendToMetaTitle(data?.header.title) },
];

export const handle = {
  name: "kits.index",
};

export default function KitsIndexPage() {
  const { items, perPage } = useLoaderData<typeof loader>();
  const linkState = useListContextLinkState("kit", perPage);
  const listItemProps = useMemo(() => ({ linkState }), [linkState]);
  const roles = useOrganizationRoles();
  /**
   * The bulk menu holds custody, edit and delete actions; any one opens it.
   * Each item inside stays gated on its own permission.
   */
  const canBulkAct = userHasPermission({
    roles,
    entity: PermissionEntity.kit,
    action: [
      PermissionAction.custody,
      PermissionAction.update,
      PermissionAction.delete,
    ],
  });
  const canCreateKit = userHasPermission({
    roles,
    entity: PermissionEntity.kit,
    action: PermissionAction.create,
  });
  const { isAvailabilityView, shouldShowAvailabilityView } =
    useAssetIndexView();
  const { resources, events } = useKitAvailabilityData(items);

  const organization = useCurrentOrganization();

  const canReadCustody = userHasCustodyViewPermission({
    roles,
    organization: organization as OrganizationPermissionSettings,
  });

  return (
    <>
      <Header>
        {canCreateKit && (
          <Button to="new" role="link" aria-label="new kit">
            New kit
          </Button>
        )}
      </Header>

      <ListContentWrapper>
        <Filters
          slots={{
            "left-of-search": (
              <StatusFilter
                statusItems={{
                  AVAILABLE: KIT_STATUS_FILTER_ITEMS.AVAILABLE,
                  IN_CUSTODY: KIT_STATUS_FILTER_ITEMS.IN_CUSTODY,
                  OUT_OF_SERVICE: KIT_STATUS_FILTER_ITEMS.OUT_OF_SERVICE,
                }}
                labels={KIT_STATUS_FILTER_LABELS}
              />
            ),
            "right-of-search": <AvailabilityViewToggle />,
          }}
        >
          {canReadCustody && (
            <DynamicDropdown
              trigger={
                <div className="my-2 flex cursor-pointer items-center gap-2 md:my-0">
                  Custodian{" "}
                  <ChevronRight className="hidden rotate-90 md:inline" />
                </div>
              }
              model={{
                name: "teamMember",
                queryKey: "name",
                deletedAt: null,
                // A read FILTER — the workspace custody override governs.
                custodyPurpose: "custody-filter",
              }}
              label="Filter by custodian"
              placeholder="Search team members"
              countKey="totalTeamMembers"
              initialDataKey="teamMembers"
              /*
               * No `transformItem`: the value this filter submits must stay the
               * TeamMember id, because `getPaginatedAndFilterableKits` applies it
               * as `custody: { custodianId }` — a TeamMember FK. Rewriting it to
               * `metadata.userId` only took effect once the user typed (the
               * loader's records carry no `metadata`, the search endpoint's do),
               * so picking from the list filtered correctly while searching first
               * returned nothing. Matches the assets advanced filter, which
               * passes the item through unchanged.
               */
              renderItem={(item) => resolveTeamMemberName(item, true)}
            />
          )}
        </Filters>
        {isAvailabilityView && shouldShowAvailabilityView ? (
          <>
            <LazyAvailabilityCalendar
              resources={resources}
              events={events}
              resourceLabelContent={({ resource }) => (
                <div className="flex items-center gap-2 px-2">
                  <KitImage
                    kit={{
                      kitId: resource.id,
                      image: resource.extendedProps?.mainImage,
                      imageExpiration:
                        resource.extendedProps?.mainImageExpiration,
                      alt: resource.title,
                    }}
                    alt={resource.title}
                    className="size-14 shrink-0 rounded border object-cover"
                    withPreview
                  />
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <ResourceTitleLink
                      to={`/kits/${resource.id}/assets`}
                      title={resource.title}
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <KitStatusBadge
                        status={resource.extendedProps?.status}
                        availableToBook={
                          resource.extendedProps?.availableToBook
                        }
                        // `extendedProps` is untyped: the projection in
                        // `useKitAvailabilityData` must carry the list.
                        outOfServiceMembers={
                          resource.extendedProps?.outOfServiceMembers
                        }
                      />
                      <KitCalendarCodeBadge
                        qrCodes={resource.extendedProps?.qrCodes}
                        barcodes={resource.extendedProps?.barcodes}
                      />
                    </div>
                  </div>
                </div>
              )}
            />
            <Card className="-mt-2 border-t-0 py-0">
              <Pagination />
            </Card>
          </>
        ) : (
          <List
            className="overflow-x-visible md:overflow-x-auto"
            ItemComponent={ListContent}
            extraItemComponentProps={listItemProps}
            bulkActions={canBulkAct ? <BulkActionsDropdown /> : undefined}
            customEmptyStateContent={{
              title: "No kits yet",
              text: "Kits let you group related assets together. Create a kit to bundle equipment that's typically used as a set.",
              newButtonRoute: "/kits/new",
              newButtonContent: "Create your first kit",
            }}
            headerChildren={
              <>
                <Th>Category</Th>
                <Th>Location</Th>
                <Th>Description</Th>
                <Th>Assets</Th>
                <Th className="flex items-center gap-1 whitespace-nowrap">
                  Custodian{" "}
                  <InfoTooltip
                    iconClassName="size-4"
                    content={
                      <>
                        <h6>Asset custody</h6>
                        <p>
                          This column shows if a user has custody of the asset
                          either via direct assignment or via a booking. If you
                          see <GrayBadge>private</GrayBadge> that means you
                          don't have the permissions to see who has custody of
                          the asset.
                        </p>
                      </>
                    }
                  />
                </Th>
                <Th>Actions</Th>
              </>
            }
          />
        )}
      </ListContentWrapper>
    </>
  );
}

/**
 * The code chip for one kit row in the availability CALENDAR view.
 *
 * The list and calendar views of this page render the same kits, so they must
 * render the same chip through the same resolver — see
 * `.claude/rules/code-bearing-entity-list-consistency.md`. The calendar builds
 * its rows from `extendedProps` rather than the loader payload, hence the two
 * explicit props instead of a whole entity.
 *
 * A component rather than an inline block because it needs
 * `useCurrentOrganization`, and the calendar renders rows inside a callback
 * where a hook cannot go.
 *
 * @param qrCodes - QR rows forwarded by `useKitAvailabilityData`
 * @param barcodes - Barcode rows forwarded by `useKitAvailabilityData`
 * @returns The shared chip, or `null` before the organization resolves
 */
function KitCalendarCodeBadge({
  qrCodes,
  barcodes,
}: {
  qrCodes?: EntityForCodeResolution["qrCodes"];
  barcodes?: EntityForCodeResolution["barcodes"];
}) {
  const organization = useCurrentOrganization();
  if (!organization) return null;

  const code = resolveDisplayCode({
    entity: { qrCodes, barcodes },
    organization,
    entityKind: "kit",
  });

  return code ? <AssetCodeBadge {...code} /> : null;
}

function ListContent({
  item,
  bulkActions,
  extraProps,
}: {
  item: Prisma.KitGetPayload<{
    include: MergeInclude<
      typeof KITS_INCLUDE_FIELDS,
      {
        qrCodes: { select: { id: true } };
        assetKits: {
          select: {
            asset: {
              select: {
                id: true;
                title: true;
                archivedAt: true;
                outOfServiceAt: true;
                availableToBook: true;
                status: true;
                type: true;
              };
            };
          };
        };
        category: true;
        location: typeof LOCATION_WITH_HIERARCHY;
      }
    >;
  }>;
  bulkActions?: ReactNode;
  /** History state for the row link, so the kit page can step through this list. */
  extraProps: { linkState: ListContextLinkState };
}) {
  const locationWithHierarchy = item.location as Prisma.LocationGetPayload<
    typeof LOCATION_WITH_HIERARCHY
  > | null;

  // Resolve the kit's display code. Kits don't have sequentialId/preferred-
  // BarcodeId in v1 — the resolver's optional fields tolerate that and fall
  // back to QR when the workspace prefers SAM.
  const currentOrganization = useCurrentOrganization();
  const displayCode = currentOrganization
    ? resolveDisplayCode({
        entity: item,
        organization: currentOrganization,
        entityKind: "kit",
      })
    : null;

  return (
    <>
      <Td className="w-full whitespace-normal p-0 md:p-0">
        {/*
          The name is the link, stretched over the whole cell (`after:inset-0`),
          so the image and the free space open the kit too. The badges stay out
          of the link and above it (`relative`): they carry tooltips, and one
          that takes focus may not sit inside a link.
        */}
        <div
          className={tw(
            "relative flex justify-between gap-3 py-4  md:justify-normal",
            bulkActions ? "md:pl-0 md:pr-6" : "md:px-6"
          )}
        >
          <div className="flex items-center gap-3">
            <div className="flex size-12 shrink-0 items-center justify-center">
              <KitImage
                className="size-full rounded-[4px] border object-cover"
                kit={{
                  image: item.image,
                  imageExpiration: item.imageExpiration,
                  alt: item.name,
                  kitId: item.id,
                }}
              />
            </div>
            <div className="min-w-[130px]">
              <Link
                to={LIST_DETAIL_PATH.kit(item.id)}
                state={extraProps.linkState}
                className="word-break mb-1 block font-medium after:absolute after:inset-0"
              >
                {item.name}
              </Link>
              {/*
                Same metadata-line composition as the asset surfaces: status
                first (glanceable color), code chip second. flex-wrap handles
                narrow viewports.
              */}
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <KitStatusBadge
                    status={item.status}
                    // why: undefined assetKits is not an empty kit: we don't
                    // know what's in it, so default to not-available (matches
                    // the calendar view's semantic in
                    // use-kit-availability-data.ts).
                    availableToBook={
                      item.assetKits == null
                        ? false
                        : !item.assetKits.some(
                            (ak) => !ak.asset.availableToBook
                          )
                    }
                    outOfServiceMembers={outOfServiceKitMembers(
                      (item.assetKits ?? []).map((ak) => ak.asset)
                    )}
                  />
                </div>
                {displayCode ? (
                  <AssetCodeBadge {...displayCode} className="relative" />
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </Td>

      <Td>
        <CategoryBadge category={item.category} />
      </Td>

      <Td>
        {locationWithHierarchy ? (
          <LocationBadge
            location={{
              id: locationWithHierarchy.id,
              name: locationWithHierarchy.name,
              parentId: locationWithHierarchy.parentId ?? undefined,
              childCount: locationWithHierarchy._count?.children ?? 0,
            }}
          />
        ) : null}
      </Td>

      <Td className="max-w-62 md:max-w-96">
        {item.description ? (
          <LineBreakText
            className="md:max-w-96"
            text={item.description}
            numberOfLines={3}
            charactersPerLine={60}
          />
        ) : null}
      </Td>
      <Td>{item._count.assetKits}</Td>
      <Td>
        <TeamMemberBadge teamMember={item?.custody?.custodian} />
      </Td>

      <Td>
        <KitQuickActions
          kit={{
            ...item,
            qrId: item?.qrCodes[0]?.id,
          }}
        />
      </Td>
    </>
  );
}
