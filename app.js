require('dotenv').config();

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');

const db = require('./src/models/db');
const { router: webhooksRouter, startAllSessions } = require('./src/routes/webhooks');
const authRouter = require('./src/routes/auth');
const apiRouter = require('./src/routes/api');
const adminRouter = require('./src/routes/admin');
const shopify = require('./src/services/shopify');

const app = express();
const PORT = process.env.PORT;

app.use(helmet());
app.use(cors());
app.use((req, res, next) => {
  if (req.path.startsWith('/webhooks')) {
    next()
  } else {
    express.json()(req, res, next)
  }
});

app.use('/webhooks', webhooksRouter);
app.use('/auth', authRouter);
app.use('/api', apiRouter);
app.use('/admin', adminRouter);

app.get('/health', (req, res) => {
  res.json({ status: 'ok', version: '1.0.0', timestamp: new Date() });
});

app.use((error, req, res, next) => {
  console.error(error.stack);
  res.status(500).json({ error: 'Internal server error' });
});

function startNoResponseCron() {
  setInterval(async () => {
    try {
      const result = await db.query(
        `SELECT c.*, m.access_token
         FROM confirmations c
         JOIN merchants m ON m.shop_domain = c.shop_domain
         JOIN merchant_settings ms ON ms.shop_domain = c.shop_domain
         WHERE c.final_status = 'pending'
         AND c.wa_status = 'sent'
         AND c.wa_sent_at < NOW() - (ms.no_response_hours || ' hours')::INTERVAL`
      );

      for (const row of result.rows) {
        try {
          await db.query(
            `UPDATE confirmations SET final_status = 'no_response', updated_at = NOW() WHERE id = $1`,
            [row.id]
          );
          await shopify.tagOrder(row.shop_domain, row.order_id, '⚠️ No Response', row.access_token);
        } catch (err) {
          console.error('Failed to process no-response confirmation', row.id, err);
        }
      }
    } catch (err) {
      console.error('Failed to run no-response cron:', err);
    }
  }, 60 * 60 * 1000);
}

function startPollFallbackCron() {
  setInterval(async () => {
    try {
      const whatsapp = require('./src/services/whatsapp');

      // Postgres is the source of truth so polls sent before a restart still
      // get their reminder. The 24h floor stops a long outage from nudging
      // customers whose orders are already stale.
      const { rows } = await db.query(
        `SELECT p.message_id, p.shop_domain, p.order_id, p.phone, p.sent_at
         FROM poll_tracking p
         JOIN merchant_settings m ON m.shop_domain = p.shop_domain
         WHERE p.resolved = false
           AND p.nudged_at IS NULL
           AND m.whatsapp_connected = true
           AND p.sent_at < NOW() - INTERVAL '10 minutes'
           AND p.sent_at > NOW() - INTERVAL '24 hours'
         LIMIT 100`
      );

      for (const row of rows) {
        if (!whatsapp.getStatus(row.shop_domain).connected) {
          continue;
        }

        try {
          const nudgeText = "Didn't catch your tap on the poll above — please reply *YES* to confirm or *NO* to cancel your order 🙏";
          await whatsapp.sendMessage(row.shop_domain, row.phone, nudgeText);
          console.log('Sent fallback nudge for order', row.order_id, 'to', row.phone);
        } catch (err) {
          console.error('Failed to send fallback nudge for order', row.order_id, ':', err.message);
        }

        // Set even when the send failed, so a broken nudge is not retried forever.
        try {
          await db.query(
            `UPDATE poll_tracking SET nudged_at = NOW() WHERE message_id = $1`,
            [row.message_id]
          );
        } catch (err) {
          console.error('Failed to mark poll nudged', row.message_id, ':', err.message);
        }
      }

      // The in-memory map is only a cache now; prune it so it does not grow unbounded.
      const pollMessages = whatsapp.getPollMessages();
      const ONE_DAY = 24 * 60 * 60 * 1000;
      const now = Date.now();
      for (const [messageId, poll] of pollMessages.entries()) {
        if (poll.resolved || now - poll.sentAt > ONE_DAY) {
          pollMessages.delete(messageId);
        }
      }
    } catch (err) {
      console.error('Poll fallback cron error:', err);
    }
  }, 2 * 60 * 1000); // check every 2 minutes
}

