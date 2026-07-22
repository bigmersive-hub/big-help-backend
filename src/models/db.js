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
}

module.exports = {
  query,
  initDB,
};
