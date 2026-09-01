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

async function registerWebhook(shopDomain, accessToken, appUrl, topic = 'orders/create') {
  try {
    await axios.post(
      `https://${shopDomain}/admin/api/${API_VERSION}/webhooks.json`,
      {
        webhook: {
          topic,
          address: `${appUrl}/webhooks/${topic}`,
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
    console.log(`Registered ${topic} webhook for ${shopDomain}`);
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

async function createSubscription(shopDomain, accessToken, plan, appUrl) {
  const planDetails = {
    starter: { name: 'Big Help Starter', amount: '10.00' },
    ultimate: { name: 'Big Help Ultimate', amount: '29.00' }
  };

  const details = planDetails[plan];
  if (!details) throw new Error('Invalid plan: ' + plan);

  const mutation = `
    mutation AppSubscriptionCreate($name: String!, $lineItems: [AppSubscriptionLineItemInput!]!, $returnUrl: URL!, $trialDays: Int, $test: Boolean) {
      appSubscriptionCreate(
        name: $name
        lineItems: $lineItems
        returnUrl: $returnUrl
        trialDays: $trialDays
        test: $test
      ) {
        appSubscription {
          id
        }
        confirmationUrl
        userErrors {
          field
          message
        }
      }
    }
  `;

  const variables = {
    name: details.name,
    lineItems: [{
      plan: {
        appRecurringPricingDetails: {
          price: { amount: details.amount, currencyCode: 'USD' },
          interval: 'EVERY_30_DAYS'
        }
      }
    }],
    returnUrl: `${appUrl}/auth/billing/callback?plan=${plan}&shop=${encodeURIComponent(shopDomain)}`,
    trialDays: 7,
    test: process.env.BILLING_TEST_MODE === 'true'
  };

  const response = await axios.post(
    `https://${shopDomain}/admin/api/${API_VERSION}/graphql.json`,
    { query: mutation, variables },
    { headers: { 'X-Shopify-Access-Token': accessToken, 'Content-Type': 'application/json' } }
  );

  const result = response.data.data.appSubscriptionCreate;
  if (result.userErrors && result.userErrors.length > 0) {
    throw new Error('Billing error: ' + JSON.stringify(result.userErrors));
  }

  return {
    confirmationUrl: result.confirmationUrl,
    subscriptionId: result.appSubscription.id
  };
}

module.exports = {
  tagOrder,
  registerWebhook,
  getShop,
  createSubscription,
};
