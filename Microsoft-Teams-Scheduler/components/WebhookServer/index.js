const { Component, MqttClient, Model, logger } = require('live-srt-lib');
const { getPlatformConfig, getCalendarCredentials } = require('live-srt-lib');
const express = require('express');
require('dotenv/config');
require('isomorphic-fetch');
const { Client } = require('@microsoft/microsoft-graph-client');
const { ClientSecretCredential } = require('@azure/identity');
const { TokenCredentialAuthenticationProvider } = require('@microsoft/microsoft-graph-client/authProviders/azureTokenCredentials');
const { createLinTOClient } = require('../../utils/lintoSdk');

class WebhookServer extends Component {
  constructor(app) {
    super(app);
    this.id = this.constructor.name;

    // Graph client pool: integrationConfigId -> Graph Client
    this.graphClients = new Map();

    this.client = new MqttClient({
      uniqueId: 'teams-scheduler',
      pub: 'teams-scheduler',
      subs: ['msteams-scheduler/in/#', 'integration-config/updated/+']
    });
    this.client.on('ready', () => this.client.publishStatus());
    this.client.on('message', (topic, message) => this.handleMqttMessage(topic, message));

    this.subscriptions = new Map();

    this.express = express();
    this.express.use(express.json({ limit: '1mb' }));
    this.express.set('trust proxy', true);

    require('./routes/router.js')(this);

    const port = process.env.MSTEAMS_SCHEDULER_PORT || 8080;
    this.httpServer = this.express.listen(port, async () => {
      logger.info(`Teams webhook listening on :${port}`);
      try {
        const subs = await Model.CalendarSubscription.findAll({ where: { status: 'active' } });
        for (const sub of subs) {
          try {
            const graphClient = await this.getGraphClientForSubscription(sub);
            if (!graphClient) {
              await Model.CalendarSubscription.update({ status: 'error' }, { where: { id: sub.id } });
              logger.error(`No Graph client available for subscription ${sub.id} (org: ${sub.organizationId})`);
              continue;
            }
            const graphSub = await this.createGraphSubscription(sub.graphUserId, graphClient);
            await Model.CalendarSubscription.update(
              { graphSubscriptionId: graphSub.id, graphSubscriptionExpiry: graphSub.expirationDateTime, status: 'active' },
              { where: { id: sub.id } }
            );
            this.subscriptions.set(sub.id, { ...sub.toJSON(), graphSubscriptionId: graphSub.id });
            logger.info(`Graph subscription restored for user ${sub.graphUserId}: ${graphSub.id}`);
          } catch (err) {
            await Model.CalendarSubscription.update({ status: 'error' }, { where: { id: sub.id } });
            logger.error(`Failed to restore subscription for ${sub.graphUserId}: ${err.message}`);
          }
        }
      } catch (err) {
        logger.error('Failed to initialize subscriptions:', err.message);
      }
    });

    this.express.use((req, res, next) => {
      res.status(404);
      res.end();
    });
    this.express.use((err, req, res, next) => {
      res.status(err.status || 500);
      res.json({ error: err.message });
    });

    setInterval(() => this.renewSubscriptions(), 12 * 60 * 60 * 1000);
    return this.init();
  }

  _createGraphClient(tenantId, clientId, clientSecret) {
    const credential = new ClientSecretCredential(tenantId, clientId, clientSecret);
    const authProvider = new TokenCredentialAuthenticationProvider(credential, {
      scopes: ['https://graph.microsoft.com/.default']
    });
    return Client.initWithMiddleware({ authProvider });
  }

  async getGraphClient(integrationConfigId) {
    if (this.graphClients.has(integrationConfigId)) {
      return this.graphClients.get(integrationConfigId);
    }

    try {
      const config = await Model.IntegrationConfig.findByPk(integrationConfigId);
      if (!config || !config.config) {
        logger.warn(`No integration config found for ${integrationConfigId}`);
        return null;
      }

      const creds = getCalendarCredentials(config);
      if (!creds || !creds.tenantId || !creds.clientId || !creds.clientSecret) {
        logger.warn(`Incomplete calendar credentials for config ${integrationConfigId}`);
        return null;
      }
      const { tenantId, clientId, clientSecret } = creds;

      const graphClient = this._createGraphClient(tenantId, clientId, clientSecret);
      this.graphClients.set(integrationConfigId, graphClient);
      return graphClient;
    } catch (err) {
      logger.error(`Failed to create Graph client for config ${integrationConfigId}: ${err.message}`);
      return null;
    }
  }

