const db = require('../models/db');
const whatsapp = require('../services/whatsapp');

async function processConfirmation(job) {
  const { shopDomain, confirmationId } = job.data;

  try {
    const settingsResult = await db.query(
      `SELECT ms.*, m.access_token
       FROM merchant_settings ms
       JOIN merchants m ON m.shop_domain = ms.shop_domain
       WHERE ms.shop_domain = $1`,
      [shopDomain]
    );

    const settings = settingsResult.rows[0];
    if (!settings || !settings.whatsapp_connected) {
      return;
    }

    const confResult = await db.query(
      `SELECT * FROM confirmations WHERE id = $1`,
      [confirmationId]
    );
    const confirmation = confResult.rows[0];
    if (!confirmation) {
      return;
    }

    const message = settings.message_template
      .replace('{{name}}', confirmation.customer_name || '')
      .replace('{{order}}', confirmation.order_name || '')
      .replace('{{amount}}', confirmation.amount || '');

    const { messageId } = await whatsapp.sendMessage(
      shopDomain,
      confirmation.customer_phone,
      message
    );

    await db.query(
      `UPDATE confirmations
       SET wa_message_id = $1, wa_status = 'sent', wa_sent_at = NOW(), updated_at = NOW()
       WHERE id = $2`,
      [messageId, confirmationId]
    );
  } catch (err) {
    console.error('Failed to process confirmation job:', err);
    throw err;
  }
}

module.exports = processConfirmation;
