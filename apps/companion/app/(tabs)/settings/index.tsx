/**
 * Settings list, the root of the Settings tab stack.
 *
 * Account, workspace, appearance, start page, scanner, notifications, about
 * and server, legal links and sign-out. Notifications opens its own screen in
 * this stack; everything else is edited in place.
 *
 * @see {@link file://./_layout.tsx} the stack
 * @see {@link file://./notifications.tsx}
 */
import { useState, useEffect } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  Alert,
  ScrollView,
  Switch,
  ActivityIndicator,
} from "react-native";
import { router } from "expo-router";
import * as Haptics from "expo-haptics";
import { Image } from "expo-image";
import Constants from "expo-constants";
import { Ionicons } from "@expo/vector-icons";
import { useAuth } from "@/lib/auth-context";
import { useOrg } from "@/lib/org-context";
import { fontSize, spacing, borderRadius } from "@/lib/constants";
import { useTheme, type ThemePreference } from "@/lib/theme-context";
import { createStyles } from "@/lib/create-styles";
import {
  START_PAGE_OPTIONS,
  getStartPage,
  setStartPage,
  type StartPage,
} from "@/lib/start-page";
import {
  loadScanSoundPreference,
  setScanSoundEnabled,
  playScanSound,
} from "@/lib/scan-sound";
import { setHardwareScannerEnabled } from "@/lib/hardware-scanner";
import { useHardwareScannerEnabled } from "@/hooks/use-hardware-scanner";
import {
  disconnectFromServer,
  getActiveServer,
  subscribeToServerChange,
} from "@/lib/server";
import ConnectServerSheet from "@/components/connect-server-sheet";
import WorkspacePickerSheet from "@/components/workspace-picker-sheet";
import { getApiBaseUrl } from "@/lib/api";
import { openShelfWebUrl } from "@/lib/navigation";
import {
  inactiveWorkspaceMessage,
  isWorkspaceInactive,
} from "@/lib/workspace-access";
import { usePushSettings } from "@/hooks/use-push-settings";
import { notificationsRowValue } from "@/lib/push/preferences";

const appVersion =
  Constants.expoConfig?.version ??
  Constants.manifest2?.extra?.expoClient?.version ??
  "0.1.0";

const THEME_OPTIONS: {
  key: ThemePreference;
  label: string;
  icon: "sunny-outline" | "moon-outline" | "phone-portrait-outline";
}[] = [
  { key: "light", label: "Light", icon: "sunny-outline" },
  { key: "dark", label: "Dark", icon: "moon-outline" },
  { key: "system", label: "System", icon: "phone-portrait-outline" },
];

