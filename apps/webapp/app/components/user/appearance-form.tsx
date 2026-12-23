/**
 * AppearanceForm
 *
 * Account-settings Card where a person picks Light, Dark or Auto for the web
 * app. Each choice shows a small picture of the app in that theme. A pick
 * saves at once: the radio submits through a keyed fetcher, the document
 * applies the pick before the server answers (see `root.tsx`), and the
 * action stores it in a cookie under the `updateAppearance` intent.
 *
 * A save that fails leaves the card in place (see
 * `keepAppearanceOnSaveFailure`): the page keeps the last confirmed theme,
 * the card says the pick could not be confirmed, and Try again sends the
 * same pick once more.
 *
 * @see {@link file://../../routes/_layout+/account-details.general.tsx}
 * @see {@link file://../../utils/theme.ts}
 */
import { useState } from "react";
import { useFetcher, useRouteLoaderData } from "react-router";
import { z } from "zod";
import { Button } from "~/components/shared/button";
import { Card } from "~/components/shared/card";
import { useDisabled } from "~/hooks/use-disabled";
import type { loader as rootLoader } from "~/root";
import type { UserPageActionData } from "~/routes/_layout+/account-details.general";
import { getValidationErrors } from "~/utils/http";
import { getScanSubmitFailure } from "~/utils/scan-submit-failure";
import type { ThemePreference } from "~/utils/theme";
import {
  APPEARANCE_FETCHER_KEY,
  parseThemePreference,
  themePreferenceSchema,
  UPDATE_APPEARANCE_INTENT,
} from "~/utils/theme";
import { tw } from "~/utils/tw";

/** Server-and-client schema for the appearance form. */
export const AppearanceFormSchema = z.object({
  theme: themePreferenceSchema,
});

/** Words for each choice. */
const CHOICES: Record<ThemePreference, { label: string; hint: string }> = {
  light: { label: "Light", hint: "Always light" },
  dark: { label: "Dark", hint: "Always dark" },
  auto: { label: "Auto", hint: "Follows your device" },
};

/**
 * A miniature of the app: a sidebar, a header bar and two content lines. The
 * theme comes from the wrapper class (`theme-light` or `dark`), which sets the
 * colour variables for everything inside, so the picture shows that theme
 * whatever the page around it uses.
 *
 * @param props.className - `theme-light` or `dark`, plus layout classes
 */
function ThemeMiniature({ className }: { className: string }) {
  return (
    <div className={tw("flex h-full bg-canvas", className)}>
      <div className="w-1/4 border-r border-gray-200 bg-surface p-1.5">
        <div className="mb-1 h-1.5 w-full rounded-sm bg-primary-500" />
        <div className="mb-1 h-1 w-3/4 rounded-sm bg-gray-300" />
        <div className="h-1 w-2/3 rounded-sm bg-gray-300" />
      </div>
      <div className="flex-1 p-1.5">
        <div className="mb-1.5 h-1.5 w-1/2 rounded-sm bg-gray-700" />
        <div className="rounded-sm border border-gray-200 bg-surface p-1">
          <div className="mb-1 h-1 w-full rounded-sm bg-gray-200" />
          <div className="h-1 w-2/3 rounded-sm bg-gray-200" />
        </div>
      </div>
    </div>
  );
}

/**
 * The picture for one choice. Auto shows light and dark side by side.
 *
 * @param props.preference - The choice to picture
 */
function ThemePreview({ preference }: { preference: ThemePreference }) {
  if (preference === "auto") {
    return (
      <div className="relative h-full">
        <ThemeMiniature className="theme-light" />
        <div
          className="absolute inset-0"
          style={{ clipPath: "polygon(55% 0, 100% 0, 100% 100%, 45% 100%)" }}
        >
          <ThemeMiniature className="dark" />
        </div>
      </div>
    );
  }
  return (
    <ThemeMiniature
      className={preference === "dark" ? "dark" : "theme-light"}
    />
  );
}

/**
 * Appearance settings Card.
 *
 * @returns The card with the three theme choices
 */
