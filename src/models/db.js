const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

async function query(text, params) {
  return pool.query(text, params);
}

async function initDB() {
  await query(`
    CREATE TABLE IF NOT EXISTS merchants (
      id SERIAL PRIMARY KEY,
      shop_domain VARCHAR(255) UNIQUE NOT NULL,
      access_token TEXT NOT NULL,
      shop_name VARCHAR(255),
      is_active BOOLEAN DEFAULT true,
      installed_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await query(`ALTER TABLE merchants ADD COLUMN IF NOT EXISTS plan VARCHAR(20) DEFAULT 'free'`);
  await query(`ALTER TABLE merchants ADD COLUMN IF NOT EXISTS shopify_charge_id VARCHAR(255)`);
  await query(`ALTER TABLE merchants ADD COLUMN IF NOT EXISTS current_period_start TIMESTAMP DEFAULT NOW()`);
  await query(`ALTER TABLE merchants ADD COLUMN IF NOT EXISTS plan_manually_set BOOLEAN DEFAULT false`);

  await query(`
    CREATE TABLE IF NOT EXISTS merchant_settings (
      id SERIAL PRIMARY KEY,
      shop_domain VARCHAR(255) UNIQUE NOT NULL REFERENCES merchants(shop_domain) ON DELETE CASCADE,
      whatsapp_connected BOOLEAN DEFAULT false,
      whatsapp_phone VARCHAR(50),
      message_template TEXT DEFAULT 'Salam *{{name}}*! 🙏

Shukriya aapne humein order karne ke liye intekhab kiya.

Order Number: *{{order}}*

Items: {{items}}
Amount: *PKR {{amount}}*

Address: {{address}}
City: {{city}}

Order 1 se 5 working days mein deliver ho jayega 🚚

Order *confirm* karne ke liye ✅ *YES* likh kar bhejein
Order *cancel* karne ke liye ❌ *NO* likh kar bhejein

Aapki support hamesha hamari priority hai! 💚',
      no_response_hours INTEGER DEFAULT 24,
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await query(`ALTER TABLE merchant_settings ADD COLUMN IF NOT EXISTS voice_note_confirmation_enabled BOOLEAN DEFAULT false`);
  await query(`ALTER TABLE merchant_settings ADD COLUMN IF NOT EXISTS voice_note_confirmation_path TEXT`);
  await query(`ALTER TABLE merchant_settings ADD COLUMN IF NOT EXISTS voice_note_confirmation_delay_minutes INTEGER DEFAULT 5`);
  await query(`ALTER TABLE merchant_settings ADD COLUMN IF NOT EXISTS voice_note_delivery_enabled BOOLEAN DEFAULT false`);
  await query(`ALTER TABLE merchant_settings ADD COLUMN IF NOT EXISTS voice_note_delivery_path TEXT`);
  await query(`ALTER TABLE merchant_settings ADD COLUMN IF NOT EXISTS voice_note_delivery_days_after_dispatch INTEGER DEFAULT 2`);

  await query(`
    UPDATE merchant_settings
    SET message_template = 'Salam *{{name}}*! 🙏

Shukriya aapne humein order karne ke liye intekhab kiya.

Order Number: *{{order}}*

Items: {{items}}
Amount: *PKR {{amount}}*

Address: {{address}}
City: {{city}}

Order 1 se 5 working days mein deliver ho jayega 🚚

Order *confirm* karne ke liye ✅ *YES* likh kar bhejein
Order *cancel* karne ke liye ❌ *NO* likh kar bhejein

Aapki support hamesha hamari priority hai! 💚'
    WHERE message_template LIKE 'Salam%order%place ho gaya hai%'
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS confirmations (
      id SERIAL PRIMARY KEY,
      shop_domain VARCHAR(255) NOT NULL,
      order_id VARCHAR(255) NOT NULL,
      order_name VARCHAR(100),
      customer_name VARCHAR(255),
      customer_phone VARCHAR(30),
      amount DECIMAL(10,2),
      wa_message_id TEXT,
      wa_status VARCHAR(30) DEFAULT 'pending',
      wa_sent_at TIMESTAMP,
      customer_reply TEXT,
      final_status VARCHAR(30) DEFAULT 'pending',
      shopify_tagged BOOLEAN DEFAULT false,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(shop_domain, order_id)
    )
  `);

  await query(`CREATE INDEX IF NOT EXISTS idx_conf_shop ON confirmations(shop_domain)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_conf_status ON confirmations(final_status)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_conf_created ON confirmations(created_at DESC)`);

  await query(`ALTER TABLE merchant_settings ADD COLUMN IF NOT EXISTS shipping_notification_enabled BOOLEAN DEFAULT true`);
  await query(`ALTER TABLE merchant_settings ADD COLUMN IF NOT EXISTS shipping_message_template TEXT DEFAULT 'Hey *{{name}}*,

Great news — aapka order *{{order}}* pack ho kar dispatch ho gaya hai! 🚚

📍 Courier: {{courier}}
📦 Tracking Number: {{tracking}}

Track karein 👇
{{tracking_url}}

Shukriya humein choose karne ke liye! 💚'`);

  await query(`ALTER TABLE merchant_settings ADD COLUMN IF NOT EXISTS courier_name VARCHAR(50) DEFAULT 'Leopards'`);

  await query(`ALTER TABLE merchant_settings ADD COLUMN IF NOT EXISTS confirmation_delay_minutes INTEGER DEFAULT 0`);

  await query(`ALTER TABLE merchant_settings ADD COLUMN IF NOT EXISTS fulfillment_delay_minutes INTEGER DEFAULT 0`);

  await query(`ALTER TABLE merchant_settings ADD COLUMN IF NOT EXISTS abandoned_cart_enabled BOOLEAN DEFAULT false`);
  await query(`ALTER TABLE merchant_settings ADD COLUMN IF NOT EXISTS abandoned_cart_hours INTEGER DEFAULT 1`);
  await query(`ALTER TABLE merchant_settings ADD COLUMN IF NOT EXISTS abandoned_cart_template TEXT DEFAULT 'Salam *{{name}}*! 👋

Humne dekha aapne kuch items cart mein chore diye:

{{items}}

Complete karne ke liye click karein 👇
{{checkout_url}}

Koi sawal ho tou humein message karein! 💬'`);

  await query(`ALTER TABLE merchant_settings ADD COLUMN IF NOT EXISTS offers_enabled BOOLEAN DEFAULT false`);
  await query(`ALTER TABLE merchant_settings ADD COLUMN IF NOT EXISTS back_in_stock_enabled BOOLEAN DEFAULT false`);

  await query(`
    CREATE TABLE IF NOT EXISTS shipping_notifications (
      id SERIAL PRIMARY KEY,
      shop_domain VARCHAR(255) NOT NULL,
      order_id VARCHAR(255) NOT NULL,
      order_name VARCHAR(100),
      customer_phone VARCHAR(30),
      courier VARCHAR(50),
      tracking_number VARCHAR(100),
      wa_status VARCHAR(30) DEFAULT 'pending',
      sent_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(shop_domain, order_id)
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS abandoned_checkouts (
      id SERIAL PRIMARY KEY,
      shop_domain VARCHAR(255) NOT NULL,
      checkout_id VARCHAR(255) NOT NULL,
      customer_name VARCHAR(255),
      customer_phone VARCHAR(30),
      items_summary TEXT,
      checkout_url TEXT,
      total_price DECIMAL(10,2),
      marketing_consent BOOLEAN DEFAULT false,
      reminder_sent_at TIMESTAMP,
      recovered BOOLEAN DEFAULT false,
      abandoned_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(shop_domain, checkout_id)
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS broadcast_campaigns (
      id SERIAL PRIMARY KEY,
      shop_domain VARCHAR(255) NOT NULL,
      campaign_name VARCHAR(255),
      message_text TEXT,
      status VARCHAR(30) DEFAULT 'draft',
      recipients_count INTEGER DEFAULT 0,
      sent_count INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT NOW(),
      sent_at TIMESTAMP
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS stock_alert_subscriptions (
      id SERIAL PRIMARY KEY,
      shop_domain VARCHAR(255) NOT NULL,
      product_id VARCHAR(255) NOT NULL,
      variant_id VARCHAR(255),
      customer_phone VARCHAR(30),
      notified BOOLEAN DEFAULT false,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await query(`CREATE INDEX IF NOT EXISTS idx_shipping_shop ON shipping_notifications(shop_domain)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_abandoned_shop ON abandoned_checkouts(shop_domain)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_abandoned_reminder ON abandoned_checkouts(reminder_sent_at)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_stock_shop ON stock_alert_subscriptions(shop_domain)`);

  await query(`
    CREATE TABLE IF NOT EXISTS message_usage (
      id SERIAL PRIMARY KEY,
      shop_domain VARCHAR(255) NOT NULL,
      message_type VARCHAR(50) NOT NULL,
      sent_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await query(`CREATE INDEX IF NOT EXISTS idx_usage_shop_date ON message_usage(shop_domain, sent_at)`);

  await query(`
    CREATE TABLE IF NOT EXISTS poll_tracking (
      message_id VARCHAR(255) PRIMARY KEY,
      shop_domain VARCHAR(255) NOT NULL,
      order_id VARCHAR(255) NOT NULL,
      phone VARCHAR(50),
      sent_at TIMESTAMP DEFAULT NOW(),
      resolved BOOLEAN DEFAULT false
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_poll_tracking_shop ON poll_tracking(shop_domain)`);
  await query(`ALTER TABLE poll_tracking ADD COLUMN IF NOT EXISTS nudged_at TIMESTAMP`);
}

async function recordMessageUsage(shopDomain, messageType) {
  try {
    await query(
      'INSERT INTO message_usage (shop_domain, message_type) VALUES ($1, $2)',
      [shopDomain, messageType]
    );
  } catch (err) {
    console.error('Failed to record message usage:', err.message);
  }
}

const PLAN_LIMITS = {
  free: 300,
  starter: 5000,
  ultimate: Infinity
};

async function getCurrentUsage(shopDomain) {
  const merchantResult = await query(
    'SELECT plan, current_period_start FROM merchants WHERE shop_domain = $1',
    [shopDomain]
  );
  if (!merchantResult.rows.length) return null;

  const { plan, current_period_start } = merchantResult.rows[0];

  const usageResult = await query(
    'SELECT COUNT(*) as count FROM message_usage WHERE shop_domain = $1 AND sent_at >= $2',
    [shopDomain, current_period_start]
  );

  const used = parseInt(usageResult.rows[0].count, 10);
  const limit = PLAN_LIMITS[plan] || PLAN_LIMITS.free;

  return {
    plan,
    used,
    limit: limit === Infinity ? null : limit,
    remaining: limit === Infinity ? null : Math.max(0, limit - used),
    isOverLimit: limit !== Infinity && used >= limit,
    periodStart: current_period_start
  };
}

module.exports = {
  query,
  initDB,
  recordMessageUsage,
  PLAN_LIMITS,
  getCurrentUsage,
};
