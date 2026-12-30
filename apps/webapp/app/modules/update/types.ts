/**
 * Shapes shared by the two update sources (the website feed and the `Update`
 * table) and the UI that renders them.
 *
 * Routes and components only ever see `UpdateListItem`, so they do not know
 * which source `config.updates.source` picked.
 *
 * @see {@link file://./feed.server.ts} reads the website feed into `FeedUpdate`
 * @see {@link file://./source.server.ts} turns either source into `UpdateListItem`
 */
import type { OrganizationRoles } from "@prisma/client";

/** One in-app item from the website's JSON Feed, already validated and filtered to `inApp`. */
export type FeedUpdate = {
  /** The feed item's `id`: its stable page URL on the website. Keys read state. */
  id: string;
  title: string;
  /** The body as Markdown (`_shelf.markdown`), rendered with Markdoc. */
  markdown: string;
  /** "Learn more" link (`external_url`). */
  url: string | null;
  /** Featured image (`image`). */
  imageUrl: string | null;
  publishDate: Date;
  /** Roles the item targets (`_shelf.appRoles`); empty means every role. */
  targetRoles: OrganizationRoles[];
};

/** One update as the Updates page renders it, whichever source it came from. */
export type UpdateListItem = {
  id: string;
  title: string;
  /** Markdown; the route turns it into a Markdoc tree before sending it to the page. */
  content: string;
  url: string | null;
  imageUrl: string | null;
  publishDate: Date;
  /** Whether the current user has read it. */
  isRead: boolean;
  /**
   * Whether the time of day is meaningful. Feed items carry a date only
   * (midnight UTC), so they hide the time line.
   */
  showTime: boolean;
};
