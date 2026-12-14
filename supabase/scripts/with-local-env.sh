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
  (
    umask 077
    printf 'SESSION_SECRET=%s\nINVITE_TOKEN_SECRET=%s\nFINGERPRINT=%s\n' \
      "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" >"$SECRETS_FILE"
  )
fi
set -a
. "$SECRETS_FILE"
set +a

# The dev server serves HTTPS when apps/webapp/.cert holds a certificate.
SCHEME=http
if [ -f "$ROOT/apps/webapp/.cert/cert.pem" ] && [ "${DISABLE_HTTPS:-}" != "true" ]; then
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

exec "$@"
