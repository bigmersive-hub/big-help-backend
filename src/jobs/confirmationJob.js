const db = require('../models/db');
const whatsapp = require('../services/whatsapp');
const shopify = require('../services/shopify');
const { queue } = require('../../queue');

async function processConfirmation(job) {
  const { shopDomain, orderId, orderName, customerName, customerPhone, amount, itemsSummary, shippingAddress, shippingCity, delayApplied } = job.data;

  let settings;

  try {
    const settingsResult = await db.query(
      `SELECT ms.*, m.access_token
       FROM merchant_settings ms
       JOIN merchants m ON m.shop_domain = ms.shop_domain
       WHERE ms.shop_domain = $1`,
      [shopDomain]
    );

    settings = settingsResult.rows[0];
    if (!settings) {
      console.log('No merchant found for', shopDomain);
      return;
    }

    if (!settings.whatsapp_connected) {
      console.log('WhatsApp not connected for', shopDomain, ', skipping');
      await shopify.tagOrder(shopDomain, orderId, '⚠️ NO WhatsApp', settings.access_token);
      return;
    }

    const delayMinutes = settings.confirmation_delay_minutes || 0;

    if (delayMinutes > 0 && !delayApplied) {
      await queue.add(
        { ...job.data, delayApplied: true },
        { delay: delayMinutes * 60 * 1000 }
      );
      console.log('Delaying confirmation for order', orderName, 'by', delayMinutes, 'minute(s)');
      return;
    }

    const usage = await db.getCurrentUsage(shopDomain);
    if (usage && usage.isOverLimit) {
      console.log('Merchant', shopDomain, 'is over plan limit (', usage.used, '/', usage.limit, ') - skipping send');
      await shopify.tagOrder(shopDomain, orderId, '⚠️ NO WhatsApp', settings.access_token);
      return;
    }

    const message = settings.message_template
      .replace('{{name}}', customerName || '')
      .replace('{{order}}', orderName || '')
      .replace('{{amount}}', amount || '')
      .replace('{{items}}', itemsSummary || '')
      .replace('{{address}}', shippingAddress || '')
      .replace('{{city}}', shippingCity || '');

    const result = await whatsapp.sendConfirmationPoll(shopDomain, customerPhone, orderId, message);

    await db.recordMessageUsage(shopDomain, 'confirmation_poll');

    await shopify.tagOrder(shopDomain, orderId, '⚠️ Confirmation Pending', settings.access_token);

    await db.query(
      `UPDATE confirmations
       SET wa_message_id = $1, wa_status = 'sent', wa_sent_at = NOW(), updated_at = NOW()
       WHERE shop_domain = $2 AND order_id = $3`,
      [result.messageId, shopDomain, orderId]
    );

    console.log('WhatsApp sent for order ' + orderName + ' to ' + customerPhone);
  } catch (err) {
    console.error('Failed to process confirmation job:', err);
    try {
      await shopify.tagOrder(shopDomain, orderId, '⚠️ NO WhatsApp', settings?.access_token);
    } catch (tagErr) {
      console.error('Failed to tag order as NO WhatsApp after send failure:', tagErr.message);
    }
    throw err;
  }
}

module.exports = processConfirmation;