export default function SettingsScreen() {
  const { user, signOut } = useAuth();
  const { currentOrg, organizations, setCurrentOrg, userProfile } = useOrg();
  const { colors, themePreference, setThemePreference } = useTheme();
  const styles = useStyles();

  const [startPage, setStartPageState] = useState<StartPage>("assets");
  const [scanSoundOn, setScanSoundOn] = useState(true);
  const hardwareScannerOn = useHardwareScannerEnabled();
  const [isConnectVisible, setIsConnectVisible] = useState(false);
  const [showWorkspacePicker, setShowWorkspacePicker] = useState(false);
  const [isSwitchingServer, setIsSwitchingServer] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const notificationsValue = notificationsRowValue(usePushSettings().state);

  // Subscribed, not read once: this screen is where a signed-in user changes
  // servers, so it is mounted across the switch it starts and must re-render
  // rather than keep showing the previous host.
  const [server, setServer] = useState(() => getActiveServer());
  useEffect(
    () => subscribeToServerChange(() => setServer(getActiveServer())),
    []
  );
  /** Host only — the full URL would overflow the row on narrow screens. */
  const serverLabel = (() => {
    try {
      return new URL(server.baseUrl).host;
    } catch {
      return server.name;
    }
  })();

  /**
   * Offers the server actions available from this row.
   *
   * Both of them end the current session — `setActiveServer` signs out and
   * clears server-scoped state — so each is confirmed before anything happens.
   */
  const handleServerPress = () => {
    if (isSwitchingServer) return;
    const connectLabel = server.isCloud
      ? "Connect to a private server"
      : "Connect to a different server";

    Alert.alert(
      `Connected to ${server.name}`,
      "Changing servers signs you out of this one.",
      [
        { text: "Cancel", style: "cancel" },
        ...(server.isCloud
          ? []
          : [
              {
                text: "Disconnect",
                style: "destructive" as const,
                onPress: () => {
                  // Locked for the duration: the switch signs out and rebuilds
                  // the Supabase client, and this screen stays interactive
                  // while it runs. Requests started in that window would be
                  // resolving against a server that is being torn down.
                  setIsSwitchingServer(true);
                  void disconnectFromServer()
                    .catch(() => {
                      // Rebuilding the client can throw. Say so rather than
                      // leaving the row looking unchanged for no stated reason.
                      Alert.alert(
                        "Couldn't disconnect",
                        "Something went wrong returning to Shelf Cloud. Please try again."
                      );
                    })
                    .finally(() => setIsSwitchingServer(false));
                },
              },
            ]),
        { text: connectLabel, onPress: () => setIsConnectVisible(true) },
      ]
    );
  };

  // Load persisted start page and scan sound preference on mount
  useEffect(() => {
    getStartPage().then(setStartPageState);
    loadScanSoundPreference().then(setScanSoundOn);
  }, []);

  const handleStartPageChange = (page: StartPage) => {
    Haptics.selectionAsync();
    setStartPageState(page);
    setStartPage(page);
  };

  const displayName = userProfile
    ? [userProfile.firstName, userProfile.lastName].filter(Boolean).join(" ")
    : null;

  /**
   * Confirms, then signs out. Sign-out first asks the server to forget this
   * phone for push, which can take a few seconds, so the row shows that it is
   * working and ignores further taps until it is done.
   */
  const handleSignOut = () => {
    if (isSigningOut) return;
    Alert.alert("Sign Out", "Are you sure you want to sign out?", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Sign Out",
        style: "destructive",
        onPress: () => {
          setIsSigningOut(true);
          void signOut()
            .catch(() => {
              Alert.alert(
                "Couldn't sign out",
                "Something went wrong signing out. Please try again."
              );
            })
            .finally(() => setIsSigningOut(false));
        },
      },
    ]);
  };

  const handleSwitchOrg = () => {
    if (organizations.length <= 1) return;
    setShowWorkspacePicker(true);
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Account</Text>
        <View style={styles.card}>
          <View style={styles.profileRow}>
            {userProfile?.profilePicture ? (
              <Image
                source={{ uri: userProfile.profilePicture }}
                style={styles.avatarImage}
                contentFit="cover"
              />
            ) : (
              <View style={styles.avatar}>
                <Text style={styles.avatarText}>
                  {(displayName?.[0] || user?.email?.[0] || "?").toUpperCase()}
                </Text>
              </View>
            )}
            <View style={styles.profileInfo}>
              {displayName ? (
                <>
                  <Text style={styles.profileName}>{displayName}</Text>
                  <Text style={styles.profileEmail}>{user?.email}</Text>
                </>
              ) : (
                <Text style={styles.profileName}>{user?.email}</Text>
              )}
            </View>
          </View>
        </View>
      </View>

      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Workspace</Text>
        <TouchableOpacity
          style={styles.card}
          onPress={handleSwitchOrg}
          disabled={organizations.length <= 1}
          activeOpacity={0.7}
          accessibilityLabel={`Current workspace: ${
            currentOrg?.name ?? "None"
          }${
            currentOrg && isWorkspaceInactive(currentOrg)
              ? `. ${inactiveWorkspaceMessage(currentOrg)}`
              : ""
          }${organizations.length > 1 ? ". Tap to switch" : ""}`}
          accessibilityRole="button"
        >
          <View style={styles.settingRow}>
            <View style={styles.settingLeft}>
              <Ionicons
                name="business-outline"
                size={20}
                color={colors.foreground}
              />
              <View>
                <Text style={styles.settingLabel}>
                  {currentOrg?.name ?? "No workspace"}
                </Text>
                {currentOrg && isWorkspaceInactive(currentOrg) ? (
                  <Text style={styles.settingHint}>
                    {inactiveWorkspaceMessage(currentOrg)}
                  </Text>
                ) : (
                  organizations.length > 1 && (
                    <Text style={styles.settingHint}>
                      {organizations.length} workspaces available
                    </Text>
                  )
                )}
              </View>
            </View>
            {organizations.length > 1 && (
              <Ionicons
                name="chevron-forward"
                size={20}
                color={colors.mutedLight}
              />
            )}
          </View>
        </TouchableOpacity>
      </View>

      {/* Appearance section with theme toggle */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Appearance</Text>
        <View style={styles.card}>
          <View style={styles.themeRow}>
            {THEME_OPTIONS.map((option) => {
              const isActive = themePreference === option.key;
              return (
                <TouchableOpacity
                  key={option.key}
                  style={[
                    styles.themeOption,
                    isActive && styles.themeOptionActive,
                  ]}
                  onPress={() => {
                    Haptics.selectionAsync();
                    setThemePreference(option.key);
                  }}
                  activeOpacity={0.7}
                  accessibilityLabel={`Theme: ${option.label}${
                    isActive ? ", selected" : ""
                  }`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: isActive }}
                >
                  <Ionicons
                    name={option.icon}
                    size={18}
                    color={
                      isActive ? colors.filterPillActiveText : colors.muted
                    }
                  />
                  <Text
                    style={[
                      styles.themeOptionText,
                      isActive && styles.themeOptionTextActive,
                    ]}
                  >
                    {option.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>
      </View>

      {/* Start page picker */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Start Page</Text>
        <View style={styles.card}>
          <View style={styles.startPageRow}>
            {START_PAGE_OPTIONS.map((option) => {
              const isActive = startPage === option.key;
              return (
                <TouchableOpacity
                  key={option.key}
                  style={[
                    styles.startPageOption,
                    isActive && styles.startPageOptionActive,
                  ]}
                  onPress={() => handleStartPageChange(option.key)}
                  activeOpacity={0.7}
                  accessibilityLabel={`Start page: ${option.label}${
                    isActive ? ", selected" : ""
                  }`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: isActive }}
                >
                  <Ionicons
                    name={option.icon}
                    size={18}
                    color={
                      isActive ? colors.filterPillActiveText : colors.muted
                    }
                  />
                  <Text
                    style={[
                      styles.startPageOptionText,
                      isActive && styles.startPageOptionTextActive,
                    ]}
                  >
                    {option.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>
      </View>

      {/* Scan sound toggle */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Scanner</Text>
        <View style={styles.card}>
          <View style={styles.settingRow}>
            <View style={styles.settingLeft}>
              <Ionicons
                name="volume-medium-outline"
                size={20}
                color={colors.foreground}
              />
              <View>
                <Text style={styles.settingLabel}>Scan sound</Text>
                <Text style={styles.settingHint}>
                  Bleep + haptic on successful scan
                </Text>
              </View>
            </View>
            <Switch
              value={scanSoundOn}
              onValueChange={async (value) => {
                Haptics.selectionAsync();
                setScanSoundOn(value);
                await setScanSoundEnabled(value);
                // Play a preview bleep when turning on
                if (value) {
                  playScanSound();
                }
              }}
              trackColor={{
                false: colors.borderLight,
                true: colors.primary + "60",
              }}
              thumbColor={scanSoundOn ? colors.primary : colors.mutedLight}
              accessibilityLabel="Toggle scan sound"
              accessibilityRole="switch"
            />
          </View>
          <View style={styles.separator} />
          <View style={styles.settingRow}>
            <View style={styles.settingLeft}>
              <Ionicons
                name="barcode-outline"
                size={20}
                color={colors.foreground}
              />
              <View style={styles.settingText}>
                <Text style={styles.settingLabel}>Hardware scanner</Text>
                <Text style={styles.settingHint}>
                  Scans from a rugged device or Bluetooth scanner land without a
                  tap. The camera starts paused.
                </Text>
              </View>
            </View>
            <Switch
              value={hardwareScannerOn}
              onValueChange={(value) => {
                Haptics.selectionAsync();
                void setHardwareScannerEnabled(value);
              }}
              trackColor={{
                false: colors.borderLight,
                true: colors.primary + "60",
              }}
              thumbColor={
                hardwareScannerOn ? colors.primary : colors.mutedLight
              }
              accessibilityLabel="Toggle hardware scanner mode"
              accessibilityRole="switch"
            />
          </View>
        </View>
      </View>

      {/* Push notifications have their own screen; the row shows whether
          they reach this phone. */}
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Notifications</Text>
        <View style={styles.card}>
          <TouchableOpacity
            testID="notifications-row"
            style={styles.settingRow}
            onPress={() => router.push("/(tabs)/settings/notifications")}
            activeOpacity={0.7}
            accessibilityLabel={`Push notifications${
              notificationsValue ? `: ${notificationsValue}` : ""
            }. Open notification settings.`}
            accessibilityRole="button"
          >
            <View style={styles.settingLeft}>
              <Ionicons
                name="notifications-outline"
                size={20}
                color={colors.foreground}
              />
              <Text style={styles.settingLabel}>Push notifications</Text>
            </View>
            <View style={styles.settingLeft}>
              {notificationsValue && (
                <Text style={styles.settingValue}>{notificationsValue}</Text>
              )}
              <Ionicons
                name="chevron-forward"
                size={18}
                color={colors.mutedLight}
              />
            </View>
          </TouchableOpacity>
        </View>
      </View>

      <View style={styles.section}>
        <Text style={styles.sectionTitle}>About</Text>
        <View style={styles.card}>
          <View style={styles.settingRow}>
            <View style={styles.settingLeft}>
              <Ionicons
                name="information-circle-outline"
                size={20}
                color={colors.foreground}
              />
              <Text style={styles.settingLabel}>Shelf Companion</Text>
            </View>
            <Text style={styles.settingValue}>v{appVersion}</Text>
          </View>
          {/* Which Shelf server this install is talking to, and the only place
              to change it once signed in. The login screen carries the same
              action for anyone who has not signed in yet. */}
          <TouchableOpacity
            testID="server-row"
            style={styles.settingRow}
            onPress={handleServerPress}
            disabled={isSwitchingServer}
            activeOpacity={0.7}
            accessibilityLabel={`Server: ${serverLabel}. Change which Shelf server this app connects to.`}
            accessibilityRole="button"
          >
            <View style={styles.settingLeft}>
              <Ionicons
                name="server-outline"
                size={20}
                color={colors.foreground}
              />
              <Text style={styles.settingLabel}>Server</Text>
            </View>
            <View style={styles.settingLeft}>
              <Text style={styles.settingValue}>{serverLabel}</Text>
              <Ionicons
                name="chevron-forward"
                size={18}
                color={colors.mutedLight}
              />
            </View>
          </TouchableOpacity>
        </View>
      </View>

      {/* Legal links + account actions */}
      <View style={styles.section}>
        <View style={styles.card}>
          <TouchableOpacity
            style={styles.settingRow}
            // Stays Shelf's own site on every server, unlike the links
            // around it: this policy covers the APP, which is Shelf's
            // regardless of who hosts the instance its data lives on.
            onPress={() => openShelfWebUrl("https://www.shelf.nu/privacy")}
            activeOpacity={0.7}
            accessibilityLabel="Privacy Policy"
            accessibilityRole="link"
          >
            <View style={styles.settingLeft}>
              <Ionicons
                name="shield-checkmark-outline"
                size={20}
                color={colors.foreground}
              />
              <Text style={styles.settingLabel}>Privacy Policy</Text>
            </View>
            <Ionicons name="open-outline" size={18} color={colors.mutedLight} />
          </TouchableOpacity>

          {/* Authenticators are set up on the web only. SSO users never see
              two-factor settings: their identity provider owns that step. */}
          {user?.is_sso_user !== true && (
            <>
              <View style={styles.separator} />

              <TouchableOpacity
                testID="two-factor-row"
                style={styles.settingRow}
                onPress={() =>
                  openShelfWebUrl(`${getApiBaseUrl()}/account-details/security`)
                }
                activeOpacity={0.7}
                accessibilityLabel="Two-factor authentication. Set up on the web."
                accessibilityRole="link"
              >
                <View style={styles.settingLeft}>
                  <Ionicons
                    name="key-outline"
                    size={20}
                    color={colors.foreground}
                  />
                  <Text style={styles.settingLabel}>
                    Two-factor authentication
                  </Text>
                </View>
                <View style={styles.settingLeft}>
                  <Text style={styles.settingValue}>Set up on the web</Text>
                  <Ionicons
                    name="open-outline"
                    size={18}
                    color={colors.mutedLight}
                  />
                </View>
              </TouchableOpacity>
            </>
          )}

          <View style={styles.separator} />

          <TouchableOpacity
            style={styles.settingRow}
            onPress={() => {
              Alert.alert(
                "Delete Account",
                `Account deletion is handled through the Shelf web app. You will be redirected to ${serverLabel} to complete this process.`,
                [
                  { text: "Cancel", style: "cancel" },
                  {
                    text: "Continue",
                    style: "destructive",
                    onPress: () =>
                      openShelfWebUrl(
                        `${getApiBaseUrl()}/account-details/general`
                      ),
                  },
                ]
              );
            }}
            activeOpacity={0.7}
            accessibilityLabel="Delete Account"
            accessibilityRole="button"
          >
            <View style={styles.settingLeft}>
              <Ionicons name="trash-outline" size={20} color={colors.error} />
              <Text style={[styles.settingLabel, { color: colors.error }]}>
                Delete Account
              </Text>
            </View>
            <Ionicons name="open-outline" size={18} color={colors.mutedLight} />
          </TouchableOpacity>
        </View>
      </View>

      <Text style={styles.companionFooter}>
        The companion app is an extension of the web application.{"\n"}
        For advanced features, visit{" "}
        <Text
          style={styles.companionFooterLink}
          // The web app this companion belongs to, which is the CONNECTED
          // server — a self-hosted user's advanced features live on their own
          // instance, and Shelf Cloud has no account of theirs to show them.
          onPress={() => openShelfWebUrl(getApiBaseUrl())}
          accessibilityLabel={`Open ${serverLabel} in a browser`}
          accessibilityRole="link"
        >
          {serverLabel}
        </Text>
      </Text>

      <TouchableOpacity
        testID="sign-out-row"
        style={styles.signOutButton}
        onPress={handleSignOut}
        disabled={isSigningOut}
        activeOpacity={0.7}
        accessibilityLabel={
          isSigningOut ? "Signing out" : "Sign out of your account"
        }
        accessibilityRole="button"
        accessibilityState={{ disabled: isSigningOut, busy: isSigningOut }}
      >
        {isSigningOut ? (
          <ActivityIndicator size="small" color={colors.error} />
        ) : (
          <Ionicons name="log-out-outline" size={20} color={colors.error} />
        )}
        <Text style={styles.signOutText}>
          {isSigningOut ? "Signing out..." : "Sign Out"}
        </Text>
      </TouchableOpacity>

      <WorkspacePickerSheet
        visible={showWorkspacePicker}
        organizations={organizations}
        currentOrgId={currentOrg?.id}
        onSelect={(org) => {
          setShowWorkspacePicker(false);
          setCurrentOrg(org);
        }}
        onClose={() => setShowWorkspacePicker(false)}
      />

      <ConnectServerSheet
        visible={isConnectVisible}
        warnSignOut
        onClose={() => setIsConnectVisible(false)}
        onConnected={() => setIsConnectVisible(false)}
      />
    </ScrollView>
  );
}

const useStyles = createStyles((colors, shadows) => ({
  container: {
    flex: 1,
    backgroundColor: colors.backgroundSecondary,
  },
  content: {
    padding: spacing.lg,
    paddingBottom: spacing.xxxl,
  },
  section: {
    marginBottom: spacing.xxl,
  },
  sectionTitle: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.muted,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginBottom: spacing.sm,
    marginLeft: spacing.xs,
  },
  card: {
    backgroundColor: colors.white,
    borderRadius: borderRadius.xl,
    borderWidth: 1,
    borderColor: colors.border,
    overflow: "hidden",
    ...shadows.sm,
  },
  profileRow: {
    flexDirection: "row",
    alignItems: "center",
    padding: spacing.lg,
    gap: 14,
  },
  avatar: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: colors.gray700,
    justifyContent: "center",
    alignItems: "center",
  },
  avatarImage: {
    width: 40,
    height: 40,
    borderRadius: 20,
  },
  avatarText: {
    color: colors.primaryForeground,
    fontSize: fontSize.lg,
    fontWeight: "600",
  },
  profileInfo: {
    flex: 1,
    gap: 2,
  },
  profileName: {
    fontSize: fontSize.lg,
    fontWeight: "600",
    color: colors.foreground,
  },
  profileEmail: {
    fontSize: fontSize.sm,
    color: colors.muted,
  },
  settingRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    padding: 14,
  },
  // Each side of a row may shrink and its text wrap, so a long value next to
  // a label still fits on a narrow screen with large text instead of being
  // clipped by the card.
  settingLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    flexShrink: 1,
  },
  settingLabel: {
    fontSize: fontSize.base,
    color: colors.foreground,
    fontWeight: "500",
    flexShrink: 1,
  },
  // The hint under a label wraps instead of pushing the switch off the card.
  settingText: {
    flexShrink: 1,
  },
  settingHint: {
    fontSize: fontSize.xs,
    color: colors.mutedLight,
    marginTop: 1,
  },
  settingValue: {
    fontSize: fontSize.sm,
    color: colors.muted,
    flexShrink: 1,
    textAlign: "right",
  },

  // Theme toggle (segmented control)
  themeRow: {
    flexDirection: "row",
    padding: spacing.sm,
    gap: spacing.xs,
  },
  themeOption: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingVertical: 10,
    minHeight: 44,
    borderRadius: borderRadius.md,
    backgroundColor: "transparent",
  },
  themeOptionActive: {
    backgroundColor: colors.filterPillActiveBg,
  },
  themeOptionText: {
    fontSize: fontSize.sm,
    fontWeight: "600",
    color: colors.muted,
  },
  themeOptionTextActive: {
    color: colors.filterPillActiveText,
  },

  // Start page picker (segmented control — 4 options)
  startPageRow: {
    flexDirection: "row",
    padding: spacing.sm,
    gap: spacing.xs,
  },
  startPageOption: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    paddingVertical: 10,
    minHeight: 44,
    borderRadius: borderRadius.md,
    backgroundColor: "transparent",
  },
  startPageOptionActive: {
    backgroundColor: colors.filterPillActiveBg,
  },
  startPageOptionText: {
    fontSize: fontSize.xs,
    fontWeight: "600",
    color: colors.muted,
  },
  startPageOptionTextActive: {
    color: colors.filterPillActiveText,
  },

  separator: {
    height: 1,
    backgroundColor: colors.border,
    marginHorizontal: 14,
  },
  companionFooter: {
    fontSize: fontSize.xs,
    color: colors.mutedLight,
    textAlign: "center",
    marginTop: spacing.sm,
    marginBottom: spacing.md,
    lineHeight: 18,
  },
  companionFooterLink: {
    color: colors.primary,
    fontWeight: "600",
  },
  signOutButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.errorBg,
    borderRadius: borderRadius.lg,
    paddingVertical: 14,
    gap: spacing.sm,
    marginTop: spacing.sm,
    borderWidth: 1,
    borderColor: colors.errorBorder,
  },
  signOutText: {
    color: colors.error,
    fontSize: fontSize.base,
    fontWeight: "600",
  },
}));
