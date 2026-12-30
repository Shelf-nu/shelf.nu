import Markdoc from "@markdoc/markdoc";
import type { Config, Node, Tag } from "@markdoc/markdoc";
import {
  isMentionRole,
  MENTION_TAG_NAME,
  mentionRoleLabel,
} from "./mention-markdoc";

/**
 * The class of a mention chip, in a rendered comment and in the editor. Styled
 * in `app/styles/pm-doc.css`.
 */
export const MENTION_CHIP_CLASS = "mention-chip";

/** The name shown for a mention when the reader supplied no name for its id. */
export const MENTION_UNRESOLVED_NAME = "member";

function collectRawContent(node: Node | undefined): string {
  if (!node) {
    return "";
  }
  if (node.type === "text") {
    return (node.attributes?.content as string) ?? "";
  }
  return (node.children ?? [])
    .map((child) => collectRawContent(child))
    .join("");
}

/**
 * Markdoc configuration for Shelf.nu
 *
 * This configuration defines custom tags and components for enhanced markdown rendering.
 * Currently includes:
 * - date tag: Renders dates with proper localization and timezone support
 * - assets_list tag: Renders interactive asset count with popover showing asset details
 * - kits_list tag: Renders interactive kit count with popover showing kit details
 * - link tag: Renders consistent links that open in new tabs
 * - booking_status tag: Renders booking status badges with consistent styling
 * - description tag: Renders truncated descriptions with popover for full text
 * - mention tag: Renders a mentioned teammate as an "@Name" chip
 *
 * The CSV and PDF exports print notes as plain text, so every tag added here
 * also needs a case in `~/utils/note-sanitizer.server`; typecheck fails there
 * until it has one.
 */

