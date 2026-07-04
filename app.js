require('dotenv').config();

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');

const db = require('./src/models/db');
const { router: webhooksRouter, startAllSessions } = require('./src/routes/webhooks');
const authRouter = require('./src/routes/auth');
const apiRouter = require('./src/routes/api');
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
          await shopify.tagOrder(row.shop_domain, row.order_id, 'No Response', row.access_token);
        } catch (err) {
          console.error('Failed to process no-response confirmation', row.id, err);
        }
      }
    } catch (err) {
      console.error('Failed to run no-response cron:', err);
    }
  }, 60 * 60 * 1000);
}

db.initDB()
  .then(() => {
    startAllSessions();

    const queue = require('./queue')
    const processConfirmation = require('./src/jobs/confirmationJob')
    queue.process(5, processConfirmation)
    console.log('Queue processor started in main process')

    startNoResponseCron();
    app.listen(PORT, () => console.log('Big Help running on port', PORT));
  })
  .catch((err) => {
    console.error('Startup failed:', err);
    process.exit(1);
  });
