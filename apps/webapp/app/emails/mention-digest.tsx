/**
 * Mention Email
 *
 * Sent to one person about one booking: every comment on it that mentions
 * them and that they have not read yet, in one email. It goes out a while
 * after the first mention, so someone who opened the booking in the meantime
 * gets none.
 *
 * Every value in it is plain text. The comments arrive already flattened from
 * Markdoc to text; React escapes them in the HTML version, and the plain-text
 * version is not rendered as markup.
 *
 * The footer says why the email was sent and links to the switch that stops
 * these emails.
 *
 * @see {@link file://../modules/notification/mention-email.server.ts} - sender
 * @see {@link file://../routes/_layout+/account-details.notifications.tsx} - the switch
 */
import {
  Button,
  Container,
  Head,
  Html,
  render,
  Text,
} from "@react-email/components";
import { config } from "~/config/shelf.config";
import { bookingCommentPath } from "~/modules/booking-note/comment-link";
import { SERVER_URL } from "~/utils/env";
import { CustomEmailFooter } from "./components/custom-footer";
import { LogoForEmail } from "./logo";
import { styles } from "./styles";

/** One comment that mentions the recipient. */
export type MentionEmailComment = {
  /** The comment author's display name. */
  authorName: string;
  /** The comment as plain text, with mentions written as "@Name". */
  text: string;
  /**
   * The role group the comment reached the recipient through ("Base
   * users"), when it reached them by a role mention and not by name.
   */
  groupName?: string | null;
  /** The comment's note id, for the link that opens it. */
  noteId: string;
};

/** One recipient's mentions on one booking. */
export type MentionEmailProps = {
  /** The recipient's first name (or display name) for the greeting, if known. */
  greetingName: string | null;
  /** Where this copy is sent, printed in the footer. */
  recipientEmail: string;
  workspaceName: string;
  organizationId: string;
  bookingId: string;
  bookingName: string;
  /** The unread comments, oldest first. Never empty. */
  comments: MentionEmailComment[];
  customEmailFooter?: string | null;
};

/**
 * The subject line, shared by the sender and the tests.
 *
 * @param bookingName - The booking the comments are on
 * @returns For example `💬 You were mentioned (Shoot day 2) - shelf.nu`
 */
export function mentionEmailSubject(bookingName: string) {
  return `💬 You were mentioned (${bookingName}) - shelf.nu`;
}

/**
 * The link that opens one comment on the booking's activity, scrolled to and
 * highlighted. It carries the workspace, so it opens in the right one
 * whichever the reader was last in.
 *
 * @param args.bookingId - The booking
 * @param args.organizationId - Its workspace
 * @param noteId - The comment's note id
 * @returns The absolute URL
 */
export function mentionEmailCommentUrl(
  {
    bookingId,
    organizationId,
  }: Pick<MentionEmailProps, "bookingId" | "organizationId">,
  noteId: string
) {
  return `${SERVER_URL}${bookingCommentPath({
    bookingId,
    noteId,
    organizationId,
  })}`;
}

/**
 * Where the email's button goes: the oldest comment it lists, the first one
 * the reader has not read.
 *
 * @param props - The email
 * @returns The absolute URL
 */
export function mentionEmailButtonUrl(props: MentionEmailProps) {
  return mentionEmailCommentUrl(props, props.comments[0].noteId);
}

/** The settings page that holds the switch for these emails. */
export const MENTION_EMAIL_SETTINGS_URL = `${SERVER_URL}/account-details/notifications`;

/**
 * The sentence under the greeting. When every comment reached the recipient
 * through the same group, it names the group instead of "you".
 */
function lead({ comments, bookingName, workspaceName }: MentionEmailProps) {
  const count =
    comments.length === 1 ? "a comment" : `${comments.length} comments`;
  const group = comments[0]?.groupName;
  const who =
    group && comments.every((comment) => comment.groupName === group)
      ? `${group} were`
      : "You were";
  return `${who} mentioned in ${count} on the booking "${bookingName}" in ${workspaceName}.`;
}

