'use strict';
// Core money logic. It only talks to the database through the Firebase Admin SDK style API,
// so it can be tested without a real database.
const { parseSms, normalizeSender, txKey } = require('./sms-parser');

const METHOD_NAME = { bkash: 'bKash', nagad: 'Nagad', rocket: 'Rocket' };
const num = (v, d) => { const n = Number(v); return isFinite(n) ? n : d; };
const dhakaDate = () => new Date().toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' });

// ---------- 1) Incoming SMS from the SMS-forward app ----------
async function ingestSms(db, opts, body) {
    const from = String(body.from || '').trim();
    const text = String(body.text || '').trim();
    if (!from || !text) return { status: 400, body: { ok: false, error: 'from and text are required' } };

    if (!opts.allowedSenders.includes(normalizeSender(from))) {
        return { status: 200, body: { ok: true, ignored: 'sender not allowed' } };
    }

    const p = parseSms(from, text);
    const now = Date.now();
    if (!p.incoming || !p.trxId || !(p.amount > 0)) {
        await db.ref('sms_unparsed').push({
            from, text: text.slice(0, 500), receivedAt: now,
            reason: !p.incoming ? 'not a money-received SMS' : (!p.trxId ? 'no TrxID found' : 'no amount found')
        });
        return { status: 200, body: { ok: true, parsed: false } };
    }

    const key = txKey(p.trxId);
    const r = await db.ref('sms_inbox/' + key).transaction(cur => cur ? undefined : {
        txid: p.trxId, amount: p.amount, method: p.method, from: p.from || '',
        sender: from, text: text.slice(0, 500), receivedAt: now
    });
    let fulfilled = false;
    if (r.committed) {
        try {
            const rq = (await db.ref('deposit_requests/' + key).get()).val();
            if (rq && rq.status === 'pending' && rq.userId) {
                const res = await claimDeposit(db, opts, { uid: rq.userId, decoded: null, trxId: rq.trxId, method: rq.method, amount: rq.amount });
                if (res.body && res.body.ok) {
                    fulfilled = true;
                    await db.ref('deposit_requests/' + key).update({ status: 'done', doneAt: Date.now(), credited: res.body.amount });
                } else {
                    await db.ref('deposit_requests/' + key).update({ note: String((res.body && res.body.code) || 'failed'), checkedAt: Date.now() });
                }
            }
        } catch (e) { console.error('auto-fulfil error:', e.message); }
    }
    return { status: 200, body: { ok: true, parsed: true, duplicate: !r.committed, fulfilled } };
}

