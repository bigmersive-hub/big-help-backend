const Queue = require('bull');

const confirmationQueue = new Queue('confirmations', process.env.REDIS_URL);

confirmationQueue.on('failed', (job, err) => {
  console.error(`Job ${job.id} failed:`, err);
});

confirmationQueue.on('completed', (job) => {
  console.log(`Job ${job.id} completed`);
});

const fulfillmentQueue = new Queue('fulfillment-notifications', process.env.REDIS_URL);

fulfillmentQueue.on('failed', (job, err) => {
  console.error('Fulfillment job failed:', job.id, err.message);
});

fulfillmentQueue.on('completed', (job) => {
  console.log('Fulfillment job done:', job.id);
});

module.exports = { queue: confirmationQueue, fulfillmentQueue };
