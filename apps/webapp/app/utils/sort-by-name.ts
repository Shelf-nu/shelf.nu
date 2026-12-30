/**
 * Name order for tags, categories and custom fields.
 *
 * Every list and picker of these orders names through this module, never
 * through a database `orderBy`: the order Postgres gives depends on the
 * collation of the database, and under `C.UTF-8` it is byte order (capitals
 * before every lowercase letter, accents last, "Zone 10" before "Zone 2").
 *
 * Client-safe: no server imports.
 */
import type { SortingDirection } from "~/components/list/filters/sort-by";

/** The fields name order reads from a row. */
export type NamedRow = { id: string; name: string };

/** The locale is fixed so the server and every browser agree on the order. */
const collator = new Intl.Collator("en", { numeric: true });

/**
 * Builds the comparison behind every sort here: `compareFirst` when given,
 * then the name in `direction`, then `id` ascending so equal names keep one
 * order between requests.
 */
function nameComparator<T extends NamedRow>(
  direction: SortingDirection,
  compareFirst?: (a: T, b: T) => number
) {
  const sign = direction === "desc" ? -1 : 1;
  return (a: T, b: T) =>
    (compareFirst?.(a, b) ?? 0) ||
    sign * collator.compare(a.name, b.name) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * Compares two rows A to Z by name, capitals and lowercase together and digits
 * as numbers; equal names fall back to `id`. For rows that hold the named record
 * in a property, e.g. `(a, b) => compareByName(a.customField, b.customField)`.
 *
 * @returns A negative, zero or positive number, as `Array.sort` expects
 */
export const compareByName: (a: NamedRow, b: NamedRow) => number =
  nameComparator("asc");

/**
 * Sorts rows by name.
 *
 * @param rows - The rows to sort; not mutated
 * @param direction - Name direction; equal names stay `id` ascending in both
 * @returns A new, sorted array
 */
export function sortByName<T extends NamedRow>(
  rows: readonly T[],
  direction: SortingDirection = "asc"
): T[] {
  return [...rows].sort(nameComparator<T>(direction));
}

/**
 * Reads one page of a list in name order.
 *
 * The order is known only once every matching name is, so this reads all the
 * names, picks the page, and loads the full rows of that page alone.
 *
 * @param args.readNames - Reads `id` and `name` of EVERY matching row
 * @param args.readRows - Reads the full rows for a page's ids. Keep the
 *   organization scope in it. Not called when the page is empty.
 * @param args.compareFirst - Compared before the name, and not reversed by
 *   `orderDirection`, e.g. to keep active rows above inactive ones
 * @param args.orderDirection - Name direction, `asc` by default
 * @param args.skip - Rows before the page
 * @param args.take - Page size; omit to read every row
 * @returns The page's rows in order. A row deleted between the two reads is
 *   left out.
 */
export async function findNameSortedPage<
  TName extends NamedRow,
  TRow extends { id: string },
>({
  readNames,
  readRows,
  compareFirst,
  orderDirection = "asc",
  skip = 0,
  take,
}: {
  readNames: () => Promise<TName[]>;
  readRows: (ids: string[]) => Promise<TRow[]>;
  compareFirst?: (a: TName, b: TName) => number;
  orderDirection?: SortingDirection;
  skip?: number;
  take?: number;
}): Promise<TRow[]> {
  const names = await readNames();
  const ids = [...names]
    .sort(nameComparator(orderDirection, compareFirst))
    .slice(skip, take === undefined ? undefined : skip + take)
    .map((row) => row.id);
  if (ids.length === 0) return [];

  const rowsById = new Map((await readRows(ids)).map((row) => [row.id, row]));
  return ids.flatMap((id) => rowsById.get(id) ?? []);
}
