const express = require('express');
const crypto = require('crypto');
const cookieParser = require('cookie-parser');
const db = require('../models/db');
const whatsapp = require('../services/whatsapp');

const router = express.Router();

router.use(express.urlencoded({ extended: true }));
router.use(cookieParser());

const ADMIN_COOKIE_NAME = 'admin_key';
const ADMIN_COOKIE_MAX_AGE_MS = 4 * 60 * 60 * 1000; // 4 hours

function matchesSecret(candidate, secret) {
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  const candidateBuf = Buffer.from(candidate);
  const secretBuf = Buffer.from(secret);
  if (candidateBuf.length !== secretBuf.length) return false;
  return crypto.timingSafeEqual(candidateBuf, secretBuf);
}

function checkAdminAuth(req, res, next) {
  try {
    const adminSecret = process.env.ADMIN_SECRET;
    if (!adminSecret) {
      res.status(500).send('Admin panel not configured');
      return;
    }

    const cookieKey = req.cookies && req.cookies[ADMIN_COOKIE_NAME];
    if (matchesSecret(cookieKey, adminSecret)) {
      next();
      return;
    }

    const queryKey = typeof req.query.key === 'string' ? req.query.key : (req.body && req.body.key) || '';
    if (matchesSecret(queryKey, adminSecret)) {
      res.cookie(ADMIN_COOKIE_NAME, adminSecret, {
        httpOnly: true,
        secure: true,
        sameSite: 'strict',
        maxAge: ADMIN_COOKIE_MAX_AGE_MS,
      });
      next();
      return;
    }

    res.status(401).send('Unauthorized');
  } catch (err) {
    console.error('Admin auth error:', err.message);
    res.status(401).send('Unauthorized');
  }
}

router.use(checkAdminAuth);

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