export function AppearanceForm() {
  const fetcher = useFetcher<UserPageActionData>({
    key: APPEARANCE_FETCHER_KEY,
  });
  const rootData = useRouteLoaderData<typeof rootLoader>("root");
  const disabled = useDisabled(fetcher);
  /** The last confirmed theme, which the page keeps after a failed save. */
  const saved = parseThemePreference(rootData?.theme);
  const current = parseThemePreference(fetcher.formData?.get("theme") ?? saved);
  /** The last pick sent, so Try again can send it once more. */
  const [attempted, setAttempted] = useState<ThemePreference | null>(null);

  // The root layout keeps this keyed fetcher mounted for the whole page, so
  // its last response outlives the card. Only a pick sent from this card's
  // visit gets an answer here; `attempted` starts empty on every visit.
  // `useFetcherOutcomeSinceOpen` gives only a status and a message, and the
  // card needs the raw answer (the field error and the save-failure shape).
  const answered = attempted !== null ? fetcher.data : undefined;
  // The pick is checked on the server only; its field error shows here.
  const validationErrors = getValidationErrors<typeof AppearanceFormSchema>(
    answered?.error
  );
  // A save that got no answer, or one the server answered with an error of
  // its own. Neither saved the pick.
  const saveFailed =
    fetcher.state === "idle" &&
    (getScanSubmitFailure(answered) !== null ||
      (Boolean(answered?.error) && !validationErrors));
  const errorId = validationErrors?.theme
    ? "appearance-error"
    : saveFailed
    ? "appearance-save-error"
    : null;

  /** Sends a pick to the settings action. */
  function save(theme: ThemePreference) {
    setAttempted(theme);
    void fetcher.submit(
      {
        intent: UPDATE_APPEARANCE_INTENT,
        type: UPDATE_APPEARANCE_INTENT,
        theme,
      },
      { method: "post" }
    );
  }

  return (
    <Card className="my-0">
      <div className="mb-6">
        <h3 id="appearance-heading" className="text-text-lg font-semibold">
          Appearance
        </h3>
        <p id="appearance-description" className="text-sm text-gray-600">
          Choose how Shelf looks in this browser. Printed and emailed documents
          always stay light.
        </p>
      </div>
      <fetcher.Form
        method="post"
        onChange={(event) => {
          const picked = new FormData(event.currentTarget).get("theme");
          save(parseThemePreference(picked));
        }}
      >
        <input type="hidden" name="intent" value={UPDATE_APPEARANCE_INTENT} />
        <input type="hidden" name="type" value={UPDATE_APPEARANCE_INTENT} />
        <fieldset
          aria-labelledby="appearance-heading"
          aria-describedby={
            errorId
              ? `appearance-description ${errorId}`
              : "appearance-description"
          }
          className="grid grid-cols-1 gap-4 sm:grid-cols-3"
        >
          {(Object.keys(CHOICES) as ThemePreference[]).map((preference) => {
            const checked = current === preference;
            return (
              <label
                key={preference}
                className={tw(
                  "group cursor-pointer rounded-lg border-2 p-2 transition-colors focus-within:ring-2 focus-within:ring-primary-300",
                  checked
                    ? "border-primary-500"
                    : "border-gray-200 hover:border-gray-300"
                )}
              >
                <input
                  type="radio"
                  name="theme"
                  value={preference}
                  checked={checked}
                  // why: the form's onChange submits the pick, so the radio
                  // itself has no handler of its own.
                  readOnly
                  className="sr-only"
                />
                <div
                  aria-hidden="true"
                  className="h-20 overflow-hidden rounded-md border border-gray-200"
                >
                  <ThemePreview preference={preference} />
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    className={tw(
                      "flex size-4 shrink-0 items-center justify-center rounded-full border",
                      checked
                        ? "border-primary-500 bg-primary-500"
                        : "border-gray-300 bg-white"
                    )}
                  >
                    {checked ? (
                      <span className="size-1.5 rounded-full bg-always-white" />
                    ) : null}
                  </span>
                  <span className="text-sm font-medium text-gray-900">
                    {CHOICES[preference].label}
                  </span>
                  <span className="text-sm text-gray-600">
                    {CHOICES[preference].hint}
                  </span>
                </div>
              </label>
            );
          })}
        </fieldset>
        {validationErrors?.theme ? (
          <p
            id="appearance-error"
            role="alert"
            className="mt-2 text-sm text-error-500"
          >
            {validationErrors.theme.message}
          </p>
        ) : null}
        {saveFailed && !validationErrors?.theme ? (
          <div
            id="appearance-save-error"
            role="alert"
            className="mt-3 flex flex-wrap items-center gap-3 rounded-md border border-error-300 bg-error-25 p-3"
          >
            <p className="text-sm text-error-700">
              {attempted
                ? `Could not confirm that ${CHOICES[attempted].label} was saved.`
                : "Could not confirm the save."}{" "}
              Shelf is showing {CHOICES[saved].label}, your last confirmed
              choice. Check your connection and try again.
            </p>
            {attempted ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={disabled}
                onClick={() => save(attempted)}
              >
                Try again
              </Button>
            ) : null}
          </div>
        ) : null}
      </fetcher.Form>
    </Card>
  );
}
