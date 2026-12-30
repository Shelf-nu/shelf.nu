/**
 * The card that asks "What made you start on the free plan?", once per person,
 * during their first visit.
 *
 * It waits for a quiet moment: only on list pages, never on a form, and either
 * a few seconds after the first asset exists (when the "Asset created" toast,
 * which shares the corner, is gone) or a few minutes in without one. It never
 * appears behind a dialog or in a background tab. On a phone or a low window it
 * starts as a single button, and the page can always be scrolled clear of it.
 *
 * Who is asked is decided on the server; this only picks the moment, shows the
 * answers and reports back.
 *
 * @see {@link file://./../../modules/free-plan-question/service.server.ts}
 * @see {@link file://./../../routes/api+/user.free-plan-question.ts}
 * @see {@link file://./asset-import-card.tsx} shares the corner and the look
 */
import type { FormEvent, Ref } from "react";
import { useEffect, useReducer, useRef, useState } from "react";
import { CircleCheckIcon, XIcon } from "lucide-react";
import { useLocation } from "react-router";
import { useAutoFocus } from "~/hooks/use-auto-focus";
import { useToastOffset } from "~/hooks/use-toast-offset";
import {
  FREE_PLAN_REASONS,
  OTHER_REASON,
  REASON_DETAIL_MAX_LENGTH,
} from "~/modules/free-plan-question/schema";
import type { freePlanQuestionSchema } from "~/modules/free-plan-question/schema";
import type { FreePlanQuestionPayload } from "~/modules/free-plan-question/service.server";
import { readStorage, writeStorage } from "~/utils/browser-storage";
import { getValidationErrors } from "~/utils/http";
import type { DataOrErrorResponse } from "~/utils/http.server";
import { tw } from "~/utils/tw";
import Input from "../forms/input";
import { isCrispEnabled, openCrispChat } from "../marketing/crisp";
import { Button } from "../shared/button";

/** Shortest wait on a page, longer than the "Asset created" toast stays. */
export const SETTLE_MS = 4_000;

/** How long someone without an asset looks around before the question. */
export const ASK_WITHOUT_ASSET_AFTER_MS = 3 * 60_000;

/** How often the card looks whether its moment has come. */
const CHECK_EVERY_MS = 1_000;

/** An open dialog, sheet or popover of the app. Third-party widgets don't count. */
const OPEN_DIALOG =
  'dialog[open], [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]';

/**
 * Whether something keeps the person from seeing the card: another tab, or a
 * dialog on top of the page.
 */
function isInterrupted() {
  return (
    document.visibilityState !== "visible" ||
    document.querySelector(OPEN_DIALOG) !== null
  );
}

/**
 * When this person first looked around in the app. Kept in the browser, so
 * reloading the page doesn't start the wait again.
 *
 * @param userId - The signed-in user
 * @returns The stored moment, or now the first time
 */
function lookingAroundSince(userId: string) {
  const key = `freePlanQuestion:since:${userId}`;
  const stored = Number(readStorage(key));
  if (stored > 0) return stored;
  const now = Date.now();
  writeStorage(key, String(now));
  return now;
}

/** Pages that only list things, where a question interrupts nothing. */
const LIST_PAGES = new Set([
  "/assets",
  "/home",
  "/kits",
  "/categories",
  "/tags",
  "/locations",
  "/bookings",
]);

/** Where the card posts its reports. */
const ACTION_URL = "/api/user/free-plan-question";

/** What the endpoint says when an answer could not be saved. */
type ReportError = DataOrErrorResponse["error"];

/** How long a report may take. The card can't be used while it saves. */
export const REPORT_TIMEOUT_MS = 10_000;

/** Shown when the answer never reached the server. */
const UNREACHABLE = "We couldn't send your answer. Please try again.";

/**
 * Posts one report. Plain `fetch` rather than a fetcher: a dropped connection
 * in a fetcher replaces the whole page with the error screen, and a side
 * question must never do that. It also leaves the page's data alone.
 *
 * @param fields - The report, see `freePlanQuestionSchema`
 * @returns The endpoint's error, or null once it is stored
 * @throws When the server can't be reached, takes too long or doesn't answer with JSON
 */
