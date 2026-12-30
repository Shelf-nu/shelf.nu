import { Platform } from "react-native";
import { Stack } from "expo-router";
import { contentColumnLayout } from "@/components/content-column";
import { useTheme } from "@/lib/theme-context";
import { fontSize } from "@/lib/constants";
import { bookingCommentsScreenId } from "@/lib/booking-comments-screen";

/**
 * Anchor this stack at its list screen so cross-tab / deep-link navigation
 * into a booking always leaves a back path to the bookings list.
 */
export const unstable_settings = { initialRouteName: "index" };

/**
 * Booking screens sit in the content column on wide windows, except the
 * scanner, whose camera uses the whole window. On iOS the Add-to-Booking modal
 * is left alone too: an iPad presents it as a sheet the system sizes for the
 * screen, so it needs no column of its own. Android presents it full screen,
 * so it takes the column like the rest.
 */
const BOOKINGS_SCREEN_LAYOUT = contentColumnLayout({
  except: Platform.OS === "ios" ? ["scan", "add-assets"] : ["scan"],
});

export default function BookingsLayout() {
  const { colors } = useTheme();

  return (
    <Stack
      screenLayout={BOOKINGS_SCREEN_LAYOUT}
      screenOptions={{
        headerStyle: { backgroundColor: colors.white },
        headerTitleStyle: {
          fontWeight: "600",
          fontSize: fontSize.xl,
          color: colors.foreground,
        },
        headerShadowVisible: false,
        headerTintColor: colors.foreground,
        headerBackButtonDisplayMode: "minimal",
        gestureEnabled: true,
      }}
    >
      <Stack.Screen name="index" options={{ title: "Bookings" }} />
      <Stack.Screen name="[id]" options={{ title: "Booking Details" }} />
      {/* One comments screen per booking: a link to another booking's
          comments opens on top, so Back returns to the comments before it. */}
      <Stack.Screen
        name="activity"
        options={{ title: "Comments" }}
        dangerouslySingular={bookingCommentsScreenId}
      />
      <Stack.Screen name="new" options={{ title: "New Booking" }} />
      <Stack.Screen name="edit" options={{ title: "Edit Booking" }} />
      <Stack.Screen
        name="scan"
        options={{ title: "Booking Scanner", headerShown: false }}
      />
      <Stack.Screen
        name="add-assets"
        options={{ title: "Add to Booking", presentation: "modal" }}
      />
    </Stack>
  );
}
