const crypto = require('crypto')
const { MqttClient, Component, Model, logger } = require('live-srt-lib')

// How long a claim of a session's sessions/ended publication holds (see
// publishSessionEnded): beyond the publication's acknowledgment timeout, after
// which a claim left by a crashed Scheduler can be taken again.
const ENDED_NOTICE_LEASE_MS = 60 * 1000;
// The claim stored in sessions.endedNotice: 'sending:' and this many random
// hex digits, ENDED_NOTICE_CLAIM_LENGTH characters in all, well within the
// column (STRING(64), see the endedNotice migration and lib's model).
const ENDED_NOTICE_CLAIM_HEX_DIGITS = 16;
const ENDED_NOTICE_CLAIM_LENGTH = 'sending:'.length + ENDED_NOTICE_CLAIM_HEX_DIGITS;
// After a resynchronization, running streams re-announce their backend before
// any place is given away (see assignRouting).
const ROUTING_GRACE_MS = 10 * 1000;
const BACKEND_SKIP_MS = 60 * 1000;

// Captions and translated captions reference their channel, deleted with its
// session (ON DELETE CASCADE): a foreign-key violation on insert means the
// channel no longer exists.
function isChannelGone(err) {
  return err && err.name === 'SequelizeForeignKeyConstraintError';
}

const isShortString = (value) => typeof value === 'string' && value.length > 0 && value.length <= 255;

// A retained status outlives the translator that wrote it: check it before it reaches the database.
function isValidTranslatorStatus(status) {
  if (!status || typeof status !== 'object' || !isShortString(status.name)) return false;
  if (!status.online) return true;
  return Array.isArray(status.languages) && status.languages.every(isShortString)
    && (status.type == null || isShortString(status.type))
    && (status.capacity == null || (Number.isInteger(status.capacity) && status.capacity > 0));
}

class BrokerClient extends Component {

  static states = {
    CONNECTING: 'connecting',
    READY: 'ready',
    ERROR: 'error',
  };

  _state = null;

  constructor(app) {
    super(app);
    const { CONNECTING, READY, ERROR } = this.constructor.states;
    this.id = this.constructor.name; //singleton ID within transcriber app
    this.uniqueId = 'scheduler'
    this.state = CONNECTING;
    this.pub = `scheduler`;
    this.subs = [`transcriber/out/+/status`, `transcriber/out/+/+/final`, `transcriber/out/+/+/final/translations`, `transcriber/out/+/session`, `transcriber/out/+/routing`, `scheduler/in/#`, `translator/out/+/status`, `botservice/out/+/status`, `botservice/out/+/bot-error`]
    this.state = CONNECTING;
    this.timeoutId = null
    this.emit("connecting");
    this.transcribers = new Array(); // internal scheduler representation of system transcribers.
    this.botservices = new Array(); // registered BotService replicas {uniqueId, online, activeBots, capabilities}
    this.botOwnership = new Map(); // `${sessionId}_${channelId}` -> botservice uniqueId, for targeted stopbot
    // Bot ids already re-dispatched to their web sibling after a native
    // 'join-failed'. Bounds the native->web re-route to ONE retry per bot so a
    // repeatedly-failing dispatch can never loop.
    this.reroutedBots = new Set();
    // Bot ids we actually dispatched on a *native* (gated, "-native") capability.
    // This is the ONLY signal that gates the 'join-failed' re-route: the web
    // Chromium BotService also emits 'join-failed' when its own bot.init() fails,
    // so the reason string alone cannot tell a native failure apart from a web
    // one. We record the real dispatch decision here (not the session meta) so a
    // web bot's join failure never triggers a native re-route, and so a session
    // whose native replica was offline (dispatched to web despite a native
    // signal) is likewise never re-routed.
    this.nativeBots = new Set();
    // Per-channel persistence chains: serialize writes so the Postgres commit
    // order matches MQTT arrival order, making the end-of-stream marker and
    // 'inactive' deactivate true barriers for readers.
    this.channelPersistChains = new Map();
    // Sessions whose end (endSessions) is in progress in this process, with the
    // number of calls holding each, so that the recovery of owed sessions/ended
    // notices never starts a second end of the same session.
    this.endingSessions = new Map();
    this.recoveringEndedNotices = false;
    //Note specific retain status for last will and testament cause we wanna ALWAYS know when scheduler is offline
    //Scheduler online status is required for other components to publish their status, ensuing synchronization of the system
    this.client = new MqttClient({ uniqueId: this.uniqueId, pub: this.pub, subs: this.subs, retain: true });
    this.resynchronizing = Promise.resolve();
    this.resynchronizedAt = 0;
    this.routingDecisions = Promise.resolve();
    // Backend name -> time until which no stream is given it.
    this.skippedBackends = new Map();
    this.sessionsPublication = Promise.resolve();
    this.client.on("ready", () => this.resynchronize());
    this.client.on("error", (err) => {
      this.state = ERROR;
    });
    this.init(); // binds controllers, those will handle messages

    setInterval(async () => {
      const autoStartUpdated = await this.autoStart();
      const autoEndUpdated = await this.autoEnd();
      const reconciled = await this.reconcileStuckSessions();
      if (autoStartUpdated || autoEndUpdated || reconciled) {
        await this.publishSessions();
      }
      this.recoverEndedNotices();
    }, 60 * 1000);
  }


  // On every connection to the broker, first or after a broker restart or a
  // network outage: what was published meanwhile is lost, and a restarted
  // broker has lost the retained sessions snapshot too.
  //   1. publish the scheduler status (online, retained): every transcriber
  //      announces itself on it, wherever it is in its own reconnection (a
  //      transcriber status is not retained);
  //   2. reset the sessions and channels left active (their transcribers
  //      report again), mark offline the translators not heard of on this
  //      connection (their status is retained: it comes right after the
  //      subscription);
  //   3. publish the sessions snapshot, whichever transcriber announces itself;
  //   4. then only, finish the sessions/ended notices still owed: their ends
  //      publish snapshots of their own, and must not hold the resync back.
  // Two connections in a row resynchronize one after the other.
  resynchronize() {
    const connectedAt = new Date();
    this.state = this.constructor.states.READY;
    this.client.publishStatus();
    const resync = this.resynchronizing.then(async () => {
      try {
        await this.resetSessions();
        this.resynchronizedAt = Date.now();
        await Model.Translator.update({ online: false }, { where: { updatedAt: { [Model.Op.lt]: connectedAt } } });
      } catch (err) {
        logger.error(`Failed to reset the sessions and translators on connecting to the broker: ${err?.message || err}`);
      }
      try {
        await this.publishSessions();
      } catch (err) {
        logger.error(`Failed to publish the sessions snapshot on connecting to the broker: ${err?.message || err}`);
      }
    });
    this.resynchronizing = resync;
    resync.then(() => this.recoverEndedNotices());
    return resync;
  }

  // ###### Asked to schedule things ######
  async autoStart() {
    const [updatedCount, updatedSessions] = await Model.Session.update(
      { status: 'ready' },
      {
        where: {
          status: 'on_schedule',
          autoStart: true,
          scheduleOn: {
            [Model.Op.lte]: new Date()
          }
        },
        returning: true
      }
    );

    const sessionIds = updatedSessions.map(session => session.id);
    if (sessionIds.length > 0) {
      logger.debug(`Auto start sessions ${sessionIds}`);
    }

    return sessionIds.length > 0;
  }

