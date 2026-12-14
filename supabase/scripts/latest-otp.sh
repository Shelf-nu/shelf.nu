#!/bin/sh
# Print the newest 6-digit sign-in code the local mail catcher holds for an address.
#
# The local Supabase stack delivers every email to its mail catcher (Mailpit)
# instead of sending it. This reads the newest message to the address through
# the catcher's API, so a test script can sign in without a person.
#
# Usage: supabase/scripts/latest-otp.sh someone@example.com
# See apps/docs/local-supabase.md.
set -eu

[ $# -eq 1 ] || { echo "Usage: $0 <email>" >&2; exit 2; }
MAILPIT="http://127.0.0.1:54324/api/v1"

curl -sfG "$MAILPIT/search" --data-urlencode "query=to:\"$1\"" --data-urlencode "limit=1" |
  python3 -c '
import json, re, sys, urllib.request
messages = json.load(sys.stdin)["messages"]
if not messages:
    sys.exit("No mail for that address in the local mail catcher.")
url = sys.argv[1] + "/message/" + messages[0]["ID"]
text = json.load(urllib.request.urlopen(url))["Text"]
code = re.search(r"\b\d{6}\b", text)
if not code:
    sys.exit("The newest mail for that address holds no 6-digit code.")
print(code.group(0))
' "$MAILPIT"
