'use strict';
/* VidhyaLabs API logic. Same JSON protocol the website, app, admin, driver and store pages already use. */
const crypto = require('crypto');
const db = require('./db');

const STATUSES = ['Placed', 'Confirmed', 'Ready for pickup', 'Out for delivery', 'Delivered', 'Cancelled'];
const LIMIT = 400;
const AREAS = ['Indus Town', 'Krishnapuram', 'Radhapuram', 'Ayodhya Bypass', 'Arera Colony', 'Ashoka Garden', 'Awadhpuri', 'Bagsewaniya', 'Bairagarh', 'Barkhedi', 'Bawadiya Kalan', 'Berasia Road', 'Bhel', 'Chuna Bhatti', 'Danish Kunj', 'Gulmohar', 'Govindpura', 'Habibganj', 'Hoshangabad Road', 'Jahangirabad', 'Karond', 'Katara Hills', 'Kohefiza', 'Kolar Road', 'Kotra Sultanabad', 'Lalghati', 'MP Nagar', 'Misrod', 'Neelbad', 'New Market', 'Old City', 'Piplani', 'Rachna Nagar', 'Ratibad', 'Saket Nagar', 'Shahpura', 'TT Nagar', 'Other Bhopal (add in address)'];   // all of Bhopal; keep in sync with data.js
const DAY2 = 2 * 86400000;

const ph = p => String(p || '').replace(/\D/g, '').slice(-10);
const str = (x, n) => String(x == null ? '' : x).slice(0, n || 500);
const num = x => Number(x) || 0;
const newId = prefix => prefix + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
const newPin = () => String(crypto.randomInt(100000, 1000000));
const hash = (phone, pin) => crypto.createHash('sha256').update('vl|' + ph(phone) + '|' + String(pin)).digest('hex');
const sameKey = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
const adminKey = () => process.env.ADMIN_KEY || process.env.ADMIN_PASSWORD || '';
const isAdmin = key => { const k = adminKey(); return !!k && typeof key === 'string' && sameKey(key, k); };
const q = (text, params) => db.run(text, params);
/* In-store barcode: EAN-13 starting with 2 (the range reserved for internal use), valid check digit. */
function eanCheck(d12) { let t = 0; for (let i = 0; i < 12; i++) t += Number(d12[i]) * (i % 2 ? 3 : 1); return String((10 - (t % 10)) % 10); }
async function genBarcode(storeId) {
  for (let n = 0; n < 20; n++) {
    let b = '2'; for (let i = 0; i < 11; i++) b += String(crypto.randomInt(0, 10));
    b += eanCheck(b);
    if (!(await q('SELECT 1 FROM store_items WHERE store_id = $1 AND barcode = $2', [storeId, b])).length) return b;
  }
  throw new Error('barcode');
}
const parseItems = v => (Array.isArray(v) ? v : (() => { try { return JSON.parse(v) || []; } catch (e) { return []; } })());

/* ---------- lockouts and rate limits (stored in Postgres so they work across serverless instances) ---------- */
async function isLocked(k, max) {
  const r = await q('SELECT n, until FROM rl WHERE k = $1', [k]);
  return !!(r[0] && Number(r[0].until) > Date.now() && Number(r[0].n) >= max);
}
async function hit(k, windowMs) {
  const now = Date.now();
  await q(`INSERT INTO rl (k, n, until) VALUES ($1, 1, $2)
           ON CONFLICT (k) DO UPDATE SET n = CASE WHEN rl.until < $3 THEN 1 ELSE rl.n + 1 END,
             until = CASE WHEN rl.until < $3 THEN $2 ELSE rl.until END`, [k, now + windowMs, now]);
  const r = await q('SELECT n FROM rl WHERE k = $1', [k]);
  return Number(r[0] && r[0].n) || 1;
}
const clear = k => q('DELETE FROM rl WHERE k = $1', [k]);

