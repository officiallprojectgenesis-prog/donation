require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const http = require('http');
const dgram = require('dgram');

const app = express();
app.set('trust proxy', 1); // Render proxy-სთვის რეალური IP-ის ამოსაცნობად
const PORT = process.env.PORT || 3001;

const COIN_RATE  = parseFloat(process.env.COIN_RATE)  || 1;
const MONEY_RATE = parseFloat(process.env.MONEY_RATE) || 1_000_000;
const MTA_HOST   = process.env.MTA_HOST || 'projectgenesis.duckdns.org';
const MTA_PORT   = parseInt(process.env.MTA_PORT || '22003', 10);
const MTA_HTTP   = parseInt(process.env.MTA_HTTP_PORT || '22005', 10);

// ============================================
// SECURITY HELPERS (Timing-Safe + Rate Limiter)
// ============================================
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function createRateLimiter(maxRequests, windowMs) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (now > entry.resetAt) hits.delete(key);
    }
  }, Math.min(windowMs, 60_000)).unref();

  return (req, res, next) => {
    const ip = req.ip || 'unknown';
    const now = Date.now();
    let entry = hits.get(ip);
    if (!entry || now > entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(ip, entry);
    }
    entry.count += 1;
    if (entry.count > maxRequests) {
      return res.status(429).json({ success: false, error: 'ძალიან ბევრი მოთხოვნაა, სცადეთ მოგვიანებით' });
    }
    next();
  };
}

// ადმინის ბრუტფორს-დაცვა (5 შეცდომა -> 15 წუთი ბლოკი)
const adminFailures = new Map();
function isAdminBlocked(ip) {
  const entry = adminFailures.get(ip);
  if (!entry) return false;
  if (Date.now() > entry.blockedUntil) {
    if (entry.blockedUntil > 0) adminFailures.delete(ip);
    return false;
  }
  return entry.blockedUntil > 0;
}
function recordAdminFailure(ip) {
  const entry = adminFailures.get(ip) || { count: 0, blockedUntil: 0 };
  entry.count += 1;
  if (entry.count >= 5) {
    entry.blockedUntil = Date.now() + 15 * 60 * 1000;
  }
  adminFailures.set(ip, entry);
}
function clearAdminFailures(ip) {
  adminFailures.delete(ip);
}

const aidLimiter      = createRateLimiter(15, 60 * 1000);      // 15/წუთში
const registerLimiter = createRateLimiter(5, 5 * 60 * 1000);   // 5/5 წუთში
const statusLimiter   = createRateLimiter(30, 60 * 1000);      // 30/წუთში

