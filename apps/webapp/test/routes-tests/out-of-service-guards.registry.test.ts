// @vitest-environment node
/**
 * Registry test: every place that could start custody or a booking on an
 * asset is classified by hand as refusing out-of-service assets, or as
 * allowed to, with the reason.
 *
 * Nothing new may start on an out-of-service asset (custody, a booking, a
 * reservation, a check-out), while everything already running may still end.
 * The rule is enforced by three guards (`assertAssetsAreInService`,
 * `assertKitsHaveNoOutOfServiceAssets`, `assertBookingStartIsInService`), and
 * a new write path that forgets them would ship green. So this test parses
 * every non-test file under `app/routes`, `app/modules` and `app/utils` and
 * finds, per FUNCTION (file and the nearest named function around the site,
 * because one service file holds both guarded and exempt writes):
 *
 * - calls of the archived guard `assertAssetsAreNotArchived`: every place that
 *   refuses archived assets is a place to ask the same question;
 * - calls of the three out-of-service guards;
 * - custody or booking START writes: `Custody`, `KitCustody` and
 *   `BookingAsset` creates (Prisma calls, nested `create`/`createMany`
 *   relations and raw `INSERT`s), asset status writes to IN_CUSTODY or
 *   CHECKED_OUT, and booking status writes to RESERVED or ONGOING, inside a
 *   write's `data` (or an object built for one, named `data*` or typed as a
 *   Prisma create or update input).
 *
 * Each such function must be in `CLASSIFIED`, either `"blocks"` (the test
 * then requires it to call a guard, directly or through named helpers that
 * do, following calls by what each file declares and imports) or
 * `{ allowed: "<reason>" }`. A status written through a variable
 * (`data: { status }`) is not seen; the shared custody status helper is, by
 * its call.
 *
 * Behaviour per entry point is pinned by `out-of-service-custody-starts`,
 * `out-of-service-custody-releases`, `out-of-service-booking-starts` and
 * `out-of-service-booking-ends`.
 *
 * @see {@link file://./../../app/utils/org-validation.server.ts} assertAssetsAreInService
 * @see {@link file://./../../app/modules/booking/kit-holds.server.ts} assertKitsHaveNoOutOfServiceAssets
 * @see {@link file://./../../app/modules/booking/out-of-service-guard.server.ts} assertBookingStartIsInService
 * @see {@link file://./manager-edit-switch.route-registry.test.ts} the pattern
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const APP_DIR = path.resolve(__dirname, "../../app");
const SCANNED_DIRS = ["routes", "modules", "utils"];

/** The guards that refuse an out-of-service asset or kit, by where they live. */
const OUT_OF_SERVICE_GUARDS = {
  assertAssetsAreInService: "utils/org-validation.server.ts",
  assertKitsHaveNoOutOfServiceAssets: "modules/booking/kit-holds.server.ts",
  assertBookingStartIsInService:
    "modules/booking/out-of-service-guard.server.ts",
} as const;
const GUARD_NAMES: string[] = Object.keys(OUT_OF_SERVICE_GUARDS);

/** The archived guard: where it is asked, the out-of-service one may be too. */
const ARCHIVED_GUARD = "assertAssetsAreNotArchived";

/** What a classified function does about out-of-service assets. */
type Classification = "blocks" | { allowed: string };

/** Reasons shared by several entries. */
const EDIT = "editing the asset starts nothing: edit stays allowed";
const MOVE = "a location move starts nothing: moving stays allowed";
const POOLS =
  "quantity-tracked pools can never be out of service (refused at take-out)";

/**
 * Every function holding a site, keyed `<path under app/>#<function>`. Keep
 * this sorted; the reason says why nothing new starts there, or what the
 * state itself is.
 */
