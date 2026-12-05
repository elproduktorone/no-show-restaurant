'use strict';
/* No-Show Restaurant — serveur autonome, sans dépendance (Node 12+).
   Données : un fichier JSON (DATA_DIR/data.json), sauvegardes quotidiennes dans DATA_DIR/backups. */
var http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), tls = require('tls'), zlib = require('zlib');

/* Codes secrets facultatifs dans DATA_DIR/secrets.env (KEY=valeur), si absents des variables d'environnement */
(function () { try { var f = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'secrets.env'); String(fs.readFileSync(f, 'utf8')).split(/\r?\n/).forEach(function (l) { var m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(l); if (m && !process.env[m[1]]) process.env[m[1]] = m[2]; }); } catch (e) {} })();
var PORT = +process.env.PORT || 8087;
var HOST = process.env.HOST || '127.0.0.1';
var DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
var INVITE = process.env.INVITE_CODE || '';
var SECURE = process.env.SECURE_COOKIE === '1';
var SMTP_HOST = process.env.SMTP_HOST || 'smtp.gmail.com', SMTP_PORT = +process.env.SMTP_PORT || 465, SMTP_INSECURE = process.env.SMTP_INSECURE === '1';
var TZ = process.env.TZ_RESTO || 'Europe/Brussels';
var SIGNUP_MODE = process.env.SIGNUP || 'open'; // open : tout le monde ; single : un seul restaurant ; closed : personne
var ADMINS = String(process.env.ADMIN_EMAILS || '').toLowerCase().split(',').map(function (s) { return s.trim(); }).filter(Boolean);
function signupOpen() { return SIGNUP_MODE === 'closed' ? false : SIGNUP_MODE === 'single' ? Object.keys(D.tenants).length === 0 : true; }
var SYS_MAIL = process.env.SYS_SMTP_USER && process.env.SYS_SMTP_PASS ? { user: process.env.SYS_SMTP_USER, pass: String(process.env.SYS_SMTP_PASS).replace(/\s+/g, '') } : null;
var FILE = path.join(DIR, 'data.json');
var BK = path.join(DIR, 'backups');
var INDEX = path.join(__dirname, 'index.html');
var COLS = ['config', 'reservations', 'suivi', 'qr'];
var ROLES = ['patron', 'maitre', 'serveur'];

fs.mkdirSync(BK, { recursive: true });
var D = { users: {}, tenants: {}, sessions: {} };
if (fs.existsSync(FILE)) {
  try { D = JSON.parse(fs.readFileSync(FILE, 'utf8')); }
  catch (e) { console.error('data.json illisible, arrêt pour ne rien écraser :', e.message); process.exit(1); }
}

/* ---------- persistance ---------- */
var saveT = null;
function save() { if (saveT) return; saveT = setTimeout(flush, 150); }
function flush() {
  saveT = null;
  var tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(D), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}
function backup() {
  try {
    if (!fs.existsSync(FILE)) return;
    var name = 'data-' + new Date().toISOString().slice(0, 10) + '.json';
    if (!fs.existsSync(path.join(BK, name))) fs.copyFileSync(FILE, path.join(BK, name));
    var all = fs.readdirSync(BK).filter(function (f) { return /^data-.*\.json$/.test(f); }).sort();
    while (all.length > 14) fs.unlinkSync(path.join(BK, all.shift()));
  } catch (e) { console.error('sauvegarde', e.message); }
}
backup(); setInterval(backup, 6 * 3600 * 1000);
function cleanSessions() { var n = Date.now(), k; for (k in D.sessions) if (D.sessions[k].exp < n) delete D.sessions[k]; save(); }
setInterval(cleanSessions, 3600 * 1000);
process.on('SIGTERM', function () { if (saveT) { clearTimeout(saveT); flush(); } process.exit(0); });
process.on('SIGINT', function () { if (saveT) { clearTimeout(saveT); flush(); } process.exit(0); });

/* ---------- utilitaires ---------- */
function rid(n) { return crypto.randomBytes(n || 9).toString('hex'); }
function sha(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function hashPw(pw, salt) { salt = salt || rid(16); return { salt: salt, hash: crypto.scryptSync(String(pw), salt, 64).toString('hex') }; }
function checkPw(u, pw) { var h = Buffer.from(hashPw(pw, u.salt).hash, 'hex'), g = Buffer.from(u.hash, 'hex'); return h.length === g.length && crypto.timingSafeEqual(h, g); }
function safeEq(a, b) { var x = Buffer.from(sha(String(a))), y = Buffer.from(sha(String(b))); return crypto.timingSafeEqual(x, y); }
function isObj(o) { return o && typeof o === 'object' && !Array.isArray(o); }
function merge(a, b) { for (var k in b) { if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue; if (isObj(b[k]) && isObj(a[k])) merge(a[k], b[k]); else a[k] = b[k]; } return a; }
function clone(o) { return JSON.parse(JSON.stringify(o)); }
function str(v, max) { return typeof v === 'string' ? v.trim().slice(0, max || 200) : ''; }
function emailOk(e) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e); }
function ipOf(req) { var f = req.headers['x-forwarded-for']; return ((HOST === '127.0.0.1' || process.env.TRUST_PROXY === '1') && f ? String(f).split(',')[0].trim() : req.socket.remoteAddress) || '?'; }

var fails = {}, signups = { day: '', ip: {}, n: 0 };
function limited(ip) { var f = fails[ip]; return f && f.n >= 10 && Date.now() - f.t < 15 * 60000; }
function fail(ip) { var f = fails[ip]; if (!f || Date.now() - f.t > 15 * 60000) f = fails[ip] = { n: 0, t: Date.now() }; f.n++; }
setInterval(function () { fails = {}; }, 3600 * 1000);

