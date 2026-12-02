require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const dgram = require('dgram');

const app = express();
app.set('trust proxy', 1); // Render proxy-სთვის რეალური IP-ის ამოსაცნობად
const PORT = process.env.PORT || 3001;

const COIN_RATE  = parseFloat(process.env.COIN_RATE)  || 1;
const MONEY_RATE = parseFloat(process.env.MONEY_RATE) || 1_000_000;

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
// DATABASE
// ============================================
const pool = mysql.createPool({
  host:     process.env.DB_HOST,
  user:     process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10
});

pool.getConnection()
  .then(conn => { console.log('✅ Database connected'); conn.release(); })
  .catch(err  => { console.error('❌ Database connection failed:', err.message); process.exit(1); });

// ============================================
// MIDDLEWARE
// ============================================
const allowedOrigins = [
  'https://genesis-official.duckdns.org',
  'http://192.168.56.1:8080',
  'http://localhost:8080',
  process.env.FRONTEND_URL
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
// DB INIT + AUTO CLEANUP
// ============================================
async function ensureDonationsTable() {
  try {
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS donations (
        id INT AUTO_INCREMENT PRIMARY KEY,
        aid INT NOT NULL,
        type VARCHAR(20) NOT NULL,
        amount_gel DECIMAL(10,2) NOT NULL DEFAULT 0,
        coins_reward INT DEFAULT 0,
        money_reward INT DEFAULT 0,
        order_id VARCHAR(100),
        processed BOOLEAN DEFAULT FALSE,
        status ENUM('unpaid','paid') DEFAULT 'unpaid',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        processed_at TIMESTAMP NULL DEFAULT NULL
      )
    `);
    console.log('✅ donations table ready');
  } catch (err) {
    console.error('❌ donations table error:', err);
  }
}

ensureDonationsTable();

// 24 საათზე ძველი გადაუხდელი შეკვეთების ავტომატური გაწმენდა
setInterval(async () => {
  try {
    await pool.execute(
      "DELETE FROM donations WHERE status = 'unpaid' AND created_at < DATE_SUB(NOW(), INTERVAL 24 HOUR)"
    );
  } catch (_) {}
}, 60 * 60 * 1000).unref();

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

    const aidNumber = parseInt(aid, 10);
    const [rows] = await pool.execute('SELECT AID, username FROM users WHERE AID = ?', [aidNumber]);
    if (rows.length === 0)
      return res.status(404).json({ success: false, error: 'AID ვერ მოიძებნა ბაზაში' });

    res.json({ success: true, aid: rows[0].AID, username: rows[0].username });
  } catch (err) {
    console.error('Check AID error:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});


let statusCache = { data: { online: false, players: 0, maxPlayers: 0 }, ts: 0 };

function queryMtaServer(host = 'projectgenesis.duckdns.org', gamePort = 22003, timeoutMs = 2000) {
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
    const [accounts] = await pool.execute('SELECT AID, username FROM users WHERE AID = ?', [aidNumber]);
    if (accounts.length === 0)
      return res.status(404).json({ success: false, error: 'AID not found' });

    // ერთ AID-ზე მაქს. 3 აქტიური გადაუხდელი შეკვეთა
    const [pendingCount] = await pool.execute(
      "SELECT COUNT(*) AS cnt FROM donations WHERE aid = ? AND status = 'unpaid'",
      [aidNumber]
    );
    if (pendingCount[0].cnt >= 3)
      return res.status(429).json({ success: false, error: 'უკვე გაქვთ 3 დაუდასტურებელი შეკვეთა. დაელოდეთ ადმინს.' });

    const rewards = calculateRewards(type, gelAmount);
    const code = `PG-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    await pool.execute(
      `INSERT INTO donations (aid, type, amount_gel, coins_reward, money_reward, order_id, processed, status)
       VALUES (?, ?, ?, ?, ?, ?, FALSE, 'unpaid')`,
      [aidNumber, type, gelAmount, rewards.coins, rewards.money, code]
    );

    console.log('📝 Unpaid registered:', { aid: aidNumber, username: accounts[0].username, type, gelAmount, code });
    res.json({ success: true, code, rewards });
  } catch (err) {
    console.error('Register pending error:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// ── Frontend: check order status ──────────────────────────────
app.get('/api/order-status', statusLimiter, async (req, res) => {
  try {
    const code = String(req.query.code || '').trim().toUpperCase();
    if (!/^PG-[A-Z0-9]{4,8}$/.test(code))
      return res.status(400).json({ status: 'invalid' });

    const [rows] = await pool.execute(
      'SELECT status FROM donations WHERE order_id = ? ORDER BY id DESC LIMIT 1', [code]
    );
    if (rows.length === 0)
      return res.status(404).json({ status: 'not_found' });

    res.json({ status: rows[0].status });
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

    const [donations] = await pool.execute(
      `SELECT d.id, d.aid, u.username, d.order_id, d.type, d.amount_gel, d.coins_reward, d.money_reward, d.created_at
       FROM donations d
       LEFT JOIN users u ON d.aid = u.AID
       WHERE d.status = 'unpaid' AND d.processed = FALSE
       ORDER BY d.created_at DESC LIMIT 100`
    );

    res.json({ success: true, donations });
  } catch (err) {
    console.error('Admin unpaid error:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// ── Admin: confirm payment → unpaid becomes paid ──────────────
app.post('/api/admin/confirm-payment', async (req, res) => {
  try {
    if (!verifyAdmin(req, res)) return;
    const donationId = parseInt(req.body.donationId, 10);
    if (!donationId || isNaN(donationId))
      return res.status(400).json({ success: false, error: 'Invalid donationId' });

    const [result] = await pool.execute(
      "UPDATE donations SET status = 'paid' WHERE id = ? AND status = 'unpaid'",
      [donationId]
    );
    if (result.affectedRows === 0)
      return res.status(404).json({ success: false, error: 'Not found or already confirmed' });

    console.log('✅ Admin confirmed #', donationId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// ── Admin: reject unpaid donation ─────────────────────────────
app.post('/api/admin/reject-payment', async (req, res) => {
  try {
    if (!verifyAdmin(req, res)) return;
    const donationId = parseInt(req.body.donationId, 10);
    if (!donationId || isNaN(donationId))
      return res.status(400).json({ success: false, error: 'Invalid donationId' });

    await pool.execute("DELETE FROM donations WHERE id = ? AND status = 'unpaid'", [donationId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// ── MTA: Get pending (მხოლოდ paid status) ─────────────────────
app.post('/api/mta/pending', async (req, res) => {
  try {
    const { token } = req.body;
    if (!token || !process.env.MTA_TOKEN || !safeEqual(String(token), process.env.MTA_TOKEN))
      return res.status(401).json({ success: false, error: 'Unauthorized' });

    const [donations] = await pool.execute(
      `SELECT id, aid, type, coins_reward, money_reward, created_at
       FROM donations WHERE processed = FALSE AND status = 'paid' ORDER BY created_at ASC LIMIT 50`
    );

    res.json({ success: true, donations, count: donations.length });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// ── MTA: Mark as processed (ტრანზაქციით, 0% დუბლირება) ────────
app.post('/api/mta/mark-done', async (req, res) => {
  const { token, donationId } = req.body;
  if (!token || !process.env.MTA_TOKEN || !safeEqual(String(token), process.env.MTA_TOKEN))
    return res.status(401).json({ success: false, error: 'Unauthorized' });

  const id = parseInt(donationId, 10);
  if (!id || isNaN(id))
    return res.status(400).json({ success: false, error: 'Invalid donationId' });

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [rows] = await conn.execute(
      "SELECT aid, coins_reward, money_reward FROM donations WHERE id = ? AND processed = FALSE AND status = 'paid' FOR UPDATE",
      [id]
    );
    if (rows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, error: 'Not found or already processed' });
    }

    await conn.execute(
      'UPDATE donations SET processed = TRUE, processed_at = NOW() WHERE id = ?',
      [id]
    );

    const d = rows[0];
    await conn.execute(
      'UPDATE users SET coins = COALESCE(coins, 0) + ?, money = COALESCE(money, 0) + ? WHERE AID = ?',
      [d.coins_reward, d.money_reward, d.aid]
    );

    await conn.commit();
    console.log('✅ Processed by MTA:', { donationId: id, aid: d.aid });
    res.json({ success: true });
  } catch (err) {
    await conn.rollback();
    console.error('Mark done error:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  } finally {
    conn.release();
  }
});

app.listen(PORT, () => {
  console.log(`✅ MTA Donation Server (Hardened) running on port ${PORT}`);
});
