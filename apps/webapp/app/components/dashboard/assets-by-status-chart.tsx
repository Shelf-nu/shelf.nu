import { DonutChart } from "@tremor/react";
import { useLoaderData } from "react-router";
import { ClientOnly } from "remix-utils/client-only";
import {
  OUT_OF_SERVICE_DRILL_DOWN_TITLE,
  OUT_OF_SERVICE_STATUS_FILTER,
  type AssetStatusFilterValue,
} from "~/modules/asset/status-filter";
import type { loader } from "~/routes/_layout+/home";
import { DashboardEmptyState } from "./empty-state";
import FallbackLoading from "./fallback-loading";

import { buildAssetsFilterHref } from "../assets/assets-filter-link";
import { Badge } from "../shared/badge";
import { Button } from "../shared/button";

/**
 * The legend link's tooltip. The "Out of service" segment counts the
 * out-of-service assets nobody holds, while the filter it opens lists every
 * out-of-service asset, so its tooltip says the list can be longer.
 */
function legendLinkTitle(id: AssetStatusFilterValue, label: string): string {
  return id === OUT_OF_SERVICE_STATUS_FILTER
    ? OUT_OF_SERVICE_DRILL_DOWN_TITLE
    : `View ${label.toLowerCase()} assets`;
}

/**
 * Home "Assets by status" donut with a legend that links each segment to the
 * asset index filtered by its status. Colours come per row from the loader
 * (`buildAssetsByStatusChart`), so each segment keeps its colour.
 */
export default function AssetsByStatusChart() {
  const { assetsByStatus } = useLoaderData<typeof loader>();

  const { chartData } = assetsByStatus;
  // The legend lists the biggest segment first; sorted on a copy so the
  // donut's rows and their colours stay paired.
  const legendRows = [...chartData].sort((a, b) => b.assets - a.assets);

  return (
    <div className="flex h-full flex-col rounded border border-gray-200 bg-white">
      <div className="flex items-center justify-between border-b px-4 py-3 md:px-6">
        <span className="text-[14px] font-semibold text-gray-900">
          Assets by status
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
      <div className="flex flex-1 items-center justify-center p-6">
        {chartData?.length > 0 ? (
          <div className="flex flex-col items-center gap-4 lg:flex-row lg:justify-between">
            <ClientOnly fallback={<FallbackLoading className="size-40" />}>
              {() => (
                <DonutChart
                  className="size-[160px]"
                  data={chartData}
                  category="assets"
                  index="status"
                  colors={chartData.map((row) => row.chartColor)}
                  showAnimation={true}
                  animationDuration={400}
                />
              )}
            </ClientOnly>

            <div className="min-w-[140px]">
              <ul className="flex flex-wrap items-center lg:block">
                {legendRows.map((data) => {
                  const { id, status, assets, color } = data;
                  return (
                    <li key={status}>
                      <Button
                        to={buildAssetsFilterHref({ status: id })}
                        variant="inherit"
                        className="hover:no-underline"
                        title={legendLinkTitle(id, status)}
                      >
                        {/* `color` is a badge text colour from BADGE_COLORS,
                            a theme variable, so it is passed as the text
                            colour: only the legend dot shows it. */}
                        <Badge color={color} textColor={color} noBg>
                          <span className="text-gray-600">
                            <strong className="text-gray-900 underline">
                              {assets}
                            </strong>{" "}
                            {status}
                          </span>
                        </Badge>
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        ) : (
          <DashboardEmptyState
            text="No assets yet"
            subText="Add assets to see their status distribution here."
            ctaTo="/assets/new"
            ctaText="Create an asset"
          />
        )}
      </div>
    </div>
  );
}
