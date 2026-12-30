/**
 * Utility for wrapping dates in Markdoc tags for dynamic formatting in notes
 *
 * This allows us to store dates in note content that get dynamically formatted
 * based on the viewer's timezone and locale when rendered using Markdoc's
 * custom date component.
 */

import type { AssetType, Category } from "@prisma/client";
import { formatUnitCount } from "~/utils/asset-quantity";
import { stripMarkdocDelimiters } from "~/utils/markdoc-sanitize";
import type { UserNameFields } from "~/utils/user";
import { resolveUserDisplayName } from "~/utils/user";

/**
 * Prepares text for a quoted tag attribute: removes Markdoc delimiters, trims,
 * and escapes quotes. Every wrapper here that places typed text in an
 * attribute goes through this, so callers do not need to strip it first.
 *
 * @param text - The value as typed
 * @returns The text, safe between the quotes of an attribute
 */
function toAttributeText(text: string | null | undefined): string {
  return stripMarkdocDelimiters(text).replace(/"/g, "&quot;");
}

/**
 * Attribute text for the label of a link or badge. A label with nothing left
 * after cleaning reads "Unnamed", because an empty one would not be visible.
 */
function toLabelText(text: string | null | undefined): string {
  return toAttributeText(text) || "Unnamed";
}

/**
 * Wraps a date in Markdoc date tag syntax for proper rendering
 *
 * @param date - Date object or ISO string to wrap
 * @param includeTime - Whether to include time in the rendered output (default: true)
 * @returns String with date wrapped in Markdoc tag syntax
 *
 * Example: wrapDateForNote(new Date()) -> "{% date value=\"2023-12-25T10:30:00.000Z\" /%}"
 */
export function wrapDateForNote(
  date: Date | string,
  includeTime: boolean = true
): string {
  const isoString = typeof date === "string" ? date : date.toISOString();
  const includeTimeAttr = includeTime ? "" : " includeTime=false";
  return `{% date value="${isoString}"${includeTimeAttr} /%}`;
}

/**
 * Regular expression to match Markdoc date tags in note content
 * Matches: {% date value="2023-12-25T10:30:00.000Z" /%} or {% date value="..." includeTime=false /%}
 */
export const DATE_TAG_REGEX =
  /{%\s*date\s+value="([^"]+)"(?:\s+includeTime=(true|false))?\s*\/%}/g;

/**
 * Extracts date strings from Markdoc date tags in content
 *
 * @param content - Note content that may contain Markdoc date tags
 * @returns Array of ISO date strings found in the content
 */
export function extractDateTags(content: string): string[] {
  const matches = content.matchAll(DATE_TAG_REGEX);
  return Array.from(matches, (match) => match[1]);
}

/**
 * Wraps asset information with actual asset data (preferred method)
 *
 * @param assets - Array of asset objects with id and title, or single asset object
 * @param action - Action performed on the assets (e.g., "added", "removed")
 * @returns String with appropriate format based on count
 *
 * For single asset: Direct link with title (e.g., "Canon Camera")
 * For multiple assets: Interactive component with popover (e.g., "3 assets")
 */
export function wrapAssetsWithDataForNote(
  assets: Array<{ id: string; title: string }> | { id: string; title: string },
  action: string = "added"
): string {
  const assetArray = Array.isArray(assets) ? assets : [assets];
  const count = assetArray.length;

  if (count === 1) {
    // For single asset, use link tag to ensure proper styling and new tab behavior
    const asset = assetArray[0];
    return `{% link to="/assets/${asset.id}" text="${toLabelText(
      asset.title
    )}" /%}`;
  } else {
    // For multiple assets, use interactive component
    const idsString = assetArray.map((a) => a.id).join(",");
    return `{% assets_list count=${count} ids="${idsString}" action="${toAttributeText(
      action
    )}" /%}`;
  }
}

/**
 * Composes a single-asset note fragment that prefixes a unit count for
 * QUANTITY_TRACKED assets, e.g. `"50 units of {asset link}"`.
 *
 * For INDIVIDUAL assets — or a missing / non-positive quantity — it returns
 * the bare asset link, so existing note phrasing is byte-for-byte unchanged.
 * Use this for per-asset notes (kit add/remove, location move, booking add)
 * where the asset appears as a single link in the sentence; the calling verb
 * wraps around it (e.g. `added ${fragment} to ${kit}`).
 *
 * @param asset - Asset with id, title, type, and unitOfMeasure
 * @param quantity - The PIVOT-row quantity (AssetKit / AssetLocation /
 *   BookingAsset / Custody `.quantity`), NOT `Asset.quantity`
 * @returns `"50 units of {% link ... /%}"` or just `"{% link ... /%}"`
 */
export function wrapAssetWithCountForNote(
  asset: {
    id: string;
    title: string;
    type: AssetType;
    unitOfMeasure?: string | null;
  },
  quantity: number | null | undefined
): string {
  const link = wrapAssetsWithDataForNote(asset);
  const count = formatUnitCount(asset, quantity);
  return count ? `${count} of ${link}` : link;
}