  async getGraphClientForSubscription(subscription) {
    try {
      const config = await getPlatformConfig('teams');
      if (config) {
        return this.getGraphClient(config.id);
      }
    } catch (err) {
      logger.warn(`Failed to resolve platform integration config: ${err.message}`);
    }
    return null;
  }

  invalidateGraphClient(integrationConfigId) {
    if (this.graphClients.has(integrationConfigId)) {
      this.graphClients.delete(integrationConfigId);
      logger.debug(`Invalidated Graph client cache for config ${integrationConfigId}`);
    }
  }

  async createGraphSubscription(graphUserId, graphClient) {
    if (!graphClient) throw new Error('No Graph client available');
    const expires = new Date(Date.now() + 1000 * 60 * 60 * 24).toISOString();
    return graphClient.api('/subscriptions').post({
      changeType: 'created,updated,deleted',
      notificationUrl: `${process.env.MSTEAMS_SCHEDULER_PUBLIC_BASE}/notifications`,
      resource: `/users/${graphUserId}/events`,
      expirationDateTime: expires,
      clientState: 'linagora-webhook'
    });
  }

  async deleteGraphSubscription(graphSubscriptionId, graphClient) {
    if (!graphClient) {
      logger.warn(`No Graph client available to delete subscription ${graphSubscriptionId}`);
      return;
    }
    try {
      await graphClient.api(`/subscriptions/${graphSubscriptionId}`).delete();
    } catch (err) {
      logger.warn(`Failed to delete Graph subscription ${graphSubscriptionId}: ${err.message}`);
    }
  }

  async handleMqttMessage(topic, message) {
    // Handle integration config cache invalidation
    if (topic.startsWith('integration-config/updated/')) {
      const configId = topic.split('/')[2];
      this.invalidateGraphClient(configId);
      return;
    }

    const data = JSON.parse(message.toString());
    if (topic === 'msteams-scheduler/in/subscription/create') {
      await this.handleCreateSubscription(data);
    } else if (topic === 'msteams-scheduler/in/subscription/delete') {
      await this.handleDeleteSubscription(data);
    } else if (topic === 'msteams-scheduler/in/session/ready') {
      await this.handleSessionReady(data.sessionId);
    }
  }

  async handleCreateSubscription({ subscriptionId, graphUserId, graphUserDisplayName, graphUserEmail,
    studioToken, organizationId, transcriberProfileId, translations, diarization, keepAudio, enableDisplaySub }) {
    try {
      const sub = { organizationId };
      const graphClient = await this.getGraphClientForSubscription(sub);
      if (!graphClient) throw new Error('No Graph client available');

      const graphSub = await this.createGraphSubscription(graphUserId, graphClient);
      await Model.CalendarSubscription.update(
        { graphSubscriptionId: graphSub.id, graphSubscriptionExpiry: graphSub.expirationDateTime, status: 'active' },
        { where: { id: subscriptionId } }
      );
      this.subscriptions.set(subscriptionId, {
        id: subscriptionId, graphUserId, graphUserDisplayName, graphUserEmail,
        graphSubscriptionId: graphSub.id, studioToken, organizationId, transcriberProfileId,
        translations, diarization, keepAudio, enableDisplaySub
      });
      logger.info(`Calendar subscription created: ${subscriptionId} for user ${graphUserId}`);

      await this.fetchExistingEvents(subscriptionId, graphUserId);
    } catch (err) {
      await Model.CalendarSubscription.update({ status: 'error' }, { where: { id: subscriptionId } });
      logger.error(`Failed to create Graph subscription for ${graphUserId}: ${err.message}`);
    }
  }

