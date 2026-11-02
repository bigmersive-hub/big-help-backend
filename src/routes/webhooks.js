const express = require('express');
const crypto = require('crypto');
const db = require('../models/db');
const whatsapp = require('../services/whatsapp');
const shopify = require('../services/shopify');
const { queue, fulfillmentQueue, voiceNoteQueue } = require('../../queue');

const router = express.Router();

const CONFIRM_WORDS = ['yes', 'y', 'haan', 'ha', 'ok', 'okay', '1', 'confirm', 'done'];
const CANCEL_WORDS = ['no', 'n', 'nahi', 'nhi', 'cancel', '2'];

function verifyShopifyHmac(rawBody, hmacHeader) {
  const secret = process.env.SHOPIFY_WEBHOOK_SECRET;

  if (!hmacHeader || !secret) {
    return false;
  }

  const digest = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('base64');

  const digestBuffer = Buffer.from(digest);
  const hmacBuffer = Buffer.from(hmacHeader);

  return (
    digestBuffer.length === hmacBuffer.length &&
    crypto.timingSafeEqual(digestBuffer, hmacBuffer)
  );
}

async function processDataRequest(payload) {
  const shopDomain = payload.shop_domain;
  const customerPhone = payload.customer?.phone;

  if (!shopDomain || !customerPhone) {
    console.error('GDPR webhook received with missing shop_domain or customer phone - skipping');
    return;
  }

  const [confirmationsResult, shippingResult, abandonedResult] = await Promise.all([
    db.query('SELECT COUNT(*) AS count FROM confirmations WHERE shop_domain = $1 AND customer_phone = $2', [shopDomain, customerPhone]),
    db.query('SELECT COUNT(*) AS count FROM shipping_notifications WHERE shop_domain = $1 AND customer_phone = $2', [shopDomain, customerPhone]),
    db.query('SELECT COUNT(*) AS count FROM abandoned_checkouts WHERE shop_domain = $1 AND customer_phone = $2', [shopDomain, customerPhone]),
  ]);

  console.log('GDPR data request for shop', shopDomain, 'customer', customerPhone, '- found:', JSON.stringify({
    confirmations: parseInt(confirmationsResult.rows[0].count, 10),
    shipping: parseInt(shippingResult.rows[0].count, 10),
    abandoned: parseInt(abandonedResult.rows[0].count, 10)
  }));
}

async function processCustomersRedact(payload) {
  const shopDomain = payload.shop_domain;
  const customerPhone = payload.customer?.phone;

  if (!shopDomain || !customerPhone) {
    console.error('GDPR webhook received with missing shop_domain or customer phone - skipping');
    return;
  }

  const [confirmationsResult, shippingResult, abandonedResult] = await Promise.all([
    db.query('DELETE FROM confirmations WHERE shop_domain = $1 AND customer_phone = $2', [shopDomain, customerPhone]),
    db.query('DELETE FROM shipping_notifications WHERE shop_domain = $1 AND customer_phone = $2', [shopDomain, customerPhone]),
    db.query('DELETE FROM abandoned_checkouts WHERE shop_domain = $1 AND customer_phone = $2', [shopDomain, customerPhone]),
  ]);

  console.log('GDPR customer redact for shop', shopDomain, 'customer', customerPhone, '- deleted:', JSON.stringify({
    confirmations: confirmationsResult.rowCount,
    shipping: shippingResult.rowCount,
    abandoned: abandonedResult.rowCount
  }));
}

