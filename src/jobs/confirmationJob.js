const db = require('../models/db');
const whatsapp = require('../services/whatsapp');

async function processConfirmation(job) {
  const { shopDomain, orderId, orderName, customerName, customerPhone, amount, itemsSummary, shippingAddress, shippingCity } = job.data;

  try {
    const settingsResult = await db.query(
      `SELECT ms.*, m.access_token
       FROM merchant_settings ms
       JOIN merchants m ON m.shop_domain = ms.shop_domain
       WHERE ms.shop_domain = $1`,
      [shopDomain]
    );

    const settings = settingsResult.rows[0];
    if (!settings) {
      console.log('No merchant found for', shopDomain);
      return;
    }

    if (!settings.whatsapp_connected) {
      console.log('WhatsApp not connected for', shopDomain, ', skipping');
      return;
    }

    const message = settings.message_template
      .replace('{{name}}', customerName || '')
      .replace('{{order}}', orderName || '')
      .replace('{{amount}}', amount || '')
      .replace('{{items}}', itemsSummary || '')
      .replace('{{address}}', shippingAddress || '')
      .replace('{{city}}', shippingCity || '');

    const { messageId } = await whatsapp.sendMessage(
      shopDomain,
      customerPhone,
      message
    );

    await db.query(
      `UPDATE confirmations
       SET wa_message_id = $1, wa_status = 'sent', wa_sent_at = NOW(), updated_at = NOW()
       WHERE shop_domain = $2 AND order_id = $3`,
      [messageId, shopDomain, orderId]
    );

    console.log('WhatsApp sent for order ' + orderName + ' to ' + customerPhone);
  } catch (err) {
    console.error('Failed to process confirmation job:', err);
    throw err;
  }
}

module.exports = processConfirmation;