/* ---------- customers ---------- */
async function addOrder(d) {
  const c = d.customer || {}, id = str(d.id, 30);
  const phone = ph(c.phone);
  if (!id || phone.length !== 10 || !Array.isArray(d.lines) || !d.lines.length) return { ok: false, error: 'invalid order' };
  if (AREAS.indexOf(str(c.area, 60)) < 0) return { ok: false, error: 'we deliver in Bhopal only' };
  const items = d.lines.slice(0, 60).map(l => ({ text: str(l && l.text, 200), id: str(l && l.id, 40), qty: Math.max(0, Math.min(1000, Math.trunc(num(l && l.qty)))), shop: str(l && l.shop, 40) }));
  // products sold by a partner shop: the shop's own price applies, stock must be there, and the order goes to that shop
  const shopLines = items.filter(l => l.shop);
  let storeId = '';
  if (shopLines.length) {
    const shops = Array.from(new Set(shopLines.map(l => l.shop)));
    if (shops.length > 1) return { ok: false, error: 'one shop per order' };
    storeId = shops[0];
    const have = await q(`SELECT i.item_id, i.price, i.stock, i.available FROM store_items i JOIN stores s ON s.id = i.store_id WHERE i.store_id = $1 AND s.status = 'Approved' AND i.item_id = ANY($2::text[])`, [storeId, shopLines.map(l => l.id)]);
    const by = {}; have.forEach(r => { by[r.item_id] = r; });
    const want = {}; shopLines.forEach(l => { want[l.id] = (want[l.id] || 0) + l.qty; });
    for (const l of d.lines.slice(0, 60)) {
      const sid = str(l && l.shop, 40); if (!sid) continue;
      const r = by[str(l.id, 40)];
      if (!r || !r.available || want[str(l.id, 40)] > Math.trunc(num(r.stock))) return { ok: false, error: 'out of stock', item: str(l.id, 40) };
      if (Math.abs(num(l.price) - num(r.price)) > 0.001) return { ok: false, error: 'price changed', item: str(l.id, 40) };
    }
  }
  const now = Date.now();
  const r = await q(`INSERT INTO orders (id, at, status, name, phone, area, address, payment, slot, when_text, notes, total, unpriced, items, updated, store)
    VALUES ($1,$2,'Placed',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$2,$14) ON CONFLICT (id) DO NOTHING RETURNING id`,
    [id, now, str(c.name, 80), phone, str(c.area, 60), str(c.address, 300), str(d.payment, 40), str(d.slot, 60), str(d.when, 80), str(d.notes, 300),
      num(d.total), Math.trunc(num(d.unpriced)), JSON.stringify(items), storeId]);
  return r.length ? { ok: true } : { ok: true, duplicate: true };
}

/** Public: everything the approved partner shops have in stock, at the price the shop set. */
async function shopCatalog() {
  const r = await q(`SELECT i.store_id, i.item_id, i.name, i.variant, i.price, i.stock, i.mrp, i.image, s.name AS shop FROM store_items i JOIN stores s ON s.id = i.store_id
    WHERE s.status = 'Approved' AND i.available AND i.stock > 0 AND i.price > 0 ORDER BY i.name, i.variant LIMIT 1500`);
  return { ok: true, items: r.map(x => ({ shop: x.store_id, shopName: x.shop, id: x.item_id, name: x.name, variant: x.variant, price: num(x.price), mrp: num(x.mrp), image: x.image || '', stock: Math.trunc(num(x.stock)) })) };
}

async function addMessage(d) {
  const c = d.customer || {}, phone = ph(c.phone), text = str(d.text, 1000).trim();
  if (phone.length !== 10 || !text) return { ok: false, error: 'invalid message' };
  await q('INSERT INTO messages (at, phone, name, sender, text) VALUES ($1,$2,$3,$4,$5)', [Date.now(), phone, str(c.name, 80), 'customer', text]);
  return { ok: true };
}

async function addSignup(d) {
  const phone = ph(d.phone);
  if (phone.length !== 10) return { ok: false, error: 'invalid signup' };
  const interests = Array.isArray(d.interests) ? d.interests.slice(0, 12).map(x => str(x, 40)).join(', ') : '';
  await q('INSERT INTO waitlist (at, name, phone, area, interests) VALUES ($1,$2,$3,$4,$5)', [Date.now(), str(d.name, 80), phone, str(d.area, 80), interests]);
  return { ok: true };
}

/** Customer app asks for the status of its own orders and replies from the team. */
async function track(d) {
  const phone = ph(d.phone), ids = (Array.isArray(d.ids) ? d.ids : []).slice(0, 40).map(x => str(x, 30));
  if (phone.length !== 10) return { ok: false, error: 'invalid phone' };
  const orders = {};
  if (ids.length) (await q('SELECT id, status FROM orders WHERE phone = $1 AND id = ANY($2::text[])', [phone, ids])).forEach(r => { orders[r.id] = r.status; });
  const rep = await q(`SELECT at, text FROM (SELECT at, text FROM messages WHERE phone = $1 AND sender = 'team' ORDER BY at DESC LIMIT 50) t ORDER BY at ASC`, [phone]);
  return { ok: true, orders, replies: rep.map(r => ({ at: Number(r.at), text: r.text })) };
}

