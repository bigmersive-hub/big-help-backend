const wppconnect = require('@wppconnect-team/wppconnect');

wppconnect
  .create({
    session: 'poll-test-session',
    catchQR: (base64Qr, asciiQR) => {
      console.log('\n=== SCAN THIS QR CODE ===\n');
      console.log(asciiQR);
    },
    statusFind: (statusSession, session) => {
      console.log('Status:', statusSession);
    },
    headless: true,
    puppeteerOptions: {
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    },
    logQR: false
  })
  .then((client) => start(client))
  .catch((error) => console.log('Error initializing:', error));

function start(client) {
  console.log('\n✅ WhatsApp client is READY\n');
  console.log('Now send "test" to this number to trigger a poll.\n');

  client.onMessage(async (message) => {
    console.log('Received message:', message.body, 'from', message.from);

    if (message.body && message.body.toLowerCase() === 'test') {
      console.log('Waiting 5 seconds for session to fully settle...');
      await new Promise(resolve => setTimeout(resolve, 5000));

      console.log('Sending test poll...');
      try {
        await client.sendPollMessage(
          message.from,
          'Order #TEST123 - PKR 2500. Please confirm your order.',
          ['✅ Yes, Confirm', '❌ No, Cancel']
        );
        console.log('Poll sent! Now tap an option on your phone.');
      } catch (err) {
        console.log('ERROR sending poll:', err.message);
      }
    }
  });

  client.onPollResponse((poll) => {
    console.log('\n🎉 ===== POLL VOTE RECEIVED AND DECRYPTED =====');
    console.log(JSON.stringify(poll, null, 2));
    console.log('===============================================\n');
  });

  client.onAnyMessage((message) => {
    if (message.type === 'poll_creation' || message.pollInvalidated) {
      console.log('Poll-related message detected:', JSON.stringify(message, null, 2));
    }
  });
}
