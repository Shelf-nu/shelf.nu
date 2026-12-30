/**
 * The app's one account-change counter.
 *
 * The access-token cache (`./client.ts`), the response cache (`./cache.ts`)
 * and the audit scan queue (`hooks/use-scan-queue.ts`) all ask the same
 * question: "is the account that started this work still the signed-in one?"
 * They read it from one instance of this counter, so they can never disagree.
 *
 * The counter moves when a different user (or nobody) is reported by an auth
 * event, when a session ends without one (a forced sign-out), and on a server
 * switch. A token refresh for the same user does not move it, and neither does
 * the first auth event of a new client after a switch (the switch itself
 * already moved it).
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it; the auth subscription and lifecycle hooks are injected.
 *
 * @see {@link file://./account-generation.test.ts}
 * @see {@link file://./auth-generation.ts} the counting rule
 */
import { callEach } from "../call-each";
import { createAuthGeneration } from "./auth-generation";

/** Read access to the account counter, as its consumers use it. */
export type AccountGeneration = {
  /** The current generation. */
  current: () => number;
  /**
   * Calls `listener` every time the generation moves.
   *
   * @param listener - Called with no arguments
   * @returns An unregister function
   */
  onChange: (listener: () => void) => () => void;
};

/**
 * Creates the counter and wires it to the app's lifecycle.
 *
 * @param options.subscribeAuth - Listens to the live client's auth events,
 *   reporting each event's user id (null when signed out); returns an
 *   unsubscribe function. Called again when a server switch replaces the
 *   client.
 * @param options.onSessionEnd - Registers a task for the end of any session
 * @param options.onServerChange - Registers a task for a server change
 *   notice, which also fires when only the server's display details change
 * @param options.currentClient - The live Supabase client; a server change
 *   that leaves it in place is not an account change of its own: a rename and a
 *   refreshed sign-in option change no session, and before a switch to another
 *   address on the same Supabase project `setActiveServer` has ended it, which
 *   `onSessionEnd` reports
 * @returns The counter
 */
export function createAccountGeneration({
  subscribeAuth,
  onSessionEnd,
  onServerChange,
  currentClient,
}: {
  subscribeAuth: (listener: (userId: string | null) => void) => () => void;
  onSessionEnd: (task: () => void) => void;
  onServerChange: (task: () => void) => void;
  currentClient: () => unknown;
}): AccountGeneration {
  const generation = createAuthGeneration();
  const listeners = new Set<() => void>();

  const notify = () => callEach(listeners);

  const observe = (userId: string | null) => {
    if (generation.observe(userId)) notify();
  };

  let unsubscribe = subscribeAuth(observe);
  let subscribedClient = currentClient();

  onServerChange(() => {
    // Only a rebuilt client is a new server session; a notice that leaves the
    // client in place changes nothing the counter stands for.
    if (currentClient() === subscribedClient) return;
    subscribedClient = currentClient();
    generation.bump();
    generation.forgetUser();
    unsubscribe();
    unsubscribe = subscribeAuth(observe);
    notify();
  });

  // A sign-out that had to delete the stored session itself emits no auth
  // event, so the end of every session moves the counter too.
  onSessionEnd(() => {
    generation.bump();
    notify();
  });

  return {
    current: () => generation.current(),
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
