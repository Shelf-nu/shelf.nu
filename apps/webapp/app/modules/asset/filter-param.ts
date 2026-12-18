/**
 * The `operator:value` grammar of an advanced-filter URL parameter.
 *
 * Deliberately dependency-free: the same split has to happen in the browser
 * (rebuilding the filter UI from the URL), on the server (turning the URL into
 * a query), and in the validation that decides whether a parameter survives at
 * all. Three readings of one grammar is how they drift.
 *
 * @see {@link file://./filter-parsing.ts} the server/shared parser
 * @see {@link file://./utils.server.ts} `advancedFilterFormatSchema`
 * @see {@link file://./../../components/assets/assets-index/advanced-filters/helpers.ts}
 */

/**
 * Splits a filter parameter on its FIRST colon.
 *
 * Only the first colon separates the operator from the value; the rest belong
 * to the value, which is user data. Code128, DataMatrix and ExternalQR codes
 * all permit colons and a URL custom field is mostly colon, so splitting on
 * every colon and keeping the second field silently truncates the value — and
 * where the count of fields is used to validate the parameter, drops the
 * filter entirely.
 *
 * @param raw - The raw parameter value, e.g. `is:ABC:123`
 * @returns A `[operator, value]` pair. `value` is `undefined` when the
 *   parameter carries no colon at all, which is not the same as a colon with
 *   nothing after it (`""`) — callers gate on the difference.
 */
export function splitFilterParam(
  raw: string
): [operator: string, value: string | undefined] {
  const separator = raw.indexOf(":");

  return separator === -1
    ? [raw, undefined]
    : [raw.slice(0, separator), raw.slice(separator + 1)];
}

/**
 * Most values one list filter may name.
 *
 * Each value becomes its own predicate or bound parameter in the query, and
 * the whole list travels in the URL. The cap keeps both far below what a
 * database statement, a browser or a proxy refuses. Both index modes enforce
 * it on the server: the simple index for its `id` filter, the advanced index
 * for every list filter.
 */
export const MAX_FILTER_LIST_VALUES = 100;

/**
 * Most values all the filters of one request may name together, a single-value
 * filter counting as one. A URL can repeat a parameter, so a per-filter cap
 * alone bounds nothing. Set well above {@link MAX_FILTER_LIST_VALUES} so a
 * full id list still leaves room for the other filters of a real view.
 */
export const MAX_FILTER_VALUES_PER_REQUEST = 500;

/**
 * Operators whose value is a list: comma-separated in the URL, or already an
 * array once parsed (`in`). It must name every operator the query builder
 * splits, or that operator's list is unbounded.
 */
const LIST_VALUE_OPERATORS = new Set([
  "matchesAny",
  "containsAny",
  "containsAll",
  "excludeAny",
  "in",
  "inDates",
]);

/**
 * How many values a filter names.
 *
 * @param operator - The filter operator, e.g. `matchesAny`
 * @param value - The filter's parsed value
 * @param options.optionList - The filter is on an OPTION custom field, whose
 *   list arrives as a JSON array so an option's own commas survive. Only for
 *   that field type: every other list is split on commas by the query, so
 *   reading it as JSON would count one value where the query runs many.
 * @returns The number of values for a list operator, at least `1`, or `1` for
 *   an operator that takes a single value (where a comma is part of the value)
 */
export function countFilterValues(
  operator: string,
  value: unknown,
  { optionList = false }: { optionList?: boolean } = {}
): number {
  if (!LIST_VALUE_OPERATORS.has(operator)) return 1;
  // Never below one: an empty list is still a filter the query has to build,
  // so it must count toward the request total.
  if (Array.isArray(value)) return Math.max(value.length, 1);
  if (typeof value !== "string") return 1;

  if (optionList) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) return Math.max(parsed.length, 1);
    } catch {
      // Not JSON: the query falls back to a comma split, and so does this.
    }
  }

  return value.split(",").length;
}
