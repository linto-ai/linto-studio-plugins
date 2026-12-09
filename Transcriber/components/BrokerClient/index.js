const { MqttClient, Component } = require('live-srt-lib')
const { getAppId } = require('../../appContext');
const logger = require('../../logger')
class BrokerClient extends Component {

  static states = {
    DISCONNECTED: 'disconnected',
    CONNECTING: 'connecting',
    READY: 'ready',
    WAITING_SCHEDULER: 'waiting_scheduler',
    ERROR: 'error'
  };

  constructor(app) {
    super(app);
    this._state = BrokerClient.states.DISCONNECTED;
    this.id = this.constructor.name; //singleton ID within transcriber app
    this.sessions = []; //sessions will be updated by the system/out/sessions/statuses messages (see controllers/MqttMessages.js)
    this._sessionStatusSnapshot = new Map(); // sessionId -> previous status, used to detect status transitions across snapshots
    this.uniqueId = getAppId(); //unique ID for this instance / path for MQTT
    this.serversStarted = false; // Track if streaming servers have been started (to handle MQTT reconnection)
    // Track the scheduler's online status independently of our local state so
    // the WAITING_SCHEDULER → READY transition can fire from either side of
    // the startup race: scheduler/status arriving before our 'ready' event
    // (typical when joining a stack where the scheduler is already running
    // with a retained status message — e.g. adding a transcriber behind a
    // load balancer in production), OR after, where the status message
    // arrival is what unblocks us. Without this, a transcriber that
    // receives the retained scheduler/status before transitioning to
    // WAITING_SCHEDULER stays stuck and never starts its streaming servers.
    this.schedulerOnline = false;

    this.domainSpecificValues = {
      srt_mode: this.srt_mode,
      uniqueId: this.uniqueId
    }

    this.pub = `transcriber/out/${this.uniqueId}`;
    this.subs = [`transcriber/in/${this.uniqueId}/#`, `scheduler/status`, `system/out/sessions/#`]

    this.state = BrokerClient.states.CONNECTING;
    this.init(); // binds controllers
    this.connect();
  }

  handleSessions(sessions) {
    // Create a set of incoming session IDs for easy lookup
    // called by controllers/MqttMessages.js uppon receiving system/out/sessions/statuses message
    // only ready, active and paused sessions are present in the incoming sessions (broker retained message only holds those statuses)

    // Detect session status transitions (active <-> paused) by comparing with the previous snapshot.
    // These per-session events MUST be emitted before the generic 'sessions' event so that the
    // StreamingServer applies pause/resume before any ASR (re)configuration happens.
    const newSnapshot = new Map();
    for (const session of sessions) {
      newSnapshot.set(session.id, session.status);
      const prevStatus = this._sessionStatusSnapshot.get(session.id);

      // Transition (anything || undefined) -> paused
      if (session.status === 'paused' && prevStatus !== 'paused') {
        this.emit('session-paused', session);
      }
      // Transition paused -> non-paused (e.g. active)
      else if (prevStatus === 'paused' && session.status !== 'paused') {
        this.emit('session-resumed', session);
      }
    }
    // Sessions that disappeared from the snapshot (e.g. terminated) do not yield
    // a specific event here. However, keep previously-paused sessions in the
    // snapshot when they disappear so that a later reappearance with a non-
    // paused status still triggers session-resumed: without this guard, a
    // transient retained-message republish (or a Scheduler restart that briefly
    // publishes an empty snapshot) would leave the ASR paused indefinitely
    // because prevStatus would be undefined and the resume branch never fires.
    // Terminated paused sessions stop streaming shortly after, so the
    // StreamingServer disposes the ASR via its own session-stop path; the kept
    // snapshot entry is a few bytes and is bounded by the number of distinct
    // paused sessions ever observed by this transcriber instance.
    for (const [sessionId, prevStatus] of this._sessionStatusSnapshot) {
      if (prevStatus === 'paused' && !newSnapshot.has(sessionId)) {
        newSnapshot.set(sessionId, 'paused');
      }
    }
    this._sessionStatusSnapshot = newSnapshot;

    const incomingSessionIds = new Set(sessions.map(session => session.id));

    // Filter out sessions that are not present in the incoming sessions
    this.sessions = this.sessions.filter(session => incomingSessionIds.has(session.id));

    // Update existing sessions or add new ones
    for (const session of sessions) {
      const index = this.sessions.findIndex(s => s.id === session.id);
      if (index === -1) {
        // If the session is not found, add it
        this.sessions.push(session);
      } else {
        // If the session is found, update it
        this.sessions[index] = session;
      }
    }
    // to be consumed by streaming server controller
    this.emit("sessions", this.sessions)
    logger.info(`Registered all ACTIVE and READY sessions: ${this.sessions.length}`);
  }