  async autoEnd() {
    let endedSessionIds = [];

    await Model.sequelize.transaction(async (transaction) => {
      // Fetch sessions about to be auto-ended so we can log per-session context
      // (notably warn for paused sessions) before mutating their status.
      const sessionsToEnd = await Model.Session.findAll({
        where: {
          status: { [Model.Op.in]: ['ready', 'paused'] },
          autoEnd: true,
          endOn: {
            [Model.Op.lt]: new Date()
          }
        },
        attributes: ['id', 'status'],
        transaction
      });

      for (const session of sessionsToEnd) {
        if (session.status === 'paused') {
          logger.warn(`Auto-ending paused session ${session.id} due to endOn expiry`);
        }
      }

      const [updatedCount, updatedSessions] = await Model.Session.update(
        {
          status: 'terminated',
          endTime: new Date(),
          endedNotice: 'pending'
        },
        {
          where: {
            status: { [Model.Op.in]: ['ready', 'paused'] },
            autoEnd: true,
            endOn: {
              [Model.Op.lt]: new Date()
            }
          },
          returning: true,
          transaction
        }
      );

      endedSessionIds = updatedSessions.map(session => session.id);
      if (endedSessionIds.length > 0) {
        logger.debug(`Auto end sessions ${endedSessionIds}`);
      }
      // Before the commit makes the 'pending' marker visible to the recovery.
      this._holdEnding(endedSessionIds);
    }).catch((err) => {
      this._releaseEnding(endedSessionIds);
      throw err;
    });

    // The channels are not forced 'inactive' here: endSessions() waits for
    // their transcribers to deactivate them, i.e. for their last captions.
    try {
      await this.endSessions(endedSessionIds);
    } finally {
      this._releaseEnding(endedSessionIds);
    }

    return endedSessionIds.length > 0;
  }

  // Second half of a session end driven by the Scheduler (autoEnd, a bot
  // leaving an empty meeting), once the caller has set the sessions to
  // 'terminated' with endedNotice 'pending', in the same UPDATE. Consumers
  // (studio-api) react to system/out/sessions/ended by building the
  // conversation from the stored captions and deleting the session, channels
  // and captions included, so the notification must wait for the last
  // caption, as PUT /sessions/:id/stop?waitFinal=true does:
  //   0. stop the bots still in the sessions (stopBot, as for DELETE /bots);
  //   1. publish the statuses snapshot without the sessions: the transcribers
  //      cut the streams still open on them (ASR flush -> end-of-stream marker
  //      -> 'inactive' deactivation, published in that order);
  //   2. wait for every channel to be deactivated (waitSessionDrained), at
  //      most SESSION_STOP_FLUSH_TIMEOUT_MS so a dead transcriber cannot hold
  //      the end back;
  //   3. force the channels still 'active' to 'inactive' (timeout case);
  //   4. publish one system/out/sessions/ended per session (publishSessionEnded).
  // The endedNotice marker makes it durable: recoverEndedNotices() finishes
  // the notices still owed after a restart or a failed publication.
  async endSessions(sessionIds) {
    if (sessionIds.length === 0) return;
    this._holdEnding(sessionIds);
    try {
      await this.stopSessionBots(sessionIds);
      try {
        await this.publishSessions();
      } catch (err) {
        logger.error(`Failed to publish the session statuses to end ${sessionIds.join(', ')}: ${err?.message || err}`);
      }
      const timeoutMs = parseInt(process.env.SESSION_STOP_FLUSH_TIMEOUT_MS, 10) || 10000;
      await Promise.all(sessionIds.map(sessionId => this.publishSessionEnded(sessionId, timeoutMs)));
    } finally {
      this._releaseEnding(sessionIds);
    }
  }

  _holdEnding(sessionIds) {
    sessionIds.forEach(id => this.endingSessions.set(id, (this.endingSessions.get(id) || 0) + 1));
  }

  _releaseEnding(sessionIds) {
    sessionIds.forEach(id => {
      const holders = (this.endingSessions.get(id) || 1) - 1;
      if (holders > 0) this.endingSessions.set(id, holders);
      else this.endingSessions.delete(id);
    });
  }

  // The owed notices a publication may claim: 'pending', or claimed by a
  // publication whose lease ran out (e.g. the Scheduler crashed meanwhile).
  _claimableEndedNotice(now) {
    const Op = Model.Op;
    return {
      [Op.or]: [
        { endedNotice: 'pending' },
        { endedNotice: { [Op.startsWith]: 'sending:' }, endedNoticeLeaseUntil: { [Op.lt]: now } },
      ],
    };
  }

  // Drain, then publish the session's system/out/sessions/ended if it is still
  // owed. The publication is claimed first, exclusively ('pending' ->
  // 'sending:<claim>', with a lease): Session-API's storing stop clears the
  // marker when Studio takes the ending over, and another end of the same
  // session cannot claim it too, so the Scheduler publishes nothing then. The
  // marker is cleared once the broker acknowledged the notice. A failed
  // publication (client offline, no acknowledgment) gives the claim back
  // ('pending') for the recovery; a claim left by a crash is taken again once
  // its lease has run out. At least once: a notice acknowledged but not yet
  // cleared is published again. The payload is minimal: consumers re-fetch
  // the full session when needed.
  async publishSessionEnded(sessionId, timeoutMs) {
    try {
      if (!await this.waitSessionDrained(sessionId, timeoutMs)) {
        logger.warn(`Session ${sessionId}: channel(s) still active ${timeoutMs}ms after the session ended; publishing sessions/ended anyway, captions may be incomplete`);
      }
      await Model.Channel.update(
        { streamStatus: 'inactive' },
        { where: { sessionId } }
      );
      const claim = `sending:${crypto.randomBytes(ENDED_NOTICE_CLAIM_HEX_DIGITS / 2).toString('hex')}`;
      const now = new Date();
      const [claimed, claimedSessions] = await Model.Session.update(
        { endedNotice: claim, endedNoticeLeaseUntil: new Date(now.getTime() + ENDED_NOTICE_LEASE_MS) },
        {
          where: { id: sessionId, ...this._claimableEndedNotice(now) },
          returning: true
        }
      );
      if (claimed === 0) {
        logger.info(`Session ${sessionId}: sessions/ended no longer owed (ending taken over, session deleted, or being published)`);
        return;
      }
      logger.info(`Session ${sessionId} ended and drained; publishing sessions/ended`);
      try {
        await this.client.publishConfirmed(
          'system/out/sessions/ended',
          { id: sessionId, organizationId: claimedSessions[0].organizationId },
          1,
          false
        );
      } catch (err) {
        await Model.Session.update(
          { endedNotice: 'pending', endedNoticeLeaseUntil: null },
          { where: { id: sessionId, endedNotice: claim } }
        ).catch(() => {}); // the lease runs out instead
        throw err;
      }
      await Model.Session.update(
        { endedNotice: null, endedNoticeLeaseUntil: null },
        { where: { id: sessionId, endedNotice: claim } }
      );
    } catch (err) {
      logger.error(`Failed to publish sessions/ended for ${sessionId}, retried later: ${err?.message || err}`);
    }
  }

  // Finish the sessions/ended notices still owed (endedNotice set): the
  // Scheduler stopped while ending a session, or the broker did not
  // acknowledge the notice. Runs on (re)connection to the broker and on every
  // tick, never twice at once, and skips the ends in progress in this process.
  async recoverEndedNotices() {
    if (this.recoveringEndedNotices) return;
    this.recoveringEndedNotices = true;
    try {
      const owed = await Model.Session.findAll({
        where: this._claimableEndedNotice(new Date()),
        attributes: ['id']
      });
      const sessionIds = owed.map(session => session.id).filter(id => !this.endingSessions.has(id));
      if (sessionIds.length === 0) return;
      logger.warn(`Resuming the end of session(s) ${sessionIds.join(', ')}: sessions/ended still owed`);
      await this.endSessions(sessionIds);
    } catch (err) {
      logger.error(`Failed to recover owed sessions/ended notices: ${err?.message || err}`);
    } finally {
      this.recoveringEndedNotices = false;
    }
  }

