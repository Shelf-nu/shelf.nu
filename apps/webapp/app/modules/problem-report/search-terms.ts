/**
 * Issues List Search Terms
 *
 * How the Issues list reads its search box (`?s=`), shared by the server,
 * which builds the query, and the asset card, which links to the list
 * searched for one asset.
 *
 * - Keywords are separated by commas, and any keyword may match.
 * - A plain keyword matches part of the issue text or the asset name.
 * - A keyword in double quotes (`"Lens"`) matches only an issue whose asset
 *   name, or whose whole text, is exactly that (ignoring case). Commas inside
 *   the quotes are part of the keyword, and a double quote inside them is
 *   written twice (`"12"" monitor"`), as in a CSV file.
 *
 * Pure and dependency-free, so the browser and the server read a search the
 * same way.
 *
 * @see {@link file://./list.server.ts}
 * @see {@link file://../../components/assets/asset-problem-reports-card.tsx}
 */

/** One keyword from the search box. */
export type ProblemReportSearchTerm = {
  /** The keyword, without its quotes. */
  text: string;
  /** True when it was quoted: match the whole value, not a part of it. */
  exact: boolean;
};

/**
 * Splits a search into its keywords: on commas that are not inside double
 * quotes. A keyword that starts and ends with a double quote is exact: spaces
 * inside the quotes are kept, since an asset name can carry them, and a
 * doubled quote inside reads as one. Empty keywords are dropped.
 *
 * @param search - The raw search box value, or null when there is none
 * @param maxTerms - The most keywords to keep; the rest are ignored
 * @returns The keywords in the order typed
 */
export function parseProblemReportSearch(
  search: string | null,
  maxTerms: number
): ProblemReportSearchTerm[] {
  if (!search) return [];

  const pieces: string[] = [];
  let current = "";
  let inQuotes = false;
  for (const char of search) {
    if (char === '"') inQuotes = !inQuotes;
    if (char === "," && !inQuotes) {
      pieces.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  pieces.push(current);

  return pieces
    .map((piece) => piece.trim())
    .map((piece) => {
      const quoted =
        piece.length >= 2 && piece.startsWith('"') && piece.endsWith('"');
      return quoted
        ? { text: piece.slice(1, -1).replace(/""/g, '"'), exact: true }
        : { text: piece.replace(/"/g, "").trim(), exact: false };
    })
    .filter((term) => term.text.trim().length > 0)
    .slice(0, maxTerms);
}

/**
 * The search box value that finds one asset's issues by its exact name. It
 * reads back as that one exact keyword whatever the name holds: quotes in the
 * name are doubled, so a comma after one stays inside the keyword.
 *
 * @param assetTitle - The asset's name
 * @returns The name in double quotes, for `?s=`
 */
export function exactProblemReportSearch(assetTitle: string) {
  return `"${assetTitle.replace(/"/g, '""')}"`;
}