/* ---------- partner stores ---------- */
async function storeApply(d) {
  const name = str(d.name, 100).trim(), owner = str(d.owner, 80).trim(), phone = ph(d.phone), area = str(d.area, 80).trim(), address = str(d.address, 300).trim();
  if (name.length < 2 || owner.length < 2 || phone.length !== 10 || !area || !address) return { ok: false, error: 'invalid' };
  const pin = d.pin == null || d.pin === '' ? '' : String(d.pin);
  if (pin && !/^\d{6}$/.test(pin)) return { ok: false, error: 'invalid pin' };
  const cats = (Array.isArray(d.categories) ? d.categories : []).slice(0, 12).map(x => str(x, 40)).join(', ');
  const now = Date.now();
  try {
    await q(`INSERT INTO stores (id, at, status, name, owner, phone, area, address, categories, fssai, notes, pinhash, updated)
             VALUES ($1,$2,'Pending',$3,$4,$5,$6,$7,$8,$9,$10,$11,$2)`, [newId('S'), now, name, owner, phone, area, address, cats, str(d.fssai, 40), str(d.notes, 400), pin ? hash(phone, pin) : '']);
  } catch (e) {
    if (e && String(e.code) === '23505') return { ok: false, error: 'already applied' };
    throw e;
  }
  return { ok: true };
}

/* Five wrong PINs lock that phone number for 15 minutes. */
async function authRole(d, table, role) {
  const phone = ph(d.phone), pin = String(d.pin == null ? '' : d.pin);
  if (phone.length !== 10 || !pin) return null;
  const who = role + phone;
  if (await isLocked(who, 5)) return { locked: true };
  const cond = table === 'stores' ? "status IN ('Pending','Approved') AND pinhash <> ''" : 'active = true';
  const r = await q(`SELECT * FROM ${table} WHERE phone = $1 AND ${cond}`, [phone]);
  const row = r[0];
  if (!row || !sameKey(row.pinhash, hash(phone, pin))) { await hit(who, 15 * 60000); return null; }
  await clear(who);
  return row;
}