// ============================================
// MTA HTTP BRIDGE (NO PORT 3306 NEEDED)
// ============================================
function callMtaBridge(action, payload = {}) {
  return new Promise((resolve, reject) => {
    const token = process.env.MTA_TOKEN || '';
    const body = JSON.stringify([token, action, JSON.stringify(payload)]);
    const req = http.request({
      hostname: MTA_HOST,
      port: MTA_HTTP,
      path: '/donation/call/donationBridge',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      },
      timeout: 7000
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          return reject(new Error(`MTA HTTP ${res.statusCode}`));
        }
        try {
          const parsed = JSON.parse(raw);
          resolve(Array.isArray(parsed) ? parsed[0] : parsed);
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('MTA bridge timeout')); });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ============================================
// MIDDLEWARE
// ============================================
const extraOrigins = String(process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const allowedOrigins = [
  'https://genesis-official.duckdns.org',
  process.env.FRONTEND_URL,
  ...extraOrigins
].filter(Boolean);

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    console.warn('⚠️ Blocked by CORS:', origin);
    callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json({ limit: '16kb' }));
app.use((req, _res, next) => {
  console.log(`${new Date().toISOString()} - ${req.method} ${req.path}`);
  next();
});

// ============================================
// HELPERS
// ============================================
function calculateRewards(type, amountGEL) {
  let bonusRate = 0;
  if (amountGEL >= 100) bonusRate = 0.2;
  else if (amountGEL >= 50) bonusRate = 0.14;
  else if (amountGEL >= 20) bonusRate = 0.1;

  const effective = amountGEL + Math.floor(amountGEL * bonusRate);
  if (type === 'coins') return { coins: Math.floor(effective * COIN_RATE), money: 0 };
  if (type === 'money') return { coins: 0, money: Math.floor(effective * MONEY_RATE) };
  throw new Error('Invalid type');
}

// ============================================
// ENDPOINTS
// ============================================
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.post('/api/check-aid', aidLimiter, async (req, res) => {
  try {
    const { aid } = req.body;
    if (!aid || !/^\d{6}$/.test(String(aid)))
      return res.status(400).json({ success: false, error: 'AID უნდა იყოს 6-ნიშნა რიცხვი' });

    const r = await callMtaBridge('checkAid', { aid: parseInt(aid, 10) });
    if (r?.notFound)
      return res.status(404).json({ success: false, error: 'AID ვერ მოიძებნა ბაზაში' });
    if (!r?.success)
      return res.status(500).json({ success: false, error: r?.error || 'Database error' });

    res.json({ success: true, aid: r.aid, username: r.username });
  } catch (err) {
    console.error('Check AID error:', err);
    res.status(500).json({ success: false, error: 'Server bridge error' });
  }
});

let statusCache = { data: { online: false, players: 0, maxPlayers: 0 }, ts: 0 };

function queryMtaServer(host = MTA_HOST, gamePort = MTA_PORT, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch (_) {}
      resolve(res);
    };
    const timer = setTimeout(() => finish({ online: false, players: 0, maxPlayers: 0 }), timeoutMs);
    socket.on('error', () => finish({ online: false, players: 0, maxPlayers: 0 }));
    socket.on('message', (msg) => {
      if (msg.length < 6 || msg.subarray(0, 4).toString('ascii') !== 'EYE1') {
        return finish({ online: false, players: 0, maxPlayers: 0 });
      }
      let offset = 4;
      const fields = [];
      while (offset < msg.length && fields.length < 9) {
        const len = msg[offset++];
        if (len === 0 || offset + len - 1 > msg.length) break;
        fields.push(msg.subarray(offset, offset + len - 1).toString('utf8'));
        offset += len - 1;
      }
      finish({
        online: true,
        players: parseInt(fields[7] ?? '0', 10) || 0,
        maxPlayers: parseInt(fields[8] ?? '0', 10) || 0
      });
    });
    socket.send(Buffer.from('s', 'ascii'), Number(gamePort) + 123, host);
  });
}

app.get('/api/server-status', async (_req, res) => {
  const now = Date.now();
  if (now - statusCache.ts > 15000) {
    statusCache = { data: await queryMtaServer(), ts: now };
  }
  res.json(statusCache.data);
});