const CLASSIFIED: Record<string, Classification> = {
  "modules/asset-import/chunk-writer.server.ts#writeImportChunk": {
    allowed:
      "the import's custodian column applies to the assets the import creates, and a new asset is in service",
  },
  "modules/asset/bulk-custom-field.server.ts#bulkSetAssetCustomField": {
    allowed: EDIT,
  },
  "modules/asset/custody-source.server.ts#applyCustodyRehome": {
    allowed:
      "re-homes the source location of custody already held: a location move, not a new hold",
  },
  "modules/asset/out-of-service.server.ts#putAssetBackInService": {
    allowed: "put back in service ends the state",
  },
  "modules/asset/out-of-service.server.ts#takeAssetOutOfService": {
    allowed: "take out of service is the state itself",
  },
  "modules/asset/service.server.ts#bulkAssignAssetTags": { allowed: EDIT },
  "modules/asset/service.server.ts#bulkCheckOutAssets": "blocks",
  "modules/asset/service.server.ts#bulkMarkAvailability": {
    allowed:
      'the "Available for bookings" switch is independent of the state and stays allowed',
  },
  "modules/asset/service.server.ts#bulkUpdateAssetCategory": { allowed: EDIT },
  "modules/asset/service.server.ts#bulkUpdateAssetLocation": { allowed: MOVE },
  "modules/asset/service.server.ts#bulkUpdateAssetMinQuantity": {
    allowed: POOLS,
  },
  "modules/asset/service.server.ts#bulkUpdateAssetModel": { allowed: EDIT },
  "modules/asset/service.server.ts#checkOutQuantity": { allowed: POOLS },
  "modules/asset/service.server.ts#relinkAssetQrCode": { allowed: EDIT },
  "modules/asset/service.server.ts#replaceAssetPlacements": { allowed: MOVE },
  "modules/asset/service.server.ts#updateAsset": { allowed: EDIT },
  "modules/asset/service.server.ts#updateAssetBookingAvailability": {
    allowed:
      'the "Available for bookings" switch is independent of the state and stays allowed',
  },
  "modules/asset/service.server.ts#uploadAssetMainImage": { allowed: EDIT },
  "modules/booking/fulfil-and-checkout.server.ts#checkOutScannedUnits":
    "blocks",
  "modules/booking/out-of-service-guard.server.ts#assertBookingStartIsInService":
    "blocks",
  "modules/booking/out-of-service-guard.server.ts#lockAndAssertBookingStartIsInService":
    "blocks",
  "modules/booking/service.server.ts#addScannedAssetsToBookingWithinTx":
    "blocks",
  "modules/booking/service.server.ts#assertBookingDeparturesAreInService":
    "blocks",
  "modules/barcode/add-barcode.server.ts#addBarcodeToItem": { allowed: EDIT },
  "modules/barcode/service.server.ts#createBarcode": { allowed: EDIT },
  "modules/booking/service.server.ts#checkoutBooking": "blocks",
  "modules/booking/service.server.ts#checkoutBookingWritesWithinTx": "blocks",
  "modules/booking/service.server.ts#createBooking": "blocks",
  "modules/booking/service.server.ts#duplicateBooking": {
    allowed:
      "the copy is a draft that keeps the asset; reserve and check-out refuse it there",
  },
  "modules/booking/service.server.ts#extendBooking": {
    allowed: "extend: the booking is already running and may finish",
  },
  "modules/booking/service.server.ts#fulfilModelRequestsAndCheckout": "blocks",
  "modules/booking/service.server.ts#getAvailableAssetsIdsForBooking": "blocks",
  "modules/booking/service.server.ts#partialCheckoutBooking": "blocks",
  "modules/booking/service.server.ts#reserveBooking": "blocks",
  "modules/booking/service.server.ts#updateBookingAssets": "blocks",
  "modules/kit/service.server.ts#assertNewMembersAreInService": "blocks",
  "modules/kit/service.server.ts#bulkAssignKitCustody": "blocks",
  "modules/kit/service.server.ts#updateKitAssets": "blocks",
  "modules/location/service.server.ts#updateLocationAssets": { allowed: MOVE },
  "modules/problem-report/service.server.ts#reportAssetProblem": {
    allowed: "reporting a problem stays allowed",
  },
  "routes/_layout+/assets.$assetId.overview.assign-custody.tsx#action":
    "blocks",
  "routes/_layout+/assets.$assetId.tsx#action": {
    allowed:
      "the asset page's own intents (relink QR, reminder, barcode, archive, reinstate, take out, put back) start no custody or booking",
  },
  "routes/_layout+/bookings.$bookingId.overview.manage-assets.tsx#action":
    "blocks",
  "routes/_layout+/kits.$kitId.assets.assign-custody.tsx#action": "blocks",
  "routes/api+/asset.scan.ts#action": {
    allowed: "a GPS update starts nothing",
  },
  "routes/api+/mobile+/asset.update-location.ts#action": { allowed: MOVE },
};

