'use strict';
// OMEGA ESPORTS BDserver: serves the website, receives forwarded SMS, credits deposits.
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const admin = require('firebase-admin');
const { normalizeSender, parseWebhookBody } = require('./sms-parser');
const { ingestSms, claimDeposit, claimBinance, adminCredit } = require('./payments');

const PORT = process.env.PORT || 3000;
const DB_URL = process.env.FIREBASE_DB_URL || 'https://omega-esports-bd-375e8-default-rtdb.firebaseio.com';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';
const OWNER_EMAIL = 'omega-owner-k7q2@omega-esports-admin.com';
const OPTS = {
    allowedSenders: (process.env.ALLOWED_SENDERS || 'bkash,nagad,rocket,16216').split(',').map(normalizeSender).filter(Boolean),
    maxDeposit: Number(process.env.MAX_DEPOSIT) || 100000
};

// ---------- Firebase Admin ----------
let db = null, auth = null;
try {
    let raw = process.env.FIREBASE_SERVICE_ACCOUNT || '';
    if (!raw && process.env.FIREBASE_SERVICE_ACCOUNT_B64) raw = Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_B64, 'base64').toString('utf8');
    if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT is not set');
    const sa = JSON.parse(raw);
    if (sa.private_key) sa.private_key = sa.private_key.replace(/\\n/g, '\n');
    admin.initializeApp({ credential: admin.credential.cert(sa), databaseURL: DB_URL });
    db = admin.database();
    auth = admin.auth();
    console.log('Firebase Admin ready');
} catch (e) {
    console.error('Firebase Admin NOT ready:', e.message, '(the website still works, payments do not)');
}

// SMS reader keys created in the admin panel (sms_keys) work next to the optional WEBHOOK_SECRET env value
const smsKeys = new Map();
const keyTouched = new Map();
if (db) {
    db.ref('sms_keys').on('value', snap => {
        smsKeys.clear();
        Object.entries(snap.val() || {}).forEach(([id, v]) => { if (v && v.key && v.active !== false) smsKeys.set(String(v.key), id); });
    }, e => console.error('sms_keys listener:', e.message));
}
function keyOk(provided) {
    if (!provided) return null;
    if (WEBHOOK_SECRET && safeEqual(provided, WEBHOOK_SECRET)) return 'env';
    for (const [k, id] of smsKeys) if (safeEqual(provided, k)) return id;
    return null;
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); next(); });

