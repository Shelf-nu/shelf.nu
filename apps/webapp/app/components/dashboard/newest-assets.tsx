import type { Asset, Category } from "@prisma/client";
import { useLoaderData } from "react-router";
import type { loader } from "~/routes/_layout+/home";
import { ClickableTr } from "./clickable-tr";
import { DashboardEmptyState } from "./empty-state";
import { AssetImage } from "../assets/asset-image/component";
import {
  AssetStatusBadge,
  outOfServiceFieldsOf,
} from "../assets/asset-status-badge";
import { CategoryBadge } from "../assets/category-badge";
import { Button } from "../shared/button";

import { Td, Table, Tr } from "../table";

/**
 * Stable keys for empty placeholder rows rendered when there are fewer than 5
 * newest assets. Used instead of array index to satisfy React's stable-key rule.
 */
const PLACEHOLDER_ROW_KEYS = [
  "placeholder-0",
  "placeholder-1",
  "placeholder-2",
  "placeholder-3",
  "placeholder-4",
] as const;

export default function NewestAssets() {
  const { newAssets } = useLoaderData<typeof loader>();
  return (
    <div className="flex h-full flex-col rounded border border-gray-200 bg-white">
      <div className="flex items-center justify-between border-b px-4 py-3 md:px-6">
        <span className="text-[14px] font-semibold text-gray-900">
          Newest assets
        </span>
        <div className="flex items-center gap-2">
          <Button
            to="/assets"
            variant="block-link-gray"
            className="!mt-0 text-xs"
          >
            View all
          </Button>
        </div>
      </div>
      {newAssets.length > 0 ? (
        <Table className="flex-1">
          <tbody>
            {newAssets.map((asset) => (
              <ClickableTr key={asset.id} to={`/assets/${asset.id}`}>
                <Row
                  item={{
                    ...asset,
                    category: asset?.category
                      ? {
                          id: asset.category.id,
                          name: asset.category?.name || "Uncategorized",
                          color: asset.category?.color || "#575757",
                        }
                      : null,
                    mainImageExpiration: asset.mainImageExpiration
                      ? new Date(asset.mainImageExpiration)
                      : null,
                    createdAt: new Date(asset.createdAt), // Convert createdAt to Date object
                    updatedAt: new Date(asset.updatedAt), // Convert updatedAt to Date object
                  }}
                />
              </ClickableTr>
            ))}
            {newAssets.length < 5 &&
              PLACEHOLDER_ROW_KEYS.slice(0, 5 - newAssets.length).map(
                (placeholderKey) => (
                  <Tr key={placeholderKey} className="h-[72px]">
                    {""}
                  </Tr>
                )
              )}
          </tbody>
        </Table>
      ) : (
        <div className="flex flex-1 items-center justify-center p-4">
          <DashboardEmptyState
            text="No assets yet"
            subText="Create your first asset to start building your inventory."
            ctaTo="/assets/new"
            ctaText="Create an asset"
          />
        </div>
      )}
    </div>
  );
}

const Row = ({
  item,
}: {
  item: Asset & {
    category: Pick<Category, "id" | "name" | "color"> | null;
    /**
     * Cover image of the asset's model, rendered when the asset has no image
     * of its own. See `~/modules/asset/image-resolution`.
     *
     * Required and nullable, which is what keeps the two cases apart: `null`
     * says "this asset has no model" and is a real answer, while an absent key
     * says the loader did not select the relation. Making it optional collapses
     * that distinction, and so does `?? null` at the call site — both render
     * every inheriting asset as the placeholder without anything failing.
     */
    assetModel: { image: string | null; thumbnailImage: string | null } | null;
  };
}) => {
  const { category } = item;
  return (
    <>
      {/* Item */}
      <Td className="w-full whitespace-normal p-0 md:p-0">
        <div className="flex justify-between gap-3 px-4 py-3 md:justify-normal md:px-6">
          <div className="flex items-center gap-3">
            <div className="flex size-14 shrink-0 items-center justify-center">
              <AssetImage
                asset={{
                  id: item.id,
                  mainImage: item.mainImage,
                  thumbnailImage: item.thumbnailImage,
                  mainImageExpiration: item.mainImageExpiration,
                  assetModel: item.assetModel,
                }}
                alt={`Image of ${item.title}`}
                className="size-full rounded-[4px] border object-cover"
                withPreview
              />
            </div>
            <div className="min-w-0">
              <span className="word-break mb-1 block">
                <Button
                  to={`/assets/${item.id}`}
                  variant="link"
                  className="text-left font-medium text-gray-900 hover:text-gray-700"
                  target={"_blank"}
                  onlyNewTabIconOnHover={true}
                >
                  {item.title}
                </Button>
              </span>
              <div>
                <AssetStatusBadge
                  id={item.id}
                  status={item.status}
                  availableToBook={item.availableToBook}
                  asset={item}
                  isArchived={!!item.archivedAt}
                  outOfService={outOfServiceFieldsOf(item)}
                />
              </div>
            </div>
          </div>
        </div>
      </Td>

      {/* Category — hidden on small screens to prevent overflow */}
      <Td className="hidden lg:table-cell">
        <CategoryBadge category={category} linkToAssets />
      </Td>
    </>
  );
};
