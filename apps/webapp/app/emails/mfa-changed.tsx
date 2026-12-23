/**
 * Security email sent when a user's two-factor authentication setup changes:
 * an authenticator app added or removed, new backup codes generated, a backup
 * code used to turn two-factor off, or a reset by Shelf support. Follows the
 * layout of the audit trial welcome email.
 *
 * The template and the HTML and text renderers live here. Looking up the
 * recipient and sending live in the server module.
 *
 * @see {@link file://./stripe/audit-trial-welcome.tsx}
 * @see {@link file://./../modules/auth/mfa/notify.server.ts}
 */
import {
  Button,
  Container,
  Head,
  Html,
  render,
  Text,
} from "@react-email/components";
import { SERVER_URL } from "~/utils/env";
import { LogoForEmail } from "./logo";
import { styles } from "./styles";

/** The changes to a user's two-factor setup that trigger a security email. */
export type MfaChange =
  | "authenticator-added"
  | "authenticator-removed"
  | "backup-codes-regenerated"
  | "backup-code-used"
  | "reset-by-support";

/**
 * Subject and body paragraphs for each change. The first paragraph states
 * what happened; the ones after it say what that means for signing in and
 * what the reader should do next.
 */
export const MFA_CHANGE_COPY: Record<
  MfaChange,
  { subject: string; paragraphs: string[] }
> = {
  "authenticator-added": {
    subject: "An authenticator app was added to your Shelf account",
    paragraphs: [
      "An authenticator app was just added to your Shelf account. When you sign in, we will now ask for a 6-digit code from that app after your password.",
      "If you made this change, there is nothing else to do. Keep your backup codes somewhere safe, such as a password manager: they are your way back in if you lose access to the app.",
    ],
  },
  "authenticator-removed": {
    subject: "An authenticator app was removed from your Shelf account",
    paragraphs: [
      "An authenticator app was just removed from your Shelf account. Codes from that app can no longer be used to sign in.",
      "If it was your only authenticator, two-factor authentication is now off and your account is protected by your password alone. You can turn it back on at any time from your security settings.",
    ],
  },
  "backup-codes-regenerated": {
    subject: "New backup codes were created for your Shelf account",
    paragraphs: [
      "A new set of backup codes was just created for your Shelf account. Your previous backup codes no longer work.",
      "Store the new codes somewhere safe, such as a password manager. Each code can be used once.",
    ],
  },
  "backup-code-used": {
    subject:
      "A backup code turned off two-factor authentication on your Shelf account",
    paragraphs: [
      "A backup code was just used on your Shelf account. Because of that, two-factor authentication has been turned off: your authenticator apps and remaining backup codes were removed, and you were signed out on all devices.",
      "Your account is now protected by your password alone. Sign in again, then set up two-factor authentication again from your security settings to stay protected.",
    ],
  },
  "reset-by-support": {
    subject: "Two-factor authentication was reset on your Shelf account",
    paragraphs: [
      "Shelf support has reset two-factor authentication on your account. Your authenticator apps and backup codes were removed, and you were signed out on all devices.",
      "You can sign in with your password and set up two-factor authentication again from your security settings.",
    ],
  },
};

/** The warning shown in the yellow box of every copy. */
const NOT_YOU_NOTICE =
  "Someone else may have access to your account. Reset your password right away, then contact our support team.";

/** Props shared by the template and both renderers. */
type MfaChangedProps = {
  /** Name to greet; an empty value greets without a name. */
  firstName?: string | null;
  change: MfaChange;
};

/** The account security page the button and the text copy link to. */
const securityUrl = () => `${SERVER_URL}/account-details/security`;

/**
 * The email body as a React Email template.
 *
 * @param props - The greeting name and the change being reported
 */
function MfaChangedEmailTemplate({ firstName, change }: MfaChangedProps) {
  const { subject, paragraphs } = MFA_CHANGE_COPY[change];
  return (
    <Html>
      <Head>
        <title>{subject}</title>
      </Head>

      <Container style={{ padding: "32px 16px", maxWidth: "100%" }}>
        <LogoForEmail />

        <div style={{ paddingTop: "8px" }}>
          <Text style={{ ...styles.p }}>
            Hey{firstName ? ` ${firstName}` : ""},
          </Text>

          {paragraphs.map((paragraph) => (
            <Text key={paragraph} style={{ ...styles.p }}>
              {paragraph}
            </Text>
          ))}

          <Button
            href={securityUrl()}
            style={{
              ...styles.button,
              textAlign: "center" as const,
              maxWidth: "240px",
              marginBottom: "24px",
            }}
          >
            Review security settings
          </Button>

          <Text
            style={{
              ...styles.p,
              backgroundColor: "#FFF8E1",
              border: "1px solid #FFE082",
              borderRadius: "8px",
              padding: "16px",
            }}
          >
            <strong>Was this not you?</strong> {NOT_YOU_NOTICE}
          </Text>

          <Text style={{ marginTop: "24px", ...styles.p }}>The Shelf Team</Text>
        </div>
      </Container>
    </Html>
  );
}

/**
 * Renders the email as an HTML string.
 *
 * @param props - The greeting name and the change being reported
 * @returns The rendered HTML
 */
export const mfaChangedEmailHtml = (props: MfaChangedProps) =>
  render(<MfaChangedEmailTemplate {...props} />);

/**
 * Renders the email as plain text, with the same facts as the HTML copy.
 *
 * @param props - The greeting name and the change being reported
 * @returns The plain text body
 */
export const mfaChangedEmailText = ({ firstName, change }: MfaChangedProps) =>
  `Hey${firstName ? ` ${firstName}` : ""},

${MFA_CHANGE_COPY[change].paragraphs.join("\n\n")}

Review your security settings: ${securityUrl()}

Was this not you? ${NOT_YOU_NOTICE}

The Shelf Team
`;
