# Multi-factor authentication

Two-factor authentication (2FA) is an optional second sign-in step. A user who
turns it on enters a 6-digit code from an authenticator app after their first
sign-in step, so a stolen or guessed password is not enough to get in.

- It uses authenticator apps (TOTP) through Supabase Auth. There is no SMS and
  no email code as a second step.
- It is per user and opt-in.
- Users who sign in with single sign-on (SSO) are never asked by Shelf: their
  identity provider owns that step, and they do not see the Security settings.

## For users

### Turning it on

1. Open **Account settings** and go to the **Security** tab.
2. Choose **Set up authenticator app** and select **Email me a code**. Shelf
   emails a 6-digit code to the account address. Enter it, and give the
   authenticator a name.
3. Scan the QR code (or type the manual key) into an authenticator app. The app
   lists the entry as "Shelf".
4. Enter the 6-digit code the app shows to confirm.
5. Shelf shows ten backup codes once. Save them somewhere safe.

Shelf also offers this setup once, right after onboarding, with a clear skip.

### The reminder after sign-in

People who never open the Security tab would not learn two-factor exists, so
the app asks them. A dialog ("Protect your account with two-factor") shows on
the first page after sign-in to people who have no authenticator, whether they
signed in with a password or an emailed code. SSO users are never asked, and it
never shows on the Security tab itself.

| Answer                  | What happens                                                       |
| ----------------------- | ------------------------------------------------------------------ |
| **Set up two-factor**   | Opens the Security tab. Asked again after a day if not finished.   |
| **Not now** (or Escape) | Hidden for 7 days.                                                 |
| **Don't ask again**     | Never shown again. Offered once the person has answered it before. |

The dialog closes only once the answer is saved; if saving fails it says so and
the person can try again. Skipping the onboarding step counts as **Not now**.

The answers live in the `AccountSetupReminder` table, one row per user and kind
(`TWO_FACTOR` today), so they apply on every browser. They are kept off the
`User` row on purpose: other members' pages load whole user rows, and these
answers say who has not set up two-factor. See
`app/modules/auth/mfa/setup-prompt.server.ts`.

The check runs in the app layout, so it is kept cheap:

- Sessions that already passed the second step, and SSO sign-ins, are ruled
  out from the session itself, with no lookup.
- While the reminder is hidden, the `account-setup-reminder` cookie (HttpOnly,
  signed with `SESSION_SECRET`, holding the user id and the date) tells the
  layout to skip the database until that date. An edited cookie is ignored.
  The table stays the source of truth: a browser without the cookie reads the
  row once and gets the cookie.
- Someone with an authenticator whose session predates it (opened before the
  setup on another device) is found by the Supabase check below; that answer is
  remembered in the cookie for one day only, so removing the authenticator
  brings the reminder back within a day.
- Only when the reminder would show does the app ask Supabase whether an
  authenticator exists. That call gives up after 1.5 seconds and hides the
  reminder for that page instead of holding it.

The emailed code is asked for only when the user has no authenticator yet. It
proves that the person adding the first authenticator can read the account's
mailbox, so an unattended or copied browser session is not enough to take over
sign-in. The code works once, for 10 minutes, and a new one can be sent once a
minute. It needs working outgoing email, as sign-up does.

Emailed codes live in the `AccountConfirmationCode` table, one row per user and
purpose, never in the session cookie, so replaying an old cookie can neither
send more emails nor reuse a code. Only a keyed hash of each code is stored.

- The minute between two codes counts from the last send, whether or not that
  code was used: a used code keeps its row, marked spent.