/**
 * Wraps kit information in Markdoc kits_list tag syntax for interactive display
 *
 * @param kitIds - Array of kit IDs or single kit ID
 * @param action - Action performed on the kits (e.g., "added", "removed")
 * @returns String with kits wrapped in Markdoc tag syntax
 *
 * Example: wrapKitsForNote(["id1", "id2"], "added") -> "{% kits_list count=2 ids=\"id1,id2\" action=\"added\" /%}"
 */
export function wrapKitsForNote(
  kitIds: string[] | string,
  action: string = "added"
): string {
  const ids = Array.isArray(kitIds) ? kitIds : [kitIds];
  const count = ids.length;
  const idsString = ids.join(",");

  return `{% kits_list count=${count} ids="${idsString}" action="${toAttributeText(
    action
  )}" /%}`;
}

/**
 * Wraps kit information with actual kit data to avoid loading flash for single items
 *
 * @param kits - Array of kit objects with id and name, or single kit object
 * @param action - Action performed on the kits (e.g., "added", "removed")
 * @returns String with appropriate format based on count
 *
 * For single kit: Direct link with name
 * For multiple kits: Interactive component with popover
 */
export function wrapKitsWithDataForNote(
  kits: Array<{ id: string; name: string }> | { id: string; name: string },
  action: string = "added"
): string {
  const kitArray = Array.isArray(kits) ? kits : [kits];
  const count = kitArray.length;

  if (count === 1) {
    // For single kit, use link tag to ensure proper styling and new tab behavior
    const kit = kitArray[0];
    return `{% link to="/kits/${kit.id}" text="${toLabelText(kit.name)}" /%}`;
  } else {
    // For multiple kits, use interactive component
    const idsString = kitArray.map((k) => k.id).join(",");
    return `{% kits_list count=${count} ids="${idsString}" action="${toAttributeText(
      action
    )}" /%}`;
  }
}

/**
 * Creates a consistent user link for notes using Markdoc link tag
 *
 * @param user - User object with id, firstName, and lastName
 * @returns String with link tag in Markdoc format
 *
 * Example: wrapUserLinkForNote({id: "123", firstName: "John", lastName: "Doe"})
 * -> "{% link to=\"/settings/team/users/123\" text=\"John Doe\" /%}"
 */
export function wrapUserLinkForNote(
  user: UserNameFields & { id: string }
): string {
  const name = toAttributeText(resolveUserDisplayName(user)) || "Unknown User";
  return `{% link to="/settings/team/users/${user.id}" text="${name}" /%}`;
}

/**
 * Creates a generic link for notes using Markdoc link tag
 *
 * @param to - URL path for the link
 * @param text - Display text for the link
 * @returns String with link tag in Markdoc format
 *
 * Example: wrapLinkForNote("/bookings/123", "My Booking")
 * -> "{% link to=\"/bookings/123\" text=\"My Booking\" /%}"
 */
export function wrapLinkForNote(to: string, text: string): string {
  return `{% link to="${to}" text="${toLabelText(text)}" /%}`;
}

/**
 * Wraps text a person typed (a name, a code, a value) for a system note.
 *
 * Every user-typed value in a system note goes inside a tag, never as bare
 * text: bare text is where the note's link chips are looked for, so a name
 * that looks like a URL would become a link to it. Use `wrapLinkForNote` when
 * the value names something with a page in Shelf, and this when it does not
 * (or the note is on that page already).
 *
 * @param text - The value as typed; Markdoc delimiters are removed,
 *   and a value with nothing left reads "(empty)"
 * @param options.chips - Show the web links in the value as link chips. Only
 *   for custom field values, whose links the asset page shows as chips too.
 * @returns The `name` tag
 *
 * Example: wrapNameForNote("Shoot 2") -> "{% name text=\"Shoot 2\" /%}"
 */
export function wrapNameForNote(
  text: string | null | undefined,
  options: { chips?: boolean } = {}
): string {
  // A given value with nothing left still needs something to read. An empty
  // string counts as given: the caller may have cleaned the value already.
  const safe = toAttributeText(text) || (text == null ? "" : "(empty)");
  return options.chips
    ? `{% name text="${safe}" chips=true /%}`
    : `{% name text="${safe}" /%}`;
}

/**
 * Appends an optional free-text remark to a system-generated note line.
 *
 * Several quantity custody / adjustment endpoints let the caller attach a
 * free-form `note`, which is then persisted as part of an `UPDATE` note and
 * rendered through Markdoc. Every one of them built the same string by hand,
 * and every one of them forgot to sanitize it — so the composition lives here
 * once, with the strip built in.
 *
 * @param baseLine - The system-generated sentence (already safe)
 * @param text - Untrusted free-text remark; omitted when empty
 * @returns `baseLine` with the quoted remark appended, or `baseLine` unchanged
 */