async function sendReport(
  fields: Record<string, string>
): Promise<ReportError> {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.set(name, value);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REPORT_TIMEOUT_MS);
  try {
    const response = await fetch(ACTION_URL, {
      method: "POST",
      body,
      signal: controller.signal,
      // Lets the report finish when the person leaves right after it.
      keepalive: true,
    });
    const result = (await response.json()) as DataOrErrorResponse;
    return result.error ?? null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Posts a report nobody waits for, trying a second time when the first fails.
 * After that it gives up quietly: at worst the question shows once more.
 */
async function sendQuietly(fields: Record<string, string>) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (!(await sendReport(fields))) return;
    } catch {
      // Try again, or give up.
    }
  }
}

/** Below this the open card would cover most of the list behind it. */
const ROOMY_WINDOW = { width: 768, height: 800 };

/** What the card shows. `waiting` and `closed` show nothing. */
type Step = "waiting" | "small" | "answers" | "other" | "closed";

/** Everything that moves the card from one step to the next. */
type StepAction =
  | { type: "appear"; small: boolean }
  | { type: "open" }
  | { type: "choose_other" }
  | { type: "back" }
  | { type: "close" };

/**
 * Moves the card along. A card that already appeared or was closed never
 * appears again.
 */
function stepReducer(step: Step, action: StepAction): Step {
  switch (action.type) {
    case "appear":
      if (step !== "waiting") return step;
      return action.small ? "small" : "answers";
    case "open":
    case "back":
      return "answers";
    case "choose_other":
      return "other";
    case "close":
      return "closed";
  }
}

/**
 * The answers in a random order, so none gains from standing first. "Something
 * else" stays last.
 */
function shuffledReasons() {
  const reasons = FREE_PLAN_REASONS.filter((r) => r.value !== OTHER_REASON);
  for (let i = reasons.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [reasons[i], reasons[j]] = [reasons[j], reasons[i]];
  }
  return reasons;
}

/** Where saving the answer stands. */
type AnswerState =
  | { status: "idle" | "saving" | "saved" }
  | { status: "failed"; message: string; error: ReportError };

/** Props for {@link FreePlanQuestion}. */
type FreePlanQuestionProps = {
  /** From the layout loader; null when this person is not asked. */
  question: FreePlanQuestionPayload | null;
  /** True while another card holds the corner. */
  cornerTaken: boolean;
};

/**
 * Waits for the right moment, then shows the question.
 *
 * @param props - See {@link FreePlanQuestionProps}
 * @returns The card, or null while there is nothing to show
 */
export function FreePlanQuestion({
  question,
  cornerTaken,
}: FreePlanQuestionProps) {
  const { pathname } = useLocation();
  const [step, dispatch] = useReducer(stepReducer, "waiting");
  // Kept here, not in the card: the card leaves the screen on form pages, and
  // an answer can still be on its way then.
  const [answer, setAnswer] = useState<AnswerState>({ status: "idle" });
  const answered = answer.status === "saved";
  // Kept here too, so "Back" or a visit to a form page doesn't lose the text.
  const [draft, setDraft] = useState("");

  // `expiresInMs` counts from when the loader ran, so it is pinned to a moment.
  const expiresAtRef = useRef(0);
  useEffect(() => {
    if (question) expiresAtRef.current = Date.now() + question.expiresInMs;
  }, [question]);

  // Once an answer is stored, the loader stops offering the question. The card
  // still has to say thank you.
  const eligible = question !== null || answer.status === "saving" || answered;
  const hasAsset = question?.hasAsset ?? false;
  const userId = question?.userId;
  // The browser's storage can be missing, so the moment is remembered here too.
  const sinceRef = useRef<number | null>(null);
  const canShow =
    eligible && !cornerTaken && LIST_PAGES.has(pathname.replace(/\/$/, ""));

  useEffect(() => {
    if (!canShow || step !== "waiting" || !userId) return;
    let calmSince = Date.now();
    const check = () => {
      const now = Date.now();
      // A tab can stay open for days.
      if (now > expiresAtRef.current) return;
      if (isInterrupted()) {
        calmSince = now;
        return;
      }
      if (!hasAsset) {
        sinceRef.current ??= lookingAroundSince(userId);
        if (now - sinceRef.current < ASK_WITHOUT_ASSET_AFTER_MS) return;
      }
      if (now - calmSince < SETTLE_MS) return;
      clearInterval(timer);
      dispatch({
        type: "appear",
        small:
          window.innerWidth < ROOMY_WINDOW.width ||
          window.innerHeight < ROOMY_WINDOW.height,
      });
      void sendQuietly({
        intent: "shown",
        afterFirstAsset: String(hasAsset),
      });
    };
    // The first look comes from the timer: a dialog that mounts together with
    // the card isn't on the page yet.
    const timer = setInterval(check, CHECK_EVERY_MS);
    return () => clearInterval(timer);
    // `pathname` restarts the wait, so the card never greets a new page.
  }, [canShow, hasAsset, pathname, step, userId]);

  // Leaving the page ends the thank you.
  useEffect(() => {
    if (!answered) return;
    return () => dispatch({ type: "close" });
  }, [answered, pathname]);

  const submitAnswer = async (reason: string, detail?: string) => {
    setAnswer({ status: "saving" });
    try {
      const error = await sendReport({
        intent: "answer",
        afterFirstAsset: String(hasAsset),
        reason,
        ...(detail === undefined ? {} : { detail }),
      });
      setAnswer(
        error
          ? { status: "failed", message: error.message, error }
          : { status: "saved" }
      );
    } catch {
      setAnswer({ status: "failed", message: UNREACHABLE, error: null });
    }
  };

  if (!canShow || step === "waiting" || step === "closed") return null;

  return (
    <QuestionCard
      step={step}
      dispatch={dispatch}
      hasAsset={hasAsset}
      answer={answer}
      submitAnswer={submitAnswer}
      clearAnswer={() => setAnswer({ status: "idle" })}
      draft={draft}
      setDraft={setDraft}
    />
  );
}