async function storeApi(d) {
  const st = await authRole(d, 'stores', 's');
  if (st && st.locked) return { ok: false, error: 'locked' };
  if (!st) return { ok: false, error: 'auth' };
  if (d.action === 'me') return { ok: true, store: { name: st.name, status: st.status, area: st.area } };
  if (d.action === 'profile') return { ok: true, profile: { name: st.name, owner: st.owner, phone: ph(st.phone), area: st.area, address: st.address, categories: String(st.categories || '').split(', ').filter(Boolean), fssai: st.fssai || '', status: st.status } };
  if (d.action === 'profile_save') {
    const name = str(d.name, 100).trim(), owner = str(d.owner, 80).trim(), phone = ph(d.new_phone), area = str(d.area, 80).trim(), address = str(d.address, 300).trim();
    if (name.length < 2 || owner.length < 2 || phone.length !== 10 || !area || !address) return { ok: false, error: 'invalid' };
    const cats = (Array.isArray(d.categories) ? d.categories : []).slice(0, 12).map(x => str(x, 40)).join(', ');
    const moved = phone !== ph(st.phone);
    try {
      await q('UPDATE stores SET name = $2, owner = $3, phone = $4, area = $5, address = $6, categories = $7, fssai = $8, pinhash = $9, updated = $10 WHERE id = $1',
        [st.id, name, owner, phone, area, address, cats, str(d.fssai, 40), moved ? hash(phone, String(d.pin)) : st.pinhash, Date.now()]);
    } catch (e) { if (e && String(e.code) === '23505') return { ok: false, error: 'phone already used' }; throw e; }
    if (moved) { await clear('s' + ph(st.phone)); await clear('s' + phone); }
    return { ok: true, phoneChanged: moved };
  }
  if (d.action === 'pin_change') {
    const np = d.new_pin == null ? '' : String(d.new_pin);
    if (!/^\d{6}$/.test(np)) return { ok: false, error: 'invalid pin' };
    await q('UPDATE stores SET pinhash = $2, updated = $3 WHERE id = $1', [st.id, hash(ph(st.phone), np), Date.now()]);
    return { ok: true };
  }
  if (st.status !== 'Approved') return d.action === 'list' ? { ok: true, store: { name: st.name, status: st.status }, orders: [] } : { ok: false, error: 'not approved' };
  if (d.action === 'items') {
    const r = await q('SELECT item_id, name, variant, price, stock, available, barcode, mrp, image FROM store_items WHERE store_id = $1 ORDER BY name, variant LIMIT 500', [st.id]);
    return { ok: true, items: r.map(i => ({ id: i.item_id, name: i.name, variant: i.variant, price: num(i.price), stock: Math.trunc(num(i.stock)), available: !!i.available, barcode: i.barcode || '', mrp: num(i.mrp), image: i.image || '' })) };
  }
  if (d.action === 'item_save') {
    const it = d.item || {}, name = str(it.name, 100).trim(), price = Number(it.price), stock = Number(it.stock);
    let id = str(it.id, 40).replace(/[^\w-]/g, '');
    if (!id) id = 'c' + crypto.randomBytes(5).toString('hex');
    if (name.length < 2 || !isFinite(price) || price < 0 || price > 100000 || !Number.isInteger(stock) || stock < 0 || stock > 100000) return { ok: false, error: 'invalid item' };
    const prev = (await q('SELECT barcode, mrp, image FROM store_items WHERE store_id = $1 AND item_id = $2', [st.id, id]))[0];
    const mrp = it.mrp === undefined ? (prev ? num(prev.mrp) : 0) : Number(it.mrp || 0);
    if (!isFinite(mrp) || mrp < 0 || mrp > 100000 || (mrp > 0 && mrp < price)) return { ok: false, error: 'mrp below price' };
    const img = it.image === undefined ? (prev ? prev.image : '') : String(it.image || '');
    if (img && (!/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(img) || img.length > 60000)) return { ok: false, error: 'invalid image' };
    if (!prev && Number((await q('SELECT count(*) AS n FROM store_items WHERE store_id = $1', [st.id]))[0].n) >= 500) return { ok: false, error: 'too many items' };
    let bc = it.barcode === undefined ? (prev ? prev.barcode : '') : String(it.barcode == null ? '' : it.barcode).trim();
    if (bc && !/^[0-9A-Za-z.\-]{4,24}$/.test(bc)) return { ok: false, error: 'invalid barcode' };
    if (!bc && (!prev || it.generate)) bc = await genBarcode(st.id);
    try {
      await q(`INSERT INTO store_items (store_id, item_id, name, variant, price, stock, available, updated, barcode, mrp, image) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        ON CONFLICT (store_id, item_id) DO UPDATE SET name = $3, variant = $4, price = $5, stock = $6, available = $7, updated = $8, barcode = $9, mrp = $10, image = $11`,
        [st.id, id, name, str(it.variant, 60).trim(), Math.round(price * 100) / 100, stock, it.available !== false, Date.now(), bc, Math.round(mrp * 100) / 100, img]);
    } catch (e) { if (e && String(e.code) === '23505') return { ok: false, error: 'barcode already used' }; throw e; }
    return { ok: true, id, barcode: bc };
  }
  if (d.action === 'item_delete') {
    await q('DELETE FROM store_items WHERE store_id = $1 AND item_id = $2', [st.id, str(d.id, 40)]);
    return { ok: true };
  }
  if (d.action === 'sale') {                        // offline (counter) sale: stock goes down at once
    const L = Array.isArray(d.lines) ? d.lines.slice(0, 40) : [];
    const pay = ['Cash', 'UPI', 'Card'].indexOf(d.payment) > -1 ? d.payment : 'Cash';
    if (!L.length) return { ok: false, error: 'invalid sale' };
    const want = {}; for (const l of L) { const id = str(l && l.id, 40), n = Number(l && l.qty); if (!id || !Number.isInteger(n) || n < 1 || n > 10000) return { ok: false, error: 'invalid sale' }; want[id] = (want[id] || 0) + n; }
    const rows = await q('SELECT item_id, name, variant, price FROM store_items WHERE store_id = $1 AND item_id = ANY($2)', [st.id, Object.keys(want)]);
    if (rows.length !== Object.keys(want).length) return { ok: false, error: 'unknown item' };
    const info = {}; rows.forEach(r => { info[r.item_id] = r; });
    const lines = [], taken = []; let total = 0;
    for (const l of L) {
      const it = info[str(l.id, 40)], price = l.price == null || l.price === '' ? num(it.price) : Number(l.price);
      if (!isFinite(price) || price < 0 || price > 100000) { for (const t of taken) await q('UPDATE store_items SET stock = stock + $3 WHERE store_id = $1 AND item_id = $2', [st.id, t[0], t[1]]); return { ok: false, error: 'invalid sale' }; }
      lines.push({ id: it.item_id, name: it.name, variant: it.variant, qty: Number(l.qty), price }); total += price * Number(l.qty);
    }
    for (const id of Object.keys(want)) {            // take stock atomically, per item; undo everything if one item is short
      const ok = await q('UPDATE store_items SET stock = stock - $3, updated = $4 WHERE store_id = $1 AND item_id = $2 AND stock >= $3 RETURNING item_id', [st.id, id, want[id], Date.now()]);
      if (!ok.length) { for (const t of taken) await q('UPDATE store_items SET stock = stock + $3 WHERE store_id = $1 AND item_id = $2', [st.id, t[0], t[1]]); return { ok: false, error: 'not enough stock', item: info[id].name }; }
      taken.push([id, want[id]]);
    }
    const sid = newId('SL'), now = Date.now();
    await q('INSERT INTO store_sales (id, store_id, at, status, payment, customer, phone, total, lines, updated) VALUES ($1,$2,$3,\'Active\',$4,$5,$6,$7,$8,$3)',
      [sid, st.id, now, pay, str(d.customer, 80).trim(), ph(d.cust_phone), Math.round(total * 100) / 100, JSON.stringify(lines)]);
    return { ok: true, id: sid, total: Math.round(total * 100) / 100 };
  }
  if (d.action === 'sale_void') {                   // undo an offline sale and put the stock back
    const sl = (await q(`UPDATE store_sales SET status = 'Void', updated = $3 WHERE id = $1 AND store_id = $2 AND status = 'Active' RETURNING lines`, [str(d.id, 30), st.id, Date.now()]))[0];
    if (!sl) return { ok: false, error: 'not found' };
    for (const l of parseItems(sl.lines)) await q('UPDATE store_items SET stock = stock + $3, updated = $4 WHERE store_id = $1 AND item_id = $2', [st.id, str(l.id, 40), Math.trunc(l.qty), Date.now()]);
    return { ok: true };
  }
  if (d.action === 'sales') {                       // report: offline counter sales + delivered online orders
    const IST = 19800000, DAYMS = 86400000, now = Date.now(), t0 = Math.floor((now + IST) / DAYMS) * DAYMS - IST;
    const from = d.range === 'month' ? t0 - 29 * DAYMS : d.range === 'week' ? t0 - 6 * DAYMS : t0;
    const off = await q(`SELECT id, at, status, payment, customer, total, lines FROM store_sales WHERE store_id = $1 AND at >= $2 ORDER BY at DESC LIMIT 300`, [st.id, from]);
    const on = await q(`SELECT id, updated, total, unpriced, items FROM orders WHERE store = $1 AND status = 'Delivered' AND updated >= $2 ORDER BY updated DESC LIMIT 300`, [st.id, from]);
    const act = off.filter(x => x.status === 'Active');
    const sum = a => Math.round(a.reduce((t, x) => t + num(x.total), 0) * 100) / 100;
    const rows = off.map(x => ({ id: x.id, at: Number(x.at), channel: 'offline', status: x.status, payment: x.payment, customer: x.customer, total: num(x.total), lines: parseItems(x.lines).map(l => ({ text: l.qty + ' × ' + l.name + (l.variant ? ' (' + l.variant + ')' : ''), qty: l.qty })) }))
      .concat(on.map(x => ({ id: x.id, at: Number(x.updated), channel: 'online', status: 'Delivered', payment: '', customer: '', total: num(x.total), lines: parseItems(x.items).map(l => ({ text: l.text, qty: l.qty || 0 })) })))
      .sort((a, b) => b.at - a.at).slice(0, 150);
    return { ok: true, range: d.range || 'today', summary: { offline: { count: act.length, total: sum(act) }, online: { count: on.length, total: sum(on) }, total: Math.round((sum(act) + sum(on)) * 100) / 100 }, sales: rows };
  }
  if (d.action === 'list') {
    const r = await q(`SELECT * FROM (SELECT * FROM orders WHERE store = $1 AND status <> 'Cancelled' AND (status <> 'Delivered' OR updated > $2)
      ORDER BY at DESC LIMIT ${LIMIT}) t ORDER BY at DESC`, [st.id, Date.now() - DAY2]);
    // stores see what to pack, not who the customer is
    return { ok: true, store: { name: st.name }, orders: r.map(o => ({ id: o.id, at: Number(o.at), status: o.status, area: o.area, slot: o.slot, lines: parseItems(o.items) })) };
  }
  if (d.action === 'ready') {
    const r = await q(`UPDATE orders SET status = 'Ready for pickup', updated = $3 WHERE id = $1 AND store = $2 AND status IN ('Placed','Confirmed') RETURNING id`, [str(d.id, 30), st.id, Date.now()]);
    if (r.length) {                                   // the shop is packing this order: take the items out of its stock
      const o = (await q('SELECT items FROM orders WHERE id = $1', [str(d.id, 30)]))[0];
      for (const l of parseItems(o && o.items)) if (l && l.id && l.qty > 0) await q('UPDATE store_items SET stock = GREATEST(stock - $3, 0), updated = $4 WHERE store_id = $1 AND item_id = $2', [st.id, str(l.id, 40), Math.trunc(l.qty), Date.now()]);
      return { ok: true };
    }
    const e = await q('SELECT 1 FROM orders WHERE id = $1 AND store = $2', [str(d.id, 30), st.id]);
    return { ok: false, error: e.length ? 'not allowed' : 'not found' };
  }
  return { ok: false, error: 'unknown action' };
}

