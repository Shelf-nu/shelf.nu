#!/bin/sh
# Wipe the local Supabase database and rebuild it from the Prisma migrations.
#
# `supabase db reset` recreates the database (the app's tables, auth users and
# stored files all go) and the storage buckets declared in supabase/config.jsonc.
# Prisma then applies every migration in packages/database/prisma/migrations.
# Only ever touches the local stack: the CLI's --local flag and the guard in
# with-local-env.sh both refuse anything else.
#
# Usage: supabase/scripts/reset.sh
# See apps/docs/local-supabase.md.
set -eu
cd "$(dirname "$0")/../.."

supabase db reset --local --yes
supabase/scripts/with-local-env.sh pnpm webapp:setup