  // Idempotent transition WAITING_SCHEDULER → READY. Called from both the
  // 'ready' broker event (case: scheduler/status retained message already
  // delivered before we got here) and the scheduler/status message handler
  // (case: status arrives after we entered WAITING_SCHEDULER). The combined
  // (schedulerOnline && WAITING_SCHEDULER && !serversStarted) guard means at
  // most one of those triggers actually starts the streaming servers.
  maybeStartServers() {
    if (!this.schedulerOnline) return;
    if (this.state !== BrokerClient.states.WAITING_SCHEDULER) return;
    if (this.serversStarted) return;
    logger.info(`${this.uniqueId} scheduler online, registering...`);
    this.client.publishStatus();
    this.app.components['StreamingServer'].startServers();
    this.serversStarted = true;
    this.state = BrokerClient.states.READY;
  }

  // `backend`: set when a running stream announces itself again on its backend.
  activateSession(session, channel, backend) {
    // called by controllers/StreamingServer/controllers/StreamingServer.js uppon receiving session-start message
    const payload = { transcriberId: this.uniqueId, sessionId: session.id, status: 'active', channelId: channel.id };
    if (backend) payload.backend = backend;
    this.client.publish(`session`, payload, 1, false, true);
  }

  // `exclude`: backends whose engine failed to start for this stream.
  requestRouting(session, channel, token, exclude) {
    const payload = { transcriberId: this.uniqueId, sessionId: session.id, channelId: channel.id, token };
    if (exclude && exclude.length) payload.exclude = exclude;
    this.client.publish(`routing`, payload, 1, false, true);
  }

  deactivate(session, channelId) {
    // called by controllers/StreamingServer/controllers/StreamingServer.js uppon receiving session-stop message
    this.client.publish(`session`, { transcriberId: this.uniqueId, sessionId: session.id, status: 'inactive', channelId: channelId }, 1, false, true);
  }

  async connect() {
    const { DISCONNECTED, WAITING_SCHEDULER, ERROR } = this.constructor.states;
    delete this.client;
    this.client = new MqttClient({ uniqueId: this.uniqueId, pub: this.pub, subs: this.subs });
    this.client.registerDomainSpecificValues(this.domainSpecificValues)
    this.client.on("ready", () => {
      if (this.serversStarted) {
        // Reconnection: servers are already running, go directly to READY
        this.state = BrokerClient.states.READY;
        this.client.publishStatus();
        this.emit('reannounce');
        logger.info(`${this.uniqueId} Reconnected to broker - READY (servers already running)`)
      } else {
        // First connection: wait for scheduler to start servers.
        this.state = WAITING_SCHEDULER;
        logger.info(`${this.uniqueId} Connected to broker - WAITING_SCHEDULER`)
        // Re-evaluate readiness: scheduler/status may have already been
        // delivered (retained message) before we reached this state.
        this.maybeStartServers();
      }
    });
    this.client.on("error", (err) => {
      this.state = ERROR;
      logger.error(`${this.uniqueId} Something went wrong with broker connection`, err)
    });
    this.client.on("close", () => {
      this.state = DISCONNECTED;
      logger.warn(`${this.uniqueId} Disconnected from broker - CLOSE`)
    })
    this.client.on("offline", () => {
      this.state = DISCONNECTED;
      logger.warn(`${this.uniqueId} Disconnected from broker - BROKER OFFLINE`)
    })
    this.client.on("message", (topic, message) => {
      this.emit("message", topic, message);
    });
  }
}

module.exports = app => new BrokerClient(app);
