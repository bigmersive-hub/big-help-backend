const fs = require('fs');
const path = require('path');
const pino = require('pino');
const qrcode = require('qrcode');
const db = require('../models/db');

const SESSIONS_DIR = path.join(__dirname, '..', '..', 'sessions');

if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

const sessions = new Map();
const qrCodes = new Map();
const startingSessions = new Set();
const pollMessages = new Map(); // messageId -> { shopDomain, orderId, phone, message, sentAt, resolved }

function getStatus(shopDomain) {
  const sock = sessions.get(shopDomain);
  if (!sock) {
    return { connected: false, phone: null };
  }
  const phone = sock.user && sock.user.id ? sock.user.id.split(':')[0] : null;
  return { connected: true, phone };
}

async function startSession(shopDomain, onMessage) {
  if (startingSessions.has(shopDomain)) {
    console.log('Session already starting for', shopDomain, '— skipping duplicate');
    return;
  }
  startingSessions.add(shopDomain);

  try {
    const { makeWASocket, useMultiFileAuthState, DisconnectReason } = await import('@whiskeysockets/baileys');
    const { fetchLatestBaileysVersion } = await import('@whiskeysockets/baileys')
    const { version } = await fetchLatestBaileysVersion()
    console.log('Using WA version:', version)

    const sessionPath = path.join(SESSIONS_DIR, shopDomain);
    if (!fs.existsSync(sessionPath)) {
      fs.mkdirSync(sessionPath, { recursive: true });
    }

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);

    const sock = makeWASocket({
      auth: state,
      version: version,
      printQRInTerminal: false,
      logger: pino({ level: 'debug' }),
      browser: ['Big Help', 'Chrome', '1.0.0'],
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 10000,
      retryRequestDelayMs: 2000,
      getMessage: async (key) => {
        const stored = pollMessages.get(key.id)
        if (stored) return stored.message.message
        return undefined
      }
    })

    setTimeout(() => {
      if (startingSessions.has(shopDomain) && !sessions.has(shopDomain)) {
        startingSessions.delete(shopDomain);
        console.log('Session start timeout cleared for', shopDomain);
      }
    }, 30000);

    sock.ev.on('connection.update', async (update) => {
      try {
        const { connection, lastDisconnect, qr } = update;

        console.log(
          'Connection update for',
          shopDomain,
          ':',
          JSON.stringify({
            connection,
            qr: qr ? 'QR_RECEIVED' : undefined,
            error: lastDisconnect?.error?.message,
          })
        );

        if (qr) {
          const dataUrl = await qrcode.toDataURL(qr);
          qrCodes.set(shopDomain, dataUrl);
        }

        if (connection === 'open') {
          sessions.set(shopDomain, sock);
          qrCodes.delete(shopDomain);
          startingSessions.delete(shopDomain);
          try {
            await db.query(
              `UPDATE merchant_settings SET whatsapp_connected = true, updated_at = NOW() WHERE shop_domain = $1`,
              [shopDomain]
            );
          } catch (err) {
            console.error('Failed to update whatsapp_connected:', err);
          }
        }

        if (connection === 'close') {
          sessions.delete(shopDomain);
          startingSessions.delete(shopDomain);
          const statusCode =
            lastDisconnect &&
            lastDisconnect.error &&
            lastDisconnect.error.output &&
            lastDisconnect.error.output.statusCode;
          const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

          if (shouldReconnect) {
            setTimeout(() => {
              startSession(shopDomain, onMessage).catch((err) =>
                console.error('Reconnect failed for', shopDomain, err)
              );
            }, 5000);
          } else {
            try {
              await db.query(
                `UPDATE merchant_settings SET whatsapp_connected = false, updated_at = NOW() WHERE shop_domain = $1`,
                [shopDomain]
              );
            } catch (err) {
              console.error('Failed to update whatsapp_connected on logout:', err);
            }
          }
        }

        if (connection === undefined && qr === undefined && lastDisconnect) {
          startingSessions.delete(shopDomain);
          console.log('Session stalled for', shopDomain);
        }
      } catch (err) {
        console.error('Error handling connection.update for', shopDomain, err);
      }
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('messages.upsert', async (m) => {
      try {
        const messages = m.messages || [];
        for (const msg of messages) {
          if (!msg.key || msg.key.fromMe) continue;
          const remoteJid = msg.key.remoteJid || '';
          const phone = remoteJid.replace('@s.whatsapp.net', '');
          const text =
            (msg.message && msg.message.conversation) ||
            (msg.message &&
              msg.message.extendedTextMessage &&
              msg.message.extendedTextMessage.text);

          if (text) {
            await onMessage(phone, text.trim());
          }
        }
      } catch (err) {
        console.error('Error handling messages.upsert for', shopDomain, err);
      }
    });

    sock.ev.on('messages.update', async (events) => {
      try {
        const { getAggregateVotesInPollMessage } = await import('@whiskeysockets/baileys')

        for (const { key, update } of events) {
          if (!update.pollUpdates) continue

          const stored = pollMessages.get(key.id)
          if (!stored) continue

          try {
            const aggregation = getAggregateVotesInPollMessage({
              message: stored.message.message,
              pollUpdates: update.pollUpdates
            })

            const winningOption = aggregation.find(opt => opt.voters && opt.voters.length > 0)
            if (!winningOption) continue

            stored.resolved = true
            console.log('Poll vote decrypted successfully:', winningOption.name, 'for order', stored.orderId)

            const isConfirm = winningOption.name.includes('Yes')
            const isCancel = winningOption.name.includes('No')

            if (isConfirm || isCancel) {
              await onMessage('POLL_VOTE_' + stored.orderId, isConfirm ? 'YES' : 'NO')
            }
          } catch (err) {
            console.log('Poll vote decrypt failed (will fall back to text nudge):', err.message)
          }
        }
      } catch (err) {
        console.error('Error handling messages.update for', shopDomain, err);
      }
    });

    return sock;
  } catch (err) {
    startingSessions.delete(shopDomain);
    console.error('startSession error for', shopDomain, ':', err.message);
  }
}

function getQR(shopDomain) {
  if (sessions.has(shopDomain)) {
    return { status: 'connected', qr: null };
  }
  if (qrCodes.has(shopDomain)) {
    return { status: 'pending', qr: qrCodes.get(shopDomain) };
  }
  return { status: 'not_started', qr: null };
}

async function sendMessage(shopDomain, phone, text) {
  const sock = sessions.get(shopDomain);
  if (!sock) {
    throw new Error(`No active WhatsApp session for shop ${shopDomain}`);
  }

  let formatted = phone.replace(/\D/g, '');
  if (formatted.startsWith('0')) {
    formatted = '92' + formatted.slice(1);
  } else if (formatted.startsWith('3')) {
    formatted = '92' + formatted;
  }
  formatted = `${formatted}@s.whatsapp.net`;

  const result = await sock.sendMessage(formatted, { text });
  return { messageId: result.key.id };
}

async function sendConfirmationPoll(shopDomain, phone, orderId, questionText) {
  const sock = sessions.get(shopDomain)
  if (!sock) throw new Error('WhatsApp not connected for ' + shopDomain)

  let formattedPhone = phone.replace(/\D/g, '')
  if (formattedPhone.startsWith('0')) formattedPhone = '92' + formattedPhone.slice(1)
  if (formattedPhone.startsWith('3')) formattedPhone = '92' + formattedPhone
  formattedPhone = formattedPhone + '@s.whatsapp.net'

  const sentMessage = await sock.sendMessage(formattedPhone, {
    poll: {
      name: questionText,
      values: ['✅ Yes, Confirm', '❌ No, Cancel'],
      selectableCount: 1
    }
  })

  pollMessages.set(sentMessage.key.id, {
    shopDomain,
    orderId,
    phone,
    message: sentMessage,
    sentAt: Date.now(),
    resolved: false
  })

  return { messageId: sentMessage.key.id }
}

function getPollMessages() {
  return pollMessages
}

async function disconnect(shopDomain) {
  try {
    const sock = sessions.get(shopDomain);
    if (sock) {
      try {
        await sock.logout();
      } catch (err) {
        console.error('Error during logout for', shopDomain, err);
      }
    }
    sessions.delete(shopDomain);
    qrCodes.delete(shopDomain);

    const sessionPath = path.join(SESSIONS_DIR, shopDomain);
    fs.rmSync(sessionPath, { recursive: true, force: true });
  } catch (err) {
    console.error('Failed to disconnect session for', shopDomain, err);
    throw err;
  }
}

async function restoreAllSessions(dbInstance, handleReply) {
  try {
    const result = await dbInstance.query(
      `SELECT shop_domain FROM merchant_settings WHERE whatsapp_connected = true`
    );
    for (const row of result.rows) {
      const shopDomain = row.shop_domain;
      startSession(shopDomain, (phone, text) => handleReply(shopDomain, phone, text)).catch(
        (err) => console.error('Failed to restore session for', shopDomain, err)
      );
    }
  } catch (err) {
    console.error('Failed to restore all sessions:', err);
  }
}

module.exports = {
  getStatus,
  startSession,
  getQR,
  sendMessage,
  sendConfirmationPoll,
  getPollMessages,
  disconnect,
  restoreAllSessions,
};
