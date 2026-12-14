#!/bin/sh
# Run a command against the local Supabase stack.
#
# Exports every setting the webapp needs, pointed only at the stack that
# `supabase start` runs on this machine, then runs the given command. Nothing is
# written to a tracked file: the API keys are read from `supabase status` each
# time (they are the CLI's public local development keys), and the app secrets
# are generated once into the git-ignored `supabase/.temp/`.
#
# These values take precedence over a `.env` file, so a checkout whose `.env`
# points at a hosted project still talks only to the local stack here.
#
# Usage: supabase/scripts/with-local-env.sh <command...>
# See apps/docs/local-supabase.md.
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

# Supabase CLI versions before 3.1.0 ignore supabase/config.jsonc and run the
# stack with defaults: no pooler, no mail catcher port, other auth settings.
CLI_VERSION="$(supabase --version 2>/dev/null || true)"
case "$CLI_VERSION" in
  "" | 0.* | 1.* | 2.* | 3.0.*)
    echo "Supabase CLI 3.1.0 or later is required (found: ${CLI_VERSION:-none})." >&2
    exit 1
    ;;
esac
STATUS="$(cd "$ROOT" && supabase status -o env 2>/dev/null)" || {
  echo "The local Supabase stack is not running. Start it with: pnpm local:start" >&2
  exit 1
}

# Reads one KEY="value" line from `supabase status -o env`.
status_value() {
  printf '%s\n' "$STATUS" | sed -n "s/^$1=\"\{0,1\}\([^\"]*\)\"\{0,1\}$/\1/p"
}

# Refuses to run unless the URL's host is this machine.
require_local() {
  case "$2" in
    http://127.0.0.1:* | http://localhost:* | postgresql://*@127.0.0.1:* | postgresql://*@localhost:*) ;;
    *)
      echo "Refusing to run: $1 is not on this machine." >&2
      exit 1
      ;;
  esac
}

API_URL="$(status_value API_URL)"
DB_URL="$(status_value DB_URL)"
require_local API_URL "$API_URL"
require_local DB_URL "$DB_URL"

SECRETS_FILE="$ROOT/supabase/.temp/app-secrets"
if [ ! -f "$SECRETS_FILE" ]; then
  mkdir -p "$ROOT/supabase/.temp"
  SESSION_SECRET="$(openssl rand -hex 32)" || true
  INVITE_TOKEN_SECRET="$(openssl rand -hex 32)" || true
  FINGERPRINT="$(openssl rand -hex 32)" || true
  # Each value is 64 hex characters; anything else means openssl failed, and
  # nothing is written so the next run tries again.
  for secret in "$SESSION_SECRET" "$INVITE_TOKEN_SECRET" "$FINGERPRINT"; do
    [ "${#secret}" -eq 64 ] || {
      echo "Could not generate app secrets: is openssl installed?" >&2
      exit 1
    }
  done
  # Written to a file of this run's own, then hard-linked into place: `ln`
  # never replaces an existing file, so when two launchers start at once the
  # first one's secrets win and the other simply reads them.
  TMP_SECRETS="$SECRETS_FILE.$$"
  (
    umask 077
    printf 'SESSION_SECRET=%s\nINVITE_TOKEN_SECRET=%s\nFINGERPRINT=%s\n' \
      "$SESSION_SECRET" "$INVITE_TOKEN_SECRET" "$FINGERPRINT" >"$TMP_SECRETS"
  )
  ln "$TMP_SECRETS" "$SECRETS_FILE" 2>/dev/null || true
  rm -f "$TMP_SECRETS"
fi
set -a
. "$SECRETS_FILE"
set +a

# The dev server serves HTTPS when apps/webapp/.cert holds both the
# certificate and its key (see apps/webapp/vite.config.ts).
SCHEME=http
if [ -f "$ROOT/apps/webapp/.cert/cert.pem" ] && [ -f "$ROOT/apps/webapp/.cert/key.pem" ] &&
  [ "${DISABLE_HTTPS:-}" != "true" ]; then
  SCHEME=https
fi

# The pooler (port and tenant from supabase/config.jsonc and the CLI's local
# Supavisor) runs in transaction mode, like the hosted pooler. DIRECT_URL is the
# session connection Prisma migrations and the notification bus need.
export DATABASE_URL="postgres://postgres.pooler-dev:postgres@127.0.0.1:54329/postgres?pgbouncer=true"
export DIRECT_URL="$DB_URL"
export SUPABASE_URL="$API_URL"
export SUPABASE_ANON_PUBLIC="$(status_value PUBLISHABLE_KEY)"
export SUPABASE_SECRET_KEY="$(status_value SECRET_KEY)"
export SUPABASE_SERVICE_ROLE=""
export SERVER_URL="$SCHEME://localhost:3000"
# Preference cookies stay host-only, so localhost can store them.
export COOKIE_DOMAIN=""
export APP_NAME="Shelf" INSTANCE_NAME="Shelf Local"
export ENABLE_PREMIUM_FEATURES="false" DISABLE_SIGNUP="false" DISABLE_SSO="false" ENABLE_SCIM="false"
export SEND_ONBOARDING_EMAIL="false" FREE_TRIAL_DAYS="14"
export STRIPE_SECRET_KEY="" STRIPE_PUBLIC_KEY="" STRIPE_WEBHOOK_ENDPOINT_SECRET=""
# Mail goes to the stack's mail catcher (web page: http://127.0.0.1:54324).
export SMTP_HOST="127.0.0.1" SMTP_PORT="54325" SMTP_USER="" SMTP_PWD=""
export SMTP_FROM="Shelf Local <noreply@example.com>"
export ADMIN_EMAIL="admin@example.com" SUPPORT_EMAIL="support@example.com" FEEDBACK_EMAIL=""
# Third-party services stay off.
export MAPTILER_TOKEN="" GEOCODING_USER_AGENT="Shelf local development"
export MICROSOFT_CLARITY_ID="" CLOUDFLARE_WEB_ANALYTICS_TOKEN="" CRISP_WEBSITE_ID=""
export SENTRY_ORG="" SENTRY_PROJECT="" SENTRY_DSN="" FULL_CALENDAR_LICENSE_KEY=""
export URL_SHORTENER="" EXPO_ACCESS_TOKEN="" COMPANION_SERVERS=""
export POSTHOG_API_KEY="" POSTHOG_HOST="" FORMBRICKS_ENV_ID=""

exec "$@"