/** What a site is. */
type SiteKind =
  | "archived-guard"
  | "out-of-service-guard"
  | "custody-create"
  | "kit-custody-create"
  | "booking-asset-create"
  | "asset-status-write"
  | "booking-status-write";

/** Asset status values that start custody or a check-out. */
const ASSET_START_STATUS =
  /\bAssetStatus\.(IN_CUSTODY|CHECKED_OUT)\b|^"(IN_CUSTODY|CHECKED_OUT)"$/;
/** Booking status values that start a reservation or a check-out. */
const BOOKING_START_STATUS =
  /\bBookingStatus\.(RESERVED|ONGOING)\b|^"(RESERVED|ONGOING)"$/;
/** Keys under which an object literal is written, not filtered. */
const WRITE_KEYS = new Set([
  "data",
  "create",
  "createMany",
  "update",
  "updateMany",
  "upsert",
]);
/** Relation keys whose nested `create` starts a hold. */
const NESTED_CREATES: Record<string, SiteKind> = {
  custody: "custody-create",
  bookingAssets: "booking-asset-create",
};
/** Prisma delegates whose create starts a hold. */
const DELEGATE_CREATES: Record<string, SiteKind> = {
  custody: "custody-create",
  kitCustody: "kit-custody-create",
  bookingAsset: "booking-asset-create",
};
/** Tables whose raw `INSERT` starts a hold. */
const RAW_INSERTS: Record<string, SiteKind> = {
  Custody: "custody-create",
  KitCustody: "kit-custody-create",
  BookingAsset: "booking-asset-create",
};

/** The name of a function-like node, or null when it has none of its own. */
function functionName(node: ts.Node): string | null {
  if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
  if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
    return node.name.text;
  }
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const parent = node.parent;
    if (
      (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) &&
      ts.isIdentifier(parent.name)
    ) {
      return parent.name.text;
    }
  }
  return null;
}

/** The nearest named function around `node`; anonymous callbacks are skipped. */
function enclosingFunction(node: ts.Node): string {
  for (let current = node.parent; current; current = current.parent) {
    const name = functionName(current);
    if (name) return name;
  }
  return "<module>";
}

/** Whether a property sits in an object a write sends, not in a `where`. */
function isWritten(node: ts.Node): boolean {
  for (
    let current = node.parent;
    current && !ts.isCallExpression(current);
    current = current.parent
  ) {
    if (ts.isPropertyAssignment(current) && ts.isIdentifier(current.name)) {
      if (current.name.text === "where") return false;
      if (WRITE_KEYS.has(current.name.text)) return true;
    }
    if (ts.isVariableDeclaration(current)) {
      const name = ts.isIdentifier(current.name) ? current.name.text : "";
      const type = current.type?.getText() ?? "";
      return /data/i.test(name) || /(Create|Update)\w*Input/.test(type);
    }
  }
  return false;
}

/** Whether an object literal creates through `create`/`createMany`. */
function createsNested(node: ts.Expression): boolean {
  return (
    ts.isObjectLiteralExpression(node) &&
    node.properties.some(
      (property) =>
        property.name !== undefined &&
        ts.isIdentifier(property.name) &&
        ["create", "createMany", "connectOrCreate"].includes(property.name.text)
    )
  );
}

/** The called function's own name: `foo` in `foo()` and in `a.b.foo()`. */
function calleeName(call: ts.CallExpression): string | null {
  if (ts.isIdentifier(call.expression)) return call.expression.text;
  if (ts.isPropertyAccessExpression(call.expression)) {
    return call.expression.name.text;
  }
  return null;
}

/** What one file holds: its sites, and the calls each function makes. */
type FileScan = {
  sites: { fn: string; kind: SiteKind }[];
  /** Per function, the plain `name()` calls it makes. */
  calls: Map<string, Set<string>>;
  /** Imported name to the path under `app/` it comes from. */
  imports: Map<string, string>;
};

