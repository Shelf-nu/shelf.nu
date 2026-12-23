/**
 * The notice for a Shelf page the app does not open, and the clipboard copy
 * it and the link menu offer.
 *
 * Copy uses React Native's built-in clipboard module, which every Companion
 * binary ships, through `TurboModuleRegistry` (the `Clipboard` export of
 * `react-native` warns that it moved to a community package). When a build
 * has no clipboard module, the notice offers no Copy link button.
 *
 * @see {@link file://./link-actions.ts} tapped links
 * @see {@link file://./deep-links.ts} links the OS delivers
 */
import {
  Alert,
  Platform,
  ToastAndroid,
  TurboModuleRegistry,
  type TurboModule,
} from "react-native";
import * as Haptics from "expo-haptics";
import type { WebOnlyReason } from "./open-link";

/** The part of React Native's `Clipboard` native module the app uses. */
interface ClipboardModule extends TurboModule {
  setString(content: string): void;
}

const clipboard = TurboModuleRegistry.get<ClipboardModule>("Clipboard");

/** True when this build can copy a link. */
export const canCopyLinks = clipboard !== null && clipboard !== undefined;

/** What the web-only notice says, per reason. */
const WEB_ONLY_NOTICE: Readonly<
  Record<WebOnlyReason, { title: string; message: string }>
> = {
  "no-screen": {
    title: "Only on the web app",
    message:
      "This page is not in the app. Copy the link to open it in a browser where you are signed in to Shelf.",
  },
  "other-workspace": {
    title: "In another workspace",
    message:
      "This link is to a different workspace. Switch to that workspace to open it, or copy the link.",
  },
  "qr-unresolved": {
    title: "QR code not found",
    message:
      "This QR code is not linked to an asset or kit you can open in this workspace. Copy the link to open it in a browser where you are signed in to Shelf.",
  },
  "qr-bounced": {
    title: "Open this QR code on the web",
    message:
      "This QR code does not open in the app, and this phone sends its web page back to the app. Copy the link and open it in your browser.",
  },
};

/**
 * Copies the URL and confirms it with a haptic (iOS) or a toast (Android).
 *
 * @param url - The link's absolute URL.
 */
export function copyLink(url: string) {
  clipboard?.setString(url);
  if (Platform.OS === "android") {
    ToastAndroid.show("Link copied", ToastAndroid.SHORT);
  } else {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  }
}

/**
 * Explains that a Shelf page does not open in the app, offering to copy the
 * link.
 *
 * @param url - The link's absolute URL.
 * @param reason - Why the app cannot open it.
 */
export function showWebOnlyNotice(url: string, reason: WebOnlyReason) {
  const { title, message } = WEB_ONLY_NOTICE[reason];
  Alert.alert(title, message, [
    ...(canCopyLinks
      ? [{ text: "Copy link", onPress: () => copyLink(url) }]
      : []),
    { text: "OK", style: "cancel" as const },
  ]);
}
