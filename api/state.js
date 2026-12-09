// Single endpoint for the shared demo: login, read my view, save my changes, reset.
import { rolesFor, resolveIdentity, httpError, signToken, readToken, encrypt, decrypt, viewFor, applyChanges } from './_core.js';
import seed from './_seed.js';

const PATH = 'taawoun/state.bin';
const SECRET = process.env.APP_SECRET || '';
let cache = null; // { etag, db } per warm instance

async function store() {
  if (process.env.LOCAL_STATE_FILE) {
    const fs = await import('node:fs');
    const f = process.env.LOCAL_STATE_FILE;
    return {
      async read() {
        if (!fs.existsSync(f)) return null;
        const buf = fs.readFileSync(f);
        return { etag: String(fs.statSync(f).mtimeMs), db: decrypt(buf, SECRET) };
      },
      async write(db, etag) {
        if (etag && fs.existsSync(f) && String(fs.statSync(f).mtimeMs) !== etag) throw Object.assign(new Error('conflict'), { conflict: true });
        fs.writeFileSync(f, encrypt(db, SECRET));
        return String(fs.statSync(f).mtimeMs);
      },
    };
  }
  const { get, put, BlobPreconditionFailedError } = await import('@vercel/blob');
  return {
    async read() {
      const r = await get(PATH, { access: 'private', useCache: false, ...(cache ? { ifNoneMatch: cache.etag } : {}) });
      if (!r) return null;
      if (r.statusCode === 304 && cache) return cache;
      const buf = Buffer.from(await new Response(r.stream).arrayBuffer());
      return { etag: r.blob.etag, db: decrypt(buf, SECRET) };
    },
    async write(db, etag) {
      try {
        const res = await put(PATH, encrypt(db, SECRET), {
          access: 'private', addRandomSuffix: false, allowOverwrite: true,
          contentType: 'application/octet-stream', ...(etag ? { ifMatch: etag } : {}),
        });
        return res.etag;
      } catch (e) {
        if (e instanceof BlobPreconditionFailedError) throw Object.assign(new Error('conflict'), { conflict: true });
        throw e;
      }
    },
  };
}

async function load(s) {
  let cur = await s.read();
  if (!cur) { const etag = await s.write(seed, null); cur = { etag, db: JSON.parse(JSON.stringify(seed)) }; }
  cache = cur;
  return cur;
}

function accounts() {
  try { return JSON.parse(process.env.ACCOUNTS || '{}'); } catch { return {}; }
}

const tries = new Map(); // crude brute-force brake per phone per instance
function slowDown(phone) {
  const t = tries.get(phone) || { n: 0, at: Date.now() };
  if (Date.now() - t.at > 10 * 60e3) { t.n = 0; t.at = Date.now(); }
  t.n += 1; tries.set(phone, t);
  if (t.n > 8) throw httpError(429, 'محاولات كثيرة. حاول بعد ١٠ دقائق.');
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  try {
    if (req.method !== 'POST') throw httpError(405, 'POST only');
    if (!SECRET) throw httpError(500, 'السيرفر غير مهيأ.');
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const s = await store();
    const action = body.action;

    if (action === 'login') {
      const phone = String(body.phone || '').replace(/\D/g, '');
      const pin = String(body.pin || '');
      slowDown(phone);
      const acc = accounts();
      if (!acc[phone] || acc[phone] !== pin) throw httpError(401, 'رقم الجوال أو الرمز السري غير صحيح.');
      const { db } = await load(s);
      const roles = rolesFor(db, phone);
      if (!roles.length) throw httpError(401, 'هذا الرقم مو مسجل عند النادي.');
      tries.delete(phone);
      return res.status(200).json({ token: signToken(phone, SECRET), phone, roles });
    }

    const phone = body.token ? readToken(body.token, SECRET) : null;
    if (body.token && !phone) throw httpError(401, 'انتهت الجلسة. سجّل دخول من جديد.');

    if (action === 'view') {
      const cur = await load(s);
      const who = resolveIdentity(cur.db, phone, body.role);
      if (body.etag && body.etag === cur.etag && body.sameRole) return res.status(200).json({ unchanged: true, etag: cur.etag });
      return res.status(200).json({ state: viewFor(cur.db, who), etag: cur.etag, roles: phone ? rolesFor(cur.db, phone) : [] });
    }

    if (action === 'save' || action === 'reset') {
      for (let attempt = 0; attempt < 4; attempt++) {
        const cur = await load(s);
        const who = resolveIdentity(cur.db, phone, body.role);
        let next;
        if (action === 'reset') {
          if (who.type !== 'admin') throw httpError(403, 'إعادة البيانات للإدارة بس.');
          next = JSON.parse(JSON.stringify(seed));
        } else {
          next = applyChanges(cur.db, who, body.changes);
        }
        try {
          const etag = await s.write(next, cur.etag);
          cache = { etag, db: next };
          return res.status(200).json({ state: viewFor(next, who), etag });
        } catch (e) {
          if (!e.conflict) throw e;
          cache = null; // someone saved meanwhile: re-read and re-apply
        }
      }
      throw httpError(409, 'فيه تعديلات كثيرة بنفس الوقت. حاول مرة ثانية.');
    }
    throw httpError(400, 'طلب غير معروف.');
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    return res.status(status).json({ error: status === 500 ? 'صار خطأ في السيرفر.' : e.message });
  }
}
