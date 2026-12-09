# E-Meeting

## Introduction

E-Meeting is a set of tools designed to operate and manage, at scale, transcription sessions from inbound audiovisual streams. Particularly in enterprises or structures managing multiple meeting rooms, whether physical or virtual. A transcription session is essentially a meeting where multiple speakers may speak different languages. 

The project connects multiple automatic speech recognition (ASR) providers to enable transcription of multilingual meetings. Its primary objective is to provide users with live closed captions and the ability to download transcripts of past sessions. In other words, the project bridges audio streams, with SRT streams as a first-class citizen, to ASR providers and manages transcripts, including real-time delivery and downloadable artifacts.

This mono-repo contains the source code for several separate applications that can be run independently (modules). Each module has its own README and is intented to get containerized and used as orchestrated services (microservices). This mono-repo also provides some tools usable for development and testing purposes only and not intended for production. I.E `npm start` provides a way to run all modules locally and test the entire system using `npm start`. Check package.json and subsequent modules package.json for test commands.

If you are using this project locally, it is important to remember to run the following command:
```bash
npm i
```
This command should be run inside every module of the global project, as well as at the root of the mono-repo and the "lib" folder. This will ensure that all necessary dependencies are installed and the project can be run without any issues.

## Documentation reference

[E-meeting - Developer & Sysadmin - Complete Deployment documentation](./doc/eMeeting%20–%20Developer%20&%20Sysadmin%20Documentation%20807b4e58701444e28f4543a603f0b201.md)

[E-meeting - User Quickstart (pdf)](./doc/Open%20Source%20Speech%20Quickstart.pdf)

[E-Meeting - Architecture overview (pdf)](./doc/Technical%20Architecture%20Overview.pdf)

[Streaming protocols — TCP vs UDP semantics](./doc/streaming-protocols.md)

[Production topology — Transcriber behind a load balancer](./doc/production-topology.md)

## Quickstart

To quickly test this project, you can use either a local build or docker compose. You have several options briefly presented below.
For more thorough post-install walkthrough, please refer to [E-meeting - User Quickstart (pdf)](./doc/Open%20Source%20Speech%20Quickstart.pdf)

### Run locally

Here are the steps to follow:

1. make install-local

This command will build all npm packages.

2. make run-dev

This command will start all the services locally.
You may need to use docker for the broker and the database.


### Run with docker compose

1. Create a `.env` file at the root of the project with this content:

```
DB_USER=myuser
DB_PASSWORD=mypass
DB_NAME=mydb
DB_PORT=5433

STREAMING_PASSPHRASE=test
STREAMING_USE_PROXY=false
STREAMING_PROXY_SRT_HOST=localhost
STREAMING_PROXY_RTMP_HOST=localhost
STREAMING_PROXY_WS_HOST=localhost
STREAMING_PROTOCOLS=SRT,WS,RTMP
STREAMING_WS_TCP_PORT=9012
STREAMING_PROXY_WS_TCP_PORT=9012
STREAMING_RTMP_TCP_PORT=9013
STREAMING_PROXY_RTMP_TCP_PORT=9013

BROKER_PORT=1883
SESSION_API_WEBSERVER_HTTP_PORT=8002
TRANSCRIBER_REPLICAS=1
```

2. Run the docker-compose command:

```
make run-docker-dev
```

This compose file will compile all the docker images and launch all the containers.
This will allow you to test the API and transcription.


### Initialize the app

1. Add a transcriber profile:

Log in to the session API available here: http://localhost:8002/api-docs/
In the POST /transcriber_profiles section, add the following json:

```
{
  "config": {
    "type": "microsoft",
    "name": "microsoft_custom_fr",
    "description": "microsoft custom fr",
    "languages": [
      {
        "candidate": "LANG (fr-FR for example)",
        "endpoint": "ENDPOINT"
      }
    ],
    "key": "KEY",
    "region": "REGION",
    "endpoint": "ENDPOINT"
  }
}
```

2. Create and start a session:

- In the session API POST /sessions, create a new session with the following json:

```
{
  "name": "test session",
  "channels": [
    {
      "name": "test channel",
      "transcriberProfileId": 1
    }
  ]
}
```

- Retrieve the session id from the request return
- Retrieve your channel's streaming endpoint via GET sessions/ID

3. Stream

You are now ready to receive real-time transcription. For this, send your SRT stream to the streaming endpoint.
You can use a command like this:

```
gst-launch-1.0 filesrc location=./fr.mp3 ! decodebin ! audioconvert ! audioresample ! avenc_ac3 ! mpegtsmux ! rtpmp2tpay ! srtsink uri="srt://127.0.0.1:8889?mode=caller"
```

Or like this for RTMP:

```
gst-launch-1.0 -v filesrc location=./fr.mp3 ! decodebin ! audioconvert ! audioresample ! avenc_aac ! flvmux ! rtmpsink location=rtmp://localhost:1935/live/STREAM_NAME
```