const safeEqual = (a, b) => {
    const x = Buffer.from(String(a)), y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const pick = (o, keys) => { for (const k of keys) if (o && o[k] != null && String(o[k]).trim() !== '') return String(o[k]); return ''; };
const looseBody = (b) => (b && typeof b === 'object' ? b : {});

app.get('/health', (req, res) => res.json({ ok: true, firebase: !!db, time: Date.now() }));

// ---------- SMS-forward webhook ----------
app.get('/api/sms-webhook', (req, res) => res.json({ ok: true, hint: 'send SMS data with POST' }));
app.post('/api/sms-webhook', express.text({ type: () => true, limit: '20kb' }), async (req, res) => {
    try {
        if (!db) return res.status(503).json({ ok: false, error: 'server not configured' });
        const body = parseWebhookBody(req.body, req.get('content-type'));
        const provided = req.query.key || req.get('x-webhook-secret') || body.key || '';
        const keyId = keyOk(provided);
        if (!keyId) return res.status(401).json({ ok: false });
        if (keyId !== 'env' && Date.now() - (keyTouched.get(keyId) || 0) > 30000) {
            keyTouched.set(keyId, Date.now());
            db.ref('sms_keys/' + keyId).update({ lastUsed: Date.now() }).catch(() => {});
        }

        const from = pick(body, ['from', 'sender', 'address', 'number', 'phone', 'originatingAddress']);
        const text = pick(body, ['text', 'message', 'body', 'content', 'sms', 'msg']);
        const r = await ingestSms(db, OPTS, { from, text });
        res.status(r.status).json(r.body);
    } catch (e) {
        console.error('webhook error:', e.message);
        res.status(500).json({ ok: false });
    }
});

app.use(express.json({ limit: '20kb' }));
app.use(express.urlencoded({ extended: false, limit: '20kb' }));

// ---------- User claims a deposit ----------
const attempts = new Map();
function tooMany(uid) {
    const now = Date.now();
    const list = (attempts.get(uid) || []).filter(t => now - t < 60000);
    list.push(now);
    attempts.set(uid, list);
    if (attempts.size > 5000) attempts.clear();
    return list.length > 8;
}

app.post('/api/claim-deposit', async (req, res) => {
    try {
        if (!db || !auth) return res.status(503).json({ ok: false, code: 'down', message: 'সার্ভার এখন প্রস্তুত নয়। একটু পরে চেষ্টা করুন।' });
        const h = req.get('authorization') || '';
        const token = h.startsWith('Bearer ') ? h.slice(7) : '';
        let decoded;
        try { decoded = await auth.verifyIdToken(token); }
        catch (e) { return res.status(401).json({ ok: false, code: 'auth', message: 'লগইন যাচাই হয়নি। আবার লগইন করুন।' }); }

        if (tooMany(decoded.uid)) return res.status(429).json({ ok: false, code: 'rate', message: 'অনেকবার চেষ্টা করা হয়েছে। ১ মিনিট পর আবার চেষ্টা করুন।' });
        const b = looseBody(req.body);
        const r = await claimDeposit(db, OPTS, { uid: decoded.uid, decoded, trxId: b.trxId, method: b.method, amount: b.amount });
        res.status(r.status).json(r.body);
    } catch (e) {
        console.error('claim error:', e.message);
        res.status(500).json({ ok: false, code: 'server', message: 'সার্ভারে সমস্যা হয়েছে। আবার চেষ্টা করুন।' });
    }
});

app.post('/api/claim-binance', async (req, res) => {
    try {
        if (!db || !auth) return res.status(503).json({ ok: false, code: 'down', message: 'Server is not ready. Try again later.' });
        const h = req.get('authorization') || '';
        let decoded;
        try { decoded = await auth.verifyIdToken(h.startsWith('Bearer ') ? h.slice(7) : ''); }
        catch (e) { return res.status(401).json({ ok: false, code: 'auth', message: 'Please log in again.' }); }
        if (tooMany(decoded.uid)) return res.status(429).json({ ok: false, code: 'rate', message: 'Too many tries. Wait 1 minute.' });
        const r = await claimBinance(db, { uid: decoded.uid, trxId: looseBody(req.body).trxId });
        res.status(r.status).json(r.body);
    } catch (e) {
        console.error('binance claim error:', e.message);
        res.status(500).json({ ok: false, code: 'server', message: 'Server error. Try again.' });
    }
});

// Admin-only: sends a test push and says exactly why it works or fails
app.post('/api/push-test', async (req, res) => {
    try {
        if (!db || !auth) return res.status(503).json({ ok: false, message: 'Firebase Admin চালু নেই। Render-এ FIREBASE_SERVICE_ACCOUNT ঠিক আছে কি দেখুন।' });
        const h = req.get('authorization') || '';
        let decoded;
        try { decoded = await auth.verifyIdToken(h.startsWith('Bearer ') ? h.slice(7) : ''); }
        catch (e) { return res.status(401).json({ ok: false, message: 'লগইন যাচাই হয়নি।' }); }
        if (decoded.email !== OWNER_EMAIL) return res.status(403).json({ ok: false, message: 'শুধু মালিক পারবে।' });
        const rows = Object.entries((await db.ref('fcm_tokens').once('value')).val() || {}).filter(([, v]) => v && v.token);
        if (!rows.length) return res.json({ ok: true, tokens: 0, sent: 0, failed: 0, message: 'কোনো ফোন নোটিফিকেশনের জন্য রেজিস্টার হয়নি। ইউজার অ্যাপে "নোটিফিকেশন চালু করুন" Allow করতে হবে।' });
        const resp = await admin.messaging().sendEachForMulticast({
            tokens: rows.slice(0, 500).map(([, v]) => v.token),
            data: { title: 'OMEGA ESPORTS BD', body: 'পুশ নোটিফিকেশন টেস্ট ✅', url: '/' },
            android: { priority: 'high' }, webpush: { headers: { Urgency: 'high', TTL: '600' } }
        });
        const errors = {};
        resp.responses.forEach(r => { if (r.error) errors[r.error.code] = (errors[r.error.code] || 0) + 1; });
        res.json({ ok: true, tokens: rows.length, sent: resp.successCount, failed: resp.failureCount, errors });
    } catch (e) {
        console.error('push-test error:', e.message);
        res.status(500).json({ ok: false, message: e.message });
    }
});

// Owner-only: credit a player by hand (used from the admin SMS Reader page)
app.post('/api/admin-credit', async (req, res) => {
    try {
        if (!db || !auth) return res.status(503).json({ ok: false, message: 'Firebase Admin চালু নেই।' });
        const h = req.get('authorization') || '';
        let decoded;
        try { decoded = await auth.verifyIdToken(h.startsWith('Bearer ') ? h.slice(7) : ''); }
        catch (e) { return res.status(401).json({ ok: false, message: 'লগইন যাচাই হয়নি।' }); }
        if (decoded.email !== OWNER_EMAIL) return res.status(403).json({ ok: false, message: 'শুধু মালিক পারবে।' });
        const b = looseBody(req.body);
        const r = await adminCredit(db, OPTS, { uid: b.uid, email: b.email, amount: b.amount, trxId: b.trxId, note: b.note });
        if (r.body && r.body.ok) console.log('admin credit', r.body.amount, 'to', r.body.uid);
        res.status(r.status).json(r.body);
    } catch (e) {
        console.error('admin credit error:', e.message);
        res.status(500).json({ ok: false, message: e.message });
    }
});

app.use('/api', (req, res) => res.status(404).json({ ok: false }));

// ---------- Website files ----------
const BLOCKED = /^\/(server\.js|payments\.js|sms-parser\.js|package(-lock)?\.json|node_modules|\.git|render\.yaml|readme)/i;
app.use((req, res, next) => (BLOCKED.test(req.path) ? res.status(404).end() : next()));
// Landing page first; the real app lives at /app (the installed APK starts there)
app.get('/', (req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'landing.html')); });
app.get('/app', (req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'index.html')); });
app.get('/admin', (req, res) => { res.setHeader('X-Robots-Tag', 'noindex'); res.setHeader('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'admin.html')); });
// Android App Links file for the installed (PWABuilder) app: put the file you get from PWABuilder next to server.js as assetlinks.json
app.get('/.well-known/assetlinks.json', (req, res) => {
    const f = path.join(__dirname, 'assetlinks.json');
    if (!require('fs').existsSync(f)) return res.status(404).json({ error: 'assetlinks.json not uploaded yet' });
    res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-cache'); res.sendFile(f);
});
// APK files always download (they land in the phone's Downloads folder)
app.get(/\.apk$/i, (req, res, next) => {
    const f = path.join(__dirname, path.basename(req.path));
    if (!require('fs').existsSync(f)) return res.status(404).send('APK file not uploaded yet');
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Disposition', 'attachment; filename="' + path.basename(req.path).replace(/[^A-Za-z0-9._-]/g, '_') + '"');
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(f);
});
app.use(express.static(__dirname, {
    index: false,
    extensions: ['html'],
    dotfiles: 'ignore',
    setHeaders(res, file) { if (/\.html$|sw\.js$|manifest\.json$/.test(file)) res.setHeader('Cache-Control', 'no-cache'); }
}));

// ---------- Push notifications: every new admin announcement is sent to all phones ----------
const START_TS = Date.now() - 60 * 1000;
async function sendPush(title, body) {
    const snap = await db.ref('fcm_tokens').once('value');
    const rows = Object.entries(snap.val() || {}).filter(([, v]) => v && v.token);
    for (let i = 0; i < rows.length; i += 500) {
        const chunk = rows.slice(i, i + 500);
        const resp = await admin.messaging().sendEachForMulticast({
            tokens: chunk.map(([, v]) => v.token),
            data: { title: String(title || 'OMEGA ESPORTS BD'), body: String(body || ''), url: '/' },
            android: { priority: 'high' },
            webpush: { headers: { Urgency: 'high', TTL: '86400' } }
        });
        const dead = [];
        resp.responses.forEach((r, idx) => {
            const code = r.error && r.error.code;
            if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') dead.push(chunk[idx][0]);
        });
        await Promise.all(dead.map(uid => db.ref('fcm_tokens/' + uid).remove()));
    }
    return rows.length;
}
if (db) {
    db.ref('notifications').on('child_added', async (snap) => {
        try {
            const n = snap.val() || {};
            if (!n.ts || n.ts < START_TS) return;
            const tx = await snap.ref.child('pushed').transaction(cur => (cur ? undefined : true));
            if (!tx.committed) return;
            const sent = await sendPush(n.title, n.body || n.message);
            console.log('push sent to', sent, 'devices');
        } catch (e) { console.error('push failed', e.message); }
    });
}

app.listen(PORT, '0.0.0.0', () => console.log('OMEGA ESPORTS BD running on port ' + PORT));
