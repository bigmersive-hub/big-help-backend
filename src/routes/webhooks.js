const express = require('express');
const crypto = require('crypto');
const db = require('../models/db');
const whatsapp = require('../services/whatsapp');
const shopify = require('../services/shopify');
const queue = require('../../queue');

const router = express.Router();

const CONFIRM_WORDS = ['yes', 'y', 'haan', 'ha', 'ok', 'okay', '1', 'confirm', 'done'];
const CANCEL_WORDS = ['no', 'n', 'nahi', 'nhi', 'cancel', '2'];

async function handleReply(shopDomain, phone, text) {
  try {
    const clean = text.trim().toLowerCase();

    let outcome = null;
    if (CONFIRM_WORDS.includes(clean)) {
      outcome = 'confirmed';
    } else if (CANCEL_WORDS.includes(clean)) {
      outcome = 'cancelled';
    } else {
      return;
    }

    const last10 = phone.replace(/\D/g, '').slice(-10);

    const result = await db.query(
      `SELECT c.*, m.access_token
       FROM confirmations c
       JOIN merchants m ON m.shop_domain = c.shop_domain
       WHERE c.shop_domain = $1
       AND c.final_status = 'pending'
       AND RIGHT(REGEXP_REPLACE(c.customer_phone, '\\D', '', 'g'), 10) = $2
       ORDER BY c.created_at DESC
       LIMIT 1`,
      [shopDomain, last10]
    );

    const confirmation = result.rows[0];
    if (!confirmation) {
      return;
    }

    const tag = outcome === 'confirmed' ? 'Confirmed' : 'Cancelled';

    await db.query(
      `UPDATE confirmations
       SET final_status = $1, customer_reply = $2, shopify_tagged = true, updated_at = NOW()
       WHERE id = $3`,
      [outcome, text, confirmation.id]
    );

    await shopify.tagOrder(shopDomain, confirmation.order_id, tag, confirmation.access_token);
  } catch (err) {
    console.error('Failed to handle reply for', shopDomain, err);
  }
}

async function startAllSessions() {
  try {
    const result = await db.query(
      `SELECT shop_domain FROM merchant_settings WHERE whatsapp_connected = true`
    );
    for (const row of result.rows) {
      const shopDomain = row.shop_domain;
      whatsapp
        .startSession(shopDomain, (phone, text) => handleReply(shopDomain, phone, text))
        .catch((err) => console.error('Failed to start session for', shopDomain, err));
    }
  } catch (err) {
    console.error('Failed to start all sessions:', err);
  }
}

router.post('/orders/create', express.raw({ type: '*/*' }), async (req, res) => {
  try {
    const hmacHeader = req.get('X-Shopify-Hmac-Sha256');
    const shopDomain = req.get('X-Shopify-Shop-Domain');
    const rawBody = req.body;

    const digest = crypto
      .createHmac('sha256', process.env.SHOPIFY_WEBHOOK_SECRET)
      .update(rawBody)
      .digest('base64');

    const digestBuffer = Buffer.from(digest);
    const hmacBuffer = Buffer.from(hmacHeader || '');

    const valid =
      digestBuffer.length === hmacBuffer.length &&
      crypto.timingSafeEqual(digestBuffer, hmacBuffer);

    if (!valid) {
      return res.status(401).send('Invalid HMAC');
    }

    res.status(200).send('ok');

    const order = JSON.parse(rawBody.toString('utf8'));

    if (order.financial_status !== 'pending') {
      return;
    }

    const customer = order.customer || {};
    const shippingAddress = order.shipping_address || {};
    const phone =
      shippingAddress.phone || customer.phone || (order.phone || '');
    const name =
      shippingAddress.name ||
      `${customer.first_name || ''} ${customer.last_name || ''}`.trim();

    if (!phone) {
      return;
    }

    const insertResult = await db.query(
      `INSERT INTO confirmations
        (shop_domain, order_id, order_name, customer_name, customer_phone, amount)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (shop_domain, order_id) DO NOTHING
       RETURNING id`,
      [
        shopDomain,
        String(order.id),
        order.name,
        name,
        phone,
        order.total_price,
      ]
    );

    const confirmationId = insertResult.rows[0] && insertResult.rows[0].id;
    if (!confirmationId) {
      return;
    }

    await queue.add({ shopDomain, confirmationId });
  } catch (err) {
    console.error('Failed to handle orders/create webhook:', err);
  }
});

module.exports = { router, startAllSessions, handleReply };