/** Props for {@link QuestionCard}. */
type QuestionCardProps = {
  /** The visible step. */
  step: Exclude<Step, "waiting" | "closed">;
  /** Moves the card to another step. */
  dispatch: (action: StepAction) => void;
  /** Whether the workspace holds an asset, sent along with a close. */
  hasAsset: boolean;
  /** Where saving the answer stands. */
  answer: AnswerState;
  /** Saves an answer; `detail` is what they typed under "Something else". */
  submitAnswer: (reason: string, detail?: string) => Promise<void>;
  /** Forgets a failed answer and its message. */
  clearAnswer: () => void;
  /** What they typed so far under "Something else". */
  draft: string;
  /** Keeps what they type. */
  setDraft: (draft: string) => void;
};

/**
 * The card itself: the question, the typed answer, or the thank you.
 *
 * @param props - See {@link QuestionCardProps}
 */
function QuestionCard({
  step,
  dispatch,
  hasAsset,
  answer,
  submitAnswer,
  clearAnswer,
  draft,
  setDraft,
}: QuestionCardProps) {
  const cardRef = useToastOffset<HTMLElement>();
  const [reasons] = useState(shuffledReasons);
  const disabled = answer.status === "saving";
  const answered = answer.status === "saved";
  const failure = answer.status === "failed" ? answer : null;
  const detailError = getValidationErrors<typeof freePlanQuestionSchema>(
    failure?.error
  )?.detail?.message;

  // Focus follows the step, because the pressed button disappears or is
  // disabled. After a failed save it returns to what was pressed. Until they
  // press something, a card that comes back leaves the focus alone.
  const [pressed, setPressed] = useState<string | null>(null);
  const inputRef = useAutoFocus<HTMLTextAreaElement>({
    when: step === "other" && !disabled && pressed !== null,
  });
  const answerRef = useAutoFocus<HTMLButtonElement>({
    when: step === "answers" && !disabled && pressed !== null,
  });
  const thanksRef = useAutoFocus<HTMLDivElement>({
    when: answered && pressed !== null,
  });

  const submitOther = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setPressed(OTHER_REASON);
    void submitAnswer(OTHER_REASON, draft);
  };

  const close = () => {
    if (!answered) {
      void sendQuietly({
        intent: "close",
        afterFirstAsset: String(hasAsset),
      });
    }
    dispatch({ type: "close" });
  };

  return (
    <>
      {/* Room at the end of the page, as high as the card, so everything on it
          can be scrolled clear of the card. See `useToastOffset`. */}
      <div
        aria-hidden="true"
        className="h-[calc(var(--asset-import-card-offset,0px)+env(safe-area-inset-bottom))]"
      />
      <section
        ref={cardRef}
        aria-label="One quick question"
        className="fixed inset-x-[25px] bottom-[calc(25px+env(safe-area-inset-bottom)+var(--bottom-bar-height,0px))] z-40 max-h-[calc(100dvh-50px-var(--bottom-bar-height,0px))] overflow-y-auto rounded border border-gray-100 bg-white p-4 text-left shadow-xl md:inset-x-auto md:right-[25px] md:w-[340px]"
      >
        <div className="flex items-start justify-between gap-2">
          {answered ? (
            <div
              ref={thanksRef}
              tabIndex={-1}
              role="status"
              className="flex min-w-0 gap-2 focus:outline-none"
            >
              <CircleCheckIcon
                aria-hidden="true"
                className="size-5 shrink-0 text-success-600"
              />
              <div>
                <p className="text-sm font-semibold text-gray-900">
                  Thanks, that helps
                </p>
                <p className="text-sm text-gray-600">We won't ask again.</p>
              </div>
            </div>
          ) : (
            <div className="min-w-0">
              <p className="text-sm font-semibold text-gray-900">
                What made you start on the free plan?
              </p>
              <p className="text-sm text-gray-600">
                {step === "other"
                  ? "It helps us improve Shelf."
                  : "One tap. It helps us improve Shelf."}
              </p>
            </div>
          )}
          <button
            type="button"
            onClick={close}
            // A close that lands first would throw the answer away.
            disabled={disabled}
            aria-label="Close question"
            className={tw(
              "-mr-2 -mt-1.5 flex size-8 shrink-0 items-center justify-center rounded text-gray-500 hover:bg-gray-100 hover:text-gray-700 disabled:opacity-60",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
            )}
          >
            <XIcon className="size-4" aria-hidden="true" />
          </button>
        </div>

        {answered ? (
          isCrispEnabled() ? (
            <Button
              type="button"
              variant="secondary"
              width="full"
              className="mt-3"
              onClick={() => {
                openCrispChat();
                dispatch({ type: "close" });
              }}
            >
              Want help setting this up?
            </Button>
          ) : null
        ) : step === "small" ? (
          <Button
            type="button"
            variant="secondary"
            width="full"
            className="mt-3"
            onClick={() => {
              setPressed(reasons[0].value);
              dispatch({ type: "open" });
            }}
          >
            Pick an answer
          </Button>
        ) : step === "answers" ? (
          <div className="mt-3 flex flex-col gap-1.5">
            {reasons.map(({ value, label }) => (
              <AnswerButton
                key={value}
                ref={value === pressed ? answerRef : undefined}
                disabled={disabled}
                onClick={() => {
                  setPressed(value);
                  void submitAnswer(value);
                }}
              >
                {label}
              </AnswerButton>
            ))}
            <AnswerButton
              ref={pressed === OTHER_REASON ? answerRef : undefined}
              disabled={disabled}
              onClick={() => {
                setPressed(OTHER_REASON);
                clearAnswer();
                dispatch({ type: "choose_other" });
              }}
            >
              Something else
            </AnswerButton>
          </div>
        ) : (
          <form onSubmit={submitOther} className="mt-3">
            <Input
              ref={inputRef}
              name="detail"
              label="Tell us in a few words"
              inputType="textarea"
              rows={3}
              characterLimit={REASON_DETAIL_MAX_LENGTH}
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value);
                // The message was about the text as it was.
                if (failure) clearAnswer();
              }}
              required
              autoComplete="off"
              error={detailError}
            />
            <div className="mt-3 flex gap-2">
              <Button
                type="button"
                variant="secondary"
                disabled={disabled}
                onClick={() => {
                  clearAnswer();
                  dispatch({ type: "back" });
                }}
              >
                Back
              </Button>
              <Button type="submit" disabled={disabled}>
                {disabled ? "Sending..." : "Send"}
              </Button>
            </div>
          </form>
        )}

        {failure && !detailError ? (
          <p role="alert" className="mt-2 text-sm text-error-600">
            {failure.message}
          </p>
        ) : null}
      </section>
    </>
  );
}

/** One answer, full width so it is easy to tap. */
function AnswerButton({
  children,
  disabled,
  onClick,
  ref,
}: {
  /** The answer's text. */
  children: string;
  /** True while an answer is being saved. */
  disabled: boolean;
  /** Called when the person picks it. */
  onClick: () => void;
  /** Set on the answer that takes focus. */
  ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={ref}
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={tw(
        "w-full rounded border border-gray-200 bg-white px-3 py-2.5 text-left text-sm font-medium text-gray-700 hover:bg-gray-50 md:py-1.5",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 disabled:opacity-60"
      )}
    >
      {children}
    </button>
  );
}
