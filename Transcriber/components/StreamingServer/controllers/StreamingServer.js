const logger = require('../../../logger');

//Handle (well... local) events from the streaming server
// this is bind to the streaming server singleton component
module.exports = function () {

  this.on('session-start', (session, channel) => {
    this.app.components['BrokerClient'].activateSession(session, channel);
  })

  this.on('routing-request', (session, channel, token, exclude) => {
    this.app.components['BrokerClient'].requestRouting(session, channel, token, exclude);
  })

  this.on('session-stop', (session, channelId) => {
    this.app.components['BrokerClient'].deactivate(session, channelId);
  })

  this.app.components['BrokerClient'].on('routing', (reply) => {
    this.setRouting(reply);
  })

  this.app.components['BrokerClient'].on('reannounce', () => {
    for (const asr of this.routedStreams()) {
      this.app.components['BrokerClient'].activateSession(asr.session, asr.channel, asr.backend);
    }
  })

  this.app.components['BrokerClient'].on('session-paused', (session) => {
    this.pauseSession(session.id).catch(e =>
      logger.error(`pauseSession failed: ${e.message}`)
    );
  })

  this.app.components['BrokerClient'].on('session-resumed', (session) => {
    this.resumeSession(session.id).catch(e =>
      logger.error(`resumeSession failed: ${e.message}`)
    );
  })

  this.app.components['BrokerClient'].on('session-cleared', (payload) => {
    this.clearSession(payload.id, payload.channelIds || []);
  })
}
