#!/usr/bin/env bash
# tests/integration/scenarios/24-backend-routing.sh
#
# A profile with two `fake` backends of capacity 1 and three SRT streams: the
# first stream goes to b1, the second to b2, the third waits in its buffer.
# Stopping the first stream frees b1 and the third starts on it. Which backend
# serves a channel is read in channels.backend, and which endpoint the engine
# was started on in the Transcriber log of the fake engine. An 'active'
# replayed by hand for a stream on b1 leaves its backend in place.
#
# Then the places must survive the Transcriber losing the broker (its Last
# Will marks its channels inactive, it re-announces them) and a broker
# restart (the Scheduler resets every channel, the streams re-announce): a new
# stream still waits, both backends being taken.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../harness/lib.sh
source "${SCRIPT_DIR}/../harness/lib.sh"

harness::install_cleanup_trap

fail() {
    harness::err "FAIL: $*"
    harness::logs scheduler 60 || true
    harness::logs transcriber 60 || true
    exit 1
}

if ! harness::_compose ps --status running --services 2>/dev/null | grep -q '^sessionapi$'; then
    harness::up || { harness::err "stack failed to come up"; exit 1; }
fi

psql_exec() {
    harness::_compose exec -T database \
        env PGPASSWORD=emeeting psql -U emeeting -d emeeting_test -At "$@"
}

# backends: "<backend of ch0>|<backend of ch1>|<backend of ch2>", '-' for none
backends() {
    psql_exec -c "SELECT string_agg(COALESCE(backend, '-') || ':' || \"streamStatus\", '|' ORDER BY id) FROM channels WHERE \"sessionId\" = '${session_id}';"
}

wait_backends() {
    local expected="$1" timeout="$2" deadline=$(( $(date +%s) + $2 )) last
    while :; do
        last=$(backends)
        [[ "${last}" == "${expected}" ]] && { harness::ok "channels: ${last}"; return 0; }
        [[ $(date +%s) -ge ${deadline} ]] && { harness::err "channels: ${last}, expected ${expected} within ${timeout}s"; return 1; }
        sleep 1
    done
}

engine_started() {
    local channel_id="$1" endpoint="$2"
    local count
    count=$(docker logs --since="${since}" "${transcriber_cid}" 2>&1 \
        | grep -c "channel ${channel_id}, endpoint ${endpoint}" || true)
    [[ "${count}" -ge 1 ]]
}

profile=$(jq -nc '{config: {type: "fake", name: "routing_fake", description: "two backends of capacity 1",
    languages: [{candidate: "fr-FR"}], endpoint: "fake://root",
    backends: [{name: "b1", endpoint: "fake://b1", capacity: 1}, {name: "b2", endpoint: "fake://b2", capacity: 1}]}}')
profile_id=$(harness::post "/transcriber_profiles" "${profile}" | jq -r '.id')
[[ -n "${profile_id}" && "${profile_id}" != "null" ]] || fail "profile with backends not created"
session_id=$(harness::create_session_multi "${profile_id}" 3 "routing_$(date +%s)")
mapfile -t channel_ids < <(harness::get_session "${session_id}" | jq -r '.channels[].id')
harness::get_session "${session_id}" | jq -e '.channels[0] | has("backend") | not' >/dev/null \
    || fail "the sessions API returns channels.backend"
transcriber_cid=$(harness::_compose ps -q transcriber | head -n1)
since=$(date -u +%Y-%m-%dT%H:%M:%S)

harness::log "--- three streams for two places ---"
routing_file=$(mktemp)
mosquitto_sub -h "${HARNESS_MQTT_HOST}" -p "${HARNESS_MQTT_PORT}" -v \
    -t 'transcriber/out/+/routing' -t 'transcriber/in/+/routing' -W 20 > "${routing_file}" 2>/dev/null &
