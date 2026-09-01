const express = require('express');
const db = require('../models/db');
const whatsapp = require('../services/whatsapp');
const shopify = require('../services/shopify');
const verifyShop = require('../middleware/verifyShop');

const router = express.Router();

router.use(verifyShop);

router.post('/billing/upgrade', async (req, res) => {
  try {
    const shopDomain = req.merchant.shop_domain;
    const accessToken = req.merchant.access_token;
    const { plan } = req.body;

    const result = await shopify.createSubscription(shopDomain, accessToken, plan, process.env.APP_URL);

    res.json({ confirmationUrl: result.confirmationUrl });
  } catch (err) {
    console.error('Failed to create subscription:', err);
    res.status(500).json({ error: err.message || 'Internal server error' });
  }
});

router.get('/analytics', async (req, res) => {
  try {
    const shopDomain = req.merchant.shop_domain;

    const to = req.query.to || new Date().toISOString().slice(0, 10);
    const toDate = new Date(`${to}T00:00:00Z`);
    const defaultFromDate = new Date(toDate);
    defaultFromDate.setUTCDate(defaultFromDate.getUTCDate() - 29);
    const from = req.query.from || defaultFromDate.toISOString().slice(0, 10);

    const totalResult = await db.query(
      `SELECT COUNT(*) AS count
       FROM message_usage
       WHERE shop_domain = $1
       AND sent_at >= $2::date
       AND sent_at < ($3::date + INTERVAL '1 day')`,
      [shopDomain, from, to]
    );
    const totalMessages = parseInt(totalResult.rows[0].count, 10);

    const typeResult = await db.query(
      `SELECT message_type, COUNT(*) AS count
       FROM message_usage
       WHERE shop_domain = $1
       AND sent_at >= $2::date
       AND sent_at < ($3::date + INTERVAL '1 day')
       GROUP BY message_type`,
      [shopDomain, from, to]
    );

    const KNOWN_MESSAGE_TYPES = [
      'confirmation_poll',
      'confirmation_reply',
      'shipping_notification',
      'abandoned_cart_reminder',
    ];

    const typeCounts = {};
    for (const row of typeResult.rows) {
      typeCounts[row.message_type] = parseInt(row.count, 10);
    }

    const messageTypeBreakdown = KNOWN_MESSAGE_TYPES.map((type) => {
      const count = typeCounts[type] || 0;
      const percentage = totalMessages > 0 ? Math.round((count / totalMessages) * 100) : 0;
      return { type, count, percentage };
    });

    const trendResult = await db.query(
      `SELECT
        to_char(d::date, 'YYYY-MM-DD') AS date,
        COALESCE(mu.count, 0)::int AS count
       FROM generate_series($2::date, $3::date, '1 day'::interval) AS d
       LEFT JOIN (
         SELECT DATE(sent_at) AS day, COUNT(*) AS count
         FROM message_usage
         WHERE shop_domain = $1
         AND sent_at >= $2::date
         AND sent_at < ($3::date + INTERVAL '1 day')
         GROUP BY DATE(sent_at)
       ) mu ON mu.day = d::date
       ORDER BY d`,
      [shopDomain, from, to]
    );

    const dailyTrend = trendResult.rows.map((row) => ({
      date: row.date,
      count: row.count,
    }));

    const daysWithActivity = dailyTrend.filter((day) => day.count > 0).length;

    res.json({
      totalMessages,
      messageTypeBreakdown,
      dailyTrend,
      daysWithActivity,
    });
  } catch (err) {
    console.error('Failed to load analytics:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/plan-usage', async (req, res) => {
  try {
    const shopDomain = req.merchant.shop_domain;

    const usage = await db.getCurrentUsage(shopDomain);
    if (!usage) {
      return res.status(404).json({ error: 'Merchant not found' });
    }

    res.json(usage);
  } catch (err) {
    console.error('Failed to load plan usage:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/dashboard', async (req, res) => {
  try {
    const shopDomain = req.merchant.shop_domain;
    const { status, from, to } = req.query;

    const todayStatsResult = await db.query(
      `SELECT
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE final_status = 'confirmed') AS confirmed,
        COUNT(*) FILTER (WHERE final_status = 'cancelled') AS cancelled,
        COUNT(*) FILTER (WHERE final_status = 'pending') AS pending,
        COUNT(*) FILTER (WHERE final_status = 'no_response') AS no_response
       FROM confirmations
       WHERE shop_domain = $1 AND created_at >= CURRENT_DATE`,
      [shopDomain]
    );

    const conditions = ['shop_domain = $1'];
    const params = [shopDomain];

    if (status) {
      params.push(status);
      conditions.push(`final_status = $${params.length}`);
    }

    if (from) {
      params.push(from);
      conditions.push(`created_at >= $${params.length}::date`);
    }

    if (to) {
      params.push(to);
      conditions.push(`created_at < ($${params.length}::date + INTERVAL '1 day')`);
    }

    if (!from && !to) {
      conditions.push(`created_at >= CURRENT_DATE - INTERVAL '7 days'`);
    }

    const recentResult = await db.query(
      `SELECT * FROM confirmations
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT 50`,
      params
    );

    const whatsappStatus = whatsapp.getStatus(shopDomain);

    res.json({
      todayStats: todayStatsResult.rows[0],
      recentConfirmations: recentResult.rows,
      whatsappStatus,
    });
  } catch (err) {
    console.error('Failed to load dashboard:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/settings', async (req, res) => {
  try {
    const shopDomain = req.merchant.shop_domain;

    const result = await db.query(
      `SELECT * FROM merchant_settings WHERE shop_domain = $1`,
      [shopDomain]
    );

    res.json(result.rows[0] || null);
  } catch (err) {
    console.error('Failed to load settings:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/settings', async (req, res) => {
  try {
    const shopDomain = req.merchant.shop_domain;
    const {
      message_template,
      no_response_hours,
      confirmation_delay_minutes,
      fulfillment_delay_minutes,
      shipping_message_template,
      courier_name,
      shipping_notification_enabled,
      abandoned_cart_enabled,
      abandoned_cart_hours,
      abandoned_cart_template,
      offers_enabled,
      back_in_stock_enabled,
    } = req.body;

    if (message_template) {
      const requiredTokens = ['{{name}}', '{{order}}', '{{amount}}'];
      const missing = requiredTokens.filter((token) => !message_template.includes(token));
      if (missing.length > 0) {
        return res.status(400).json({
          error: `Message template is missing required placeholders: ${missing.join(', ')}`,
        });
      }
    }

    const result = await db.query(
      `UPDATE merchant_settings
       SET message_template = COALESCE($1, message_template),
           no_response_hours = COALESCE($2, no_response_hours),
           confirmation_delay_minutes = COALESCE($3, confirmation_delay_minutes),
           fulfillment_delay_minutes = COALESCE($4, fulfillment_delay_minutes),
           shipping_message_template = COALESCE($5, shipping_message_template),
           courier_name = COALESCE($6, courier_name),
           shipping_notification_enabled = COALESCE($7, shipping_notification_enabled),
           abandoned_cart_enabled = COALESCE($8, abandoned_cart_enabled),
           abandoned_cart_hours = COALESCE($9, abandoned_cart_hours),
           abandoned_cart_template = COALESCE($10, abandoned_cart_template),
           offers_enabled = COALESCE($11, offers_enabled),
           back_in_stock_enabled = COALESCE($12, back_in_stock_enabled),
           updated_at = NOW()
       WHERE shop_domain = $13
       RETURNING *`,
      [
        message_template,
        no_response_hours,
        confirmation_delay_minutes,
        fulfillment_delay_minutes,
        shipping_message_template,
        courier_name,
        shipping_notification_enabled,
        abandoned_cart_enabled,
        abandoned_cart_hours,
        abandoned_cart_template,
        offers_enabled,
        back_in_stock_enabled,
        shopDomain,
      ]
    );

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Failed to update settings:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

const AUTOMATION_COLUMNS = {
  shipping: 'shipping_notification_enabled',
  abandoned_cart: 'abandoned_cart_enabled',
  offers: 'offers_enabled',
  back_in_stock: 'back_in_stock_enabled',
};

router.post('/automations/toggle', async (req, res) => {
  try {
    const shopDomain = req.merchant.shop_domain;
    const { automation, enabled } = req.body;

    const column = AUTOMATION_COLUMNS[automation];
    if (!column) {
      return res.status(400).json({
        error: `Invalid automation. Must be one of: ${Object.keys(AUTOMATION_COLUMNS).join(', ')}`,
      });
    }

    const result = await db.query(
      `UPDATE merchant_settings SET ${column} = $1, updated_at = NOW() WHERE shop_domain = $2 RETURNING *`,
      [Boolean(enabled), shopDomain]
    );

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Failed to toggle automation:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/whatsapp/qr', async (req, res) => {
  try {
    const shop = req.merchant.shop_domain

    // Check if already connected
    const status = whatsapp.getStatus(shop)
    if (status.connected) {
      return res.json({ status: 'connected', qr: null, phone: status.phone })
    }

    // Check if QR already exists
    const existing = whatsapp.getQR(shop)
    if (existing.qr) {
      return res.json(existing)
    }

    if (whatsapp.isSessionStarting(shop)) {
      // A session is already being established for this shop -
      // just return current QR state instead of starting a new attempt
      const current = whatsapp.getQR(shop)
      return res.json(current)
    }

    // Start session and wait up to 15 seconds for QR to generate
    await new Promise((resolve) => {
      whatsapp.startSession(shop, (phone, text) => {
        const { handleReply } = require('./webhooks')
        handleReply(shop, phone, text)
      })

      // Poll for QR every 500ms for up to 15 seconds
      let attempts = 0
      const interval = setInterval(() => {
        attempts++
        const result = whatsapp.getQR(shop)
        if (result.qr || result.status === 'connected' || attempts >= 30) {
          clearInterval(interval)
          resolve()
        }
      }, 500)
    })

    const result = whatsapp.getQR(shop)
    return res.json(result)

  } catch (err) {
    console.error('QR endpoint error:', err.message)
    res.status(500).json({ error: err.message })
  }
})

router.get('/whatsapp/status', async (req, res) => {
  try {
    const shopDomain = req.merchant.shop_domain;
    res.json(whatsapp.getStatus(shopDomain));
  } catch (err) {
    console.error('Failed to get WhatsApp status:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/whatsapp/disconnect', async (req, res) => {
  try {
    const shopDomain = req.merchant.shop_domain;

    await whatsapp.disconnect(shopDomain);

    await db.query(
      `UPDATE merchant_settings SET whatsapp_connected = false, whatsapp_phone = NULL, updated_at = NOW() WHERE shop_domain = $1`,
      [shopDomain]
    );

    res.json({ success: true });
  } catch (err) {
    console.error('Failed to disconnect WhatsApp:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
