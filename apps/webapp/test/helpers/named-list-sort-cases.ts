/**
 * The sort contract shared by the tags, categories and custom fields lists:
 * one table of rows, and the names each requested sort returns.
 *
 * The rows are written out of order for every sort, and a list that leaves
 * name order to the database fails here (see `findManyFake`).
 */

/** The organization every row belongs to. */
export const NAMED_LIST_ORG = "org-1";

const day = (n: number) => new Date(Date.UTC(2026, 0, n));

/** Five rows whose name, creation and update orders all differ. */
export const NAMED_LIST_ROWS = [
  { id: "r1", name: "ZZ Zone 10", createdAt: day(3), updatedAt: day(1) },
  { id: "r2", name: "ZZ Étagère", createdAt: day(1), updatedAt: day(4) },
  { id: "r3", name: "zz easel", createdAt: day(5), updatedAt: day(2) },
  { id: "r4", name: "ZZ Filter", createdAt: day(2), updatedAt: day(5) },
  { id: "r5", name: "ZZ Zone 2", createdAt: day(4), updatedAt: day(3) },
].map((row) => ({ ...row, organizationId: NAMED_LIST_ORG }));

const A_TO_Z = [
  "zz easel",
  "ZZ Étagère",
  "ZZ Filter",
  "ZZ Zone 2",
  "ZZ Zone 10",
];
const Z_TO_A = [
  "ZZ Zone 10",
  "ZZ Zone 2",
  "ZZ Filter",
  "ZZ Étagère",
  "zz easel",
];
const LAST_CREATED_FIRST = [
  "zz easel",
  "ZZ Zone 2",
  "ZZ Zone 10",
  "ZZ Filter",
  "ZZ Étagère",
];
const FIRST_CREATED_FIRST = [
  "ZZ Étagère",
  "ZZ Filter",
  "ZZ Zone 10",
  "ZZ Zone 2",
  "zz easel",
];
const LAST_UPDATED_FIRST = [
  "ZZ Filter",
  "ZZ Étagère",
  "ZZ Zone 2",
  "zz easel",
  "ZZ Zone 10",
];
const FIRST_UPDATED_FIRST = [
  "ZZ Zone 10",
  "zz easel",
  "ZZ Zone 2",
  "ZZ Étagère",
  "ZZ Filter",
];

/** What the URL asks for, and the names the list returns. */
export const NAMED_LIST_SORT_CASES: {
  orderBy: string | null;
  orderDirection: string | null;
  expected: string[];
}[] = [
  { orderBy: null, orderDirection: null, expected: A_TO_Z },
  { orderBy: "name", orderDirection: "asc", expected: A_TO_Z },
  { orderBy: "name", orderDirection: "desc", expected: Z_TO_A },
  { orderBy: "createdAt", orderDirection: null, expected: LAST_CREATED_FIRST },
  {
    orderBy: "createdAt",
    orderDirection: "desc",
    expected: LAST_CREATED_FIRST,
  },
  {
    orderBy: "createdAt",
    orderDirection: "asc",
    expected: FIRST_CREATED_FIRST,
  },
  { orderBy: "updatedAt", orderDirection: null, expected: LAST_UPDATED_FIRST },
  {
    orderBy: "updatedAt",
    orderDirection: "desc",
    expected: LAST_UPDATED_FIRST,
  },
  {
    orderBy: "updatedAt",
    orderDirection: "asc",
    expected: FIRST_UPDATED_FIRST,
  },
  // A column the list does not offer sorts by name.
  { orderBy: "organizationId", orderDirection: null, expected: A_TO_Z },
  { orderBy: "organizationId", orderDirection: "desc", expected: Z_TO_A },
  // An invalid direction becomes the column's own.
  { orderBy: "name", orderDirection: "sideways", expected: A_TO_Z },
  {
    orderBy: "updatedAt",
    orderDirection: "sideways",
    expected: LAST_UPDATED_FIRST,
  },
];

/** Five rows that tie on every sort column, so only `id` orders them. */
export const TIED_LIST_ROWS = ["d", "b", "e", "a", "c"].map((id) => ({
  id,
  name: "ZZ Same",
  createdAt: day(1),
  updatedAt: day(1),
  organizationId: NAMED_LIST_ORG,
}));
