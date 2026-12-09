#!/usr/bin/env bash
# tests/integration/scenarios/25-translator-least-loaded.sh
#
# Two `echo` translators of one type, echo-a and echo-b, and a session of two
# channels translated to English by an external translator. Session creation
# stamps both channels with echo-a, the first instance by name. When the
# first stream starts it keeps echo-a; when the second starts, echo-a already
# translates one active channel and the second channel is given echo-b.
#
# The profile has no backends: the engine starts at once and the routing
# request is only sent for the translators, three times at most. The fake
# engine emits a final every second (fakeFinalIntervalMs). The scenario reads
# channels.translations in the database, the externalTranslations stamped on
# the finals, the translated captions stored, and which translator published
# them in its log. It also runs the load query of the Scheduler on the
# database.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../harness/lib.sh
source "${SCRIPT_DIR}/../harness/lib.sh"

TRANSLATORS_COMPOSE="${SCRIPT_DIR}/../docker-compose.translators.yml"

compose_with_translators() {
    docker compose -p "${HARNESS_PROJECT_NAME}" -f "${HARNESS_COMPOSE_FILE}" -f "${TRANSLATORS_COMPOSE}" "$@"
}

psql_exec() {
    harness::_compose exec -T database \
        env PGPASSWORD=emeeting psql -U emeeting -d emeeting_test -At "$@"
}

cleanup() {
    harness::_kill_bg
    [[ -n "${session_id:-}" ]] && harness::http DELETE "/sessions/${session_id}?force=true" >/dev/null 2>&1 || true
    [[ -n "${profile_id:-}" ]] && harness::http DELETE "/transcriber_profiles/${profile_id}" >/dev/null 2>&1 || true
    compose_with_translators rm -fsv translator-a translator-b >/dev/null 2>&1 || true
    for name in echo-a echo-b; do
        mosquitto_pub -h "${HARNESS_MQTT_HOST}" -p "${HARNESS_MQTT_PORT}" -r -n -t "translator/out/${name}/status" 2>/dev/null || true
    done
    psql_exec -c "DELETE FROM translators WHERE name IN ('echo-a', 'echo-b');" >/dev/null 2>&1 || true
}
trap cleanup EXIT

fail() {
    harness::err "FAIL: $*"
    harness::logs scheduler 60 || true
    harness::logs transcriber 60 || true
    exit 1
}

if ! harness::_compose ps --status running --services 2>/dev/null | grep -q '^sessionapi$'; then
    harness::up || { harness::err "stack failed to come up"; exit 1; }
fi

# stamps: "<translator of ch0>|<translator of ch1>" as stored
stamps() {
    psql_exec -c "SELECT string_agg(translations->0->>'translator', '|' ORDER BY id) FROM channels WHERE \"sessionId\" = '${session_id}';"
}

wait_stamps() {
    local expected="$1" timeout="$2" deadline=$(( $(date +%s) + $2 )) last
    while :; do
        last=$(stamps)
        [[ "${last}" == "${expected}" ]] && { harness::ok "translators: ${last}"; return 0; }
        [[ $(date +%s) -ge ${deadline} ]] && { harness::err "translators: ${last}, expected ${expected} within ${timeout}s"; return 1; }
        sleep 1
    done
}

harness::log "--- two echo translators of type echo ---"
compose_with_translators up -d --build translator-a translator-b >/dev/null || fail "translators not started"
deadline=$(( $(date +%s) + 90 ))
until [[ $(psql_exec -c "SELECT count(*) FROM translators WHERE name IN ('echo-a', 'echo-b') AND online AND type = 'echo';") == "2" ]]; do
    [[ $(date +%s) -ge ${deadline} ]] && fail "translators not registered by the Scheduler"
    sleep 2
done
harness::ok "echo-a and echo-b registered"

profile=$(jq -nc '{config: {type: "fake", name: "translators_fake", description: "fake engine with captions",
    languages: [{candidate: "fr-FR"}], endpoint: "fake://root", fakeFinalIntervalMs: 1000}}')
profile_id=$(harness::post "/transcriber_profiles" "${profile}" | jq -r '.id')
[[ -n "${profile_id}" && "${profile_id}" != "null" ]] || fail "profile not created"
session=$(jq -nc --argjson pid "${profile_id}" --arg name "translators_$(date +%s)" \
    '{name: $name, channels: [range(2) | {name: ("ch" + tostring), transcriberProfileId: $pid, translations: ["en"]}]}')
