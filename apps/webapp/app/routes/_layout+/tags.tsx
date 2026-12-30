import type { Tag } from "@prisma/client";
import type {
  ActionFunctionArgs,
  LoaderFunctionArgs,
  MetaFunction,
} from "react-router";
import { data, Link, Outlet } from "react-router";
import { z } from "zod";
import { buildAssetsFilterHref } from "~/components/assets/assets-filter-link";
import { buildBookingsFilterHref } from "~/components/booking/bookings-filter-href";
import { ErrorContent } from "~/components/errors";
import Header from "~/components/layout/header";
import type { HeaderData } from "~/components/layout/header/types";
import LineBreakText from "~/components/layout/line-break-text";
import { List } from "~/components/list";
import { ListContentWrapper } from "~/components/list/content-wrapper";
import { CountLink } from "~/components/list/count-link";
import { Filters } from "~/components/list/filters";
import { SortBy } from "~/components/list/filters/sort-by";
import { Button } from "~/components/shared/button";
import { GrayBadge } from "~/components/shared/gray-badge";
import { Tag as TagBadge } from "~/components/shared/tag";
import { Th, Td } from "~/components/table";
import BulkActionsDropdown from "~/components/tag/bulk-actions-dropdown";
import TagQuickActions from "~/components/tag/tag-quick-actions";
import TagUseForFilter from "~/components/tag/tag-use-for-filter";
import { useOrganizationRoles } from "~/hooks/use-organization-roles";

import {
  assertTagDeleteConfirmed,
  deleteTag,
  getTags,
} from "~/modules/tag/service.server";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import {
  setCookie,
  updateCookieWithPerPage,
  userPrefs,
} from "~/utils/cookies.server";
import { DeleteConfirmationSchema } from "~/utils/delete-confirmation";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { makeShelfError } from "~/utils/error";
import { computeHasActiveFilters } from "~/utils/filter-params";
import {
  assertIsDelete,
  payload,
  error,
  getCurrentSearchParams,
  parseData,
} from "~/utils/http.server";
import {
  getParamsValues,
  NAMED_LIST_SORTING_DIRECTIONS,
  NAMED_LIST_SORTING_OPTIONS,
} from "~/utils/list";
import { formatEnum } from "~/utils/misc";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { userHasPermission } from "~/utils/permissions/permission.validator.client";
import { requirePermission } from "~/utils/roles.server";

export async function loader({ context, request }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  try {
    const { organizationId } = await requirePermission({
      userId: authSession.userId,
      request,
      entity: PermissionEntity.tag,
      action: PermissionAction.read,
    });

    const searchParams = getCurrentSearchParams(request);
    const { page, perPageParam, search } = getParamsValues(searchParams);
    const hasActiveFilters = computeHasActiveFilters(searchParams);
    const cookie = await updateCookieWithPerPage(request, perPageParam);
    const { perPage } = cookie;
    const { tags, totalTags } = await getTags({
      organizationId,
      page,
      perPage,
      search,
      orderBy: searchParams.get("orderBy"),
      orderDirection: searchParams.get("orderDirection"),
      request,
      userId,
    });
    const totalPages = Math.ceil(totalTags / perPage);

    const header: HeaderData = {
      title: "Tags",
    };
    const modelName = {
      singular: "tag",
      plural: "tags",
    };

    return data(
      payload({
        header,
        items: tags,
        search,
        page,
        totalItems: totalTags,
        totalPages,
        perPage,
        modelName,
        hasActiveFilters,
      }),
      {
        headers: [setCookie(await userPrefs.serialize(cookie))],
      }
    );
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    throw data(error(reason), { status: reason.status });
  }
}

export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: data ? appendToMetaTitle(data.header.title) : "" },
];