/* ---------- delivery drivers ---------- */
async function driverApi(d) {
  const dr = await authRole(d, 'drivers', 'd');
  if (dr && dr.locked) return { ok: false, error: 'locked' };
  if (!dr) return { ok: false, error: 'auth' };
  if (d.action === 'list') {
    const r = await q(`SELECT * FROM (SELECT * FROM orders WHERE driver = $1 AND status <> 'Cancelled' AND (status <> 'Delivered' OR updated > $2)
      ORDER BY at DESC LIMIT ${LIMIT}) t ORDER BY at DESC`, [dr.id, Date.now() - DAY2]);
    return { ok: true, driver: { name: dr.name }, orders: r.map(o => ({
      id: o.id, at: Number(o.at), status: o.status, payment: o.payment, slot: o.slot, when: o.when_text, notes: o.notes, total: num(o.total), unpriced: num(o.unpriced), lines: parseItems(o.items),
      customer: { name: o.name, phone: ph(o.phone), area: o.area, address: o.address } })) };
  }
  if (d.action === 'status') {
    if (d.status !== 'Out for delivery' && d.status !== 'Delivered') return { ok: false, error: 'bad status' };
    const r = await q(`UPDATE orders SET status = $3, updated = $4 WHERE id = $1 AND driver = $2 AND status <> 'Cancelled' RETURNING id`, [str(d.id, 30), dr.id, d.status, Date.now()]);
    if (r.length) return { ok: true };
    const e = await q('SELECT status FROM orders WHERE id = $1 AND driver = $2', [str(d.id, 30), dr.id]);
    return { ok: false, error: e.length ? 'cancelled' : 'not found' };
  }
  return { ok: false, error: 'unknown action' };
}

