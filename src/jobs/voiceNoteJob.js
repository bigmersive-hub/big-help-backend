async function processVoiceNote(job) {
  const { shopDomain, orderId, orderName, customerPhone, slot } = job.data;
  const db = require('../models/db');
  const whatsapp = require('../services/whatsapp');

  try {
    const { rows } = await db.query(
      `SELECT ms.*, m.access_token FROM merchant_settings ms
       JOIN merchants m ON m.shop_domain = ms.shop_domain
       WHERE ms.shop_domain = $1`,
      [shopDomain]
    );
    const settings = rows[0];
    if (!settings) return;

    const enabledCol = slot === 'confirmation' ? 'voice_note_confirmation_enabled' : 'voice_note_delivery_enabled';
    const pathCol = slot === 'confirmation' ? 'voice_note_confirmation_path' : 'voice_note_delivery_path';

    if (!settings[enabledCol]) {
      console.log('Voice note slot', slot, 'disabled for', shopDomain, '- skipping');
      return;
    }
    if (!settings[pathCol]) {
      console.log('No voice note file for slot', slot, 'on', shopDomain, '- skipping');
      return;
    }
    if (!settings.whatsapp_connected) {
      console.log('WhatsApp not connected for', shopDomain, '- skipping voice note');
      return;
    }

    const usage = await db.getCurrentUsage(shopDomain);
    if (usage && usage.isOverLimit) {
      console.log('Merchant', shopDomain, 'over plan limit - skipping voice note');
      return;
    }

    await whatsapp.sendVoiceNote(shopDomain, customerPhone, settings[pathCol]);
    await db.recordMessageUsage(shopDomain, 'voice_note_' + slot);
    console.log('Voice note (' + slot + ') sent for order', orderName, 'to', customerPhone);
  } catch (err) {
    console.error('Failed to send voice note for order', orderName, ':', err.message);
  }
}

module.exports = processVoiceNote;
