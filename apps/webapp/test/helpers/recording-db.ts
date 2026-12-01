/**
 * A Prisma client fake that records every call and answers reads from a
 * function the test supplies.
 *
 * Every delegate (`db.asset`, `tx.kitCustody`, ...) is a proxy, so a service
 * can read or write any model without the test listing it first. Reads go to
 * `state.read`; writes are recorded and answered by `state.write`, or with an
 * empty result. The raw queries (`$queryRaw` and friends) are recorded too, so
 * a test can say in what order a row lock and a guard's read ran. A
 * transaction runs its callback against the same client.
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

/** One call the fake received, in order. Raw queries use the model `$raw`. */
export type DbCall = { model: string; method: string; args: unknown };

/** What the fake reads from and records into. Mutate it between tests. */
export type RecordingDbState = {
  log: DbCall[];
  /** Answers a read, such as `read("asset", "findMany", { where })`. */
  read: (model: string, method: string, args: unknown) => unknown;
  /** Answers a write; without it a write answers `{ count: 0 }` or `{}`. */
  write?: (model: string, method: string, args: unknown) => unknown;
};

const WRITE_METHODS = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "upsert",
  "delete",
  "deleteMany",
]);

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
 * @returns An object to hand out as `db`
 */
export function createRecordingDb(state: RecordingDbState): object {
  const delegate = (model: string) =>
    new Proxy(
      {},
      {
        get: (_target, method) => {
          if (typeof method !== "string") return undefined;
          return (args?: unknown) => {
            state.log.push({ model, method, args });
            if (WRITE_METHODS.has(method)) {
              return Promise.resolve(
                state.write
                  ? state.write(model, method, args)
                  : method.endsWith("Many")
                  ? { count: 0 }
                  : {}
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
          return (arg: unknown) =>
            typeof arg === "function"
              ? (arg as (tx: unknown) => unknown)(client)
              : Promise.all(arg as unknown[]);
        }
        if (typeof prop === "string" && RAW_METHODS.has(prop)) {
          return (query: unknown) => {
            state.log.push({ model: "$raw", method: prop, args: query });
            return Promise.resolve([]);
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
 * The writes in `log`, raw queries excluded.
 *
 * @param log - The fake's call log
 * @param allowedModels - Models whose writes are expected and left out
 */
export function writesIn(log: DbCall[], allowedModels: string[] = []) {
  return log.filter(
    (call) =>
      call.model !== "$raw" &&
      !allowedModels.includes(call.model) &&
      WRITE_METHODS.has(call.method)
  );
}

/**
 * The SQL text of a recorded raw query: a tagged template's strings, or a
 * `Prisma.sql` object's `sql`.
 *
 * @param query - The first argument the raw method received
 */
export function rawText(query: unknown): string {
  if (Array.isArray(query)) return query.join("?");
  if (query && typeof query === "object" && "sql" in query) {
    return String((query as { sql: unknown }).sql);
  }
  return "";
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