/* ---------- admin ---------- */
async function admin(d, ip) {
  const lockKey = 'a' + ip;
  if (await isLocked(lockKey, 10)) return { ok: false, error: 'locked' };
  if (!isAdmin(d.key)) { await hit(lockKey, 15 * 60000); return { ok: false, error: 'auth' }; }
  await clear(lockKey);

  if (d.action === 'list') {
    const [o, m, w, dr, s] = await Promise.all([
      q(`SELECT * FROM (SELECT * FROM orders ORDER BY at DESC LIMIT ${LIMIT}) t ORDER BY at DESC`),
      q(`SELECT * FROM (SELECT * FROM messages ORDER BY at DESC, id DESC LIMIT ${LIMIT}) t ORDER BY at ASC, id ASC`),
      q(`SELECT * FROM waitlist ORDER BY at DESC LIMIT ${LIMIT}`),
      q('SELECT * FROM drivers ORDER BY created ASC'),
      q('SELECT stores.*, (SELECT count(*) FROM store_items i WHERE i.store_id = stores.id) AS n_items FROM stores ORDER BY at DESC')]);
    return { ok: true, statuses: STATUSES,
      orders: o.map(r => ({ id: r.id, at: Number(r.at), status: r.status, payment: r.payment, slot: r.slot, when: r.when_text, notes: r.notes, total: num(r.total), unpriced: num(r.unpriced),
        lines: parseItems(r.items), driver: r.driver || '', store: r.store || '', customer: { name: r.name, phone: ph(r.phone), area: r.area, address: r.address } })),
      messages: m.map(r => ({ at: Number(r.at), phone: ph(r.phone), name: r.name, from: r.sender, text: r.text })),
      waitlist: w.map(r => ({ at: Number(r.at), name: r.name, phone: ph(r.phone), area: r.area, interests: String(r.interests || '').split(', ').filter(Boolean) })),
      drivers: dr.map(r => ({ id: r.id, name: r.name, phone: ph(r.phone), active: !!r.active })),
      stores: s.map(r => ({ id: r.id, at: Number(r.at), status: r.status, name: r.name, owner: r.owner, phone: ph(r.phone), area: r.area, address: r.address,
        categories: String(r.categories || '').split(', ').filter(Boolean), fssai: r.fssai, notes: r.notes, items: Number(r.n_items || 0) })) };
  }
  if (d.action === 'status') {
    if (STATUSES.indexOf(d.status) < 0) return { ok: false, error: 'bad status' };
    const r = await q('UPDATE orders SET status = $2, updated = $3 WHERE id = $1 RETURNING id', [str(d.id, 30), d.status, Date.now()]);
    return r.length ? { ok: true } : { ok: false, error: 'not found' };
  }
  if (d.action === 'assign') {
    const id = str(d.id, 30), drv = str(d.driver, 30), sto = str(d.store, 30);
    if (!(await q('SELECT 1 FROM orders WHERE id = $1', [id])).length) return { ok: false, error: 'not found' };
    if (drv && !(await q('SELECT 1 FROM drivers WHERE id = $1 AND active = true', [drv])).length) return { ok: false, error: 'unknown driver' };
    if (sto && !(await q(`SELECT 1 FROM stores WHERE id = $1 AND status = 'Approved'`, [sto])).length) return { ok: false, error: 'unknown store' };
    await q('UPDATE orders SET driver = $2, store = $3, updated = $4 WHERE id = $1', [id, drv, sto, Date.now()]);
    return { ok: true };
  }
  if (d.action === 'reply') {
    const phone = ph(d.phone), text = str(d.text, 1000).trim();
    if (phone.length !== 10 || !text) return { ok: false, error: 'invalid reply' };
    await q('INSERT INTO messages (at, phone, name, sender, text) VALUES ($1,$2,$3,$4,$5)', [Date.now(), phone, str(d.name, 80), 'team', text]);
    return { ok: true };
  }
  if (d.action === 'driverSave') {
    const name = str(d.name, 80).trim(), phone = ph(d.phone), active = d.active !== false;
    if (name.length < 2 || phone.length !== 10) return { ok: false, error: 'invalid driver' };
    const me = d.id ? (await q('SELECT * FROM drivers WHERE id = $1', [str(d.id, 30)]))[0] : null;
    const clash = await q('SELECT id FROM drivers WHERE phone = $1', [phone]);
    if (clash.some(r => !me || r.id !== me.id)) return { ok: false, error: 'phone already used' };
    if (!me) {
      const pin = newPin(), id = newId('D');
      await q('INSERT INTO drivers (id, name, phone, pinhash, active, created) VALUES ($1,$2,$3,$4,$5,$6)', [id, name, phone, hash(phone, pin), active, Date.now()]);
      return { ok: true, id, pin };
    }
    let pin = null;
    if (d.resetPin || ph(me.phone) !== phone) pin = newPin();
    await q('UPDATE drivers SET name = $2, phone = $3, active = $4, pinhash = COALESCE($5, pinhash) WHERE id = $1', [me.id, name, phone, active, pin ? hash(phone, pin) : null]);
    if (pin) await clear('d' + phone);
    return { ok: true, id: me.id, pin };
  }
  if (d.action === 'driverDelete') {
    const id = str(d.id, 30), dr = (await q('SELECT phone FROM drivers WHERE id = $1', [id]))[0];
    if (!dr) return { ok: false, error: 'not found' };
    await q(`UPDATE orders SET driver = '' WHERE driver = $1 AND status NOT IN ('Delivered','Cancelled')`, [id]);
    await q('DELETE FROM drivers WHERE id = $1', [id]); await clear('d' + ph(dr.phone));
    return { ok: true };
  }
  if (d.action === 'storeDelete') {
    const id = str(d.id, 30), st = (await q('SELECT phone FROM stores WHERE id = $1', [id]))[0];
    if (!st) return { ok: false, error: 'not found' };
    await q(`UPDATE orders SET store = '' WHERE store = $1 AND status NOT IN ('Delivered','Cancelled')`, [id]);
    await q('DELETE FROM store_items WHERE store_id = $1', [id]); await q('DELETE FROM store_sales WHERE store_id = $1', [id]); await q('DELETE FROM stores WHERE id = $1', [id]); await clear('s' + ph(st.phone));
    return { ok: true };
  }
  if (d.action === 'storeSave') {                 // admin adds a shop directly (approved at once) or edits one
    const name = str(d.name, 100).trim(), owner = str(d.owner, 80).trim(), phone = ph(d.phone), area = str(d.area, 80).trim(), address = str(d.address, 300).trim();
    if (name.length < 2 || owner.length < 2 || phone.length !== 10 || !area || !address) return { ok: false, error: 'invalid store' };
    const cats = (Array.isArray(d.categories) ? d.categories : []).slice(0, 12).map(x => str(x, 40)).join(', ');
    const me = d.id ? (await q('SELECT * FROM stores WHERE id = $1', [str(d.id, 30)]))[0] : null;
    if (d.id && !me) return { ok: false, error: 'not found' };
    try {
      if (!me) {
        const pin = newPin(), id = newId('S'), now = Date.now();
        await q(`INSERT INTO stores (id, at, status, name, owner, phone, area, address, categories, fssai, notes, pinhash, updated)
                 VALUES ($1,$2,'Approved',$3,$4,$5,$6,$7,$8,$9,$10,$11,$2)`, [id, now, name, owner, phone, area, address, cats, str(d.fssai, 40), str(d.notes, 400), hash(phone, pin)]);
        return { ok: true, id, pin };
      }
      const phoneChanged = ph(me.phone) !== phone;
      const pin = phoneChanged && me.pinhash ? newPin() : null;
      await q(`UPDATE stores SET name = $2, owner = $3, phone = $4, area = $5, address = $6, categories = $7, fssai = $8, pinhash = COALESCE($9, pinhash), updated = $10 WHERE id = $1`,
        [me.id, name, owner, phone, area, address, cats, str(d.fssai, 40), pin ? hash(phone, pin) : null, Date.now()]);
      if (pin) await clear('s' + phone);
      return { ok: true, id: me.id, pin };
    } catch (e) { if (e && String(e.code) === '23505') return { ok: false, error: 'phone already used' }; throw e; }
  }
  if (d.action === 'storeDecide') {
    const id = str(d.id, 30), st = (await q('SELECT * FROM stores WHERE id = $1', [id]))[0];
    if (!st) return { ok: false, error: 'not found' };
    if (d.decision === 'approve' || d.decision === 'resetpin') {
      if (d.decision === 'resetpin' && st.status !== 'Approved') return { ok: false, error: 'not approved' };
      if (d.decision === 'approve' && st.pinhash) {      // the shop chose its own PIN when it applied
        try { await q(`UPDATE stores SET status = 'Approved', updated = $2 WHERE id = $1`, [id, Date.now()]); }
        catch (e) { if (e && String(e.code) === '23505') return { ok: false, error: 'already applied' }; throw e; }
        return { ok: true, selfPin: true };
      }
      const pin = newPin();
      try { await q(`UPDATE stores SET status = 'Approved', pinhash = $2, updated = $3 WHERE id = $1`, [id, hash(st.phone, pin), Date.now()]); }
      catch (e) { if (e && String(e.code) === '23505') return { ok: false, error: 'already applied' }; throw e; }
      await clear('s' + ph(st.phone));
      return { ok: true, pin };
    }
    if (d.decision === 'reject' || d.decision === 'suspend') {
      await q(`UPDATE stores SET status = $2, pinhash = '', updated = $3 WHERE id = $1`, [id, d.decision === 'reject' ? 'Rejected' : 'Suspended', Date.now()]);
      return { ok: true };
    }
    return { ok: false, error: 'bad decision' };
  }
  return { ok: false, error: 'unknown action' };
}

/* ---------- entry ---------- */
const PUBLIC_WRITES = { order: 1, message: 1, signup: 1, store_apply: 1 };

async function handle(d, ip) {
  if (!d || typeof d !== 'object') return { ok: false, error: 'bad request' };
  if (PUBLIC_WRITES[d.type]) {
    const n = await hit('w' + ip, 60000);       // 40 public submissions per minute per IP
    if (n > 40) return { ok: false, error: 'slow down' };
  }
  switch (d.type) {
    case 'order': return addOrder(d);
    case 'message': return addMessage(d);
    case 'signup': return addSignup(d);
    case 'track': return track(d);
    case 'shops': return shopCatalog();
    case 'store_apply': return storeApply(d);
    case 'driver': return driverApi(d);
    case 'store': return storeApi(d);
    case 'admin': return admin(d, ip);
  }
  return { ok: false, error: 'unknown type' };
}

module.exports = { handle, hash, ph, STATUSES, adminKey };