/** Resolves an import specifier to a scanned file under `app/`, if any. */
function resolveImport(fromFile: string, specifier: string): string | null {
  const base = specifier.startsWith("~/")
    ? specifier.slice(2)
    : specifier.startsWith(".")
    ? path.posix.join(path.posix.dirname(fromFile), specifier)
    : null;
  if (!base) return null;
  return (
    [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find((candidate) =>
      FILE_SET.has(candidate)
    ) ?? null
  );
}

/** Parses one file and finds its sites and calls. */
function scanFile(file: string): FileScan {
  const source = readFileSync(path.join(APP_DIR, file), "utf8");
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const sites: FileScan["sites"] = [];
  const calls = new Map<string, Set<string>>();
  const imports = new Map<string, string>();
  const site = (node: ts.Node, kind: SiteKind) =>
    sites.push({ fn: enclosingFunction(node), kind });

  /** A `status` or relation written through a key or an assignment. */
  const written = (node: ts.Node, key: string, value: ts.Expression) => {
    const text = value.getText(sourceFile);
    if (key === "status" && ASSET_START_STATUS.test(text)) {
      site(node, "asset-status-write");
    }
    if (key === "status" && BOOKING_START_STATUS.test(text)) {
      site(node, "booking-status-write");
    }
    if (key in NESTED_CREATES && createsNested(value)) {
      site(node, NESTED_CREATES[key]);
    }
  };

  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.importClause?.namedBindings &&
      ts.isNamedImports(node.importClause.namedBindings)
    ) {
      const from = resolveImport(file, node.moduleSpecifier.text);
      if (from) {
        for (const element of node.importClause.namedBindings.elements) {
          imports.set(element.name.text, from);
        }
      }
    }
    if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      if (name) {
        if (ts.isIdentifier(node.expression)) {
          const fn = enclosingFunction(node);
          calls.set(fn, new Set([...(calls.get(fn) ?? []), name]));
        }
        if (name === ARCHIVED_GUARD) site(node, "archived-guard");
        if (GUARD_NAMES.includes(name)) site(node, "out-of-service-guard");
        if (
          name === "setCustodyDrivenAssetStatus" &&
          node.arguments.some((arg) =>
            ASSET_START_STATUS.test(arg.getText(sourceFile))
          )
        ) {
          site(node, "asset-status-write");
        }
      }
      const delegate =
        /\.(custody|kitCustody|bookingAsset)\.(create|createMany|upsert)$/.exec(
          node.expression.getText(sourceFile).replace(/\s/g, "")
        );
      if (delegate) site(node, DELEGATE_CREATES[delegate[1]]);
    }
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      isWritten(node)
    ) {
      written(node, node.name.text, node.initializer);
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      /data/i.test(node.left.expression.getText(sourceFile))
    ) {
      written(node, node.left.name.text, node.right);
    }
    if (
      ts.isTemplateExpression(node) ||
      ts.isNoSubstitutionTemplateLiteral(node)
    ) {
      const insert = /INSERT INTO "(Custody|KitCustody|BookingAsset)"/.exec(
        node.getText(sourceFile)
      );
      if (insert) site(node, RAW_INSERTS[insert[1]]);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { sites, calls, imports };
}

const FILES = SCANNED_DIRS.flatMap((dir) =>
  readdirSync(path.join(APP_DIR, dir), { recursive: true })
    .map((entry) => path.join(dir, String(entry)).split(path.sep).join("/"))
    .filter((file) => /\.tsx?$/.test(file) && !/\.(test|spec)\./.test(file))
);
const FILE_SET = new Set(FILES);
const SCANS = new Map(FILES.map((file) => [file, scanFile(file)] as const));

/** Every function holding a site, with the kinds of site it holds. */
const SITES = new Map<string, Set<SiteKind>>();
for (const [file, { sites }] of SCANS) {
  for (const { fn, kind } of sites) {
    const key = `${file}#${fn}`;
    SITES.set(key, new Set([...(SITES.get(key) ?? []), kind]));
  }
}

