const wppconnect = require('@wppconnect-team/wppconnect');
const fs = require('fs');
const path = require('path');
const db = require('../models/db');

const SESSIONS_DIR = path.join(process.cwd(), 'sessions');
const sessions = new Map(); // shopDomain -> wppconnect client
const qrCodes = new Map(); // shopDomain -> base64 QR
const onMessageCallbacks = new Map(); // shopDomain -> callback fn
const startingSessions = new Set();
const pollTracking = new Map(); // messageId -> { shopDomain, orderId, phone, sentAt, resolved }

// The Map is a hot cache; poll_tracking in Postgres is the source of truth so
// votes on polls sent before a restart are not dropped.
async function trackPoll(messageId, data) {
  pollTracking.set(messageId, data);
  try {
    await db.query(
      `INSERT INTO poll_tracking (message_id, shop_domain, order_id, phone, resolved)
       VALUES ($1, $2, $3, $4, false)
       ON CONFLICT (message_id) DO NOTHING`,
      [messageId, data.shopDomain, String(data.orderId), data.phone || null]
    );
  } catch (err) {
    console.error('Failed to persist poll tracking for', messageId, ':', err.message);
  }
}

async function lookupPoll(messageId) {
  const cached = pollTracking.get(messageId);
  if (cached) return cached;
  try {
    const { rows } = await db.query(
      'SELECT shop_domain, order_id, phone, sent_at, resolved FROM poll_tracking WHERE message_id = $1',
      [messageId]
    );
    if (!rows.length) return null;
    const r = rows[0];
    const rec = {
      shopDomain: r.shop_domain,
      orderId: r.order_id,
      phone: r.phone,
      sentAt: new Date(r.sent_at).getTime(),
      resolved: r.resolved,
    };
    pollTracking.set(messageId, rec);
    console.log('Poll rehydrated from DB for order', rec.orderId);
    return rec;
  } catch (err) {
    console.error('Failed to look up poll', messageId, ':', err.message);
    return null;
  }
}

async function markPollResolved(messageId) {
  try {
    await db.query('UPDATE poll_tracking SET resolved = true WHERE message_id = $1', [messageId]);
  } catch (err) {
    console.error('Failed to mark poll resolved', messageId, ':', err.message);
  }
}

if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });

setInterval(async () => {
  try {
    const res = await db.query(`DELETE FROM poll_tracking WHERE sent_at < NOW() - INTERVAL '7 days'`);
    if (res.rowCount) console.log('Cleaned up', res.rowCount, 'old poll_tracking rows');
  } catch (err) {
    console.error('poll_tracking cleanup failed:', err.message);
  }
}, 24 * 60 * 60 * 1000);

function clearStaleLocks(shopDomain) {
  const os = require('os');
  console.log('DIAGNOSTIC: clearStaleLocks called for', shopDomain, '- current hostname:', os.hostname());

  const sessionPath = path.join(SESSIONS_DIR, shopDomain);
  const lockFilePath = path.join(sessionPath, 'SingletonLock');
  const otherLockFiles = ['SingletonCookie', 'SingletonSocket'];

  let lockExists = false;
  try {
    fs.lstatSync(lockFilePath);
    lockExists = true;
  } catch (err) {
    lockExists = false;
  }

  if (lockExists) {
    try {
      const os = require('os');
      const currentHostname = os.hostname();
      const linkTarget = fs.readlinkSync(lockFilePath);
      // linkTarget looks like "<hostname>-<pid>"
      const lockHostname = linkTarget.split('-').slice(0, -1).join('-');
      console.log('DIAGNOSTIC: SingletonLock raw target:', linkTarget, '| parsed lockHostname:', lockHostname);

      if (lockHostname !== currentHostname) {
        fs.unlinkSync(lockFilePath);
        console.log('Cleared stale SingletonLock from different container (', lockHostname, 'vs current', currentHostname, ') for', shopDomain);
      } else {
        console.log('SingletonLock belongs to THIS container (', currentHostname, ') for', shopDomain, '- not clearing, may be a legitimate active session');
      }
    } catch (err) {
      // If we can't read the symlink at all, it's likely corrupted/orphaned - safe to remove
      try {
        fs.unlinkSync(lockFilePath);
        console.log('Cleared unreadable/corrupted SingletonLock for', shopDomain, '(error was:', err.message, ')');
      } catch (unlinkErr) {
        console.error('Failed to clear SingletonLock for', shopDomain, ':', unlinkErr.message);
      }
    }
  }

  for (const file of otherLockFiles) {
    const filePath = path.join(sessionPath, file);
    let fileExists = false;
    try {
      fs.lstatSync(filePath);
      fileExists = true;
    } catch (err) {
      fileExists = false;
    }

    if (fileExists) {
      try {
        fs.unlinkSync(filePath);
        console.log('Cleared', file, 'for', shopDomain);
      } catch (err) {
        console.error('Failed to clear', file, ':', err.message);
      }
    }
  }
}

