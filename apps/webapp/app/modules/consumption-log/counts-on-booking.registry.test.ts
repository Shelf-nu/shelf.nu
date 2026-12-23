/**
 * Every read that counts a booking's logs skips the logs of removed slices.
 *
 * Removing a slice from a booking marks its logs (`removedFromBookingAt`) and
 * the delete clears their `bookingAssetId`. A booking read that forgets
 * {@link COUNTS_ON_BOOKING} then spreads those logs over the slices still on
 * the booking, and units still out read as back. Nothing else can see that
 * mistake: the query compiles, and every mocked test still passes.
 *
 * So this scans the source. A `ConsumptionLog` query whose arguments name
 * `bookingId` or `bookingAssetId` must spread the fragment, or be listed in
 * {@link HISTORY_READS} with the reason it keeps those logs. Raw SQL over the
 * table must filter the column by hand.
 *
 * @see {@link file://./constants.ts}
 */

// @vitest-environment node

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const APP_DIR = path.resolve(__dirname, "../..");

/**
 * Booking-scoped reads that keep a removed slice's logs, by file (relative to
 * `app/`), with how many such reads the file holds.
 */
const HISTORY_READS: Record<string, { count: number; why: string }> = {
  "modules/booking/checkin-receipt.server.ts": {
    count: 1,
    why: "prints a removed slice's returns in their own section, off the rows",
  },
  "modules/booking/list-flags.server.ts": {
    count: 1,
    why: "receipt availability: a removed slice's returns print in its own section",
  },
  "routes/_layout+/bookings.$bookingId.overview.tsx": {
    count: 1,
    why: "receipt availability: a removed slice's returns print in its own section",
  },
  "modules/booking/sources/repository.server.ts": {
    count: 2,
    why: "conversion shares every disposition log of a group, a removed slice's with no slice, and checks a share plan's logs exist",
  },
  "modules/consumption-log/low-stock.server.ts": {
    count: 2,
    why: "the latest stock movement: a removed slice's returns really moved stock",
  },
};

/** Every non-test TypeScript file under `app/`. */
function sourceFiles(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, found);
    else if (/\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      found.push(full);
    }
  }
  return found;
}

/** The text of each `consumptionLog.<read>(...)` call in a file. */
function logReads(source: string): string[] {
  const calls: string[] = [];
  const start =
    /consumptionLog\.(findMany|findFirst|findUnique|groupBy|aggregate|count)\(/g;
  let match: RegExpExecArray | null;
  while ((match = start.exec(source))) {
    let end = match.index + match[0].length;
    let depth = 1;
    while (depth > 0 && end < source.length) {
      if (source[end] === "(") depth++;
      else if (source[end] === ")") depth--;
      end++;
    }
    calls.push(source.slice(match.index, end));
  }
  return calls;
}

const files = sourceFiles(APP_DIR).map((file) => ({
  name: path.relative(APP_DIR, file),
  source: readFileSync(file, "utf8"),
}));

describe("booking reads of ConsumptionLog", () => {
  it("skip the logs of removed slices unless they show history", () => {
    const unfiltered: Record<string, number> = {};
    for (const { name, source } of files) {
      const count = logReads(source).filter(
        (call) =>
          /\bbooking(Asset)?Id\b/.test(call) &&
          !call.includes("COUNTS_ON_BOOKING")
      ).length;
      if (count > 0) unfiltered[name] = count;
    }

    expect(unfiltered).toEqual(
      Object.fromEntries(
        Object.entries(HISTORY_READS).map(([name, { count }]) => [name, count])
      )
    );
  });

  it("finds the reads it checks", () => {
    // Guards the scan itself: a regex that stops matching would pass the test
    // above with nothing checked.
    const filtered = files.flatMap(({ source }) =>
      logReads(source).filter((call) => call.includes("COUNTS_ON_BOOKING"))
    );
    expect(filtered.length).toBeGreaterThan(20);
  });

  it("filter removed slices by hand in raw SQL", () => {
    const rawSql = files.filter(({ source }) =>
      source.includes('"ConsumptionLog"')
    );
    expect(rawSql.map(({ name }) => name)).not.toHaveLength(0);
    for (const { name, source } of rawSql) {
      expect({
        name,
        filters: source.includes('"removedFromBookingAt" IS NULL'),
      }).toEqual({ name, filters: true });
    }
  });
});
