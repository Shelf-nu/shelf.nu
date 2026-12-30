import type { ReactNode } from "react";
import { CaretSortIcon } from "@radix-ui/react-icons";
import {
  Popover,
  PopoverContent,
  PopoverPortal,
  PopoverTrigger,
} from "@radix-ui/react-popover";
import { useNavigation } from "react-router";

import { InfoTooltip } from "~/components/shared/info-tooltip";
import { useSearchParams } from "~/hooks/search-params";

import { isFormProcessing } from "~/utils/form";
import { resolveListSort } from "~/utils/list";
import { tw } from "~/utils/tw";

type TSort = Record<string, string>;
export type SortingOptions = keyof TSort;
export type SortingDirection = "asc" | "desc";

/** A fallback direction: one for every option, or one per option. */
export type DefaultSortingDirection<TOption extends string> =
  | SortingDirection
  | Record<TOption, SortingDirection>;

type SortByProps<T extends TSort> = {
  sortingOptions: T;
  defaultSortingBy: keyof T & string;
  /**
   * The direction used while the URL has no valid one. Pass one per option
   * when they differ (names A to Z, dates newest first), so choosing an option
   * starts in its own direction. The loader must fall back the same way.
   */
  defaultSortingDirection?: DefaultSortingDirection<keyof T & string>;
  className?: string;
  /** Optional help content shown as an info tooltip beside "Sort by:". */
  hint?: ReactNode;
};

export function SortBy<T extends Record<string, string>>({
  className,
  sortingOptions,
  defaultSortingBy,
  defaultSortingDirection = "desc",
  hint,
}: SortByProps<T>) {
  const [searchParams, setSearchParams] = useSearchParams();
  const { orderBy, orderDirection } = resolveListSort({
    orderBy: searchParams.get("orderBy"),
    orderDirection: searchParams.get("orderDirection"),
    allowed: sortingOptions,
    fallback: defaultSortingBy,
    fallbackDirection: defaultSortingDirection,
  });

  const navigation = useNavigation();
  const disabled = isFormProcessing(navigation.state);

  function updateSearchParam(
    name: "orderBy" | "orderDirection",
    value: string
  ) {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set(name, value);
      return next;
    });
  }

  return (
    <Popover>
      <PopoverTrigger
        className={tw(
          "inline-flex items-center gap-2 text-gray-500",
          className
        )}
        asChild
      >
        <button
          className="flex items-center justify-between whitespace-nowrap rounded border border-gray-300 px-[14px] py-[10px] text-[16px] text-gray-500 hover:cursor-pointer disabled:opacity-50"
          type="button"
          disabled={disabled}
        >
          <span className="truncate whitespace-nowrap text-[14px]">
            Sorted by: {sortingOptions[orderBy]}
          </span>
          <CaretSortIcon />
        </button>
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverContent
          align="end"
          className="z-[100]  flex flex-col gap-3 overflow-y-auto rounded-md border border-gray-300 bg-white p-4"
          onOpenAutoFocus={(event) => event.preventDefault()}
        >
          <div className="flex items-center gap-1.5">
            <h5>Sort by:</h5>
            {hint ? (
              <InfoTooltip
                content={hint}
                iconClassName="size-4"
                // Raise above this popover's `z-[100]` so the tooltip isn't
                // hidden behind the sort panel it opens from.
                contentClassName="z-[110]"
              />
            ) : null}
          </div>

          <div className="flex flex-col gap-2">
            <select
              className="w-full border-gray-300 text-[14px] text-gray-500"
              name="orderBy"
              disabled={disabled}
              value={orderBy}
              onChange={(event) =>
                updateSearchParam("orderBy", event.currentTarget.value)
              }
            >
              {Object.entries(sortingOptions).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>

            <select
              className="border-gray-300 text-[14px] text-gray-500"
              name="orderDirection"
              disabled={disabled}
              value={orderDirection}
              onChange={(event) =>
                updateSearchParam("orderDirection", event.currentTarget.value)
              }
            >
              <option value="asc">Ascending</option>
              <option value="desc">Descending</option>
            </select>
          </div>
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  );
}
