/**
 * Availability Select
 *
 * The booking pickers' "All assets / Hide unavailable" filter, kept in the
 * `hideUnavailable` search param.
 *
 * "Hide unavailable" leaves out what another booking or custody holds and what
 * is not bookable. Being out of service is not one of its reasons: an
 * out-of-service asset (or a kit holding one) that is otherwise free stays
 * listed, marked and not selectable, so the reader sees why it cannot be
 * added. The option says so under its name.
 *
 * @see {@link file://./../../modules/asset/list-where.server.ts} the asset filter
 * @see {@link file://./../../routes/api+/mobile+/bookings.available-assets.ts}
 *   the phone picker, which keeps them the same way
 */
import { useMemo } from "react";
import { useSearchParams } from "~/hooks/search-params";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../forms/select";

/**
 * The sentence under "Hide unavailable" naming what stays listed.
 *
 * @param label - What the picker lists: "assets" or "kits"
 */
export function hideUnavailableNote(label: string) {
  return label === "kits"
    ? "Kits with an out-of-service asset stay listed if they are otherwise free, so you can see why they can't be added."
    : "Out-of-service assets stay listed if they are otherwise free, so you can see why they can't be added.";
}

/**
 * The filter control.
 *
 * @param label - What the picker lists, as "All {label}" names it
 */
export function AvailabilitySelect({ label = "assets" }: { label?: string }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const hideUnavailable = searchParams.get("hideUnavailable");

  /**
   * Logic:
   * 1. If no param is present, show all
   * 2. If hideUnavailable is present check if it's true or false
   */
  const defaultValue = useMemo(() => {
    if (!hideUnavailable) return "show";
    return hideUnavailable === "true" ? "hide" : "show";
  }, [hideUnavailable]);

  function handleSelectChange(value: string) {
    setSearchParams((prev) => {
      prev.set("hideUnavailable", value === "show" ? "false" : "true");
      return prev;
    });
  }

  return (
    <Select
      name="hideUnavailable"
      defaultValue={defaultValue}
      onValueChange={handleSelectChange}
    >
      <SelectTrigger
        className="text-left text-base text-gray-500 md:mt-0 md:max-w-fit"
        aria-label="Select availability"
      >
        <SelectValue placeholder="Select availability" />
      </SelectTrigger>

      {/* Capped so the note wraps: on one line it runs off a phone's screen. */}
      <SelectContent
        className="w-full min-w-[250px] max-w-[min(320px,var(--radix-select-content-available-width))] p-0"
        position="popper"
        align="end"
        sideOffset={4}
      >
        <div className="max-h-[320px] overflow-auto">
          <SelectItem
            value={"show"}
            key={"show"}
            className="rounded-none border-b border-gray-200 px-6 py-4 pr-[5px]"
          >
            <span className="mr-4 block lowercase text-gray-700 first-letter:uppercase">
              All {label}
            </span>
          </SelectItem>
          <SelectItem
            value={"hide"}
            key={"hide"}
            description={
              <span className="mr-4 block">{hideUnavailableNote(label)}</span>
            }
            className="rounded-none border-b border-gray-200 px-6 py-4 pr-[5px]"
          >
            <span className="mr-4 block text-gray-700">Hide unavailable</span>
          </SelectItem>
        </div>
      </SelectContent>
    </Select>
  );
}