session_id=$(harness::post "/sessions" "${session}" | jq -r '.id // .session.id // empty')
[[ -n "${session_id}" ]] || fail "session not created"
mapfile -t channel_ids < <(psql_exec -c "SELECT id FROM channels WHERE \"sessionId\" = '${session_id}' ORDER BY id;")
wait_stamps "echo-a|echo-a" 1 || fail "session creation did not stamp both channels with echo-a"

routing_file=$(mktemp)
finals_file=$(mktemp)
mosquitto_sub -h "${HARNESS_MQTT_HOST}" -p "${HARNESS_MQTT_PORT}" -v \
    -t 'transcriber/out/+/routing' -t 'transcriber/in/+/routing' -W 40 > "${routing_file}" 2>/dev/null &
harness::_track_bg "$!"
mosquitto_sub -h "${HARNESS_MQTT_HOST}" -p "${HARNESS_MQTT_PORT}" \
    -t "transcriber/out/${session_id}/+/final" -W 40 > "${finals_file}" 2>/dev/null &
harness::_track_bg "$!"
sleep 1

harness::log "--- first stream: keeps echo-a ---"
harness::stream_srt_loop "${session_id}" 0 >/dev/null
sleep 4
wait_stamps "echo-a|echo-a" 1 || fail "the first stream did not keep echo-a"

harness::log "--- second stream: echo-a translates a channel already, echo-b is chosen ---"
harness::stream_srt_loop "${session_id}" 1 >/dev/null
wait_stamps "echo-a|echo-b" 20 || fail "the second stream was not given echo-b"
sleep 12

requests=$(grep -c "^transcriber/out/.*/routing .*\"channelId\":${channel_ids[1]}," "${routing_file}" || true)
reply=$(grep "^transcriber/in/.*/routing .*\"channelId\":${channel_ids[1]}," "${routing_file}" | head -n1 || true)
harness::log "routing requests of the second stream: ${requests}"
[[ "${requests}" -ge 1 && "${requests}" -le 3 ]] || fail "expected 1 to 3 routing requests for the second stream, got ${requests}"
jq -e '.direct == true and .translations[0].translator == "echo-b"' <<< "${reply#* }" >/dev/null \
    || fail "reply to the second stream: ${reply}"

harness::log "--- captions stamped and translated ---"
finals0=$(jq -c 'select(.externalTranslations[0].translator == "echo-a")' "${finals_file}" | wc -l)
finals1=$(jq -c 'select(.externalTranslations[0].translator == "echo-b")' "${finals_file}" | wc -l)
harness::log "finals stamped echo-a: ${finals0}, echo-b: ${finals1}"
[[ "${finals0}" -ge 3 && "${finals1}" -ge 3 ]] || fail "finals not stamped with both instances"

translated() {
    psql_exec -c "SELECT count(*) FROM translated_captions WHERE \"channelId\" = $1 AND \"targetLang\" = 'en';"
}
t0=$(translated "${channel_ids[0]}")
t1=$(translated "${channel_ids[1]}")
harness::log "translated captions stored: channel ${channel_ids[0]}: ${t0}, channel ${channel_ids[1]}: ${t1}"
[[ "${t0}" -ge 3 && "${t1}" -ge 3 ]] || fail "translated captions missing"

published_by() {
    docker logs "emeeting-it-translator-$1" 2>&1 | grep -c "Published to transcriber/out/${session_id}/$2/final/translations" || true
}
a0=$(published_by a "${channel_ids[0]}"); a1=$(published_by a "${channel_ids[1]}")
b0=$(published_by b "${channel_ids[0]}"); b1=$(published_by b "${channel_ids[1]}")
harness::log "finals translated by echo-a: ch0 ${a0}, ch1 ${a1}; by echo-b: ch0 ${b0}, ch1 ${b1}"
[[ "${a0}" -ge 3 && "${b1}" -ge 3 && "${b0}" -eq 0 ]] || fail "the translations do not come from the instance stamped"

harness::log "--- load query of the Scheduler, on the database ---"
load=$(psql_exec -c "SELECT string_agg(name || ':' || load, '|' ORDER BY name) FROM (
    SELECT t->>'translator' AS name, COUNT(*) AS load
      FROM channels c,
           jsonb_array_elements(CASE WHEN jsonb_typeof(c.translations) = 'array' THEN c.translations ELSE '[]'::jsonb END) t
     WHERE c.\"streamStatus\" = 'active' AND NOT (c.id = ${channel_ids[0]} AND c.\"sessionId\" = '${session_id}')
       AND t->>'mode' = 'external'
     GROUP BY 1) l;")
harness::log "load without the first channel: ${load}"
[[ "${load}" == "echo-b:1" ]] || fail "load query: ${load}, expected echo-b:1"

rm -f "${routing_file}" "${finals_file}"
harness::ok "translator least loaded scenario PASSED"
