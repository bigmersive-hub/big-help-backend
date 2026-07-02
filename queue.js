const Queue = require('bull');

const confirmationQueue = new Queue('confirmations', process.env.REDIS_URL);

confirmationQueue.on('failed', (job, err) => {
  console.error(`Job ${job.id} failed:`, err);
});

confirmationQueue.on('completed', (job) => {
  console.log(`Job ${job.id} completed`);
});

module.exports = confirmationQueue;