  // Resolves true once no channel of the session is 'active' and the writes
  // already queued for its channels have settled, false when timeoutMs runs
  // out first. A channel leaves 'active' when updateSession() persists its
  // transcriber's 'inactive' deactivation. The Transcriber publishes it after
  // the stream's last final and its end-of-stream marker, on the same MQTT
  // connection at QoS 1, so they arrive in that order, and the per-channel
  // persistence chain commits them in arrival order: every caption of the
  // channel is stored by then. Each 'channel-inactive' event (emitted once such
  // a write is committed) triggers a recount; the database decides.
  async waitSessionDrained(sessionId, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let deactivated = false;
    let wake = null;
    const onChannelInactive = (id) => {
      if (id !== undefined && id !== sessionId) return;
      deactivated = true;
      if (wake) wake();
    };
    this.on('channel-inactive', onChannelInactive);
    try {
      for (;;) {
        deactivated = false;
        const activeChannels = await Model.Channel.count({
          where: { sessionId, streamStatus: 'active' }
        });
        if (activeChannels === 0) break;
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) return false;
        // A deactivation committed while counting: count again.
        if (deactivated) continue;
        let timer;
        await new Promise((resolve) => {
          wake = resolve;
          timer = setTimeout(resolve, remainingMs);
        });
        wake = null;
        clearTimeout(timer);
      }
    } finally {
      this.removeListener('channel-inactive', onChannelInactive);
    }
    // Writes queued behind the deactivations (e.g. a translation that arrived
    // meanwhile) belong to the session too.
    const pending = [];
    for (const [key, chain] of this.channelPersistChains) {
      if (key.startsWith(`${sessionId}_`)) pending.push(chain);
    }
    await Promise.all(pending);
    return true;
  }

  // Safety net (defense-in-depth) for the cross-channel session-status race: if
  // the inline updateSession lock ever fails to flip a session to 'ready' (a
  // transaction error, or a future multi-replica Scheduler), this idempotent
  // reconciler heals any session left 'active' with zero active channels. Runs on
  // the 60s tick. Conservative on purpose: it only touches sessions quiet long
  // enough that no activation can be in flight, and re-checks under a row lock
  // before writing. 'ready' is non-terminal, so a later stream re-activates it.
  async reconcileStuckSessions() {
    const QUIET_MS = 45 * 1000;
    let healed = false;
    let candidates;
    try {
      candidates = await Model.Session.findAll({
        where: { status: 'active' },
        attributes: ['id'],
      });
    } catch (error) {
      logger.error(`Reconciler failed to list active sessions: ${error?.message || error}`);
      return false;
    }

    for (const candidate of candidates) {
      try {
        const channels = await Model.Channel.findAll({
          where: { sessionId: candidate.id },
          attributes: ['streamStatus', 'transcriberId', 'updatedAt'],
        });
        const anyActive = channels.some(c => c.streamStatus === 'active');
        const anyOwner = channels.some(c => c.transcriberId !== null && c.transcriberId !== undefined);
        const lastTouch = channels.reduce(
          (max, c) => Math.max(max, c.updatedAt ? new Date(c.updatedAt).getTime() : 0), 0);
        // Heal only when provably idle: no active channel, no owning transcriber,
        // and quiet for longer than any activation handshake. lastTouch===0 (no
        // usable timestamp) means "don't know" -> skip, never heal blindly.
        if (anyActive || anyOwner || lastTouch === 0 || (Date.now() - lastTouch) < QUIET_MS) continue;

        await Model.sequelize.transaction(async (t) => {
          const locked = await Model.Session.findByPk(candidate.id, {
            lock: t.LOCK.UPDATE,
            transaction: t,
          });
          if (!locked || locked.status !== 'active') return;
          const activeCount = await Model.Channel.count({
            where: { sessionId: candidate.id, streamStatus: 'active' },
            transaction: t,
          });
          if (activeCount === 0) {
            locked.status = 'ready';
            await locked.save({ transaction: t });
            healed = true;
            const quietS = Math.round((Date.now() - lastTouch) / 1000);
            logger.warn(`Reconciler healed stuck-active session ${candidate.id} -> ready (0 active channels, quiet ${quietS}s)`);
          }
        });
      } catch (error) {
        logger.error(`Reconciler failed for session ${candidate.id}: ${error?.message || error}`);
      }
    }
    return healed;
  }

  // ###### BOT ROUTING (to the dedicated BotService) ######

  // Pick a BotService that supports the requested provider, preferring more
  // specialized replicas (fewest advertised capabilities), then the least
  // loaded. Load is primarily activeBots, with memory (rss) as a tiebreaker.
  // Replicas advertising no capabilities are excluded by the capability filter.
  // `providers` is a single provider (string) OR an ordered fallback list
  // (e.g. ["visio-native","visio"]): the first provider with an online,
  // capable replica wins, so a preferred provider falls back to the next.
  selectBotService(providers) {
    const match = this.selectBotServiceMatch(providers);
    return match ? match.botservice : null;
  }

  // Like selectBotService, but also returns WHICH capability the replica was
  // matched on. The fallback list may make us pick a replica advertising a
  // DIFFERENT capability than the requested one (e.g. "visio-native" falls back
  // to "visio"); startBot must then publish that MATCHED capability as botType,
  // otherwise the web BotService rejects the unknown original type and never
  // starts. Returns { botservice, capability } or null.
  selectBotServiceMatch(providers) {
    const list = Array.isArray(providers) ? providers : [providers];
    for (const provider of list) {
      const candidates = this.botservices.filter(bs =>
        bs.online && Array.isArray(bs.capabilities) && bs.capabilities.includes(provider));
      if (candidates.length === 0) continue;
      const minCaps = Math.min(...candidates.map(bs => bs.capabilities.length));
      const specialists = candidates.filter(bs => bs.capabilities.length === minCaps);
      const best = specialists.reduce((best, bs) =>
        (best === null || this._botLoadScore(bs) < this._botLoadScore(best)) ? bs : best, null);
      if (best) return { botservice: best, capability: provider };
    }
    return null;
  }

  // Composite load score for routing: activeBots dominates, rss is a sub-unit
  // tiebreaker so it only matters when bot counts are equal. Missing metrics
  // fall back to 0 (treated as idle).
  _botLoadScore(bs) {
    const activeBots = bs.activeBots || 0;
    const rssMb = (bs.rss || 0) / (1024 * 1024);
    return activeBots + Math.min(rssMb / 1e6, 0.999);
  }

  // Transcriber WS ingest URL a bot connects to. Any transcriber accepts any
  // session (sessions are broadcast on system/out/sessions/statuses), so we
  // target the transcriber service by name (load-balanced) rather than a
  // specific replica's hostname.
  // `sessionPrivateId` is the session's PRIVATE id: the only id the Transcriber
  // accepts on a stream (see Transcriber/components/StreamingServer/streamId.js).
  buildTranscriberWsUrl(sessionPrivateId, channelIndex) {
    const host = process.env.STREAMING_WS_BOT_HOST || 'transcriber';
    const port = process.env.STREAMING_WS_TCP_PORT || '8080';
    const endpoint = process.env.STREAMING_WS_ENDPOINT || 'transcriber-ws';
    const proto = (process.env.STREAMING_WS_SECURE && process.env.STREAMING_WS_SECURE !== 'false') ? 'wss' : 'ws';
    return `${proto}://${host}:${port}/${endpoint}/${sessionPrivateId},${channelIndex}`;
  }

  // Read the ordered provider fallback for `provider` from the environment.
  // K7: an env var name cannot contain '-' in a POSIX shell, a .env file or a
  // Helm `env:` list, so the raw `BOT_PROVIDER_FALLBACK_VISIO-NATIVE` a provider
  // named "visio-native" would need is unsettable — leaving the fallback dead and
  // the bot undispatched ("No BotService available") when the native replica is
  // offline. '-' is therefore normalised to '_' for the lookup. The raw (dashed)
  // name is still read as a second choice so a deployment that managed to export
  // it (docker `environment:` accepts it) keeps working.
  botProviderFallbackEnv(provider) {
    const upper = String(provider || '').toUpperCase();
    return process.env[`BOT_PROVIDER_FALLBACK_${upper.replace(/-/g, '_')}`]
      || process.env[`BOT_PROVIDER_FALLBACK_${upper}`];
  }

  // Drop every in-memory marker held for a bot id. Called wherever the Bot row
  // stops existing (stopBot, a dispatch onto a vanished row, the reap of a dead
  // replica's bots) so `nativeBots` / `reroutedBots` stay bounded — they are only
  // ever meaningful while the row lives.
  forgetBot(botId) {
    this.reroutedBots.delete(botId); // clear the one-retry re-route guard
    this.nativeBots.delete(botId);   // clear the native-dispatch marker
  }

  // Strip the Meet-minted native join token(s) from the session carried in a
  // startbot payload. Same shape as the Session-API read-path scrub: only
  // meta.native[<cap>].token and the meta.linto_native.token alias are removed,
  // every other meta key (room, state, livekitUrl…) is preserved. Returns a plain
  // copy; the Sequelize instance is left untouched. Tolerates a plain object
  // (tests) as well as a model instance.
  //
  // CONTRACT: returns a PLAIN object — NOT a Sequelize instance. The caller may
  // only read it / serialize it into the MQTT payload; `.update()`, `.save()`,
  // `.reload()`… are not available on the result.
  // @param   {object} session  Sequelize Session instance or plain object
  // @returns {object} scrubbed plain copy (the falsy input is returned as-is)
  scrubDispatchTokens(session) {
    if (!session) return session;
    const plain = typeof session.toJSON === 'function' ? session.toJSON() : { ...session };
    const meta = plain.meta;
    if (!meta || typeof meta !== 'object') return plain;
    const stripToken = (desc) => {
      if (!desc || typeof desc !== 'object' || !('token' in desc)) return desc;
      const { token, ...rest } = desc;
      return rest;
    };
    const scrubbed = { ...meta };
    if (meta.native && typeof meta.native === 'object') {
      // Shape-preserving, like the Session-API read-path scrub: `meta` is a
      // free-form JSON column, so `native` may be an ARRAY. Object.entries /
      // fromEntries would rewrite it into an object with numeric string keys and
      // change the payload the BotService receives; mapping it as an array keeps
      // the shape while still stripping every nested token.
      scrubbed.native = Array.isArray(meta.native)
        ? meta.native.map(stripToken)
        : Object.fromEntries(Object.entries(meta.native).map(([cap, desc]) => [cap, stripToken(desc)]));
    }
    if (meta.linto_native) scrubbed.linto_native = stripToken(meta.linto_native);
    plain.meta = scrubbed;
    return plain;
  }

  async startBot(botId, { forceDemote = false } = {}) {
    try {
      const botData = await this.getStartBotData(botId);
      // The bot row (or its channel/session) is gone: no dispatch will ever
      // happen for this id, so drop its in-memory markers instead of leaking
      // them until a stopBot that will never come.
      if (!botData) { this.forgetBot(botId); return; }
      // Optional ordered fallback per provider, e.g.
      // BOT_PROVIDER_FALLBACK_VISIO="visio-native,visio" → prefer the native agent,
      // fall back to the web bot. Defaults to the requested provider alone.
      // Guard a missing provider: `null.toUpperCase()` would throw and be
      // swallowed by startBot's catch, hiding the real cause behind a generic
      // "Cannot read properties of null". Keep the explicit no-provider path.
      const provider = botData.botType || '';
      const fallbacks = (this.botProviderFallbackEnv(provider) || provider)
        .split(',').map(s => s.trim()).filter(Boolean);
      // A truthy-but-empty env (e.g. "," or " , ") parses to [] here; the
      // `|| botData.botType` default above does NOT apply (the string was
      // truthy). Treat an empty-after-parse list the same as unset so a
      // misconfigured env never strips the primary provider and silently leaves
      // the bot undispatched.
      if (fallbacks.length === 0) fallbacks.push(botData.botType);
      // Capability gate (§2b): a GATED capability (default "visio-native", per
      // SESSION_GATED_CAPABILITIES) survives in the fallback list ONLY when the
      // session both DECLARES it (meta.native map, or the legacy meta.linto_native
      // alias for "visio-native") AND carries a usable join TOKEN. Otherwise it
      // demotes to its web sibling (strip the "-native" suffix) — never dropped,
      // never re-pushed — so Studio-UI / Teams / DINUM sessions (no native signal)
      // deterministically route to the web bot BEFORE any dispatch. `forceDemote`
      // (set by the native 'join-failed' re-route below) strips the native signal
      // unconditionally for that one retry.
      // K7c: the list can only ever ADD capabilities to the gate, never remove the
      // built-in "-native" one — see `isGated` below.
      const gated = (process.env.SESSION_GATED_CAPABILITIES || 'visio-native')
        .split(',').map(s => s.trim()).filter(Boolean);
      // FAIL CLOSED: any "-native" capability is gated whatever the list says. An
      // operator setting SESSION_GATED_CAPABILITIES to gate some OTHER capability
      // (or to the empty string) must not silently disable the token check — with
      // BOT_PROVIDER_FALLBACK_VISIO="visio-native,visio" that would send every
      // tokenless `visio` bot to the native replica first.
      const isGated = (c) => /-native$/.test(c) || gated.includes(c);
      const meta = (botData.session && botData.session.meta) || {};
      const declared = new Set(Object.keys(meta.native || {}));
      if (meta.linto_native) declared.add('visio-native');
      const hasToken = (c) => {
        const d = (meta.native && meta.native[c]) || (c === 'visio-native' ? meta.linto_native : null);
        return !!(d && d.token);
      };
      const effective = fallbacks
        .map(p => {
          // K7b: `forceDemote` is the join-failed FAIL-SAFE, so it must not depend
          // on the gate list being right — a SESSION_GATED_CAPABILITIES that no
          // longer lists this capability would otherwise turn the re-route into a
          // re-dispatch onto the very native replica that just failed. On a forced
          // demotion ANY "-native" capability is demoted unconditionally; on the
          // ordinary path a gated capability still survives when the session both
          // declares it and carries a token.
          const demote = forceDemote
            ? /-native$/.test(p)
            : (isGated(p) && !(declared.has(p) && hasToken(p)));
          return demote ? p.replace(/-native$/, '') : p; // demote to the web sibling
        })
        .filter((p, i, a) => a.indexOf(p) === i); // dedupe
      const match = this.selectBotServiceMatch(effective);
      if (!match) {
        logger.error(`No BotService available with capability '${effective.join(',')}' to start bot ${botId}.`);
        // Markers are deliberately kept: the Bot row still exists, so its stopBot
        // (or an unregisterBotService reap) will clear them — and dropping
        // reroutedBots here would re-arm the one-shot native->web re-route.
        return;
      }
      const botservice = match.botservice;
      // Publish the capability we actually matched on, not the originally
      // requested provider: when a fallback picks a replica advertising a
      // different capability (e.g. "visio-native" -> "visio"), the BotService
      // only recognises the matched type. For the primary path this is a no-op
      // (match.capability === botData.botType).
      botData.botType = match.capability;
      // Remember whether THIS dispatch went to a native (gated, "-native")
      // capability. recordBotError() consults this — never the reason string or
      // the session meta — to decide if a 'join-failed' warrants a native->web
      // re-route. A web dispatch (primary or a demoted re-route) clears the flag.
      const isNativeDispatch = match.capability.endsWith('-native');
      if (isNativeDispatch) this.nativeBots.add(botId);
      else this.nativeBots.delete(botId);
      // Least privilege: only a NATIVE dispatch needs the Meet-minted join token.
      // A web (Chromium) bot drives the meeting through its URL and has no use for
      // it, so strip it from the payload rather than broadcasting a per-room
      // credential to every replica that can serve the web capability. The session
      // object is replaced by a scrubbed plain copy — the underlying Sequelize
      // instance is never mutated (the payload is JSON-serialized either way, so
      // the web path stays byte-identical apart from the removed token).
      if (!isNativeDispatch) botData.session = this.scrubDispatchTokens(botData.session);
      this.botOwnership.set(`${botData.session.id}_${botData.channel.id}`, botservice.uniqueId);
      // Persist ownership so a stopbot can still be routed (and orphans reaped)
      // after a Scheduler restart, when the in-memory map is gone. The affected
      // count is the proof the row still exists: DELETE /bots (or a replica reap)
      // can destroy it during the awaits above, and dispatching then starts a bot
      // nothing can ever stop (no row -> no stopBot -> an orphan in the meeting).
      // Only an explicit 0 means "row gone": any other shape (a driver that does
      // not return [count], a stub) keeps the legacy dispatch.
      const ownershipWrite = await Model.Bot.update({ botservice: botservice.uniqueId }, { where: { id: botId } });
      if (Array.isArray(ownershipWrite) && ownershipWrite[0] === 0) {
        logger.warn(`Bot ${botId} vanished while being scheduled (row deleted); not dispatching to ${botservice.uniqueId}`);
        this.botOwnership.delete(`${botData.session.id}_${botData.channel.id}`);
        this.forgetBot(botId);
        return;
      }
      this.client.publish(`botservice/in/${botservice.uniqueId}/startbot`, botData, 2, false, true);
      // Routing a bot is a lifecycle milestone, so log at info level.
      logger.info(`Bot ${botId} scheduled on BotService ${botservice.uniqueId} (${botData.botType}) for session ${botData.session.id}, channel ${botData.channel.id}`);
    } catch (error) {
      logger.error(`Failed to start bot ${botId}: ${error.message}`);
      if (error.stack) logger.debug(error.stack);
    }
  }

  async getStartBotData(botId) {
    const bot = await Model.Bot.findByPk(botId);
    if (!bot) { logger.error(`Bot ${botId} not found`); return null; }

    // Load the session with ALL its channels (sorted by id) so the channel index
    // matches the Transcriber's stream validation (which sorts channels by id).
    const ownChannel = await Model.Channel.findByPk(bot.channelId);
    if (!ownChannel) { logger.error(`Channel ${bot.channelId} not found for bot ${botId}`); return null; }
    const session = ownChannel.sessionId ? await Model.Session.findByPk(ownChannel.sessionId, {
      include: [{ model: Model.Channel, as: 'channels', include: [Model.TranscriberProfile] }],
      order: [[{ model: Model.Channel, as: 'channels' }, 'id', 'ASC']]
    }) : null;
    if (!session) { logger.error(`Session for bot ${botId} (channel ${bot.channelId}) not found`); return null; }
    const channels = session.channels || [];
    const channelIndex = channels.findIndex(c => c.id === bot.channelId);
    if (channelIndex < 0) { logger.error(`Channel ${bot.channelId} not in session ${session.id} for bot ${botId}`); return null; }
    const channel = channels[channelIndex];
    // The Transcriber only accepts the session's PRIVATE id on a stream. The
    // column is NOT NULL after the migration; if it is somehow missing, say so
    // loudly and fall back to the public id, which the Transcriber will refuse
    // (visible in its logs) rather than silently dispatching nothing.
    let streamSessionId = session.privateId;
    if (!streamSessionId) {
      logger.error(`Session ${session.id} has no privateId (migration not applied?): the stream URL for bot ${botId} will be refused by the Transcriber`);
      streamSessionId = session.id;
    }

    return {
      session,
      channel,
      address: bot.url,
      botType: bot.provider,
      enableDisplaySub: bot.enableDisplaySub,
      subSource: bot.subSource,
      botId: bot.id,
      websocketUrl: this.buildTranscriberWsUrl(streamSessionId, channelIndex)
    };
  }

  async stopBot(botId, { endSession = false } = {}) {
    try {
      logger.debug(`Stopping bot ${botId}`);
      const bot = await Model.Bot.findByPk(botId, { include: Model.Channel });
      if (!bot) { logger.error(`Bot ${botId} not found`); return; }
      const channel = bot.channel;

      this.forgetBot(bot.id);
      await Model.Bot.destroy({ where: { id: bot.id } });

      if (!channel) {
        logger.warn(`Bot ${botId} had no channel; nothing to route`);
        return;
      }
      const key = `${channel.sessionId}_${channel.id}`;
      // Prefer the in-memory map; fall back to the persisted owner so a stop
      // survives a Scheduler restart that lost the map.
      const owner = this.botOwnership.get(key) || bot.botservice;
      this.botOwnership.delete(key);
      if (owner) {
        this.client.publish(`botservice/in/${owner}/stopbot`, { sessionId: channel.sessionId, channelId: channel.id }, 2, false, true);
      } else {
        logger.warn(`No BotService owner tracked for ${key}; stop not routed (bot may have already left)`);
      }
      // The bot left because the meeting emptied out: end the session so Studio
      // finalizes it exactly as a manual "stop recording" would. A plain bot
      // removal (DELETE /bots) or a never-admitted leave does NOT set this.
      if (endSession) {
        await this.endBotSession(channel.sessionId);
      }
    } catch (error) {
      logger.error(`Failed to stop bot ${botId}: ${error.message}`);
      if (error.stack) logger.debug(error.stack);
    }
  }

  // Terminate a bot-driven session the way autoEnd() terminates a scheduled one,
  // and emit the same terminal notification so studio-api stores the conversation
  // and deletes the session. This is the auto-leave counterpart of the manual
  // "stop recording" (which Studio drives directly). The notification waits for
  // the session's last captions (see endSessions). Idempotent: only the call that
  // moves the session to 'terminated' publishes, so a duplicate stopbot or a
  // manual stop that raced ahead leaves the session untouched.
  async endBotSession(sessionId) {
    if (!sessionId) return;
    // Before the UPDATE makes the 'pending' marker visible to the recovery.
    this._holdEnding([sessionId]);
    try {
      const [updatedCount] = await Model.Session.update(
        { status: 'terminated', endTime: new Date(), endedNotice: 'pending' },
        { where: { id: sessionId, status: { [Model.Op.ne]: 'terminated' } } }
      );
      if (updatedCount === 0) return; // already finalized, or gone
      logger.info(`Bot session ${sessionId} ended (meeting empty); publishing sessions/ended once its channels are drained`);
      await this.endSessions([sessionId]);
    } catch (err) {
      logger.error(`Failed to end bot session ${sessionId}: ${err?.message || err}`);
    } finally {
      this._releaseEnding([sessionId]);
    }
  }

  async stopSessionBots(sessionIds) {
    let bots = [];
    try {
      bots = await Model.Bot.findAll({
        attributes: ['id'],
        include: [{ model: Model.Channel, attributes: [], required: true, where: { sessionId: sessionIds } }]
      }) || [];
    } catch (err) {
      logger.error(`Failed to list the bots of ending session(s) ${sessionIds.join(', ')}: ${err?.message || err}`);
    }
    for (const bot of bots) {
      logger.info(`Stopping bot ${bot.id}: its session is ending`);
      await this.stopBot(bot.id);
    }
  }

  // ###### BOTSERVICE STATUS ######

  // A bot failed fatally on a BotService (page crash, join timeout, manifest
  // load failure, browser disconnect). Record the reason on the Bot row when the
  // error_reason column exists; always re-emit on system/out for consumers.
  async recordBotError(botId, reason) {
    if (!Number.isInteger(botId) || botId <= 0) return; // ignore missing/invalid bot ids (incl. 0)
    reason = reason || 'unknown';
    logger.warn(`Bot ${botId} failed fatally on BotService: ${reason}`);
    // Only attempt a persisted write when the column actually exists, so we don't
    // throw on installations without the migration.
    const hasErrorReasonColumn = !!(Model.Bot.rawAttributes && Model.Bot.rawAttributes.error_reason);
    if (hasErrorReasonColumn) {
      try {
        await Model.Bot.update({ error_reason: reason }, { where: { id: botId } });
      } catch (error) {
        logger.error(`Failed to record bot error for ${botId}: ${error.message}`);
      }
    }
    this.client.publish('system/out/bots/error', { botId, reason }, 1, false, true);
    // Native fail-safe (§2c). NOTE: 'join-failed' is NOT native-exclusive — the
    // web Chromium BotService emits the same reason when its own bot.init()
    // fails (BotService/components/BrokerClient/index.js:194). So the reason
    // string alone must NOT trigger a re-route, or every web-bot join failure
    // (Studio-UI, Teams, DINUM, a bad/unadmitted URL) would be re-dispatched
    // back to the web bot — regressing the byte-for-byte web path. We gate on
    // this.nativeBots: the bot must have ACTUALLY been dispatched on a native
    // capability. Only then re-dispatch ONCE to its web sibling (forceDemote
    // strips the native signal so the gate routes it to the web bot), guarded
    // against loops by reroutedBots. Neutralises a forged/expired meta.native, a
    // replica that died mid-join, or a token that expired at dispatch — degrading
    // to the web bot instead of failing terminally.
    if (reason === 'join-failed' && this.nativeBots.has(botId) && !this.reroutedBots.has(botId)) {
      this.reroutedBots.add(botId);
      logger.warn(`Native bot ${botId} join-failed; re-dispatching once to the web sibling`);
      await this.startBot(botId, { forceDemote: true });
    }
  }

  registerBotService(botservice) {
    const existing = this.botservices.find(b => b.uniqueId === botservice.uniqueId);
    if (existing) {
      existing.online = true;
      if (botservice.activeBots !== undefined) existing.activeBots = botservice.activeBots;
      if (botservice.capabilities !== undefined) existing.capabilities = botservice.capabilities;
      // Track reported memory/load so routing can weight by it.
      if (botservice.rss !== undefined) existing.rss = botservice.rss;
      if (botservice.heapUsed !== undefined) existing.heapUsed = botservice.heapUsed;
      if (botservice.metrics !== undefined) existing.metrics = botservice.metrics;
      return;
    }
    this.botservices.push({
      uniqueId: botservice.uniqueId,
      online: true,
      activeBots: botservice.activeBots || 0,
      capabilities: botservice.capabilities || [],
      rss: botservice.rss || 0,
      heapUsed: botservice.heapUsed || 0,
      metrics: botservice.metrics || null
    });
    logger.debug(`BotService ${botservice.uniqueId} UP (capabilities: ${(botservice.capabilities || []).join(', ')})`);
  }

  async unregisterBotService(botservice) {
    this.botservices = this.botservices.filter(b => b.uniqueId !== botservice.uniqueId);
    for (const [key, owner] of this.botOwnership) {
      if (owner === botservice.uniqueId) this.botOwnership.delete(key);
    }
    // The replica is gone: its bots died with it. Reap their now-orphaned rows so
    // they don't linger (the channels deactivate via the Transcriber WS close).
    // List the ids FIRST: reaping the rows removes the only thing that would ever
    // trigger a stopBot for them, so without this their nativeBots/reroutedBots
    // markers would live for the lifetime of the process.
    try {
      let orphans = [];
      try {
        orphans = await Model.Bot.findAll({
          where: { botservice: botservice.uniqueId },
          attributes: ['id'],
        }) || [];
      } catch (error) {
        logger.error(`Error listing bots of ${botservice.uniqueId} before reap: ${error.message}`);
      }
      for (const orphan of orphans) this.forgetBot(orphan.id);
      const reaped = await Model.Bot.destroy({ where: { botservice: botservice.uniqueId } });
      if (reaped) logger.debug(`BotService ${botservice.uniqueId} DOWN — reaped ${reaped} orphaned bot row(s)`);
      else logger.debug(`BotService ${botservice.uniqueId} DOWN`);
    } catch (error) {
      logger.error(`Error reaping bots for ${botservice.uniqueId}: ${error.message}`);
    }
  }

  // Append a persistence task to the channel's serialized chain. The
  // .catch(() => {}) guards keep one failed write from breaking the chain (the
  // task fns log their own errors). The map entry is pruned once the chain
  // settles and is still the tail, so the map stays bounded.
  chainChannelPersist(sessionId, channelId, fn) {
    const key = `${sessionId}_${channelId}`;
    const next = (this.channelPersistChains.get(key) || Promise.resolve())
      .catch(() => {})
      .then(fn)
      .catch(() => {});
    this.channelPersistChains.set(key, next);
    next.then(() => {
      if (this.channelPersistChains.get(key) === next) {
        this.channelPersistChains.delete(key);
      }
    });
    return next;
  }

  // ###### TRANSCRIPTION ######

  async saveTranscription(transcription, sessionId, channelId) {
    try {
      const captionData = {
        channelId: channelId,
        segmentId: transcription.segmentId,
        start: transcription.start,
        end: transcription.end,
        text: transcription.text,
        astart: transcription.astart,
        aend: transcription.aend,
        lang: transcription.lang,
        locutor: transcription.locutor,
      };
      if (transcription.segmentId !== undefined) {
        await Model.sequelize.transaction(async (transaction) => {
          await Model.Caption.create(captionData, { transaction });
          await Model.Channel.update(
            { lastSegmentId: Model.sequelize.literal(
                `GREATEST(COALESCE("lastSegmentId", 0), ${parseInt(transcription.segmentId, 10) || 0})`
              )
            },
            { where: { sessionId, id: channelId }, transaction }
          );
        });
      } else {
        await Model.Caption.create(captionData);
      }
    } catch (err) {
      if (isChannelGone(err)) {
        const caption = transcription.segmentId !== undefined
          ? `final caption (segment ${transcription.segmentId})`
          : 'end-of-stream marker';
        logger.warn(`[TRANSCRIPTION_SAVE_ERROR]: ${caption} dropped: channel ${channelId} of session ${sessionId} no longer exists (session deleted before the caption could be stored)`);
        return;
      }
      logger.error(`[TRANSCRIPTION_SAVE_ERROR]: ${err.message}`, JSON.stringify(transcription));
    }
  }

  // ###### TRANSLATIONS ######

  async saveTranslation(translation, sessionId, channelId) {
    try {
      await Model.TranslatedCaption.create({
        channelId: channelId,
        segmentId: translation.segmentId,
        targetLang: translation.targetLang,
        text: translation.text,
      });
    } catch (err) {
      if (isChannelGone(err)) {
        logger.warn(`[TRANSLATION_SAVE_ERROR]: ${translation.targetLang} translation of segment ${translation.segmentId} dropped: channel ${channelId} of session ${sessionId} no longer exists (session deleted before the translation could be stored)`);
        return;
      }
      logger.error(`[TRANSLATION_SAVE_ERROR]: ${err.message}`, JSON.stringify(translation));
    }
  }

  // ###### SYSTEM STATUS ######

  // A transcriber has connected.
  async registerTranscriber(transcriber) {
    // A transcriber announces itself again each time the Scheduler (re)connects.
    this.transcribers = this.transcribers.filter(t => t.uniqueId !== transcriber.uniqueId);
    this.transcribers.push(transcriber);
    // new transcriber registered, publish the current list of sessions to broker
    logger.debug(`Transcriber ${transcriber.uniqueId} UP`);
    await this.publishSessions();
    logger.debug(`Transcriber replicas: ${this.transcribers.length}`);
  }

  // A transcriber goes offline. Cleanup channels associated with the transcriber. If a session has no active channels, set it to ready.
  async unregisterTranscriber(transcriber) {
    this.transcribers = this.transcribers.filter(t => t.uniqueId !== transcriber.uniqueId);
    try {
      // Update channels associated with the transcriber to set streamStatus to 'inactive'
      await Model.Channel.update(
        { streamStatus: 'inactive', transcriberId: null },
        { where: { transcriberId: transcriber.uniqueId } }
      );
      // Sessions unknown here: wake every waitSessionDrained() for a recount
      // (the captions still in flight on that transcriber died with it).
      this.emit('channel-inactive');

      // Fetch sessions that had channels associated with the transcriber
      const affectedSessions = await Model.Session.findAll({
        include: [{
          model: Model.Channel,
          where: { transcriberId: transcriber.uniqueId },
          required: false
        }]
      });

      // Check each session for active channels and update status if necessary.
      // Same cross-channel race as updateSession: a concurrent updateSession for
      // a sibling channel could make a plain count-then-save miss the deactivation.
      // Lock the session row, recount under the lock, then decide — so the count
      // reflects committed sibling writes.
      for (const session of affectedSessions) {
        await Model.sequelize.transaction(async (t) => {
          const locked = await Model.Session.findByPk(session.id, {
            lock: t.LOCK.UPDATE,
            transaction: t,
          });
          if (!locked || locked.status === 'terminated') return; // 'terminated' is sticky
          const activeChannelsCount = await Model.Channel.count({
            where: { sessionId: locked.id, streamStatus: 'active' },
            transaction: t,
          });
          if (activeChannelsCount === 0 && (locked.status === 'active' || locked.status === 'paused')) {
            if (locked.status === 'paused') {
              logger.warn(`Paused session ${locked.id} downgraded to 'ready': transcriber ${transcriber.uniqueId} disconnected`);
              // pausedAt only has meaning while status='paused'; clear it on
              // downgrade so REST consumers don't see the ambiguous combination
              // (status='ready', pausedAt=<date>).
              locked.pausedAt = null;
            }
            locked.status = 'ready';
            await locked.save({ transaction: t });
          }
        });
      }

      logger.debug(`Transcriber ${transcriber.uniqueId} DOWN`);
      this.publishSessions();
    } catch (error) {
      logger.error(`Error updating channels for transcriber ${transcriber.uniqueId}:`, error);
    }
  }

  // ###### TRANSLATOR STATUS ######

  async registerTranslator(translator) {
    if (!isValidTranslatorStatus(translator)) {
      logger.warn(`Ignoring malformed translator status: ${JSON.stringify(translator)}`);
      return;
    }
    await Model.Translator.upsert({
      name: translator.name,
      type: translator.type || translator.name,
      languages: translator.languages,
      capacity: translator.capacity ?? null,
      online: true
    });
    logger.debug(`Translator ${translator.name} registered (${translator.languages.length} languages)`);
  }

  async unregisterTranslator(translator) {
    if (!isValidTranslatorStatus(translator)) {
      logger.warn(`Ignoring malformed translator status: ${JSON.stringify(translator)}`);
      return;
    }
    await Model.Translator.update(
      { online: false },
      { where: { name: translator.name } }
    );
    logger.debug(`Translator ${translator.name} offline`);
  }

  // `backend`: the backend a running stream re-announces itself on (see
  // assignRouting), taken back with no capacity check.
  async updateSession(transcriberId, sessionId, channelId, newStreamStatus, backend) {
    logger.debug(`Updating session activity: ${sessionId} --> channel id: ${channelId} streamStatus ${newStreamStatus}`);
    await this.resynchronizing;
    const transaction = await Model.sequelize.transaction();

    try {
      // Pessimistic row lock on the session, taken BEFORE the channel write.
      // Sibling-channel updateSession transactions of the SAME session serialize
      // on this single row, so each one runs its active-channel COUNT(*) below
      // only after the previous sibling has committed its 'inactive' write. Under
      // READ COMMITTED (the model sets no isolationLevel) the COUNT then sees the
      // committed sibling statuses, so the LAST deactivation observes count=0 and
      // flips the session to 'ready'. Without it, all siblings' COUNT run on
      // pre-commit snapshots, none sees 0, and the session stays 'active' forever.
      const lockedSession = await Model.Session.findByPk(sessionId, {
        lock: transaction.LOCK.UPDATE, // SELECT ... FOR UPDATE
        transaction,
      });
      if (!lockedSession) {
        // Session deleted in the meantime: nothing to recompute.
        await transaction.commit();
        return;
      }

      let newTranscriberId = null;
      if (newStreamStatus === 'active') {
        newTranscriberId = transcriberId;
      }

      const whereClause = { id: channelId };
      // Only deactivate if the requesting transcriber still owns this channel.
      // Prevents a stale deactivation from a former transcriber from overriding
      // a new activation by a different transcriber (race condition on reconnection).
      if (newStreamStatus === 'inactive') {
        whereClause.transcriberId = transcriberId;
      }

      const channelValues = { streamStatus: newStreamStatus, transcriberId: newTranscriberId };
      if (newStreamStatus === 'active') {
        // A replayed 'active' of the stream already running keeps its backend.
        channelValues.backend = typeof backend === 'string' ? backend : Model.sequelize.literal(
          `CASE WHEN "streamStatus" = 'active' AND "transcriberId" = ${Model.sequelize.escape(transcriberId)} THEN "backend" ELSE NULL END`
        );
      }
      await Model.Channel.update(channelValues, { where: whereClause, transaction });

      const escapedSessionId = Model.sequelize.escape(sessionId);

      // Subquery to detect hasActiveStream
      await Model.Session.update(
        {
          status: Model.sequelize.literal(`
            CASE
              WHEN "status" = 'paused' THEN "status"
              WHEN "status" = 'terminated' THEN "status"
              WHEN (SELECT COUNT(*)
                    FROM "channels"
                    WHERE "sessionId" = ${escapedSessionId}
                      AND "streamStatus" = 'active') > 0
                THEN 'active'::enum_sessions_status
              ELSE 'ready'::enum_sessions_status
            END
          `),
          startTime: Model.sequelize.literal(`
            CASE
              WHEN (SELECT COUNT(*)
                    FROM "channels"
                    WHERE "sessionId" = ${escapedSessionId}
                      AND "streamStatus" = 'active') > 0
                AND "startTime" IS NULL
                THEN NOW()
              ELSE "startTime"
            END
          `)
        },
        { where: { id: sessionId }, transaction }
      );

      await transaction.commit();
      if (newStreamStatus === 'inactive') {
        // Same persistence chain: the channel's captions are committed already.
        this.emit('channel-inactive', sessionId, channelId);
      }
      await this.publishSessions();
    } catch (error) {
      await transaction.rollback();
      logger.error(`Error updating session ${sessionId}:`, error);
    }
  }

  // A Transcriber asks which backend of the channel's profile its stream goes
  // to. Decisions are taken one at a time: two streams asking for the last
  // place are served one after the other. A backend's load is the number of
  // active channels holding its name, whatever their profile. The reply is
  // `backend` (an entry, or null: wait and ask again) or `direct` (the profile
  // has no backends: use its root config), with the request's `token`. A
  // request from a Transcriber that no longer runs the channel's stream gets no
  // reply. `exclude`: backends that failed to start for this stream, never
  // given back to it and skipped for every stream during BACKEND_SKIP_MS.
  // `translations`: the channel's, with the translator chosen for each
  // external entry (see _assignTranslators).
  async assignRouting(transcriberId, sessionId, channelId, token, exclude) {
    await this.resynchronizing;
    const decision = this.routingDecisions.catch(() => {}).then(() => this._assignRouting(transcriberId, sessionId, channelId, token, exclude));
    this.routingDecisions = decision;
    return decision.catch(err => logger.error(`Routing of session ${sessionId}, channel ${channelId} failed: ${err?.message || err}`));
  }

  async _assignRouting(transcriberId, sessionId, channelId, token, exclude) {
    const owned = { id: channelId, sessionId, streamStatus: 'active', transcriberId };
    const channel = await Model.Channel.findOne({
      where: owned,
      attributes: ['id', 'backend', 'translations'],
      include: [{ model: Model.TranscriberProfile, attributes: ['config'], as: 'transcriberProfile' }]
    });
    if (!channel) return;
    const backends = channel.transcriberProfile?.config?.backends;
    const reply = { sessionId, channelId, token };
    const values = {};
    const translations = await this._assignTranslators(channel, sessionId);
    if (translations) {
      reply.translations = translations;
      if (JSON.stringify(translations) !== JSON.stringify(channel.translations)) values.translations = translations;
    }
    if (!Array.isArray(backends) || backends.length === 0) {
      reply.direct = true;
    } else {
      const excluded = Array.isArray(exclude) ? exclude : [];
      const now = Date.now();
      // The stream sends its exclusions with every request: only the one that
      // gives back the backend it holds reports a new failure.
      const failed = excluded.includes(channel.backend);
      if (failed) {
        logger.warn(`Backend ${channel.backend} failed to start for session ${sessionId}, channel ${channelId}: skipped for ${BACKEND_SKIP_MS / 1000} s`);
        this.skippedBackends.set(channel.backend, now + BACKEND_SKIP_MS);
      }
      const held = failed ? undefined : backends.find(b => b.name === channel.backend);
      let entry = held;
      if (!entry && now - this.resynchronizedAt >= ROUTING_GRACE_MS) {
        const candidates = backends.filter(b => !excluded.includes(b.name) && !(this.skippedBackends.get(b.name) > now));
        entry = candidates.length ? await this._firstFreeBackend(candidates) : undefined;
      }
      const name = entry ? entry.name : null;
      if (!held && name !== channel.backend) values.backend = name;
      reply.backend = entry ? (({ capacity, ...rest }) => rest)(entry) : null;
    }
    if (Object.keys(values).length) {
      const [updated] = await Model.Channel.update(values, { where: owned });
      if (updated !== 1) return;
    }
    this.client.publish(`transcriber/in/${transcriberId}/routing`, reply, 1, false, true);
  }

  // Each external translation of the channel goes to the least loaded online
  // instance of its service that covers its language: the pinned service of
  // the profile, else the type of the instance stored, else any translator.
  // The instance stored is kept unless another one is less loaded. Returns
  // null when the channel has no external translation.
  async _assignTranslators(channel, sessionId) {
    const translations = channel.translations;
    if (!Array.isArray(translations) || !translations.some(t => t && t.mode === 'external')) return null;
    const pin = channel.transcriberProfile?.config?.externalTranslator;
    const translators = await Model.Translator.findAll({ order: [['name', 'ASC']] });
    const load = await this._translatorLoad(sessionId, channel.id);
    return translations.map(entry => {
      if (!entry || entry.mode !== 'external') return entry;
      const current = translators.find(t => t.name === entry.translator);
      const typeOf = t => t.type || t.name;
      const group = pin ? translators.filter(t => t.name === pin || typeOf(t) === pin)
        : current ? translators.filter(t => typeOf(t) === typeOf(current)) : translators;
      const target = String(entry.target).toLowerCase();
      const candidates = group.filter(t => t.online && (t.languages || []).some(l => String(l).toLowerCase() === target));
      if (!candidates.length) return entry;
      const byRatio = candidates.every(t => t.capacity);
      const score = t => (load.get(t.name) || 0) / (byRatio ? t.capacity : 1);
      const best = candidates.reduce((a, b) => score(b) < score(a) ? b : a);
      const kept = candidates.find(t => t.name === entry.translator);
      const chosen = kept && score(kept) <= score(best) ? kept : best;
      load.set(chosen.name, (load.get(chosen.name) || 0) + 1);
      return chosen.name === entry.translator ? entry : { ...entry, translator: chosen.name };
    });
  }

  // Number of external translations stamped with each instance on the active
  // channels, the requesting one excepted.
  async _translatorLoad(sessionId, channelId) {
    const rows = await Model.sequelize.query(
      `SELECT t->>'translator' AS name, COUNT(*) AS load
         FROM channels c,
              jsonb_array_elements(CASE WHEN jsonb_typeof(c.translations) = 'array' THEN c.translations ELSE '[]'::jsonb END) t
        WHERE c."streamStatus" = 'active' AND NOT (c.id = :channelId AND c."sessionId" = :sessionId)
          AND t->>'mode' = 'external'
        GROUP BY 1`,
      { replacements: { sessionId, channelId }, type: Model.Sequelize.QueryTypes.SELECT }
    );
    return new Map(rows.map(r => [r.name, Number(r.load)]));
  }

  async _firstFreeBackend(backends) {
    const counts = await Model.Channel.count({
      where: { streamStatus: 'active', backend: { [Model.Op.in]: backends.map(b => b.name) } },
      group: ['backend']
    });
    const load = new Map(counts.map(c => [c.backend, Number(c.count)]));
    return backends.find(b => b.capacity == null || (load.get(b.name) || 0) < b.capacity);
  }

  async resetSessions() {
    await Model.Channel.update(
      { streamStatus: 'inactive' },
      {
        where: { streamStatus: 'active' },
        include: [{
          model: Model.Session,
          as: 'session',
          where: { status: 'active' }
        }]
      }
    );
    // Note: paused sessions intentionally preserved across scheduler restart
    await Model.Session.update(
      { status: 'ready' },
      {
        where: { status: 'active' }
      }
    );
  }

  // Snapshots are read and published one at a time, in call order: one read
  // before a change can never be published (and retained) after one read
  // since.
  publishSessions() {
    const publication = this.sessionsPublication.catch(() => {}).then(() => this._publishSessions());
    this.sessionsPublication = publication;
    return publication;
  }

  async _publishSessions() {
    const sessions = await Model.Session.findAll({
      attributes: ['id', 'privateId', 'status', 'scheduleOn', 'endOn', 'autoStart', 'autoEnd', 'name', 'organizationId', 'visibility'],
      where: { status: ['active', 'ready', 'paused'] },
      include: [
        {
          model: Model.Channel,
          as: 'channels',
          attributes: ['id', 'translations', 'streamEndpoints', 'streamStatus', 'diarization', 'keepAudio', 'compressAudio', 'enableLiveTranscripts', 'lastSegmentId'],
          include: [{
            model: Model.TranscriberProfile,
            attributes: ['config'],
            as: 'transcriberProfile' // Use the correct alias as defined in your association
          }]
        }
      ],
      order: [[Model.Channel, 'id', 'ASC']]
    });
    logger.debug('Publishing all ACTIVE, READY and PAUSED sessions on broker: ', sessions.length);
    // Publish the sessions to the broker
    this.client.publish('system/out/sessions/statuses', sessions, 1, true, true);
  }

}

module.exports = app => new BrokerClient(app);
module.exports.ENDED_NOTICE_CLAIM_LENGTH = ENDED_NOTICE_CLAIM_LENGTH;
