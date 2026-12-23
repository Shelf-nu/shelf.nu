/**
 * Barcode symbology vocabulary shared by the webapp and the companion app.
 * The list mirrors the Prisma `BarcodeType` enum; the webapp keeps a test that
 * fails when the two drift apart.
 */

/** Every barcode symbology Shelf can store on an asset or kit. */
export const BARCODE_TYPES = [
  "Code128",
  "Code39",
  "DataMatrix",
  "ExternalQR",
  "EAN13",
] as const;

/** One barcode symbology. `ExternalQR` is a 2D code, the rest are barcodes. */
export type BarcodeType = (typeof BARCODE_TYPES)[number];
