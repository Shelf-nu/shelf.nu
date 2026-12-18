/**
 * Security email sent when a user's two-factor authentication setup changes:
 * an authenticator app added or removed, new backup codes generated, a backup
 * code used to sign in, or a reset by Shelf support. Follows the layout of the audit trial welcome email.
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

/** Subject and body paragraph for each change. */
export const MFA_CHANGE_COPY: Record<
  MfaChange,
  { subject: string; paragraph: string }
> = {
  "authenticator-added": {
    subject: "An authenticator app was added to your account",
    paragraph:
      "An authenticator app was added to your account as a second step when you sign in.",
  },
  "authenticator-removed": {
    subject: "An authenticator app was removed from your account",
    paragraph: "An authenticator app was removed from your account.",
  },
  "backup-codes-regenerated": {
    subject: "New backup codes were generated for your account",
    paragraph:
      "New backup codes were generated for your account. Your old backup codes no longer work.",
  },
  "backup-code-used": {
    subject: "A backup code was used to sign in to your account",
    paragraph:
      "A backup code was used to sign in to your account. Two-factor authentication is now turned off on your account. Set it up again from your security settings.",
  },
  "reset-by-support": {
    subject: "Shelf support reset two-factor authentication on your account",
    paragraph:
      "Shelf support removed your authenticator apps and backup codes on request.",
  },
};

/** The warning shown in the yellow box of every copy. */
const NOT_YOU_NOTICE =
  "If this was not you, reset your password right away and contact support.";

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
  const { subject, paragraph } = MFA_CHANGE_COPY[change];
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

          <Text style={{ ...styles.p }}>{paragraph}</Text>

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
            <strong>Important:</strong> {NOT_YOU_NOTICE}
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

${MFA_CHANGE_COPY[change].paragraph}

Review your security settings: ${securityUrl()}

Important: ${NOT_YOU_NOTICE}

The Shelf Team
`;
