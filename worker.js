require('dotenv').config();

const queue = require('./queue');
const processConfirmation = require('./src/jobs/confirmationJob');

queue.process(5, processConfirmation);

console.log('Big Help worker running');
