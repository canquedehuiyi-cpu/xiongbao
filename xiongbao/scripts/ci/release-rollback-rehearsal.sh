#!/usr/bin/env bash
# The upgrade from the last release to this tree and the way back, with the last release's published image and
# a volume it built, the way a one-container server takes them.
#
#   bash scripts/ci/release-rollback-rehearsal.sh <last release's image> <image under test> <evidence dir>
#
# Run from xiongbao/, with Docker and bun. It removes the containers and volumes it names (all prefixed
# xb-rollback-) before it starts and when it ends: never on a machine that runs anything under those names.
#
# The story:
#   1. The last release on new volumes. A person signs up and makes a group; an employee's file and a browser
#      login are there. The backup is taken with the deployment manual's own commands.
#   2. This tree's image on the same volume: every migration has run, the person signs in, the group is there,
#      and they make a second one.
#   3. The way back is the old image on the same volume and nothing else: it starts, the person signs in and
#      both groups are there.
#   4. This tree's image again: it starts and runs no migration twice.
#      Steps 3 and 4 are left out when release-policy.json says `rollbackCompatible: false`: that release's way
#      back is the backup, which is step 5, and its notes have to say so.
#   5. The backup of step 1, restored with the manual's own commands while this tree serves: a second server
#      from the old image on new volumes, the restore, and the switch to the usual name and port. The person
#      signs in, the first group is there and the second is not, and the files are back. This tree's image then
#      upgrades it. A damaged backup first: the commands stop there and leave the server stopped, and run again
#      with the whole one they restore it. Somebody stopped after the backup is still stopped after the restore,
#      and no sign-in of the backup is.
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "usage: bash scripts/ci/release-rollback-rehearsal.sh <last release's image> <image under test> <evidence dir>" >&2
  exit 2
fi
OLD_IMAGE=$1
NEW_IMAGE=$2
EVIDENCE=$3
NAME=xb-rollback
WORK=$(mktemp -d)
KEY=$(head -c 32 /dev/urandom | base64 | tr -d '\n')
SECRET=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
REHEARSAL_PASSWORD=$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')
export REHEARSAL_PASSWORD
EMAIL=rollback@example.test
STOPPED=rollback-stopped@example.test
mkdir -p "$EVIDENCE"
: >"$EVIDENCE/result.txt"
FAILS=0
RUN=0

pass() { echo "ok - $1" | tee -a "$EVIDENCE/result.txt"; }
fail() {
  echo "FAIL: $1" | tee -a "$EVIDENCE/result.txt" >&2
  FAILS=$((FAILS + 1))
}
expect() { # what expected actual
  if [ "$2" = "$3" ]; then pass "$1"; else fail "$1: expected '$2', got '$3'"; fi
}
die() {
  echo "FAIL: $1" | tee -a "$EVIDENCE/result.txt" >&2
  exit 1
}
remove_all() {
  docker ps -aq --filter "name=^$NAME" | xargs -r docker rm -f >/dev/null
  docker volume ls -q | { grep "^$NAME-" || true; } | xargs -r docker volume rm -f >/dev/null
}
cleanup() {
  remove_all
  rm -rf "$WORK"
}
trap cleanup EXIT
remove_all
# The settings a server keeps in its env file.
cat >"$WORK/.env.delivery" <<ENV
EMBEDDED_POSTGRES=on
EMBEDDED_COMPUTER=off
DO_NOT_TRACK=1
XIONGBAO_SINGLE_USER=false
XIONGBAO_PUBLIC_URL=http://127.0.0.1:3772
BETTER_AUTH_URL=http://127.0.0.1:3772
BETTER_AUTH_SECRET=$SECRET
INITIAL_ADMIN_EMAILS=$EMAIL
SIGNUP_MODE=open
KEY_ENCRYPTION_KEY=$KEY
ENV