// ---------- 2) A user claims a deposit with the TrxID ----------
async function claimDeposit(db, opts, { uid, decoded, trxId, method, amount: claimedAmount }) {
    const fail = (status, code, message) => ({ status, body: { ok: false, code, message } });

    trxId = String(trxId || '').trim().toUpperCase();
    method = String(method || '').toLowerCase();
    if (!/^[A-Z0-9]{6,20}$/.test(trxId)) return fail(400, 'bad_trx', 'সঠিক ট্রানজেকশন আইডি (TrxID) দিন।');
    if (!METHOD_NAME[method]) return fail(400, 'bad_method', 'পেমেন্ট মেথড সিলেক্ট করুন।');

    const userSnap = await db.ref('users/' + uid).get();
    const u = userSnap.val() || {};
    if (u.banned === true) return fail(403, 'banned', 'আপনার একাউন্ট ব্যান করা হয়েছে।');

    const key = txKey(trxId);
    const used = await db.ref('auto_pay/' + key).get();
    if (used.exists()) return fail(409, 'used', 'এই ট্রানজেকশন আইডিটি ইতিমধ্যে ব্যবহার করা হয়েছে।');

    const smsSnap = await db.ref('sms_inbox/' + key).get();
    if (!smsSnap.exists()) {
        // SMS has not reached us yet (slow network, reader phone offline...). Keep the request so the money is
        // credited automatically the moment the SMS arrives, or the owner can approve it by hand.
        try {
            await db.ref('deposit_requests/' + key).transaction(cur => cur ? undefined : {
                trxId, method, amount: (claimedAmount != null && claimedAmount !== '') ? Number(claimedAmount) : null,
                userId: uid, username: u.username || (decoded && decoded.name) || 'Player', email: u.email || (decoded && decoded.email) || '',
                status: 'pending', createdAt: Date.now()
            });
        } catch (e) { console.error('deposit_requests write:', e.message); }
        return fail(202, 'pending', 'আপনার রিকোয়েস্ট জমা হয়েছে। SMS পৌঁছালেই ব্যালান্স নিজে থেকে যোগ হবে (সাধারণত ১-২ মিনিট)। না হলে সাপোর্টে TrxID জানান।');
    }
    const sms = smsSnap.val();
    if (claimedAmount != null && claimedAmount !== '' && Math.abs(Number(claimedAmount) - Number(sms.amount)) > 0.009) {
        return fail(409, 'amount_mismatch', 'আপনার লেখা অ্যামাউন্ট আর SMS-এর অ্যামাউন্ট মেলেনি। সঠিক টাকার পরিমাণ লিখুন।');
    }
    if (sms.method && sms.method !== method) {
        return fail(409, 'wrong_method', 'এই ট্রানজেকশনটি ' + METHOD_NAME[sms.method] + ' এর। সঠিক মেথড সিলেক্ট করুন।');
    }
    const amount = Number(sms.amount);
    if (!(amount > 0) || amount > opts.maxDeposit) {
        return fail(422, 'bad_amount', 'পেমেন্টের পরিমাণ যাচাই করা যায়নি। সাপোর্টে যোগাযোগ করুন।');
    }

    const date = dhakaDate();
    const claim = await db.ref('auto_pay/' + key).transaction(cur => cur ? undefined : {
        trxId, amount, method: METHOD_NAME[method], smsType: 'received', agent: sms.from || '',
        userId: uid, username: u.username || (decoded && decoded.name) || 'Player',
        email: u.email || (decoded && decoded.email) || '', date, timestamp: Date.now()
    });
    if (!claim.committed) return fail(409, 'used', 'এই ট্রানজেকশন আইডিটি ইতিমধ্যে ব্যবহার করা হয়েছে।');

    try {
        await db.ref('users/' + uid + '/deposit').transaction(cur => (Number(cur) || 0) + amount);
        await db.ref('transactions/' + uid).push({
            type: 'Add Money (' + METHOD_NAME[method] + ' Auto)', amount, method: METHOD_NAME[method],
            trxId, status: 'Success', date
        });
    } catch (e) {
        // money was not credited: free the TrxID so the user can try again
        await db.ref('auto_pay/' + key).remove().catch(() => {});
        throw e;
    }
    await db.ref('sms_inbox/' + key + '/usedBy').set(uid).catch(() => {});

    const bonus = await payReferral(db, uid, u, amount, date);
    return { status: 200, body: { ok: true, amount, referralBonus: bonus } };
}

// ---------- 3) Referral bonus: first deposit of at least the minimum pays the referrer ----------
async function payReferral(db, uid, u, amount, date) {
    try {
        const cfg = (await db.ref('app_settings').get()).val() || {};
        if (cfg.referral_enabled === false) return 0;
        const bonus = num(cfg.referral_bonus, 10);
        const min = num(cfg.referral_min_deposit, 100);
        if (!u.referredBy || u.referralBonusPaid || amount < min || bonus <= 0) return 0;

        const code = String(u.referredBy).trim().toUpperCase();
        const q = await db.ref('users').orderByChild('referCode').equalTo(code).limitToFirst(1).get();
        if (!q.exists()) return 0;
        let refUid = null;
        q.forEach(c => { refUid = c.key; });
        if (!refUid || refUid === uid) return 0;

        const flag = await db.ref('users/' + uid + '/referralBonusPaid').transaction(cur => cur ? undefined : true);
        if (!flag.committed) return 0;

        await db.ref('users/' + refUid + '/deposit').transaction(cur => (Number(cur) || 0) + bonus);
        await db.ref('transactions/' + refUid).push({
            type: 'Referral Bonus', amount: bonus, method: 'Referral', trxId: 'REF-' + uid.slice(0, 6).toUpperCase(),
            status: 'Success', date
        });
        await db.ref('referral_log').push({ referrer: refUid, referred: uid, bonus, deposit: amount, at: Date.now() });
        return bonus;
    } catch (e) {
        console.error('referral error:', e.message);
        return 0;
    }
}