async function createClientWithRetry(config, maxRetries = 5, delayMs = 4000) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await wppconnect.create(config);
    } catch (err) {
      const isLockConflict = err.message && (
        err.message.includes('profile appears to be in use') ||
        err.message.includes('Failed to launch the browser process')
      );
      if (isLockConflict && attempt < maxRetries) {
        console.log('Chromium lock conflict on attempt', attempt, '- likely old container still shutting down. Retrying in', delayMs, 'ms...');
        await new Promise(resolve => setTimeout(resolve, delayMs));
        continue;
      }
      throw err;
    }
  }
}

function getStatus(shopDomain) {
  const client = sessions.get(shopDomain);
  return { connected: !!client, phone: null };
}

async function startSession(shopDomain, onMessage) {
  if (!sessions.has(shopDomain)) {
    clearStaleLocks(shopDomain);
  }

  if (startingSessions.has(shopDomain)) {
    console.log('Session already starting for', shopDomain, '— skipping duplicate');
    return;
  }
  startingSessions.add(shopDomain);
  onMessageCallbacks.set(shopDomain, onMessage);

  const timeoutGuard = setTimeout(() => {
    if (startingSessions.has(shopDomain) && !sessions.has(shopDomain)) {
      startingSessions.delete(shopDomain);
      console.log('Session start timeout cleared for', shopDomain);
    }
  }, 60000);

  try {
    let isSessionLogged = false;
    const client = await createClientWithRetry({
      session: shopDomain,
      folderNameToken: SESSIONS_DIR,
      catchQR: async (base64Qr) => {
        qrCodes.set(shopDomain, base64Qr);
        console.log('QR generated for', shopDomain);
      },
      statusFind: (statusSession) => {
        console.log('Status for', shopDomain, ':', statusSession);
        if (statusSession === 'isLogged' || statusSession === 'inChat' || statusSession === 'qrReadSuccess') {
          isSessionLogged = true;
          qrCodes.delete(shopDomain);
        }
        if (statusSession === 'notLogged' || statusSession === 'browserClose') {
          sessions.delete(shopDomain);
          startingSessions.delete(shopDomain);
        }
      },
      headless: true,
      puppeteerOptions: {
        executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
      },
      logQR: false,
      disableWelcome: true,
      autoClose: 0 // never auto-close
    });

    if (isSessionLogged) {
      sessions.set(shopDomain, client);
      qrCodes.delete(shopDomain);
      startingSessions.delete(shopDomain);
      clearTimeout(timeoutGuard);
      console.log('WPPConnect session ready for', shopDomain);

      try {
        await db.query(
          'UPDATE merchant_settings SET whatsapp_connected = true WHERE shop_domain = $1',
          [shopDomain]
        );
        console.log('Marked whatsapp_connected = true in DB for', shopDomain);
      } catch (err) {
        console.error('Failed to update whatsapp_connected in DB for', shopDomain, ':', err.message);
      }
    } else {
      startingSessions.delete(shopDomain);
      clearTimeout(timeoutGuard);
      console.error('Session for', shopDomain, 'did not reach logged-in state before create() resolved - not registering as connected');
    }

    client.onMessage(async (message) => {
      if (message.isGroupMsg || message.fromMe) return;
      const phone = message.from.replace('@c.us', '').replace('@s.whatsapp.net', '').replace('@lid', '');
      const text = message.body || '';
      if (!text) return;
      const cb = onMessageCallbacks.get(shopDomain);
      if (cb) cb(phone, text.trim());
    });

    client.onPollResponse(async (poll) => {
      const messageId = poll.msgId?._serialized || poll.msgId;
      const tracked = await lookupPoll(messageId);
      if (!tracked) {
        console.log('Poll vote received for untracked poll:', messageId);
        return;
      }
      tracked.resolved = true;
      await markPollResolved(messageId);
      const validOptions = (poll.selectedOptions || []).filter(opt => opt != null);
      const selected = validOptions[0];
      if (!selected) return;

      console.log('Poll vote decrypted successfully:', selected.name, 'for order', tracked.orderId);
      const isConfirm = selected.name.includes('Yes');
      const isCancel = selected.name.includes('No');
      const cb = onMessageCallbacks.get(shopDomain);
      if (cb && (isConfirm || isCancel)) {
        cb('POLL_VOTE_' + tracked.orderId, isConfirm ? 'YES' : 'NO');
      }
    });

    client.onStateChange(async (state) => {
      console.log('State change for', shopDomain, ':', state);
      if (state === 'CONFLICT' || state === 'UNPAIRED' || state === 'UNPAIRED_IDLE' || state === 'DEPRECATED_VERSION') {
        console.log('Session disconnected for', shopDomain, '- clearing state');
        sessions.delete(shopDomain);
        try {
          await db.query(
            'UPDATE merchant_settings SET whatsapp_connected = false WHERE shop_domain = $1',
            [shopDomain]
          );
          console.log('Marked whatsapp_connected = false in DB for', shopDomain, 'due to state:', state);
        } catch (err) {
          console.error('Failed to update whatsapp_connected on disconnect for', shopDomain, ':', err.message);
        }
      }
    });

  } catch (err) {
    startingSessions.delete(shopDomain);
    clearTimeout(timeoutGuard);
    console.error('startSession error for', shopDomain, ':', err.message);
  }
}

