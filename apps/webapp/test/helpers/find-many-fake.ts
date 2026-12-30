/**
 * In-memory stand-in for Prisma's `findMany` and `count`, for tests about the
 * ORDER and the PAGE a list returns.
 *
 * It honours `where`, `orderBy`, `skip`, `take` and `select`, so a test states
 * its rows and asserts what comes back instead of how it was queried. Strings
 * order by code point, as Postgres does under the `C.UTF-8` collation: a list
 * that leaves name order to the database comes back with every capital first.
 * Without an `orderBy`, rows come back as the test wrote them.
 */

type Row = Record<string, unknown>;

/** The query arguments the fake understands. */
type FindManyArgs = {
  where?: Row;
  orderBy?: Record<string, unknown> | Record<string, unknown>[];
  skip?: number;
  take?: number;
  select?: Record<string, unknown>;
};

const isObject = (value: unknown): value is Row =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Date);

/** Every filter operator the lists use; an unknown one fails the test. */
const OPERATORS: Record<
  string,
  (value: unknown, operand: unknown, filter: Row) => boolean
> = {
  equals: (value, operand) => value === operand,
  not: (value, operand) => value !== operand,
  in: (value, operand) => (operand as unknown[]).includes(value),
  notIn: (value, operand) => !(operand as unknown[]).includes(value),
  contains: (value, operand, filter) =>
    filter.mode === "insensitive"
      ? String(value).toLowerCase().includes(String(operand).toLowerCase())
      : String(value).includes(String(operand)),
  mode: () => true,
  has: (value, operand) => (value as unknown[]).includes(operand),
  isEmpty: (value, operand) =>
    ((value as unknown[]).length === 0) === (operand as boolean),
  some: (value, operand) =>
    (value as Row[]).some((related) => matches(related, operand as Row)),
  none: (value, operand) =>
    !(value as Row[]).some((related) => matches(related, operand as Row)),
};

/** Whether a row passes a Prisma `where`. */
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, filter]) => {
    if (filter === undefined) return true;
    if (key === "OR") {
      return (filter as Row[]).some((branch) => matches(row, branch));
    }
    if (key === "AND") {
      return (filter as Row[]).every((branch) => matches(row, branch));
    }
    if (!isObject(filter)) return row[key] === filter;

    return Object.entries(filter).every(([operator, operand]) => {
      const apply = OPERATORS[operator];
      if (!apply) throw new Error(`findManyFake: no operator "${operator}"`);
      return apply(row[key], operand, filter);
    });
  });
}

/** Ascending order of two column values, strings by code point. */
function compareValues(a: unknown, b: unknown): number {
  const [left, right] = [a, b] as [string, string];
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Builds the implementation for a mocked `findMany`.
 *
 * @param rows - The table, in the order an unsorted read returns it
 */
export function findManyFake<TRow extends object>(rows: readonly TRow[]) {
  return ({ where, orderBy, skip = 0, take, select }: FindManyArgs = {}) => {
    const order = [orderBy ?? []].flat();
    const found = (rows as readonly Row[])
      .filter((row) => matches(row, where))
      .sort((a, b) => {
        for (const [column, direction] of order.flatMap(Object.entries)) {
          const result = compareValues(a[column], b[column]);
          if (result !== 0) return direction === "desc" ? -result : result;
        }
        return 0;
      })
      .slice(skip, take === undefined ? undefined : skip + take);

    return Promise.resolve(
      select
        ? found.map((row) =>
            Object.fromEntries(
              Object.keys(select).map((column) => [column, row[column]])
            )
          )
        : found
    );
  };
}

/**
 * Builds the implementation for a mocked `count`.
 *
 * @param rows - The same table given to {@link findManyFake}
 */
export function countFake<TRow extends object>(rows: readonly TRow[]) {
  return ({ where }: Pick<FindManyArgs, "where"> = {}) =>
    Promise.resolve(
      (rows as readonly Row[]).filter((row) => matches(row, where)).length
    );
}