  async fetchExistingEvents(subscriptionId, graphUserId) {
    try {
      const subscription = this.subscriptions.get(subscriptionId);
      const graphClient = subscription ? await this.getGraphClientForSubscription(subscription) : null;
      if (!graphClient) {
        logger.error(`No Graph client available to fetch events for subscription ${subscriptionId}`);
        return;
      }

      const now = new Date().toISOString();
      const events = await graphClient
        .api(`/users/${graphUserId}/events`)
        .filter(`start/dateTime ge '${now}'`)
        .select('id,subject,start,end,onlineMeeting,isOnlineMeeting')
        .top(50)
        .get();

      let count = 0;
      for (const ev of events.value ?? []) {
        const joinUrl = ev.onlineMeeting?.joinUrl || null;
        const eventId = ev.id;

        const existingSession = await this.findSessionByTeamsEventId(eventId);

        if (existingSession) {
          const updatedMeta = { ...existingSession.meta, meetingJoinUrl: joinUrl };
          await existingSession.update({
            name: ev.subject || existingSession.name,
            scheduleOn: ev.start.dateTime,
            endOn: ev.end.dateTime,
            meta: updatedMeta
          });
          logger.debug(`Updated existing session ${existingSession.id} for event ${eventId}`);
        } else {
          const session = await this.createTeamsSession(subscription, {
            eventId, joinUrl, subject: ev.subject,
            startDateTime: ev.start.dateTime, endDateTime: ev.end.dateTime
          });
          logger.info(`Session ${session.id} created for existing event "${ev.subject}"`);
        }
        count++;
      }

      logger.info(`Processed ${count} existing events for user ${graphUserId}`);
    } catch (err) {
      logger.error(`Failed to fetch existing events for user ${graphUserId}: ${err.message}`);
    }
  }

  async createTeamsSession(subscription, { eventId, joinUrl, subject, startDateTime, endDateTime }) {
    const client = await createLinTOClient(subscription.studioToken);

    const channelConfig = {
      transcriberProfileId: subscription.transcriberProfileId,
      diarization: subscription.diarization,
      enableLiveTranscripts: true,
      keepAudio: subscription.keepAudio
    };
    if (Array.isArray(subscription.translations) && subscription.translations.length > 0) {
      channelConfig.translations = subscription.translations;
    }

    return client.createSession({
      channels: [channelConfig],
      name: subject || 'Teams meeting',
      scheduleOn: startDateTime,
      endOn: endDateTime,
      autoStart: true,
      autoEnd: true,
      visibility: 'organization',
      meta: {
        source: 'teams',
        teamsEventId: eventId,
        meetingJoinUrl: joinUrl,
        graphUserId: subscription.graphUserId,
        graphUserDisplayName: subscription.graphUserDisplayName,
        graphUserEmail: subscription.graphUserEmail,
        calendarSubscriptionId: subscription.id
      }
    });
  }

  async findSessionByTeamsEventId(eventId) {
    return Model.Session.findOne({
      where: Model.sequelize.literal(`meta->>'teamsEventId' = ${Model.sequelize.escape(eventId)}`)
    });
  }

  async handleDeleteSubscription({ subscriptionId, graphSubscriptionId }) {
    if (graphSubscriptionId) {
      const sub = this.subscriptions.get(subscriptionId);
      const graphClient = sub ? await this.getGraphClientForSubscription(sub) : null;
      await this.deleteGraphSubscription(graphSubscriptionId, graphClient);
    }
    this.subscriptions.delete(subscriptionId);
    logger.info(`Calendar subscription deleted: ${subscriptionId}`);
  }

  async renewSubscriptions() {
    for (const [subId, sub] of this.subscriptions) {
      if (!sub.graphSubscriptionId) continue;
      try {
        const graphClient = await this.getGraphClientForSubscription(sub);
        if (!graphClient) {
          logger.warn(`No Graph client available to renew subscription ${sub.graphSubscriptionId}`);
          continue;
        }
        const expires = new Date(Date.now() + 1000 * 60 * 60 * 24).toISOString();
        await graphClient.api(`/subscriptions/${sub.graphSubscriptionId}`).patch({
          expirationDateTime: expires
        });
        await Model.CalendarSubscription.update(
          { graphSubscriptionExpiry: expires },
          { where: { id: subId } }
        );
        logger.debug(`Renewed Graph subscription ${sub.graphSubscriptionId}`);
      } catch (err) {
        logger.error(`Failed to renew subscription ${sub.graphSubscriptionId}: ${err.message}`);
        try {
          const graphClient = await this.getGraphClientForSubscription(sub);
          if (!graphClient) continue;
          const graphSub = await this.createGraphSubscription(sub.graphUserId, graphClient);
          sub.graphSubscriptionId = graphSub.id;
          await Model.CalendarSubscription.update(
            { graphSubscriptionId: graphSub.id, graphSubscriptionExpiry: graphSub.expirationDateTime },
            { where: { id: subId } }
          );
        } catch (retryErr) {
          await Model.CalendarSubscription.update({ status: 'error' }, { where: { id: subId } });
          logger.error(`Failed to recreate subscription for ${sub.graphUserId}: ${retryErr.message}`);
        }
      }
    }
  }