export async function action({ context, request }: ActionFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  try {
    assertIsDelete(request);

    const { organizationId } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.tag,
      action: PermissionAction.delete,
    });

    const { id, confirmation } = parseData(
      await request.formData(),
      z
        .object({
          id: z.string(),
        })
        .merge(DeleteConfirmationSchema),
      {
        additionalData: { userId },
      }
    );

    // A tag on any asset or booking needs its name typed, as the dialog asks;
    // an unused one deletes with one click.
    await assertTagDeleteConfirmed({ id, organizationId, confirmation });

    await deleteTag({ id, organizationId });

    sendNotification({
      title: "Tag deleted",
      message: "Your tag has been deleted successfully",
      icon: { name: "trash", variant: "error" },
      senderId: userId,
    });

    return payload({ success: true });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(error(reason), { status: reason.status });
  }
}

export const handle = {
  breadcrumb: () => <Link to="/tags">Tags</Link>,
};
export const ErrorBoundary = () => <ErrorContent />;

export default function CategoriesPage() {
  const roles = useOrganizationRoles();
  // The bulk menu offers Delete only.
  const showBulkActions = userHasPermission({
    roles,
    entity: PermissionEntity.tag,
    action: PermissionAction.delete,
  });

  return (
    <>
      <Header>
        <Button
          to="new"
          role="link"
          aria-label={`new tag`}
          data-test-id="createNewTag"
        >
          New tag
        </Button>
      </Header>
      <ListContentWrapper>
        <Filters
          slots={{
            "right-of-search": (
              <>
                <TagUseForFilter />
                <SortBy
                  sortingOptions={NAMED_LIST_SORTING_OPTIONS}
                  defaultSortingBy="name"
                  defaultSortingDirection={NAMED_LIST_SORTING_DIRECTIONS}
                />
              </>
            ),
          }}
        />
        <Outlet />
        <List
          bulkActions={showBulkActions ? <BulkActionsDropdown /> : undefined}
          customEmptyStateContent={{
            title: "No tags yet",
            text: "Tags let you label assets with flexible keywords. Create tags to add custom metadata to your inventory.",
            newButtonRoute: "/tags/new",
            newButtonContent: "Create your first tag",
          }}
          ItemComponent={TagItem}
          headerChildren={
            <>
              <Th>Description</Th>
              <Th>Use for</Th>
              <Th>Assets</Th>
              <Th>Bookings</Th>
              <Th>Actions</Th>
            </>
          }
        />
      </ListContentWrapper>
    </>
  );
}

const TagItem = ({
  item,
}: {
  item: Pick<Tag, "id" | "description" | "name" | "useFor" | "color"> & {
    _count: { assets: number; bookings: number };
  };
}) => (
  <>
    <Td className="w-1/4 text-left" title={`Tag: ${item.name}`}>
      <TagBadge color={item.color ?? undefined} withDot={false}>
        {item.name}
      </TagBadge>
    </Td>
    <Td className="max-w-62 md:w-3/4">
      {item.description ? (
        <LineBreakText
          className="md:w-3/4"
          text={item.description}
          numberOfLines={3}
          charactersPerLine={60}
        />
      ) : null}
    </Td>
    <Td>
      <div className="flex min-w-32 items-center gap-2">
        {item.useFor && item.useFor.length > 0 ? (
          item.useFor.map((useFor) => (
            <GrayBadge key={useFor}>{formatEnum(useFor)}</GrayBadge>
          ))
        ) : (
          <GrayBadge>All</GrayBadge>
        )}
      </div>
    </Td>
    <Td>
      <CountLink
        count={item._count.assets}
        to={buildAssetsFilterHref({ tag: item.id })}
        label={`View the assets tagged ${item.name}`}
      />
    </Td>
    <Td>
      <CountLink
        count={item._count.bookings}
        to={buildBookingsFilterHref({ tag: item.id })}
        label={`View the bookings tagged ${item.name}`}
      />
    </Td>
    <Td className="text-left">
      <TagQuickActions tag={item} />
    </Td>
  </>
);