- Five wrong entries per user and purpose, counted across new codes, stop
  code entry: the code is refused even when right, and the next code can be
  sent 15 minutes after the last one. Asking for a new code does not reset the
  count, so it never buys more guesses; a right code or the end of the 15
  minutes does. This count is separate from the
  [wrong-code limit](#wrong-code-limit) on authenticator codes, so a mistyped
  emailed code never locks two-factor sign-in.

See `app/modules/auth/confirmation-code.server.ts`.

### Changing the account email

Changing the email address in **Account details > General** needs two codes:
one for the new address, which Supabase generates, and one for the current
address, which Shelf generates. Shelf sends both emails through its own mail
setup. So a signed-in session alone cannot move an account to an address its
owner does not hold, and from there take it over with a password reset. The
current-address code is bound to the requested new address, works for 10
minutes, has the same five-try limit as the setup code, and new codes can be
requested once a minute. Once the change is done, the old address gets a
notice naming the new one. The emails are in
`app/emails/account-email-change.tsx`.

### Adding and removing authenticators

A user can have several authenticators, and any of them is accepted at
sign-in. Adding another authenticator, or removing one, needs a current code
from an authenticator the user already has. Removing the last authenticator
turns two-factor off and deletes the backup codes.

### Backup codes

- Ten codes per set, each usable once, shown once as `XXXXX-XXXXX`.
- They are stored hashed. The Security tab shows how many are left and can
  generate a new set (which replaces the old one and needs a current code).
- A backup code is a way out for a lost phone, not a second factor. Using one
  **removes every authenticator, ends all sessions and turns two-factor off**.
  The user is sent to the login page and can sign in with their first step
  alone, then set two-factor up again.

### Emails

Shelf emails the user when an authenticator is added or removed, when backup
codes are regenerated, when a backup code is used, and when support resets
their two-factor setup. The template is `app/emails/mfa-changed.tsx` and the
sender is `app/modules/auth/mfa/notify.server.ts`. A mail failure is logged and
never blocks the action.

## How sign-in works

Every web sign-in (password, email code, invite, SSO) ends in one shared step,
`completeSignIn` in `apps/webapp/app/modules/auth/mfa/complete-sign-in.server.ts`:

1. The visitor completes the first step: password, email code, invite or SSO.
2. The route hands the session Supabase issued to `completeSignIn`.
3. If the user has no authenticator, or the sign-in is an SSO sign-in, or the
   session is already strong enough, the session becomes the full session and
   the visitor goes to their destination.
4. Otherwise the session is parked in a separate `pendingAuth` slot of the
   session cookie and the visitor is sent to `/mfa-challenge`
   (`apps/webapp/app/routes/_auth+/mfa-challenge.tsx`).
5. A correct code gives Supabase's upgraded session, whose new tokens replace
   the pending ones as the full session. A backup code does what is described
   above instead.

The pending slot grants nothing: `protect()`, `isAuthenticated` and
`getSession()` never read it. It expires 10 minutes after it is created, after
which the visitor starts again from the login page.

"Strong enough" is decided in one place,
`apps/webapp/app/modules/auth/mfa/assurance.server.ts`. All Supabase MFA calls
live in `factors.server.ts` in the same folder.

## Wrong-code limit

Five wrong codes on Shelf's web code screens (the sign-in code page and the
Security tab) lock code entry on those screens for that user for 15 minutes.
The count is shared by authenticator codes and backup codes, is reset by a
correct one, and is taken before the code is checked. Codes Shelf emails (for a
first authenticator or an email change) have their own count on the code
instead, so they neither add to this one nor reset it. A check that fails
without an answer (Supabase down or rate limited) gives its attempt back, so an
outage does not lock anyone out. The count is stored in the
database, so it holds across browsers and server instances: the `MfaCodeLock`
table, handled by `apps/webapp/app/modules/auth/mfa/attempts.server.ts`.

The mobile app checks codes with Supabase directly, so this lock does not count
or stop its attempts. Those are limited by Supabase's own rate limits.

Supabase applies its own rate limits to authentication requests as well.

## The mobile app

- The companion app asks for the code right after the password. The code is
  checked with Supabase from the device. Setting up two-factor and backup codes
  stay on the web: the app's settings link to the web Security tab. The
  sign-in code lives in `apps/companion/lib/` and the screens in
  `apps/companion/app/(auth)/`.