harness::_track_bg "$!"
sleep 1
s0=$(harness::stream_srt_loop "${session_id}" 0)
wait_backends "b1:active|-:inactive|-:inactive" 30 || fail "first stream not routed to b1"
sleep 1
asked=$(awk '/\/in\// {exit} /\/out\// {n++} END {print n+0}' "${routing_file}")
harness::log "routing requests before the first reply: ${asked} (1: the 'active' was handled first)"
rm -f "${routing_file}"
s1=$(harness::stream_srt_loop "${session_id}" 1)
wait_backends "b1:active|b2:active|-:inactive" 30 || fail "second stream not routed to b2"
harness::stream_srt_loop "${session_id}" 2 >/dev/null
wait_backends "b1:active|b2:active|-:active" 30 || fail "third stream not active"
sleep 12
wait_backends "b1:active|b2:active|-:active" 1 || fail "third stream did not wait"
engine_started "${channel_ids[0]}" "fake://b1" || fail "engine of the first stream not on fake://b1"
engine_started "${channel_ids[1]}" "fake://b2" || fail "engine of the second stream not on fake://b2"
engine_started "${channel_ids[2]}" "fake://" && fail "an engine was started for the waiting stream"
harness::ok "the third stream waits, with no engine"

harness::log "--- the first stream stops: the third takes b1 ---"
kill -9 "${s0}" 2>/dev/null || true
wait_backends "b1:inactive|b2:active|b1:active" 40 || fail "waiting stream did not take the freed place"
engine_started "${channel_ids[2]}" "fake://b1" || fail "engine of the third stream not on fake://b1"
harness::ok "the waiting stream started on fake://b1"

harness::log "--- a replayed 'active' of the stream on b1 keeps its place ---"
transcriber_id=$(psql_exec -c "SELECT \"transcriberId\" FROM channels WHERE id = ${channel_ids[2]};")
[[ -n "${transcriber_id}" ]] || fail "transcriberId of the third channel not found"
mosquitto_pub -h "${HARNESS_MQTT_HOST}" -p "${HARNESS_MQTT_PORT}" -q 1 -t "transcriber/out/${transcriber_id}/session" \
    -m "$(jq -nc --arg t "${transcriber_id}" --arg s "${session_id}" --argjson c "${channel_ids[2]}" \
        '{transcriberId: $t, sessionId: $s, status: "active", channelId: $c}')"
sleep 3
wait_backends "b1:inactive|b2:active|b1:active" 1 || fail "a replayed 'active' moved the backend column"

harness::log "--- the Transcriber loses the broker (its client id is taken over) ---"
transcriber_ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "${transcriber_cid}")
client_id=$(harness::logs broker 1000 | grep "New client connected from ${transcriber_ip}:" | tail -n1 \
    | sed -E 's/.* as ([^ ]+) .*/\1/')
[[ -n "${client_id}" ]] || fail "transcriber MQTT client id not found in the broker log"
order_file=$(mktemp)
mosquitto_sub -h "${HARNESS_MQTT_HOST}" -p "${HARNESS_MQTT_PORT}" -v \
    -t 'transcriber/out/+/status' -t 'transcriber/out/+/session' -W 15 > "${order_file}" 2>/dev/null &
harness::_track_bg "$!"
sleep 1
mosquitto_sub -h "${HARNESS_MQTT_HOST}" -p "${HARNESS_MQTT_PORT}" -i "${client_id}" -t "harness/takeover" -W 2 >/dev/null 2>&1 || true
sleep 13
harness::log "messages seen, in order:"
cut -c1-160 "${order_file}" >&2
rm -f "${order_file}"
wait_backends "b1:inactive|b2:active|b1:active" 30 || fail "re-announced streams lost their places"

harness::log "--- broker restart ---"
restart_marker=$(date -u +%Y-%m-%dT%H:%M:%S)
harness::_compose restart broker >/dev/null
sleep 15
[[ $(docker logs --since="${restart_marker}" "${transcriber_cid}" 2>&1 | grep -c "scheduler back online" || true) -ge 1 ]] \
    || fail "the Transcriber did not see the Scheduler come back"
wait_backends "b1:inactive|b2:active|b1:active" 45 || fail "streams not re-announced on their backends after the broker restart"
harness::stream_srt_loop "${session_id}" 0 >/dev/null
wait_backends "-:active|b2:active|b1:active" 30 || fail "new stream not active after the restart"
sleep 12
wait_backends "-:active|b2:active|b1:active" 1 || fail "a place was given away after the restart"
harness::ok "both places kept across the restart, the new stream waits"

harness::_kill_bg
harness::http DELETE "/sessions/${session_id}?force=true" >/dev/null 2>&1 || true
harness::http DELETE "/transcriber_profiles/${profile_id}" >/dev/null 2>&1 || true
harness::ok "backend routing scenario PASSED"
