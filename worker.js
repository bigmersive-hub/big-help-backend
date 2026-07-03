require('dotenv').config();

const queue = require('./queue');
const processConfirmation = require('./src/jobs/confirmationJob');
const db = require('./src/models/db')
const whatsapp = require('./src/services/whatsapp')
const { handleReply } = require('./src/routes/webhooks')

async function startWorker() {
  await db.initDB()
  await whatsapp.restoreAllSessions(db, (shopDomain, phone, text) => {
    handleReply(shopDomain, phone, text)
  })
  console.log('Big Help worker running...')
  queue.process(5, processConfirmation)
}

startWorker().catch(err => {
  console.error('Worker startup failed:', err)
  process.exit(1)
})
