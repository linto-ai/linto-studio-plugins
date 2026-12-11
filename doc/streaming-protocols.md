# Streaming protocols — TCP vs UDP semantics

The Transcriber accepts audio over three streaming protocols. They have **intentionally different** session-lifetime semantics, dictated by their underlying transport. This document explains the asymmetry and its operational consequences, especially for `PUT /sessions/:id/pause` and `/resume`.

> **Production note.** In production, multiple Transcriber instances run behind a UDP-capable load balancer. The semantics described here apply to a single instance — for what happens when a stream reconnects and the LB reroutes it to a different instance, see [production-topology.md](./production-topology.md).

## Endpoints

| Protocol | Transport | Default port | Stream identifier |
|---|---|---|---|
| **SRT** | UDP (connection-oriented overlay) | 8889 | `streamid=sessionPrivateId,channelIndex` |
| **RTMP** | TCP (via `node-media-server`) | 1935 | path `/{sessionPrivateId}/{channelIndex}` |
| **WebSocket** | TCP | 8890 | URL `ws://host:8890/{sessionPrivateId},{channelIndex}` + `init` JSON message |

## Private session id on streams

The public session id is the key of every Studio URL, is returned by the public
session API (even behind an alias) and is listed to every member of the
organization: anyone watching a live session knows it. It therefore cannot
authenticate a stream, and it is **never accepted** on one.

- Every session carries a second UUID, `session.privateId`. Session-API mints it at
  creation and builds every `streamEndpoints` URL from it, as shown above. The API
  never returns the column itself: senders only get it through `streamEndpoints`,
  which Studio already hides on public sessions and only shows to Meeting Managers.
- The Scheduler broadcasts `privateId` with the session in
  `system/out/sessions/statuses`, and puts it in the `websocketUrl` handed to bots.
- The three streaming servers parse `<privateId>,<channelIndex>` strictly and resolve
  the session by `privateId` in the broadcast list
  (`Transcriber/components/StreamingServer/streamId.js`). Everything else (MQTT
  topics, events, DB rows, Studio) keeps using the public id.
- Replacing an already-running connection is still allowed (reconnect without instance
  affinity, see `production-topology.md`), but only with the private id.
- The migration backfills `privateId` on existing sessions and rewrites their stored
  `streamEndpoints`, so there is no legacy acceptance path: an endpoint copied before
  the migration must be copied again from Studio.

The RTMP path is additionally validated against a strict grammar before it reaches the
GStreamer pipeline (`rtmp/streamPath.js`); anything else is refused.


Pipeline: `Audio Source → [SRT|RTMP|WebSocket] → GStreamer Worker → PCM S16LE 16kHz mono → ASR Provider → MQTT`

## WebSocket framing