function send(res, code, obj, headers) {
  var b = JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers || {}));
  res.end(b);
}
function err(res, code, msg) { send(res, code, { error: msg }); }
function body(req, cb) {
  var chunks = [], n = 0, dead = false;
  req.on('data', function (c) { n += c.length; if (n > 450000) { dead = true; req.destroy(); } else chunks.push(c); });
  req.on('end', function () { if (dead) return; var j = null; try { j = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (e) {} cb(isObj(j) ? j : null); });
}
function cookie(req) { var m = /(?:^|;\s*)ns=([a-f0-9]{48})/.exec(req.headers.cookie || ''); return m ? m[1] : ''; }
function setCookie(tok, age) { return 'ns=' + tok + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + age + (SECURE ? '; Secure' : ''); }
function auth(req) {
  var t = cookie(req); if (!t) return null;
  var s = D.sessions[sha(t)]; if (!s || s.exp < Date.now()) return null;
  var u = D.users[s.uid]; if (!u || !D.tenants[u.tid]) return null;
  return u;
}
function login(res, u) {
  var tok = rid(24); D.sessions[sha(tok)] = { uid: u.id, exp: Date.now() + 30 * 864e5 }; save();
  send(res, 200, { ok: true }, { 'Set-Cookie': setCookie(tok, 30 * 86400) });
}
function pub(u) { return { id: u.id, name: u.name, email: u.email, role: u.role, admin: ADMINS.indexOf(u.email) >= 0 && u.verified !== false }; }
function team(tid) { var o = [], k; for (k in D.users) if (D.users[k].tid === tid) o.push(pub(D.users[k])); return o; }
function byEmail(e) { for (var k in D.users) if (D.users[k].email === e) return D.users[k]; return null; }
function dropSessions(uid) { for (var k in D.sessions) if (D.sessions[k].uid === uid) delete D.sessions[k]; }

/* ---------- temps réel (Server-Sent Events) ---------- */
var clients = [];
function push(tid, ev, only) {
  var line = 'data: ' + JSON.stringify(ev) + '\n\n';
  clients.forEach(function (c) { var u = D.users[c.uid]; if (c.tid === tid && u && (!only || only(u))) c.res.write(line); });
}
function kick(uid) { clients.forEach(function (c) { if (c.uid === uid) { c.res.write('data: {"type":"reload"}\n\n'); } }); }
setInterval(function () { clients.forEach(function (c) { c.res.write(': ping\n\n'); }); }, 25000);

/* référence libre unique par restaurant : RES- + 6 chiffres */
function newRef(T) {
  var used = {}, k; for (k in T.reservations) if (T.reservations[k].ref) used[T.reservations[k].ref] = 1;
  for (;;) { var r = 'RES-' + (crypto.randomBytes(4).readUInt32BE(0) % 900000 + 100000); if (!used[r]) return r; }
}
function epcPng(T, id) {
  var r = T.reservations[id], P = T.config.paiement || {}, c = T.config.restaurant || {};
  if (!r || !P.iban || !(r.acompte > 0) || !r.ref) return null;
  var nom = String(P.benef || c.nom || '').replace(/[\r\n]/g, ' ').slice(0, 70);
  return qrPng(['BCD', '002', '1', 'SCT', '', nom, String(P.iban).replace(/\s+/g, '').toUpperCase(), 'EUR' + Number(r.acompte).toFixed(2), '', '', r.ref].join('\n'));
}
/* ---------- droits sur les données ---------- */
var SERVEUR_KEYS = { paiement: 1, statut: 1, journal: 1 }, SERVEUR_STATUTS = { demande: 1, attente: 1, noshow: 1, terminee: 1 };
function stamp(data, uid) { if (isObj(data.journal)) for (var k in data.journal) if (isObj(data.journal[k])) { data.journal[k].par = uid; data.journal[k].t = Date.now(); } }
function write(u, w) {
  var T = D.tenants[u.tid], col = w.col, id = w.id, op = w.op, data = w.data, role = u.role;
  if (COLS.indexOf(col) < 0 || typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return { code: 400, error: 'Requête invalide.' };
  if (op !== 'del' && !isObj(data)) return { code: 400, error: 'Requête invalide.' };
  var C = T[col], no = { code: 403, error: 'Vos droits ne permettent pas cette action.' };
  if (col === 'config' && role !== 'patron') return no;
  if (col === 'suivi' && role === 'serveur') return no;
  if (op === 'del') {
    if (role === 'serveur') return no;
    delete C[id]; return { data: null };
  }
  if (data) { delete data.id; stamp(data, u.id); }
  if (col === 'reservations') {
    if (op === 'set') {
      if (C[id]) return { code: 409, error: 'Cette réservation existe déjà.' };
      if (Object.keys(C).length >= 20000) return { code: 400, error: 'Trop de réservations : supprimez les plus anciennes.' };
      data.creePar = u.id; data.creeLe = Date.now(); data.statut = 'creee'; data.ref = newRef(T); data.tok = rid(8);
      C[id] = data; return { data: C[id] };
    }
    if (!C[id]) return { code: 404, error: 'Réservation introuvable.' };
    if (role === 'serveur') {
      for (var k in data) if (!SERVEUR_KEYS[k]) return no;
      if (data.statut && !SERVEUR_STATUTS[data.statut]) return no;
      if (['annulee', 'noshow', 'terminee'].indexOf(C[id].statut) >= 0 && data.statut) return no;
    }
    merge(C[id], data); return { data: C[id] };
  }
  if (col === 'config' && id === 'mail') {
    var old = C.mail || {};
    if (data.off) { C.mail = {}; return { data: maskMail(C.mail) }; }
    var nu = str(data.user, 120).toLowerCase(), np = String(data.pass || '').replace(/\s+/g, '');
    C.mail = { user: nu, pass: np || (old.user === nu ? old.pass || '' : '') }; if (!np && old.g && old.user === nu) C.mail.g = old.g;
    return { data: maskMail(C.mail) };
  }
  if (op === 'set' || !C[id]) C[id] = data; else merge(C[id], data);
  return { data: C[id] };
}

/* ---------- QR code (mode octet, correction M, versions 1 à 13) et PNG, sans dépendance ---------- */
var QR_ECC = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22], QR_BLK = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9];
function qrMul(x, y) { var z = 0, i; for (i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11D); z ^= ((y >>> i) & 1) * x; } return z & 255; }
function qrRaw(v) { var r = (16 * v + 128) * v + 64, n; if (v >= 2) { n = Math.floor(v / 7) + 2; r -= (25 * n - 10) * n - 55; if (v >= 7) r -= 36; } return r; }
function qrMatrix(bytes) {
  var v, cap = 0, i, j;
  for (v = 1; v <= 13; v++) { cap = Math.floor(qrRaw(v) / 8) - QR_ECC[v - 1] * QR_BLK[v - 1]; if (bytes.length + (v < 10 ? 2 : 3) <= cap) break; }
  if (v > 13) return null;
  var bits = []; function put(val, n) { for (var k = n - 1; k >= 0; k--) bits.push((val >>> k) & 1); }
  put(4, 4); put(bytes.length, v < 10 ? 8 : 16); for (i = 0; i < bytes.length; i++) put(bytes[i], 8);
  put(0, Math.min(4, cap * 8 - bits.length)); while (bits.length % 8) bits.push(0);
  var data = []; for (i = 0; i < bits.length; i += 8) { var b = 0; for (j = 0; j < 8; j++) b = (b << 1) | bits[i + j]; data.push(b); }
  for (var pad = 0xEC; data.length < cap; pad ^= 0xEC ^ 0x11) data.push(pad);
  // Reed-Solomon et entrelacement
  var nb = QR_BLK[v - 1], el = QR_ECC[v - 1], rawCw = Math.floor(qrRaw(v) / 8), nShort = nb - rawCw % nb, shortLen = Math.floor(rawCw / nb);
  var div = [], root = 1; for (i = 0; i < el - 1; i++) div.push(0); div.push(1);
  for (i = 0; i < el; i++) { for (j = 0; j < el; j++) { div[j] = qrMul(div[j], root); if (j + 1 < el) div[j] ^= div[j + 1]; } root = qrMul(root, 2); }
  var blocks = [], k = 0;
  for (i = 0; i < nb; i++) {
    var dat = data.slice(k, k + shortLen - el + (i < nShort ? 0 : 1)); k += dat.length;
    var rem = []; for (j = 0; j < el; j++) rem.push(0);
    dat.forEach(function (x) { var f = x ^ rem.shift(); rem.push(0); div.forEach(function (c, q) { rem[q] ^= qrMul(c, f); }); });
    if (i < nShort) dat.push(0); blocks.push(dat.concat(rem));
  }
  var all = [];
  for (i = 0; i < blocks[0].length; i++) for (j = 0; j < nb; j++) if (i !== shortLen - el || j >= nShort) all.push(blocks[j][i]);
  // matrice
  var n = v * 4 + 17, M = [], F = [], x, y;
  for (y = 0; y < n; y++) { M.push(new Array(n).fill(0)); F.push(new Array(n).fill(0)); }
  function set(px, py, d) { M[py][px] = d ? 1 : 0; F[py][px] = 1; }
  for (i = 0; i < n; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  [[3, 3], [n - 4, 3], [3, n - 4]].forEach(function (c) { for (var dy = -4; dy <= 4; dy++) for (var dx = -4; dx <= 4; dx++) { var d = Math.max(Math.abs(dx), Math.abs(dy)), xx = c[0] + dx, yy = c[1] + dy; if (xx >= 0 && xx < n && yy >= 0 && yy < n) set(xx, yy, d !== 2 && d !== 4); } });
  var al = []; if (v > 1) { var na = Math.floor(v / 7) + 2, step = Math.ceil((v * 4 + 4) / (na * 2 - 2)) * 2; al = [6]; for (var pos = n - 7; al.length < na; pos -= step) al.splice(1, 0, pos); }
  for (i = 0; i < al.length; i++) for (j = 0; j < al.length; j++) { if ((i === 0 && j === 0) || (i === 0 && j === al.length - 1) || (i === al.length - 1 && j === 0)) continue; for (var ay = -2; ay <= 2; ay++) for (var ax = -2; ax <= 2; ax++) set(al[i] + ax, al[j] + ay, Math.max(Math.abs(ax), Math.abs(ay)) !== 1); }
  function format(mask) {
    var d = mask, r = d, q; for (q = 0; q < 10; q++) r = (r << 1) ^ ((r >>> 9) * 0x537); var fb = ((d << 10) | r) ^ 0x5412; function bit(t) { return (fb >>> t) & 1; }
    for (q = 0; q <= 5; q++) set(8, q, bit(q)); set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8)); for (q = 9; q < 15; q++) set(14 - q, 8, bit(q));
    for (q = 0; q < 8; q++) set(n - 1 - q, 8, bit(q)); for (q = 8; q < 15; q++) set(8, n - 15 + q, bit(q)); set(8, n - 8, 1);
  }
  format(0);
  if (v >= 7) { var vr = v; for (i = 0; i < 12; i++) vr = (vr << 1) ^ ((vr >>> 11) * 0x1F25); var vb = (v << 12) | vr; for (i = 0; i < 18; i++) { var bt = (vb >>> i) & 1, a = n - 11 + i % 3, bb = Math.floor(i / 3); set(a, bb, bt); set(bb, a, bt); } }
  i = 0;
  for (var right = n - 1; right >= 1; right -= 2) { if (right === 6) right = 5; for (var vert = 0; vert < n; vert++) for (j = 0; j < 2; j++) { x = right - j; y = ((right + 1) & 2) === 0 ? n - 1 - vert : vert; if (!F[y][x] && i < all.length * 8) { M[y][x] = (all[i >>> 3] >>> (7 - (i & 7))) & 1; i++; } } }
  function mk(m, px, py) { return [(px + py) % 2, py % 2, px % 3, (px + py) % 3, (Math.floor(px / 3) + Math.floor(py / 2)) % 2, px * py % 2 + px * py % 3, (px * py % 2 + px * py % 3) % 2, ((px + py) % 2 + px * py % 3) % 2][m] === 0; }
  function apply(m) { for (var yy = 0; yy < n; yy++) for (var xx = 0; xx < n; xx++) if (!F[yy][xx] && mk(m, xx, yy)) M[yy][xx] ^= 1; }
  function penalty() {
    var p = 0, dark = 0, yy, xx, run, col;
    for (yy = 0; yy < n; yy++) { for (run = 1, xx = 1; xx <= n; xx++) { if (xx < n && M[yy][xx] === M[yy][xx - 1]) run++; else { if (run >= 5) p += run - 2; run = 1; } } for (xx = 0; xx < n; xx++) dark += M[yy][xx]; }
    for (xx = 0; xx < n; xx++) for (run = 1, yy = 1; yy <= n; yy++) { if (yy < n && M[yy][xx] === M[yy - 1][xx]) run++; else { if (run >= 5) p += run - 2; run = 1; } }
    for (yy = 0; yy < n - 1; yy++) for (xx = 0; xx < n - 1; xx++) { col = M[yy][xx]; if (col === M[yy][xx + 1] && col === M[yy + 1][xx] && col === M[yy + 1][xx + 1]) p += 3; }
    return p + Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n)) * 10;
  }
  var best = 0, bestP = Infinity, m;
  for (m = 0; m < 8; m++) { apply(m); format(m); var pp = penalty(); if (pp < bestP) { bestP = pp; best = m; } apply(m); }
  apply(best); format(best);
  return M;
}
var CRCT = (function () { var t = [], c, n2, k2; for (n2 = 0; n2 < 256; n2++) { c = n2; for (k2 = 0; k2 < 8; k2++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t.push(c >>> 0); } return t; })();
function crc32(buf) { var c = 0xFFFFFFFF, i; for (i = 0; i < buf.length; i++) c = CRCT[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function qrPng(text) {
  var M = qrMatrix(Buffer.from(text, 'utf8')); if (!M) return null;
  var s = 8, q = 4, n = M.length, w = (n + q * 2) * s, row = Buffer.alloc(w + 1, 255), rows = [], x, y, k;
  for (y = 0; y < n + q * 2; y++) {
    var line = Buffer.from(row); line[0] = 0;
    if (y >= q && y < n + q) for (x = 0; x < n; x++) if (M[y - q][x]) line.fill(0, 1 + (x + q) * s, 1 + (x + q + 1) * s);
    for (k = 0; k < s; k++) rows.push(line);
  }
  function chunk(type, data) { var len = Buffer.alloc(4); len.writeUInt32BE(data.length); var td = Buffer.concat([Buffer.from(type, 'ascii'), data]), crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); }
  var ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(w, 4); ih[8] = 8; ih[9] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows), { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/* ---------- application installable (icône, manifeste) ---------- */
function pngRGB(w, fn) {
  var raw = Buffer.alloc((w * 3 + 1) * w), o = 0, x, y, c;
  for (y = 0; y < w; y++) { raw[o++] = 0; for (x = 0; x < w; x++) { c = fn(x / w, y / w); raw[o++] = c[0]; raw[o++] = c[1]; raw[o++] = c[2]; } }
  function chunk(type, data) { var len = Buffer.alloc(4); len.writeUInt32BE(data.length); var td = Buffer.concat([Buffer.from(type, 'ascii'), data]), crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); }
  var ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(w, 4); ih[8] = 8; ih[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
function iconPixel(x, y) {
  var BG = [47, 63, 181], W = [255, 255, 255], HEAD = [147, 160, 255];
  function seg(ax, ay, bx, by) { var dx = bx - ax, dy = by - ay, t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy))), px = ax + t * dx - x, py = ay + t * dy - y; return Math.sqrt(px * px + py * py); }
  if (x > 0.26 && x < 0.74 && y > 0.27 && y < 0.75) {
    if (y < 0.39) return HEAD;
    if (seg(0.39, 0.57, 0.47, 0.65) < 0.035 || seg(0.47, 0.65, 0.62, 0.48) < 0.035) return BG;
    return W;
  }
  if ((Math.abs(x - 0.37) < 0.022 || Math.abs(x - 0.63) < 0.022) && y > 0.21 && y < 0.31) return W;
  return BG;
}
var ICONS = {};
function icon(n) { if (!ICONS[n]) ICONS[n] = pngRGB(n, iconPixel); return ICONS[n]; }
var MANIFEST = JSON.stringify({ name: 'No-Show Restaurant', short_name: 'No-Show', description: 'Réservations, acomptes et suivi pour restaurateurs', lang: 'fr', start_url: '/', scope: '/', display: 'standalone', background_color: '#F2F4F8', theme_color: '#2F3FB5', icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }] });

