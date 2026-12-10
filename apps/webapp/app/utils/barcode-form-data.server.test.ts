/**
 * `extractBarcodesFromFormData`: reads the barcode rows the asset and kit
 * forms submit, in index order.
 *
 * @see {@link file://./barcode-form-data.server.ts}
 */
import { BarcodeType } from "@prisma/client";
import { extractBarcodesFromFormData } from "./barcode-form-data.server";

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
});
