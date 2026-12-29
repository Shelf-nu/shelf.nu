/**
 * The code screen: the second sign-in step for a person who set up an
 * authenticator app on the web.
 *
 * The root layout shows it, and nothing else, while the auth context reports
 * `mfaPending` (signed in with a password, code still owed). A correct code
 * raises the Supabase session, the auth context follows it, and the layout
 * moves on to the start page exactly as after any sign-in. The screen offers
 * no way to add or remove an authenticator: that happens on the web only.
 *
 * A person without their phone signs in on the web with a backup code; the
 * link here opens the web sign-in page of the server the app is connected to.
 *
 * @see {@link file://../../lib/mfa.ts} checks the code
 * @see {@link file://../../lib/auth-context.tsx} the `mfaPending` state
 * @see {@link file://../_layout.tsx} the navigation guard
 */
import { useEffect, useRef, useState } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform,
  ActivityIndicator,
  Keyboard,
  Pressable,
  ScrollView,
  type TextInputInstance,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAuth } from "@/lib/auth-context";
import { fontSize, spacing, borderRadius } from "@/lib/constants";
import { FORM_MAX_WIDTH } from "@/lib/content-column";
import { useTheme } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import { getApiBaseUrl } from "@/lib/api";
import { openShelfWebUrl } from "@/lib/navigation";
import { verifyMfaCode } from "@/lib/mfa";
import ShelfIcon from "@/components/brand/shelf-icon";
import ShelfWordmark from "@/components/brand/shelf-wordmark";

/** Six digits, the only shape a code can have. */
const COMPLETE_CODE = /^\d{6}$/;

/**
 * How long the screen stays busy after an accepted code, waiting for the auth
 * context to move on. The move reads the stored session and normally lands
 * well within this; if the code is still owed afterwards, the buttons come
 * back so the person can try again or sign out.
 */
const VERIFY_SETTLE_MS = 5_000;

/**
 * Asks for the 6-digit code from the person's authenticator app.
 *
 * @returns The code screen
 */