async function processShopRedact(payload) {
  const shopDomain = payload.shop_domain;

  if (!shopDomain) {
    console.error('shop/redact received with missing shop_domain - skipping');
    return;
  }

  const purged = {};

  purged.confirmations = (await db.query('DELETE FROM confirmations WHERE shop_domain = $1', [shopDomain])).rowCount;
  purged.shipping_notifications = (await db.query('DELETE FROM shipping_notifications WHERE shop_domain = $1', [shopDomain])).rowCount;
  purged.abandoned_checkouts = (await db.query('DELETE FROM abandoned_checkouts WHERE shop_domain = $1', [shopDomain])).rowCount;
  purged.broadcast_campaigns = (await db.query('DELETE FROM broadcast_campaigns WHERE shop_domain = $1', [shopDomain])).rowCount;
  purged.stock_alert_subscriptions = (await db.query('DELETE FROM stock_alert_subscriptions WHERE shop_domain = $1', [shopDomain])).rowCount;
  purged.message_usage = (await db.query('DELETE FROM message_usage WHERE shop_domain = $1', [shopDomain])).rowCount;
  purged.merchant_settings = (await db.query('DELETE FROM merchant_settings WHERE shop_domain = $1', [shopDomain])).rowCount;
  purged.merchants = (await db.query('DELETE FROM merchants WHERE shop_domain = $1', [shopDomain])).rowCount;

  try {
    await whatsapp.disconnect(shopDomain);
  } catch (err) {
    console.error('Failed to disconnect WhatsApp session during shop redact for', shopDomain, err.message);
  }

  console.log('GDPR shop redact for', shopDomain, '- purged:', JSON.stringify(purged));
}

