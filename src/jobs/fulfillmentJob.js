const db = require('../models/db');
const whatsapp = require('../services/whatsapp');
const { fulfillmentQueue, voiceNoteQueue } = require('../../queue');

const TRACKING_URL_BUILDERS = {
  leopards: (trackingNumber) => `https://leopardscourier.com/leopards-track-and-trace/?tracking_no=${trackingNumber}`,
  tcs: (trackingNumber) => `https://www.tcs.com.pk/tracking.php?tcs_id=${trackingNumber}`,
  'm&p': (trackingNumber) => `https://mp.pk/tracking?cn=${trackingNumber}`,
  blueex: (trackingNumber) => `https://blueex.pk/track/${trackingNumber}`,
  postex: (trackingNumber) => `https://postex.pk/tracking?tracking_no=${trackingNumber}`,
  trax: (trackingNumber) => `https://app.trax.pk/track/${trackingNumber}`,
};

function buildTrackingUrl(courier, trackingNumber, fallbackUrl) {
  const builder = courier ? TRACKING_URL_BUILDERS[courier.toLowerCase()] : null;
  if (builder && trackingNumber) {
    return builder(trackingNumber);
  }
  return fallbackUrl || '';
}

async function processFulfillment(job) {
  const { shopDomain, orderId, orderName, customerName, customerPhone, courier, trackingNumber, trackingUrl, delayApplied } = job.data;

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

    if (!settings.shipping_notification_enabled) {
      console.log('Fulfillment notifications disabled for', shopDomain, ', skipping');
      return;
    }

    const delayMinutes = settings.fulfillment_delay_minutes || 0;

    if (delayMinutes > 0 && !delayApplied) {
      await fulfillmentQueue.add(
        { ...job.data, delayApplied: true },
        { delay: delayMinutes * 60 * 1000 }
      );
      console.log('Delaying fulfillment notification for order', orderName, 'by', delayMinutes, 'minute(s)');
      return;
    }

    const usage = await db.getCurrentUsage(shopDomain);
    if (usage && usage.isOverLimit) {
      console.log('Merchant', shopDomain, 'is over plan limit (', usage.used, '/', usage.limit, ') - skipping send');
      return;
    }

    const finalTrackingUrl = buildTrackingUrl(courier, trackingNumber, trackingUrl);

    const message = settings.shipping_message_template
      .replace('{{name}}', customerName || '')
      .replace('{{order}}', orderName || '')
      .replace('{{courier}}', courier || '')
      .replace('{{tracking}}', trackingNumber || '')
      .replace('{{tracking_url}}', finalTrackingUrl)
      .replace('{{items}}', '');

    await whatsapp.sendMessage(shopDomain, customerPhone, message);

    await db.recordMessageUsage(shopDomain, 'shipping_notification');

    await db.query(
      `UPDATE shipping_notifications SET wa_status = 'sent' WHERE shop_domain = $1 AND order_id = $2`,
      [shopDomain, orderId]
    );

    try {
      const delayMs = (settings.voice_note_delivery_days_after_dispatch || 2) * 24 * 60 * 60 * 1000;
      await voiceNoteQueue.add(
        { shopDomain, orderId, orderName, customerPhone, slot: 'delivery' },
        { delay: delayMs }
      );
    } catch (err) {
      console.error('Failed to queue delivery voice note:', err.message);
    }

    console.log('Fulfillment WhatsApp sent for order ' + orderName + ' to ' + customerPhone);
  } catch (err) {
    console.error('Failed to process fulfillment job:', err);
    throw err;
  }
}

module.exports = processFulfillment;
