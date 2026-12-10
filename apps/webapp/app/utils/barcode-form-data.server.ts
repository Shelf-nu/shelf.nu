/**
 * Barcode form data
 *
 * Reads the barcode rows the asset and kit forms submit
 * (`barcodes[0].type`, `barcodes[0].value`, `barcodes[0].id`, ...).
 *
 * @see {@link file://./../components/forms/barcodes-input.tsx}
 */
import type { BarcodeType } from "@prisma/client";

export interface BarcodeFormData {
  id?: string; // ID for existing barcodes
  type: BarcodeType;
  value: string;
}

/**
 * Extracts the complete barcode rows from form data, in index order. A row
 * missing its type or value is dropped.
 *
 * Rows are collected by their index in a map, so a submitted index is only a
 * key: a very large one costs no more than a small one. How many barcodes an
 * item may hold is checked by the asset and kit services
 * (`assertBarcodeCountWithinLimit`), which know which barcodes it holds.
 *
 * @param formData - The submitted asset or kit form
 * @returns The complete barcode rows
 */
export function extractBarcodesFromFormData(
  formData: FormData
): BarcodeFormData[] {
  const rows = new Map<
    number,
    { id?: string; type: BarcodeType | null; value: string }
  >();

  for (const [key, value] of formData.entries()) {
    const match = key.match(/^barcodes\[(\d+)\]\.(.+)$/);
    if (!match || !value) continue;

    const index = Number(match[1]);
    const field = match[2];
    const row = rows.get(index) ?? { type: null, value: "" };
    rows.set(index, row);

    if (field === "type") {
      row.type = value as BarcodeType;
    } else if (field === "value") {
      row.value = value as string;
    } else if (field === "id") {
      row.id = value as string;
    }
  }

  return [...rows.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, row]) => row)
    .filter(
      (barcode): barcode is BarcodeFormData =>
        barcode.type !== null && !!barcode.value.trim()
    );
}