async function handleReply(shopDomain, phone, text) {
  try {
    if (phone.startsWith('POLL_VOTE_')) {
      const orderId = phone.replace('POLL_VOTE_', '')
      const isConfirm = text === 'YES'

      const { rows } = await db.query(
        `SELECT c.*, m.access_token, ms.voice_note_confirmation_delay_minutes FROM confirmations c
         JOIN merchants m ON m.shop_domain = c.shop_domain
         JOIN merchant_settings ms ON ms.shop_domain = c.shop_domain
         WHERE c.shop_domain = $1 AND c.order_id = $2 AND c.final_status = 'pending'
         LIMIT 1`,
        [shopDomain, orderId]
      )

      if (!rows.length) return

      const conf = rows[0]
      const tag = isConfirm ? '✅ Order Confirmed' : '❌ Order Canceled'
      const status = isConfirm ? 'confirmed' : 'cancelled'

      await db.query(
        'UPDATE confirmations SET final_status=$1, wa_status=$2, shopify_tagged=true, updated_at=NOW() WHERE id=$3',
        [status, status, conf.id]
      )
      await shopify.tagOrder(conf.shop_domain, conf.order_id, tag, conf.access_token)

      const replyText = isConfirm
        ? 'Thank you for the confirmation! ✅ Your delivery will arrive within 1-5 working days. Sit tight, your package will be at your doorstep soon! 🚚'
        : 'Your order has been cancelled. ❌ If you change your mind or face any issue, please let us know.'

      try {
        const usage = await db.getCurrentUsage(shopDomain)
        if (usage && usage.isOverLimit) {
          console.log('Merchant', shopDomain, 'is over plan limit (', usage.used, '/', usage.limit, ') - skipping send')
        } else {
          await whatsapp.sendMessage(shopDomain, conf.customer_phone, replyText)
          await db.recordMessageUsage(shopDomain, 'confirmation_reply')
        }
      } catch (err) {
        console.error('Failed to send poll vote reply:', err.message)
      }

      if (isConfirm) {
        try {
          const delayMs = (conf.voice_note_confirmation_delay_minutes || 5) * 60 * 1000
          await voiceNoteQueue.add(
            { shopDomain, orderId: conf.order_id, orderName: conf.order_name, customerPhone: conf.customer_phone, slot: 'confirmation' },
            { delay: delayMs }
          )
        } catch (err) {
          console.error('Failed to queue confirmation voice note:', err.message)
        }
      }

      console.log('Order', conf.order_name, 'tagged via poll vote:', tag)
      return
    }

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

    const tag = outcome === 'confirmed' ? '✅ Order Confirmed' : '❌ Order Canceled';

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

// Each session is a full Chromium process; launching them all at once exhausts
// memory on the VPS, so restores are staggered.
const SESSION_RESTORE_STAGGER_MS = 15000;

async function startAllSessions() {
  try {
    const result = await db.query(
      `SELECT shop_domain FROM merchant_settings WHERE whatsapp_connected = true`
    );
    console.log('Restoring', result.rows.length, 'WhatsApp session(s)');

    for (const row of result.rows) {
      const shopDomain = row.shop_domain;
      whatsapp
        .startSession(shopDomain, (phone, text) => handleReply(shopDomain, phone, text))
        .then(() => {
          if (whatsapp.getStatus(shopDomain).connected) {
            console.log('Session restored for', shopDomain);
          } else {
            console.error('Session restore did not connect for', shopDomain, '- merchant will see a QR');
          }
        })
        .catch((err) => console.error('Failed to start session for', shopDomain, err));

      await new Promise((resolve) => setTimeout(resolve, SESSION_RESTORE_STAGGER_MS));
    }
  } catch (err) {
    console.error('Failed to start all sessions:', err);
  }
}

router.post('/orders/create', express.raw({ type: '*/*' }), async (req, res) => {
  try {
    // req.body must be a Buffer here
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(JSON.stringify(req.body))

    const hmac = req.headers['x-shopify-hmac-sha256']
    const secret = process.env.SHOPIFY_WEBHOOK_SECRET

    if (!hmac || !secret) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const digest = crypto
      .createHmac('sha256', secret)
      .update(rawBody)
      .digest('base64')

    const digestBuffer = Buffer.from(digest)
    const hmacBuffer = Buffer.from(hmac)

    if (digestBuffer.length !== hmacBuffer.length ||
        !crypto.timingSafeEqual(digestBuffer, hmacBuffer)) {
      console.log('HMAC verification failed')
      return res.status(401).json({ error: 'Unauthorized' })
    }

    // Respond immediately
    res.status(200).send('ok')

    // Process after response
    const order = JSON.parse(rawBody.toString())
    const shopDomain = req.headers['x-shopify-shop-domain']

    console.log('Webhook received for order:', order.name, 'shop:', shopDomain, 'payment:', order.financial_status)

    if (order.financial_status !== 'pending') {
      console.log('Skipping non-COD order:', order.name, order.financial_status)
      return
    }

    const customerPhone = order.shipping_address?.phone ||
                          order.billing_address?.phone ||
                          order.customer?.phone

    if (!customerPhone) {
      console.log('No phone number for order:', order.name)
      return
    }

    const customerName = order.shipping_address?.name ||
                         (order.customer
                           ? (order.customer.first_name + ' ' + order.customer.last_name).trim()
                           : 'Customer')

    const lineItems = order.line_items || []
    const itemsSummary = lineItems
      .map(item => `${item.name} × ${item.quantity}`)
      .join(', ')
    const shippingAddress = order.shipping_address?.address1 || ''
    const shippingCity = order.shipping_address?.city || ''

    await db.query(
      `INSERT INTO confirmations
       (shop_domain, order_id, order_name, customer_name, customer_phone, amount)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (shop_domain, order_id) DO NOTHING`,
      [shopDomain, String(order.id), order.name, customerName, customerPhone, order.total_price]
    )

    await queue.add({
      shopDomain,
      orderId: String(order.id),
      orderName: order.name,
      customerName,
      customerPhone,
      amount: order.total_price,
      itemsSummary,
      shippingAddress,
      shippingCity
    })

    console.log('Order queued for WhatsApp:', order.name, customerPhone)

    if (order.checkout_id) {
      try {
        await db.query(
          `UPDATE abandoned_checkouts SET recovered = true WHERE shop_domain = $1 AND checkout_id = $2`,
          [shopDomain, String(order.checkout_id)]
        )
      } catch (err) {
        console.error('Failed to mark checkout recovered for order:', order.name, err)
      }
    }

  } catch (err) {
    console.error('Failed to handle orders/create webhook:', err)
  }
})

router.post('/orders/fulfilled', express.raw({ type: '*/*' }), async (req, res) => {
  try {
    // req.body must be a Buffer here
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(JSON.stringify(req.body))

    const hmac = req.headers['x-shopify-hmac-sha256']
    const secret = process.env.SHOPIFY_WEBHOOK_SECRET

    if (!hmac || !secret) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const digest = crypto
      .createHmac('sha256', secret)
      .update(rawBody)
      .digest('base64')

    const digestBuffer = Buffer.from(digest)
    const hmacBuffer = Buffer.from(hmac)

    if (digestBuffer.length !== hmacBuffer.length ||
        !crypto.timingSafeEqual(digestBuffer, hmacBuffer)) {
      console.log('HMAC verification failed')
      return res.status(401).json({ error: 'Unauthorized' })
    }

    // Respond immediately
    res.status(200).send('ok')

    // Process after response
    const order = JSON.parse(rawBody.toString())
    const shopDomain = req.headers['x-shopify-shop-domain']

    console.log('Fulfillment webhook received for order:', order.name, 'shop:', shopDomain)

    const fulfillment = order.fulfillments && order.fulfillments[0]
    if (!fulfillment) {
      console.log('No fulfillment data for order:', order.name)
      return
    }

    const trackingNumber = fulfillment.tracking_number
    const trackingCompany = fulfillment.tracking_company
    const trackingUrl = fulfillment.tracking_url

    if (!trackingNumber && !trackingUrl) {
      console.log('No tracking info for order:', order.name)
      return
    }

    const customerPhone = order.shipping_address?.phone ||
                          order.billing_address?.phone ||
                          order.customer?.phone

    if (!customerPhone) {
      console.log('No phone number for order:', order.name)
      return
    }

    const customerName = order.shipping_address?.name ||
                         (order.customer
                           ? (order.customer.first_name + ' ' + order.customer.last_name).trim()
                           : 'Customer')

    await db.query(
      `INSERT INTO shipping_notifications
       (shop_domain, order_id, order_name, customer_phone, courier, tracking_number)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (shop_domain, order_id) DO NOTHING`,
      [shopDomain, String(order.id), order.name, customerPhone, trackingCompany, trackingNumber]
    )

    await fulfillmentQueue.add({
      shopDomain,
      orderId: String(order.id),
      orderName: order.name,
      customerName,
      customerPhone,
      courier: trackingCompany,
      trackingNumber,
      trackingUrl
    })

    console.log('Fulfillment notification queued for order:', order.name, customerPhone)

  } catch (err) {
    console.error('Failed to handle orders/fulfilled webhook:', err)
  }
})

router.post('/checkouts/create', express.raw({ type: '*/*' }), async (req, res) => {
  try {
    // req.body must be a Buffer here
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(JSON.stringify(req.body))

    const hmac = req.headers['x-shopify-hmac-sha256']
    const secret = process.env.SHOPIFY_WEBHOOK_SECRET

    if (!hmac || !secret) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const digest = crypto
      .createHmac('sha256', secret)
      .update(rawBody)
      .digest('base64')

    const digestBuffer = Buffer.from(digest)
    const hmacBuffer = Buffer.from(hmac)

    if (digestBuffer.length !== hmacBuffer.length ||
        !crypto.timingSafeEqual(digestBuffer, hmacBuffer)) {
      console.log('HMAC verification failed')
      return res.status(401).json({ error: 'Unauthorized' })
    }

    // Respond immediately
    res.status(200).send('ok')

    // Process after response
    const checkout = JSON.parse(rawBody.toString())
    const shopDomain = req.headers['x-shopify-shop-domain']

    console.log('Checkout webhook received:', checkout.id, 'shop:', shopDomain)

    const hasMarketingConsent =
      checkout.buyer_accepts_marketing === true ||
      checkout.sms_marketing_consent?.state === 'subscribed'

    if (!hasMarketingConsent) {
      console.log('No marketing consent, skipping')
      return
    }

    const customerPhone = checkout.phone || checkout.shipping_address?.phone

    if (!customerPhone) {
      console.log('No phone number for checkout:', checkout.id)
      return
    }

    const customerName = checkout.shipping_address?.name || checkout.email

    const lineItems = checkout.line_items || []
    const itemsSummary = lineItems
      .map(item => `${item.name} x ${item.quantity}`)
      .join(', ')

    const checkoutUrl = checkout.abandoned_checkout_url ||
                        `https://${shopDomain}/${checkout.token ? `${checkout.token}` : ''}`

    await db.query(
      `INSERT INTO abandoned_checkouts
       (shop_domain, checkout_id, customer_name, customer_phone, items_summary, checkout_url, total_price, marketing_consent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (shop_domain, checkout_id) DO NOTHING`,
      [shopDomain, String(checkout.id), customerName, customerPhone, itemsSummary, checkoutUrl, checkout.total_price, true]
    )

    console.log('Abandoned checkout recorded:', checkout.id, customerPhone)

  } catch (err) {
    console.error('Failed to handle checkouts/create webhook:', err)
  }
})

router.post('/customers/data_request', express.raw({ type: '*/*' }), async (req, res) => {
  try {
    // req.body must be a Buffer here
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(JSON.stringify(req.body))

    if (!verifyShopifyHmac(rawBody, req.headers['x-shopify-hmac-sha256'])) {
      console.log('HMAC verification failed')
      return res.status(401).json({ error: 'Unauthorized' })
    }

    // Respond immediately
    res.status(200).send('ok')

    // Process after response
    await processDataRequest(JSON.parse(rawBody.toString()))
  } catch (err) {
    console.error('Failed to handle customers/data_request webhook:', err)
  }
})

router.post('/customers/redact', express.raw({ type: '*/*' }), async (req, res) => {
  try {
    // req.body must be a Buffer here
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(JSON.stringify(req.body))

    if (!verifyShopifyHmac(rawBody, req.headers['x-shopify-hmac-sha256'])) {
      console.log('HMAC verification failed')
      return res.status(401).json({ error: 'Unauthorized' })
    }

    // Respond immediately
    res.status(200).send('ok')

    // Process after response
    await processCustomersRedact(JSON.parse(rawBody.toString()))
  } catch (err) {
    console.error('Failed to handle customers/redact webhook:', err)
  }
})

router.post('/shop/redact', express.raw({ type: '*/*' }), async (req, res) => {
  try {
    // req.body must be a Buffer here
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(JSON.stringify(req.body))

    if (!verifyShopifyHmac(rawBody, req.headers['x-shopify-hmac-sha256'])) {
      console.log('HMAC verification failed')
      return res.status(401).json({ error: 'Unauthorized' })
    }

    // Respond immediately
    res.status(200).send('ok')

    // Process after response
    await processShopRedact(JSON.parse(rawBody.toString()))
  } catch (err) {
    console.error('Failed to handle shop/redact webhook:', err)
  }
})

// Shopify's compliance_topics config (shopify.app.toml) sends all three GDPR
// topics to this single URI, routed by the X-Shopify-Topic header. The
// per-topic routes above stay in place too, since Shopify's automated
// compliance checker has been reported to probe those specific paths.
router.post('/compliance', express.raw({ type: '*/*' }), async (req, res) => {
  try {
    // req.body must be a Buffer here
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(JSON.stringify(req.body))

    if (!verifyShopifyHmac(rawBody, req.headers['x-shopify-hmac-sha256'])) {
      console.log('HMAC verification failed')
      return res.status(401).json({ error: 'Unauthorized' })
    }

    // Respond immediately
    res.status(200).send('ok')

    // Process after response
    const topic = req.headers['x-shopify-topic']
    const payload = JSON.parse(rawBody.toString())

    if (topic === 'customers/data_request') {
      await processDataRequest(payload)
    } else if (topic === 'customers/redact') {
      await processCustomersRedact(payload)
    } else if (topic === 'shop/redact') {
      await processShopRedact(payload)
    } else {
      console.error('Unrecognized compliance topic:', topic)
    }
  } catch (err) {
    console.error('Failed to handle compliance webhook:', err)
  }
})

module.exports = { router, startAllSessions, handleReply };
