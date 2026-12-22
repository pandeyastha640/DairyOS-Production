#!/usr/bin/env bash
# DairyOS production-copy live smoke check (local dev only).
# Starts the API (:5000) + Vite (:3000) against the local SQLite DB,
# exercises login, farmer, collection pricing, stub settlement, Bilona
# trace, farmer self-registration, password-reset request, GST invoice,
# webhook fail-closed, and the reset page. No real money moves (stub).
# Usage: bash scripts/live_smoke_check.sh   (from the project root)
set -u
cd "$(dirname "$0")/.."
PASS=0; FAIL=0
ok()   { echo "PASS: $1"; PASS=$((PASS+1)); }
bad()  { echo "FAIL: $1"; FAIL=$((FAIL+1)); }
check() { # check <label> <condition-command...>
  local label="$1"; shift
  if "$@" > /dev/null 2>&1; then ok "$label"; else bad "$label"; fi
}

SEED_PW=$(grep '^SEED_DEMO_PASSWORD=' .env | cut -d= -f2- | tr -d '"')
[ -n "$SEED_PW" ] || { echo "SEED_DEMO_PASSWORD missing from .env"; exit 1; }
# Test-only webhook secret for the signed-webhook checks. The .env value
# is empty, so the smoke servers get this one explicitly (never a real
# secret; the DB here is throwaway).
SMOKE_WEBHOOK_SECRET='smoke-webhook-secret-test'
EMAIL="operations.manager@dairyos.enterprise"
JAR=/tmp/erp-live-cookies.txt; rm -f "$JAR"
# Unique phones per run so the check is re-runnable against a used DB.
RUN_SUFFIX=$(date +%s | tail -c 6)
PHONE_FARMER="98765${RUN_SUFFIX}"
PHONE_REG="98766${RUN_SUFFIX}"

# Clear any leaked servers from an earlier run first (a stale API on :5000
# would make this run test the wrong process / a deleted DB file).
fuser -k 5000/tcp 3000/tcp 2>/dev/null; sleep 1

# Servers run in their own process groups (setsid) so cleanup kills the
# tsx/vite wrapper AND its node children — a plain `kill $PID` leaves the
# child holding the port.
setsid env PAYMENT_WEBHOOK_SECRET="$SMOKE_WEBHOOK_SECRET" npx tsx server/src/index.ts > /tmp/erp-live-api.log 2>&1 < /dev/null &
API_PID=$!
setsid npx vite --port=3000 --host=127.0.0.1 > /tmp/erp-live-web.log 2>&1 < /dev/null &
WEB_PID=$!
cleanup() {
  kill -TERM -$API_PID -$WEB_PID 2>/dev/null
  sleep 1
  kill -KILL -$API_PID -$WEB_PID 2>/dev/null
}
trap 'cleanup; exit' INT TERM EXIT

for _ in $(seq 1 30); do curl -s -m 2 http://localhost:5000/healthz >/dev/null && break; sleep 1; done
for _ in $(seq 1 30); do curl -s -m 2 http://localhost:3000/ >/dev/null && break; sleep 1; done

# restart_api [VAR=val ...] — restart the API in a new process group with
# extra env vars (e.g. STUB_ASYNC=1 for the async-settlement phase).
# Updates API_PID so the exit trap kills the right group.
restart_api() {
  kill -TERM -$API_PID 2>/dev/null; sleep 1
  kill -KILL -$API_PID 2>/dev/null; sleep 1
  setsid env PAYMENT_WEBHOOK_SECRET="$SMOKE_WEBHOOK_SECRET" "$@" npx tsx server/src/index.ts > /tmp/erp-live-api.log 2>&1 < /dev/null &
  API_PID=$!
  for _ in $(seq 1 30); do curl -s -m 2 http://localhost:5000/healthz >/dev/null && break; sleep 1; done
}

# Shared webhook secret for the signed-webhook checks: the smoke-only
# test secret above (the .env value is empty). HMAC-SHA256 hex of the
# raw body, header x-webhook-signature.
sign_webhook() { # sign_webhook <body> — prints the HMAC-SHA256 hex signature
  printf '%s' "$1" | SMOKE_WEBHOOK_SECRET="$SMOKE_WEBHOOK_SECRET" python3 -c "import hmac,hashlib,sys,os; print(hmac.new(os.environ['SMOKE_WEBHOOK_SECRET'].encode(), sys.stdin.buffer.read(), hashlib.sha256).hexdigest())"
}
# farmer_pending <amount> — exit 0 when farmer $FARMER_CODE's pendingBalance
# equals the amount in the pending summary.
farmer_pending() { # farmer_pending <amount>
  curl -s -b "$JAR" http://localhost:5000/api/v1/payments/pending-summary | python3 -c "import sys,json; d=json.load(sys.stdin); rows=(d.get('data') or {}).get('perFarmer') or []; m=[r for r in rows if r.get('farmerId')=='$FARMER_CODE']; sys.exit(0 if m and float(m[0].get('pendingBalance',-1))==float($1) else 1)" 2>/dev/null
}

# --- health ---
check "healthz UP" curl -sf http://localhost:5000/healthz
check "ready READY" bash -c "curl -s http://localhost:5000/ready | grep -q '\"status\":\"READY\"'"
check "vite :3000 loads" bash -c "curl -s http://localhost:3000/ | grep -qi 'dairyos\|<div id=\"root\"'"

