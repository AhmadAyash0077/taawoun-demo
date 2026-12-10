// Access rules for the shared demo. The server decides what each account
// may see and change; the page never receives other families' data.
import crypto from 'node:crypto';

const ADMIN_PHONE = '0500000999';
const clone = (x) => JSON.parse(JSON.stringify(x));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------- identity ----------
export function rolesFor(db, phone) {
  const roles = [];
  const coach = db.coaches.find((c) => c.phone === phone);
  if (coach) roles.push({ type: 'coach', id: coach.id, phone });
  if (db.parents[phone]) roles.push({ type: 'parent', phone });
  if (phone === ADMIN_PHONE) roles.push({ type: 'admin', phone });
  return roles;
}

export function resolveIdentity(db, phone, roleType) {
  if (!phone) return { type: 'guest' };
  const role = rolesFor(db, phone).find((r) => r.type === roleType);
  if (!role) throw httpError(403, 'هذا الحساب ما عنده هالصلاحية.');
  return role;
}

export function httpError(status, message) {
  const e = new Error(message); e.status = status; return e;
}

// ---------- tokens (HMAC, no third-party auth needed for the demo) ----------
const b64u = (buf) => Buffer.from(buf).toString('base64url');
export function signToken(phone, secret, days = 30) {
  const body = b64u(JSON.stringify({ phone, exp: Date.now() + days * 864e5 }));
  const mac = b64u(crypto.createHmac('sha256', secret).update(body).digest());
  return body + '.' + mac;
}
export function readToken(token, secret) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [body, mac] = token.split('.');
  const good = b64u(crypto.createHmac('sha256', secret).update(body).digest());
  if (mac.length !== good.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(good))) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    return p.exp > Date.now() ? p.phone : null;
  } catch { return null; }
}

// ---------- encryption at rest ----------
const keyOf = (secret) => crypto.createHash('sha256').update('state:' + secret).digest();
export function encrypt(obj, secret) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyOf(secret), iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]);
}
export function decrypt(buf, secret) {
  const iv = buf.subarray(0, 12), tag = buf.subarray(12, 28), data = buf.subarray(28);
  const d = crypto.createDecipheriv('aes-256-gcm', keyOf(secret), iv);
  d.setAuthTag(tag);
  return JSON.parse(Buffer.concat([d.update(data), d.final()]).toString('utf8'));
}

// ---------- what each account receives ----------
const COLL_ARRAY = ['coaches', 'players', 'tickets', 'payments', 'events', 'awards', 'pending'];
const COLL_MAP = ['parents', 'threads'];

function coachPublic(c) { return { id: c.id, n: c.n, b: c.b, cats: c.cats, inbox: [] }; }
function playerStub(db, p) {
  const honor = db.parents[p.parent]?.honor;
  return { id: p.id, stub: true, n: honor ? p.n : null, cat: p.cat, b: p.b, coach: p.coach, parent: null,
    att: '', skills: {}, note: '', sub: {}, notifs: [], history: [] };
}

export function viewFor(db, who) {
  if (who.type === 'admin') { const all = clone(db); delete all.accounts; return all; }
  const base = { week: db.week, month: db.month, prices: db.prices, support: null,
    coaches: db.coaches.map(coachPublic), players: [], parents: {}, threads: {},
    tickets: [], payments: [], events: [], awards: [], pending: [], coachLog: {}, offers: clone(db.offers || []) };
  if (who.type === 'guest') {
    base.events = db.events.filter((e) => !e.team).map(clone);
    return base;
  }
  const mine = who.type === 'coach'
    ? db.players.filter((p) => p.coach === who.id)
    : db.players.filter((p) => p.parent === who.phone);
  const mineIds = new Set(mine.map((p) => p.id));
  const awarded = new Set(db.awards.map((a) => a.pid));
  base.players = [
    ...mine.map(clone),
    ...db.players.filter((p) => !mineIds.has(p.id) && awarded.has(p.id)).map((p) => playerStub(db, p)),
  ];
  base.awards = clone(db.awards);
  for (const p of mine) {
    if (db.threads[p.id]) base.threads[p.id] = clone(db.threads[p.id]);
    if (p.parent && db.parents[p.parent]) base.parents[p.parent] = clone(db.parents[p.parent]);
  }
  if (who.type === 'coach') {
    const me = db.coaches.find((c) => c.id === who.id);
    base.coaches = db.coaches.map((c) => (c.id === who.id ? clone(me) : coachPublic(c)));
    base.tickets = db.tickets.filter((t) => t.coachId === who.id).map(clone);
    base.coachLog = { [who.id]: clone((db.coachLog || {})[who.id] || []) };
    base.events = db.events.filter((e) => !e.team || e.team === who.id).map(clone);
  } else {
    base.parents[who.phone] = clone(db.parents[who.phone]);
    base.tickets = db.tickets.filter((t) => t.phone === who.phone).map(clone);
    base.payments = db.payments.filter((x) => mineIds.has(x.pid)).map(clone);
    const teams = new Set(mine.map((p) => p.coach));
    base.events = db.events.filter((e) => !e.team || teams.has(e.team)).map((e) => {
      const c = clone(e);
      if (c.team) {
        c.squad = (c.squad || []).filter((id) => mineIds.has(id));
        c.rsvp = Object.fromEntries(Object.entries(c.rsvp || {}).filter(([id]) => mineIds.has(id)));
      }
      return c;
    });
  }
  return base;
}