- The mobile API refuses a password-only session of a user who has an
  authenticator: HTTP 403 with the message "Update the Shelf app to sign in with
  two-factor authentication." (`requireMobileAuth` in
  `apps/webapp/app/modules/api/mobile-auth.server.ts`).
- App builds released before this feature cannot ask for a code, so they show
  that message. Updating the app fixes it.
- The check "does this user have an authenticator" is cached per server
  instance: a yes for 60 seconds, a no for 5 seconds. So an authenticator added
  on the web reaches the mobile API within seconds, and one that was removed
  can keep asking the app for a code for up to a minute.

## Support

On the admin dashboard user page (`/admin-dashboard/<userId>`), staff can
**Reset two-factor**. It removes all the user's authenticators and backup codes,
clears their wrong-code lock, ends every session of that user, and emails the
user.

A user who lost both their authenticator and their backup codes cannot get in
by themselves. Ask staff to reset two-factor for that account after confirming
the person's identity through your usual support process. After the reset the
user signs in with their first step alone and can set two-factor up again.

## Self-hosting

Two-factor needs one thing from Supabase: TOTP switched on. Until it is, the
setup step in Shelf fails with an error and nobody can turn two-factor on.

- **Hosted Supabase project:** in the dashboard go to **Authentication**, then
  **Multi-Factor**, and make sure **TOTP** is enabled. It is usually already
  on for hosted projects.
- **Supabase CLI (local development):** it is off by default. In the
  `supabase/config.toml` of your Supabase project (this repo does not ship
  one) set the two values below, then restart the stack with `supabase stop`
  and `supabase start`. A running stack does not pick the change up.

```toml
[auth.mfa.totp]
enroll_enabled = true
verify_enabled = true
```

- **Self-hosted Supabase with Docker:** set these on the Auth (GoTrue)
  container and restart it:

```sh
GOTRUE_MFA_TOTP_ENROLL_ENABLED=true
GOTRUE_MFA_TOTP_VERIFY_ENABLED=true
```

Nothing else is configured in Supabase:

- **The name in the authenticator app** is set by Shelf, not by Supabase. The
  entry is listed as "Shelf" with the user's email. Whether an app also shows a
  logo is up to that app: it matches the name against its own catalogue.
- **No redirect URL, webhook or public address** is involved. Two-factor works
  the same on `localhost` as on a public domain.
- **Clocks must be right.** Codes depend on the current time, so the machine
  running Supabase Auth needs a synced clock. With Docker on a laptop, a clock
  that drifted during sleep makes every code invalid until Docker restarts.

No extra paid Supabase feature is required. TOTP is available on every plan.

Self-hosted Supabase projects can add their own per-user limit on code attempts
with the MFA Verification Attempt hook.

**The session cookie is encrypted.** Its value holds the user's Supabase
tokens, so it is encrypted with a key derived from `SESSION_SECRET`. A cookie
written by a release that only signed it is no longer accepted, so every user
signs in once after the upgrade.

Two database migrations ship with the release: `MfaBackupCode` and
`MfaCodeLock`, then `AccountConfirmationCode` (with its enum
`AccountConfirmationPurpose`). A later release adds the `AccountSetupReminder`
table (with its enum `AccountSetupReminderKind`) for
[the reminder after sign-in](#the-reminder-after-sign-in). The normal
startup migration step applies them, so there is nothing to run by hand.

<!-- prettier-ignore -->
> [!WARNING]
> **`SESSION_SECRET` hashes the backup codes.** Rotating `SESSION_SECRET`
> invalidates every user's backup codes. Their authenticators keep working, and
> users generate new codes from the Security tab.

<!-- prettier-ignore -->
> [!WARNING]
> **Keep Supabase Auth (GoTrue) current.** Two-factor authentication depends on
> current Supabase Auth session handling.

## Not included yet

- Requiring two-factor for a whole workspace is planned as separate work.
- Passkeys are planned as separate work.
