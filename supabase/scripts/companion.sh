#!/bin/sh
# Start Metro for the companion (phone) app against the local Supabase stack.
#
# Runs inside with-local-env.sh, so it gets the same checks: the stack must be
# running, the Supabase CLI recent enough, and the API and database on this
# machine. It then hands the app the three server settings it reads at bundle
# time (Supabase URL, publishable key and Shelf server URL) and starts Metro
# with a cleared cache, so values from an earlier server are not served.
#
# The app's own .env files are ignored (EXPO_NO_DOTENV), so nothing in
# apps/companion/.env.local can point the bundle elsewhere. The webapp's
# server-only secrets are dropped from Metro's environment.
#
# The iOS Simulator reaches the Mac at localhost. A physical phone on the LAN
# would need the Mac's LAN address instead, which this script does not offer.
#
# Usage: supabase/scripts/companion.sh [expo start options]
# See apps/docs/local-supabase.md.
set -eu

SCRIPTS="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPTS/../.." && pwd)"

if [ -z "${SHELF_COMPANION_LOCAL_ENV:-}" ]; then
  SHELF_COMPANION_LOCAL_ENV=1 exec "$SCRIPTS/with-local-env.sh" "$SCRIPTS/companion.sh" "$@"
fi

# The app cannot verify the dev server's self-signed certificate, and the
# failure shows only as a generic network error.
case "$SERVER_URL" in
  https://*)
    echo "The phone app needs the web app on plain HTTP. Run both commands with" >&2
    echo "DISABLE_HTTPS=true: DISABLE_HTTPS=true pnpm local:dev, and the same for local:companion." >&2
    exit 1
    ;;
esac

export EXPO_PUBLIC_SUPABASE_URL="$SUPABASE_URL"
export EXPO_PUBLIC_SUPABASE_ANON_PUBLIC="$SUPABASE_ANON_PUBLIC"
export EXPO_PUBLIC_API_URL="$SERVER_URL"
export EXPO_PUBLIC_SENTRY_DSN="" EXPO_PUBLIC_SENTRY_ENV=""
export EXPO_NO_DOTENV=1 EXPO_NO_TELEMETRY=1
unset SUPABASE_SECRET_KEY SUPABASE_SERVICE_ROLE SESSION_SECRET INVITE_TOKEN_SECRET FINGERPRINT
unset DATABASE_URL DIRECT_URL SMTP_PWD

if ! curl -s -o /dev/null --max-time 3 "$SERVER_URL/login"; then
  echo "Note: nothing answers at $SERVER_URL yet. Start the web app with: pnpm local:dev" >&2
fi

cd "$ROOT/apps/companion"
exec pnpm exec expo start --dev-client --clear "$@"