/**
 * The roots, keyed `<file>#<function>`, and every named function that calls
 * one of them or another function in this set. A call is followed to the
 * function its file declares under that name, or else to the file it imports
 * that name from, so two functions that share a name in different files are
 * never confused.
 *
 * @param roots - The functions to reach, keyed `<file>#<function>`
 */
function callersReaching(roots: string[]): Set<string> {
  const reached = new Set(roots);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [file, { calls, imports }] of SCANS) {
      for (const [fn, called] of calls) {
        const key = `${file}#${fn}`;
        if (fn === "<module>" || reached.has(key)) continue;
        const reaches = [...called].some(
          (name) =>
            reached.has(`${file}#${name}`) ||
            reached.has(`${imports.get(name)}#${name}`)
        );
        if (reaches) {
          reached.add(key);
          grew = true;
        }
      }
    }
  }
  return reached;
}

/** Functions that refuse out-of-service assets: the guards and their callers. */
const GUARD_CALLERS = callersReaching(
  Object.entries(OUT_OF_SERVICE_GUARDS).map(([name, file]) => `${file}#${name}`)
);

describe("out-of-service guards: every custody and booking start is classified", () => {
  it("finds the sites (sanity)", () => {
    // A scan that matched nothing would make every assertion below vacuous.
    const kinds = new Set([...SITES.values()].flatMap((set) => [...set]));
    expect([...kinds].sort()).toEqual([
      "archived-guard",
      "asset-status-write",
      "booking-asset-create",
      "booking-status-write",
      "custody-create",
      "kit-custody-create",
      "out-of-service-guard",
    ]);
    expect(SITES.size).toBeGreaterThan(30);
  });

  it("lists only functions that still hold a site", () => {
    const stale = Object.keys(CLASSIFIED).filter((key) => !SITES.has(key));
    expect(
      stale,
      "These classified functions no longer call a guard or start custody " +
        "or a booking. Remove them from CLASSIFIED in this test."
    ).toEqual([]);
  });

  it("classifies every function that starts custody or a booking or calls a guard", () => {
    const unclassified = [...SITES.keys()].filter(
      (key) => !(key in CLASSIFIED)
    );
    expect(
      unclassified,
      "These functions refuse archived assets, call an out-of-service guard, " +
        "or write a custody or booking start. Nothing new may start on an " +
        'out-of-service asset. Add each to CLASSIFIED: "blocks" after ' +
        "calling assertAssetsAreInService, assertKitsHaveNoOutOfServiceAssets " +
        "or assertBookingStartIsInService (or a helper that does), or " +
        '{ allowed: "<why nothing new starts here>" }.'
    ).toEqual([]);
  });

  it("gives every allowed function a reason", () => {
    const unexplained = Object.entries(CLASSIFIED).filter(
      ([, classification]) =>
        classification !== "blocks" && classification.allowed.trim() === ""
    );
    expect(unexplained).toEqual([]);
  });

  it.each(
    Object.entries(CLASSIFIED)
      .filter(([, classification]) => classification === "blocks")
      .map(([key]) => key)
  )("%s calls an out-of-service guard", (key) => {
    expect(
      GUARD_CALLERS.has(key),
      `${key} is classified "blocks" but calls no out-of-service guard, ` +
        "directly or through a helper. Call one before the write, or " +
        "reclassify it as allowed with the reason."
    ).toBe(true);
  });

  it("follows calls by file, so a name shared across files is not a guard", () => {
    // `extendBooking` calls nothing that reaches a guard; a by-name lookup
    // would reach one through unrelated functions that happen to share names.
    expect(
      GUARD_CALLERS.has("modules/booking/service.server.ts#extendBooking")
    ).toBe(false);
    expect(
      GUARD_CALLERS.has("modules/booking/service.server.ts#reserveBooking")
    ).toBe(true);
  });
});

/**
 * The booking start lock: the one helper that locks, in the one order (kit
 * rows, then model rows, then asset rows, every current member of the kits
 * included), every row the booking start guard reads, and then asks it.
 */
const BOOKING_START_LOCK =
  "modules/booking/out-of-service-guard.server.ts#lockAndAssertBookingStartIsInService";

/** The booking guards that only read: preflights, never inside a transaction. */
const READ_ONLY_BOOKING_GUARDS = [
  "assertBookingStartIsInService",
  "assertBookingDeparturesAreInService",
];

