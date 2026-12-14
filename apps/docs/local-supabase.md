# Local Supabase Stack

Run Shelf for development against a Supabase stack that runs entirely on your
machine: Postgres, the pooler, Auth, Storage and a mail catcher, in Docker. No
hosted Supabase project, no SMTP account and no keys to paste. Resetting the
database to a clean state takes seconds, so you can edit a migration, wipe and
replay the whole history without patching a shared database by hand.

This is an alternative to [Supabase Setup](./supabase-setup.md) for working on
Shelf itself. Hosted and self-hosted instances keep using a `.env` file as
before; nothing here changes them.

## What you need

- Docker, or [Colima](https://github.com/abiosoft/colima) on macOS
  (`colima start --cpu 4 --memory 6`).
- The [Supabase CLI](https://supabase.com/docs/guides/local-development/cli/getting-started),
  version 3.1.0 or later. Older versions ignore `supabase/config.jsonc`, so the
  scripts refuse to run with them.
- `openssl`, `curl` and `python3` on your `PATH`, for the scripts in
  `supabase/scripts/`. macOS and most Linux distributions include them.
- `pnpm install` done in the repository.

The images take about 5 GB of disk. The running stack uses about 0.6 GB of
memory.

## Commands

Run these from the repository root.

| Command                  | What it does                                                           |
| ------------------------ | ---------------------------------------------------------------------- |
| `pnpm local:start`       | Starts the stack (first run pulls the images, a few minutes)           |
| `pnpm local:setup`       | Applies every Prisma migration (first time, or after pulling new ones) |
| `pnpm local:dev`         | Starts the webapp at `http://localhost:3000` against the stack         |
| `pnpm local:otp <email>` | Prints the newest sign-in code sent to that address                    |
| `pnpm local:companion`   | Starts Metro for the phone app against the stack (see below)           |
| `pnpm local:reset`       | Wipes the database and stored files, then applies every migration      |
| `pnpm local:stop`        | Stops the stack; the data is kept for the next start                   |

A first run is `pnpm local:start`, `pnpm local:setup`, `pnpm local:dev`. Then
sign up at `http://localhost:3000/join` with any address, for example
`test@example.com`.

## How it is wired

- `supabase/config.jsonc` describes the stack: Postgres 15, a transaction
  pooler, 6-digit email codes with Shelf's email templates
  (`supabase/templates/`), and the four storage buckets (`profile-pictures` and
  `files` public, `assets` and `kits` private). Services Shelf does not use
  (Realtime, Studio, Edge Functions, analytics) are off.
- `supabase/scripts/with-local-env.sh` runs a command with every setting the
  webapp needs, pointed at the stack. It reads the keys from `supabase status`
  each time, generates the app secrets once into the git-ignored
  `supabase/.temp/`, and refuses to run if the API or database is not on this
  machine. These settings take precedence over a `.env` file, so a checkout
  that has a `.env` for a hosted project still talks only to the local stack
  through the `local:*` commands.
- The database schema comes from `packages/database/prisma/migrations`, as
  everywhere else. The stack's own migration and seed folders are not used.

## Signing in from a script

Every email goes to the stack's mail catcher. Open
`http://127.0.0.1:54324` to read it, or fetch a code:

```bash
pnpm --silent local:otp test@example.com
```

The script asks the catcher's API for the newest message to that address and
prints the first 6-digit number in it. Request the code in the app first, then
run it.

## The phone app

`pnpm local:companion` starts Metro for the companion app with the stack's
Supabase URL, its publishable key and `http://localhost:3000` as the Shelf
server. Start the stack and `pnpm local:dev` first. The app's own `.env` files
are ignored while it runs, so nothing there can point the bundle elsewhere.

- **No native build is needed** if a dev build of the current app version is
  already installed: the server settings are read when Metro bundles, not when
  the app is built. Build one with `pnpm companion:build:ios` only if none is
  installed. Open it at
  `exp+shelf-companion://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8081`.
- **Sign in with a password.** The phone app has no one-time code sign-in, and
  `pnpm local:otp` is for the web. Create the user on the web and finish
  onboarding, which sets a password, then use that password on the phone.
- **Return the app to its default server first.** The app remembers the last
  session and the last server it connected to, and signing out keeps that
  server. If it was ever connected to another Shelf server, tap "Disconnect
  from" followed by that server's name on the sign-in screen (or disconnect in
  Settings) so it uses the server this bundle names, or erase the app's data.
  Otherwise it fails quietly and shows the sign-in screen.
- **Plain HTTP only.** The app cannot verify the dev server's self-signed
  certificate. If `apps/webapp/.cert` holds a certificate and key, run both
  `DISABLE_HTTPS=true pnpm local:dev` and `DISABLE_HTTPS=true pnpm local:companion`;
  `local:companion` refuses to start otherwise.
- **Simulator only.** The iOS Simulator reaches the Mac at `localhost`. A
  physical phone on the LAN would need the Mac's LAN address for both the stack
  and the web app, which the scripts refuse on purpose; that setup is untested.

## One checkout at a time

The stack uses fixed ports (54321 to 54329), so only one checkout's stack can
run at once. Each checkout keeps its own database, named after its folder, so
switching is `pnpm local:stop` in one and `pnpm local:start` in the other.

## Differences from hosted Supabase

The engine is the same (Postgres, GoTrue, Storage API, Supavisor), but a local
test can still miss a few things:

- **Pool sizes** are small local defaults, so connection exhaustion under load
  does not show.
- **Storage policies.** The hosted setup adds explicit deny policies on the
  buckets. Locally there are none; with row level security on
  `storage.objects`, no policy denies the browser just the same. The server
  writes with the secret key in both cases.
- **Image transformations** are a paid hosted feature and are off locally.
- **Auth rate limits** are raised locally so tests can sign in repeatedly, and
  visitor IP forwarding is not set up.
- **Extensions.** Only what the migrations create, plus the stack's defaults.
  Hosted projects carry more, none of which Shelf needs.
- **Maps** are off: `MAPTILER_TOKEN` is empty, so location pages show no map.
- SSO, SCIM, Stripe, Sentry and analytics are off.