// ---------- 4) India players: Binance deposit confirmed by the admin ----------
// The admin enters the Binance TrxID and the USD amount he received (binance_credits/{id}).
// The player then types that TrxID; the server turns the dollars into taka at the admin's rate.
async function claimBinance(db, { uid, trxId }) {
    const fail = (status, code, message) => ({ status, body: { ok: false, code, message } });
    const id = String(trxId || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (id.length < 5) return fail(400, 'bad_trx', 'সঠিক ট্রানজেকশন আইডি দিন। / Enter a valid Transaction ID.');
    const u = (await db.ref('users/' + uid).get()).val();
    if (!u) return fail(404, 'no_user', 'ইউজার পাওয়া যায়নি।');
    if (u.banned) return fail(403, 'banned', 'আপনার একাউন্ট ব্যান করা আছে।');
    const credit = (await db.ref('binance_credits/' + id).get()).val();
    if (!credit || !(Number(credit.usd) > 0)) return fail(404, 'not_found', 'The admin has not confirmed this ID yet. Pay first, then ask the admin. / एडमिन ने यह आईडी अभी पुष्ट नहीं की है।');
    const claim = await db.ref('binance_credits/' + id).transaction(cur => (cur && !cur.usedBy ? Object.assign({}, cur, { usedBy: uid, usedAt: Date.now() }) : undefined));
    if (!claim.committed) return fail(409, 'used', 'This Transaction ID is already used. / यह आईडी पहले इस्तेमाल हो चुकी है।');
    const usd = Number(credit.usd);
    const cfg = (await db.ref('app_settings').get()).val() || {};
    const rate = num(cfg.usd_rate, 120) > 0 ? num(cfg.usd_rate, 120) : 120;
    const bdt = Math.round(usd * rate * 100) / 100;
    const date = dhakaDate();
    try {
        await db.ref('users/' + uid + '/deposit').transaction(cur => (Number(cur) || 0) + bdt);
        await db.ref('transactions/' + uid).push({ type: 'Add Money (Binance)', amount: bdt, usd, method: 'Binance', trxId: id, status: 'Success', date });
    } catch (e) {
        await db.ref('binance_credits/' + id).transaction(cur => (cur ? Object.assign({}, cur, { usedBy: null, usedAt: null }) : cur)).catch(() => {});
        throw e;
    }
    const bonus = await payReferral(db, uid, u, bdt, date);
    return { status: 200, body: { ok: true, usd, bdt, referralBonus: bonus } };
}

// ---------- 5) Admin credits a player by hand (e.g. an SMS that could not be matched) ----------
// Called only by the server after it verified the owner's login. One TrxID can still be paid once.
async function adminCredit(db, opts, { uid, email, amount, trxId, note }) {
    const fail = (status, code, message) => ({ status, body: { ok: false, code, message } });
    amount = Math.round(num(amount, 0) * 100) / 100;
    if (!(amount > 0) || amount > (opts.maxDeposit || 100000)) return fail(400, 'bad_amount', 'সঠিক অ্যামাউন্ট দিন।');
    if (!uid && email) {
        const q = await db.ref('users').orderByChild('email').equalTo(String(email).trim()).limitToFirst(1).get();
        if (q.exists()) q.forEach(c => { uid = c.key; });
    }
    if (!uid) return fail(404, 'no_user', 'এই ইমেইলে কোনো ইউজার পাওয়া যায়নি।');
    const u = (await db.ref('users/' + uid).get()).val();
    if (!u) return fail(404, 'no_user', 'ইউজার পাওয়া যায়নি।');

    const clean = String(trxId || '').trim().toUpperCase();
    const key = clean ? txKey(clean) : 'ADM' + Date.now() + Math.floor(Math.random() * 1000);
    const date = dhakaDate();
    const claim = await db.ref('auto_pay/' + key).transaction(cur => cur ? undefined : {
        trxId: clean || key, amount, method: 'Admin', smsType: 'manual', agent: '', userId: uid,
        username: u.username || 'Player', email: u.email || '', note: String(note || '').slice(0, 120), date, timestamp: Date.now()
    });
    if (!claim.committed) return fail(409, 'used', 'এই ট্রানজেকশন আইডি আগেই ব্যবহার হয়েছে।');
    try {
        await db.ref('users/' + uid + '/deposit').transaction(cur => (Number(cur) || 0) + amount);
        await db.ref('transactions/' + uid).push({ type: 'Add Money (Admin)', amount, method: 'Admin', trxId: clean || key, status: 'Success', date });
    } catch (e) {
        await db.ref('auto_pay/' + key).remove().catch(() => {});
        throw e;
    }
    if (clean) await db.ref('sms_inbox/' + key + '/usedBy').set('admin').catch(() => {});
    if (clean) await db.ref('deposit_requests/' + key).update({ status: 'done', doneAt: Date.now(), credited: amount, by: 'admin' }).catch(() => {});
    const bonus = await payReferral(db, uid, u, amount, date);
    return { status: 200, body: { ok: true, uid, amount, referralBonus: bonus } };
}

module.exports = { ingestSms, claimDeposit, claimBinance, adminCredit, payReferral, METHOD_NAME };
