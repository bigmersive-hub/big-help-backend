const express = require('express');
const crypto = require('crypto');
const axios = require('axios');
const db = require('../models/db');
const shopify = require('../services/shopify');

const router = express.Router();

const SHOP_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$/;
const STATE_TTL_MS = 10 * 60 * 1000;

const pendingStates = new Map();

function cleanupExpiredStates() {
  const now = Date.now();
  for (const [state, expiresAt] of pendingStates.entries()) {
    if (expiresAt < now) {
      pendingStates.delete(state);
    }
  }
}

router.get('/', (req, res) => {
  try {
    const shop = req.query.shop;

    if (!shop || !SHOP_REGEX.test(shop)) {
      return res.status(400).send('Invalid shop parameter');
    }

    cleanupExpiredStates();

    const state = crypto.randomBytes(16).toString('hex');
    pendingStates.set(state, Date.now() + STATE_TTL_MS);

    const redirectUri = `${process.env.APP_URL}/auth/callback`;
    const scopes = 'write_orders,read_orders,read_customers';

    const installUrl =
      `https://${shop}/admin/oauth/authorize` +
      `?client_id=${process.env.SHOPIFY_CLIENT_ID}` +
      `&scope=${encodeURIComponent(scopes)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&state=${state}`;

    res.redirect(installUrl);
  } catch (err) {
    console.error('Failed to start OAuth flow:', err);
    res.status(500).send('Internal server error');
  }
});

router.get('/callback', async (req, res) => {
  try {
    const { shop, code, state, hmac } = req.query;

    if (!shop || !code || !state || !hmac) {
      return res.status(400).send('Missing required parameters');
    }

    cleanupExpiredStates();

    const expiresAt = pendingStates.get(state);
    if (!expiresAt || expiresAt < Date.now()) {
      return res.status(400).send('Invalid or expired state');
    }
    pendingStates.delete(state);

    const params = { ...req.query };
    delete params.hmac;
    delete params.signature;

    const message = Object.keys(params)
      .sort()
      .map((key) => `${key}=${params[key]}`)
      .join('&');

    const digest = crypto
      .createHmac('sha256', process.env.SHOPIFY_CLIENT_SECRET)
      .update(message)
      .digest('hex');

    const digestBuffer = Buffer.from(digest);
    const hmacBuffer = Buffer.from(hmac);

    const valid =
      digestBuffer.length === hmacBuffer.length &&
      crypto.timingSafeEqual(digestBuffer, hmacBuffer);

    if (!valid) {
      return res.status(401).send('Invalid HMAC');
    }

    const tokenResponse = await axios.post(
      `https://${shop}/admin/oauth/access_token`,
      {
        client_id: process.env.SHOPIFY_CLIENT_ID,
        client_secret: process.env.SHOPIFY_CLIENT_SECRET,
        code,
      }
    );

    const accessToken = tokenResponse.data.access_token;

    const shopInfo = await shopify.getShop(shop, accessToken);

    await db.query(
      `INSERT INTO merchants (shop_domain, access_token, shop_name)
       VALUES ($1, $2, $3)
       ON CONFLICT (shop_domain)
       DO UPDATE SET access_token = $2, shop_name = $3`,
      [shop, accessToken, shopInfo.name]
    );

    await db.query(
      `INSERT INTO merchant_settings (shop_domain)
       VALUES ($1)
       ON CONFLICT (shop_domain) DO NOTHING`,
      [shop]
    );

    await shopify.registerWebhook(shop, accessToken, process.env.APP_URL);
    await shopify.registerWebhook(shop, accessToken, process.env.APP_URL, 'orders/fulfilled');
    await shopify.registerWebhook(shop, accessToken, process.env.APP_URL, 'checkouts/create');
    await shopify.registerWebhook(shop, accessToken, process.env.APP_URL, 'customers/data_request');
    await shopify.registerWebhook(shop, accessToken, process.env.APP_URL, 'customers/redact');
    await shopify.registerWebhook(shop, accessToken, process.env.APP_URL, 'shop/redact');

    res.redirect(`https://${shop}/admin/apps/${process.env.SHOPIFY_CLIENT_ID}`);
  } catch (err) {
    console.error('Failed to handle OAuth callback:', err);
    res.status(500).send('Internal server error');
  }
});

router.post('/register', async (req, res) => {
  try {
    const internalSecret = req.get('X-Internal-Secret');
    if (!internalSecret || internalSecret !== process.env.SESSION_SECRET) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { shop, accessToken } = req.body || {};

    if (!shop || !SHOP_REGEX.test(shop) || !accessToken) {
      return res.status(400).json({ error: 'Missing or invalid shop/accessToken' });
    }

    const shopInfo = await shopify.getShop(shop, accessToken);

    await db.query(
      `INSERT INTO merchants (shop_domain, access_token, shop_name)
       VALUES ($1, $2, $3)
       ON CONFLICT (shop_domain)
       DO UPDATE SET access_token = $2, shop_name = $3`,
      [shop, accessToken, shopInfo.name]
    );

    await db.query(
      `INSERT INTO merchant_settings (shop_domain)
       VALUES ($1)
       ON CONFLICT (shop_domain) DO NOTHING`,
      [shop]
    );

    await shopify.registerWebhook(shop, accessToken, process.env.APP_URL);
    await shopify.registerWebhook(shop, accessToken, process.env.APP_URL, 'orders/fulfilled');
    await shopify.registerWebhook(shop, accessToken, process.env.APP_URL, 'checkouts/create');
    await shopify.registerWebhook(shop, accessToken, process.env.APP_URL, 'customers/data_request');
    await shopify.registerWebhook(shop, accessToken, process.env.APP_URL, 'customers/redact');
    await shopify.registerWebhook(shop, accessToken, process.env.APP_URL, 'shop/redact');

    res.json({ success: true });
  } catch (err) {
    console.error('Failed to register merchant:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/billing/callback', async (req, res) => {
  try {
    const { shop, plan } = req.query;

    if (!shop || !plan) {
      return res.status(400).send('Missing required parameters');
    }

    await db.query(
      `UPDATE merchants SET plan = $1, current_period_start = NOW() WHERE shop_domain = $2`,
      [plan, shop]
    );

    res.redirect(`https://${shop}/admin/apps/${process.env.SHOPIFY_CLIENT_ID}/app/plans`);
  } catch (err) {
    console.error('Failed to handle billing callback:', err);
    res.status(500).send('Internal server error');
  }
});

module.exports = router;
