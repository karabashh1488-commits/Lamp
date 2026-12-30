// Lamp: мини-мессенджер без внешних библиотек. Запуск: CODE=ваш-код node server.js
const http = require('http'), fs = require('fs'), crypto = require('crypto'), path = require('path');
const PORT = process.env.PORT || 3000;
const CODE = process.env.CODE;
if (!CODE) { console.error('Задайте код приглашения: CODE=секрет node server.js'); process.exit(1); }
const DB = path.join(__dirname, 'data.json');
let db = { users: {}, messages: [] };
if (fs.existsSync(DB)) db = JSON.parse(fs.readFileSync(DB, 'utf8'));
const save = () => fs.writeFileSync(DB, JSON.stringify(db));
db.sessions ||= {}; db.reports ||= [];
const VOICE = path.join(__dirname, 'voice');
fs.mkdirSync(VOICE, { recursive: true });
const drop = list => list.forEach(m => m.voice && fs.rm(path.join(VOICE, m.voice), { force: true }, () => {}));
// TURN для звонков: TURN_URLS (адреса через запятую), TURN_USER, TURN_PASS
const ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
if (process.env.TURN_URLS) ICE.push({ urls: process.env.TURN_URLS.split(',').map(s => s.trim()).filter(Boolean), username: process.env.TURN_USER, credential: process.env.TURN_PASS });
// ---------- push-уведомления (Web Push, без текста сообщения) ----------
if (!db.vapid) { db.vapid = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }); save(); }
const vapidKey = crypto.createPrivateKey({ key: db.vapid, format: 'jwk' });
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const VAPID_PUB = Buffer.concat([Buffer.from([4]), Buffer.from(db.vapid.x, 'base64url'), Buffer.from(db.vapid.y, 'base64url')]).toString('base64url');
const PUSH_HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
const active = new Map(); // endpoint -> когда приложение последний раз было на экране
function notify(name) {
  for (const endpoint of db.users[name]?.push || []) {
    if (Date.now() - (active.get(endpoint) || 0) < 30000) continue;
    const data = b64({ typ: 'JWT', alg: 'ES256' }) + '.' + b64({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 43200, sub: process.env.RENDER_EXTERNAL_URL || 'mailto:admin@example.com' });
    const sig = crypto.sign('sha256', Buffer.from(data), { key: vapidKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    fetch(endpoint, { method: 'POST', headers: { Authorization: `vapid t=${data}.${sig}, k=${VAPID_PUB}`, TTL: '86400', Urgency: 'high' } })
      .then(r => {
        if (!r.ok) console.log('Push не принят: ' + r.status);
        if ((r.status === 404 || r.status === 410) && db.users[name]) { db.users[name].push = db.users[name].push.filter(e => e !== endpoint); save(); }
      }).catch(e => console.log('Push не отправлен: ' + e.message));
  }
}
const SW = `self.addEventListener('push', e => e.waitUntil(self.registration.showNotification('Lamp', { body: 'Новое сообщение или звонок', icon: '/icon-180.png', tag: 'lamp', renotify: true })));
self.addEventListener('notificationclick', e => { e.notification.close(); e.waitUntil(clients.matchAll({ type: 'window' }).then(l => l.length ? l[0].focus() : clients.openWindow('/'))); });`;
const sha = t => crypto.createHash('sha256').update(String(t)).digest('hex');
const who = t => db.sessions[sha(t)];
const CONTACT = process.env.CONTACT || 'спросите того, кто вас пригласил';
// banned.txt: запрещённые слова, по одному в строке. BAN: заблокированные имена через запятую
const WORDS = fs.existsSync(path.join(__dirname, 'banned.txt')) ? fs.readFileSync(path.join(__dirname, 'banned.txt'), 'utf8').split('\n').map(w => w.trim().toLowerCase()).filter(Boolean) : [];
const BAN = (process.env.BAN || '').split(',').map(s => s.trim()).filter(Boolean);
const blocked = (a, b) => !!db.users[a]?.blocked?.includes(b);
const visible = name => db.messages.filter(m => m.to && (m.to === name || m.from === name) && !blocked(name, m.from));
const streams = new Map();  // имя -> Set открытых соединений
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const hash = (pass, salt) => crypto.scryptSync(pass, salt, 32).toString('hex');
const push = (name, type, data) => streams.get(name)?.forEach(r => r.write(`data: ${JSON.stringify({ type, data })}\n\n`));
const presence = () => {
  streams.forEach((_, me) => push(me, 'users', Object.keys(db.users).map(n => ({ name: n, display: db.users[n].display || n, bio: db.users[n].bio || '', avatar: db.users[n].avatar || '', online: streams.has(n) && !blocked(n, me), blocked: blocked(me, n) }))));
};
let fails = 0; setInterval(() => fails = 0, 60000);
setInterval(() => streams.forEach(s => s.forEach(r => r.write(': ping\n\n'))), 25000);

function body(req) {
  return new Promise((ok, no) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 1500000) req.destroy(); });
    req.on('end', () => { try { ok(JSON.parse(s)); } catch (e) { no(e); } });
  });
}
const reply = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return fs.createReadStream(path.join(__dirname, 'public', 'index.html')).pipe(res);
    }
    const files = { '/manifest.webmanifest': 'application/manifest+json', '/icon-180.png': 'image/png', '/icon-512.png': 'image/png' };
    if (req.method === 'GET' && has(files, url.pathname)) {
      res.writeHead(200, { 'Content-Type': files[url.pathname] });
      return fs.createReadStream(path.join(__dirname, 'public', url.pathname)).pipe(res);
    }
    if (req.method === 'GET' && url.pathname === '/events') {
      const name = who(url.searchParams.get('token'));
      if (!name) return reply(res, 401, { error: 'Войдите заново' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
      if (!streams.has(name)) streams.set(name, new Set());
      streams.get(name).add(res);
      push(name, 'history', visible(name));
      push(name, 'contact', CONTACT);
      push(name, 'ice', ICE);
      push(name, 'vapid', VAPID_PUB);
      presence();
      req.on('close', () => {
        const s = streams.get(name); s?.delete(res);
        if (s && !s.size) streams.delete(name);
        presence();
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/sw.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-cache' });
      return res.end(SW);
    }
    if (req.method === 'GET' && url.pathname === '/voice') {
      const name = who(url.searchParams.get('token'));
      const m = name && visible(name).find(x => x.voice === url.searchParams.get('id'));
      if (!m) return reply(res, 404, {});
      res.writeHead(200, { 'Content-Type': m.mime });
      return fs.createReadStream(path.join(VOICE, m.voice)).on('error', () => res.end()).pipe(res);
    }
    if (req.method !== 'POST') return reply(res, 404, {});
    const b = await body(req);
    if (url.pathname === '/login') {
      if (fails > 20) return reply(res, 429, { error: 'Слишком много попыток, подождите минуту' });
      const name = String(b.name || '').trim().replace(/^@/, '').toLowerCase(), pass = String(b.pass || '');
      if (b.code !== CODE) { fails++; return reply(res, 403, { error: 'Неверный код приглашения' }); }
      const display = String(b.display || '').trim().slice(0, 30);
      if (!/^[a-z][a-z0-9_]{3,19}$/.test(name) || pass.length < 6)
        return reply(res, 400, { error: 'Юзернейм: 4–20 латинских букв, цифр или _, начинается с буквы. Пароль от 6 символов' });
      if (BAN.includes(name)) return reply(res, 403, { error: 'Аккаунт заблокирован' });
      if (!has(db.users, name)) {
        const salt = crypto.randomBytes(16).toString('hex');
        db.users[name] = { salt, hash: hash(pass, salt), display: display || name }; save();
      } else if (hash(pass, db.users[name].salt) !== db.users[name].hash) {
        fails++; return reply(res, 403, { error: 'Юзернейм занят или неверный пароль' });
      }
      const token = crypto.randomBytes(24).toString('hex');
      db.sessions[sha(token)] = name; save();
      return reply(res, 200, { token, name });
    }
    const from = who(b.token);
    if (!from || BAN.includes(from)) return reply(res, 401, { error: 'Войдите заново' });
    const to = b.to && has(db.users, b.to) ? b.to : null;
    if (b.to && !to) return reply(res, 404, { error: 'Нет такого пользователя' });
    const me = db.users[from];
    if (url.pathname === '/profile') {
      const avatar = String(b.avatar ?? me.avatar ?? '');
      if (avatar && (avatar.length > 60000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(avatar))) return reply(res, 400, { error: 'Не удалось сохранить аватарку' });
      me.avatar = avatar;
      me.display = String(b.display || '').trim().slice(0, 30) || from;
      me.bio = String(b.bio || '').trim().slice(0, 150);
      if (WORDS.some(w => (me.display + ' ' + me.bio).toLowerCase().includes(w))) { me.display = from; me.bio = ''; }
      save(); presence();
      return reply(res, 200, {});
    }
    if (url.pathname === '/react') {
      const m = visible(from).find(x => x.id === b.id);
      if (!m) return reply(res, 404, { error: 'Сообщение не найдено' });
      const other = m.from === from ? m.to : m.from;
      if (blocked(other, from) || blocked(from, other)) return reply(res, 403, { error: 'Общение заблокировано' });
      if (!['👍', '❤️', '👎'].includes(b.emoji)) return reply(res, 400, {});
      m.reactions ||= {};
      if (m.reactions[from] === b.emoji) delete m.reactions[from]; else m.reactions[from] = b.emoji;
      save();
      [m.from, m.to].forEach(n => push(n, 'history', visible(n)));
      return reply(res, 200, {});
    }
    if (url.pathname === '/msg-delete' || url.pathname === '/msg-edit') {
      const m = db.messages.find(x => x.id === b.id && x.from === from);
      if (!m) return reply(res, 404, { error: 'Сообщение не найдено' });
      if (url.pathname === '/msg-delete') {
        db.messages = db.messages.filter(x => x !== m); drop([m]);
      } else {
        const text = String(b.text || '').trim().slice(0, 4000);
        if (m.voice || !text) return reply(res, 400, { error: 'Это сообщение нельзя изменить' });
        if (blocked(m.to, from) || blocked(from, m.to)) return reply(res, 403, { error: 'Общение заблокировано' });
        if (WORDS.some(w => text.toLowerCase().includes(w))) return reply(res, 400, { error: 'Сообщение содержит запрещённые слова' });
        m.text = text; m.edited = true;
      }
      save();
      [m.from, m.to].forEach(n => push(n, 'history', visible(n)));
      return reply(res, 200, {});
    }
    if (url.pathname === '/push' || url.pathname === '/visible') {
      const endpoint = String(b.endpoint || '');
      let u; try { u = new URL(endpoint); } catch (e) { return reply(res, 400, {}); }
      if (u.protocol !== 'https:' || !PUSH_HOSTS.test(u.hostname) || endpoint.length > 1000) return reply(res, 400, { error: 'Этот браузер не поддерживается' });
      if (url.pathname === '/visible') { b.on ? active.set(endpoint, Date.now()) : active.delete(endpoint); }
      else {
        Object.values(db.users).forEach(x => x.push = (x.push || []).filter(e => e !== endpoint));
        me.push = [...me.push, endpoint].slice(-5); save();
      }
      return reply(res, 200, {});
    }
    if (url.pathname === '/logout') {
      if (b.endpoint) me.push = (me.push || []).filter(e => e !== b.endpoint);
      delete db.sessions[sha(b.token)]; save();
      return reply(res, 200, {});
    }
    if (url.pathname === '/block' && to && to !== from) {
      me.blocked = (me.blocked || []).filter(n => n !== to);
      if (b.on) me.blocked.push(to);
      save(); push(from, 'history', visible(from)); presence();
      return reply(res, 200, {});
    }
    if (url.pathname === '/report' && to) {
      const msg = db.messages.find(m => m.from === to && m.time === b.time && (!m.to || m.to === from));
      db.reports.push({ by: from, about: to, text: msg?.text, reason: String(b.reason || '').slice(0, 500), time: Date.now() });
      db.reports = db.reports.slice(-1000); save();
      console.log('Новая жалоба на ' + to + ' (см. reports в data.json)');
      return reply(res, 200, {});
    }
    if (url.pathname === '/delete') {
      if (hash(String(b.pass || ''), me.salt) !== me.hash) { fails++; return reply(res, 403, { error: 'Неверный пароль' }); }
      delete db.users[from];
      drop(db.messages.filter(m => m.from === from || m.to === from));
      db.messages = db.messages.filter(m => m.from !== from && m.to !== from);
      Object.values(db.users).forEach(u => u.blocked = (u.blocked || []).filter(n => n !== from));
      Object.keys(db.sessions).forEach(k => { if (db.sessions[k] === from) delete db.sessions[k]; });
      save();
      streams.get(from)?.forEach(r => r.end()); streams.delete(from);
      streams.forEach((_, n) => push(n, 'history', visible(n))); presence();
      return reply(res, 200, {});
    }
    if (to && (blocked(to, from) || blocked(from, to))) return reply(res, 403, { error: 'Общение заблокировано' });
    if (url.pathname === '/send') {
      if (!to || to === from) return reply(res, 400, { error: 'Выберите собеседника' });
      const text = String(b.text || '').trim().slice(0, 4000);
      let audio;
      if (b.audio) {
        audio = /^data:(audio\/(?:mp4|webm|ogg))[^,]*;base64,([A-Za-z0-9+/=]+)$/.exec(String(b.audio));
        if (!audio) return reply(res, 400, { error: 'Этот формат записи не поддерживается' });
      }
      if (!text && !audio) return reply(res, 400, {});
      if (WORDS.some(w => text.toLowerCase().includes(w))) return reply(res, 400, { error: 'Сообщение содержит запрещённые слова' });
      const m = { id: crypto.randomBytes(8).toString('hex'), from, to, text, time: Date.now() };
      if (audio) {
        m.voice = crypto.randomBytes(12).toString('hex'); m.mime = audio[1];
        fs.writeFileSync(path.join(VOICE, m.voice), Buffer.from(audio[2], 'base64'));
      }
      if (b.replyTo && visible(from).some(x => x.id === b.replyTo && (x.from === to || x.to === to))) m.replyTo = String(b.replyTo);
      db.messages.push(m); drop(db.messages.splice(0, db.messages.length - 2000 > 0 ? db.messages.length - 2000 : 0)); save();
      [from, to].forEach(n => { if (!blocked(n, from)) push(n, 'message', m); });
      notify(to);
      return reply(res, 200, {});
    }
    if (url.pathname === '/signal' && to) {
      if (b.signal?.offer) notify(to);
      if (!streams.has(to)) return reply(res, 409, { error: 'Собеседник не в сети' });
      push(to, 'signal', { from, signal: b.signal });
      return reply(res, 200, {});
    }
    reply(res, 404, {});
  } catch (e) { reply(res, 400, { error: 'Ошибка запроса' }); }
}).listen(PORT, () => console.log('Открывайте http://localhost:' + PORT));
