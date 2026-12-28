/**
 * Barcode validation for the webapp.
 *
 * The value rules (length limits, character rules, normalization, warnings)
 * live in `@shelf/barcodes` so the companion app applies the same ones; they
 * are re-exported here for existing importers. `BarcodeSchema` stays here
 * because it is bound to Prisma's `BarcodeType` enum and to zod.
 *
 * `BarcodeType` is deliberately not re-exported from the package: the webapp's
 * type is Prisma's enum.
 *
 * @see {@link file://./../../../../../packages/barcodes/src/validation.ts}
 */
import { BarcodeType } from "@prisma/client";
import { validateBarcodeValue } from "@shelf/barcodes";
import { z } from "zod";

export {
  BARCODE_LENGTHS,
  BARCODE_TYPES,
  getExternalQrValueWarning,
  normalizeBarcodeValue,
  shouldWarnLongBarcode,
  validateBarcodeValue,
} from "@shelf/barcodes";

/**
 * Zod schema for a single barcode
 */
export const BarcodeSchema = z
  .object({
    type: z.nativeEnum(BarcodeType),
    value: z.string().min(1, "Barcode value is required"),
  })
  .superRefine((data, ctx) => {
    const error = validateBarcodeValue(data.type, data.value);
    if (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: error,
        path: ["value"],
      });
    }
  });
