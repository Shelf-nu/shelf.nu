/**
 * Email carrying the 6-digit code a signed-in user enters before adding their
 * first authenticator app. Follows the layout of the audit trial welcome
 * email. It has no button: the code is typed into the page the user is
 * already on.
 *
 * The template and the HTML and text renderers live here. Looking up the
 * recipient and sending live in the server module.
 *
 * @see {@link file://./stripe/audit-trial-welcome.tsx}
 * @see {@link file://./../modules/auth/mfa/notify.server.ts}
 */
import { Container, Head, Html, render, Text } from "@react-email/components";
import { LogoForEmail } from "./logo";
import { styles } from "./styles";

/** The subject line. It never contains the code. */
export const MFA_SETUP_CODE_SUBJECT =
  "Your code to set up two-factor authentication on Shelf";

/** Minutes the code works, as the email states it. */
const VALID_MINUTES = 10;

/** What to do when the user did not ask for the code. */
const NOT_YOU_NOTICE =
  "Someone is signed in to your account and tried to add an authenticator app. Do not share this code. Reset your password right away, then contact our support team.";

/** Props shared by the template and both renderers. */
type MfaSetupCodeProps = {
  /** Name to greet; an empty value greets without a name. */
  firstName?: string | null;
  /** The 6-digit code */
  code: string;
};

/**
 * The email body as a React Email template.
 *
 * @param props - The greeting name and the code
 */
function MfaSetupCodeEmailTemplate({ firstName, code }: MfaSetupCodeProps) {
  return (
    <Html>
      <Head>
        <title>{MFA_SETUP_CODE_SUBJECT}</title>
      </Head>

      <Container style={{ padding: "32px 16px", maxWidth: "100%" }}>
        <LogoForEmail />

        <div style={{ paddingTop: "8px" }}>
          <Text style={{ ...styles.p }}>
            Hey{firstName ? ` ${firstName}` : ""},
          </Text>

          <Text style={{ ...styles.p }}>
            You are adding an authenticator app to your Shelf account. Enter
            this code on the setup page to confirm it is you:
          </Text>

          <Text
            style={{
              ...styles.h2,
              letterSpacing: "6px",
              fontFamily: "monospace",
            }}
          >
            {code}
          </Text>

          <Text style={{ ...styles.p }}>
            The code works for {VALID_MINUTES} minutes and only in the browser
            you requested it from.
          </Text>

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
 * @param props - The greeting name and the code
 * @returns The rendered HTML
 */
export const mfaSetupCodeEmailHtml = (props: MfaSetupCodeProps) =>
  render(<MfaSetupCodeEmailTemplate {...props} />);

/**
 * Renders the email as plain text, with the same facts as the HTML copy.
 *
 * @param props - The greeting name and the code
 * @returns The plain text body
 */
export const mfaSetupCodeEmailText = ({ firstName, code }: MfaSetupCodeProps) =>
  `Hey${firstName ? ` ${firstName}` : ""},

You are adding an authenticator app to your Shelf account. Enter this code on the setup page to confirm it is you:

${code}

The code works for ${VALID_MINUTES} minutes and only in the browser you requested it from.

Was this not you? ${NOT_YOU_NOTICE}

The Shelf Team
`;
