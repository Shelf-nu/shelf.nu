import { useState, useEffect } from "react";
import { Redirect } from "expo-router";
import { useAuth } from "@/lib/auth-context";
import { getStartPage, getStartPageRoute } from "@/lib/start-page";

/**
 * The app's entry route: sends a fully signed-in person to their start page,
 * a person who still owes the code from an authenticator app to the code
 * screen, and everyone else to the sign-in screen.
 *
 * @returns A redirect once the start page preference is read
 */
export default function Index() {
  const { session, mfaPending } = useAuth();
  const [startRoute, setStartRoute] = useState<string | null>(null);

  useEffect(() => {
    getStartPage().then((page) => setStartRoute(getStartPageRoute(page)));
  }, []);

  // Wait for start page preference to resolve (splash covers this)
  if (!startRoute) return null;

  if (session) {
    return <Redirect href={startRoute as any} />;
  }

  if (mfaPending) {
    return <Redirect href="/(auth)/mfa" />;
  }

  return <Redirect href="/(auth)/login" />;
}
