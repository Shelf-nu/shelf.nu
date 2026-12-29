/**
 * Auth state for the whole app: the Supabase session, sign-in, sign-out, and
 * the second sign-in step (the code from an authenticator app).
 *
 * A session that still owes that code is held here but never handed out:
 * `session` and `user` stay null and `mfaPending` is true, so nothing keyed on
 * a signed-in person (workspaces, push registration, the tabs) runs, and the
 * root layout shows the code screen. The server refuses such a session on
 * every mobile route except the push-token delete a sign-out sends.
 *
 * @see {@link file://./mfa.ts} when a code is owed, and checking it
 * @see {@link file://../app/_layout.tsx} the navigation guard
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { Session, User } from "@supabase/supabase-js";
import {
  endSessionOnDevice,
  getServerVersion,
  signOutMayClearState,
  runBeforeSessionEnd,
  subscribeToServerChange,
} from "./server";
import { reportSignOutIncomplete } from "./sentry";
import {
  blockStoredSession,
  checkAccessToken,
  currentSessionStorageKey,
  getSupabase,
  getSupabaseClientUrl,
  persistedSessionRemover,
  prepareStoredSessionForSignIn,
} from "./supabase";
import { signInWithPreparedSession } from "./session-storage";
import { onForbidden } from "./api/forbidden";
import { onAuthError } from "./api/auth-error";
import {
  createSecondStepRecheck,
  SECOND_STEP_RECHECK_GAP_MS,
  secondStepOwed,
} from "./mfa";
import {
  accessTokenExpired,
  SESSION_END_CHECK_GAP_MS,
  userCheckShowsSessionEnded,
} from "./session-ended";

/**
 * Where the signed-in session stands on the second sign-in step: being
 * checked, still owing the code, or through (also the value for a session
 * that needs no code, and for no session at all).
 */
type SecondStep = "checking" | "owed" | "done";

/** What `signIn` resolves with. */
type SignInResult = {
  error: string | null;
  /** True when the password was right and the code is still owed. */
  mfaRequired: boolean;
};

type AuthState = {
  /**
   * The session of a fully signed-in person. Null while signed out, and also
   * while the session still owes the code from an authenticator app or is
   * being checked for it.
   */
  session: Session | null;
  /** The user of {@link AuthState.session}, under the same rule. */
  user: User | null;
  /**
   * True while the session is restored on launch, and while a newly signed-in
   * session is checked for the second step.
   */
  isLoading: boolean;
  /**
   * Signed in with a password, but the code from an authenticator app is still
   * owed. The root layout shows the code screen and nothing else.
   */
  mfaPending: boolean;
  /**
   * Signs in with a password against the ACTIVE server.
   *
   * Which server that is was decided earlier and explicitly, through the
   * connect flow; nothing here inspects the email to choose one.
   */
  signIn: (email: string, password: string) => Promise<SignInResult>;
  /**
   * Signs out on this device. Completes for a session that still owes the
   * code too: the server allows the one call it makes for such a session.
   */
  signOut: () => Promise<void>;
};

const AuthContext = createContext<AuthState | undefined>(undefined);

