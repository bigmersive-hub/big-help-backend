const axios = require('axios');
const db = require('../models/db');

const API_VERSION = '2024-01';

function putOrderTags(shopDomain, orderId, tag, accessToken) {
  return axios.put(
    `https://${shopDomain}/admin/api/${API_VERSION}/orders/${orderId}.json`,
    { order: { id: Number(orderId), tags: tag } },
    {
      headers: {
        'X-Shopify-Access-Token': accessToken,
        'Content-Type': 'application/json',
      },
    }
  );
}

// Background jobs can hold a token the frontend has since replaced in
// merchants.access_token, so a 401 gets one retry with the current DB token.
async function tagOrder(shopDomain, orderId, tag, accessToken) {
  try {
    await putOrderTags(shopDomain, orderId, tag, accessToken);
    console.log(`Tagged order ${orderId} on ${shopDomain} with "${tag}"`);
    return;
  } catch (err) {
    if (err.response?.status !== 401) {
      console.error(
        `Failed to tag order ${orderId} on ${shopDomain}:`,
        err.response ? err.response.data : err.message
      );
      return;
    }
  }

  try {
    const { rows } = await db.query(
      'SELECT access_token FROM merchants WHERE shop_domain = $1',
      [shopDomain]
    );
    const freshToken = rows[0]?.access_token;

    if (!freshToken) {
      console.error(`Failed to tag order ${orderId} on ${shopDomain}: got 401 and no access token found in merchants table`);
      return;
    }

    await putOrderTags(shopDomain, orderId, tag, freshToken);
    console.log(`Tagged order ${orderId} on ${shopDomain} with "${tag}" after retrying with refreshed access token`);
  } catch (err) {
    if (err.response?.status === 401) {
      console.error(
        `Failed to tag order ${orderId} on ${shopDomain}: both the original and refreshed access tokens were rejected:`,
        err.response.data
      );
    } else {
      console.error(
        `Failed to tag order ${orderId} on ${shopDomain} during token-refresh retry:`,
        err.response ? err.response.data : err.message
      );
    }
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
