/**
 * `@shelf/quantity-control`: unit-count formatting.
 *
 * Pure display helpers for phrasing a unit count with an asset's unit of
 * measure (`"10 boxes"`, `"10 units"`, `"3 of 14 pcs"`). Kept dependency-free
 * and responsibility-minimal: they do NOT gate on asset type and do NOT
 * sanitize the label (Markdoc sanitization is an app-layer concern that stays
 * in the webapp). They only format.
 *
 * @see {@link file://../../../apps/webapp/app/utils/asset-quantity.ts}
 */

/**
 * Formats a unit count with an asset's unit of measure, defaulting to "units"
 * when no (or a blank) unit is supplied.
 *
 * @param n - The count to render.
 * @param unitOfMeasure - The asset's unit of measure (blank/absent → "units").
 * @returns A label like `"10 boxes"` or `"10 units"`.
 */
export function formatUnitCount(
  n: number,
  unitOfMeasure?: string | null
): string {
  const unit = (unitOfMeasure && unitOfMeasure.trim()) || "units";
  return `${n} ${unit}`;
}

/**
 * Formats a count with the total it is out of: "3 of 14 pcs". The total gives
 * the count its meaning, and the unit says what is being counted.
 *
 * @param args.count - The units counted
 * @param args.total - What the count is out of; without it the count stands alone
 * @param args.unitOfMeasure - The pool's unit, when it has one
 * @returns "3 of 14 pcs", "3 of 14", or "3"
 */
export function formatCountOfTotal({
  count,
  total,
  unitOfMeasure,
}: {
  count: number;
  total: number | null | undefined;
  unitOfMeasure: string | null | undefined;
}): string {
  if (total == null) return `${count}`;
  const unit = unitOfMeasure?.trim() ? ` ${unitOfMeasure.trim()}` : "";
  return `${count} of ${total}${unit}`;
}
