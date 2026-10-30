const express = require('express');
const db = require('../models/db');
const whatsapp = require('../services/whatsapp');
const shopify = require('../services/shopify');
const verifyShop = require('../middleware/verifyShop');
const multer = require('multer');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const AUDIO_DIR = '/app/audio';

const VOICE_SLOTS = {
  confirmation: { file: 'voice-note-confirmation.ogg', pathCol: 'voice_note_confirmation_path', enabledCol: 'voice_note_confirmation_enabled' },
  delivery: { file: 'voice-note-delivery.ogg', pathCol: 'voice_note_delivery_path', enabledCol: 'voice_note_delivery_enabled' },
};

const upload = multer({
  dest: '/tmp/voice-uploads/',
  limits: { fileSize: 1 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['audio/mpeg', 'audio/mp4', 'audio/x-m4a', 'audio/wav', 'audio/wave', 'audio/x-wav', 'audio/ogg', 'audio/webm'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Unsupported format. Upload MP3, M4A, WAV, or OGG.'));
  },
});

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
      'voice_note_confirmation',
      'voice_note_delivery',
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
      voice_note_confirmation_enabled,
      voice_note_confirmation_delay_minutes,
      voice_note_delivery_enabled,
      voice_note_delivery_days_after_dispatch,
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
           voice_note_confirmation_enabled = COALESCE($13, voice_note_confirmation_enabled),
           voice_note_confirmation_delay_minutes = COALESCE($14, voice_note_confirmation_delay_minutes),
           voice_note_delivery_enabled = COALESCE($15, voice_note_delivery_enabled),
           voice_note_delivery_days_after_dispatch = COALESCE($16, voice_note_delivery_days_after_dispatch),
           updated_at = NOW()
       WHERE shop_domain = $17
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
        voice_note_confirmation_enabled,
        voice_note_confirmation_delay_minutes,
        voice_note_delivery_enabled,
        voice_note_delivery_days_after_dispatch,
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
  voice_note_confirmation: 'voice_note_confirmation_enabled',
  voice_note_delivery: 'voice_note_delivery_enabled',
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

router.post('/voice-note/:slot/upload', upload.single('audio'), async (req, res) => {
  const { slot } = req.params;
  const slotConfig = VOICE_SLOTS[slot];

  const cleanupTemp = () => {
    if (req.file) fs.unlink(req.file.path, () => {});
  };

  if (!slotConfig) {
    cleanupTemp();
    return res.status(400).json({ error: `Invalid slot. Must be one of: ${Object.keys(VOICE_SLOTS).join(', ')}` });
  }

  if (!req.file) {
    return res.status(400).json({ error: 'No audio file received' });
  }

  const shopDomain = req.merchant.shop_domain;
  const shopDir = path.join(AUDIO_DIR, shopDomain);
  const outputPath = path.join(shopDir, slotConfig.file);

  try {
    fs.mkdirSync(shopDir, { recursive: true });

    await new Promise((resolve, reject) => {
      execFile(
        'ffmpeg',
        ['-y', '-i', req.file.path, '-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-ac', '1', '-t', '60', outputPath],
        (error, stdout, stderr) => {
          if (error) reject(new Error(stderr || error.message));
          else resolve();
        }
      );
    });

    await db.query(
      `UPDATE merchant_settings SET ${slotConfig.pathCol} = $1, updated_at = NOW() WHERE shop_domain = $2`,
      [outputPath, shopDomain]
    );

    res.json({ success: true, slot, path: outputPath });
  } catch (err) {
    console.error(`Voice note conversion failed for slot "${slot}":`, err.message);
    res.status(500).json({ error: 'Audio conversion failed' });
  } finally {
    cleanupTemp();
  }
});

router.get('/voice-note', async (req, res) => {
  try {
    const shopDomain = req.merchant.shop_domain;

    const result = await db.query(
      `SELECT voice_note_confirmation_enabled, voice_note_confirmation_path, voice_note_confirmation_delay_minutes,
              voice_note_delivery_enabled, voice_note_delivery_path, voice_note_delivery_days_after_dispatch
       FROM merchant_settings WHERE shop_domain = $1`,
      [shopDomain]
    );

    const settings = result.rows[0] || {};

    res.json({
      confirmation: {
        exists: Boolean(settings.voice_note_confirmation_path && fs.existsSync(settings.voice_note_confirmation_path)),
        enabled: Boolean(settings.voice_note_confirmation_enabled),
        delayMinutes: settings.voice_note_confirmation_delay_minutes,
      },
      delivery: {
        exists: Boolean(settings.voice_note_delivery_path && fs.existsSync(settings.voice_note_delivery_path)),
        enabled: Boolean(settings.voice_note_delivery_enabled),
        daysAfterDispatch: settings.voice_note_delivery_days_after_dispatch,
      },
    });
  } catch (err) {
    console.error('Failed to load voice note status:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/voice-note/:slot/play', async (req, res) => {
  const { slot } = req.params;
  const slotConfig = VOICE_SLOTS[slot];

  if (!slotConfig) {
    return res.status(400).json({ error: `Invalid slot. Must be one of: ${Object.keys(VOICE_SLOTS).join(', ')}` });
  }

  try {
    const shopDomain = req.merchant.shop_domain;

    const result = await db.query(
      `SELECT ${slotConfig.pathCol} AS path FROM merchant_settings WHERE shop_domain = $1`,
      [shopDomain]
    );

    const filePath = result.rows[0]?.path;
    if (!filePath || !fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Voice note not found' });
    }

    res.set('Content-Type', 'audio/ogg');

    const stream = fs.createReadStream(filePath);
    stream.on('error', (err) => {
      console.error('Voice note stream error:', err.message);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to stream voice note' });
      } else {
        res.end();
      }
    });
    stream.pipe(res);
  } catch (err) {
    console.error('Failed to load voice note for playback:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.delete('/voice-note/:slot', async (req, res) => {
  try {
    const { slot } = req.params;
    const slotConfig = VOICE_SLOTS[slot];

    if (!slotConfig) {
      return res.status(400).json({ error: `Invalid slot. Must be one of: ${Object.keys(VOICE_SLOTS).join(', ')}` });
    }

    const shopDomain = req.merchant.shop_domain;

    const existing = await db.query(
      `SELECT ${slotConfig.pathCol} AS path FROM merchant_settings WHERE shop_domain = $1`,
      [shopDomain]
    );

    const existingPath = existing.rows[0]?.path;
    if (existingPath && fs.existsSync(existingPath)) {
      fs.unlinkSync(existingPath);
    }

    await db.query(
      `UPDATE merchant_settings SET ${slotConfig.pathCol} = NULL, ${slotConfig.enabledCol} = false, updated_at = NOW() WHERE shop_domain = $1`,
      [shopDomain]
    );

    res.json({ success: true });
  } catch (err) {
    console.error('Failed to delete voice note:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'Audio file must be under 1MB.' });
    }
    return res.status(400).json({ error: err.message });
  }

  if (err) {
    return res.status(400).json({ error: err.message });
  }

  next();
});

module.exports = router;
