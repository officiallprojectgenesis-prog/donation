require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const mysql = require('mysql2/promise');

const app = express();
const PORT = process.env.PORT || 3001;

const COIN_RATE       = parseFloat(process.env.COIN_RATE)  || 1;
const MONEY_RATE      = parseFloat(process.env.MONEY_RATE) || 1_000_000;
const GEL_USD_RATE    = parseFloat(process.env.GEL_USD_RATE) || 2.7;
const ALLOWED_AMOUNTS = [5, 10, 20, 50, 100];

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

app.use(express.json());
app.use((req, _res, next) => {
  console.log(`${new Date().toISOString()} - ${req.method} ${req.path}`);
  next();
});

// ============================================
// HELPERS
// ============================================
function calculateRewards(type, amountGEL) {
  if (type === 'coins') return { coins: Math.floor(amountGEL * COIN_RATE), money: 0 };
  if (type === 'money') return { coins: 0, money: Math.floor(amountGEL * MONEY_RATE) };
  throw new Error('Invalid type');
}

function sortObjectKeys(obj) {
  return Object.keys(obj).sort().reduce((acc, key) => {
    const val = obj[key];
    acc[key] = val && typeof val === 'object' && !Array.isArray(val) ? sortObjectKeys(val) : val;
    return acc;
  }, {});
}

// ============================================
// DB INIT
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