router.get('/', async (req, res) => {
  try {
    // checkAdminAuth has already verified the request (via cookie or query key),
    // so the real key is always the configured secret - use it for forms/redirects
    // regardless of which auth path the request came in on.
    const key = process.env.ADMIN_SECRET;

    const merchantsResult = await db.query(
      `SELECT m.shop_domain, m.plan, m.plan_manually_set, m.installed_at, m.is_active,
              ms.whatsapp_connected
       FROM merchants m
       LEFT JOIN merchant_settings ms ON ms.shop_domain = m.shop_domain
       ORDER BY m.installed_at DESC`
    );

    const merchants = [];
    let totalMessagesThisMonth = 0;
    let connectedCount = 0;

    for (const row of merchantsResult.rows) {
      const usage = await db.getCurrentUsage(row.shop_domain);
      if (usage) {
        totalMessagesThisMonth += usage.used;
      }
      if (row.whatsapp_connected) {
        connectedCount += 1;
      }
      merchants.push({
        shopDomain: row.shop_domain,
        plan: row.plan,
        planManuallySet: row.plan_manually_set,
        installedAt: row.installed_at,
        isActive: row.is_active,
        whatsappConnected: row.whatsapp_connected,
        usage,
      });
    }

    const totalMerchants = merchants.length;

    const rowsHtml = merchants.map((m) => {
      const installedAt = m.installedAt ? new Date(m.installedAt).toLocaleDateString() : '-';
      const usageText = m.usage
        ? `${m.usage.used} / ${m.usage.limit === null ? 'unlimited' : m.usage.limit}`
        : '0 / -';
      const whatsappBadge = m.whatsappConnected
        ? '<span class="badge badge-green">Connected</span>'
        : '<span class="badge badge-grey">Disconnected</span>';
      const planLabel = escapeHtml(m.plan) + (m.planManuallySet ? ' <span class="manual-note">(manual)</span>' : '');
      const shopDomainEsc = escapeHtml(m.shopDomain);
      const keyEsc = escapeHtml(key);

      return `
        <tr>
          <td>${shopDomainEsc}</td>
          <td>${installedAt}</td>
          <td>${planLabel}</td>
          <td>${escapeHtml(usageText)}</td>
          <td>${whatsappBadge}</td>
          <td>
            <form class="inline-form" method="POST" action="/admin/set-plan">
              <input type="hidden" name="key" value="${keyEsc}">
              <input type="hidden" name="shopDomain" value="${shopDomainEsc}">
              <select name="plan">
                <option value="free" ${m.plan === 'free' ? 'selected' : ''}>free</option>
                <option value="starter" ${m.plan === 'starter' ? 'selected' : ''}>starter</option>
                <option value="ultimate" ${m.plan === 'ultimate' ? 'selected' : ''}>ultimate</option>
              </select>
              <button type="submit">Set Plan</button>
            </form>
            <form class="inline-form" method="POST" action="/admin/disconnect-whatsapp">
              <input type="hidden" name="key" value="${keyEsc}">
              <input type="hidden" name="shopDomain" value="${shopDomainEsc}">
              <button type="submit" class="btn-danger">Disconnect WhatsApp</button>
            </form>
          </td>
        </tr>`;
    }).join('\n');

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Big Help Admin</title>
<style>
  body {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
    background: #f5f6f8;
    color: #1a1a1a;
    margin: 0;
    padding: 24px;
  }
  h1 {
    font-size: 20px;
    margin: 0 0 16px 0;
  }
  .stats {
    display: flex;
    gap: 16px;
    margin-bottom: 24px;
  }
  .stat-card {
    background: #fff;
    border: 1px solid #e0e0e0;
    border-radius: 8px;
    padding: 16px 20px;
    min-width: 160px;
  }
  .stat-card .label {
    font-size: 12px;
    color: #666;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  .stat-card .value {
    font-size: 24px;
    font-weight: 600;
    margin-top: 4px;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    background: #fff;
    border: 1px solid #e0e0e0;
    border-radius: 8px;
    overflow: hidden;
  }
  th, td {
    text-align: left;
    padding: 10px 12px;
    border-bottom: 1px solid #eee;
    font-size: 14px;
    vertical-align: middle;
  }
  th {
    background: #fafafa;
    font-weight: 600;
    color: #444;
  }
  tr:last-child td {
    border-bottom: none;
  }
  .badge {
    display: inline-block;
    padding: 2px 10px;
    border-radius: 12px;
    font-size: 12px;
    font-weight: 600;
    color: #fff;
  }
  .badge-green {
    background: #2e7d32;
  }
  .badge-grey {
    background: #9e9e9e;
  }
  .manual-note {
    color: #888;
    font-size: 12px;
  }
  .inline-form {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin: 2px 4px 2px 0;
  }
  select, button {
    font-size: 13px;
    padding: 4px 8px;
    border-radius: 4px;
    border: 1px solid #ccc;
  }
  button {
    background: #f0f0f0;
    cursor: pointer;
  }
  button:hover {
    background: #e5e5e5;
  }
  .btn-danger {
    color: #b00020;
  }
</style>
</head>
<body>
  <h1>Big Help — Admin Panel</h1>
  <div class="stats">
    <div class="stat-card">
      <div class="label">Total Merchants</div>
      <div class="value">${totalMerchants}</div>
    </div>
    <div class="stat-card">
      <div class="label">WhatsApp Connected</div>
      <div class="value">${connectedCount}</div>
    </div>
    <div class="stat-card">
      <div class="label">Messages Sent (This Month)</div>
      <div class="value">${totalMessagesThisMonth}</div>
    </div>
  </div>
  <table>
    <thead>
      <tr>
        <th>Shop Domain</th>
        <th>Installed</th>
        <th>Plan</th>
        <th>Usage</th>
        <th>WhatsApp</th>
        <th>Actions</th>
      </tr>
    </thead>
    <tbody>
      ${rowsHtml}
    </tbody>
  </table>
</body>
</html>`;

    res.status(200).send(html);
  } catch (err) {
    console.error('Failed to render admin panel:', err.message);
    res.status(500).send('Internal server error');
  }
});

router.post('/set-plan', async (req, res) => {
  try {
    const { shopDomain, plan, key } = req.body;
    const validPlans = ['free', 'starter', 'ultimate'];

    if (!shopDomain || !validPlans.includes(plan)) {
      res.status(400).send('Invalid plan or shop domain');
      return;
    }

    await db.query(
      `UPDATE merchants SET plan = $1, plan_manually_set = true, current_period_start = NOW() WHERE shop_domain = $2`,
      [plan, shopDomain]
    );

    res.redirect('/admin?key=' + encodeURIComponent(key));
  } catch (err) {
    console.error('Failed to set plan:', err.message);
    res.status(500).send('Internal server error');
  }
});

router.post('/disconnect-whatsapp', async (req, res) => {
  try {
    const { shopDomain, key } = req.body;

    if (!shopDomain) {
      res.status(400).send('Missing shop domain');
      return;
    }

    await whatsapp.disconnect(shopDomain);

    await db.query(
      `UPDATE merchant_settings SET whatsapp_connected = false WHERE shop_domain = $1`,
      [shopDomain]
    );

    res.redirect('/admin?key=' + encodeURIComponent(key));
  } catch (err) {
    console.error('Failed to disconnect whatsapp:', err.message);
    res.status(500).send('Internal server error');
  }
});

module.exports = router;
