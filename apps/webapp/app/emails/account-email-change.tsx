/**
 * Emails sent to a user's CURRENT address when their account email changes:
 *
 * - the confirmation code, sent when the change is requested. The change goes
 *   through only with this code and the one sent to the new address, so a
 *   signed-in session alone cannot move the account to an address its owner
 *   does not hold.
 * - the notice, sent once the change is done, so the owner learns of a change
 *   they did not make while the old address still reaches them.
 *
 * Both follow the layout of the audit trial welcome email. The templates and
 * renderers live here; looking up the recipient and sending live in the
 * server module.
 *
 * @see {@link file://./stripe/audit-trial-welcome.tsx}
 * @see {@link file://./../modules/auth/email-change-emails.server.ts}
 */
import { Container, Head, Html, render, Text } from "@react-email/components";
import { SUPPORT_EMAIL } from "~/utils/env";
import { LogoForEmail } from "./logo";
import { styles } from "./styles";

/** Subject of the confirmation code email. It never contains the code. */
export const EMAIL_CHANGE_CODE_SUBJECT =
  "Your code to change your Shelf email address";

/** Subject of the notice sent after the change. */
export const EMAIL_CHANGED_SUBJECT = "Your Shelf email address was changed";

/** Minutes the code works, as the email states it. */
const VALID_MINUTES = 10;

/** Yellow box style for the "was this not you" notice. */
const noticeBox = {
  ...styles.p,
  backgroundColor: "#FFF8E1",
  border: "1px solid #FFE082",
  borderRadius: "8px",
  padding: "16px",
};

/** Props of the confirmation code email. */
type EmailChangeCodeProps = {
  /** Name to greet; an empty value greets without a name. */
  firstName?: string | null;
  /** The 6-digit code */
  code: string;
  /** The address the account would move to */
  newEmail: string;
};

/** Props of the notice sent after the change. */
type EmailChangedProps = {
  /** Name to greet; an empty value greets without a name. */
  firstName?: string | null;
  /** The address the account moved to */
  newEmail: string;
};

/** What to do when the user did not ask for the change. */
const CODE_NOT_YOU =
  "Someone is signed in to your account and tried to move it to another email address. Do not share this code. Reset your password right away, then contact our support team.";

/**
 * The words of the "was this not you" notice after the change. The support
 * address is optional configuration, so it is named only when set.
 *
 * @returns The notice
 */
const changedNotYou = () =>
  `Contact our support team right away${
    SUPPORT_EMAIL ? ` at ${SUPPORT_EMAIL}` : ""
  }. Reply from this address so we can confirm the account is yours.`;

/**
 * The greeting line.
 *
 * @param firstName - Name to greet, or nothing
 */
const greeting = (firstName?: string | null) =>
  `Hey${firstName ? ` ${firstName}` : ""},`;

/**
 * The confirmation code email as a React Email template.
 *
 * @param props - The greeting name, the code and the new address
 */
function EmailChangeCodeTemplate({
  firstName,
  code,
  newEmail,
}: EmailChangeCodeProps) {
  return (
    <Html>
      <Head>
        <title>{EMAIL_CHANGE_CODE_SUBJECT}</title>
      </Head>

      <Container style={{ padding: "32px 16px", maxWidth: "100%" }}>
        <LogoForEmail />

        <div style={{ paddingTop: "8px" }}>
          <Text style={{ ...styles.p }}>{greeting(firstName)}</Text>

          <Text style={{ ...styles.p }}>
            You asked to change the email address of your Shelf account to{" "}
            <strong>{newEmail}</strong>. Enter this code on the page you are on
            to confirm it is you:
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
            The code works for {VALID_MINUTES} minutes. We also sent a code to
            the new address: the change needs both.
          </Text>

          <Text style={noticeBox}>
            <strong>Was this not you?</strong> {CODE_NOT_YOU}
          </Text>

          <Text style={{ marginTop: "24px", ...styles.p }}>The Shelf Team</Text>
        </div>
      </Container>
    </Html>
  );
}

/**
 * The notice after the change as a React Email template.
 *
 * @param props - The greeting name and the new address
 */
function EmailChangedTemplate({ firstName, newEmail }: EmailChangedProps) {
  return (
    <Html>
      <Head>
        <title>{EMAIL_CHANGED_SUBJECT}</title>
      </Head>

      <Container style={{ padding: "32px 16px", maxWidth: "100%" }}>
        <LogoForEmail />

        <div style={{ paddingTop: "8px" }}>
          <Text style={{ ...styles.p }}>{greeting(firstName)}</Text>

          <Text style={{ ...styles.p }}>
            The email address of your Shelf account is now{" "}
            <strong>{newEmail}</strong>. From now on, Shelf sends its emails
            there and you sign in with it. This address no longer belongs to the
            account.
          </Text>

          <Text style={noticeBox}>
            <strong>Was this not you?</strong> {changedNotYou()}
          </Text>

          <Text style={{ marginTop: "24px", ...styles.p }}>The Shelf Team</Text>
        </div>
      </Container>
    </Html>
  );
}

/**
 * Renders the confirmation code email as HTML.
 *
 * @param props - The greeting name, the code and the new address
 * @returns The rendered HTML
 */
export const emailChangeCodeEmailHtml = (props: EmailChangeCodeProps) =>
  render(<EmailChangeCodeTemplate {...props} />);

/**
 * Renders the confirmation code email as plain text, with the same facts as
 * the HTML copy.
 *
 * @param props - The greeting name, the code and the new address
 * @returns The plain text body
 */
export const emailChangeCodeEmailText = ({
  firstName,
  code,
  newEmail,
}: EmailChangeCodeProps) =>
  `${greeting(firstName)}

You asked to change the email address of your Shelf account to ${newEmail}. Enter this code on the page you are on to confirm it is you:

${code}

The code works for ${VALID_MINUTES} minutes. We also sent a code to the new address: the change needs both.

Was this not you? ${CODE_NOT_YOU}

The Shelf Team
`;

/**
 * Renders the notice after the change as HTML.
 *
 * @param props - The greeting name and the new address
 * @returns The rendered HTML
 */
export const emailChangedEmailHtml = (props: EmailChangedProps) =>
  render(<EmailChangedTemplate {...props} />);

/**
 * Renders the notice after the change as plain text, with the same facts as
 * the HTML copy.
 *
 * @param props - The greeting name and the new address
 * @returns The plain text body
 */
export const emailChangedEmailText = ({
  firstName,
  newEmail,
}: EmailChangedProps) =>
  `${greeting(firstName)}

The email address of your Shelf account is now ${newEmail}. From now on, Shelf sends its emails there and you sign in with it. This address no longer belongs to the account.

Was this not you? ${changedNotYou()}

The Shelf Team
`;