export function appendUserTextToNote(
  baseLine: string,
  text?: string | null
): string {
  const safeText = stripMarkdocDelimiters(text);
  return safeText ? `${baseLine} *"${safeText}"*` : baseLine;
}

export function wrapTagForNote(tag: {
  id?: string | null;
  name: string;
}): string {
  const sanitizedName = toLabelText(tag.name);
  const idAttr = tag.id ? ` id="${tag.id}"` : "";
  return `{% tag name="${sanitizedName}"${idAttr} /%}`;
}

/**
 * Wraps booking status in Markdoc booking_status tag syntax for consistent display
 *
 * @param status - Booking status (DRAFT, RESERVED, ONGOING, etc.)
 * @param custodianUserId - Optional custodian user ID for extra tooltip info
 * @returns String with booking status wrapped in Markdoc tag syntax
 *
 * Example: wrapBookingStatusForNote("RESERVED", "user123")
 * -> "{% booking_status status=\"RESERVED\" custodianUserId=\"user123\" /%}"
 */
export function wrapBookingStatusForNote(
  status: string,
  custodianUserId?: string
): string {
  const custodianAttr = custodianUserId
    ? ` custodianUserId="${custodianUserId}"`
    : "";
  return `{% booking_status status="${status}"${custodianAttr} /%}`;
}

/**
 * Regular expression to match Markdoc assets_list tags in note content
 * Matches: {% assets_list count=3 ids="id1,id2,id3" action="added" /%}
 */
export const ASSETS_LIST_TAG_REGEX =
  /{%\s*assets_list\s+count=(\d+)\s+ids="([^"]+)"\s+action="([^"]+)"\s*\/%}/g;

/**
 * Extracts asset list information from Markdoc assets_list tags in content
 *
 * @param content - Note content that may contain Markdoc assets_list tags
 * @returns Array of objects with count, ids, and action information
 */
export function extractAssetsListTags(content: string): Array<{
  count: number;
  ids: string[];
  action: string;
}> {
  const matches = content.matchAll(ASSETS_LIST_TAG_REGEX);
  return Array.from(matches, (match) => ({
    count: parseInt(match[1], 10),
    ids: match[2].split(","),
    action: match[3],
  }));
}

/**
 * Formats custodian information for booking notes with proper links or bold text
 *
 * @param custodian - Custodian object with team member and optional user info
 * @returns Formatted string for use in booking notes
 *
 * If custodian has a user: "{% link to="/settings/team/users/123" text="John Doe" /%}"
 * If custodian is team member only: "{% name text="Team Member Name" /%}"
 */
export function wrapCustodianForNote(custodian: {
  teamMember: {
    name: string;
    user?: (UserNameFields & { id: string }) | null;
  };
}): string {
  const { teamMember } = custodian;

  if (teamMember.user) {
    // Custodian has a user account, create a link
    return wrapUserLinkForNote(teamMember.user);
  } else {
    // A non-registered member's name is free-form user input and has no page
    // to link to, so it goes inside a `name` tag.
    return wrapNameForNote(teamMember.name);
  }
}

/**
 * Wrap a category in a Markdoc tag so the renderer can show the badge component
 */
export function wrapCategoryForNote(
  category?: Pick<Category, "id" | "name" | "color"> | null
): string {
  if (!category) {
    return '{% category_badge name="Uncategorized" color="#575757" /%}';
  }

  const name = toLabelText(category.name ?? "Uncategorized");
  const color = toAttributeText(category.color ?? "#575757");

  return `{% category_badge name="${name}" color="${color}" /%}`;
}

/**
 * Wraps description text in Markdoc description tag syntax for truncation and popover display
 *
 * Line breaks and backslashes in the texts are stored raw, like every value
 * these wrappers place in an attribute. That is not valid Markdoc on its own:
 * system notes render through `SystemNoteViewer`
 * (`~/components/markdown/system-note-viewer`), which encodes it before
 * parsing, and the CSV/PDF export and the companion app read the raw value.
 * Do not add Markdoc escapes here, or those readers show them literally.
 *
 * @param oldText - The previous description text (optional)
 * @param newText - The new description text (optional)
 * @returns String with description wrapped in Markdoc tag syntax
 *
 * Examples:
 * - Single description: wrapDescriptionForNote(undefined, "New description")
 *   -> "{% description newText=\"New description\" /%}"
 * - Description change: wrapDescriptionForNote("Old description", "New description")
 *   -> "{% description oldText=\"Old description\" newText=\"New description\" /%}"
 */
export function wrapDescriptionForNote(
  oldText?: string | null,
  newText?: string | null
): string {
  // A given text with nothing left after cleaning keeps its side of the change.
  const oldAttr = oldText
    ? ` oldText="${toAttributeText(oldText) || "(empty)"}"`
    : "";
  const newAttr = newText
    ? ` newText="${toAttributeText(newText) || "(empty)"}"`
    : "";

  return `{% description${oldAttr}${newAttr} /%}`;
}
