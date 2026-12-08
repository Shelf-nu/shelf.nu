/**
 * `extractBarcodesFromFormData`: reads the barcode rows the asset and kit
 * forms submit, in index order, and refuses more than an item may hold.
 *
 * @see {@link file://./barcode-form-data.server.ts}
 */
import { BarcodeType } from "@prisma/client";
import { MAX_BARCODES_PER_ITEM } from "~/modules/barcode/constants";
import { extractBarcodesFromFormData } from "./barcode-form-data.server";
import { ShelfError } from "./error";

function formWithBarcodes(
  rows: Array<{ index: number; type?: string; value?: string; id?: string }>
) {
  const formData = new FormData();
  formData.set("name", "ZZ Test Kit");
  for (const { index, type, value, id } of rows) {
    if (type) formData.set(`barcodes[${index}].type`, type);
    if (value) formData.set(`barcodes[${index}].value`, value);
    if (id) formData.set(`barcodes[${index}].id`, id);
  }
  return formData;
}

describe("extractBarcodesFromFormData", () => {
  it("returns the complete rows in index order and drops incomplete ones", () => {
    const formData = formWithBarcodes([
      { index: 2, type: BarcodeType.Code39, value: "SECOND" },
      { index: 0, type: BarcodeType.Code128, value: "FIRST", id: "bc-1" },
      { index: 1, type: BarcodeType.Code128 },
      { index: 3, value: "NO-TYPE" },
      { index: 4, type: BarcodeType.Code128, value: "   " },
    ]);

    expect(extractBarcodesFromFormData(formData)).toEqual([
      { type: BarcodeType.Code128, value: "FIRST", id: "bc-1" },
      { type: BarcodeType.Code39, value: "SECOND" },
    ]);
  });

  it("reads a row at a very large index as one row", () => {
    const formData = formWithBarcodes([
      { index: 4_294_967_294, type: BarcodeType.Code128, value: "FAR-AWAY" },
    ]);

    expect(extractBarcodesFromFormData(formData)).toEqual([
      { type: BarcodeType.Code128, value: "FAR-AWAY" },
    ]);
  });

  it("accepts exactly the limit", () => {
    const formData = formWithBarcodes(
      Array.from({ length: MAX_BARCODES_PER_ITEM }, (_, index) => ({
        index,
        type: BarcodeType.Code128,
        value: `CODE-${index}`,
      }))
    );

    expect(extractBarcodesFromFormData(formData)).toHaveLength(
      MAX_BARCODES_PER_ITEM
    );
  });

  it("refuses one barcode past the limit with a 400", () => {
    const formData = formWithBarcodes(
      Array.from({ length: MAX_BARCODES_PER_ITEM + 1 }, (_, index) => ({
        index,
        type: BarcodeType.Code128,
        value: `CODE-${index}`,
      }))
    );

    expect.assertions(3);
    try {
      extractBarcodesFromFormData(formData);
    } catch (error) {
      expect(error).toBeInstanceOf(ShelfError);
      expect((error as ShelfError).status).toBe(400);
      expect((error as ShelfError).title).toBe("Too many barcodes");
    }
  });
});