function getQR(shopDomain) {
  if (sessions.has(shopDomain)) return { status: 'connected', qr: null };
  if (qrCodes.has(shopDomain)) return { status: 'pending', qr: qrCodes.get(shopDomain) };
  return { status: 'not_started', qr: null };
}

function isSessionStarting(shopDomain) {
  return startingSessions.has(shopDomain);
}

function formatPhone(phone) {
  let formatted = phone.replace(/\D/g, '');
  if (formatted.startsWith('0')) formatted = '92' + formatted.slice(1);
  if (formatted.startsWith('3')) formatted = '92' + formatted;
  return formatted + '@c.us';
}

async function sendMessage(shopDomain, phone, text) {
  const client = sessions.get(shopDomain);
  if (!client) throw new Error('WhatsApp not connected for ' + shopDomain);
  const formattedPhone = formatPhone(phone);
  const result = await client.sendText(formattedPhone, text);
  return { messageId: result.id || result._serialized };
}

async function sendVoiceNote(shopDomain, phone, filePath) {
  const client = sessions.get(shopDomain);
  if (!client) throw new Error('WhatsApp not connected for ' + shopDomain);

  if (!fs.existsSync(filePath)) {
    throw new Error('Voice note file not found: ' + filePath);
  }

  const formattedPhone = formatPhone(phone);
  const result = await client.sendPtt(formattedPhone, filePath);
  return { messageId: result.id || result._serialized };
}

async function sendConfirmationPoll(shopDomain, phone, orderId, questionText) {
  const client = sessions.get(shopDomain);
  if (!client) throw new Error('WhatsApp not connected for ' + shopDomain);
  const formattedPhone = formatPhone(phone);

  const result = await client.sendPollMessage(
    formattedPhone,
    questionText,
    ['✅ Yes, Confirm', '❌ No, Cancel']
  );

  const messageId = result.id || result._serialized;
  await trackPoll(messageId, {
    shopDomain,
    orderId,
    phone,
    sentAt: Date.now(),
    resolved: false
  });

  return { messageId };
}

async function disconnect(shopDomain) {
  const client = sessions.get(shopDomain);
  if (client) {
    try { await client.logout(); } catch (e) { console.error('Logout error:', e.message); }
    try { await client.close(); } catch (e) { console.error('Close error:', e.message); }
  }
  sessions.delete(shopDomain);
  qrCodes.delete(shopDomain);
  const tokenDir = path.join(SESSIONS_DIR, shopDomain);
  if (fs.existsSync(tokenDir)) fs.rmSync(tokenDir, { recursive: true, force: true });
}

async function restoreAllSessions(db, handleReply) {
  const { rows } = await db.query(
    'SELECT shop_domain FROM merchant_settings WHERE whatsapp_connected = true'
  );
  console.log('Restoring', rows.length, 'WhatsApp sessions');
  for (const row of rows) {
    startSession(row.shop_domain, (phone, text) => handleReply(row.shop_domain, phone, text));
  }
}

function getPollMessages() {
  return pollTracking;
}

async function closeAllSessions() {
  const CLOSE_TIMEOUT_MS = 5000;

  const closePromises = Array.from(sessions.entries()).map(async ([shopDomain, client]) => {
    try {
      await Promise.race([
        client.close(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('close timeout')), CLOSE_TIMEOUT_MS)
        )
      ]);
      console.log('Closed session for', shopDomain);
    } catch (err) {
      console.error('Error closing session for', shopDomain, '(may have timed out):', err.message);
    }
  });

  await Promise.allSettled(closePromises);
  console.log('closeAllSessions completed for', sessions.size, 'session(s)');
}

module.exports = {
  getStatus,
  startSession,
  getQR,
  isSessionStarting,
  sendMessage,
  sendVoiceNote,
  sendConfirmationPoll,
  disconnect,
  restoreAllSessions,
  getPollMessages,
  closeAllSessions
};
