/**
 * A Prisma client fake that records every call and answers reads from a
 * function the test supplies.
 *
 * Every delegate (`db.asset`, `tx.kitCustody`, ...) is a proxy, so a service
 * can read or write any model without the test listing it first. Reads go to
 * `state.read`; writes are recorded and answered by `state.write`, or with an
 * empty result. The raw queries (`$queryRaw` and friends) are recorded too, so
 * a test can say in what order a row lock and a guard's read ran, and one
 * that writes rows counts as a write; they answer from `state.raw`, or with
 * no rows. A
 * transaction runs its callback against the same client, between a `begin`
 * and a `commit` call of the model `$transaction`, or a `rollback` when the
 * callback throws (see {@link transactionCommitAfter}).
 *
 * Use it under `vi.mock("~/database/db.server", ...)` with a hoisted state:
 *
 *     const fake = vi.hoisted(() => ({ log: [], read: () => null }));
 *     vi.mock("~/database/db.server", async () => {
 *       const { createRecordingDb } = await import("@helpers/recording-db");
 *       return { db: createRecordingDb(fake) };
 *     });
 *
 * @see {@link file://./../routes-tests/out-of-service-custody-starts.test.ts}
 */

/**
 * One call the fake received, in order. Raw queries use the model `$raw`; an
 * interactive transaction logs `$transaction` `begin` and `commit` (or
 * `rollback`) around the calls its callback made.
 */
export type DbCall = {
  model: string;
  method: string;
  args: unknown;
  /** A raw query's interpolated values, in order (see {@link rawValues}). */
  values?: unknown[];
  /**
   * The transaction whose client made the call, for a fake that hands each
   * transaction callback a client of its own (`createRecordingDb`'s `txId`).
   * Absent on a call through the root client, even while a transaction is
   * open: that call runs on another connection.
   */
  txId?: number;
};

/** What the fake reads from and records into. Mutate it between tests. */
export type RecordingDbState = {
  log: DbCall[];
  /** Answers a read, such as `read("asset", "findMany", { where })`. */
  read: (model: string, method: string, args: unknown) => unknown;
  /** Answers a write; without it, see {@link emptyWriteResult}. */
  write?: (model: string, method: string, args: unknown) => unknown;
  /**
   * Answers a raw query by its method and first argument (see
   * {@link rawText}); without it a raw query answers no rows.
   */
  raw?: (method: string, query: unknown) => unknown;
};

const WRITE_METHODS = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
  "delete",
  "deleteMany",
]);

/**
 * What a write answers when the state has no `write`: no rows for the
 * `AndReturn` writes, a zero count for the other `Many` writes, an empty row
 * otherwise.
 */
function emptyWriteResult(method: string): unknown {
  if (method.endsWith("AndReturn")) return [];
  if (method.endsWith("Many")) return { count: 0 };
  return {};
}

const RAW_METHODS = new Set([
  "$queryRaw",
  "$executeRaw",
  "$queryRawUnsafe",
  "$executeRawUnsafe",
]);

/**
 * Builds the fake client.
 *
 * @param state - The log and the answers, shared with the test
 * @param txId - Tags every call this client logs with a transaction's id
 *   (`DbCall.txId`), for a fake that builds one client per transaction;
 *   leave out for the root client
 * @returns An object to hand out as `db`
 */
export function createRecordingDb(
  state: RecordingDbState,
  txId?: number
): object {
  const tag = txId === undefined ? {} : { txId };
  const delegate = (model: string) =>
    new Proxy(
      {},
      {
        get: (_target, method) => {
          if (typeof method !== "string") return undefined;
          return (args?: unknown) => {
            state.log.push({ model, method, args, ...tag });
            if (WRITE_METHODS.has(method)) {
              return Promise.resolve(
                state.write
                  ? state.write(model, method, args)
                  : emptyWriteResult(method)
              );
            }
            try {
              return Promise.resolve(state.read(model, method, args));
            } catch (error) {
              return Promise.reject(error);
            }
          };
        },
      }
    );

  const client: object = new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === "$transaction") {
          return async (arg: unknown) => {
            if (typeof arg !== "function") return Promise.all(arg as unknown[]);
            state.log.push({
              model: "$transaction",
              method: "begin",
              args: null,
            });
            let result: unknown;
            try {
              result = await (arg as (tx: unknown) => unknown)(client);
            } catch (error) {
              state.log.push({
                model: "$transaction",
                method: "rollback",
                args: null,
              });
              throw error;
            }
            state.log.push({
              model: "$transaction",
              method: "commit",
              args: null,
            });
            return result;
          };
        }
        if (typeof prop === "string" && RAW_METHODS.has(prop)) {
          return (query: unknown, ...values: unknown[]) => {
            state.log.push({
              model: "$raw",
              method: prop,
              args: query,
              values,
              ...tag,
            });
            return Promise.resolve(state.raw ? state.raw(prop, query) : []);
          };
        }
        // Not a promise: awaiting the client must not call it.
        if (prop === "then" || typeof prop !== "string") return undefined;
        return delegate(prop);
      },
    }
  );
  return client;
}

