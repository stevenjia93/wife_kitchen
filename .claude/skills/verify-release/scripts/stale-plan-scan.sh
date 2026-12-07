#!/usr/bin/env bash
# Lists page methods that mutate a plan captured before an await or wx callback.
# ensurePlan() swaps state.plans[dateKey] for a new object on every call, and onShow/refreshView call it,
# so such a write lands on a detached copy and is lost. Prints nothing when clean; exits 1 when it finds one.
# Usage: .claude/skills/verify-release/scripts/stale-plan-scan.sh miniprogram/pages/home/index.js
set -euo pipefail
file="$1"
hits=$(awk '
/^  (async )?[a-zA-Z]+\(.*\) \{$/ { fn=$0; start=NR; captured=0; crossed=0 }
/const plan = ensurePlan/ { captured=NR }
captured && /await |success: |\.then\(/ && NR>captured { if (!crossed) crossed=NR }
captured && crossed && NR>crossed && /plan\.[a-zA-Z]+(\[[^]]*\])? *=[^=]|plan\.[a-zA-Z]+\.(push|splice)/ {
  print FILENAME ":" NR ": " fn " writes a plan captured at line " captured " after line " crossed; captured=0
}
' "$file")
if [ -n "$hits" ]; then
  echo "$hits"
  exit 1
fi