export const markdocConfig = {
  tags: {
    raw: {
      render: "RawBlock",
      transform(node) {
        return new Markdoc.Tag("RawBlock", {
          raw: collectRawContent(node),
        });
      },
    },
    date: {
      render: "DateComponent",
      description:
        "Renders a date with proper localization and timezone support",
      attributes: {
        value: {
          type: String,
          required: true,
          description: "ISO date string to be formatted",
        },
        includeTime: {
          type: Boolean,
          default: true,
          description: "Whether to include time in the formatted output",
        },
      },
      selfClosing: true,
    },
    assets_list: {
      render: "AssetsListComponent",
      description:
        "Renders an interactive asset count with popover showing asset names",
      attributes: {
        count: {
          type: Number,
          required: true,
          description: "Number of assets in the list",
        },
        ids: {
          type: String,
          required: true,
          description: "Comma-separated list of asset IDs",
        },
        action: {
          type: String,
          required: true,
          description: "Action performed (added, removed, etc.)",
        },
      },
      selfClosing: true,
    },
    kits_list: {
      render: "KitsListComponent",
      description:
        "Renders an interactive kit count with popover showing kit names",
      attributes: {
        count: {
          type: Number,
          required: true,
          description: "Number of kits in the list",
        },
        ids: {
          type: String,
          required: true,
          description: "Comma-separated list of kit IDs",
        },
        action: {
          type: String,
          required: true,
          description: "Action performed (added, removed, etc.)",
        },
      },
      selfClosing: true,
    },
    link: {
      render: "LinkComponent",
      description:
        "Renders a link that opens in a new tab with consistent styling",
      attributes: {
        to: {
          type: String,
          required: true,
          description: "URL path for the link",
        },
        text: {
          type: String,
          required: true,
          description: "Display text for the link",
        },
      },
      selfClosing: true,
    },
    booking_status: {
      render: "BookingStatusComponent",
      description:
        "Renders a booking status badge with consistent styling and colors",
      attributes: {
        status: {
          type: String,
          required: true,
          description: "The booking status (DRAFT, RESERVED, ONGOING, etc.)",
        },
        custodianUserId: {
          type: String,
          required: false,
          description: "Optional custodian user ID for extra tooltip info",
        },
      },
      selfClosing: true,
    },
    description: {
      render: "DescriptionComponent",
      description:
        "Renders truncated descriptions with popover showing full text on click",
      attributes: {
        oldText: {
          type: String,
          required: false,
          description: "The previous description text",
        },
        newText: {
          type: String,
          required: false,
          description: "The new description text",
        },
      },
      selfClosing: true,
    },
    tag: {
      render: "TagComponent",
      description: "Renders an asset tag badge",
      attributes: {
        id: {
          type: String,
          required: false,
          description: "Tag identifier",
        },
        name: {
          type: String,
          required: true,
          description: "Tag display name",
        },
      },
      selfClosing: true,
    },
    category_badge: {
      render: "CategoryBadgeComponent",
      description: "Renders an asset category badge",
      attributes: {
        name: {
          type: String,
          required: false,
          description: "Category display name",
        },
        color: {
          type: String,
          required: false,
          description: "Hex color for the badge",
        },
      },
      selfClosing: true,
    },
    name: {
      render: "NameComponent",
      description:
        "Renders text a person typed (a name, a code, a value) as bold literal text",
      attributes: {
        text: {
          type: String,
          required: true,
          description: "The text to show, exactly as typed",
        },
        chips: {
          type: Boolean,
          required: false,
          description:
            "Show the web links in the text as link chips (custom field values)",
        },
      },
      selfClosing: true,
    },
    [MENTION_TAG_NAME]: {
      render: "MentionComponent",
      description:
        "A mentioned teammate, stored by user id. Renders as an @Name chip, with the name read from the `mentionNames` variable (user id to display name); a current member (`mentionMemberIds`) may be linked by the component.",
      attributes: {
        id: {
          type: String,
          description: "The mentioned user's id",
        },
        role: {
          type: String,
          description:
            "A mentioned role group instead of a person, for example `BASE`. Shown by the role's plural label only, never linked or listed.",
        },
      },
      selfClosing: true,
      transform(node, config) {
        // A mention alone on its line is a block to Markdoc: its own paragraph
        // keeps it apart from the text and mentions on the lines around it.
        const place = (chip: Tag) =>
          node.inline ? chip : new Markdoc.Tag("p", {}, [chip]);
        const role: unknown = node.attributes.role;
        if (isMentionRole(role)) {
          return place(
            new Markdoc.Tag("span", { class: MENTION_CHIP_CLASS }, [
              `@${mentionRoleLabel(role)}`,
            ])
          );
        }
        const id: unknown = node.attributes.id;
        const names: unknown = config.variables?.mentionNames;
        const memberIds: unknown = config.variables?.mentionMemberIds;
        const name =
          typeof id === "string" &&
          typeof names === "object" &&
          names !== null &&
          Object.hasOwn(names, id)
            ? (names as Record<string, unknown>)[id]
            : undefined;
        const shown =
          typeof name === "string" && name ? name : MENTION_UNRESOLVED_NAME;
        // Only a current member's chip may link, which needs their id; every
        // other chip is the plain span, with no id in its markup.
        if (
          typeof id === "string" &&
          Array.isArray(memberIds) &&
          memberIds.includes(id)
        ) {
          return place(
            new Markdoc.Tag("MentionComponent", { id, name: shown })
          );
        }
        return place(
          new Markdoc.Tag("span", { class: MENTION_CHIP_CLASS }, [`@${shown}`])
        );
      },
    },
    audit_images: {
      render: "AuditImagesComponent",
      description:
        "Renders audit completion images as thumbnails with preview capability",
      attributes: {
        count: {
          type: Number,
          required: true,
          description: "Number of images attached to audit completion",
        },
        ids: {
          type: String,
          required: true,
          description: "Comma-separated list of audit image IDs",
        },
      },
      selfClosing: true,
    },
  },
} satisfies Config;

/** The name of every tag registered in `markdocConfig`. */
export type MarkdocTagName = keyof typeof markdocConfig.tags;
