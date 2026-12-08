// @vitest-environment node
/**
 * `POST /kits/new` with more barcodes than an item may hold: the kit service
 * refuses it before writing anything, and the action answers 400 with a
 * validation error on `barcodes`, which the barcode section of the form shows.
 *
 * @see {@link file://./../../../app/routes/_layout+/kits.new.tsx}
 * @see {@link file://./../../../app/modules/barcode/service.server.ts}
 */
import { BarcodeType } from "@prisma/client";
import { MAX_BARCODES_PER_ITEM } from "~/modules/barcode/constants";

const { mockTransaction } = vi.hoisted(() => ({ mockTransaction: vi.fn() }));

// why: the kit service writes with Prisma; no real database in tests. The
// test asserts nothing is written.
vi.mock("~/database/db.server", () => ({
  db: { $transaction: mockTransaction },
}));

// why: the RBAC gate is not under test; it must pass with the barcode add-on.
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi
    .fn()
    .mockResolvedValue({ organizationId: "org-1", canUseBarcodes: true }),
}));

import { action } from "~/routes/_layout+/kits.new";

function kitFormWithBarcodes(count: number) {
  const formData = new FormData();
  formData.set("name", "ZZ Test Kit");
  for (let index = 0; index < count; index++) {
    formData.set(`barcodes[${index}].type`, BarcodeType.Code128);
    formData.set(`barcodes[${index}].value`, `CODE-${index}`);
  }
  return new Request("https://app.shelf.nu/kits/new", {
    method: "POST",
    body: formData,
  });
}

describe("new kit action barcode limit", () => {
  it("answers 400 with a barcode validation error and writes nothing", async () => {
    const response = await action({
      request: kitFormWithBarcodes(MAX_BARCODES_PER_ITEM + 1),
      params: {},
      context: { getSession: () => ({ userId: "user-1" }) },
    } as unknown as Parameters<typeof action>[0]);

    expect(response).toMatchObject({
      init: { status: 400 },
      data: {
        error: {
          title: "Too many barcodes",
          additionalData: {
            validationErrors: {
              barcodes: { message: expect.stringContaining("up to 100") },
            },
          },
        },
      },
    });
    expect(mockTransaction).not.toHaveBeenCalled();
  });
});
