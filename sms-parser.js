'use strict';
// Reads bKash / Nagad / Rocket "money received" SMS texts.
// The exact SMS wording can differ between operators and over time, so every message the
// server cannot read is saved in sms_unparsed for you to look at in the admin panel.

function normalizeSender(s) {
    return String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Firebase keys cannot contain . # $ / [ ]
function txKey(trxId) {
    return String(trxId || '').trim().toUpperCase().replace(/[.#$\/\[\]]/g, '_');
}

function detectMethod(sender, text) {
    const s = normalizeSender(sender);
    if (s.includes('bkash')) return 'bkash';
    if (s.includes('nagad')) return 'nagad';
    if (s.includes('rocket') || s === '16216') return 'rocket';
    const t = String(text || '').toLowerCase();
    if (t.includes('bkash')) return 'bkash';
    if (t.includes('nagad')) return 'nagad';
    if (t.includes('rocket')) return 'rocket';
    return '';
}

const NUM = '([\\d,]+(?:\\.\\d+)?)';
const TK = '(?:Tk\\.?|BDT|৳)';

function firstAmount(text) {
    const patterns = [
        new RegExp('received\\s*' + TK + '?\\s*' + NUM, 'i'),            // "You have received Tk 500.00"
        new RegExp('cash\\s*in\\s*' + TK + '?\\s*' + NUM, 'i'),          // "Cash In Tk 500.00"
        new RegExp('amount\\s*[:\\-]?\\s*' + TK + '?\\s*' + NUM, 'i'),   // "Amount: Tk 500.00"
        new RegExp(TK + '\\s*' + NUM + '\\s*(?:has been\\s*)?received', 'i'), // "Tk500.00 received"
        new RegExp(TK + '\\s*' + NUM, 'i')                               // last resort: first Tk amount
    ];
    for (const re of patterns) {
        const m = text.match(re);
        if (m) {
            const n = parseFloat(m[1].replace(/,/g, ''));
            if (!isNaN(n) && n > 0) return n;
        }
    }
    return 0;
}

function parseSms(sender, rawText) {
    const text = String(rawText == null ? '' : rawText).replace(/\s+/g, ' ').trim();
    const out = { method: detectMethod(sender, text), incoming: false, amount: 0, trxId: '', from: '' };

    const incoming = /(received|cash\s*in|money\s*in|credited|পেয়েছেন)/i.test(text);
    const outgoing = /(you have (sent|paid)|sent money|send money|cash\s*out|payment to|bill pay|recharge|withdraw)/i.test(text);
    out.incoming = incoming && !outgoing;

    const t = text.match(/(?:TrxID|Trx\s*ID|TxnID|Txn\s*ID|Transaction\s*ID|TransactionID)\s*[:\-]?\s*([A-Za-z0-9]{6,20})/i);
    if (t) out.trxId = t[1].toUpperCase();

    out.amount = firstAmount(text);

    const f = text.match(/(?:from|sender)\s*[:\-]?\s*(?:A\/C\s*)?(\+?8?8?01\d{9})/i);
    if (f) out.from = f[1].replace(/^\+?88/, '');
    return out;
}

// SMS-forward apps paste the SMS text straight into a JSON template, so a quote or a line break in the
// SMS can make the JSON invalid. This reader accepts JSON, form data, and broken JSON.
function lenientField(raw, names) {
    const m = new RegExp('"(?:' + names + ')"\\s*:\\s*"', 'i').exec(raw);
    if (!m) return '';
    const rest = raw.slice(m.index + m[0].length);
    const next = rest.search(/"\s*,\s*"[A-Za-z_]+"\s*:/);
    const end = next >= 0 ? next : rest.lastIndexOf('"');
    return end >= 0 ? rest.slice(0, end) : '';
}

function parseWebhookBody(raw, contentType) {
    if (raw && typeof raw === 'object') return raw;
    const s = String(raw == null ? '' : raw);
    if (/urlencoded/i.test(contentType || '')) return Object.fromEntries(new URLSearchParams(s));
    try { const j = JSON.parse(s); if (j && typeof j === 'object') return j; } catch (e) { /* try the tolerant way */ }
    const out = {};
    const from = lenientField(s, 'from|sender|address|number|phone|originatingAddress');
    const text = lenientField(s, 'text|message|body|content|sms|msg');
    const key = lenientField(s, 'key');
    if (from) out.from = from;
    if (text) out.text = text;
    if (key) out.key = key;
    return out;
}

module.exports = { parseSms, normalizeSender, txKey, detectMethod, parseWebhookBody };