// ---------- applying changes from a page ----------
const PREPEND = new Set(['notifs', 'inbox']);
const APPEND = new Set(['msgs', 'history', 'replies', 'requests', 'log']);
const KEYMERGE = new Set(['rsvp', 'unread', 'skills']);

// three-way merge of one record: only fields the page changed are touched,
// and list fields only gain the new entries (nobody's messages get wiped)
function mergeRecord(server, before, after, allowed) {
  const out = clone(server);
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  for (const k of keys) {
    const b = before?.[k], a = after?.[k];
    if (same(b, a)) continue;
    if (allowed && !allowed.has(k)) throw httpError(403, 'تعديل غير مسموح لهذا الحساب.');
    if (Array.isArray(a) && (PREPEND.has(k) || APPEND.has(k))) {
      const seen = new Set((b || []).map((x) => JSON.stringify(x)));
      const added = a.filter((x) => !seen.has(JSON.stringify(x)));
      const cur = Array.isArray(out[k]) ? out[k] : [];
      out[k] = PREPEND.has(k) ? [...added, ...cur] : [...cur, ...added];
      // edits/removals inside a list are only honoured when the page owns the record fully
      if (!allowed && (b || []).some((x) => !a.some((y) => same(x, y)))) out[k] = a;
    } else if (KEYMERGE.has(k) && a && typeof a === 'object' && !Array.isArray(a)) {
      const cur = { ...(out[k] || {}) };
      for (const sk of new Set([...Object.keys(b || {}), ...Object.keys(a)])) {
        if (same(b?.[sk], a[sk])) continue;
        if (a[sk] === undefined) delete cur[sk]; else cur[sk] = a[sk];
      }
      out[k] = cur;
    } else if (a === undefined) {
      delete out[k];
    } else {
      out[k] = a;
    }
  }
  return out;
}

const keyOfItem = (coll, item) => (COLL_MAP.includes(coll) ? null : item.id);

const SINGLE = ['support', 'prices', 'offers']; // admin-only settings, replaced whole
function getItem(db, coll, key) {
  if (SINGLE.includes(coll)) return db[coll];
  if (COLL_MAP.includes(coll)) return db[coll][key];
  return db[coll].find((x) => x.id === key);
}
function putItem(db, coll, key, val) {
  if (SINGLE.includes(coll)) { db[coll] = val; return; }
  if (COLL_MAP.includes(coll)) { if (val === null) delete db[coll][key]; else db[coll][key] = val; return; }
  const i = db[coll].findIndex((x) => x.id === key);
  if (val === null) { if (i >= 0) db[coll].splice(i, 1); return; }
  if (i >= 0) db[coll][i] = val; else if (coll === 'pending' || coll === 'tickets' || coll === 'payments') db[coll].unshift(val); else db[coll].push(val);
}