/**
 * Provides {@link useAuth} to the app.
 *
 * @param props.children - The app below the provider
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  /** The Supabase session, whatever its second step. Never handed out raw. */
  const [session, setSession] = useState<Session | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [secondStep, setSecondStepState] = useState<SecondStep>("done");
  /** The second step as last set, readable inside a running check. */
  const secondStepRef = useRef<SecondStep>("done");
  const setSecondStep = useCallback((next: SecondStep) => {
    secondStepRef.current = next;
    setSecondStepState(next);
  }, []);
  /** Numbers each second-step check, so only the latest one lands. */
  const secondStepChecksRef = useRef(0);
  /** The user the second step was last decided for. */
  const secondStepUserRef = useRef<string | null>(null);
  /** The live session, readable from listeners registered once. */
  const sessionRef = useRef<Session | null>(null);
  sessionRef.current = session;

  /**
   * Decides the second step for a session and stores the answer.
   *
   * A session for a different user than last time starts as "checking", so
   * it is not handed out before the answer. A session for the same user (a
   * token refresh, the code just verified) keeps its current state while the
   * check runs, so the app does not flicker. The answer of a check that a
   * newer one overtook is dropped.
   *
   * A lookup that cannot tell lets a person's first session through (the
   * server still refuses it if a code is owed), but never lifts a code that
   * is already owed for the same person.
   *
   * @param next - The session to decide for, or null when signed out
   * @param options.fresh - Ask the server for the person's authenticators
   * @returns Whether the code is owed
   */
  const decideSecondStep = useCallback(
    async (
      next: Session | null,
      options: { fresh?: boolean } = {}
    ): Promise<boolean> => {
      const check = ++secondStepChecksRef.current;
      const userId = next?.user.id ?? null;
      if (!next) {
        secondStepUserRef.current = null;
        setSecondStep("done");
        return false;
      }
      if (secondStepUserRef.current !== userId) {
        secondStepUserRef.current = userId;
        setSecondStep("checking");
      }
      const answer = await secondStepOwed(next, options);
      const owed =
        answer === "owed" ||
        (answer === "unknown" && secondStepRef.current === "owed");
      if (check === secondStepChecksRef.current) {
        setSecondStep(owed ? "owed" : "done");
      }
      return owed;
    },
    [setSecondStep]
  );
  /** Counts sign-ins, so a sign-out can tell whether one happened meanwhile. */
  const signInsRef = useRef(0);

  // Changes whenever the app switches servers. The session effect below keys
  // off it so it re-reads and re-subscribes against the REBUILT Supabase
  // client — a `[]` dep array would leave it bound to the discarded one.
  const [serverVersion, setServerVersion] = useState(() => getServerVersion());

  // The client the session state below belongs to. A server switch that
  // rebuilds it starts from a clean, loading state: a forced teardown emits no
  // SIGNED_OUT, so the outgoing session would otherwise stay on screen against
  // the new server until the new client answers. A notice that keeps the
  // client (a rename, refreshed sign-in options) changes no session.
  const sessionClientRef = useRef(getSupabase());

  useEffect(
    () =>
      subscribeToServerChange(() => {
        const client = getSupabase();
        if (client !== sessionClientRef.current) {
          sessionClientRef.current = client;
          setSession(null);
          void decideSecondStep(null);
          setIsLoading(true);
        }
        setServerVersion(getServerVersion());
      }),
    [decideSecondStep]
  );

  useEffect(() => {
    const client = getSupabase();

    // Restoring a session is asynchronous, and connecting to another server
    // rebuilds the client while that read is still in flight. Whatever the
    // OUTGOING client answers describes a server the app has already left, so
    // it must not reach state: it would show the user as signed in to an
    // instance that every subsequent request now bypasses. The re-run for the
    // new server reports its own session and its own loading state.
    let isCurrentServer = true;

    client.auth
      .getSession()
      .then(async ({ data: { session } }) => {
        if (!isCurrentServer) return;
        setSession(session);
        // Read from the stored session: no network on launch. A code added
        // on the web since it was stored shows up through a refused request
        // (see the refusal listener below).
        await decideSecondStep(session);
      })
      .catch((err) => {
        if (__DEV__) console.error("Failed to restore session:", err);
      })
      .finally(() => {
        if (isCurrentServer) setIsLoading(false);
      });

    const {
      data: { subscription },
    } = client.auth.onAuthStateChange((event, session) => {
      // An empty first event says no more than the read above, and can arrive
      // after a sign-in: supabase-js sends it once it stops retrying a refresh.
      if (event === "INITIAL_SESSION" && !session) return;
      // A forced sign-out stops background token refresh; every sign-in
      // starts it again.
      if (event === "SIGNED_IN") {
        signInsRef.current += 1;
        void client.auth.startAutoRefresh();
      }
      setSession(session);
      // Every event can move the second step: a sign-in, the code verified
      // (`MFA_CHALLENGE_VERIFIED`), a refresh that brings a newer user.
      void decideSecondStep(session);
    });

    return () => {
      isCurrentServer = false;
      subscription.unsubscribe();
    };
  }, [serverVersion, decideSecondStep]);

  // A refused request can mean the session owes the code: an authenticator
  // added on the web after this session was stored. Ask the server, since the
  // stored copy of the user does not know yet. A burst of refusals costs one
  // lookup, plus one more after the gap when refusals kept coming.
  useEffect(() => {
    const recheck = createSecondStepRecheck({
      gapMs: SECOND_STEP_RECHECK_GAP_MS,
      run: async () => {
        const current = sessionRef.current;
        if (!current) return;
        await decideSecondStep(current, { fresh: true });
      },
    });
    const unsubscribe = onForbidden(recheck.request);
    return () => {
      unsubscribe();
      recheck.cancel();
    };
  }, [decideSecondStep]);

  const signIn = useCallback(
    async (email: string, password: string): Promise<SignInResult> => {
      // Authenticates against the ACTIVE server, whichever that is. Choosing
      // the server is a separate, explicit act (`resolveServerForDomain`), so
      // nothing here inspects the email: a login is only ever sent where the
      // user already connected the app.
      //
      // A session a past sign-out could not delete stays refused until it is
      // verifiably removed (`prepareStoredSessionForSignIn`).
      const serverAtStart = getServerVersion();
      const result = await signInWithPreparedSession({
        prepare: prepareStoredSessionForSignIn,
        serverUnchanged: () => getServerVersion() === serverAtStart,
        signIn: async (): Promise<SignInResult> => {
          const { data, error } = await getSupabase().auth.signInWithPassword({
            email,
            password,
          });
          if (error) return { error: error.message, mfaRequired: false };
          // Decided before resolving, so the caller's spinner covers the
          // check and the session is never handed out before the answer.
          const mfaRequired = await decideSecondStep(data.session);
          return { error: null, mfaRequired };
        },
      });
      return {
        error: result.error,
        mfaRequired: "mfaRequired" in result ? result.mfaRequired : false,
      };
    },
    [decideSecondStep]
  );

  // Signing out deliberately KEEPS the active server: the user almost always
  // signs back into the same instance, and re-entering the domain every time
  // would be busywork. Returning to Shelf Cloud is an explicit action,
  // `disconnectFromServer`, surfaced on the login screen and in Settings.
  //
  // The before-session-end tasks run first, while the token still works: they
  // forget this device for push, so a shared phone stops receiving the
  // previous person's notifications.
  //
  // Sign-out always clears the signed-in state here, so the person reaches the
  // login screen even when the server cannot be reached. `endSessionOnDevice`
  // tries a server revoke, then a local sign-out, then deletes the stored
  // session itself; a forced delete emits no auth event, which is why the state
  // is cleared here. When the stored session cannot be confirmed gone, it is
  // blocked from being restored ("incomplete"), or blocked only for this app
  // run when the block cannot be stored ("unprotected"), and both are reported.
  const signOut = useCallback(async () => {
    // Bound to the session being signed out before anything awaits: a server
    // switch while the before-session-end tasks run must not make this
    // teardown act on the new server's client or session.
    const client = getSupabase();
    const removeStoredSession = persistedSessionRemover();
    const serverAtStart = getServerVersion();
    const serverUrlAtStart = getSupabaseClientUrl();
    const storageKeyAtStart = currentSessionStorageKey();
    const signInsAtStart = signInsRef.current;

    await runBeforeSessionEnd();
    // Someone signed in while the before-session-end tasks ran (the login
    // screen is reachable once Supabase has dropped an ended session). Ending
    // "this" session now would revoke theirs on the same client.
    if (signInsRef.current !== signInsAtStart) return;
    const outcome = await endSessionOnDevice(client, removeStoredSession, {
      stillCurrent: () => getServerVersion() === serverAtStart,
      // A stored session that survives every delete is refused from then on,
      // so a restart cannot restore the previous person.
      blockStoredSession: async () =>
        storageKeyAtStart ? blockStoredSession(storageKeyAtStart) : false,
    });
    if (outcome === "incomplete" || outcome === "unprotected") {
      reportSignOutIncomplete(serverUrlAtStart, {
        blockStored: outcome === "incomplete",
      });
    }

    // A forced sign-out emits no auth event, so the state is cleared here,
    // unless someone signed in or the server changed while it ran.
    if (
      signOutMayClearState(
        { signIns: signInsAtStart, serverVersion: serverAtStart },
        { signIns: signInsRef.current, serverVersion: getServerVersion() }
      )
    ) {
      setSession(null);
      void decideSecondStep(null);
    }
  }, [decideSecondStep]);

  // A request the server could not authenticate (401) usually means the
  // session was ended elsewhere, such as a backup code used on the web. The
  // access token stays valid until it expires, so only a sign-out takes the
  // person to the login screen. Supabase is asked about the same token first,
  // through a client that cannot touch the live session (see
  // lib/session-ended.ts and `checkAccessToken`): a refusal
  // confirms the session is gone, while a network failure, a server error,
  // or an accepted token leaves the person signed in. A token at its expiry
  // is left to the normal refresh. A burst of refusals costs one check,
  // folded the same way as the second-step re-check.
  useEffect(() => {
    const check = createSecondStepRecheck({
      gapMs: SESSION_END_CHECK_GAP_MS,
      run: async () => {
        const current = sessionRef.current;
        if (!current || accessTokenExpired(current.expires_at, Date.now())) {
          return;
        }
        const checkedToken = current.access_token;
        const serverAtStart = getServerVersion();
        const signInsAtStart = signInsRef.current;
        const { error } = await checkAccessToken(checkedToken);
        if (!userCheckShowsSessionEnded(error)) return;
        // The answer is about the checked token only. A sign-in, a server
        // switch or a token refresh during the check means the live session
        // is no longer that one, and the answer says nothing about it.
        const live = sessionRef.current;
        if (
          getServerVersion() !== serverAtStart ||
          signInsRef.current !== signInsAtStart ||
          live?.access_token !== checkedToken ||
          accessTokenExpired(live.expires_at, Date.now())
        ) {
          return;
        }
        await signOut();
      },
    });
    const unsubscribe = onAuthError(check.request);
    return () => {
      unsubscribe();
      check.cancel();
    };
  }, [signOut]);

  const value = useMemo(() => {
    const fullySignedIn = session && secondStep === "done" ? session : null;
    return {
      session: fullySignedIn,
      user: fullySignedIn?.user ?? null,
      isLoading: isLoading || (session !== null && secondStep === "checking"),
      mfaPending: session !== null && secondStep === "owed",
      signIn,
      signOut,
    };
  }, [session, secondStep, isLoading, signIn, signOut]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/**
 * Reads the auth state.
 *
 * @returns The state of the nearest {@link AuthProvider}
 * @throws {Error} When called outside an `AuthProvider`
 */
export function useAuth(): AuthState {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within AuthProvider");
  }
  return context;
}