# --- login ---
LOGIN=$(curl -s -c "$JAR" -X POST http://localhost:5000/api/v1/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"$SEED_PW\"}")
echo "$LOGIN" | grep -q '"success":true' && ok "login 200 + session" || bad "login 200 + session"

# --- farmer create ---
FARMER=$(curl -s -b "$JAR" -X POST http://localhost:5000/api/v1/farmers -H 'Content-Type: application/json' -d "{\"name\":\"Live Test Farmer\",\"phone\":\"$PHONE_FARMER\",\"village\":\"Sikhar\",\"cattleCount\":3}")
echo "$FARMER" | grep -q 'FARM-' && ok "farmer create (FARM-xxx)" || { bad "farmer create"; echo "$FARMER" | head -c 300; echo; }
# D3: the create above sends `phone`, not `contactNumber` — the stored
# contactNumber must be the sent phone, not silently dropped to ''.
echo "$FARMER" | grep -q "\"contactNumber\":\"$PHONE_FARMER\"" && ok "farmer create via phone stores contactNumber" || { bad "farmer create via phone stores contactNumber"; echo "$FARMER" | head -c 300; echo; }
FARMER_CODE=$(echo "$FARMER" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('data') or d).get('farmerCode',''))" 2>/dev/null)

# --- collection pricing: 42.5 L, FAT 4.4, SNF 8.6 -> 36.55/L, payable 1553 ---
# (API field is farmerId, holding the farmerCode value.)
COLL=$(curl -s -b "$JAR" -X POST http://localhost:5000/api/v1/collections -H 'Content-Type: application/json' -d "{\"farmerId\":\"$FARMER_CODE\",\"quantityLitres\":42.5,\"fat\":4.4,\"snf\":8.6,\"temperatureC\":18,\"requestId\":\"live-check-$RUN_SUFFIX\"}")
echo "$COLL" | grep -q '36.55' && ok "collection priced 36.55/L" || { bad "collection priced 36.55/L"; echo "$COLL" | head -c 400; echo; }
echo "$COLL" | grep -q '1553' && ok "collection payable 1553" || bad "collection payable 1553"

# --- pending summary per farmer/period ---
SUM=$(curl -s -b "$JAR" http://localhost:5000/api/v1/payments/pending-summary)
echo "$SUM" | grep -q 'perFarmer' && ok "pending-summary has perFarmer" || bad "pending-summary has perFarmer"

# --- disburse preview (must NOT reduce pending) + real Pending payment + settle via stub ---
# Settle requires payments:settle (Finance Manager / CEO); the Operations
# Manager login above cannot settle, so re-login as Finance Manager here.
FIN_JAR=/tmp/erp-live-cookies-fin.txt; rm -f "$FIN_JAR"
FIN_LOGIN=$(curl -s -c "$FIN_JAR" -X POST http://localhost:5000/api/v1/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"finance.manager@dairyos.enterprise\",\"password\":\"$SEED_PW\"}")
echo "$FIN_LOGIN" | grep -q '"success":true' && ok "finance login 200 + session" || bad "finance login 200 + session"
PAY=$(curl -s -b "$JAR" -X POST http://localhost:5000/api/v1/payments/disburse-all-pending -H 'Content-Type: application/json' -d '{}')
echo "$PAY" | grep -q '"simulationOnly":true' && ok "disburse preview is simulation-only" || bad "disburse preview simulation-only"
SUM2=$(curl -s -b "$JAR" http://localhost:5000/api/v1/payments/pending-summary)
echo "$SUM2" | grep -q '1553' && ok "preview did not reduce pending (still 1553)" || bad "preview did not reduce pending"
COLL_ID=$(echo "$COLL" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('data') or d).get('id',''))" 2>/dev/null)
COLL_PERIOD=$(echo "$COLL" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('data') or d).get('period',''))" 2>/dev/null)
NEWPAY=$(curl -s -b "$FIN_JAR" -X POST http://localhost:5000/api/v1/payments -H 'Content-Type: application/json' -d "{\"recipientName\":\"Live Test Farmer ($FARMER_CODE)\",\"amount\":1553,\"milkLitres\":42.5,\"farmerId\":\"$FARMER_CODE\",\"collectionId\":\"$COLL_ID\",\"period\":\"$COLL_PERIOD\"}")
PAY_ID=$(echo "$NEWPAY" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('data') or d).get('id',''))" 2>/dev/null)
[ -n "$PAY_ID" ] && ok "real Pending payment created" || { bad "real Pending payment created"; echo "$NEWPAY" | head -c 300; echo; }

# --- beneficiary registry (fail-closed) ---
# Bank-account writes need farmers:write — the Operations Manager login
# ($JAR) has it; Finance ($FIN_JAR) does not.
if [ -n "$PAY_ID" ]; then
  SETTLE_NOACCT_CODE=$(curl -s -o /dev/null -w '%{http_code}' -b "$FIN_JAR" -X POST "http://localhost:5000/api/v1/payments/$PAY_ID/settle" -H 'Content-Type: application/json' -d '{"amount":1553}')
  [ "$SETTLE_NOACCT_CODE" = "400" ] && ok "settle without verified account -> 400 (fail-closed)" || bad "settle without verified account ($SETTLE_NOACCT_CODE)"
  BAD_IFSC=$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR" -X POST "http://localhost:5000/api/v1/farmers/$FARMER_CODE/bank-accounts" -H 'Content-Type: application/json' -d '{"accountHolderName":"Live Test Farmer","accountNumber":"987654321012","ifscCode":"BADIFSC"}')
  [ "$BAD_IFSC" = "400" ] && ok "bank account bad IFSC -> 400" || bad "bank account bad IFSC ($BAD_IFSC)"
  BAD_ACCT=$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR" -X POST "http://localhost:5000/api/v1/farmers/$FARMER_CODE/bank-accounts" -H 'Content-Type: application/json' -d '{"accountHolderName":"Live Test Farmer","accountNumber":"12345678","ifscCode":"SBIN0001234"}')
  [ "$BAD_ACCT" = "400" ] && ok "bank account short number -> 400" || bad "bank account short number ($BAD_ACCT)"
  ACCT=$(curl -s -b "$JAR" -X POST "http://localhost:5000/api/v1/farmers/$FARMER_CODE/bank-accounts" -H 'Content-Type: application/json' -d '{"accountHolderName":"Live Test Farmer","accountNumber":"987654321012","ifscCode":"SBIN0001234"}')
  ACCT_ID=$(echo "$ACCT" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('data') or d).get('id',''))" 2>/dev/null)
  echo "$ACCT" | grep -q '****1012' && ok "bank account added, number masked" || { bad "bank account masked"; echo "$ACCT" | head -c 300; echo; }
  echo "$ACCT" | grep -q '987654321012' && bad "bank account full number leaked" || ok "bank account full number not leaked"
  ACCT_LIST=$(curl -s -b "$JAR" "http://localhost:5000/api/v1/farmers/$FARMER_CODE/bank-accounts")
  echo "$ACCT_LIST" | grep -q '****1012' && ok "bank account list masked" || bad "bank account list masked"
  if [ -n "$ACCT_ID" ]; then
    VERIFY=$(curl -s -b "$JAR" -X POST "http://localhost:5000/api/v1/farmers/$FARMER_CODE/bank-accounts/$ACCT_ID/verify" -H 'Content-Type: application/json' -d '{}')
    echo "$VERIFY" | grep -qi 'verified' && ok "bank account verified" || { bad "bank account verify"; echo "$VERIFY" | head -c 300; echo; }
  else
    bad "bank account id missing"
  fi
  # Second farmer with a verified account: settling farmer A with B's
  # account must fail closed.
  FARMER_B=$(curl -s -b "$JAR" -X POST http://localhost:5000/api/v1/farmers -H 'Content-Type: application/json' -d "{\"name\":\"Live Test Farmer B\",\"contactNumber\":\"98767${RUN_SUFFIX}\",\"village\":\"Sikhar\",\"cattleCount\":1}")
  FARMER_B_CODE=$(echo "$FARMER_B" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('data') or d).get('farmerCode',''))" 2>/dev/null)
  ACCT_B=$(curl -s -b "$JAR" -X POST "http://localhost:5000/api/v1/farmers/$FARMER_B_CODE/bank-accounts" -H 'Content-Type: application/json' -d '{"accountHolderName":"Live Test Farmer B","accountNumber":"123456789012","ifscCode":"HDFC0001234"}')
  ACCT_B_ID=$(echo "$ACCT_B" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('data') or d).get('id',''))" 2>/dev/null)
  if [ -n "$ACCT_B_ID" ]; then
    curl -s -b "$JAR" -X POST "http://localhost:5000/api/v1/farmers/$FARMER_B_CODE/bank-accounts/$ACCT_B_ID/verify" -H 'Content-Type: application/json' -d '{}' > /dev/null
    WRONG_BEN=$(curl -s -b "$FIN_JAR" -X POST "http://localhost:5000/api/v1/payments/$PAY_ID/settle" -H 'Content-Type: application/json' -d "{\"amount\":1553,\"bankAccountId\":\"$ACCT_B_ID\"}")
    echo "$WRONG_BEN" | grep -qi 'another farmer' && ok "settle with another farmer's account -> 400" || { bad "settle with another farmer's account"; echo "$WRONG_BEN" | head -c 300; echo; }
  else
    bad "farmer B bank account id missing"
  fi
fi

if [ -n "$PAY_ID" ]; then
  SETTLE=$(curl -s -b "$FIN_JAR" -X POST "http://localhost:5000/api/v1/payments/$PAY_ID/settle" -H 'Content-Type: application/json' -d '{"provider":"stub","providerRef":"LIVE-CHECK","utr":"LIVEUTR001","amount":1553}')
  echo "$SETTLE" | grep -qi 'completed' && ok "settle via stub -> Completed" || { bad "settle via stub"; echo "$SETTLE" | head -c 300; echo; }
  [ -n "$ACCT_ID" ] && echo "$SETTLE" | grep -q "$ACCT_ID" && ok "settlement records the bankAccountId" || bad "settlement bankAccountId"
  RESETTLE_CODE=$(curl -s -o /dev/null -w '%{http_code}' -b "$FIN_JAR" -X POST "http://localhost:5000/api/v1/payments/$PAY_ID/settle" -H 'Content-Type: application/json' -d '{"provider":"stub","providerRef":"LIVE-CHECK2","utr":"LIVEUTR002","amount":1553}')
  [ "$RESETTLE_CODE" = "409" ] && ok "re-settle blocked 409" || bad "re-settle blocked 409 (got $RESETTLE_CODE)"
  SUM3=$(curl -s -b "$JAR" http://localhost:5000/api/v1/payments/pending-summary)
  echo "$SUM3" | python3 -c "import sys,json; d=json.load(sys.stdin); rows=(d.get('data') or {}).get('perFarmer') or d.get('perFarmer') or []; m=[r for r in rows if r.get('farmerId')=='$FARMER_CODE']; sys.exit(0 if m and float(m[0].get('pendingBalance',1))==0 else 1)" 2>/dev/null && ok "pending 1553 -> 0 after settle" || bad "pending 1553 -> 0 after settle"
else
  bad "real Pending payment id missing"
fi

# --- async settlement: Processing -> verified webhook -> Completed / Failed ---
# The stub is synchronous by default, so this phase restarts the API with
# STUB_ASYNC=1 (dev-only test aid: stub settle returns 'queued'), then
# restarts it back to normal before the remaining checks.
mk_async_payment() { # mk_async_payment <tag> — sets APAY_ID / APAY_REF
  local tag="$1"
  local c p
  c=$(curl -s -b "$JAR" -X POST http://localhost:5000/api/v1/collections -H 'Content-Type: application/json' -d "{\"farmerId\":\"$FARMER_CODE\",\"quantityLitres\":42.5,\"fat\":4.4,\"snf\":8.6,\"temperatureC\":18,\"requestId\":\"live-check-$tag-$RUN_SUFFIX\"}")
  local cid cperiod
  cid=$(echo "$c" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('data') or d).get('id',''))" 2>/dev/null)
  cperiod=$(echo "$c" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('data') or d).get('period',''))" 2>/dev/null)
  p=$(curl -s -b "$FIN_JAR" -X POST http://localhost:5000/api/v1/payments -H 'Content-Type: application/json' -d "{\"recipientName\":\"Live Test Farmer ($FARMER_CODE)\",\"amount\":1553,\"milkLitres\":42.5,\"farmerId\":\"$FARMER_CODE\",\"collectionId\":\"$cid\",\"period\":\"$cperiod\"}")
  APAY_ID=$(echo "$p" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('data') or d).get('id',''))" 2>/dev/null)
  APAY_REF=$(echo "$p" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('data') or d).get('transactionRef',''))" 2>/dev/null)
  [ -n "$APAY_ID" ] && ok "async-phase Pending payment created ($tag)" || bad "async-phase Pending payment created ($tag)"
}
signed_webhook() { # signed_webhook <event> <eventId> <txnRef> — posts a signed webhook, prints the response
  local body="{\"event\":\"$1\",\"id\":\"$2\",\"payload\":{\"payout\":{\"entity\":{\"reference_id\":\"$3\",\"id\":\"po_$2\",\"utr\":\"ASYNCUTR001\"}}}}"
  local sig
  sig=$(sign_webhook "$body")
  curl -s -X POST http://localhost:5000/api/v1/payments/webhook -H 'Content-Type: application/json' -H "x-webhook-signature: $sig" -d "$body"
}

restart_api STUB_ASYNC=1
# Settled flow: settle -> 202 Processing, no allocations, pending unchanged,
# signed processed webhook -> Completed, replay -> replayed:true, no double-settle.
mk_async_payment async-ok
if [ -n "$APAY_ID" ]; then
  SETTLE2_CODE=$(curl -s -o /tmp/erp-settle2.json -w '%{http_code}' -b "$FIN_JAR" -X POST "http://localhost:5000/api/v1/payments/$APAY_ID/settle" -H 'Content-Type: application/json' -d '{"amount":1553}')
  [ "$SETTLE2_CODE" = "202" ] && grep -q '"status":"Processing"' /tmp/erp-settle2.json && ok "async settle -> 202 Processing" || bad "async settle -> 202 Processing (got $SETTLE2_CODE)"
  RESETTLE_PROC_CODE=$(curl -s -o /dev/null -w '%{http_code}' -b "$FIN_JAR" -X POST "http://localhost:5000/api/v1/payments/$APAY_ID/settle" -H 'Content-Type: application/json' -d '{"amount":1553}')
  [ "$RESETTLE_PROC_CODE" = "409" ] && ok "re-settle while Processing -> 409" || bad "re-settle while Processing ($RESETTLE_PROC_CODE)"
  farmer_pending 1553 && ok "pending unchanged while Processing" || bad "pending unchanged while Processing"
  WH_OK=$(signed_webhook payout.processed "EVT-ASYNC-OK-$RUN_SUFFIX" "$APAY_REF")
  echo "$WH_OK" | grep -q '"settled":true' && ok "signed processed webhook -> settled" || { bad "signed processed webhook"; echo "$WH_OK" | head -c 300; echo; }
  farmer_pending 0 && ok "pending 1553 -> 0 after webhook settle" || bad "pending 1553 -> 0 after webhook settle"
  WH_REPLAY=$(signed_webhook payout.processed "EVT-ASYNC-OK-$RUN_SUFFIX" "$APAY_REF")
  echo "$WH_REPLAY" | grep -q '"replayed":true' && ok "webhook replay -> replayed:true" || { bad "webhook replay"; echo "$WH_REPLAY" | head -c 300; echo; }
  # No double-settle on replay: totalSettled for this farmer is exactly
  # 1553 (first stub settle) + 1553 (async webhook settle) = 3106.
  curl -s -b "$JAR" http://localhost:5000/api/v1/payments/pending-summary | python3 -c "import sys,json; d=json.load(sys.stdin); rows=(d.get('data') or {}).get('perFarmer') or []; m=[r for r in rows if r.get('farmerId')=='$FARMER_CODE']; sys.exit(0 if m and float(m[0].get('totalSettled',-1))==3106 else 1)" 2>/dev/null && ok "no double-settle on replay (totalSettled 3106)" || bad "no double-settle on replay"
fi
# Failed flow: settle -> 202 Processing, signed failed webhook -> Failed,
# pending unchanged, re-settle allowed -> 202 Processing, processed
# webhook -> Completed.
mk_async_payment async-fail
if [ -n "$APAY_ID" ]; then
  SETTLE3_CODE=$(curl -s -o /dev/null -w '%{http_code}' -b "$FIN_JAR" -X POST "http://localhost:5000/api/v1/payments/$APAY_ID/settle" -H 'Content-Type: application/json' -d '{"amount":1553}')
  [ "$SETTLE3_CODE" = "202" ] && ok "failed-flow settle -> 202 Processing" || bad "failed-flow settle -> 202 Processing ($SETTLE3_CODE)"
  WH_FAIL=$(signed_webhook payout.failed "EVT-ASYNC-FAIL-$RUN_SUFFIX" "$APAY_REF")
  echo "$WH_FAIL" | grep -q '"failed":true' && ok "signed failed webhook -> Failed" || { bad "signed failed webhook"; echo "$WH_FAIL" | head -c 300; echo; }
  farmer_pending 1553 && ok "pending unchanged after failed webhook" || bad "pending unchanged after failed webhook"
  RESETTLE_FAIL_CODE=$(curl -s -o /dev/null -w '%{http_code}' -b "$FIN_JAR" -X POST "http://localhost:5000/api/v1/payments/$APAY_ID/settle" -H 'Content-Type: application/json' -d '{"amount":1553}')
  [ "$RESETTLE_FAIL_CODE" = "202" ] && ok "re-settle after Failed allowed -> 202" || bad "re-settle after Failed ($RESETTLE_FAIL_CODE)"
  WH_OK2=$(signed_webhook payout.processed "EVT-ASYNC-FAIL2-$RUN_SUFFIX" "$APAY_REF")
  echo "$WH_OK2" | grep -q '"settled":true' && ok "processed webhook after re-settle -> settled" || { bad "processed webhook after re-settle"; echo "$WH_OK2" | head -c 300; echo; }
  farmer_pending 0 && ok "pending 1553 -> 0 after failed-flow settle" || bad "pending 1553 -> 0 after failed-flow settle"
fi
restart_api

# --- Bilona batch + hash-chained trace ---
BIL=$(curl -s -b "$JAR" -X POST http://localhost:5000/api/v1/bilona/batches -H 'Content-Type: application/json' -d '{"milkLitres":20,"gheeKg":1,"method":"Bilona"}')
BATCH=$(echo "$BIL" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('data') or d).get('batchCode',''))" 2>/dev/null)
if [ -n "$BATCH" ]; then
  TRACE=$(curl -s -b "$JAR" "http://localhost:5000/api/v1/bilona/$BATCH/trace")
  echo "$TRACE" | grep -q 'verified":true' && ok "Bilona trace verified:true" || { bad "Bilona trace verified"; echo "$TRACE" | head -c 300; echo; }
else
  bad "Bilona batch create"
fi

# --- farmer self-registration (public, no auth) ---
CONSENT=$(curl -s http://localhost:5000/api/v1/farmer/register/consent)
echo "$CONSENT" | grep -q '"version":"v1"' && ok "public consent endpoint" || bad "public consent endpoint"
REG=$(curl -s -X POST http://localhost:5000/api/v1/farmer/register -H 'Content-Type: application/json' -d "{\"name\":\"Reg Test\",\"phone\":\"$PHONE_REG\",\"village\":\"Sikhar\",\"cattleCount\":2,\"consent\":true,\"consentVersion\":\"v1\",\"consentText\":\"I consent to the dairy cooperative collecting and storing my name, phone number, village and cattle count to process my farmer registration, verify my details, and contact me about milk collection and payments. I understand an administrator will review my registration before I am enrolled, and that no login account is created automatically — an administrator will set up my portal access after approval. I can ask for my registration details to be corrected or deleted by contacting the cooperative.\"}")
REG_ID=$(echo "$REG" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('data') or d).get('id',''))" 2>/dev/null)
[ -n "$REG_ID" ] && ok "public farmer registration submit" || { bad "public farmer registration submit"; echo "$REG" | head -c 300; echo; }
LIST=$(curl -s -b "$JAR" http://localhost:5000/api/v1/farmer/registrations)
echo "$LIST" | grep -q "$PHONE_REG" && ok "admin sees pending registration" || bad "admin sees pending registration"
UNAUTH=$(curl -s -o /dev/null -w '%{http_code}' http://localhost:5000/api/v1/farmer/registrations)
[ "$UNAUTH" = "401" ] && ok "admin registrations require auth (401)" || bad "admin registrations require auth ($UNAUTH)"
if [ -n "$REG_ID" ]; then
  APPR=$(curl -s -b "$JAR" -X POST "http://localhost:5000/api/v1/farmer/registrations/$REG_ID/approve" -H 'Content-Type: application/json' -d '{}')
  echo "$APPR" | grep -q 'FARM-' && ok "registration approve creates Farmer" || { bad "registration approve"; echo "$APPR" | head -c 300; echo; }
  echo "$APPR" | grep -q '"skipped-no-email"' && ok "approval notification: email skipped-no-email (no linked user)" || bad "approval notification email status"
  echo "$APPR" | grep -q '"skipped-not-configured"' && ok "approval notification: sms skipped-not-configured" || bad "approval notification sms status"
fi
# Second registration, approved WITH a linked user: no SMTP is configured
# here, so the email channel must report skipped-smtp-not-configured.
# The linked user must be FRESH and unlinked: reusing a demo user (e.g.
# operations.manager@dairyos.enterprise) fails with 409 on repeat runs,
# because the link from an earlier run persists in the demo DB. The helper
# below creates one throwaway unlinked user per run (unique email) and
# prints only its email; it refuses against Postgres by design.
LINKED_EMAIL=$(SMOKE_LINKED_SUFFIX="$RUN_SUFFIX" npx tsx scripts/create_smoke_linked_user.ts 2>/tmp/erp-linked-user.err) || { bad "create fresh linked user for approve check"; cat /tmp/erp-linked-user.err; LINKED_EMAIL=""; }
[ -n "$LINKED_EMAIL" ] && ok "fresh unlinked user created for approve check" || bad "fresh unlinked user created for approve check"
CONSENT_TEXT=$(curl -s http://localhost:5000/api/v1/farmer/register/consent | python3 -c "import sys,json; print(json.load(sys.stdin)['data']['text'])")
REG2_JSON=$(CONSENT_TEXT="$CONSENT_TEXT" PHONE_REG2="98768${RUN_SUFFIX}" python3 -c "import json,os; print(json.dumps({'name':'Reg Test 2','phone':os.environ['PHONE_REG2'],'village':'Sikhar','cattleCount':1,'consent':True,'consentVersion':'v1','consentText':os.environ['CONSENT_TEXT']}))")
REG2=$(curl -s -X POST http://localhost:5000/api/v1/farmer/register -H 'Content-Type: application/json' -d "$REG2_JSON")
REG2_ID=$(echo "$REG2" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('data') or d).get('id',''))" 2>/dev/null)
if [ -n "$REG2_ID" ]; then
  APPR2=$(curl -s -b "$JAR" -X POST "http://localhost:5000/api/v1/farmer/registrations/$REG2_ID/approve" -H 'Content-Type: application/json' -d "{\"userEmail\":\"$LINKED_EMAIL\"}")
  echo "$APPR2" | grep -q 'FARM-' && ok "registration approve with linked user" || { bad "registration approve with linked user"; echo "$APPR2" | head -c 300; echo; }
  echo "$APPR2" | grep -q '"skipped-smtp-not-configured"' && ok "approval notification: email skipped-smtp-not-configured" || bad "approval notification email status (linked user)"
else
  bad "second registration submit"
fi

# --- farmer portal access (D6) ---
# The existing Live Test Farmer ($FARMER_CODE / $PHONE_FARMER) requests a
# portal login; approve provisions a Farmer-role user with NO password;
# the farmer sets it via the reset flow (no SMTP is configured here, so
# the reset token is read from the DEV ONLY server-log line — throwaway
# demo DB only, never a production flow) and the portal stays
# farmer-scoped. Farmer B's request is rejected instead: no login exists.
PORTAL_CONSENT=$(curl -s http://localhost:5000/api/v1/farmer/portal-access/consent)
echo "$PORTAL_CONSENT" | grep -q '"version":"v1"' && ok "portal-access consent endpoint" || bad "portal-access consent endpoint"
PORTAL_EMAIL="d6.portal.${RUN_SUFFIX}@example.invalid"
PORTAL_CONSENT_TEXT=$(echo "$PORTAL_CONSENT" | python3 -c "import sys,json; print(json.load(sys.stdin)['data']['text'])")
PORTAL_REQ_JSON=$(FARMER_CODE="$FARMER_CODE" PHONE_FARMER="$PHONE_FARMER" PORTAL_EMAIL="$PORTAL_EMAIL" PORTAL_CONSENT_TEXT="$PORTAL_CONSENT_TEXT" python3 -c "import json,os; print(json.dumps({'farmerCode':os.environ['FARMER_CODE'],'phone':os.environ['PHONE_FARMER'],'email':os.environ['PORTAL_EMAIL'],'consent':True,'consentVersion':'v1','consentText':os.environ['PORTAL_CONSENT_TEXT']}))")
PORTAL_REQ=$(curl -s -X POST http://localhost:5000/api/v1/farmer/portal-access/request -H 'Content-Type: application/json' -d "$PORTAL_REQ_JSON")
PORTAL_REQ_ID=$(echo "$PORTAL_REQ" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('data') or d).get('id',''))" 2>/dev/null)
[ -n "$PORTAL_REQ_ID" ] && ok "portal-access request submit (existing farmer)" || { bad "portal-access request submit"; echo "$PORTAL_REQ" | head -c 300; echo; }
WRONG_PHONE_CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST http://localhost:5000/api/v1/farmer/portal-access/request -H 'Content-Type: application/json' -d "{\"farmerCode\":\"$FARMER_CODE\",\"phone\":\"9000000099\",\"email\":\"d6.wrong.${RUN_SUFFIX}@example.invalid\",\"consent\":true,\"consentVersion\":\"v1\",\"consentText\":\"$PORTAL_CONSENT_TEXT\"}")
[ "$WRONG_PHONE_CODE" = "404" ] && ok "portal-access wrong phone -> 404" || bad "portal-access wrong phone ($WRONG_PHONE_CODE)"
DUP_PORTAL_CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST http://localhost:5000/api/v1/farmer/portal-access/request -H 'Content-Type: application/json' -d "$PORTAL_REQ_JSON")
[ "$DUP_PORTAL_CODE" = "409" ] && ok "portal-access duplicate pending -> 409" || bad "portal-access duplicate pending ($DUP_PORTAL_CODE)"
PORTAL_LIST=$(curl -s -b "$JAR" http://localhost:5000/api/v1/farmer/portal-access-requests)
echo "$PORTAL_LIST" | grep -q "$PORTAL_EMAIL" && ok "admin sees pending portal-access request" || bad "admin sees pending portal-access request"
PORTAL_UNAUTH=$(curl -s -o /dev/null -w '%{http_code}' http://localhost:5000/api/v1/farmer/portal-access-requests)
[ "$PORTAL_UNAUTH" = "401" ] && ok "portal-access queue requires auth (401)" || bad "portal-access queue requires auth ($PORTAL_UNAUTH)"
if [ -n "$PORTAL_REQ_ID" ]; then
  PORTAL_APPR=$(curl -s -b "$JAR" -X POST "http://localhost:5000/api/v1/farmer/portal-access-requests/$PORTAL_REQ_ID/approve" -H 'Content-Type: application/json' -d '{}')
  echo "$PORTAL_APPR" | grep -q "$PORTAL_EMAIL" && ok "portal-access approve provisions login" || { bad "portal-access approve provisions login"; echo "$PORTAL_APPR" | head -c 300; echo; }
  echo "$PORTAL_APPR" | grep -q '"skipped-smtp-not-configured"' && ok "portal approval notification: email skipped-smtp-not-configured" || bad "portal approval notification email status"
  echo "$PORTAL_APPR" | grep -q '"skipped-not-configured"' && ok "portal approval notification: sms skipped-not-configured" || bad "portal approval notification sms status"
  echo "$PORTAL_APPR" | grep -q 'passwordHash' && bad "portal approve leaks password hash" || ok "portal approve response has no password hash"
fi
PORTAL_PRE_CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST http://localhost:5000/api/v1/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$PORTAL_EMAIL\",\"password\":\"PortalPass123!\"}")
[ "$PORTAL_PRE_CODE" = "401" ] && ok "portal login before password set -> 401" || bad "portal login before password set ($PORTAL_PRE_CODE)"
curl -s -X POST http://localhost:5000/api/v1/auth/request-password-reset -H 'Content-Type: application/json' -d "{\"email\":\"$PORTAL_EMAIL\"}" > /dev/null
sleep 1
PORTAL_TOKEN=$(grep -F "Password-reset token for $PORTAL_EMAIL" /tmp/erp-live-api.log | tail -1 | sed -n 's/.*: \([0-9a-f]\{64\}\) .*/\1/p')
[ -n "$PORTAL_TOKEN" ] && ok "reset token issued for portal user (dev log)" || bad "reset token issued for portal user"
if [ -n "$PORTAL_TOKEN" ]; then
  PORTAL_RESET=$(curl -s -X POST http://localhost:5000/api/v1/auth/reset-password -H 'Content-Type: application/json' -d "{\"token\":\"$PORTAL_TOKEN\",\"newPassword\":\"PortalPass123!\"}")
  echo "$PORTAL_RESET" | grep -q '"success":true' && ok "portal user sets password via reset flow" || { bad "portal user sets password via reset flow"; echo "$PORTAL_RESET" | head -c 300; echo; }
  PORTAL_JAR=/tmp/erp-live-cookies-portal.txt; rm -f "$PORTAL_JAR"
  PORTAL_LOGIN=$(curl -s -c "$PORTAL_JAR" -X POST http://localhost:5000/api/v1/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$PORTAL_EMAIL\",\"password\":\"PortalPass123!\"}")
  echo "$PORTAL_LOGIN" | grep -q '"role":"Farmer"' && ok "portal login works after password set (role Farmer)" || { bad "portal login works after password set"; echo "$PORTAL_LOGIN" | head -c 300; echo; }
  PORTAL_ME=$(curl -s -b "$PORTAL_JAR" http://localhost:5000/api/v1/farmer/me)
  echo "$PORTAL_ME" | grep -q "$FARMER_CODE" && ok "portal /me returns own farmer" || { bad "portal /me returns own farmer"; echo "$PORTAL_ME" | head -c 300; echo; }
  PORTAL_COLL=$(curl -s -b "$PORTAL_JAR" http://localhost:5000/api/v1/farmer/collections)
  echo "$PORTAL_COLL" | python3 -c "import sys,json; d=json.load(sys.stdin); rows=d.get('data') or []; sys.exit(0 if rows and all(r.get('farmerId')=='$FARMER_CODE' for r in rows) else 1)" 2>/dev/null && ok "portal /collections farmer-scoped (only own rows)" || { bad "portal /collections farmer-scoped"; echo "$PORTAL_COLL" | head -c 300; echo; }
  PORTAL_BIZ_CODE=$(curl -s -o /dev/null -w '%{http_code}' -b "$PORTAL_JAR" http://localhost:5000/api/v1/farmers)
  [ "$PORTAL_BIZ_CODE" = "403" ] && ok "portal user blocked from business API (403)" || bad "portal user blocked from business API ($PORTAL_BIZ_CODE)"
else
  bad "portal user sets password via reset flow"
  bad "portal login works after password set"
  bad "portal /me returns own farmer"
  bad "portal /collections farmer-scoped"
  bad "portal user blocked from business API"
fi
# Reject flow: Farmer B requests portal access, admin rejects, no login.
PORTAL_EMAIL_B="d6.portal.b.${RUN_SUFFIX}@example.invalid"
PORTAL_REQ_B_JSON=$(FARMER_B_CODE="$FARMER_B_CODE" PORTAL_EMAIL_B="$PORTAL_EMAIL_B" PORTAL_CONSENT_TEXT="$PORTAL_CONSENT_TEXT" python3 -c "import json,os; print(json.dumps({'farmerCode':os.environ['FARMER_B_CODE'],'contactNumber':'98767${RUN_SUFFIX}','email':os.environ['PORTAL_EMAIL_B'],'consent':True,'consentVersion':'v1','consentText':os.environ['PORTAL_CONSENT_TEXT']}))")
PORTAL_REQ_B=$(curl -s -X POST http://localhost:5000/api/v1/farmer/portal-access/request -H 'Content-Type: application/json' -d "$PORTAL_REQ_B_JSON")
PORTAL_REQ_B_ID=$(echo "$PORTAL_REQ_B" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('data') or d).get('id',''))" 2>/dev/null)
if [ -n "$PORTAL_REQ_B_ID" ]; then
  PORTAL_REJ=$(curl -s -b "$JAR" -X POST "http://localhost:5000/api/v1/farmer/portal-access-requests/$PORTAL_REQ_B_ID/reject" -H 'Content-Type: application/json' -d '{"reason":"Phone could not be verified."}')
  echo "$PORTAL_REJ" | grep -q '"status":"Rejected"' && ok "portal-access reject records Rejected" || { bad "portal-access reject records Rejected"; echo "$PORTAL_REJ" | head -c 300; echo; }
  PORTAL_REJ_LOGIN_CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST http://localhost:5000/api/v1/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$PORTAL_EMAIL_B\",\"password\":\"PortalPass123!\"}")
  [ "$PORTAL_REJ_LOGIN_CODE" = "401" ] && ok "rejected portal request has no login (401)" || bad "rejected portal request has no login ($PORTAL_REJ_LOGIN_CODE)"
else
  bad "portal-access request submit (farmer B)"
  bad "portal-access reject records Rejected"
  bad "rejected portal request has no login"
fi

# --- password-reset request (no SMTP configured -> 200 always) ---
RESET=$(curl -s -o /dev/null -w '%{http_code}' -X POST http://localhost:5000/api/v1/auth/request-password-reset -H 'Content-Type: application/json' -d '{"email":"operations.manager@dairyos.enterprise"}')
[ "$RESET" = "200" ] && ok "password-reset request 200-always" || bad "password-reset request ($RESET)"

# --- GST invoice (seeded order) ---
ORDERS=$(curl -s -b "$JAR" http://localhost:5000/api/v1/sales/orders)
ORDER_ID=$(echo "$ORDERS" | python3 -c "import sys,json; d=json.load(sys.stdin); rows=d.get('data') or []; print(rows[0].get('id','') if rows else '')" 2>/dev/null)
if [ -n "$ORDER_ID" ]; then
  INV=$(curl -s -b "$JAR" "http://localhost:5000/api/v1/sales/orders/$ORDER_ID/invoice?buyerState=Uttar%20Pradesh&buyerStateCode=09")
  echo "$INV" | grep -q '"gstUnverified":true' && ok "invoice gstUnverified:true" || bad "invoice gstUnverified"
  echo "$INV" | grep -q 'cgstAmount' && ok "invoice has CGST/SGST split" || bad "invoice CGST/SGST split"
  echo "$INV" | grep -q 'igstAmount' && ok "invoice has IGST field" || bad "invoice IGST field"
  echo "$INV" | grep -q 'warnings' && ok "invoice carries warnings" || bad "invoice warnings"
else
  echo "SKIP: no seeded order for invoice check"
fi

# --- webhook fail-closed ---
WH=$(curl -s -o /dev/null -w '%{http_code}' -X POST http://localhost:5000/api/v1/payments/webhook -H 'Content-Type: application/json' -d '{"event":"payment.processed"}')
[ "$WH" = "401" ] || [ "$WH" = "503" ] && ok "webhook unsigned -> $WH (fail-closed)" || bad "webhook fail-closed ($WH)"

# --- reset page serves ---
check "reset page serves (path)" bash -c "curl -s 'http://localhost:3000/reset-password?token=x' | grep -q 'root'"
check "farmer-register page serves (hash route)" bash -c "curl -s 'http://localhost:3000/' | grep -q 'root'"
check "farmer-portal-access page serves (hash route, D6)" bash -c "curl -s 'http://localhost:3000/#/farmer-portal-access' | grep -q 'root'"

# --- D4 offline full mode: sync queue replay-safety + no duplicates ---
# The browser QA covers the offline UI flow; these API checks cover the
# server side the UI depends on: the pricing endpoint the cache reads,
# the queue ack, the replay guard (same operationId twice -> one record),
# the farmer op, and the unsupported-entity conflict.
PRICING_JSON=$(curl -s -b "$JAR" http://localhost:5000/api/v1/settings/pricing)
echo "$PRICING_JSON" | grep -q '"version":1' && echo "$PRICING_JSON" | grep -q '"baseRate":34.5' && ok "pricing endpoint returns v1 + baseRate 34.5 (offline cache source)" || { bad "pricing endpoint v1/baseRate"; echo "$PRICING_JSON" | head -c 300; echo; }
OFF_OP_ID="live-offline-op-$RUN_SUFFIX"
OFF_REQ_ID="live-offline-$RUN_SUFFIX"
OFF_COLL_JSON=$(python3 -c "import json; print(json.dumps({'operations':[{'operationId':'$OFF_OP_ID','entity':'collection','payload':{'farmerId':'$FARMER_CODE','date':'2026-12-21','shift':'Morning','centre':'Anand Collection Centre','quantityLitres':10,'fat':4.4,'snf':8.6,'temperatureC':18,'requestId':'$OFF_REQ_ID','pricedFromCachedSettings':True,'cachedPricingVersion':1}}]}))")
OFF_SYNC1=$(curl -s -b "$JAR" -X POST http://localhost:5000/api/v1/sync/queue -H 'Content-Type: application/json' -d "$OFF_COLL_JSON")
echo "$OFF_SYNC1" | grep -q '"status":"Acked"' && ok "offline queue collection op acked" || { bad "offline queue collection op acked"; echo "$OFF_SYNC1" | head -c 300; echo; }
OFF_SYNC2=$(curl -s -b "$JAR" -X POST http://localhost:5000/api/v1/sync/queue -H 'Content-Type: application/json' -d "$OFF_COLL_JSON")
echo "$OFF_SYNC2" | grep -q '"replayed":true' && ok "same operationId replayed (no duplicate apply)" || { bad "same operationId replayed"; echo "$OFF_SYNC2" | head -c 300; echo; }
OFF_COUNT=$(curl -s -b "$JAR" "http://localhost:5000/api/v1/collections?limit=500" | python3 -c "import sys,json; d=json.load(sys.stdin); rows=d.get('data') or []; print(sum(1 for r in rows if r.get('collectionCode')=='CC-01-$OFF_REQ_ID'))" 2>/dev/null)
[ "$OFF_COUNT" = "1" ] && ok "offline collection exists exactly once after replay" || bad "offline collection exists exactly once (count=$OFF_COUNT)"
OFF_FARMER_JSON=$(python3 -c "import json; print(json.dumps({'operations':[{'operationId':'live-offline-farmer-$RUN_SUFFIX','entity':'farmer','payload':{'name':'Live Offline Farmer $RUN_SUFFIX','village':'Sikhar','contactNumber':'98764${RUN_SUFFIX}','cattleCount':1}}]}))")
OFF_FARMER_SYNC=$(curl -s -b "$JAR" -X POST http://localhost:5000/api/v1/sync/queue -H 'Content-Type: application/json' -d "$OFF_FARMER_JSON")
echo "$OFF_FARMER_SYNC" | grep -q '"status":"Acked"' && ok "offline queue farmer op acked" || { bad "offline queue farmer op acked"; echo "$OFF_FARMER_SYNC" | head -c 300; echo; }
curl -s -b "$JAR" "http://localhost:5000/api/v1/farmers?search=Live%20Offline%20Farmer%20$RUN_SUFFIX" | grep -q "Live Offline Farmer $RUN_SUFFIX" && ok "offline-queued farmer visible via API" || bad "offline-queued farmer visible via API"
OFF_BAD_JSON=$(python3 -c "import json; print(json.dumps({'operations':[{'operationId':'live-offline-bad-$RUN_SUFFIX','entity':'spaceship','payload':{}}]}))")
OFF_BAD=$(curl -s -b "$JAR" -X POST http://localhost:5000/api/v1/sync/queue -H 'Content-Type: application/json' -d "$OFF_BAD_JSON")
echo "$OFF_BAD" | grep -q '"status":"Conflict"' && ok "unsupported sync entity -> Conflict (not silently dropped)" || { bad "unsupported sync entity Conflict"; echo "$OFF_BAD" | head -c 300; echo; }

# --- first-admin provisioning script (dry-run only, isolated DB) ---
# A fresh DB (migrated, unseeded) so the smoke DB is untouched.
export PRISMA_ENGINES_CHECKSUM_IGNORE_MISSING=1 PRISMA_SCHEMA_ENGINE_BINARY=$PWD/node_modules/@prisma/engines/schema-engine-debian-openssl-3.0.x PRISMA_QUERY_ENGINE_BINARY=$PWD/node_modules/@prisma/engines/libquery_engine-debian-openssl-3.0.x.so.node
rm -f prisma/provision-smoke.db
DATABASE_URL=file:./provision-smoke.db npx prisma migrate deploy > /dev/null 2>&1
env "PROVISION_ADMIN_EMAIL=smoke.admin@example.com" "PROVISION_ADMIN_NAME=Smoke Admin" "PROVISION_ADMIN_PASSWORD=SmokeAdmin123!" "DATABASE_URL=file:./provision-smoke.db" npm run provision:admin -- --dry-run > /tmp/erp-prov-dry1.txt 2>&1; PROV_DRY1_CODE=$?
[ "$PROV_DRY1_CODE" = "0" ] && grep -q 'smoke.admin@example.com' /tmp/erp-prov-dry1.txt && ok "provision --dry-run reports the admin" || { bad "provision --dry-run (exit $PROV_DRY1_CODE)"; head -c 300 /tmp/erp-prov-dry1.txt; echo; }
env "PROVISION_ADMIN_EMAIL=smoke.admin@example.com" "PROVISION_ADMIN_NAME=Smoke Admin" "PROVISION_ADMIN_PASSWORD=SmokeAdmin123!" "DATABASE_URL=file:./provision-smoke.db" npm run provision:admin -- --dry-run > /tmp/erp-prov-dry2.txt 2>&1; PROV_DRY2_CODE=$?
[ "$PROV_DRY2_CODE" = "0" ] && ok "provision --dry-run twice (writes nothing)" || bad "provision --dry-run twice (exit $PROV_DRY2_CODE)"
npm run provision:admin -- --help > /tmp/erp-prov-help.txt 2>&1; PROV_HELP_CODE=$?
[ "$PROV_HELP_CODE" = "0" ] && grep -qi 'dry-run' /tmp/erp-prov-help.txt && ok "provision --help works" || bad "provision --help (exit $PROV_HELP_CODE)"
rm -f prisma/provision-smoke.db

cleanup
trap - INT TERM EXIT
echo "----------------------------------------"
echo "LIVE SMOKE: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