/**
 * Whether a recorded raw query writes rows: its SQL names `INSERT`, `UPDATE`
 * or `DELETE`, other than the row lock clause `FOR [NO KEY] UPDATE`.
 *
 * @param call - A `$raw` call from the fake's log
 */
function isRawWrite(call: DbCall): boolean {
  const sql = rawText(call.args).replace(
    /\bFOR\s+(NO\s+KEY\s+)?UPDATE\b/gi,
    ""
  );
  return /\b(INSERT|UPDATE|DELETE)\b/i.test(sql);
}

/**
 * The writes in `log`: model writes, and raw queries that write rows (see
 * {@link isRawWrite}).
 *
 * @param log - The fake's call log
 * @param allowedModels - Models whose writes are expected and left out; a raw
 * write is never left out
 */
export function writesIn(log: DbCall[], allowedModels: string[] = []) {
  return log.filter((call) =>
    call.model === "$raw"
      ? isRawWrite(call)
      : !allowedModels.includes(call.model) && WRITE_METHODS.has(call.method)
  );
}

/** Whether `call` is the fake's `$transaction` marker `method`. */
function isMarker(call: DbCall, method: "begin" | "commit" | "rollback") {
  return call.model === "$transaction" && call.method === method;
}

/** Whether `call` closes a transaction, committed or not. */
function closes(call: DbCall) {
  return isMarker(call, "commit") || isMarker(call, "rollback");
}

/**
 * The transaction the call at `index` ran in: the index of the `begin` of the
 * innermost transaction still open there, or -1 outside any transaction. Two
 * calls ran in the same transaction when both give the same index; a
 * `$transaction` opened inside another's callback is a transaction of its
 * own.
 *
 * @param log - The fake's call log
 * @param index - A call's position in `log`
 */
export function transactionOpenAt(log: DbCall[], index: number): number {
  const open: number[] = [];
  log.slice(0, index).forEach((call, i) => {
    if (isMarker(call, "begin")) open.push(i);
    if (closes(call)) open.pop();
  });
  return open.at(-1) ?? -1;
}

/**
 * Where the call at `index` is committed: the index of the `commit` that
 * closes the outermost transaction it ran in, or `index` itself when it ran
 * outside any transaction. A call in a transaction closed by a `rollback`, or
 * not closed at all, never committed: -1.
 *
 * @param log - The fake's call log
 * @param index - A call's position in `log`
 */
export function transactionCommitAfter(log: DbCall[], index: number): number {
  let depth = 0;
  for (const call of log.slice(0, index)) {
    if (isMarker(call, "begin")) depth += 1;
    if (closes(call)) depth -= 1;
  }
  if (depth === 0) return index;
  for (let i = index + 1; i < log.length; i += 1) {
    if (isMarker(log[i], "begin")) depth += 1;
    if (closes(log[i])) depth -= 1;
    if (depth === 0) return isMarker(log[i], "commit") ? i : -1;
  }
  return -1;
}

/**
 * The SQL text of a recorded raw query: a tagged template's strings, a
 * `Prisma.sql` object's `sql`, or the string an `Unsafe` method received.
 *
 * @param query - The first argument the raw method received
 */
export function rawText(query: unknown): string {
  if (typeof query === "string") return query;
  if (Array.isArray(query)) return query.join("?");
  if (query && typeof query === "object" && "sql" in query) {
    return String((query as { sql: unknown }).sql);
  }
  return "";
}

/** Whether `value` is a `Prisma.sql` object or a `Prisma.join` list. */
function isSqlFragment(
  value: unknown
): value is { strings: unknown; values: unknown } {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    "strings" in (value as object) &&
    "values" in (value as object)
  );
}

/**
 * The values a recorded raw query was given, flattened: a tagged template's
 * values or a `Prisma.sql` object's. An array value (`= ANY(${ids})`) and a
 * `Prisma.join(ids)` list give their items.
 *
 * @param call - A `$raw` call from the fake's log
 */
export function rawValues(call: DbCall): unknown[] {
  const flatten = (value: unknown): unknown[] => {
    if (Array.isArray(value)) return value.flatMap(flatten);
    if (isSqlFragment(value)) return flatten(value.values);
    return [value];
  };
  const query = isSqlFragment(call.args) ? [call.args] : [];
  return flatten([...query, ...(call.values ?? [])]);
}

/**
 * The ids an `id` (or `assetId`, `kitId`) filter names: a plain id or
 * `{ in: [...] }`. `undefined` when the filter names none.
 *
 * @param filter - The filter value from a `where`
 */
export function idsOf(filter: unknown): string[] | undefined {
  if (typeof filter === "string") return [filter];
  if (filter && typeof filter === "object" && "in" in filter) {
    return (filter as { in: string[] }).in;
  }
  return undefined;
}
