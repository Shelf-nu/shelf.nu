/**
 * Asset Id Filter
 *
 * The asset index's `id` filter: `?id=matchesAny:<id>,<id>` narrows the index
 * to the named assets. Advanced mode reads it as the `id` column filter; simple
 * mode reads it through {@link parseAssetIdFilter}. Any page that links to "these
 * assets, in the asset index" builds its link with {@link buildAssetIdFilterHref},
 * so both modes read the same URL.
 *
 * The link names exact assets, so it asks for every archive state
 * (`archived=all`): an archived asset the linking page shows is listed too. The
 * index reads `archived` only for members who may view archived assets, so the
 * link never widens what a role sees.
 *
 * Dependency-free: the link is built in the browser and the filter is read on
 * the server.
 *
 * @see {@link file://./list-where.server.ts} `resolveAssetListFilters` (simple mode)
 * @see {@link file://./query.server.ts} `addStringFilter` (advanced mode)
 * @see {@link file://./../../components/audit/view-in-asset-index-button.tsx}
 */
import { splitFilterParam } from "./filter-param";

/**
 * Most assets one id filter may name. The ids travel in the URL, so the cap
 * keeps a link far below the length a browser or proxy refuses. The simple
 * index also refuses a longer list on the server (`readAssetIdFilter` in
 * `list-where.server.ts`): each id is one bound query parameter. The advanced
 * index reads `id` as an ordinary column filter and applies no cap of its own.
 */
export const MAX_ASSET_ID_FILTER_IDS = 100;

/** Operators the simple index reads on `id`: both name whole ids. */
const ID_FILTER_OPERATORS = new Set(["is", "matchesAny"]);

/**
 * Builds the asset index URL that lists exactly the given assets, archived
 * ones included.
 *
 * @param assetIds - The assets to list; callers keep it within
 *   {@link MAX_ASSET_ID_FILTER_IDS}
 * @returns The index href, e.g. `/assets?id=matchesAny%3Aa%2Cb&archived=all`
 */
export function buildAssetIdFilterHref(assetIds: string[]): string {
  const params = new URLSearchParams({
    id: `matchesAny:${assetIds.join(",")}`,
    archived: "all",
  });
  return `/assets?${params.toString()}`;
}

/**
 * Reads the `id` filter of an asset index URL for the simple index.
 *
 * @param searchParams - The index URL's params
 * @returns The asset ids the list is narrowed to, or `null` when the URL
 *   carries no id filter the simple index reads. An id filter that names no id
 *   (`id=matchesAny:`) returns `[]`, which matches nothing: a filter the reader
 *   applied never widens to the whole list. Each id appears once. The list is
 *   not capped here: the server reader refuses one over
 *   {@link MAX_ASSET_ID_FILTER_IDS}.
 */
export function parseAssetIdFilter(
  searchParams: URLSearchParams
): string[] | null {
  const raw = searchParams.get("id");
  if (raw === null) return null;

  const [operator, value] = splitFilterParam(raw);
  if (value === undefined || !ID_FILTER_OPERATORS.has(operator)) return null;

  return [
    ...new Set(
      value
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
    ),
  ];
}

/** What a "view these assets in the index" control shows. */
export type AssetIdFilterLink =
  | {
      kind: "link";
      href: string;
      /** How many assets the link carries. */
      count: number;
      /** Whether the link is narrowed to a selection. */
      selectionOnly: boolean;
    }
  | { kind: "disabled"; reason: string };

/**
 * Decides where a "view in asset index" control on a list of assets points.
 *
 * A selection narrows the link to the selected rows; with nothing selected it
 * carries every listed asset.
 *
 * @param args.listedIds - Every asset the list shows
 * @param args.selectedIds - The rows the reader ticked; ids the list does not
 *   show are ignored
 * @returns The link, or why it is unavailable (no assets, or more than
 *   {@link MAX_ASSET_ID_FILTER_IDS})
 */
export function resolveAssetIdFilterLink({
  listedIds,
  selectedIds,
}: {
  listedIds: string[];
  selectedIds: string[];
}): AssetIdFilterLink {
  const listed = new Set(listedIds);
  const selected = [...new Set(selectedIds)].filter((id) => listed.has(id));
  const ids = selected.length > 0 ? selected : [...listed];

  if (ids.length === 0) {
    return { kind: "disabled", reason: "There are no assets to view." };
  }

  if (ids.length > MAX_ASSET_ID_FILTER_IDS) {
    return {
      kind: "disabled",
      reason:
        selected.length > 0
          ? `You selected ${ids.length} assets. Select ${MAX_ASSET_ID_FILTER_IDS} or fewer to view them in the asset index.`
          : `This list has ${ids.length} assets. Filter it or select ${MAX_ASSET_ID_FILTER_IDS} or fewer to view them in the asset index.`,
    };
  }

  return {
    kind: "link",
    href: buildAssetIdFilterHref(ids),
    count: ids.length,
    selectionOnly: selected.length > 0,
  };
}