export default function MfaScreen() {
  const { signOut } = useAuth();
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const styles = useStyles();
  const codeRef = useRef<TextInputInstance>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);
  /** Set when a code was accepted, until the screen leaves or gives up waiting. */
  const [codeAccepted, setCodeAccepted] = useState(false);
  /** Immediate lock for the web link: state cannot block a same-tick retap. */
  const webPendingRef = useRef(false);

  // The code field is the only thing to do here, so it takes focus at once
  // and the keyboard (with the system's one-time-code suggestion) opens.
  useEffect(() => {
    codeRef.current?.focus();
  }, []);

  // After an accepted code the root layout normally leaves this screen. When
  // it is still here once the wait is over, the code is still owed, so the
  // buttons are given back. Leaving the screen cancels the wait.
  useEffect(() => {
    if (!codeAccepted) return;
    const timer = setTimeout(() => {
      setCodeAccepted(false);
      setIsSubmitting(false);
    }, VERIFY_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [codeAccepted]);

  const busy = isSubmitting || isSigningOut;
  const canVerify = COMPLETE_CODE.test(code.trim()) && !busy;

  const handleVerify = async () => {
    if (!canVerify) return;
    Keyboard.dismiss();
    setError(null);
    setIsSubmitting(true);
    const { error: verifyError } = await verifyMfaCode(code);
    if (verifyError) {
      setError(verifyError);
      setIsSubmitting(false);
      return;
    }
    // Success: the auth context follows the raised session and the root
    // layout leaves this screen. The button stays busy until then, or until
    // the wait above gives up.
    setCodeAccepted(true);
  };

  /**
   * Opens the web sign-in page of the connected server, where a backup code
   * signs the person in. Goes through the in-app browser every web page uses
   * (`openShelfWebUrl`).
   */
  const handleBackupCode = async () => {
    if (webPendingRef.current) return;
    webPendingRef.current = true;
    setError(null);
    try {
      await openShelfWebUrl(`${getApiBaseUrl()}/login`);
    } catch {
      setError("Couldn't open the sign-in page. Please try again.");
    } finally {
      webPendingRef.current = false;
    }
  };

  /**
   * Signs out of the session that still owes the code. Always ends on the
   * sign-in screen: `signOut` clears the session here even when the server
   * cannot be reached.
   */
  const handleSignOut = async () => {
    if (busy) return;
    Keyboard.dismiss();
    setIsSigningOut(true);
    try {
      await signOut();
    } finally {
      setIsSigningOut(false);
    }
  };

  return (
    <Pressable
      style={{ flex: 1 }}
      onPress={Keyboard.dismiss}
      accessible={false}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        style={styles.container}
      >
        <ScrollView
          contentContainerStyle={[
            styles.scrollContent,
            {
              paddingTop: insets.top + 40,
              paddingBottom: insets.bottom + 24,
              paddingLeft: insets.left,
              paddingRight: insets.right,
            },
          ]}
          keyboardShouldPersistTaps="handled"
          bounces={false}
        >
          <View style={styles.column}>
            <View style={styles.brand}>
              <ShelfIcon size={72} />
              <View style={styles.wordmarkWrap}>
                <ShelfWordmark width={100} color={colors.foreground} />
              </View>
            </View>

            <View style={styles.titleSection}>
              <Text style={styles.title} accessibilityRole="header">
                Enter your code
              </Text>
              <Text style={styles.body}>
                Open your authenticator app and enter the 6-digit code for
                Shelf.
              </Text>
            </View>

            <View style={styles.form}>
              <TextInput
                testID="mfa-code-input"
                ref={codeRef}
                style={[styles.input, error ? styles.inputError : null]}
                value={code}
                onChangeText={(text) => {
                  setCode(text);
                  setError(null);
                }}
                placeholder="123456"
                placeholderTextColor={colors.placeholderText}
                keyboardType="number-pad"
                textContentType="oneTimeCode"
                autoComplete="one-time-code"
                autoCorrect={false}
                maxLength={6}
                returnKeyType="go"
                onSubmitEditing={handleVerify}
                editable={!busy}
                accessibilityLabel="6-digit code"
              />

              {error && (
                <Text
                  style={styles.errorText}
                  accessibilityRole="alert"
                  accessibilityLiveRegion="assertive"
                >
                  {error}
                </Text>
              )}

              <TouchableOpacity
                testID="mfa-verify-button"
                style={[styles.button, !canVerify && styles.buttonDisabled]}
                onPress={handleVerify}
                disabled={!canVerify}
                activeOpacity={0.8}
                accessibilityLabel={isSubmitting ? "Verifying" : "Verify"}
                accessibilityRole="button"
                accessibilityState={{
                  disabled: !canVerify,
                  busy: isSubmitting,
                }}
              >
                {isSubmitting ? (
                  <ActivityIndicator color={colors.primaryForeground} />
                ) : (
                  <Text style={styles.buttonText}>Verify</Text>
                )}
              </TouchableOpacity>

              <TouchableOpacity
                testID="mfa-backup-code-link"
                style={[styles.textLink, busy && styles.buttonDisabled]}
                onPress={handleBackupCode}
                disabled={busy}
                activeOpacity={0.7}
                accessibilityRole="link"
              >
                <Text style={styles.textLinkText}>
                  Lost your phone? Sign in on the web to use a backup code
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                testID="mfa-sign-out-button"
                style={[styles.signOutButton, busy && styles.buttonDisabled]}
                onPress={handleSignOut}
                disabled={busy}
                activeOpacity={0.8}
                accessibilityLabel={isSigningOut ? "Signing out" : "Sign out"}
                accessibilityRole="button"
                accessibilityState={{ disabled: busy, busy: isSigningOut }}
              >
                {isSigningOut ? (
                  <ActivityIndicator color={colors.foreground} />
                ) : (
                  <Text style={styles.signOutText}>Sign out</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </Pressable>
  );
}

const useStyles = createStyles((colors, shadows) => ({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  column: {
    width: "100%",
    maxWidth: FORM_MAX_WIDTH,
    paddingHorizontal: spacing.xxl,
  },
  brand: {
    alignItems: "center",
    marginBottom: spacing.xxxl,
  },
  wordmarkWrap: {
    marginTop: spacing.md,
  },
  titleSection: {
    alignItems: "center",
    marginBottom: spacing.xxl,
  },
  title: {
    fontSize: fontSize.xxxl,
    fontWeight: "700",
    color: colors.foreground,
  },
  body: {
    fontSize: fontSize.md,
    color: colors.muted,
    marginTop: spacing.xs,
    textAlign: "center",
    lineHeight: 22,
  },
  form: {
    gap: spacing.xs,
  },
  // Large, centred digits read as a code, not a sentence. No `letterSpacing`:
  // on iOS it carries over to the text field of the next screen, which then
  // shows a stretched placeholder.
  input: {
    borderWidth: 1,
    borderColor: colors.gray300,
    borderRadius: borderRadius.lg,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: fontSize.xxl,
    textAlign: "center",
    color: colors.foreground,
    backgroundColor: colors.white,
    ...shadows.sm,
  },
  inputError: {
    borderColor: colors.error,
  },
  errorText: {
    color: colors.error,
    fontSize: fontSize.sm,
    marginTop: spacing.sm,
  },
  button: {
    backgroundColor: colors.primary,
    borderRadius: borderRadius.xl,
    paddingVertical: 16,
    alignItems: "center",
    marginTop: spacing.xl,
    ...shadows.sm,
  },
  buttonDisabled: {
    opacity: 0.6,
  },
  buttonText: {
    color: colors.primaryForeground,
    fontSize: fontSize.lg,
    fontWeight: "600",
  },
  textLink: {
    alignSelf: "center",
    paddingVertical: spacing.sm,
    marginTop: spacing.lg,
  },
  textLinkText: {
    fontSize: fontSize.sm,
    color: colors.buttonGhostText,
    fontWeight: "500",
    textAlign: "center",
  },
  signOutButton: {
    borderWidth: 1,
    borderColor: colors.gray300,
    borderRadius: borderRadius.xl,
    paddingVertical: 16,
    alignItems: "center",
    marginTop: spacing.md,
    backgroundColor: colors.white,
    ...shadows.sm,
  },
  signOutText: {
    color: colors.foreground,
    fontSize: fontSize.lg,
    fontWeight: "600",
  },
}));
