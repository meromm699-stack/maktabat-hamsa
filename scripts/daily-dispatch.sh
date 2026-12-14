#!/usr/bin/env bash
# إطلاق «تحديث مكتبة همسة اليومي» عن طريق GitHub API بدل ما نستنى الـcron.
#
# الاستخدام:
#   GH_TOKEN=... bash scripts/daily-dispatch.sh
#   bash scripts/daily-dispatch.sh --token-file /path/to/token
#   bash scripts/daily-dispatch.sh --token-file /path/to/token --only 99.obada   # تشغيل تجريبي لحساب واحد
#   bash scripts/daily-dispatch.sh --token-file /path/to/token --no-wait        # يطلق ويسيب
#
# بيطلّع في الآخر سطر ملخص فيه: رقم التشغيل، النتيجة، الكوميت، وهل في كوميت جديد من البوت.
set -uo pipefail

REPO="meromm699-stack/maktabat-hamsa"
WF="refresh.yml"
BRANCH="main"
TOKEN="${GH_TOKEN:-}"
ONLY=""
AUDIO_LIMIT=""
WAIT=1
MAX_WAIT="${MAX_WAIT:-900}"

while [ $# -gt 0 ]; do
  case "$1" in
    --token-file) TOKEN="$(tr -d '[:space:]' < "$2")"; shift 2 ;;
    --repo)       REPO="$2"; shift 2 ;;
    --workflow)   WF="$2"; shift 2 ;;
    --branch)     BRANCH="$2"; shift 2 ;;
    --only)       ONLY="$2"; shift 2 ;;
    --audio-limit) AUDIO_LIMIT="$2"; shift 2 ;;
    --no-wait)    WAIT=0; shift ;;
    --max-wait)   MAX_WAIT="$2"; shift 2 ;;
    *) echo "خيار غير معروف: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$TOKEN" ]; then
  echo "مفيش توكن. حطي GH_TOKEN في البيئة أو استخدمي --token-file." >&2
  exit 2
fi

API="https://api.github.com/repos/$REPO"
AUTH=(-H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28")

# آخر كوميت على الفرع قبل الإطلاق (عشان نعرف بعدين إذا البوت عمل كوميت جديد)
BEFORE_SHA=$(curl -s "${AUTH[@]}" "$API/commits/$BRANCH" | python3 -c "import json,sys; print(json.load(sys.stdin).get('sha',''))" 2>/dev/null)
BEFORE_MSG=$(curl -s "${AUTH[@]}" "$API/commits/$BRANCH" | python3 -c "import json,sys; print(json.load(sys.stdin).get('commit',{}).get('message','').splitlines()[0])" 2>/dev/null)
SINCE=$(date -u +%Y-%m-%dT%H:%M:%SZ)

BODY='{"ref":"'"$BRANCH"'"}'
if [ -n "$ONLY" ] || [ -n "$AUDIO_LIMIT" ]; then
  BODY=$(python3 - "$ONLY" "$AUDIO_LIMIT" <<'PY'
import json,sys
only,alim=sys.argv[1],sys.argv[2]
inp={}
if only: inp['only']=only
if alim: inp['audio_limit']=alim
print(json.dumps({'ref':'main','inputs':inp}))
PY
)
fi

CODE=$(curl -s -o /tmp/dispatch-body.txt -w '%{http_code}' -X POST "${AUTH[@]}" \
  "$API/actions/workflows/$WF/dispatches" -d "$BODY")
if [ "$CODE" != "204" ]; then
  echo "فشل الإطلاق (HTTP $CODE): $(head -c 300 /tmp/dispatch-body.txt)" >&2
  exit 1
fi
echo "اتطلق التشغيل (HTTP 204) — الفرع $BRANCH — قبل كده آخر كوميت: ${BEFORE_SHA:0:7} «$BEFORE_MSG»"

if [ "$WAIT" = "0" ]; then
  echo "من غير انتظار (--no-wait)."
  exit 0
fi

# بنستنى التشغيل يظهر ويتقفل
RUN_ID=""
DEADLINE=$(( $(date +%s) + MAX_WAIT ))
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
  sleep 15
  RUN_JSON=$(curl -s "${AUTH[@]}" "$API/actions/workflows/$WF/runs?per_page=10")
  READ=$(printf '%s' "$RUN_JSON" | python3 -c "
import json,sys
since='$SINCE'
d=json.load(sys.stdin)
for r in d.get('workflow_runs',[]):
    if r.get('created_at','') >= since:
        print(r['id'], r['status'], r.get('conclusion') or '-', (r.get('head_sha') or '')[:7])
        break
")
  if [ -z "$READ" ]; then continue; fi
  RUN_ID=${READ%% *}
  STATUS=$(echo "$READ" | cut -d' ' -f2)
  CONC=$(echo "$READ" | cut -d' ' -f3)
  SHA=$(echo "$READ" | cut -d' ' -f4)
  if [ "$STATUS" = "completed" ]; then
    AFTER_SHA=$(curl -s "${AUTH[@]}" "$API/commits/$BRANCH" | python3 -c "import json,sys; print(json.load(sys.stdin).get('sha',''))" 2>/dev/null)
    AFTER_MSG=$(curl -s "${AUTH[@]}" "$API/commits/$BRANCH" | python3 -c "import json,sys; print(json.load(sys.stdin).get('commit',{}).get('message','').splitlines()[0])" 2>/dev/null)
    if [ "$AFTER_SHA" != "$BEFORE_SHA" ]; then
      echo "النتيجة: $CONC | التشغيل: $RUN_ID | كوميت جديد: ${AFTER_SHA:0:7} «$AFTER_MSG»"
    else
      echo "النتيجة: $CONC | التشغيل: $RUN_ID | مفيش كوميت جديد (يعني مفيش تغييرات النهاردة)"
    fi
    exit 0
  fi
  echo "… لسه شغال ($STATUS) — التشغيل $RUN_ID"
done

echo "خلص الوقت المسموح والنتيجة مش ظاهرة. التشغيل: ${RUN_ID:-مش لقيته} — افتحيه من تبويب Actions." >&2
exit 3