# start <volume prefix> <image> <what>: a container with the embedded database and accounts, as a server runs one.
start() {
  RUN=$((RUN + 1))
  docker run -d --name "$NAME" -p 127.0.0.1:3772:3001 \
    -v "$1-db:/var/lib/postgresql" -v "$1-workspace:/workspace" -v "$1-profiles:/profiles" \
    --env-file "$WORK/.env.delivery" "$2" >/dev/null
  wait_healthy "$3"
}
wait_healthy() { # what [container and port, when it is not the usual one]
  local deadline=$((SECONDS + 180))
  until curl -fsS --max-time 3 "http://127.0.0.1:${3:-3772}/health" >/dev/null 2>&1; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      docker logs "${2:-$NAME}" >"$EVIDENCE/$(printf '%02d' "$RUN").log" 2>&1 || true
      die "$1: not healthy within 180 seconds"
    fi
    sleep 2
  done
  pass "$1"
}
# As the manual stops a container: SIGTERM and 30 seconds, never a kill.
stop() {
  docker stop --time 30 "$NAME" >/dev/null
  docker logs "$NAME" >"$EVIDENCE/$(printf '%02d' "$RUN").log" 2>&1 || true
  docker rm "$NAME" >/dev/null
}
running() { docker inspect --format '{{.State.Running}}' "$1"; }
owner_sql() {
  docker exec -i "$NAME" sh -c 'u=$(cat /run/s6/container_environment/MIGRATION_DATABASE_URL); exec /usr/lib/postgresql/16/bin/psql "$u" -X -q -A -t -v ON_ERROR_STOP=1'
}
run_sql_on_stopped() { # container sql_file [extra psql flags...]
  local c=$1 sql_file=$2
  shift 2
  docker run --rm -i --volumes-from "$c" --entrypoint sh "$(docker inspect --format '{{.Image}}' "$c")" -c '
    set -eu
    bin=/usr/lib/postgresql/16/bin
    home=/var/lib/postgresql
    export PGPASSWORD="$(cat $home/pgpassword)" PGHOST=127.0.0.1 PGUSER=xiongbao
    postgres() { runuser -u postgres -- $bin/pg_ctl -D $home/data -l /tmp/postgres.log -w "$@" >&2; }
    postgres start -o "-c listen_addresses=127.0.0.1"
    trap "postgres stop -m fast" EXIT
    "$bin/psql" -d xiongbao -X -v ON_ERROR_STOP=1 "$@"
  ' sh "$@" <"$sql_file"
}
check_device_schema() { # label
  local missing
  missing=$(owner_sql <<'SQL'
SELECT coalesce(string_agg(req, ',' ORDER BY req), '')
FROM (VALUES
  ('table:device_pair_codes', to_regclass('public.device_pair_codes') IS NOT NULL),
  ('table:registered_devices', to_regclass('public.registered_devices') IS NOT NULL),
  ('col:device_pair_codes.code', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='device_pair_codes' AND column_name='code')),
  ('col:device_pair_codes.tenant_id', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='device_pair_codes' AND column_name='tenant_id')),
  ('col:device_pair_codes.minted_by_user_id', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='device_pair_codes' AND column_name='minted_by_user_id')),
  ('col:device_pair_codes.used_at', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='device_pair_codes' AND column_name='used_at')),
  ('col:device_pair_codes.expires_at', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='device_pair_codes' AND column_name='expires_at')),
  ('col:device_pair_codes.device_id', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='device_pair_codes' AND column_name='device_id')),
  ('col:registered_devices.id', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='registered_devices' AND column_name='id')),
  ('col:registered_devices.tenant_id', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='registered_devices' AND column_name='tenant_id')),
  ('col:registered_devices.device_id', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='registered_devices' AND column_name='device_id')),
  ('col:registered_devices.name', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='registered_devices' AND column_name='name')),
  ('col:registered_devices.paired_by_user_id', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='registered_devices' AND column_name='paired_by_user_id')),
  ('col:registered_devices.last_seen_at', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='registered_devices' AND column_name='last_seen_at'))
) AS checks(req, ok)
WHERE NOT ok;
SQL
)
  expect "$1" "" "$missing"
}
ledger() { echo "SELECT count(*) || ' ' || coalesce(string_agg(hash, ',' ORDER BY created_at), '') FROM drizzle.__drizzle_migrations;" | owner_sql; }
# Every right on every table and function, whoever holds it: a restore must neither widen nor narrow them.
rights() {
  owner_sql <<'SQL' | sha256sum | cut -d' ' -f1
SELECT 'table', c.oid::regclass::text, a.grantee::regrole::text, a.privilege_type
  FROM pg_class c, aclexplode(c.relacl) a WHERE c.relnamespace IN ('public'::regnamespace, 'drizzle'::regnamespace)
UNION ALL
SELECT 'function', p.oid::regprocedure::text, a.grantee::regrole::text, a.privilege_type
  FROM pg_proc p, aclexplode(p.proacl) a WHERE p.pronamespace = 'public'::regnamespace
ORDER BY 1, 2, 3, 4;
SQL
}
person() { bun scripts/ci/release-rollback-data.mjs "$@"; }
# The manual's own block between two markers, run as a person pastes it: as written but for the names, the
# image and nothing else, in a shell that goes on after an error unless the block itself says otherwise. `r`,
# the restored server's name, is what the first restore block made it, as in that person's terminal.
R=
manual() { # marker
  local block
  block=$(awk -v start="<!-- $1:start -->" -v end="<!-- $1:end -->" '$0 == start {on = 1; next} $0 == end {on = 0} on' docs/deployment-xiongbao.md | sed '/^```/d')
  # The restore drops a whole database: only the switch may name the server in use.
  case "$1:$block" in
    *:) die "docs/deployment-xiongbao.md has no $1 block" ;;
    backup:*xiongbao-restore* | backup-files:*xiongbao-restore* | restore-revoked:*xiongbao-restore*) die "the $1 block names a restored server" ;;
    restore-new:*xiongbao-local* | restore:*xiongbao-local* | restore-start:*xiongbao-local*) die "the $1 block names the server in use" ;;
  esac
  # The one block written for either: here it is for the restored server.
  [ "$1" != stop-revoked-run ] || block=${block/c=xiongbao-local/'c="$r"'}
  block=${block//xiongbao-local/$NAME}
  block=${block//xiongbao-restore-/$NAME-restored-}
  block=${block//"ghcr.io/canquedehuiyi-cpu/xiongbao@sha256:<备份时那个版本的 digest>"/$OLD_IMAGE}
  printf '%s\n' "$block" 'status=$?; printf %s "$r" >r; exit $status' >"$WORK/$1.sh"
  (cd "$WORK" && r="$R" bash "$1.sh") || return
  R=$(cat "$WORK/r")
}

SWAP_BACK=$(bun -p 'require("./release-policy.json").compatibility.database.rollbackCompatible === true')
# The ledger this tree's folder leaves, as ledger() prints it.
FOLDER_LEDGER=$(bun -e '
  const { readFileSync } = require("fs");
  const { createHash } = require("crypto");
  const entries = JSON.parse(readFileSync("server/drizzle/meta/_journal.json", "utf8")).entries;
  const hashes = entries.map((e) => createHash("sha256").update(readFileSync(`server/drizzle/${e.tag}.sql`)).digest("hex"));
  console.log(`${hashes.length} ${hashes.join(",")}`);')

# 1. ------------------------------------------------------------------------------------------------
start "$NAME" "$OLD_IMAGE" "the last release starts on a new volume"
person sign-up "$EMAIL"
person add "$EMAIL" before-upgrade
expect "the group is there" before-upgrade "$(person list "$EMAIL")"
person sign-up "$STOPPED"
check_device_schema "the last release has the device and pairing tables"
# At the backup boundary two live codes (one revoked after snapshot, one left untouched so restore itself
# must invalidate it), one spent code, and one paired device exist. An hour, so that they are still live
# when a slow machine comes to the restore.
owner_sql <<SQL
INSERT INTO device_pair_codes (code, tenant_id, minted_by_user_id, expires_at)
  SELECT v.code, u.id, u.id, now() + interval '1 hour'
  FROM users u, (VALUES ('TESTWXYZ'), ('TESTKEEP')) AS v(code)
  WHERE u.email = '$EMAIL';
INSERT INTO device_pair_codes (code, tenant_id, minted_by_user_id, expires_at, used_at, device_id)
  SELECT 'TESTSPNT', id, id, now() + interval '1 hour', now(), 'dev-before'
  FROM users WHERE email = '$EMAIL';
INSERT INTO registered_devices (tenant_id, device_id, name, token_hash, paired_by_user_id)
  SELECT id, 'dev-before', 'rehearsal-device', 'rehearsal-token-hash', id
  FROM users WHERE email = '$EMAIL';
SQL
expect "two pending pairings, one spent code and one device exist at backup" "2 1 1" \
  "$(echo "SELECT (SELECT count(*) FROM device_pair_codes WHERE code IN ('TESTWXYZ','TESTKEEP') AND used_at IS NULL AND expires_at > now()) || ' ' || (SELECT count(*) FROM device_pair_codes WHERE code = 'TESTSPNT' AND used_at IS NOT NULL) || ' ' || (SELECT count(*) FROM registered_devices WHERE device_id = 'dev-before');" | owner_sql)"
OLD_LEDGER=$(ledger)
OLD_RIGHTS=$(rights)
manual backup
[ -s "$WORK/backup/database.dump" ] && pass "the manual's backup commands leave a dump" || die "no dump"
docker exec "$NAME" sh -c 'umask 077; mkdir /workspace/rehearsal; echo kept >/workspace/rehearsal/note.txt; echo login >/profiles/rehearsal.txt; chown -R 1234:1234 /workspace/rehearsal'
manual backup-files
expect "the manual's file backup stopped the server first" false "$(running "$NAME")"
stop

# 2. ------------------------------------------------------------------------------------------------
start "$NAME" "$NEW_IMAGE" "this tree starts on the last release's volume"
expect "every migration has run" "$FOLDER_LEDGER" "$(ledger)"
check_device_schema "this tree has the device and pairing tables"
expect "the person signs in and finds the group" before-upgrade "$(person list "$EMAIL")"
person add "$EMAIL" after-upgrade
printf 'last_release=%s\nthis_tree=%s\nnew_migrations=%s\n' "$OLD_IMAGE" "$NEW_IMAGE" "$((${FOLDER_LEDGER%% *} - ${OLD_LEDGER%% *}))" | tee "$EVIDENCE/images.txt"
stop

# 3. ------------------------------------------------------------------------------------------------
if [ "$SWAP_BACK" = true ]; then
  start "$NAME" "$OLD_IMAGE" "the way back: the last release starts on the upgraded volume, nothing undone"
  expect "the person signs in and finds both groups" after-upgrade,before-upgrade "$(person list "$EMAIL")"
  expect "the ledger still holds this tree's migrations" "$FOLDER_LEDGER" "$(ledger)"
  stop

  # 4. ------------------------------------------------------------------------------------------------
  start "$NAME" "$NEW_IMAGE" "after the way back, this tree starts again"
  expect "no migration ran twice" "$FOLDER_LEDGER" "$(ledger)"
  expect "both groups are there" after-upgrade,before-upgrade "$(person list "$EMAIL")"
  stop
else
  echo "release-policy.json: rollbackCompatible is false, so the way back is the backup" | tee -a "$EVIDENCE/result.txt"
fi

# 5. ------------------------------------------------------------------------------------------------
start "$NAME" "$NEW_IMAGE" "this tree serves while a second server is made ready"
owner_sql <<SQL
INSERT INTO revoked_access (email, revoked_by) VALUES ('$STOPPED', 'rehearsal');
UPDATE device_pair_codes SET expires_at = to_timestamp(0) WHERE code = 'TESTWXYZ';
DELETE FROM registered_devices WHERE device_id = 'dev-before';
SQL
manual restore-new
wait_healthy "the last release starts on new volumes beside it" "$R" 3780
docker stop --time 30 "$NAME" >/dev/null
manual restore-revoked
expect "the manual takes the stopped people out of the old database" "$STOPPED" "$(cut -f1 "$WORK/backup/revoked.tsv")"
mv "$WORK/backup/database.dump" "$WORK/whole.dump"
head -c "$(($(stat -c %s "$WORK/whole.dump") / 2))" "$WORK/whole.dump" >"$WORK/backup/database.dump"
if manual restore >"$EVIDENCE/damaged-backup.txt" 2>&1; then fail "the manual's restore commands took a damaged backup"; fi
expect "after a damaged backup the server stays stopped" false "$(running "$R")"
mv "$WORK/whole.dump" "$WORK/backup/database.dump"
manual restore
expect "the restore leaves the server stopped" false "$(running "$R")"
awk '$0 == "<!-- stop-revoked:start -->" {on = 1; next} $0 == "<!-- stop-revoked:end -->" {on = 0} on' docs/deployment-xiongbao.md | sed '/^```/d' >"$WORK/stop-revoked.sql"
[ -s "$WORK/stop-revoked.sql" ] || die "docs/deployment-xiongbao.md has no stop-revoked block"
manual stop-revoked-run
awk '$0 == "<!-- restore-verify-devices:start -->" {on = 1; next} $0 == "<!-- restore-verify-devices:end -->" {on = 0} on' docs/deployment-xiongbao.md | sed '/^```/d' >"$WORK/restore-verify-devices.sql"
[ -s "$WORK/restore-verify-devices.sql" ] || die "docs/deployment-xiongbao.md has no restore-verify-devices block"
run_sql_on_stopped "$R" "$WORK/restore-verify-devices.sql" -q -A -t -F '|' >"$EVIDENCE/restore-verify-devices.txt"
expect "restore-verify-devices counts match pre-start expectation" "0|0|1|1" "$(head -n 1 "$EVIDENCE/restore-verify-devices.txt")"
if grep -q '|dev-before|rehearsal-device|' "$EVIDENCE/restore-verify-devices.txt"; then
  pass "restore-verify-devices surfaces the device removed after backup"
else
  fail "restore-verify-devices did not list dev-before: $(cat "$EVIDENCE/restore-verify-devices.txt")"
fi
manual restore-start
wait_healthy "after the restore it starts again" "$R" 3780
manual restore-switch
wait_healthy "it takes the usual name and port"
expect "the server from before the restore is kept, stopped" false "$(running "$R-before")"
expect "the restored ledger is the last release's" "$OLD_LEDGER" "$(ledger)"
expect "nobody has other rights in the database than before" "$OLD_RIGHTS" "$(rights)"
expect "who was stopped after the backup is still stopped, and nobody is signed in" "$STOPPED 0" \
  "$(echo "SELECT (SELECT string_agg(email, ',') FROM revoked_access) || ' ' || (SELECT count(*) FROM sessions);" | owner_sql)"
expect "both backup-time unused codes are unusable after restore (revoked or untouched)" 2 \
  "$(echo "SELECT count(*) FROM device_pair_codes WHERE code IN ('TESTWXYZ','TESTKEEP') AND used_at IS NULL AND expires_at = to_timestamp(0);" | owner_sql)"
expect "the backup-time spent code remains linked to its device" 1 \
  "$(echo "SELECT count(*) FROM device_pair_codes WHERE code = 'TESTSPNT' AND used_at IS NOT NULL AND device_id = 'dev-before';" | owner_sql)"
expect "the person signs in and finds only the group from before the backup" before-upgrade "$(person list "$EMAIL")"
expect "the employee's file is back, its owner and mode too, and so is the browser's" "1234:1234 600 kept login" \
  "$(docker exec "$NAME" sh -c 'echo "$(stat -c "%u:%g %a" /workspace/rehearsal/note.txt) $(cat /workspace/rehearsal/note.txt /profiles/rehearsal.txt | tr "\n" " ")"' | sed 's/ *$//')"
stop
start "$R" "$NEW_IMAGE" "this tree starts on the restored volume"
expect "every migration has run there too" "$FOLDER_LEDGER" "$(ledger)"
expect "and the group is there" before-upgrade "$(person list "$EMAIL")"
# One sign-in for all four: the server takes three from one address in ten seconds.
mapfile -t PAIRS < <(person pair-check "$EMAIL" TESTWXYZ TESTKEEP TESTSPNT)
expect "revoked code reports unavailable via HTTP" unavailable "${PAIRS[0]-}"
expect "backup-live code invalidated by restore reports unavailable via HTTP" unavailable "${PAIRS[1]-}"
expect "spent code reports used via HTTP" used "${PAIRS[2]-}"
expect "live mint, status, cancel and replay cancel work on upgraded restored DB" revoked "${PAIRS[3]-}"
stop

if [ "$FAILS" -ne 0 ]; then
  echo "$FAILS check(s) failed; see $EVIDENCE/result.txt" >&2
  exit 1
fi
echo "all checks passed" | tee -a "$EVIDENCE/result.txt"
