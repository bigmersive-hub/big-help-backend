require('dotenv').config();

const { queue, fulfillmentQueue } = require('./queue');
const processConfirmation = require('./src/jobs/confirmationJob');
const fulfillmentQueue_processor = require('./src/jobs/fulfillmentJob');
const db = require('./src/models/db')
const { startAllSessions } = require('./src/routes/webhooks')

async function startWorker() {
  await db.initDB()
  startAllSessions()
  console.log('Big Help worker running...')
  queue.process(5, processConfirmation)
  fulfillmentQueue.process(5, fulfillmentQueue_processor)
}

startWorker().catch(err => {
  console.error('Worker startup failed:', err)
  process.exit(1)
})