/** One call of a guard: where it is, how many arguments, inside a transaction. */
type GuardCall = {
  key: string;
  name: string;
  argumentCount: number;
  inTransaction: boolean;
};

/**
 * Whether `node` runs inside a transaction: a function around it takes a
 * parameter named `tx`, or is the callback handed to a `$transaction` call.
 */
function runsInTransaction(node: ts.Node): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (
      (ts.isFunctionDeclaration(current) ||
        ts.isFunctionExpression(current) ||
        ts.isArrowFunction(current) ||
        ts.isMethodDeclaration(current)) &&
      current.parameters.some(
        (parameter) =>
          ts.isIdentifier(parameter.name) && parameter.name.text === "tx"
      )
    ) {
      return true;
    }
    if (
      ts.isCallExpression(current) &&
      /\$transaction$/.test(current.expression.getText())
    ) {
      return true;
    }
  }
  return false;
}

/** Every call of a function named in `names`, across the scanned files. */
function callsOf(names: string[]): GuardCall[] {
  return FILES.flatMap((file) => {
    const sourceFile = ts.createSourceFile(
      file,
      readFileSync(path.join(APP_DIR, file), "utf8"),
      ts.ScriptTarget.Latest,
      true,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );
    const found: GuardCall[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const name = calleeName(node);
        if (name && names.includes(name)) {
          found.push({
            key: `${file}#${enclosingFunction(node)}`,
            name,
            argumentCount: node.arguments.length,
            inTransaction: runsInTransaction(node),
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return found;
  });
}

/** Functions that reach the booking start lock. */
const BOOKING_START_LOCK_CALLERS = callersReaching([BOOKING_START_LOCK]);

/** Sites that write a booking start: the rows, or a status that starts one. */
const BOOKING_START_WRITES: SiteKind[] = [
  "booking-asset-create",
  "booking-status-write",
  "asset-status-write",
];

describe("booking starts take the booking start lock before the guard reads", () => {
  const readOnlyCalls = callsOf(READ_ONLY_BOOKING_GUARDS);

  it("finds the calls (sanity)", () => {
    expect(readOnlyCalls.length).toBeGreaterThan(3);
    expect(
      readOnlyCalls.some(
        (call) => call.key === BOOKING_START_LOCK && call.inTransaction
      )
    ).toBe(true);
  });

  it("asks the read-only guards inside a transaction only through the lock", () => {
    const unlocked = readOnlyCalls.filter(
      (call) =>
        call.key !== BOOKING_START_LOCK &&
        (call.inTransaction || call.argumentCount > 1)
    );
    expect(
      unlocked.map((call) => `${call.key} -> ${call.name}`),
      "These functions read the out-of-service state inside a transaction " +
        "without locking it: a take-out can commit right after the read. " +
        "Call lockAndAssertBookingStartIsInService (or " +
        "lockAndAssertBookingDeparturesAreInService) instead, which locks " +
        "the kits, the models and the assets, the kits' members included, " +
        "in that order."
    ).toEqual([]);
  });

  it("leaves the asset and kit guards to the booking start guard inside the booking module", () => {
    const direct = callsOf([
      "assertAssetsAreInService",
      "assertKitsHaveNoOutOfServiceAssets",
    ]).filter(
      (call) =>
        call.key.startsWith("modules/booking/") &&
        !call.key.startsWith("modules/booking/out-of-service-guard.server.ts#")
    );
    expect(direct.map((call) => `${call.key} -> ${call.name}`)).toEqual([]);
  });

  it.each(
    Object.entries(CLASSIFIED)
      .filter(
        ([key, classification]) =>
          classification === "blocks" &&
          key.startsWith("modules/booking/") &&
          BOOKING_START_WRITES.some((kind) => SITES.get(key)?.has(kind))
      )
      .map(([key]) => key)
  )("%s writes a booking start under the booking start lock", (key) => {
    expect(
      BOOKING_START_LOCK_CALLERS.has(key),
      `${key} writes a booking start but never reaches ` +
        "lockAndAssertBookingStartIsInService, so its out-of-service check " +
        "reads rows nobody locked."
    ).toBe(true);
  });
});