  async handleNotification(req, res) {
    if (req.query.validationToken) {
      return res.status(200).send(req.query.validationToken);
    }

    for (const n of req.body.value ?? []) {
      try {
        const resourceParts = n.resource.split('/');
        const graphUserId = resourceParts[1];

        const subscription = Array.from(this.subscriptions.values())
          .find(s => s.graphUserId === graphUserId);

        if (!subscription) {
          logger.debug(`No calendar subscription found for userId ${graphUserId}, ignoring`);
          continue;
        }

        const eventId = n.resourceData.id;

        if (n.changeType === 'deleted') {
          const session = await this.findSessionByTeamsEventId(eventId);
          if (session) {
            if (session.status === 'active') {
              await session.update({ status: 'terminated', endTime: new Date() });
              logger.info(`Terminated active session ${session.id} after Teams event deletion`);
            } else {
              await session.destroy();
              logger.info(`Deleted session ${session.id} after Teams event deletion`);
            }
          }
          continue;
        }

        // created/updated: fetch full event from Graph
        const graphClient = await this.getGraphClientForSubscription(subscription);
        if (!graphClient) {
          logger.error(`No Graph client available for notification from user ${graphUserId}`);
          continue;
        }

        const ev = await graphClient
          .api(`/users/${graphUserId}/events/${eventId}`)
          .select('subject,start,end,onlineMeeting,isOnlineMeeting')
          .get();

        const joinUrl = ev.onlineMeeting?.joinUrl || null;

        const existingSession = await this.findSessionByTeamsEventId(eventId);

        if (existingSession) {
          const updatedMeta = { ...existingSession.meta, meetingJoinUrl: joinUrl };
          await existingSession.update({
            name: ev.subject || existingSession.name,
            scheduleOn: ev.start.dateTime,
            endOn: ev.end.dateTime,
            meta: updatedMeta
          });
          logger.debug(`[${n.changeType}] Updated session ${existingSession.id} for event ${eventId}`);

          // If session is ready, joinUrl was just added, and bot not yet created → trigger bot
          if (existingSession.status === 'ready' && joinUrl && !existingSession.meta?.botCreated) {
            await this.handleSessionReady(existingSession.id);
          }
        } else {
          const session = await this.createTeamsSession(subscription, {
            eventId, joinUrl, subject: ev.subject,
            startDateTime: ev.start.dateTime, endDateTime: ev.end.dateTime
          });

          logger.info(`[${n.changeType}] Session ${session.id} created for event "${ev.subject}" (joinUrl: ${joinUrl ? 'yes' : 'no'})`);
        }
      } catch (err) {
        logger.error(`Error processing notification: ${err.message}`);
      }
    }
    res.sendStatus(202);
  }

  async handleSessionReady(sessionId) {
    const session = await Model.Session.findByPk(sessionId, {
      include: [{ model: Model.Channel, as: 'channels' }]
    });
    if (!session || session.meta?.source !== 'teams') return;
    if (!session.meta?.meetingJoinUrl) {
      logger.warn(`Session ${sessionId} ready but no meetingJoinUrl`);
      return;
    }
    if (session.meta?.botCreated) return;

    const sub = await Model.CalendarSubscription.findByPk(session.meta.calendarSubscriptionId);
    if (!sub) {
      logger.error(`CalendarSubscription ${session.meta.calendarSubscriptionId} not found`);
      return;
    }

    try {
      const client = await createLinTOClient(sub.studioToken);
      const channelId = session.channels?.[0]?.id;
      if (!channelId) {
        logger.error(`No channel found for session ${sessionId}`);
        return;
      }

      await client.createBot({
        url: session.meta.meetingJoinUrl,
        channelId,
        provider: 'teams',
        enableDisplaySub: sub.enableDisplaySub
      });

      await Model.Session.update(
        { meta: { ...session.meta, botCreated: true } },
        { where: { id: sessionId } }
      );
      logger.info(`Bot created for Teams session ${sessionId}`);
    } catch (err) {
      logger.error(`Failed to create bot for session ${sessionId}: ${err.message}`);
    }
  }
}

module.exports = app => new WebhookServer(app);