// may this account create / change / delete this record, and which fields?
function rule(db, who, coll, key, server, after) {
  const deny = () => { throw httpError(403, 'هذا الحساب ما يقدر يعدّل هالبيانات.'); };
  const create = !server, del = after === null;
  if (who.type === 'admin') return null; // everything, full replace semantics
  const owns = (pid) => {
    const p = db.players.find((x) => x.id === pid);
    if (!p) return false;
    return who.type === 'coach' ? p.coach === who.id : p.parent === who.phone;
  };
  if (who.type === 'guest') {
    if (coll === 'pending' && create && !del) return 'create';
    deny();
  }
  switch (coll) {
    case 'players':
      if (create || del || !owns(key)) deny();
      return new Set(who.type === 'coach' ? ['att', 'skills', 'note', 'notifs', 'history'] : ['sub', 'notifs']);
    case 'parents':
      if (who.type === 'parent' && key === who.phone && !create && !del) return new Set(['consent', 'honor']);
      deny();
    case 'coaches':
      if (create || del) deny();
      if (who.type === 'coach' && key === who.id) return new Set(['inbox']);
      return new Set(['inbox']); // others may only drop a note into a coach's inbox
    case 'threads':
      if (del || !owns(key)) deny();
      return create ? 'create' : new Set(['msgs', 'unread']);
    case 'tickets':
      if (create && !del) return 'create';
      deny();
    case 'payments':
      if (who.type === 'parent' && create && !del && owns(after.pid)) return 'create';
      deny();
    case 'awards':
      if (who.type === 'coach' && create && !del && after.coach === who.id && owns(after.pid)) return 'create';
      deny();
    case 'events': {
      if (who.type === 'coach') {
        const team = (server || after)?.team;
        if (team !== who.id || (after && after.team !== who.id)) deny();
        return del ? 'delete' : create ? 'create' : null;
      }
      if (create || del) deny();
      return new Set(['rsvp']);
    }
    case 'pending':
      if (create && !del) return 'create';
      deny();
    default:
      deny();
  }
}

export function applyChanges(db, who, changes) {
  if (!Array.isArray(changes)) throw httpError(400, 'طلب غير صحيح.');
  if (changes.length > 60) throw httpError(413, 'تغييرات كثيرة في طلب واحد.');
  const next = clone(db);
  for (const ch of changes) {
    const { c: coll, k: key, before = null, after = null } = ch || {};
    if (![...COLL_ARRAY, ...COLL_MAP, ...SINGLE].includes(coll)) throw httpError(400, 'طلب غير صحيح.');
    if (SINGLE.includes(coll)) {
      if (who.type !== 'admin') throw httpError(403, 'هذي للإدارة بس.');
      if (coll === 'prices' && (!after || typeof after !== 'object' || Array.isArray(after))) throw httpError(400, 'طلب غير صحيح.');
      if (coll === 'offers' && !Array.isArray(after)) throw httpError(400, 'طلب غير صحيح.');
      putItem(next, coll, key, clone(after));
      continue;
    }
    const server = getItem(next, coll, key) || null;
    const r = rule(next, who, coll, key, server, after);
    if (r === 'create' || (server === null && after)) {
      if (server) continue; // already exists: ignore duplicate create
      const item = clone(after);
      if (coll === 'tickets') { if (who.type === 'parent') item.phone = who.phone; if (who.type === 'coach') item.coachId = who.id; }
      if (coll === 'events' && who.type === 'parent') throw httpError(403, 'غير مسموح.');
      if (coll === 'pending') { item.w = 'الآن'; if (JSON.stringify(item).length > 2000) throw httpError(413, 'طلب كبير.'); }
      putItem(next, coll, key, item);
    } else if (after === null) {
      if (r !== null && r !== 'delete') throw httpError(403, 'الحذف غير مسموح.');
      putItem(next, coll, key, null);
    } else if (r === null && who.type === 'admin') {
      putItem(next, coll, key, before ? mergeRecord(server, before, after, null) : clone(after));
    } else {
      putItem(next, coll, key, mergeRecord(server, before, after, r instanceof Set ? r : null));
    }
  }
  return next;
}

// ---------- coach check-in / check-out (time comes from the server, not the phone) ----------
export function riyadhNow(now = new Date()) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
  return { d: `${p.year}-${p.month}-${p.day}`, t: `${p.hour}:${p.minute}` };
}
export function clockCoach(db, who, kind, now) {
  if (who.type !== 'coach') throw httpError(403, 'تسجيل الحضور للمدربين بس.');
  if (kind !== 'in' && kind !== 'out') throw httpError(400, 'طلب غير صحيح.');
  const next = clone(db);
  next.coachLog = next.coachLog || {};
  const log = next.coachLog[who.id] = next.coachLog[who.id] || [];
  const { d, t } = riyadhNow(now);
  const today = log.find((x) => x.d === d);
  if (kind === 'in') {
    if (today) throw httpError(400, 'سجلت حضورك اليوم من قبل.');
    log.push({ d, in: t, out: null });
  } else {
    if (!today) throw httpError(400, 'سجّل حضورك أول.');
    if (today.out) throw httpError(400, 'سجلت انصرافك اليوم من قبل.');
    today.out = t;
  }
  if (log.length > 400) log.splice(0, log.length - 400);
  return next;
}