**The streaming URL is the one provided by the session API.**


You should now see the transcriptions appearing in real time in the log and they are now accessible in the broker.

### Pausing/resuming a session

```
# Pause an active session (audio keeps streaming, but ASR is stopped)
curl -X PUT http://localhost:8000/v1/sessions/{sessionId}/pause

# Resume the paused session (ASR is restarted)
curl -X PUT http://localhost:8000/v1/sessions/{sessionId}/resume
```

### Transcriber profile backends

A `voxstral` or `openai_streaming` profile (and the `fake` test engine) can list several addresses of the same engine in `config.backends`, each with a capacity in simultaneous streams:

```json
{
  "config": {
    "type": "voxstral",
    "name": "LinTO Live",
    "description": "Voxtral realtime",
    "languages": [{ "candidate": "fr-FR" }, { "candidate": "en-US" }],
    "endpoint": "ws://gpu1:8000",
    "backends": [
      { "name": "voxtral-1", "endpoint": "ws://gpu1:8000", "capacity": 4 },
      { "name": "voxtral-2", "endpoint": "ws://gpu2:8000", "capacity": 12 }
    ]
  }
}
```

Each stream of a channel on such a profile goes to the first backend, in list order, that has room. A backend's load is the number of active channels it serves, counted by backend name across all profiles: two profiles listing the same name share its places. A backend without `capacity` always has room.