// ============================================
// ENDPOINTS
// ============================================
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.post('/api/check-aid', async (req, res) => {
  try {
    const { aid } = req.body;
    if (!aid || isNaN(aid))
      return res.status(400).json({ success: false, error: 'Invalid AID format' });

    const aidNumber = parseInt(aid);
    if (aidNumber < 100000 || aidNumber > 999999)
      return res.status(400).json({ success: false, error: 'AID must be between 100000-999999' });

    const [rows] = await pool.execute('SELECT AID, username FROM users WHERE AID = ?', [aidNumber]);
    if (rows.length === 0)
      return res.status(404).json({ success: false, error: 'AID not found in database' });

    res.json({ success: true, aid: rows[0].AID, username: rows[0].username });
  } catch (err) {
    console.error('Check AID error:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// ── Create NOWPayments Invoice & register pending ─────────────
app.post('/api/register-pending', async (req, res) => {
  try {
    const { aid, type, amountGEL } = req.body;
    if (!aid || !type || !amountGEL)
      return res.status(400).json({ success: false, error: 'Missing fields' });
    if (type !== 'coins' && type !== 'money')
      return res.status(400).json({ success: false, error: 'type must be coins or money' });

    const gelAmount = parseFloat(amountGEL);
    if (!ALLOWED_AMOUNTS.includes(gelAmount))
      return res.status(400).json({ success: false, error: `amountGEL must be one of: ${ALLOWED_AMOUNTS.join(', ')}` });

    const aidNumber = parseInt(aid);
    const [accounts] = await pool.execute('SELECT AID, username FROM users WHERE AID = ?', [aidNumber]);
    if (accounts.length === 0)
      return res.status(404).json({ success: false, error: 'AID not found' });

    if (!process.env.NOWPAYMENTS_API_KEY)
      return res.status(500).json({ success: false, error: 'NOWPAYMENTS_API_KEY not configured' });

    const code = `PG-${crypto.randomInt(1000, 9999)}`;
    const priceUSD = Number((gelAmount / GEL_USD_RATE).toFixed(2));

    const npRes = await fetch('https://api.nowpayments.io/v1/invoice', {
      method: 'POST',
      headers: {
        'x-api-key': process.env.NOWPAYMENTS_API_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        price_amount: priceUSD,
        price_currency: 'usd',
        order_id: code,
        order_description: `Project Genesis - AID ${aidNumber} (${type})`,
        ipn_callback_url: 'https://donation-i907.onrender.com/api/nowpayments-ipn'
      })
    });

    const npData = await npRes.json();
    if (!npRes.ok || !npData.invoice_url) {
      console.error('NOWPayments error:', npData);
      return res.status(502).json({ success: false, error: 'Failed to create crypto invoice' });
    }

    const rewards = calculateRewards(type, gelAmount);
    await pool.execute(
      `INSERT INTO donations (aid, type, amount_gel, coins_reward, money_reward, order_id, processed, status)
       VALUES (?, ?, ?, ?, ?, ?, FALSE, 'unpaid')`,
      [aidNumber, type, gelAmount, rewards.coins, rewards.money, code]
    );

    console.log('📝 NOWPayments invoice created:', { aid: aidNumber, code, gelAmount, priceUSD });
    res.json({ success: true, code, invoiceUrl: npData.invoice_url, rewards });
  } catch (err) {
    console.error('Register pending error:', err);
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

// ── NOWPayments IPN Webhook (HMAC-SHA512 verified) ────────────
app.post('/api/nowpayments-ipn', async (req, res) => {
  try {
    const sig = req.headers['x-nowpayments-sig'];
    const ipnSecret = process.env.NOWPAYMENTS_IPN_SECRET;
    if (!sig || !ipnSecret) return res.status(401).send('Unauthorized');

    const sorted = JSON.stringify(sortObjectKeys(req.body));
    const expectedSig = crypto.createHmac('sha512', ipnSecret).update(sorted).digest('hex');
    if (sig !== expectedSig) {
      console.warn('⚠️ Invalid NOWPayments IPN signature');
      return res.status(401).send('Invalid signature');
    }

    const { order_id, payment_status } = req.body;
    if (payment_status === 'finished' || payment_status === 'confirmed') {
      const [result] = await pool.execute(
        `UPDATE donations SET status = 'paid' WHERE order_id = ? AND status = 'unpaid' LIMIT 1`,
        [order_id]
      );
      if (result.affectedRows > 0) {
        console.log('✅ NOWPayments confirmed:', { order_id, payment_status });
      }
    }

    res.json({ success: true });
  } catch (err) {
    console.error('IPN error:', err);
    res.status(500).send('Server error');
  }
});

// ── Frontend: check order status ──────────────────────────────
app.get('/api/order-status', async (req, res) => {
  try {
    const code = String(req.query.code || '').trim().toUpperCase();
    if (!/^PG-\d{4}$/.test(code))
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

// ── Admin & MTA endpoints (უცვლელი) ──────────────────────────
app.post('/api/admin/unpaid', async (req, res) => {
  try {
    const { token } = req.body;
    if (!token || token !== process.env.ADMIN_TOKEN)
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    const [donations] = await pool.execute(
      `SELECT d.id, d.aid, u.username, d.type, d.amount_gel, d.coins_reward, d.money_reward, d.created_at
       FROM donations d LEFT JOIN users u ON d.aid = u.AID
       WHERE d.status = 'unpaid' AND d.processed = FALSE ORDER BY d.created_at DESC LIMIT 100`
    );
    res.json({ success: true, donations });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.post('/api/admin/confirm-payment', async (req, res) => {
  try {
    const { token, donationId } = req.body;
    if (!token || token !== process.env.ADMIN_TOKEN)
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    const [rows] = await pool.execute("SELECT id FROM donations WHERE id = ? AND status = 'unpaid'", [donationId]);
    if (rows.length === 0)
      return res.status(404).json({ success: false, error: 'Not found or already confirmed' });
    await pool.execute("UPDATE donations SET status = 'paid' WHERE id = ?", [donationId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.post('/api/admin/reject-payment', async (req, res) => {
  try {
    const { token, donationId } = req.body;
    if (!token || token !== process.env.ADMIN_TOKEN)
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    await pool.execute("DELETE FROM donations WHERE id = ? AND status = 'unpaid'", [donationId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.post('/api/mta/pending', async (req, res) => {
  try {
    const { token } = req.body;
    if (!token || token !== process.env.MTA_TOKEN)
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

app.post('/api/mta/mark-done', async (req, res) => {
  try {
    const { token, donationId } = req.body;
    if (!token || token !== process.env.MTA_TOKEN)
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    if (!donationId)
      return res.status(400).json({ success: false, error: 'Missing donationId' });

    const [donations] = await pool.execute(
      "SELECT aid, coins_reward, money_reward FROM donations WHERE id = ? AND processed = FALSE AND status = 'paid'",
      [donationId]
    );
    if (donations.length === 0)
      return res.status(404).json({ success: false, error: 'Not found or already processed' });

    const d = donations[0];
    await pool.execute('UPDATE users SET coins = coins + ?, money = money + ? WHERE AID = ?', [d.coins_reward, d.money_reward, d.aid]);
    await pool.execute('UPDATE donations SET processed = TRUE, processed_at = NOW() WHERE id = ?', [donationId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Database error' });
  }
});

app.listen(PORT, () => {
  console.log(`✅ MTA Donation Server (NOWPayments) running on port ${PORT}`);
});
