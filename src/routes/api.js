const express = require('express');
const db = require('../models/db');
const whatsapp = require('../services/whatsapp');
const verifyShop = require('../middleware/verifyShop');

const router = express.Router();

router.use(verifyShop);

router.get('/dashboard', async (req, res) => {
  try {
    const shopDomain = req.merchant.shop_domain;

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

    const recentResult = await db.query(
      `SELECT * FROM confirmations
       WHERE shop_domain = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [shopDomain]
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
    const { message_template, no_response_hours } = req.body;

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
           updated_at = NOW()
       WHERE shop_domain = $3
       RETURNING *`,
      [message_template, no_response_hours, shopDomain]
    );

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Failed to update settings:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/whatsapp/qr', async (req, res) => {
  try {
    const shopDomain = req.merchant.shop_domain;

    let status = whatsapp.getQR(shopDomain);

    if (status.status === 'not_started') {
      whatsapp
        .startSession(shopDomain, async (phone, text) => {
          const { handleReply } = require('./webhooks');
          await handleReply(shopDomain, phone, text);
        })
        .catch((err) => console.error('Failed to start session for', shopDomain, err));

      status = { status: 'pending', qr: null };
    }

    res.json(status);
  } catch (err) {
    console.error('Failed to get QR code:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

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