// ── Register UNPAID donation & return unique PG-XXXXXX code ───
app.post('/api/register-pending', registerLimiter, async (req, res) => {
  try {
    const { aid, type, amountGEL } = req.body;
    if (!aid || !type || !amountGEL)
      return res.status(400).json({ success: false, error: 'Missing fields' });
    if (type !== 'coins' && type !== 'money')
      return res.status(400).json({ success: false, error: 'type must be coins or money' });

    const minGel = type === 'coins' ? 3 : 5;
    const gelAmount = parseInt(amountGEL, 10);
    if (isNaN(gelAmount) || gelAmount < minGel || gelAmount > 5000 || String(gelAmount) !== String(amountGEL).trim())
      return res.status(400).json({ success: false, error: `თანხა უნდა იყოს ${minGel}-დან 5000 ₾-მდე მთელი რიცხვი` });

    if (!/^\d{6}$/.test(String(aid)))
      return res.status(400).json({ success: false, error: 'Invalid AID' });

    const aidNumber = parseInt(aid, 10);
    const rewards = calculateRewards(type, gelAmount);
    const code = `PG-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    const r = await callMtaBridge('registerPending', {
      aid: aidNumber,
      type,
      amount_gel: gelAmount,
      coins_reward: rewards.coins,
      money_reward: rewards.money,
      order_id: code
    });

    if (r?.notFound) return res.status(404).json({ success: false, error: 'AID not found' });
    if (r?.tooMany)  return res.status(429).json({ success: false, error: 'უკვე გაქვთ 3 დაუდასტურებელი შეკვეთა. დაელოდეთ ადმინს.' });
    if (!r?.success) return res.status(500).json({ success: false, error: r?.error || 'Database error' });

    console.log('📝 Unpaid registered:', { aid: aidNumber, username: r.username, type, gelAmount, code });
    res.json({ success: true, code, rewards });
  } catch (err) {
    console.error('Register pending error:', err);
    res.status(500).json({ success: false, error: 'Server bridge error' });
  }
});

// ── Frontend: check order status ──────────────────────────────
app.get('/api/order-status', statusLimiter, async (req, res) => {
  try {
    const code = String(req.query.code || '').trim().toUpperCase();
    if (!/^PG-[A-Z0-9]{4,8}$/.test(code))
      return res.status(400).json({ status: 'invalid' });

    const r = await callMtaBridge('orderStatus', { code });
    if (r?.notFound) return res.status(404).json({ status: 'not_found' });
    if (!r?.success) return res.status(500).json({ status: 'error' });

    res.json({ status: r.status });
  } catch (err) {
    res.status(500).json({ status: 'error' });
  }
});

// ── Admin auth helper ─────────────────────────────────────────
function verifyAdmin(req, res) {
  const ip = req.ip || 'unknown';
  if (isAdminBlocked(ip)) {
    res.status(429).json({ success: false, error: 'Too many failed attempts. Try again in 15 minutes.' });
    return false;
  }
  const { token } = req.body;
  if (!token || !process.env.ADMIN_TOKEN || !safeEqual(String(token), process.env.ADMIN_TOKEN)) {
    recordAdminFailure(ip);
    res.status(401).json({ success: false, error: 'Unauthorized' });
    return false;
  }
  clearAdminFailures(ip);
  return true;
}

// ── Admin: list unpaid donations ──────────────────────────────
app.post('/api/admin/unpaid', async (req, res) => {
  try {
    if (!verifyAdmin(req, res)) return;
    const r = await callMtaBridge('adminUnpaid');
    if (!r?.success) return res.status(500).json({ success: false, error: r?.error || 'Database error' });
    res.json({ success: true, donations: r.donations || [] });
  } catch (err) {
    console.error('Admin unpaid error:', err);
    res.status(500).json({ success: false, error: 'Server bridge error' });
  }
});

// ── Admin: confirm payment → unpaid becomes paid ──────────────
app.post('/api/admin/confirm-payment', async (req, res) => {
  try {
    if (!verifyAdmin(req, res)) return;
    const donationId = parseInt(req.body.donationId, 10);
    if (!donationId || isNaN(donationId))
      return res.status(400).json({ success: false, error: 'Invalid donationId' });

    const r = await callMtaBridge('adminConfirm', { donationId });
    if (r?.notFound) return res.status(404).json({ success: false, error: 'Not found or already confirmed' });
    if (!r?.success) return res.status(500).json({ success: false, error: r?.error || 'Database error' });

    console.log('✅ Admin confirmed #', donationId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Server bridge error' });
  }
});

// ── Admin: reject unpaid donation ─────────────────────────────
app.post('/api/admin/reject-payment', async (req, res) => {
  try {
    if (!verifyAdmin(req, res)) return;
    const donationId = parseInt(req.body.donationId, 10);
    if (!donationId || isNaN(donationId))
      return res.status(400).json({ success: false, error: 'Invalid donationId' });

    const r = await callMtaBridge('adminReject', { donationId });
    if (!r?.success) return res.status(500).json({ success: false, error: r?.error || 'Database error' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Server bridge error' });
  }
});

// ── MTA: Get pending (მხოლოდ paid status) ─────────────────────
app.post('/api/mta/pending', async (req, res) => {
  try {
    const { token } = req.body;
    if (!token || !process.env.MTA_TOKEN || !safeEqual(String(token), process.env.MTA_TOKEN))
      return res.status(401).json({ success: false, error: 'Unauthorized' });

    const r = await callMtaBridge('mtaPending');
    if (!r?.success) return res.status(500).json({ success: false, error: r?.error || 'Database error' });

    const donations = r.donations || [];
    res.json({ success: true, donations, count: donations.length });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Server bridge error' });
  }
});

// ── MTA: Mark as processed ────────────────────────────────────
app.post('/api/mta/mark-done', async (req, res) => {
  try {
    const { token, donationId } = req.body;
    if (!token || !process.env.MTA_TOKEN || !safeEqual(String(token), process.env.MTA_TOKEN))
      return res.status(401).json({ success: false, error: 'Unauthorized' });

    const id = parseInt(donationId, 10);
    if (!id || isNaN(id))
      return res.status(400).json({ success: false, error: 'Invalid donationId' });

    const r = await callMtaBridge('mtaMarkDone', { donationId: id });
    if (r?.notFound) return res.status(404).json({ success: false, error: 'Not found or already processed' });
    if (!r?.success) return res.status(500).json({ success: false, error: r?.error || 'Database error' });

    console.log('✅ Processed by MTA:', { donationId: id, aid: r.aid });
    res.json({ success: true });
  } catch (err) {
    console.error('Mark done error:', err);
    res.status(500).json({ success: false, error: 'Server bridge error' });
  }
});

app.listen(PORT, () => {
  console.log(`✅ MTA Donation Server (Bridge-Hardened) running on port ${PORT}`);
});