function startAbandonedCartCron() {
  setInterval(async () => {
    try {
      const whatsapp = require('./src/services/whatsapp');

      const result = await db.query(
        `SELECT ac.*, ms.abandoned_cart_hours, ms.abandoned_cart_template, m.access_token
         FROM abandoned_checkouts ac
         JOIN merchant_settings ms ON ms.shop_domain = ac.shop_domain
         JOIN merchants m ON m.shop_domain = ac.shop_domain
         WHERE ac.recovered = false
         AND ac.reminder_sent_at IS NULL
         AND ms.abandoned_cart_enabled = true
         AND ac.abandoned_at < NOW() - (ms.abandoned_cart_hours || ' hours')::INTERVAL`
      );

      for (const row of result.rows) {
        try {
          const freshResult = await db.query(
            `SELECT recovered, reminder_sent_at FROM abandoned_checkouts WHERE id = $1`,
            [row.id]
          );
          const fresh = freshResult.rows[0];
          if (!fresh || fresh.recovered || fresh.reminder_sent_at) {
            continue;
          }

          const status = whatsapp.getStatus(row.shop_domain);
          if (!status.connected) {
            continue;
          }

          const usage = await db.getCurrentUsage(row.shop_domain);
          if (usage && usage.isOverLimit) {
            console.log('Merchant', row.shop_domain, 'is over plan limit (', usage.used, '/', usage.limit, ') - skipping send');
            continue;
          }

          const message = row.abandoned_cart_template
            .replace('{{name}}', row.customer_name || '')
            .replace('{{items}}', row.items_summary || '')
            .replace('{{checkout_url}}', row.checkout_url || '');

          await whatsapp.sendMessage(row.shop_domain, row.customer_phone, message);

          await db.recordMessageUsage(row.shop_domain, 'abandoned_cart_reminder');

          await db.query(
            `UPDATE abandoned_checkouts SET reminder_sent_at = NOW() WHERE id = $1`,
            [row.id]
          );
        } catch (err) {
          console.error('Failed to send abandoned cart reminder', row.id, err);
        }
      }
    } catch (err) {
      console.error('Failed to run abandoned cart cron:', err);
    }
  }, 15 * 60 * 1000);
}

db.initDB()
  .then(() => {
    startAllSessions();

    const { queue, fulfillmentQueue, voiceNoteQueue } = require('./queue')
    const processConfirmation = require('./src/jobs/confirmationJob')
    const fulfillmentQueue_processor = require('./src/jobs/fulfillmentJob')
    const processVoiceNote = require('./src/jobs/voiceNoteJob')
    queue.process(5, processConfirmation)
    fulfillmentQueue.process(5, fulfillmentQueue_processor)
    voiceNoteQueue.process(3, processVoiceNote)
    console.log('Queue processors started in main process')

    startNoResponseCron();
    startPollFallbackCron();
    startAbandonedCartCron();
    app.listen(PORT, () => console.log('Big Help running on port', PORT));
  })
  .catch((err) => {
    console.error('Startup failed:', err);
    process.exit(1);
  });

process.on('SIGTERM', async () => {
  console.log('SIGTERM received, closing WhatsApp sessions gracefully...');
  const whatsapp = require('./src/services/whatsapp');
  try {
    await whatsapp.closeAllSessions();
    console.log('All WhatsApp sessions closed cleanly');
  } catch (err) {
    console.error('Error closing sessions on shutdown:', err.message);
  }
  process.exit(0);
});

process.on('SIGINT', async () => {
  console.log('SIGINT received, closing WhatsApp sessions gracefully...');
  const whatsapp = require('./src/services/whatsapp');
  try {
    await whatsapp.closeAllSessions();
  } catch (err) {
    console.error('Error closing sessions on shutdown:', err.message);
  }
  process.exit(0);
});