/* ---------- e-mail (Gmail du restaurant) et agenda ---------- */
function maskMail(m) { return { user: (m && m.user) || '', ok: !!(m && m.user && (m.pass || m.g)), google: !!(m && m.g) }; }
function maskCfg(c, role) { var o = clone(c); if (role !== 'patron') delete o.banque; if (o.mail) o.mail = maskMail(o.mail); return o; }
function b64(s) { return Buffer.from(String(s), 'utf8').toString('base64'); }
function b64lines(buf) { return buf.toString('base64').replace(/(.{76})/g, '$1\r\n'); }
function encWord(s) { return /^[\x20-\x7e]*$/.test(s) ? s : '=?UTF-8?B?' + b64(s) + '?='; }
function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function mailOk(e) { return /^[^\s@<>"',;:()]+@[^\s@<>"',;:()]+\.[A-Za-z]{2,}$/.test(e); }
function toUtc(date, time) {
  var p = (date + 'T' + time).match(/\d+/g).map(Number), guess = Date.UTC(p[0], p[1] - 1, p[2], p[3], p[4]);
  var f = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  function off(t) { var o = {}; f.formatToParts(new Date(t)).forEach(function (x) { o[x.type] = +x.value; }); return Date.UTC(o.year, o.month - 1, o.day, o.hour % 24, o.minute) - t; }
  var t = guess - off(guess); t = guess - off(t); return new Date(t);
}
function icsDate(d) { return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); }
function icsText(s) { return String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n'); }
function fold(line) { var out = [], b = Buffer.from(line, 'utf8'); if (b.length <= 73) return line; var i = 0; while (i < b.length) { var n = Math.min(73, b.length - i); while (n > 0 && i + n < b.length && (b[i + n] & 0xC0) === 0x80) n--; out.push(b.slice(i, i + n).toString('utf8')); i += n; } return out.join('\r\n '); }
function vevent(uid, r, summary, desc, extra) {
  var st = toUtc(r.date, r.heure || '12:00'), en = new Date(st.getTime() + 2 * 3600000);
  return ['BEGIN:VEVENT', 'UID:' + uid, 'DTSTAMP:' + icsDate(new Date()), 'DTSTART:' + icsDate(st), 'DTEND:' + icsDate(en), fold('SUMMARY:' + icsText(summary)), fold('DESCRIPTION:' + icsText(desc))].concat(extra || [], ['END:VEVENT']).join('\r\n');
}
function vcal(events, name) { return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//No-Show Restaurant//FR', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH'].concat(name ? [fold('X-WR-CALNAME:' + icsText(name)), 'X-WR-TIMEZONE:' + TZ] : [], events, ['END:VCALENDAR']).join('\r\n') + '\r\n'; }
var LABEL = { creee: 'Créée', demande: 'Acompte demandé', attente: 'Acompte en attente', recu: 'Acompte reçu', confirmee: 'Confirmée', annulee: 'Annulée', noshow: 'No-show', terminee: 'Terminée' };
function effStatut(T, id) { var r = T.reservations[id], s = T.suivi[id] || {}; if (['annulee', 'noshow', 'terminee'].indexOf(r.statut) >= 0) return r.statut; if (s.confirmee) return 'confirmee'; if (s.acompteRecu > 0) return 'recu'; return LABEL[r.statut] ? r.statut : 'creee'; }
function pers(n) { return n + (n > 1 ? ' personnes' : ' personne'); }
function feed(T) {
  var ev = [], min = new Date(Date.now() - 31 * 864e5).toISOString().slice(0, 10), nom = (T.config.restaurant || {}).nom || 'Restaurant';
  Object.keys(T.reservations).forEach(function (id) {
    var r = T.reservations[id]; if (!r.date || r.date < min || !/^\d{4}-\d\d-\d\d$/.test(r.date)) return;
    var e = effStatut(T, id), s = T.suivi[id] || {}; if (e === 'annulee') return;
    var d = ['Statut : ' + LABEL[e], 'Téléphone : ' + (r.tel || ''), r.email ? 'E-mail : ' + r.email : '', r.acompte > 0 ? 'Acompte : ' + r.acompte + ' € demandé, ' + (s.acompteRecu || 0) + ' € reçu' : '', r.notes ? 'Notes : ' + r.notes : ''].filter(Boolean).join('\n');
    ev.push(vevent(id + '@noshow', r, (e === 'confirmee' ? '✅ ' : e === 'noshow' ? '❌ ' : '⏳ ') + r.nom + ' · ' + pers(r.personnes), d));
  });
  return vcal(ev, 'Réservations ' + nom);
}
/* ---------- Gmail par connexion Google (OAuth) ---------- */
var https = require('https');
var G_ID = process.env.GOOGLE_CLIENT_ID || '', G_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
function gOn() { return !!(G_ID && G_SECRET); }
function gBase(req) { return process.env.PUBLIC_URL || ('https://' + String(req.headers.host || '').replace(/[^A-Za-z0-9.:-]/g, '')); }
function httpsJson(method, u, body, headers, cb) {
  var o = new URL(u), data = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
  var h = Object.assign({}, headers || {}); if (data) h['Content-Length'] = Buffer.byteLength(data);
  var rq = https.request({ method: method, hostname: o.hostname, path: o.pathname + o.search, headers: h, timeout: 20000 }, function (rs) {
    var b = []; rs.on('data', function (d) { b.push(d); }); rs.on('end', function () { var t = Buffer.concat(b).toString('utf8'), j = null; try { j = JSON.parse(t); } catch (e) {} cb(null, rs.statusCode, j || {}); });
  });
  rq.on('timeout', function () { rq.destroy(new Error('timeout')); }); rq.on('error', function (e) { cb(e); });
  if (data) rq.write(data); rq.end();
}
function gToken(params, cb) {
  var b = Object.keys(params).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]); }).join('&');
  httpsJson('POST', 'https://oauth2.googleapis.com/token', b, { 'Content-Type': 'application/x-www-form-urlencoded' }, cb);
}
function gmailSend(m, raw, cb) {
  gToken({ client_id: G_ID, client_secret: G_SECRET, refresh_token: m.g, grant_type: 'refresh_token' }, function (e, st, j) {
    if (e || st !== 200 || !j.access_token) return cb('Google refuse l’accès au Gmail du restaurant. Reconnectez-le dans Gmail et Google Agenda.');
    var r64 = Buffer.from(raw, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    httpsJson('POST', 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send', { raw: r64 }, { 'Content-Type': 'application/json', Authorization: 'Bearer ' + j.access_token }, function (e2, st2) {
      if (e2 || st2 !== 200) return cb('Gmail n’a pas pu envoyer l’e-mail. Réessayez dans un instant.');
      cb(null);
    });
  });
}
function mailOkCfg(m) { return !!(m && m.user && (m.pass || m.g)); }
function sendAny(m, to, raw, cb) { if (m.g) return gmailSend(m, raw, cb); smtpSend(m, to, raw, cb); }
function smtpSend(m, to, raw, cb) {
  var done = false, buf = '', i = 0, sock;
  var steps = [[220, null], [250, 'EHLO noshow.app'], [334, 'AUTH LOGIN'], [334, b64(m.user)], [235, b64(m.pass)], [250, 'MAIL FROM:<' + m.user + '>'], [250, 'RCPT TO:<' + to + '>'], [354, 'DATA'], [250, raw.replace(/\r\n\./g, '\r\n..') + '\r\n.'], [221, 'QUIT']];
  function end(e) { if (done) return; done = true; clearTimeout(timer); try { sock.destroy(); } catch (x) {} cb(e); }
  var timer = setTimeout(function () { end('Gmail ne répond pas. Réessayez dans un instant.'); }, 25000);
  sock = tls.connect({ host: SMTP_HOST, port: SMTP_PORT, servername: SMTP_HOST, rejectUnauthorized: !SMTP_INSECURE }, function () {});
  sock.setEncoding('utf8');
  sock.on('error', function (e) { end('Connexion à Gmail impossible (' + (e.code || e.message) + ').'); });
  sock.on('data', function (d) {
    buf += d; var m2;
    while ((m2 = /^(?:\d{3}-[^\r\n]*\r?\n)*(\d{3}) [^\r\n]*\r?\n/.exec(buf))) {
      buf = buf.slice(m2[0].length); var code = +m2[1];
      if (code !== steps[i][0]) return end(i === 4 || i === 3 || i === 2 ? 'Gmail refuse la connexion : vérifiez l’adresse et le mot de passe d’application.' : i === 6 ? 'Adresse du client refusée par Gmail.' : 'Gmail a refusé l’envoi (code ' + code + ').');
      i++; if (i >= steps.length) return end(null);
      if (i === steps.length - 1) { sock.write('QUIT\r\n'); return end(null); }
      sock.write(steps[i][1] + '\r\n');
    }
  });
}
function buildMail(o) {
  var bd = 'ns' + rid(8), A = '--=_a' + bd, R = '--=_r' + bd, M = '--=_m' + bd, L = [];
  L.push.apply(L, ['From: ' + encWord(o.fromName.replace(/["\r\n<>]/g, '')) + ' <' + o.from + '>', 'To: <' + o.to + '>', 'Subject: ' + encWord(o.subject.replace(/[\r\n]+/g, ' ')), 'Date: ' + new Date().toUTCString().replace('GMT', '+0000')].concat(o.replyTo && /^[^\s@<>"]+@[^\s@<>"]+$/.test(o.replyTo) ? ['Reply-To: <' + o.replyTo + '>'] : [], ['MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="' + M.slice(2) + '"', '']));
  L.push(M, 'Content-Type: multipart/related; boundary="' + R.slice(2) + '"', '', R, 'Content-Type: multipart/alternative; boundary="' + A.slice(2) + '"', '');
  L.push(A, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64lines(Buffer.from(o.text, 'utf8')));
  L.push(A, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64lines(Buffer.from(o.html, 'utf8')), A + '--');
  if (o.qr) L.push(R, 'Content-Type: ' + o.qr.type + '; name="qr-paiement.' + o.qr.ext + '"', 'Content-Transfer-Encoding: base64', 'Content-ID: <qr>', 'Content-Disposition: inline; filename="qr-paiement.' + o.qr.ext + '"', '', b64lines(o.qr.buf));
  L.push(R + '--');
  if (o.ics) L.push(M, 'Content-Type: text/calendar; charset=UTF-8; method=PUBLISH; name="reservation.ics"', 'Content-Transfer-Encoding: base64', 'Content-Disposition: attachment; filename="reservation.ics"', '', b64lines(Buffer.from(o.ics, 'utf8')));
  L.push(M + '--', '');
  return L.join('\r\n');
}
function dataUrl(u) { var m = /^data:(image\/(png|jpeg));base64,([A-Za-z0-9+/=]+)$/.exec(u || ''); return m ? { type: m[1], ext: m[2] === 'jpeg' ? 'jpg' : 'png', buf: Buffer.from(m[3], 'base64') } : null; }
var MAILTYPES = { acompte: 'Demande d’acompte', rappel_acompte: 'Rappel d’acompte', confirmation: 'Confirmation', rappel_resa: 'Rappel de réservation', modification: 'Modification', annulation: 'Annulation' };
function sendResaMail(u, T, b, cb, base) {
  var r = T.reservations[b.id], m = T.config.mail, c = T.config.restaurant || {}, type = b.type;
  if (!r) return cb('Réservation introuvable.');
  if (!MAILTYPES[type]) return cb('Requête invalide.');
  var viaSys = false;
  if (!mailOkCfg(m)) return cb('Le Gmail du restaurant n’est pas encore relié.');
  if (viaSys && !mailOk(c.email || '')) return cb('Ajoutez d’abord l’e-mail du restaurant dans Réglages (les réponses des clients y arriveront).');
  if (!mailOk(r.email || '')) return cb('Ce client n’a pas d’adresse e-mail valide.');
  var text = String(b.text || '').slice(0, 6000).trim(); if (!text) return cb('Le message est vide.');
  var day = new Date().toISOString().slice(0, 10); if (!T.mailCount || T.mailCount.day !== day) T.mailCount = { day: day, n: 0 };
  if (T.mailCount.n >= (viaSys ? 100 : 300)) return cb('Limite de ' + (viaSys ? 100 : 300) + ' e-mails par jour atteinte.');
  var qr = null, p = r.paiement || {};
  if (type === 'acompte' || type === 'rappel_acompte') { var ep = p.mode === 'virement' ? epcPng(T, b.id) : null; if (ep) qr = { type: 'image/png', ext: 'png', buf: ep }; else if (p.mode === 'specifique' && p.qr && T.qr[b.id]) qr = dataUrl(T.qr[b.id].img); else if (p.mode === 'fixe' && T.config.qrfixe) qr = dataUrl(T.config.qrfixe.img); }
  var ics = null, gcal = '';
  if (type !== 'annulation' && /^\d{4}-\d\d-\d\d$/.test(r.date || '') && /^\d\d:\d\d$/.test(r.heure || '')) {
    var st = toUtc(r.date, r.heure), en = new Date(st.getTime() + 2 * 3600000), sum = 'Table chez ' + (c.nom || 'le restaurant'), desc = 'Réservation pour ' + pers(r.personnes) + (c.tel ? '. Un empêchement ? ' + c.tel : '.');
    ics = vcal([vevent(b.id + '-client@noshow', r, sum, desc)]);
    gcal = 'https://calendar.google.com/calendar/render?action=TEMPLATE&text=' + encodeURIComponent(sum) + '&dates=' + icsDate(st) + '/' + icsDate(en) + '&details=' + encodeURIComponent(desc);
  }
  var html = '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#1c1c28;max-width:560px">' +
    text.split(/\n{2,}/).map(function (par) { return '<p style="margin:0 0 14px">' + esc(par).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>').replace(/\n/g, '<br>') + '</p>'; }).join('') +
    (qr ? '<p style="margin:0 0 14px"><img src="' + (base && r.tok && p.mode === 'virement' ? esc(base) + '/p/' + r.tok + '.png' : 'cid:qr') + '" width="220" alt="QR code de paiement" style="border:1px solid #ddd;border-radius:8px;padding:6px"></p>' : '') +
    (gcal ? '<p style="margin:18px 0 0;padding-top:12px;border-top:1px solid #e3e3ea;font-size:14px"><a href="' + esc(gcal) + '">Ajouter à Google Agenda</a><br><span style="color:#666">Autre agenda (iPhone, Outlook) : ouvrez le fichier joint « reservation.ics ».</span></p>' : '') + '</div>';
  var foot = viaSys ? 'Pour répondre, annuler ou modifier : écrivez à ' + c.email + (c.tel ? ' ou appelez le ' + c.tel : '') + '.' : '';
  if (foot) html = html.replace(/<\/div>$/, '<p style="margin:18px 0 0;font-size:13px;color:#666">' + esc(foot) + '</p></div>');
  var plain = text + (foot ? '\n\n' + foot : '') + (gcal ? '\n\nAjouter à Google Agenda : ' + gcal + '\nAutre agenda : ouvrez le fichier joint reservation.ics' : '');
  var raw = buildMail({ from: m.user, fromName: c.nom || 'Restaurant', replyTo: viaSys ? c.email : '', to: r.email.trim(), subject: (type === 'annulation' ? 'Annulation de votre réservation' : 'Votre réservation') + ' chez ' + (c.nom || 'nous'), text: plain, html: html, qr: qr, ics: ics });
  sendAny(m, r.email.trim(), raw, function (e) {
    if (e) return cb(e);
    T.mailCount.n++;
    var j = {}; j['j' + Date.now().toString(36) + rid(2)] = { t: Date.now(), par: u.id, a: 'message', d: MAILTYPES[type] + ', par e-mail' };
    var up = { journal: j }; if ((type === 'acompte' || type === 'rappel_acompte') && (r.statut === 'creee' || r.statut === 'demande')) up.statut = 'attente';
    merge(r, up); save(); push(u.tid, { type: 'doc', col: 'reservations', id: b.id, data: r }); cb(null);
  });
}

/* ---------- page de paiement publique (lien secret par réservation) ---------- */
function findTok(tok) { var a, b; for (a in D.tenants) for (b in D.tenants[a].reservations) if (D.tenants[a].reservations[b].tok === tok) return { T: D.tenants[a], id: b }; return null; }
function eurTxt(n) { return (Math.round(n * 100) % 100 ? Number(n).toFixed(2).replace('.', ',') : String(Math.round(n))) + ' €'; }
function payPage(f, base) {
  var T = f.T, r = T.reservations[f.id], s = T.suivi[f.id] || {}, P = T.config.paiement || {}, c = T.config.restaurant || {}, nom = c.nom || 'Restaurant';
  var png = epcPng(T, f.id), iban = String(P.iban || '').replace(/\s+/g, '').toUpperCase(), ibanF = iban.replace(/(.{4})/g, '$1 ').trim();
  var jour = ''; try { jour = new Date(r.date + 'T12:00:00Z').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }); } catch (e) {}
  var hm = String(r.heure || '').split(':'), heure = hm[0] ? (+hm[0]) + ' h' + (hm[1] && hm[1] !== '00' ? ' ' + hm[1] : '') : '';
  var annule = r.statut === 'annulee', recu = s.acompteRecu > 0;
  function row(l, v, copy) { return '<div class="row"><div><span>' + l + '</span><b>' + esc(v) + '</b></div><button type="button" data-c="' + esc(copy || v) + '">Copier</button></div>'; }
  var body = '<p class="r">' + esc(nom) + '</p><h1>Acompte de ' + esc(eurTxt(r.acompte || 0)) + '</h1><p class="m">Réservation du ' + esc(jour) + (heure ? ' à ' + esc(heure) : '') + ', ' + esc(pers(r.personnes)) + '</p>';
  if (annule) body += '<p class="note">Cette réservation a été annulée. Ne faites pas de virement.</p>';
  else if (recu) body += '<p class="ok">Acompte bien reçu, merci. À bientôt !</p>';
  else if (!png) body += '<p class="note">Les informations de paiement ne sont pas disponibles. Contactez le restaurant.</p>';
  else body += '<img src="data:image/png;base64,' + png.toString('base64') + '" alt="QR code de virement" width="260" height="260"><p class="m">Ouvrez l’application de votre banque, choisissez « Scanner un QR code » et scannez ce code : tout est déjà rempli.</p><div class="same"><b>Vous payez avec ce téléphone ?</b><p>1. Copiez les informations ci-dessous dans un virement.</p><p>2. Ou enregistrez le QR : certaines applications bancaires savent le lire depuis vos photos (« importer une image » dans le scanner).</p><button type="button" id="sh" data-u="/p/' + r.tok + '.png">Enregistrer ou partager le QR</button></div>' +
    row('Bénéficiaire', P.benef || nom) + row('IBAN', ibanF, iban) + row('Montant', eurTxt(r.acompte || 0), Number(r.acompte || 0).toFixed(2).replace('.', ',')) + row('Communication', r.ref) +
    '<p class="m">Merci d’indiquer exactement cette communication : elle permet au restaurant de reconnaître votre paiement.</p>' + (c.tel ? '<p class="m">Une question ? ' + esc(c.tel) + '</p>' : '');
  return '<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Acompte – ' + esc(nom) + '</title>' +
    '<meta property="og:title" content="Acompte de ' + esc(eurTxt(r.acompte || 0)) + ' – ' + esc(nom) + '"><meta property="og:description" content="QR code et coordonnées pour le virement"><meta property="og:image" content="' + esc(base) + '/p/' + r.tok + '.png"><meta property="og:type" content="website">' +
    '<style>body{margin:0;background:#F2F4F8;color:#161B2E;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}main{max-width:420px;margin:0 auto;padding:24px 16px 40px;text-align:center}.r{font-weight:700;color:#2F3FB5;margin:0}h1{font-size:1.7rem;margin:4px 0}.m{color:#5B6478;margin:10px 0}img{background:#fff;border:1px solid #DCE1EA;border-radius:14px;padding:6px;max-width:100%;height:auto}.row{display:flex;align-items:center;gap:10px;text-align:left;background:#fff;border:1px solid #DCE1EA;border-radius:12px;padding:10px 12px;margin:8px 0}.row div{flex:1;min-width:0}.row span{display:block;font-size:.8rem;color:#5B6478}.row b{overflow-wrap:anywhere;font-variant-numeric:tabular-nums}button{font:inherit;font-weight:600;min-height:44px;padding:8px 14px;border-radius:10px;border:1px solid #2F3FB5;background:#2F3FB5;color:#fff}.same{background:#fff;border:1px solid #DCE1EA;border-radius:12px;padding:12px;margin:14px 0;text-align:left}.same p{margin:6px 0;color:#5B6478;font-size:.92rem}.same button{width:100%;margin-top:6px;background:#fff;color:#2F3FB5}.ok{background:#E3F4E8;color:#1A7F3C;font-weight:600;padding:14px;border-radius:12px}.note{background:#FBEFD9;color:#9A5200;font-weight:600;padding:14px;border-radius:12px}@media(prefers-color-scheme:dark){body{background:#0F1220;color:#ECEFF7}.same{background:#191D30;border-color:#2B3148}.same p{color:#9AA3B8}.same button{background:#191D30;color:#93A0FF;border-color:#93A0FF}.row{background:#191D30;border-color:#2B3148}.m,.row span{color:#9AA3B8}.r{color:#93A0FF}}</style></head><body><main>' + body +
    '</main><script>document.addEventListener("click",function(e){var s=e.target.closest("#sh");if(s){var u=s.getAttribute("data-u");function dl(){var a=document.createElement("a");a.href=u;a.download="qr-virement.png";document.body.appendChild(a);a.click();a.remove()}if(!navigator.canShare)return dl();fetch(u).then(function(r){return r.blob()}).then(function(bl){var f=new File([bl],"qr-virement.png",{type:"image/png"});if(navigator.canShare({files:[f]}))return navigator.share({files:[f]});dl()}).catch(function(x){if(!x||x.name!=="AbortError")dl()});return}var b=e.target.closest("button[data-c]");if(!b)return;var v=b.getAttribute("data-c");function ok(){b.textContent="Copié";setTimeout(function(){b.textContent="Copier"},1500)}if(navigator.clipboard)navigator.clipboard.writeText(v).then(ok,function(){});else{var t=document.createElement("textarea");t.value=v;document.body.appendChild(t);t.select();try{document.execCommand("copy");ok()}catch(x){}t.remove()}})</script></body></html>';
}

/* ---------- validation de l'adresse e-mail ---------- */
function baseUrl(req) { return (SECURE ? 'https://' : 'http://') + String(req.headers.host || '').replace(/[^A-Za-z0-9.:-]/g, ''); }
function sendVerify(u, req, cb) {
  if (!SYS_MAIL) return cb && cb(null);
  u.vtok = rid(16); u.vsent = Date.now(); save();
  var link = baseUrl(req) + '/v/' + u.vtok, nom = (D.tenants[u.tid].config.restaurant || {}).nom || '';
  var tx = 'Bonjour ' + u.name + ',\n\nBienvenue sur No-Show Restaurant' + (nom ? ' pour ' + nom : '') + '.\n\nPour activer votre compte, confirmez votre adresse e-mail en ouvrant ce lien :\n' + link + '\n\nSi vous n’êtes pas à l’origine de cette inscription, ignorez simplement cet e-mail.';
  var html = '<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.55;color:#1c1c28;max-width:520px"><p>Bonjour ' + esc(u.name) + ',</p><p>Bienvenue sur No-Show Restaurant' + (nom ? ' pour <b>' + esc(nom) + '</b>' : '') + '.</p><p>Pour activer votre compte, confirmez votre adresse e-mail :</p><p><a href="' + esc(link) + '" style="display:inline-block;background:#2F3FB5;color:#fff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:bold">Confirmer mon adresse</a></p><p style="color:#666;font-size:13px">Si le bouton ne fonctionne pas : ' + esc(link) + '</p><p style="color:#666;font-size:13px">Si vous n’êtes pas à l’origine de cette inscription, ignorez cet e-mail.</p></div>';
  smtpSend(SYS_MAIL, u.email, buildMail({ from: SYS_MAIL.user, fromName: 'No-Show Restaurant', to: u.email, subject: 'Confirmez votre adresse e-mail', text: tx, html: html }), function (e) { if (e) console.error('validation e-mail', u.email, e); if (cb) cb(e); });
}
function verifyPage(ok) {
  return '<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>No-Show Restaurant</title><style>body{margin:0;background:#F2F4F8;color:#161B2E;font:16px/1.5 system-ui,sans-serif}main{max-width:420px;margin:15vh auto 0;padding:24px;text-align:center}a{display:inline-block;margin-top:16px;background:#2F3FB5;color:#fff;padding:12px 22px;border-radius:12px;text-decoration:none;font-weight:600}</style></head><body><main><h1>' + (ok ? 'Adresse confirmée' : 'Lien expiré') + '</h1><p>' + (ok ? 'Votre compte est activé.' : 'Ce lien n’est plus valable. Connectez-vous et demandez un nouvel e-mail.') + '</p><a href="/">Ouvrir l’application</a></main></body></html>';
}

function sendReset(u, req) {
  u.rtok = rid(16); u.rexp = Date.now() + 3600000; u.rsent = Date.now(); save();
  var link = baseUrl(req) + '/?reset=' + u.rtok;
  var tx = 'Bonjour ' + u.name + ',\n\nVous avez demandé à changer votre mot de passe No-Show Restaurant.\n\nOuvrez ce lien dans l’heure pour en choisir un nouveau :\n' + link + '\n\nSi vous n’avez rien demandé, ignorez cet e-mail : votre mot de passe actuel reste valable.';
  var html = '<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.55;color:#1c1c28;max-width:520px"><p>Bonjour ' + esc(u.name) + ',</p><p>Vous avez demandé à changer votre mot de passe No-Show Restaurant.</p><p><a href="' + esc(link) + '" style="display:inline-block;background:#2F3FB5;color:#fff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:bold">Choisir un nouveau mot de passe</a></p><p style="color:#666;font-size:13px">Le lien est valable une heure. Si le bouton ne fonctionne pas : ' + esc(link) + '</p><p style="color:#666;font-size:13px">Si vous n’avez rien demandé, ignorez cet e-mail.</p></div>';
  smtpSend(SYS_MAIL, u.email, buildMail({ from: SYS_MAIL.user, fromName: 'No-Show Restaurant', to: u.email, subject: 'Nouveau mot de passe', text: tx, html: html }), function (e) { if (e) console.error('mot de passe oublié', u.email, e); });
}
function clean(v) {
  if (Array.isArray(v)) return v.map(clean);
  if (v && typeof v === 'object') { var o = {}, k; for (k in v) { if (k === 'g' || /pass|pwd|secret|token|tok$|salt|hash|png|image/i.test(k)) continue; o[k] = clean(v[k]); } return o; }
  return v;
}
function adminResto(id) {
  var T = D.tenants[id]; if (!T) return null;
  var c = clean({ config: T.config, reservations: T.reservations, suivi: T.suivi });
  c.comptes = []; for (var k in D.users) if (D.users[k].tid === id) { var u = D.users[k]; c.comptes.push({ nom: u.name, email: u.email, role: u.role, verifie: u.verified !== false, cree: u.cree }); }
  c.cree = T.cree; return c;
}
function adminList() {
  var out = [], k, a;
  for (k in D.tenants) {
    var T = D.tenants[k], n = 0, last = T.cree || 0, users = 0;
    for (a in T.reservations) { n++; if ((T.reservations[a].creeLe || 0) > last) last = T.reservations[a].creeLe; }
    for (a in D.users) if (D.users[a].tid === k) users++;
    out.push({ id: k, nom: (T.config.restaurant || {}).nom || '(sans nom)', cree: T.cree || 0, comptes: users, reservations: n, derniere: last });
  }
  return out.sort(function (x, y) { return y.derniere - x.derniere; });
}

/* ---------- espace exploitant /admin : le premier visiteur crée l'accès (e-mail + mot de passe) ---------- */
if (!D.admin || !D.admin.sess) D.admin = { sess: {} };
D.admin.stok = D.admin.stok || {};
if (D.admin.acct && ADMINS.length && ADMINS.indexOf(D.admin.acct.email) < 0) { console.log('Adresse exploitant changée : ancien accès supprimé.'); delete D.admin.acct; D.admin.sess = {}; D.admin.stok = {}; save(); }
var SETUP_CODE = null;
function adminMode() { return ADMINS.length && SYS_MAIL ? 'email' : 'code'; }
if (!D.admin.acct && adminMode() === 'code') { var cc = crypto.randomBytes(5).toString('hex').toUpperCase(); SETUP_CODE = cc.slice(0, 5) + '-' + cc.slice(5); console.log('Code d\'installation de l\'espace exploitant : ' + SETUP_CODE); }
function adminAuth(req) { var a = D.admin.acct, m = /(?:^|;\s*)nsa=([a-f0-9]{48})/.exec(req.headers.cookie || ''); if (!a || !m) return null; var s = D.admin.sess[sha(m[1])]; if (!s || s.exp < Date.now() || s.email !== a.email) return null; return a.email; }
function adminLogin(res, email) { var st = rid(24); D.admin.sess[sha(st)] = { email: email, exp: Date.now() + 30 * 864e5 }; save(); send(res, 200, { ok: true }, { 'Set-Cookie': 'nsa=' + st + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + 30 * 86400 + (SECURE ? '; Secure' : '') }); }
var ADMIN_HTML = '<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Exploitant – No-Show Restaurant</title><style>body{margin:0;background:#F2F4F8;color:#161B2E;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}main{max-width:720px;margin:0 auto;padding:24px 16px}h1{font-size:1.5rem;margin:0 0 4px}.m{color:#5B6478}.box{background:#fff;border:1px solid #DCE1EA;border-radius:14px;padding:16px;margin:12px 0}input{width:100%;box-sizing:border-box;min-height:48px;padding:10px 12px;border-radius:10px;border:1px solid #DCE1EA;font:inherit;margin:6px 0}button{font:inherit;font-weight:600;min-height:48px;padding:10px 18px;border-radius:12px;border:1px solid #2F3FB5;background:#2F3FB5;color:#fff;cursor:pointer;margin-top:6px}button.l{background:#fff;color:#2F3FB5}.tiles{display:flex;gap:10px;flex-wrap:wrap}.tile{flex:1;min-width:140px;background:#fff;border:1px solid #DCE1EA;border-radius:14px;padding:12px}.tile b{display:block;font-size:1.6rem}table{width:100%;border-collapse:collapse;background:#fff}th,td{text-align:left;padding:10px;border-bottom:1px solid #DCE1EA;font-size:.92rem}th{color:#5B6478;font-weight:600}.wrap{overflow-x:auto;border-radius:14px}.err{color:#C2261D;font-weight:600}.note{background:#FBEFD9;color:#7a4300;padding:12px;border-radius:12px}</style></head><body><main id="v">Chargement…</main><script>' +
  'var H={"Content-Type":"application/json","X-Requested-With":"noshow"},V=document.getElementById("v");function esc(s){return String(s).replace(/[&<>"]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;"}[c]})}function d(x){return x?new Date(x).toLocaleDateString("fr-FR"):"—"}function $(i){return document.getElementById(i)}' +
  'function post(u,b){return fetch(u,{method:"POST",headers:H,body:JSON.stringify(b||{})}).then(function(r){return r.json().catch(function(){return{}}).then(function(j){if(!r.ok)throw j.error||"Erreur";return j})})}' +
  'function form(setup,msg,mode){if(setup&&mode==="email"){V.innerHTML="<h1>Espace exploitant</h1><p class=m>Première visite : un lien de création va être envoyé à l’adresse de l’exploitant enregistrée sur ce serveur.</p><div class=box><button id=b>Envoyer le lien à l’exploitant</button><p id=x class=m>"+(msg||"")+"</p></div><p><a href=\\"/\\"><button class=l>Ouvrir mon restaurant</button></a></p>";$("b").onclick=function(){post("/api/admin/setup-link").then(function(){$("x").textContent="Lien envoyé à l’adresse de l’exploitant (valable 1 heure). Regardez aussi dans les indésirables."},function(e){$("x").textContent=e})};return}V.innerHTML="<h1>Espace exploitant</h1>"+(setup?"<p class=m>Première visite : créez l’accès exploitant. Le code d’installation est affiché dans le journal du serveur (Logs dans Coolify).</p>":"<p class=m>Connectez-vous avec votre accès exploitant.</p>")+"<div class=box>"+(setup?"<input id=c placeholder=\\"Code d’installation\\" autocomplete=off>":"")+"<input id=e type=email placeholder=\\"E-mail\\" autocomplete=username><input id=p type=password placeholder=\\"Mot de passe"+(setup?" (8 caractères minimum)":"")+"\\" autocomplete="+(setup?"new-password":"current-password")+"><button id=b>"+(setup?"Créer l’accès exploitant":"Se connecter")+"</button><p id=x class=err>"+(msg||"")+"</p></div><p><a href=\\"/\\"><button class=l>Ouvrir mon restaurant</button></a></p>";$("b").onclick=function(){post(setup?"/api/admin/setup":"/api/admin/login",{code:setup?$("c").value.trim():"",email:$("e").value.trim(),password:$("p").value}).then(list,function(e){$("x").textContent=e})}}' +
  'function pwform(tok){V.innerHTML="<h1>Espace exploitant</h1><p class=m>Choisissez le mot de passe de votre accès exploitant.</p><div class=box><input id=p type=password placeholder=\\"Mot de passe (8 caractères minimum)\\" autocomplete=new-password><button id=b>Créer l’accès exploitant</button><p id=x class=err></p></div><p><a href=\\"/\\"><button class=l>Ouvrir mon restaurant</button></a></p>";$("b").onclick=function(){post("/api/admin/setup",{tok:tok,password:$("p").value}).then(list,function(e){$("x").textContent=e})}}' +
  'function list(){fetch("/api/admin/list",{headers:H}).then(function(r){if(r.status===401)return r.json().then(function(j){form(j.setup,"",j.mode)});return r.json().then(function(j){var rows=j.restaurants.map(function(r){return"<tr class=rw data-id=\\""+esc(r.id)+"\\" style=\\"cursor:pointer\\"><td><u>"+esc(r.nom)+"</u>"+"</td><td>"+d(r.cree)+"</td><td>"+r.comptes+"</td><td>"+r.reservations+"</td><td>"+d(r.derniere)+"</td></tr>"}).join("")||"<tr><td colspan=5>Aucun restaurant inscrit.</td></tr>";try{localStorage.setItem(\"nsAdmin\",\"1\")}catch(e){}V.innerHTML="<h1>Espace exploitant</h1><p class=m>Connecté : "+esc(j.email)+". Cliquez sur un restaurant pour voir toutes ses informations.</p><div class=tiles><div class=tile><b>"+j.restaurants.length+"</b>restaurants</div><div class=tile><b>"+j.comptes+"</b>comptes</div><div class=tile><b>"+j.restaurants.reduce(function(a,r){return a+r.reservations},0)+"</b>réservations</div></div><h2>Restaurants</h2><div class=wrap><table><tr><th>Nom</th><th>Inscrit le</th><th>Comptes</th><th>Réservations</th><th>Dernière activité</th></tr>"+rows+"</table></div><p><a href=\\"/\\"><button class=l>Ouvrir mon restaurant</button></a> <button class=l id=o>Se déconnecter</button></p>";[].forEach.call(document.querySelectorAll(".rw"),function(t){t.onclick=function(){resto(t.getAttribute("data-id"))}});$("o").onclick=function(){post("/api/admin/logout").then(function(){form(false)})}})})}function tb(v){if(v===null||v===undefined)return"";if(typeof v!=="object")return esc(String(typeof v==="number"&&v>1e12?d(v):v));var ks=Object.keys(v);if(!ks.length)return"<i>vide</i>";var arr=ks.map(function(k){return v[k]});if(arr.every(function(x){return x&&typeof x==="object"&&!Array.isArray(x)})){var cols=[];arr.forEach(function(x){Object.keys(x).forEach(function(c){if(cols.indexOf(c)<0)cols.push(c)})});return"<div class=wrap><table><tr>"+cols.map(function(c){return"<th>"+esc(c)+"</th>"}).join("")+"</tr>"+arr.map(function(x){return"<tr>"+cols.map(function(c){return"<td>"+tb(x[c])+"</td>"}).join("")+"</tr>"}).join("")+"</table></div>"}return"<table>"+ks.map(function(k){return"<tr><th>"+esc(k)+"</th><td>"+tb(v[k])+"</td></tr>"}).join("")+"</table>"}function resto(id){fetch("/api/admin/resto?id="+encodeURIComponent(id),{headers:H}).then(function(r){return r.json()}).then(function(j){var n=((j.config||{}).restaurant||{}).nom||"Restaurant";V.innerHTML="<p><button class=l id=bk>← Retour à la liste</button></p><h1>"+esc(n)+"</h1><p class=m>Inscrit le "+d(j.cree)+"</p><h2>Comptes</h2>"+tb(j.comptes)+"<h2>Réglages</h2>"+tb(j.config)+"<h2>Réservations</h2>"+tb(j.reservations)+"<h2>Suivi</h2>"+tb(j.suivi);$("bk").onclick=list})}var st=new URLSearchParams(location.search).get("s");if(st){history.replaceState(null,"","/admin");pwform(st)}else list();' +
  '</script></body></html>';

/* ---------- routes ---------- */
var SEC = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'X-Robots-Tag': 'noindex, nofollow'
};

http.createServer(function (req, res) {
  var url = req.url.split('?')[0], q = req.url.split('?')[1] || '';
  for (var h in SEC) res.setHeader(h, SEC[h]);
  if (SECURE) res.setHeader('Strict-Transport-Security', 'max-age=15552000');

  if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    return fs.readFile(INDEX, function (e, buf) {
      if (e) { res.writeHead(500); return res.end('index.html manquant'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); res.end(buf);
    });
  }
  if (req.method === 'GET') {
    if (url === '/manifest.webmanifest') { res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'max-age=3600' }); return res.end(MANIFEST); }
    if (url === '/sw.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' }); return res.end('self.addEventListener("install",function(){self.skipWaiting()});self.addEventListener("activate",function(e){e.waitUntil(self.clients.claim())});self.addEventListener("fetch",function(){});'); }
    var im = /^\/(?:icon-(192|512)|apple-touch-icon)\.png$/.exec(url);
    if (im) { res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=86400' }); return res.end(icon(+im[1] || 180)); }
  }
  if (req.method === 'GET' && url === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('User-agent: *\nDisallow: /\n'); }
  if (req.method === 'GET' && (url === '/google/start' || url === '/google/callback')) {
    var gu = auth(req), back = function (msg) { res.writeHead(302, { Location: '/?g=' + encodeURIComponent(msg) }); res.end(); };
    if (!gOn()) return back('off');
    if (!gu || gu.role !== 'patron') return back('patron');
    D.gstate = D.gstate || {};
    if (url === '/google/start') {
      var stt = rid(16); D.gstate[stt] = { uid: gu.id, exp: Date.now() + 600000 }; save();
      var au = 'https://accounts.google.com/o/oauth2/v2/auth?' + ['client_id=' + encodeURIComponent(G_ID), 'redirect_uri=' + encodeURIComponent(gBase(req) + '/google/callback'), 'response_type=code', 'scope=' + encodeURIComponent('openid email https://www.googleapis.com/auth/gmail.send'), 'access_type=offline', 'prompt=consent', 'include_granted_scopes=true', 'state=' + stt].join('&');
      res.writeHead(302, { Location: au }); return res.end();
    }
    var gp = new URLSearchParams(q), gs = D.gstate[gp.get('state') || ''];
    delete D.gstate[gp.get('state') || ''];
    if (!gs || gs.exp < Date.now() || gs.uid !== gu.id) return back('expire');
    if (!gp.get('code')) return back('refus');
    return gToken({ code: gp.get('code'), client_id: G_ID, client_secret: G_SECRET, redirect_uri: gBase(req) + '/google/callback', grant_type: 'authorization_code' }, function (e, st, j) {
      if (e || st !== 200 || !j.refresh_token || !j.id_token) return back('erreur');
      var em = ''; try { em = JSON.parse(Buffer.from(j.id_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')).email || ''; } catch (x) {}
      if (!em || String(j.scope || '').indexOf('gmail.send') < 0) return back('droits');
      var TT = D.tenants[gu.tid]; TT.config.mail = { user: String(em).toLowerCase(), pass: '', g: j.refresh_token }; save();
      push(gu.tid, { type: 'doc', col: 'config', id: 'mail', data: maskMail(TT.config.mail) });
      back('ok');
    });
  }
  var cm = /^\/cal\/([a-f0-9]{32})\.ics$/.exec(url);
  if (req.method === 'GET' && cm) {
    var tk, found = null; for (tk in D.tenants) if (D.tenants[tk].calToken === cm[1]) found = D.tenants[tk];
    if (!found) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Introuvable'); }
    res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(feed(found));
  }
  var pm = /^\/p\/([a-f0-9]{16})(\.png)?$/.exec(url);
  if (req.method === 'GET' && pm) {
    var pf = findTok(pm[1]);
    if (!pf) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Lien introuvable ou expiré.'); }
    if (pm[2]) { var pp = epcPng(pf.T, pf.id); if (!pp) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }); return res.end(pp); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(payPage(pf, (SECURE ? 'https://' : 'http://') + String(req.headers.host || '').replace(/[^A-Za-z0-9.:-]/g, '')));
  }
  var vm = /^\/v\/([a-f0-9]{32})$/.exec(url);
  if (req.method === 'GET' && vm) {
    var vu = null, vk; for (vk in D.users) if (D.users[vk].vtok === vm[1]) vu = D.users[vk];
    if (vu) { vu.verified = true; delete vu.vtok; save(); }
    res.writeHead(vu ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(verifyPage(!!vu));
  }
  if (req.method === 'GET' && url === '/admin') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(ADMIN_HTML); }
  if (url.indexOf('/api/admin/') === 0 && req.headers['x-requested-with'] === 'noshow') {
    var aip = ipOf(req), ae = adminAuth(req);
    if (req.method === 'GET' && url === '/api/admin/resto') { if (!ae) return send(res, 401, { error: 'Non connecté.' }); var ar = adminResto(new URLSearchParams(q).get('id') || ''); return ar ? send(res, 200, ar) : send(res, 404, { error: 'Introuvable.' }); }
    if (req.method === 'GET' && url === '/api/admin/list') { if (!ae) return send(res, 401, { error: 'Non connecté.', setup: !D.admin.acct, mode: adminMode() }); return send(res, 200, { email: ae, restaurants: adminList(), comptes: Object.keys(D.users).length }); }
    if (req.method !== 'POST') return err(res, 405, 'Méthode refusée.');
    return body(req, function (b) {
      b = b || {};
      var em = str(b.email).toLowerCase(), pw = String(b.password || '');
      if (url === '/api/admin/setup-link') {
        if (D.admin.acct) return err(res, 403, 'L’accès exploitant existe déjà.');
        if (adminMode() !== 'email') return err(res, 400, 'Requête invalide.');
        if (limited(aip)) return err(res, 429, 'Trop de tentatives. Réessayez dans 15 minutes.');
        fail(aip); var to = ADMINS[0], sk = rid(16); D.admin.stok = {}; D.admin.stok[sk] = { email: to, exp: Date.now() + 3600000 }; save();
        var sl = baseUrl(req) + '/admin?s=' + sk;
        smtpSend(SYS_MAIL, to, buildMail({ from: SYS_MAIL.user, fromName: 'No-Show Restaurant', to: to, subject: 'Création de votre accès exploitant', text: 'Pour créer votre accès à l’espace exploitant, ouvrez ce lien (valable 1 heure) :\n' + sl + '\n\nSi vous n’avez rien demandé, ignorez cet e-mail.', html: '<p>Pour créer votre accès à l’espace exploitant, ouvrez ce lien (valable 1 heure) :</p><p><a href="' + esc(sl) + '">Créer mon accès exploitant</a></p><p style="color:#666;font-size:13px">Si vous n’avez rien demandé, ignorez cet e-mail.</p>' }), function (e) { if (e) console.error('admin setup', e); });
        return send(res, 200, { ok: true });
      }
      if (url === '/api/admin/setup') {
        if (D.admin.acct) return err(res, 403, 'L’accès exploitant existe déjà.');
        if (limited(aip)) return err(res, 429, 'Trop de tentatives. Réessayez dans 15 minutes.');
        if (adminMode() === 'email') {
          var sv = D.admin.stok[str(b.tok, 40)];
          if (!sv || sv.exp < Date.now()) { fail(aip); return err(res, 400, 'Ce lien a expiré. Redemandez-en un sur /admin.'); }
          em = sv.email;
        } else {
          if (!SETUP_CODE || str(b.code, 20).toUpperCase() !== SETUP_CODE) { fail(aip); return err(res, 403, 'Code d’installation incorrect.'); }
          if (!emailOk(em)) return err(res, 400, 'Adresse e-mail invalide.');
        }
        if (pw.length < 8) return err(res, 400, 'Mot de passe : 8 caractères minimum.');
        D.admin.stok = {}; SETUP_CODE = null;
        var h = hashPw(pw); D.admin.acct = { email: em, salt: h.salt, hash: h.hash, cree: Date.now() };
        return adminLogin(res, em);
      }
      if (url === '/api/admin/login') {
        if (limited(aip)) return err(res, 429, 'Trop de tentatives. Réessayez dans 15 minutes.');
        var ac = D.admin.acct;
        if (!ac || em !== ac.email || !checkPw(ac, pw)) { fail(aip); return err(res, 401, 'E-mail ou mot de passe incorrect.'); }
        return adminLogin(res, em);
      }
      if (url === '/api/admin/logout') { var mm = /(?:^|;\s*)nsa=([a-f0-9]{48})/.exec(req.headers.cookie || ''); if (mm) delete D.admin.sess[sha(mm[1])]; save(); return send(res, 200, { ok: true }, { 'Set-Cookie': 'nsa=x; Path=/; Max-Age=0' }); }
      return err(res, 404, 'Introuvable.');
    });
  }
  if (url.indexOf('/api/') !== 0) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Introuvable'); }
  if (req.headers['x-requested-with'] !== 'noshow' && url !== '/api/events') return err(res, 400, 'Requête refusée.');

  var u = auth(req), ip = ipOf(req);
  if (u && u.verified === false && url !== '/api/me' && url !== '/api/logout' && url !== '/api/resend') return send(res, 403, { error: 'Confirmez d’abord votre adresse e-mail.', needVerify: true, email: u.email });

  if (req.method === 'GET') {
    if (url === '/api/info') return send(res, 200, { signup: signupOpen(), forgot: !!SYS_MAIL, google: gOn() });
    if (url === '/api/me') return u ? send(res, 200, { user: pub(u) }) : err(res, 401, 'Non connecté.');
    if (!u) return err(res, 401, 'Non connecté.');
    var T = D.tenants[u.tid];
    if (url === '/api/admin') { if (!pub(u).admin) return err(res, 403, 'Accès réservé à l’exploitant.'); return send(res, 200, { restaurants: adminList(), comptes: Object.keys(D.users).length }); }
    if (url === '/api/state') {
      if (!T.calToken) { T.calToken = rid(16); save(); }
      var rk, miss = false; for (rk in T.reservations) { if (!/^RES-\d{6}$/.test(T.reservations[rk].ref || '')) { T.reservations[rk].ref = newRef(T); miss = true; } if (!T.reservations[rk].tok) { T.reservations[rk].tok = rid(8); miss = true; } } if (miss) save();
      return send(res, 200, { user: pub(u), users: team(u.tid), config: maskCfg(T.config, u.role), reservations: T.reservations, suivi: T.suivi, calPath: u.role === 'patron' ? '/cal/' + T.calToken + '.ics' : '' });
    }
    if (url === '/api/epc') { var me = /(?:^|&)id=([A-Za-z0-9_-]{1,64})/.exec(q), pg = me && epcPng(T, me[1]); return send(res, 200, { img: pg ? 'data:image/png;base64,' + pg.toString('base64') : '' }); }
    if (url === '/api/qr') { var m = /(?:^|&)id=([A-Za-z0-9_-]{1,64})/.exec(q), d = m && T.qr[m[1]]; return send(res, 200, { img: d ? d.img || '' : '' }); }
    if (url === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
      res.write('retry: 3000\n\n');
      var c = { res: res, uid: u.id, tid: u.tid }; clients.push(c);
      req.on('close', function () { var i = clients.indexOf(c); if (i >= 0) clients.splice(i, 1); });
      return;
    }
    return err(res, 404, 'Introuvable.');
  }
  if (req.method !== 'POST') return err(res, 405, 'Méthode refusée.');

  body(req, function (b) {
    if (!b) return err(res, 400, 'Requête invalide.');
    try { route(b); } catch (e) { console.error(e); err(res, 500, 'Erreur du serveur.'); }
  });

  function route(b) {
    if (url === '/api/login') {
      if (limited(ip)) return err(res, 429, 'Trop de tentatives. Réessayez dans 15 minutes.');
      var lu = byEmail(str(b.email).toLowerCase());
      if (!lu || !checkPw(lu, b.password || '')) { fail(ip); return err(res, 401, 'E-mail ou mot de passe incorrect.'); }
      return login(res, lu);
    }
    if (url === '/api/forgot') {
      if (limited(ip)) return err(res, 429, 'Trop de tentatives. Réessayez dans 15 minutes.');
      fail(ip);
      var fu = byEmail(str(b.email).toLowerCase());
      if (fu && SYS_MAIL && !(fu.rsent && Date.now() - fu.rsent < 60000)) sendReset(fu, req);
      return send(res, 200, { ok: true });
    }
    if (url === '/api/reset') {
      var tk = str(b.tok, 40), ru = null, rk2; if (!/^[a-f0-9]{32}$/.test(tk)) return err(res, 400, 'Lien invalide.');
      for (rk2 in D.users) if (D.users[rk2].rtok === tk) ru = D.users[rk2];
      if (!ru || ru.rexp < Date.now()) return err(res, 400, 'Ce lien a expiré. Redemandez un e-mail.');
      if (String(b.password || '').length < 8) return err(res, 400, 'Mot de passe : 8 caractères minimum.');
      var rh = hashPw(b.password); ru.salt = rh.salt; ru.hash = rh.hash; delete ru.rtok; delete ru.rexp; ru.verified = true; dropSessions(ru.id);
      return login(res, ru);
    }
    if (url === '/api/signup') {
      if (!signupOpen()) return err(res, 403, 'Les inscriptions sont fermées sur ce serveur.');
      if (limited(ip)) return err(res, 429, 'Trop de tentatives. Réessayez dans 15 minutes.');
      var sd = new Date().toISOString().slice(0, 10); if (signups.day !== sd) signups = { day: sd, ip: {}, n: 0 };
      if ((signups.ip[ip] || 0) >= 3 || signups.n >= 40) return err(res, 429, 'Trop de créations de compte aujourd’hui. Réessayez demain.');
      var em = str(b.email).toLowerCase(), nom = str(b.restaurant, 120), name = str(b.name, 80);
      if (!nom || !name) return err(res, 400, 'Indiquez le nom du restaurant et votre nom.');
      if (!emailOk(em)) return err(res, 400, 'Adresse e-mail invalide.');
      if (String(b.password || '').length < 8) return err(res, 400, 'Mot de passe : 8 caractères minimum.');
      if (byEmail(em)) return err(res, 409, 'Un compte existe déjà avec cet e-mail.');
      var tid = 't' + rid(), uid = 'u' + rid(), h = hashPw(b.password);
      D.tenants[tid] = { cree: Date.now(), config: { restaurant: { nom: nom, email: em, indicatif: '32', devise: 'EUR', langue: 'fr', acompte: 10, annulJours: 2, deduit: true } }, reservations: {}, suivi: {}, qr: {} };
      D.users[uid] = { id: uid, tid: tid, name: name, email: em, role: 'patron', salt: h.salt, hash: h.hash, cree: Date.now() };
      if (SYS_MAIL) { D.users[uid].verified = false; sendVerify(D.users[uid], req); }
      signups.ip[ip] = (signups.ip[ip] || 0) + 1; signups.n++;
      return login(res, D.users[uid]);
    }
    if (!u) return err(res, 401, 'Non connecté.');
    var T = D.tenants[u.tid];

    if (url === '/api/delete-me') {
      if (u.role === 'patron') return err(res, 400, 'Le patron supprime son compte en fermant le restaurant (Plus › Données et RGPD).');
      if (!checkPw(u, b.password || '')) return err(res, 403, 'Mot de passe incorrect.');
      var dtid = u.tid; dropSessions(u.id); delete D.users[u.id]; save(); push(dtid, { type: 'users', users: team(dtid) });
      return send(res, 200, { ok: true }, { 'Set-Cookie': setCookie('x', 0) });
    }
    if (url === '/api/resend') {
      if (u.verified !== false) return send(res, 200, { ok: true });
      if (u.vsent && Date.now() - u.vsent < 60000) return err(res, 429, 'Patientez une minute avant de redemander un e-mail.');
      return sendVerify(u, req, function (e) { if (e) return err(res, 400, 'Envoi impossible pour le moment. Réessayez plus tard.'); send(res, 200, { ok: true }); });
    }
    if (url === '/api/logout') { var t = cookie(req); delete D.sessions[sha(t)]; save(); return send(res, 200, { ok: true }, { 'Set-Cookie': setCookie('x', 0) }); }
    if (url === '/api/password') {
      if (!checkPw(u, b.old || '')) return err(res, 403, 'Mot de passe actuel incorrect.');
      if (String(b.next || '').length < 8) return err(res, 400, 'Nouveau mot de passe : 8 caractères minimum.');
      var nh = hashPw(b.next); u.salt = nh.salt; u.hash = nh.hash; save(); return send(res, 200, { ok: true });
    }
    if (url === '/api/w') {
      var r = write(u, b); if (r.error) return err(res, r.code, r.error);
      save();
      var ev = { type: 'doc', col: b.col, id: b.id, data: r.data };
      if (b.col === 'qr') return send(res, 200, { col: 'qr', id: b.id, data: r.data ? {} : null });
      push(u.tid, ev, b.col === 'config' && (b.id === 'banque' || b.id === 'mail') ? function (x) { return x.role === 'patron' || b.id === 'mail'; } : null);
      return send(res, 200, ev);
    }
    if (url === '/api/mail') {
      return sendResaMail(u, T, b, function (e) { if (e) return err(res, 400, e); send(res, 200, { ok: true }); }, gBase(req));
    }
    if (url === '/api/mail-test') {
      if (u.role !== 'patron') return err(res, 403, 'Seul le patron peut faire cela.');
      var mc = T.config.mail; if (!mailOkCfg(mc)) return err(res, 400, 'Enregistrez d’abord l’adresse Gmail et le mot de passe d’application.');
      if (!mailOk(mc.user)) return err(res, 400, 'Adresse Gmail invalide.');
      var nomR = (T.config.restaurant || {}).nom || 'Restaurant', tx = 'Bravo, le Gmail du restaurant est bien relié à No-Show Restaurant.\n\nVos clients recevront leurs e-mails depuis cette adresse.';
      return sendAny(mc, mc.user, buildMail({ from: mc.user, fromName: nomR, to: mc.user, subject: 'Test No-Show Restaurant', text: tx, html: '<p>' + esc(tx).replace(/\n/g, '<br>') + '</p>' }), function (e) { if (e) return err(res, 400, e); send(res, 200, { ok: true }); });
    }
    if (url === '/api/cal-reset') {
      if (u.role !== 'patron') return err(res, 403, 'Seul le patron peut faire cela.');
      T.calToken = rid(16); save(); return send(res, 200, { calPath: '/cal/' + T.calToken + '.ics' });
    }
    if (url === '/api/users') {
      if (u.role !== 'patron') return err(res, 403, 'Seul le patron gère l’équipe.');
      var a = b.action, x = b.id && D.users[b.id];
      if (a === 'add') {
        var e2 = str(b.email).toLowerCase(), n2 = str(b.name, 80);
        if (!n2 || !emailOk(e2)) return err(res, 400, 'Indiquez un nom et un e-mail valide.');
        if (ROLES.indexOf(b.role) < 0) return err(res, 400, 'Rôle invalide.');
        if (String(b.password || '').length < 8) return err(res, 400, 'Mot de passe : 8 caractères minimum.');
        if (byEmail(e2)) return err(res, 409, 'Un compte existe déjà avec cet e-mail.');
        if (team(u.tid).length >= 50) return err(res, 400, 'Équipe limitée à 50 comptes.');
        var id2 = 'u' + rid(), h2 = hashPw(b.password);
        D.users[id2] = { id: id2, tid: u.tid, name: n2, email: e2, role: b.role, salt: h2.salt, hash: h2.hash, cree: Date.now() };
      } else {
        if (!x || x.tid !== u.tid) return err(res, 404, 'Compte introuvable.');
        if (a === 'role') { if (ROLES.indexOf(b.role) < 0) return err(res, 400, 'Rôle invalide.'); if (x.id === u.id) return err(res, 400, 'Vous ne pouvez pas changer votre propre rôle.'); x.role = b.role; kick(x.id); }
        else if (a === 'reset') { if (String(b.password || '').length < 8) return err(res, 400, 'Mot de passe : 8 caractères minimum.'); var h3 = hashPw(b.password); x.salt = h3.salt; x.hash = h3.hash; if (x.id !== u.id) { dropSessions(x.id); kick(x.id); } }
        else if (a === 'del') { if (x.id === u.id) return err(res, 400, 'Vous ne pouvez pas retirer votre propre compte.'); dropSessions(x.id); kick(x.id); delete D.users[x.id]; }
        else return err(res, 400, 'Requête invalide.');
      }
      save(); push(u.tid, { type: 'users', users: team(u.tid) }); return send(res, 200, { users: team(u.tid) });
    }
    if (url === '/api/purge') {
      if (u.role !== 'patron') return err(res, 403, 'Seul le patron peut faire cela.');
      var before = str(b.before, 10), n = 0, k;
      for (k in T.reservations) if (!before || T.reservations[k].date < before) { delete T.reservations[k]; delete T.suivi[k]; delete T.qr[k]; n++; }
      save(); push(u.tid, { type: 'reload' }); return send(res, 200, { n: n });
    }
    if (url === '/api/close-restaurant') {
      if (u.role !== 'patron') return err(res, 403, 'Seul le patron peut faire cela.');
      if (!checkPw(u, b.password || '')) return err(res, 403, 'Mot de passe incorrect.');
      var tid2 = u.tid, k2; push(tid2, { type: 'reload' });
      for (k2 in D.users) if (D.users[k2].tid === tid2) { dropSessions(k2); delete D.users[k2]; }
      delete D.tenants[tid2]; save(); return send(res, 200, { ok: true }, { 'Set-Cookie': setCookie('x', 0) });
    }
    return err(res, 404, 'Introuvable.');
  }
}).listen(PORT, HOST, function () { console.log('No-Show Restaurant sur http://' + HOST + ':' + PORT); });
