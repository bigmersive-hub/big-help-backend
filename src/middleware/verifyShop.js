const db = require('../models/db');

async function verifyShop(req, res, next) {
  try {
    const shopDomain = req.query.shop || req.headers['x-shop-domain'];

    if (!shopDomain) {
      return res.status(400).json({ error: 'Missing shop parameter' });
    }

    const result = await db.query(
      `SELECT * FROM merchants WHERE shop_domain = $1 AND is_active = true`,
      [shopDomain]
    );

    const merchant = result.rows[0];
    if (!merchant) {
      return res.status(401).json({ error: 'Unknown or inactive shop' });
    }

    req.merchant = merchant;
    next();
  } catch (err) {
    console.error('Failed to verify shop:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
}

module.exports = verifyShop;