- **When every backend is full, the stream is not refused.** The connection stays open, the audio waits in the circular buffer, and transcription starts as soon as a place is free (the Transcriber asks again every 5 s). While a stream waits for a place, its transcription and its recording keep only the last 10 seconds (`MAX_AUDIO_BUFFER`), and a stream that ends before it gets a place records nothing.
- A stream keeps its backend until it ends, also while its session is paused. A connection that replaces the channel's running stream on the same Transcriber, before that stream is reported inactive, gets its backend back; after a clean stop the place is given back and may go to a waiting stream.
- **A backend whose engine does not start is skipped.** If the engine fails to start on the backend a stream was given (an error before it is ready, or not ready within `ASR_PROVIDER_START_TIMEOUT_MS`, 15 s by default), the stream publishes no error caption: it gives the place back, waits again with its audio in the buffer, and gets the next backend that has room. That backend is not given to any stream for one minute, and never again to this stream. A stream whose every backend failed waits until it ends. A backend that fails after the engine started is not switched: the stream reports the error as before.
- If the Scheduler does not answer the first three requests of a stream (about 11 s), the stream starts on the root `endpoint`, unrouted and not counted, as with a profile without backends. Once the Scheduler has answered a stream, even `null`, the stream never falls back to the root `endpoint`: it keeps waiting and asking, also while the Scheduler restarts. A Transcriber of an older version always uses the root `endpoint`.
- Routing only applies to a channel with live transcripts on. A per-participant bot stream (`TRANSCRIBER_PERSTREAM_DIARIZATION`) on a profile with backends is transcribed as one mixed stream.
- The backend serving a channel is stored in `channels.backend`, which the sessions API does not return. How streams, Transcribers and the Scheduler share it: [doc/production-topology.md](doc/production-topology.md#backends-of-a-transcriber-profile).

- An entry is `{name, endpoint, capacity?, model?, type?}`. `name` is required, unique in the profile and matches `[A-Za-z0-9._-]{1,64}`. `endpoint` is required. `capacity` is an integer of at least 1; without it the backend is unlimited. `type`, if present, equals the profile type. Any other key is refused, so an entry carries no secret: the API key stays at the root and is shared by all backends.
- The root `endpoint` stays required. A profile without `backends`, or with `null` or `[]`, behaves as before.
- POST and PUT validate `backends` and answer `400` with the faulty entry in the message. PUT merges the config, so a key left out of the body is kept: send `"backends": null` or `[]` to remove the list.
- The engine of a backend receives the root config completed by the entry, without `backends`, the entry `name` and `capacity` (`mergeBackendConfig` in `lib`).


## Routes

Once the service is launched, several routes are accessible:

### Session API

- http://localhost:8002/api-docs/ -> This route allows access to the Swagger interface for configuring sessions.

## Structure

The project structure includes the following modules:
- `Session-API`: an API to manage transcription sessions, also serves a front-end using Swagger client (Open API spec)
- `Transcriber`: a transcription service (streaming endpoint & relay to ASR services)
- `Scheduler`: a scheduling service that bridges the transcribers & subtitle-delivery with session manager, database, and message broker
- `BotService`: a meeting-bot service that drives a headless Chromium page to join a meeting (Jitsi, BigBlueButton, Teams, Visio) and streams the mixed audio to a Transcriber
- `VisioBotService`: the native counterpart of the above for LinTO Visio/Meet — a Python service that joins the LiveKit room directly (no Chromium), can stream one audio flow per participant, and republishes the captions into the room. Advertises the `visio-native` capability; the Scheduler falls back to the web bot when no native replica is online or the session carries no native signal (see `BOT_PROVIDER_FALLBACK_*` / `SESSION_GATED_CAPABILITIES` in `.envdefault`)
- `TranslatorPython`: an external translation microservice that subscribes to transcription partials and finals via MQTT, translates text sentence by sentence using pluggable providers (echo, TranslateGemma), and publishes results back to the broker. See [TranslatorPython/README.md](./TranslatorPython/README.md) for the translation model (prefix freezing) and tuning.
- The `lib` folder contains generic tooling for the project as a whole and is treated as another Node.js package. It is required from the modules using the package.json local file API. This allows the modules to access the tools provided by the `lib` package and use them in their implementation.

See `doc` folder (developer informations) or specific READMEs within modules folders for more infos.

 
## System prerequisites

The modules are mainly writen in Node.JS 20+. You might use NVM for installing it (curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.38.0/install.sh | bash)

To run, modules requires following system dependency.

```bash
sudo apt-get install build-essential
sudo apt-get install libgstreamer-plugins-base1.0-dev
sudo apt-get install gstreamer1.0-tools
sudo apt-get install libgstreamer1.0-dev
sudo apt-get install libsrt1.5-gnutls
sudo apt-get install srt-tools
sudo apt-get install libsrt-gnutls-dev
sudo apt-get install libsrt-openssl-dev
sudo apt-get install libssl-dev
sudo apt-get install gstreamer1.0-plugins
sudo apt-get install gstreamer1.0-plugins-base
sudo apt-get install gstreamer1.0-plugins-bad
sudo apt-get install gstreamer1.0-plugins-good
sudo apt-get install gstreamer1.0-libav
```

## Docker: How to build

All components are dockerized following the same process.
In each component, there is a Dockerfile and its associated docker-entrypoint.sh.
To compile the Docker image of a component, you must position yourself at the root of the git repository and not in the component, then launch the command:

```
docker build -f [COMPONENT]/Dockerfile .
```

For example, to build the `Transcriber`, launch the command:

```
docker build -f Transcriber/Dockerfile .
```

You can compile images in this way for the following components:

- Scheduler
- Session-API
- Transcriber
- migration
- BotService
- VisioBotService (Python; same "build from the repo root" rule: `docker build -f VisioBotService/Dockerfile .`)

In practice, for local testing, there is no need to manually compile these images because Docker Compose will do it for you.


## Docker: How to run

In order to launch the Docker containers, 3 Docker Compose files are provided:
- compose.yml -> This is the base compose file defining the common properties of the different services.
- compose.prod.yml -> It is used for a secure HTTPS production deployment.
- compose.override.yml -> It is used for local deployment in order to perform manual tests.
- compose.test.yml -> It is specifically used in integration tests launched by the integration-test.sh script.

To make use of Docker Compose, it is recommended to refer to the quickstart section which guides you step by step through the complete launch of the service.

### Development vs Production Mode

The docker-entrypoint.sh scripts used in each service image (Transcriber, Session-API, Scheduler, migration) support two modes of operation controlled by the `DEVELOPMENT` environment variable:

**Development Mode (`DEVELOPMENT=true`):**
- Skips all file ownership changes to preserve host file ownership on volume mounts
- Enabled by default in `compose.override.yml` for local development
- Recommended when using volume mounts for live code reloading

**Production Mode (default):**
- Adjusts file ownership to the configured `USER_ID` and `GROUP_ID` (defaults to 33:33)
- Excludes `node_modules` directories from ownership changes for performance
- Ensures proper permissions for containerized deployment
- Used in production and when `DEVELOPMENT` is unset or not equal to "true"


## Integration with LinTO Studio

It is recommended to use this toolbox with LinTO Studio, which benefits from full integration.
To facilitate the integration, the following elements have been specially added to the code:

- a Git submodule located in the linto-studio folder at the root of the project
- a compose.linto-studio.yml and compose.linto-studio-override.yml file allowing the use of the linto-studio compose files without modification and adapting them to the context of the toolbox
- an environment file .envdefault.linto.docker allowing the configuration of LinTO Studio's environment variables from the Toolbox
- a Makefile target allowing everything to be easily launched with a single command


### Quickstart E-Meeting + LinTO Studio


To initialize the submodule if you have already cloned the repository:

```
git submodule update --init --recursive
```


To clone the repository directly with the linto-studio module:

```
git clone --recurse-submodules https://code.europa.eu/speech_recognition/speech-to-text.git

```

And now, start all the services with a single command:

```
make run-docker-dev-linto-studio
```

You can now connect to LinTO Studio at the URL http://localhost:8003

## Security

Transcriber profiles may contain API keys.
By default, these keys are not encrypted, but the API does not return them in GET requests.
However, it is possible to encrypt them using two environment variables:

- SECURITY_CRYPT_KEY → The security key
- SECURITY_SALT_FILEPATH → A path to a file containing the salt (optional)

For the salt, a file path is required as it further reduces the attack surface:
to decrypt the key, access is needed to both the environment variables and the file system.

### Keys manipulation

The current keys can be encrypted using the following script from the Session API:

```
npm run encrypt-keys -- SECURITY_CRYPT_KEY=<my-key>  SECURITY_SALT_FILEPATH=<path-to-salt>
```

Additionally, if you wish to change the encryption keys, you can migrate all API keys using the following command:

```
npm run migrate-keys -- OLD_SECURITY_CRYPT_KEY=<my-key>  OLD_SECURITY_SALT_FILEPATH=<path-to-salt> NEW_SECURITY_CRYPT_KEY=<my-key>  NEW_SECURITY_SALT_FILEPATH=<path-to-salt>
```

## Tests

### Unit tests

The code being entirely event-driven, it is difficult to test it in a unitary way. For this reason, the unit tests have focused on very specific points. Specifically, the unit tests concern the circular buffer of the transcriber and are located in Transcriber/tests.js.

Each service also has its own suite, driven from the Makefile:

```bash
make test-unit                    # every service, sequentially
make test-unit-transcriber        # Mocha — also -sessionapi, -scheduler, -botservice
make test-unit-visiobotservice    # pytest via uv
make test-unit-translator         # pytest via uv (TranslatorPython)
```

`make test-unit-visiobotservice` and `make test-unit-translator` print a SKIP instead of failing when [`uv`](https://docs.astral.sh/uv/) is not installed, so `make test-unit` / `make test-all` still run everywhere. `make test-all` runs the harness self-tests, all of the above, then the containerized integration scenarios.

### Integration tests

In order to comprehensively test the project, integration tests have been added and are entirely carried out in a bash script named `integration-test.sh` at the root of the project. These tests validate several parts of the code:

- The correct launch of all services
- The creation of a session and the enrollment of the transcriber
- The start of the session and the initiation of the transcriber's pipeline
- Resilience when a transcriber crashes and recovers
- The streaming of SRT (SubRip Text) streams
- The recording of closed captions in the session
- The stopping of the session

After creating the `.envtest` file (as documented at the beginning of integration-test.sh), these tests can be simply run with ./integration-test.sh.

## Custom ASR

There are currently five ASR providers available: Microsoft, LinTO, Amazon, OpenAI Streaming and Voxstral.
They are located in `Transcriber/ASR/microsoft`, `Transcriber/ASR/linto`, `Transcriber/ASR/amazon`, `Transcriber/ASR/openai_streaming` and `Transcriber/ASR/voxstral`.
You can use them as inspiration to create your own ASR.

Here are the rules to follow:

1. Create a folder named after your ASR. The name of the folder will be the name specified in the "type" field of your transcriber profile.
2. Create an `index.js` file in this folder.
3. This `index.js` must export the class of your ASR by default: module.exports = MyASRTranscriber;
4. Your ASR class must extend EventEmitter and implement the following API.
5. Your class must then emit the following events API using `this.emit`.

### API

- `start(): null` -> Connect to your ASR system
- `stop(): null` -> Disconnect to your ASR system and end ASR transactions
- `transcribe(buffer: Buffer): null` -> Buffer or raw audio to send to your ASR system.

The buffer can be configured with these environment variables:

- `MAX_AUDIO_BUFFER`: If ASR is down, keeps MAX_AUDIO_BUFFER seconds of audio to fast forward upon reconnection
- `MIN_AUDIO_BUFFER`: Send audio to ASR when buffer is at least MIN_AUDIO_BUFFER milliseconds long
- `BYTES_PER_SAMPLE`: 1 for 8-bit, 2 for 16-bit, 4 for 32-bit

```
class MyASRTranscriber extends EventEmitter {
    start() {}
    stop() {}
    transcribe(buffer) {}
}
```

### Event API

- `this.emit('connecting')` -> Called in the `start` function when the ASR connection is not ready yet
- `this.emit('ready')` -> Called in the `start` function when the ASR connexion is ready to work
- `this.emit('closed')` -> Called in the `stop` function when the ASR connexion is really closed.
- `this.emit('transcribing', data: object)` -> Partial (interim) transcription result. Same payload structure as `transcribed`.
- `this.emit('transcribed', data: object)` -> Final (confirmed) transcription result. See MQTT Packet Reference below.
- `this.emit('error', text: string)` -> Called when there is an error. `text` is the error message.

### MQTT Topics

| Topic | Publisher | Subscriber | Description |
|-------|-----------|------------|-------------|
| `transcriber/out/{sessionId}/{channelId}/partial` | Transcriber | Frontend, Translator | Interim transcription results (not stored in DB) |
| `transcriber/out/{sessionId}/{channelId}/final` | Transcriber | Scheduler, Translator | Confirmed transcription results (stored in `closedCaptions`) |
| `transcriber/out/{sessionId}/{channelId}/{partial\|final}/translations` | Transcriber (discrete), Translator (external) | Scheduler, Frontend | Translation results. Both discrete and external converge here. Stored in `translatedCaptions`. |
| `transcriber/out/{uniqueId}/status` | Transcriber | Scheduler | Transcriber online/offline status (not retained: published again whenever `scheduler/status` turns online) |
| `transcriber/out/{uniqueId}/session` | Transcriber | Scheduler | Stream status updates per session/channel |
| `system/out/sessions/paused` | Session-API | Studio-API, others | Notification when a session is paused, payload: `{id, organizationId}` |
| `system/out/sessions/resumed` | Session-API | Studio-API, others | Notification when a session is resumed, payload: `{id, organizationId}` |
| `system/out/sessions/ended` | Scheduler | Studio-API | Notification when the Scheduler ends a session (`autoEnd` past `endOn`, or a bot leaving an empty meeting), published once every channel has been deactivated by its transcriber, so its captions and kept audio file are stored (bounded by `SESSION_STOP_FLUSH_TIMEOUT_MS`). Durable and at least once: a notice not acknowledged by the broker (Scheduler crash, broker outage) is published again; none when Studio's storing stop (`PUT /sessions/:id/stop?waitFinal=true`) took the ending over. Payload: `{id, organizationId}` |
| `translator/out/{translatorName}/status` | Translator | Scheduler | Translator presence (retained + LWT for automatic deregistration) |
| `botservice/out/{uniqueId}/status` | BotService, VisioBotService | Scheduler | Bot-service presence, load and advertised `capabilities` (retained + LWT). The Scheduler routes a bot to the least-loaded replica advertising the requested capability |
| `botservice/out/{uniqueId}/bot-error` | BotService, VisioBotService | Scheduler | A bot failed fatally, payload: `{botId, reason}`. A `join-failed` from a *native* dispatch is re-routed once to the web sibling |
| `botservice/in/{uniqueId}/startbot` \| `stopbot` | Scheduler | BotService, VisioBotService | Targeted bot lifecycle. `startbot` carries the session, the channel and the Transcriber WS ingest URL |
| `scheduler/in/schedule/stopbot` | BotService, VisioBotService | Scheduler | Autonomous leave: ask the Scheduler to delete the Bot row and deactivate the channel, payload: `{botId, endSession}`. `endSession: true` (empty meeting, everyone left) also ENDS the session like a manual stop; a `join-timeout` leave (nobody ever seen) sends `false` and a distinct `bot-error` |
| `system/out/bots/error` | Scheduler | Studio-API, others | Re-emission of a fatal bot error, payload: `{botId, reason}` |
| `system/out/sessions/ended` | Scheduler | Studio-API, others | A session was terminated (auto-end, or a bot leaving an empty meeting), payload: `{id, organizationId}` |

### MQTT Packet Reference

Both `partial` and `final` messages use the same JSON structure:

```json
{
    "segmentId": 1,
    "astart": "2025-01-15T10:30:45.123Z",
    "text": "transcribed text content",
    "translations": {
        "fr": "contenu textuel transcrit",
        "es": "contenido textual transcrito"
    },
    "start": 12.5,
    "end": 18.7,
    "lang": "en-US",
    "locutor": "speaker-id",
    "participantId": "meet-identity-42",
    "externalTranslations": [
        { "targetLang": "en", "translator": "gemma" }
    ]
}
```

| Field | Type | Description |
|-------|------|-------------|
| `segmentId` | number | Incremental counter per channel. Partials share the same ID; finals close it. |
| `astart` | string | ISO 8601 timestamp of when the transcription session started |
| `text` | string | Transcribed text in the source language |
| `translations` | object | Discrete translations (Microsoft only). Map of language code to translated text. Empty `{}` otherwise. |
| `start` | number | Segment start time in seconds relative to the audio stream |
| `end` | number | Segment end time in seconds relative to the audio stream |
| `lang` | string | Source language code (BCP 47 format, e.g. `en-US`, `fr-FR`) |
| `locutor` | string \| null | Speaker identifier from diarization, or `null` if unavailable. For a bot stream it is the participant's real display name (falling back to their id) |
| `participantId` | string \| undefined | **Additive, optional.** Stable participant identity behind `locutor` (the LiveKit identity for the native visio bot), so a consumer can attribute a caption without a display-name lookup — names can collide, this cannot. Emitted on partials and finals in BOTH bot diarization modes: per-stream (the sub-ASR's own participant) and the default mixed `diarizationMode: "native"` path (the `id` of the speaker the bot-fed SpeakerTracker assigned to the segment). Absent (key not present) for every other stream — SRT, RTMP, non-bot WS, and a bot participant with no known id |
| `externalTranslations` | array \| undefined | Routing info for external translators. Each entry: `{ targetLang, translator }`. Absent when no external translation is configured. |

**Note on discrete translations (Microsoft):** The `translations` field is kept in the packet for backward compatibility with clients that read it directly. Additionally, the Transcriber re-publishes each discrete translation as an individual message on `.../final/translations` (see `publishDiscreteTranslations` in `ASREvents.js`), so that all translations (discrete + external) converge on the same topic for the Scheduler.

A special minimal packet is emitted when the audio stream stops:

```json
{
    "astart": "2025-01-15T10:30:45.123Z",
    "aend": "2025-01-15T10:45:12.456Z",
    "locutor": "TRANSCRIBER_BOT_NAME"
}
```

### WS Ingest: Per-Stream Bot Framing

The WebSocket ingest accepts an **opt-in** binary framing used by the meeting bots, so that instead of one mixed audio flow per channel the Transcriber can receive **one flow per participant** and run one ASR per speaker (real display names instead of an ASR `Guest-N` guess). Anything not negotiated below keeps the byte-for-byte legacy behaviour: SRT, RTMP and non-per-stream WS ingest are untouched.

Frames are little-endian with an 8-byte header. Byte 0 is a magic that cannot collide with a JSON control frame (those start with `0x7B`, `{`):

| Offset | Size | Field | Notes |
|---|---|---|---|
| 0 | u8 | **magic** | `0x01` = per-participant tagged PCM · `0x02` = mixed recording PCM |
| 1 | u8 | tag | participant tag `0..254` (`255` = shared overflow ASR) for `0x01`; **always 0 and ignored** for `0x02` |
| 2–3 | u16 | reserved | must be 0; keeps the PCM 16-bit aligned |
| 4–7 | u32 | `meetingTimeMs` | the bot's meeting clock for this frame |
| 8.. | N | PCM | s16le, 16 kHz, mono |

Negotiation, in both directions — the bot honours the **grant**, never its own request:

```jsonc
// bot -> transcriber (init)
{ "type": "init", "encoding": "pcm", "sampleRate": 16000, "diarizationMode": "native",
  "perStream": true, "mixedRecording": true, "participants": [ { "id": "…", "name": "…", "tag": 0 } ] }
// transcriber -> bot (ack)
{ "type": "ack", "message": "Init done", "perStream": true, "mixedRecording": true }
```

**Additive change to the pre-existing ack.** `perStream` and `mixedRecording` are now present on **every** `ack`, including the plain non-bot, non-per-stream handshake that never sends either field in its `init` — such a client is simply acked `{"type":"ack","message":"Init done","perStream":false,"mixedRecording":false}`. The two fields are an **additive, optional extension**: `type` and `message` are unchanged, no field was removed or renamed, and a client that only tests `type === "ack"` (as every in-tree consumer does) is unaffected. A per-stream-unaware client must ignore unknown ack fields; a `perStream:false` ack means the legacy mixed path, byte-for-byte as before.

`init.mixedRecording` is a **capability advertisement** ("I can also produce a mixed flow"), not a request. The Transcriber grants `perStream` only when the bot asked for it **and** it runs with `TRANSCRIBER_PERSTREAM_DIARIZATION=true` **and** the channel's archive can still be produced — i.e. `keepAudio` is off, or the bot can supply the `0x02` mixed flow. A bot that cannot is **demoted to the legacy mixed path** (correct archive, degraded speaker attribution) with a loud WARN on both sides, never handed a corrupted archive. `ack.mixedRecording` then tells the bot whether to actually ship that second flow; it is written straight to the channel's archive (through the recorder's raw `.pcm` file) and never reaches an ASR.

Caption timestamps keep their legacy meaning: `astart` is the origin of the flow that produced the caption and `start`/`end` are offsets from it. `meetingTimeMs` is not a second time base — it is used only to add back the silence the bot's VAD elided from a participant's track. Full details, including the negotiation table and the timeline map, in [doc/streaming-protocols.md](./doc/streaming-protocols.md).

### Provider Feature Matrix

| Feature | Microsoft | LinTO | Amazon | OpenAI Streaming | Voxstral |
|---------|-----------|-------|--------|-------------------|----------|
| `translations` | Populated from Azure Translation | `{}` | `{}` | `{}` | `{}` |
| `locutor` | Speaker ID (with diarization) | `null` | `spk_N` (with diarization) | `null` | `null` |
| `lang` | Detected or configured (BCP 47) | From `ASR_LANGUAGE` env | Configured (BCP 47) | Detected via franc | Detected via franc |
| Multi-language | Yes (auto-detect) | No | No | Yes (franc detection) | Yes (franc detection) |
| Diarization | Yes | No | Yes | No | No |
| External translation | Yes | Yes | Yes | Yes | Yes |

## External Translation System

External translation decouples translation from the ASR pipeline. Independent translator microservices subscribe to transcription finals via MQTT, translate text using pluggable backends (TranslateGemma, DeepL, etc.), and publish results back to the broker.

Any ASR provider gains translation capability through this system. Providers with native translation (Microsoft Azure) retain their discrete path; both modes can coexist on the same channel.

### Language Codes

All translation target codes use **short format** (`en`, `fr`, `de`, `zh-Hans`). Source language codes (`lang` field) remain in BCP-47 format (`fr-FR`, `en-US`) as produced by the ASR recognizer.

### Translator Registration (MQTT)

Translators register via retained messages on `translator/out/{name}/status` with MQTT Last Will and Testament (LWT) for automatic deregistration on disconnect.

Several translator processes can run side by side, one engine endpoint each, under distinct names. Instances that share a `type` are interchangeable: they form one translation service.

**Online (retained, published on connect):**
```json
{ "name": "gemma-l40s", "type": "gemma", "languages": ["en", "fr", "de", "es", ...], "capacity": 16, "online": true }
```

| Field | Description |
|-------|-------------|
| `name` | Instance name (`TRANSLATOR_NAME`), the value stamped in `externalTranslations[].translator` |
| `type` | Service the instance belongs to (`TRANSLATOR_TYPE`). The Scheduler stores the name when it is absent (older translators) |
| `languages` | Target language codes (`TRANSLATOR_LANGUAGES`) |
| `capacity` | Optional. (channel, target language) pairs the instance is sized for (`TRANSLATOR_CAPACITY`), a weight in the choice of the instance when a stream starts |

**Offline (LWT, published by broker on disconnect):**
```json
{ "name": "gemma", "languages": [], "online": false }
```

The Scheduler subscribes to `translator/out/+/status` and maintains the `translators` DB table accordingly. A malformed status is logged and ignored. An offline status only clears `online`: the instance keeps its type and languages, so a session created while it is down can still be assigned to it.

### Translator Contract

**Subscribes to:** `transcriber/out/+/+/final` and `transcriber/out/+/+/partial`

The Translator reads the `externalTranslations` array from incoming packets, filters entries where `translator` matches its own `TRANSLATOR_NAME`, translates the `text` field, and publishes one result per target language. A target in the segment's own language (`lang`) is published with the source text, untranslated.

**Publishes to:** `transcriber/out/{sessionId}/{channelId}/{partial|final}/translations`

Translation result packet (one message per target language):

```json
{
  "segmentId": 1,
  "astart": "2026-02-06T21:01:00.570Z",
  "text": "Hello, welcome...",
  "start": 0,
  "end": 7.539,
  "sourceLang": "fr-FR",
  "targetLang": "en",
  "locutor": null
}
```

| Field | Type | Description |
|-------|------|-------------|
| `segmentId` | number | Matches the source transcription segment |
| `text` | string | Translated text |
| `sourceLang` | string | Source language (BCP-47, copied from transcription `lang`) |
| `targetLang` | string | Target language (short code) |
| `start` / `end` | number | Segment times in seconds (copied from source) |
| `locutor` | string \| null | Speaker identifier (copied from source) |
| `participantId` | string \| undefined | **Additive, optional.** Copied from the source transcription when it carries one (bot streams, per-stream or mixed native diarization), so a translated line is attributed to the same participant as its source. Absent otherwise — the legacy payload shape is unchanged |
| `astart` | string | Session start timestamp (copied from source) |

This is the same packet format used by discrete translations (Microsoft). Both converge on the same `.../translations` topic. `publishDiscreteTranslations` builds this payload field by field, so it propagates `participantId` explicitly; an external translator should echo the field it received.

### Database Schema

**`translators` table** (maintained by Scheduler via MQTT status messages):

| Column | Type | Description |
|--------|------|-------------|
| `name` | STRING, PK | Translator identifier |
| `type` | STRING, nullable | Translation service of the instance (the name when it announces none) |
| `languages` | JSONB | Supported target language codes (short format) |
| `capacity` | INTEGER, nullable | Declared capacity, when announced |
| `online` | BOOLEAN | Current online status |

**`channels` table** (translation-related columns):

| Column | Type | Description |
|--------|------|-------------|
| `translations` | JSONB | Per-channel config: `[{ target, mode, translator? }]` |
| `translatedCaptions` | JSONB | Stored results, appended via `COALESCE` pattern |

`translations` entries use `mode: "discrete"` (ASR-native, e.g. Microsoft) or `mode: "external"` (requires `translator` field).

### Translation Availability in Profiles

The Session-API dynamically injects online translators into profile responses at read time:

```json
{
  "availableTranslations": {
    "discrete": ["ar", "en", "fr", "de"],
    "external": [{ "translator": "gemma", "languages": ["en", "fr", "de", "es"] }]
  }
}
```

`discrete` comes from the profile's stored config; `external` comes from the `translators` table (online only), one entry per translator type with the union of its instances' languages. Both may overlap for the same language -- the frontend lets the user choose.

### Pinning the Translation Service of a Profile

A transcriber profile can set `config.externalTranslator` to the type or the name of a translator. A type selects every instance of that service, a name selects one instance. The pin matches every instance whose type or name equals the value: an instance whose name is also the type of other instances (a historical `gemma` joined by `gemma-b` of type `gemma`) cannot be targeted alone, so give an instance a name distinct from its type to target it.

```json
{ "config": { "type": "voxstral", "name": "LinTO Live", "externalTranslator": "gemma", ... } }
```

- At session creation, the external translations of the profile's channels only go to the pinned instances: the first online one, by name, that supports the target language. When a stream starts, the least loaded of them is chosen (below).
- If none of them is online, a known offline instance that supports the language is stored with a warning, and translation starts when it comes back. If none supports the language, the entry stays `discrete` and a warning is logged. A pinned profile never falls back to another translation service.
- `availableTranslations.external` only lists the pinned service.
- Without `externalTranslator` (or with `null`), any online translator is used, as before.
- The value is validated on `POST` and `PUT /transcriber_profiles`. Send `null` to remove the pin: `PUT` merges `config`.

### Choosing the Translator Instance When a Stream Starts

The instance stored at session creation is only a first choice: when a stream starts, the Scheduler gives each external translation of its channel the least loaded instance of its service, and the Transcriber stamps the next captions with it.

- The service is the pinned one (`externalTranslator`), else the type of the instance stored, else any translator. The candidates are its online instances that support the target language.
- The load of an instance is the number of external translations stamped with its name on the active channels, the starting channel excepted. If every candidate announces a `capacity`, the lowest load / capacity wins; otherwise the lowest load.
- The instance stored is kept while it is online, in the service and not more loaded than the best candidate. An unknown or offline instance is replaced. Without any online candidate, nothing changes.
- Translation never waits: an instance at capacity is still used. `discrete` translations are never changed.
- The choice is written to `channels.translations[].translator`. Running streams are not moved when an instance comes or goes: an instance that goes offline for good leaves its running streams untranslated until they end.
- If the Scheduler does not answer, or is of an older version, the instance stored at session creation is used. How the request and the reply travel: [doc/production-topology.md](doc/production-topology.md#translator-instances).

### Translator Module

Located in `TranslatorPython/` (Python, containerized — the former Node.js stub in `Translator/` is gone). The unit of translation is the sentence: text closed by punctuation is translated once and frozen, the in-progress sentence is only translated live as an opt-in, and finals reuse the frozen translations (zero-cost when nothing changed). Total demand towards the backend is bounded by a global concurrency cap.

Key environment variables (full reference and measured costs in [TranslatorPython/README.md](./TranslatorPython/README.md)):

| Variable | Required | Description |
|----------|----------|-------------|
| `TRANSLATOR_NAME` | Yes | Name registered in `translators` table |
| `TRANSLATOR_TYPE` | No | Translation service of the instance (default: `TRANSLATOR_NAME`) |
| `TRANSLATOR_LANGUAGES` | No | Comma-separated target codes (default: the 24 official EU languages) |
| `TRANSLATOR_CAPACITY` | No | Positive integer, (channel, target language) pairs the instance is sized for (default: not announced) |
| `TRANSLATION_PROVIDER` | No | Provider backend: `echo` (default) or `translategemma` |
| `TRANSLATEGEMMA_ENDPOINT` | For translategemma | vLLM OpenAI-compatible endpoint |
| `TRANSLATE_PARTIALS` | No | `false` = eco mode, only finals are translated (default: `true`) |
| `TAIL_LIVE_MS` | No | 0 = translate only at punctuation (default); N>0 = refresh the in-progress sentence at most every N ms |
| `MAX_CONCURRENT_TRANSLATIONS` | No | Global cap on in-flight backend requests (default: 8) |
| `BROKER_HOST` / `BROKER_PORT` | No | MQTT broker (default: `localhost:1883`) |

## Some useful documentation below

### GSTREAMER SRT CHEAT SHEET

https://github.com/matthew1000/gstreamer-cheat-sheet/blob/master/srt.md


### Consice info about SRT :

SRT is a protocol that enables the transfer of broadcast-grade video at low latencies, bridging the gap between video streaming and video calls. It achieves this by retransmitting lost packets for a certain amount of time, bounded by the configured latency, and guessing the available bandwidth to avoid sending at a rate that exceeds the link's capacity. This information is made available to the application, allowing it to adjust the encoding bitrate to ensure the best possible quality.

A typical example (video) would be to have have an encoder which is also a server with a pipeline like:

gst-launch-1.0 v4l2src ! video/x-raw, height=1080, width=1920 ! videoconvert ! x264enc tune=zerolatency ! video/x-h264, profile=high ! mpegtsmux ! srtserversink uri=srt://:8888/
And a receiver on the other side would receive it with a pipeline like this one:

gst-launch-1.0 srtclientsrc uri=srt://192.168.1.55:8888 ! decodebin ! autovideosink
Using tools like gst-launch, it's very easy to prototype SRT and it's integration into real world pipeline that can be used in real applications.

gst-launch-1.0 audiotestsrc ! audioconvert ! audioresample ! srtclientsink uri=srt://:8889

gst-launch-1.0 filesrc location=test.wav ! wavparse ! audioconvert ! audioresample  ! srtclientsink uri=srt://:8889