function MentionEmailTemplate(props: MentionEmailProps) {
  const { emailPrimaryColor } = config;

  return (
    <Html>
      <Head>
        <title>{mentionEmailSubject(props.bookingName)}</title>
      </Head>

      <Container style={{ padding: "32px 16px", maxWidth: "100%" }}>
        <LogoForEmail />

        <div style={{ paddingTop: "8px" }}>
          <Text style={{ ...styles.p }}>
            Hey{props.greetingName ? ` ${props.greetingName}` : ""},
          </Text>

          <Text style={{ ...styles.p }}>{lead(props)}</Text>

          {props.comments.map((comment) => (
            <div
              key={comment.noteId}
              style={{
                backgroundColor: "#F9FAFB",
                border: "1px solid #EAECF0",
                borderRadius: "8px",
                padding: "12px 16px",
                marginBottom: "12px",
              }}
            >
              <Text style={{ ...styles.p, margin: "0 0 4px", fontWeight: 600 }}>
                {comment.authorName}
              </Text>
              <Text style={{ ...styles.p, margin: 0, whiteSpace: "pre-wrap" }}>
                {comment.text}
              </Text>
              {/* One comment: the button below opens it, so a link here
                  would be a second link to the same place. */}
              {props.comments.length > 1 ? (
                <Text style={{ ...styles.p, margin: "8px 0 0" }}>
                  <a
                    href={mentionEmailCommentUrl(props, comment.noteId)}
                    style={{ color: config.emailPrimaryColor }}
                  >
                    Open this comment
                  </a>
                </Text>
              ) : null}
            </div>
          ))}

          <Button
            href={mentionEmailButtonUrl(props)}
            style={{
              ...styles.button,
              textAlign: "center" as const,
              maxWidth: "200px",
              marginTop: "12px",
              marginBottom: "24px",
            }}
          >
            {props.comments.length === 1 ? "View comment" : "View comments"}
          </Button>

          <Text style={{ marginTop: "24px", ...styles.p }}>
            Thanks, <br />
            The Shelf Team
          </Text>

          <CustomEmailFooter footerText={props.customEmailFooter} />

          <Text style={{ fontSize: "14px", color: "#344054" }}>
            This email was sent to{" "}
            <span style={{ color: emailPrimaryColor }}>
              {props.recipientEmail}
            </span>{" "}
            because someone mentioned you in a comment in the workspace "
            {props.workspaceName}". You can turn these emails off in your{" "}
            <a
              href={MENTION_EMAIL_SETTINGS_URL}
              style={{ color: emailPrimaryColor }}
            >
              notification settings
            </a>
            .
          </Text>
        </div>
      </Container>
    </Html>
  );
}

/**
 * Renders one recipient's mention email as HTML.
 *
 * @param props - The recipient and the comments
 * @returns Promise resolving to the HTML string
 */
export const mentionEmailHtml = (props: MentionEmailProps) =>
  render(<MentionEmailTemplate {...props} />);

/**
 * Renders one recipient's mention email as plain text.
 *
 * @param props - The recipient and the comments
 * @returns The plain-text body
 */
export const mentionEmailText = (props: MentionEmailProps) => `Hey${
  props.greetingName ? ` ${props.greetingName}` : ""
},

${lead(props)}

${props.comments
  .map(
    (comment) =>
      `${comment.authorName}:\n${
        comment.text
      }\nOpen this comment: ${mentionEmailCommentUrl(props, comment.noteId)}`
  )
  .join("\n\n")}
${props.customEmailFooter ? `\n---\n${props.customEmailFooter}\n` : ""}
Thanks,
The Shelf Team

This email was sent to ${
  props.recipientEmail
} because someone mentioned you in a comment in the workspace "${
  props.workspaceName
}". You can turn these emails off in your notification settings: ${MENTION_EMAIL_SETTINGS_URL}
`;