The first message is the JSON `init` (`{"type":"init","encoding":"pcm","sampleRate":16000,"diarizationMode":"asr"|"native","participants":[…],"speakerEvents":"leading"|"lagging"}`), in a text or binary frame. `speakerEvents`, in `native` mode only, says when the sender's speaker events come relative to the speech: `leading` (an SFU bot, whose mixer detects the speaker on the audio itself: the events precede the ASR's first partial by the ASR latency) or `lagging` (Teams' polled speaking indicator). With `leading`, every speaker change arriving after a segment's first partial belongs to the next speech: no segment is ever re-assigned to it, a segment keeps the speaker it started with (on its partials and its final, named once its track is mapped), and a segment starting less than 300 ms after an unmapped track took over from another speaker stays unnamed. Otherwise, or without the field, a change arriving within 200 ms of a segment's first partial re-assigns it, a segment's partials carry the current speaker and its final the speaker who spoke most during it. The VisioBotService's mixed path sends no `speakerEvents`: it delays its own speaker changes by a hold instead. The server answers `{"type":"ack"}`, or `{"type":"error"}` and closes. After the `ack` (`Transcriber/components/StreamingServer/websocket/WebsocketServer.js`):

- **Audio travels in binary frames only.** With `encoding: "pcm"` the payload is S16LE 16 kHz mono. A frame may have any length. An odd trailing byte is held back and prepended to the next audio frame of the same connection, so the stream stays aligned on 2-byte samples. On a per-stream connection every audio frame carries its own header instead (see [Per-stream ingest](#per-stream-ingest-bot-ws-only)).
- **A text frame is never audio.** In `native` diarization mode, a JSON `speakerChanged` or `participant` message drives the channel's speaker tracker (see `speakerEvents` above for how a segment gets its speaker). `speakerChanged` with `speaker: null` means silence: a segment starting then is labelled with the last known speaker. With `speaker: null, reason: "unattributed"`, someone the sender cannot name yet is speaking (e.g. an SFU track not yet mapped to a participant): their time counts for nobody in a segment's majority and its partials show no speaker, never the previous one. Once the sender maps that track to a participant, it sends `speakerChanged` with that participant and `reason: "mapped"`, also for a participant it already knew (e.g. a new screen-share audio track). Only that message, arriving within 1.5 s, names that time; no other speaker change does. Both messages may carry a `track` tag, an opaque non-empty string identifying the unmapped track (and its ownership), compared as is:
  - Tagged, the sender sends the unattributed null each time the dominant speaker becomes the unmapped track (again): after another track, a named speaker or a silence. The time that track is the speaker is its own. Its `mapped` message names it, whichever track or speaker is current by then, and leaves the current speaker unchanged when the mapped track is not the one speaking. Each stretch of that time in a segment can be named within 1.5 s of its start (the segment's final is out by then anyway). The tag changes whenever the track changes hands: a mapping never names what a previous owner said.
  - Untagged, a `mapped` message names the time heard since the latest unattributed null only. Such a sender sends a new null whenever another unmapped track takes over, and maps only the track of the latest one.

  Time not named this way counts for nobody: a segment it wins keeps no speaker rather than a wrong one, which is always the case with senders that never send `mapped` (`Transcriber/components/StreamingServer/SpeakerTracker.js`). On a per-stream connection, `participant` messages drive the tag → participant map and `speakerChanged` is consumed and ignored. Older senders may send these messages in binary frames: a binary frame counts as a control message when it starts with `{"` and parses as JSON. A binary frame that only starts with those two bytes and does not parse is PCM.
- **Everything else that is not audio is dropped.** That covers control messages on a stream that is neither per-stream nor in `native` mode, unknown control types and text frames that are not JSON. None of them reaches the ASR. Drops are logged at `warn`, at most once a minute per connection, with a count.

## How a session ends per protocol

| Aspect | SRT (UDP) | WS (TCP) | RTMP (TCP) |
|---|---|---|---|
| Disconnect signal from peer | none — packets just stop | TCP FIN/RST → `ws.on('close'/'error')` | TCP FIN/RST → NMS `donePublish` event |
| Server-side inactivity timeout | **5 s** (`channelTimeoutSeconds` in `Transcriber/components/StreamingServer/srt/SRTServer.js`) | **none** — only OS TCP keepalive (hours) | **60 s** (`ping_timeout` in `Transcriber/components/StreamingServer/rtmp/RTMPServer.js`, NMS pings every 30 s) |
| Server-side payload-stall timeout | **15 s** (`payloadTimeoutSeconds`, env `STREAMING_SRT_PAYLOAD_TIMEOUT_SECONDS`) | n/a | n/a |
| Reconnect | sender re-opens an SRT connection → new `session-start` → fresh ASR (segmentId carried via `lastSegmentIds`) | client must explicitly reconnect | publisher must explicitly republish |

UDP cannot deliver a transport-level disconnect signal, so SRT relies on a per-channel inactivity sentinel. TCP delivers FIN/RST natively, so WS and RTMP do not need one — they react to the OS-level close events. RTMP additionally bounds zombie detection to ~60 s through the RTMP-level ping protocol.

SRT needs a second sentinel that the TCP protocols do not: a socket can stay connected and keep waking the read loop while delivering **zero payload** indefinitely (libsrt's TSBPD delivery clock displaced far into the future — see `SRT-WEDGE-RCA.md` in the workspace). Liveness is therefore tracked on two clocks: `lastEvent` (any socket wakeup) drives the 5 s sentinel, `lastPayload` (bytes actually read, via `readChunks`' `onRead` callback) drives the 15 s one. Event-fresh + payload-stale cannot mean "sender gone" — that trips the 5 s predicate first — so it is by construction the wedge signature. Both route to the same teardown, which lets the next caller land on a fresh socket.

### Connection replacement (WS)

TCP gives a disconnect signal, but it gives no ordering guarantee between a **new**
connection for a channel and the **close** of the one it replaces. A client that
reconnects before the old socket's FIN is processed (bot restart, proxy hiccup, a
sender that opens a second stream) makes the Transcriber run
`onConnection` → `needsLocalCleanup` → tear down the old connection, and *then*
receive the old socket's `close` event.

Channel-keyed state is therefore **owner-scoped**: `cleanupWebsocket` only tears
down `runningChannels[channelId]`, the speaker tracker and the per-stream
participant map when the closing socket is the one currently registered as the
owner of that channel (`runningChannels[channelId].ws === this socket`), or when
no connection is registered for it at all (an init that failed before
registration still gets its full teardown). A
**superseded** connection's late close logs a WARN, closes its own socket, kills
its own GStreamer worker and drops its own `runningSessions` entry (matched by
socket identity, not by channel id) — and stops there: it emits no `session-stop`
and deletes none of the successor's state.

This is deliberate, and it applies to the **whole** WS ingest, per-stream and
legacy mixed alike. Without it, the loser's late close wiped the winner's
`runningChannels` / tracker / participant-map entries — leaving a live socket
whose frames found no state at all — and published a `session-stop` that marked
the channel inactive while audio was still flowing. The observable contract is:
one `session-start` per accepted connection, and **one `session-stop` per channel
handover**, emitted by the owner only. A normal (unreplaced) close is unaffected:
it owns its channel, so it takes the full teardown path exactly as before.

Every server also passes its stream object (`fd`, one per connection) with
`session-start` and `session-stop`: the StreamingServer ignores the stop of a
stream that its channel's ASR no longer serves, so a late cleanup can never stop
the newer stream (SRT also cleans a connection up once, see `cleanupConnection`).
Frames that still arrive on a cleaned-up WS connection, or from its GStreamer
worker, are dropped instead of reaching the newer stream, and RTMP drops the
data of a worker it already cleaned up.

SRT and RTMP do not multiplex two sockets onto one channel the way the WS server
does.

## Per-stream ingest (bot WS only)

The WS endpoint carries a second, **opt-in** framing used by the meeting bots (`VisioBotService`, and any client that implements the same contract). A bot may either mix every participant into one PCM flow (the legacy path, used by the Chromium `BotService`) or send **one tagged flow per participant** so the Transcriber can run one ASR per speaker and attribute captions to a real display name instead of an ASR guess.

Everything below is reached **only** through the negotiation; a client that does not ask for it gets the byte-for-byte legacy behaviour.

### Frame format

Binary frames, 8-byte header, little-endian. Byte 0 is a magic that can never collide with a JSON control frame (those start with `0x7B`, `{`):

| Offset | Size | Field | Notes |
|---|---|---|---|
| 0 | u8 | **magic** | `0x01` = per-participant tagged PCM · `0x02` = mixed recording PCM |
| 1 | u8 | tag | participant tag `0..254` for `0x01` (`255` = shared overflow ASR). **Always 0 and ignored** for `0x02` — the mix belongs to no participant |
| 2–3 | u16 | reserved | must be 0; keeps the PCM 16-bit aligned |
| 4–7 | u32 | `meetingTimeMs` | the bot's meeting clock for this frame |
| 8.. | N | PCM | s16le, 16 kHz, mono |

JSON control frames (participant join / leave / rename, `speakerChanged`) travel on the same socket, in text frames (or, from older senders, binary frames starting with `{"`, see [WebSocket framing](#websocket-framing)).

### Handshake

Negotiated in both directions, and the bot **always honours the grant, never its own request**:

```jsonc
// bot -> transcriber
{ "type": "init", ..., "perStream": true, "mixedRecording": true }
// transcriber -> bot
{ "type": "ack", "message": "Init done", "perStream": true, "mixedRecording": true }
```

**The ack extension is additive and unconditional.** `perStream` / `mixedRecording` are written on **every** ack `WebsocketServer#handleInitMessage` sends, not only on a bot's — a plain SRT-era WS client that sends `{"type":"init","encoding":"pcm",...}` with neither field now receives `{"type":"ack","message":"Init done","perStream":false,"mixedRecording":false}` instead of `{"type":"ack","message":"Init done"}`. This is a change to a **pre-existing, externally-facing handshake**, so it is deliberately kept to a strictly additive optional extension: nothing was removed or renamed, both new fields default to `false`, and the ack still means exactly "init accepted, start sending audio". Every in-tree consumer only tests `type === 'ack'`; an external client must likewise ignore ack fields it does not know. Emitting them unconditionally (rather than only when the bot asked) is what keeps the grant readable in a log or a capture for **any** connection, and keeps the ack a single shape to parse.

`init.mixedRecording` is a pure **capability advertisement** ("I can also produce a mixed flow"), not a request. The Transcriber decides (`Transcriber/components/StreamingServer/websocket/WebsocketServer.js#handleInitMessage`):

```js
fd.perStream      = perStreamReq && perStreamEnv && (!needsRecording || botCanMix);
fd.mixedRecording = fd.perStream && needsRecording;
```

with `perStreamEnv = TRANSCRIBER_PERSTREAM_DIARIZATION === 'true'` and `needsRecording = channel.keepAudio` (exactly `ASR.init()`'s own gate).

**Fail closed on the archive.** N sub-ASR cannot each own the channel's single archive, so per-stream is granted on a channel that must be archived **only** when the bot can supply the `0x02` mixed flow. An older bot that cannot is **demoted to the legacy mixed path** — a correct archive with degraded speaker attribution, never a corrupted one. Both sides log a loud WARN on that demotion; without it the demotion gets diagnosed as "per-stream broke".

| `perStream` requested | `TRANSCRIBER_PERSTREAM_DIARIZATION` | `channel.keepAudio` | bot advertises `mixedRecording` | Granted |
|---|---|---|---|---|
| no | any | any | any | legacy mixed (bit-exact) |
| yes | false | any | any | legacy mixed (bit-exact), ack says `perStream:false` |
| yes | true | false | any | `perStream:true`, `mixedRecording:false` |
| yes | true | true | yes | `perStream:true`, `mixedRecording:true` |
| yes | true | true | **no** | **demoted** to legacy mixed + WARN on both sides |

### Caption timeline

A caption's position on the channel timeline is `astart + start`, where `astart` is the origin of the flow that produced it and `start`/`end` are offsets **from that origin**. Per-stream keeps that contract: each participant has its own sub-ASR, hence its own `astart` and its own offsets. Consumers that place captions on a common timeline rebase them on the channel's earliest `astart` (`Session-API` does exactly that in `DELETE /sessions/:id/delete-captions`), which is why a late joiner lands correctly after the participants already speaking.

Offsets are positions in the audio the flow received, silences included. The `openai_streaming` provider (vLLM realtime) keeps the flow's `astart` and offsets across its internal reconnects (watchdogs, server-side session end, socket error): only a new flow (stream start, resume after pause) starts again at 0.

`meetingTimeMs` is **not** a second time base. The bot VAD-gates each participant's track, so a sub-ASR only ever receives speech bursts spliced end to end and the provider would report the second burst as if it started right after the first. The Transcriber therefore builds a piecewise audio-clock → meeting-clock map from the per-frame `meetingTimeMs` (`Transcriber/ASR/index.js`, `_noteMeetingTime` / `_applyTimeline`) and **adds the elided silence back** into `start`/`end` at publication time. The origin is untouched, so `astart + start` stays a real instant and every existing timeline consumer keeps working. A `meetingTimeMs` that goes backwards (bot restart, u32 wrap) abandons the map — once, with a WARN — and falls back to identity timestamps.

The mixed `0x02` flow is used **only** to write the channel's archive (through the recorder's raw `.pcm` file); it never reaches an ASR.

## Implications for pause / resume

`PUT /sessions/:id/pause` stops the ASR but does **not** close the upstream stream — the audio buffer is flushed and incoming audio is dropped synchronously while paused. What happens during a long pause depends on whether the **sender** keeps sending:

| Scenario | SRT | WS / RTMP |
|---|---|---|
| Pause + sender keeps streaming silently (or streams silence) | packets keep arriving, `lastEvent` and `lastPayload` stay fresh (silence still produces bytes), no timeout, ASR resumes on the same provider on `PUT /resume` | TCP socket stays open, ASR stays paused on the same provider, `PUT /resume` is immediate |
| Pause + sender stops streaming (audio source closed) | after **5 s**, `checkTimedOutChannel` tears the channel down → `session-stop` → ASR disposed; `PUT /resume` finds no ASR → next stream open creates a fresh ASR (segmentId carried over via `lastSegmentIds`) | as long as TCP socket is open, ASR stays alive (just paused); `PUT /resume` is immediate |
| Pause + sender drops the connection (FIN, RST, process killed) | same as "sender stops streaming" | TCP close detected by server → channel torn down → ASR disposed; `PUT /resume` finds no ASR → restart cycle |

For RTMP specifically: a publisher that dies without sending FIN is detected at most 60 s later by the NMS ping timeout, then follows the WS path.

## Why we keep the asymmetry

1. **It mirrors the transport.** Forcing a server-side inactivity timeout on TCP duplicates a mechanism the kernel already provides; the only "win" would be cutting idle-but-alive sockets, which would break legitimate clients that hold a connection open across long pauses (the explicit pause use case).
2. **It is operationally useful.** SRT senders are often unmanaged (broadcast cameras, hardware encoders) — when they wander off, we have no other way to free the channel. WS/RTMP clients are usually browser/SDK code with explicit lifecycle.
3. **The pause/resume contract still holds.** Resume is idempotent at the API layer; whether resume hits the same ASR or triggers a fresh start depends on what the sender did during the pause, not on what we promise. Clients should treat pause as "stop transcribing" and not assume a particular ASR identity is preserved.

**Do not "normalize" one protocol against the other** without revisiting these trade-offs. The inline comments in the three server files (`SRTServer.js`, `WebsocketServer.js`, `RTMPServer.js`) point back here so future contributors see the constraint at the relevant call site.
