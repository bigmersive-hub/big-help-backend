const axios = require('axios');

const API_VERSION = '2024-01';

async function tagOrder(shopDomain, orderId, tag, accessToken) {
  try {
    await axios.put(
      `https://${shopDomain}/admin/api/${API_VERSION}/orders/${orderId}.json`,
      { order: { id: Number(orderId), tags: tag } },
      {
        headers: {
          'X-Shopify-Access-Token': accessToken,
          'Content-Type': 'application/json',
        },
      }
    );
    console.log(`Tagged order ${orderId} on ${shopDomain} with "${tag}"`);
  } catch (err) {
    console.error(
      `Failed to tag order ${orderId} on ${shopDomain}:`,
      err.response ? err.response.data : err.message
    );
  }
}

async function registerWebhook(shopDomain, accessToken, appUrl) {
  try {
    await axios.post(
      `https://${shopDomain}/admin/api/${API_VERSION}/webhooks.json`,
      {
        webhook: {
          topic: 'orders/create',
          address: `${appUrl}/webhooks/orders/create`,
          format: 'json',
        },
      },
      {
        headers: {
          'X-Shopify-Access-Token': accessToken,
          'Content-Type': 'application/json',
        },
      }
    );
    console.log(`Registered orders/create webhook for ${shopDomain}`);
  } catch (err) {
    if (err.response && err.response.status === 422) {
      console.log('webhook already exists');
      return;
    }
    console.error(
      `Failed to register webhook for ${shopDomain}:`,
      err.response ? err.response.data : err.message
    );
  }
}

async function getShop(shopDomain, accessToken) {
  const res = await axios.get(
    `https://${shopDomain}/admin/api/${API_VERSION}/shop.json`,
    {
      headers: {
        'X-Shopify-Access-Token': accessToken,
      },
    }
  );
  return res.data.shop;
}

module.exports = {
  tagOrder,
  registerWebhook,
  getShop,
};
