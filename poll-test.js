const { Client, LocalAuth, Poll } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');

const client = new Client({
  authStrategy: new LocalAuth({ dataPath: './poll-test-session' }),
  puppeteer: {
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu'
    ]
  }
});

client.on('qr', (qr) => {
  console.log('\n=== SCAN THIS QR CODE ===\n');
  qrcode.generate(qr, { small: true });
});

client.on('ready', async () => {
  console.log('\n✅ WhatsApp client is READY\n');
  console.log('Now send a message to this number to trigger the test poll.\n');
});

client.on('message', async (message) => {
  console.log('Received message:', message.body, 'from', message.from);

  if (message.body.toLowerCase() === 'test') {
    console.log('Sending test poll...');
    const poll = new Poll(
      'Order #TEST123 - PKR 2500. Please confirm your order.',
      ['✅ Yes, Confirm', '❌ No, Cancel'],
      { allowMultipleAnswers: false }
    );
    await client.sendMessage(message.from, poll);
    console.log('Poll sent! Now tap an option on your phone.');
  }
});

client.on('vote_update', async (vote) => {
  console.log('\n🎉 ===== POLL VOTE RECEIVED AND DECRYPTED =====');
  console.log('Voter:', vote.voter);
  console.log('Selected options:', JSON.stringify(vote.selectedOptions, null, 2));
  console.log('Parent message ID:', vote.parentMessage?.id?._serialized);
  console.log('===============================================\n');
});

client.on('disconnected', (reason) => {
  console.log('Client disconnected:', reason);
});

console.log('Starting WhatsApp client... this may take 30-60 seconds on first run.');
client.initialize();
