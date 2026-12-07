// Troue Beplanning server: serves the planning page (public/) and keeps its data in MongoDB (Atlas),
// pushing every change to all open browsers. Every change is also written to data/data.json and
// data/rugsteun/ as an offline copy. Needs Node 18+ and the mongodb package (npm install).
//
// Anyone who opens the page can read it; changes need the edit password (sign in on the page).
// The budget (Begroting) is the exception: it is only ever sent to signed-in editors.
// Two changes are open to everyone: ticking a photo (Fotos) off as taken, and ticking a
// supplier's item (Verskaffers) as received or collected.
// The data is read from MongoDB once at startup, so stop the server before changing the
// document directly in Atlas or Compass, and start it again afterwards.
// If MongoDB can't be reached at startup, the server opens data.json read-only.
//
// Settings come from .env next to this file (real environment variables win). Start: node server.js
//   TROUE_WAGWOORD       edit password, at least 8 characters
//   TROUE_MONGO_URI      MongoDB connection string (mongodb+srv://...)
// Optional:
//   TROUE_MONGO_DB       database name
//   TROUE_LEES_WAGWOORD  also ask a password just to view the page
//   PORT                 port (default 3000)
//   HOST                 0.0.0.0 accepts connections from other devices on the network
//                        (default 127.0.0.1, enough for tunnels such as
//                        VS Code port forwarding, ngrok or cloudflared)
//   TROUE_BANK, TROUE_BANK_HOUER, TROUE_BANK_REKENING, TROUE_BANK_TIPE, TROUE_BANK_TAKKODE,
//   TROUE_BANK_VERWYSING  bank details for the public /bank page (bank, holder, account number,
//                        account type, branch code, payment reference); no page without TROUE_BANK_REKENING
//   TROUE_GOOGLE_CLIENT_ID, TROUE_GOOGLE_CLIENT_SECRET, TROUE_GOOGLE_REFRESH_TOKEN
//                        Google Drive for the public /oplaai page where guests upload photos and videos;
//                        the refresh token comes from: node scripts/google-login.js

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
try {
  process.loadEnvFile(path.join(__dirname, ".env"));
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}
let MongoClient;
try {
  ({ MongoClient } = require("mongodb"));
} catch {
  console.error("Die mongodb-pakket ontbreek. Voer eers uit:\n  npm install");
  process.exit(1);
}

const DIR = __dirname;
const PUBLIC = path.join(DIR, "public"); // the pages: index.html (landing), beplanning.html (planner), css/, js/, assets/
const DATA_DIR = path.join(DIR, "data"); // written by the server: data.json, sessions.json, rugsteun/
const DATA = path.join(DATA_DIR, "data.json");
const BACKUPS = path.join(DATA_DIR, "rugsteun");
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "127.0.0.1";
const SESSIONS = path.join(DATA_DIR, "sessions.json");
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".jpg": "image/jpeg", ".webp": "image/webp" };

// these used to sit next to server.js: move them into data/ once
fs.mkdirSync(DATA_DIR, { recursive: true });
for (const name of ["data.json", "sessions.json", "rugsteun"]) {
  const from = path.join(DIR, name);
  const to = path.join(DATA_DIR, name);
  if (fs.existsSync(from) && !fs.existsSync(to)) fs.renameSync(from, to);
}
const PASSWORD = process.env.TROUE_WAGWOORD;
const VIEW_PASSWORD = process.env.TROUE_LEES_WAGWOORD;
const MONGO_URI = process.env.TROUE_MONGO_URI;
const MONGO_DB = process.env.TROUE_MONGO_DB;
const DOC_ID = "state";
const BACKUP_EVERY_MS = 10 * 60 * 1000;
const BACKUPS_KEPT = 50;
const MAX_BODY = 1024 * 1024;
const SESSION_DAYS = 30;

if (!PASSWORD || PASSWORD.length < 8) {
  console.error("Stel eers 'n wagwoord van minstens 8 karakters in .env:\n  TROUE_WAGWOORD=kies-n-sterk-wagwoord");
  process.exit(1);
}
if (VIEW_PASSWORD && VIEW_PASSWORD === PASSWORD) {
  console.error("Die lees-wagwoord moet anders wees as die wysig-wagwoord.");
  process.exit(1);
}
if (!MONGO_URI) {
  console.error("Stel eers die MongoDB-verbinding in .env:\n  TROUE_MONGO_URI=mongodb+srv://gebruiker:wagwoord@cluster.mongodb.net/");
  process.exit(1);
}

/* ---------------- data ---------------- */
const KEY = /^[A-Za-z0-9_-]{1,40}$/;
const str = (v, max = 1000) => (typeof v === "string" ? v.slice(0, max) : "");
const num = (v) => (Number.isFinite(v) ? v : 0);
const keys = (a) => (Array.isArray(a) ? [...new Set(a.filter((k) => typeof k === "string" && KEY.test(k)))].slice(0, 50) : []);

// everything a browser sends is cleaned to the expected shape before it is stored
const clean = {
  todos(t) {
    if (!t || !KEY.test(t.id) || !str(t.text).trim()) return null;
    return { id: t.id, section: str(t.section, 40), text: str(t.text), done: !!t.done, who: keys(t.who), seq: num(t.seq) };
  },
  events(e) {
    if (!e || !KEY.test(e.id) || !/^\d{2}:\d{2}$/.test(e.time) || !str(e.title).trim()) return null;
    const notes = {};
    if (e.notes && typeof e.notes === "object") for (const [k, v] of Object.entries(e.notes)) if (KEY.test(k) && str(v).trim()) notes[k] = str(v);
    return { id: e.id, time: e.time, title: str(e.title), who: keys(e.who), notes, seq: num(e.seq) };
  },
  group(g) {
    if (!g || !/^[a-z0-9]{1,40}$/.test(g.key) || !str(g.label, 60).trim()) return null;
    const hex = (c) => (/^#[0-9a-f]{6}$/i.test(c) ? c : null);
    return { key: g.key, label: str(g.label, 60), color: hex(g.color) || "#6b6b6b", dark: hex(g.dark) };
  },
  // the photo list (Fotos): what to photograph, when and with whom; seq is the order to take them in
  photos(p) {
    if (!p || !KEY.test(p.id) || !str(p.title).trim()) return null;
    return { id: p.id, when: str(p.when, 60), title: str(p.title, 200), people: str(p.people, 300), note: str(p.note, 500), done: !!p.done, seq: num(p.seq) };
  },
  // a supplier (Verskaffers) with the items they bring: how many, received from them, collected by them again
  suppliers(v) {
    if (!v || !KEY.test(v.id) || !str(v.name).trim()) return null;
    const items = (Array.isArray(v.items) ? v.items : [])
      .filter((i) => i && KEY.test(i.id) && str(i.name).trim())
      .slice(0, MAX_SUPPLIER_ITEMS)
      .map((i) => ({ id: i.id, name: str(i.name, 200), qty: Math.max(0, Math.min(1e6, Math.round(Number(i.qty) || 0))), received: !!i.received, collected: !!i.collected }));
    return { id: v.id, name: str(v.name, 200), items, seq: num(v.seq) };
  },
  settings(s) {
    const date = s && /^\d{4}-\d{2}-\d{2}$/.test(s.date) ? s.date : null;
    return { date };
  },
  // one budget card per item (e.g. the photographer), all filled in by hand: budget (Begroting),
  // cost (Koste: what the item costs, whatever the budget), paid (Reeds betaal), amount (Uitstaande
  // bedrag) and due (Betaal teen). Outstanding > 0: a reminder; otherwise in the history,
  // where Reeds betaal is always 0 too.
  budgetItem(b) {
    if (!b || !KEY.test(b.id) || !str(b.title).trim()) return null;
    return { id: b.id, title: str(b.title, 200), budget: money(b.budget), cost: money(b.cost), paid: money(b.amount) > 0 ? money(b.paid) : 0, amount: money(b.amount), due: /^\d{4}-\d{2}-\d{2}$/.test(b.due) ? b.due : null, seq: num(b.seq) };
  },
  budget(d) {
    // items saved before there was a Koste field get what was paid plus what was still outstanding,
    // only here when loading: a change sent later never sets Koste from Reeds betaal/Uitstaande
    const items = mergeBudgetCards(d?.items);
    const withCost = Array.isArray(items) ? items.map((b) => (b && b.cost === undefined ? { ...b, cost: money(b.paid) + money(b.amount) } : b)) : items;
    return { total: money(d?.total), items: cleanList("budgetItem", withCost) };
  },
};
// the old shape had separate cards per expense (kind "due" or "paid", tied together by ref).
// They are merged into one item per expense: paid cards add up to paid, reminders to outstanding.
const isOldBudget = (list) => Array.isArray(list) && list.some((b) => b && (b.kind === "due" || b.kind === "paid"));
function mergeBudgetCards(list) {
  if (!isOldBudget(list)) return list;
  const groups = new Map();
  for (const b of list) {
    if (!b || !KEY.test(b.id)) continue;
    // ref "undefined": written by the first version of the import, means "no ref"
    const ref = typeof b.ref === "string" && b.ref !== "undefined" && KEY.test(b.ref) ? b.ref : b.id;
    if (!groups.has(ref)) groups.set(ref, []);
    groups.get(ref).push(b);
  }
  return [...groups.values()].map((cards) => {
    const dues = cards.filter((b) => b.kind !== "paid");
    const first = dues[0] || cards[0];
    const sum = (l, f = "amount") => money(l.reduce((s, b) => s + money(b[f]), 0));
    const dates = dues.map((b) => b.due).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
    return { id: first.id, title: first.title, budget: sum(cards, "budget"), paid: sum(cards.filter((b) => b.kind === "paid")), amount: sum(dues), due: dates[0] || null, seq: Math.min(...cards.map((b) => num(b.seq))) };
  });
}
const MAX_SUPPLIER_ITEMS = 200;
const cleanList = (kind, list) => (Array.isArray(list) ? list.map(clean[kind]).filter(Boolean).slice(0, 2000) : []);
// rand amounts: never negative, at most two decimals
function money(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(Math.min(n, 1e9) * 100) / 100 : 0;
}

// budget: only ever sent to signed-in editors (see snapshot())
let state = { rev: 0, groups: [], todos: [], events: [], photos: [], suppliers: [], settings: { date: null }, budget: { total: 0, items: [] } };
let collection = null; // null: MongoDB was unreachable at startup, the server is read-only

function readLocal() {
  try {
    return JSON.parse(fs.readFileSync(DATA, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    console.error(`Kon nie ${DATA} lees nie: ${e.message}\nHerstel dit uit die rugsteun-lêergids of skuif dit weg om oor te begin.`);
    process.exit(1);
  }
}

// data loaded from MongoDB (possibly edited or imported there) is cleaned like anything a browser sends
function load(doc) {
  if (!doc) return false;
  state = {
    rev: num(doc.rev),
    groups: (Array.isArray(doc.groups) ? doc.groups : []).map(clean.group).filter(Boolean),
    todos: cleanList("todos", doc.todos),
    events: cleanList("events", doc.events),
    photos: cleanList("photos", doc.photos),
    suppliers: cleanList("suppliers", doc.suppliers),
    settings: clean.settings(doc.settings),
    budget: clean.budget(doc.budget),
  };
  return true;
}

// one-time import of the budget spreadsheet: data/begroting-invoer.json is read once an empty
// budget is loaded, then renamed to .klaar so it never runs again
const BUDGET_IMPORT = path.join(DATA_DIR, "begroting-invoer.json");
async function importBudget() {
  if (state.budget.items.length || !fs.existsSync(BUDGET_IMPORT)) return;
  state.budget = clean.budget(JSON.parse(fs.readFileSync(BUDGET_IMPORT, "utf8")));
  state.rev++;
  saveLocal();
  await saveRemote();
  fs.renameSync(BUDGET_IMPORT, BUDGET_IMPORT + ".klaar");
  console.log(`Begroting ingevoer: ${state.budget.items.length} items uit ${path.basename(BUDGET_IMPORT)}`);
}

// the budget in the database still in the old shape (separate cards per expense): the merged
// version (see mergeBudgetCards) is saved once, so it is only converted once
async function saveMergedBudget(doc) {
  if (!isOldBudget(doc?.budget?.items)) return;
  state.rev++;
  saveLocal();
  await saveRemote();
  console.log(`Begroting: ${doc.budget.items.length} kaarte saamgevoeg tot ${state.budget.items.length} items (een per uitgawe).`);
}

async function connect() {
  const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 10000 });
  try {
    await client.connect();
    collection = client.db(MONGO_DB).collection("data");
    const doc = await collection.findOne({ _id: DOC_ID });
    // empty database: start from this computer's data.json if there is one, otherwise with empty lists
    if (!load(doc) && load(readLocal())) await saveRemote();
    console.log(`MongoDB: ${MONGO_DB}.data`);
    await importBudget();
    await saveMergedBudget(doc || readLocal());
  } catch (e) {
    collection = null;
    await client.close().catch(() => {});
    load(readLocal());
    console.warn(`Kon nie MongoDB bereik nie (${e.message}).\nDie bladsy wys ${DATA} en kan nie gewysig word nie. Herbegin sodra daar 'n verbinding is.`);
  }
}

// one write at a time, so a slow write never lands after a newer one
let writing = Promise.resolve();
function saveRemote() {
  const doc = { ...JSON.parse(JSON.stringify(state)), _id: DOC_ID };
  const done = writing.then(() => collection.replaceOne({ _id: DOC_ID }, doc, { upsert: true }));
  writing = done.catch(() => {});
  return done;
}

let lastBackup = 0;
function saveLocal() {
  // write to a temp file first so a crash never leaves a half-written data.json
  const tmp = DATA + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, DATA);
  if (Date.now() - lastBackup > BACKUP_EVERY_MS) {
    lastBackup = Date.now();
    fs.mkdirSync(BACKUPS, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    fs.copyFileSync(DATA, path.join(BACKUPS, `data-${stamp}.json`));
    const old = fs.readdirSync(BACKUPS).filter((f) => f.startsWith("data-")).sort().slice(0, -BACKUPS_KEPT);
    old.forEach((f) => fs.unlinkSync(path.join(BACKUPS, f)));
  }
}

// the lists that upsert/delete work on, with the cleaner for their items
const LISTS = {
  todos: { get: () => state.todos, set: (l) => (state.todos = l), clean: clean.todos },
  events: { get: () => state.events, set: (l) => (state.events = l), clean: clean.events },
  budget: { get: () => state.budget.items, set: (l) => (state.budget.items = l), clean: clean.budgetItem },
  photos: { get: () => state.photos, set: (l) => (state.photos = l), clean: clean.photos },
  suppliers: { get: () => state.suppliers, set: (l) => (state.suppliers = l), clean: clean.suppliers },
};
function upsertInto(list, item) {
  const i = list.get().findIndex((x) => x.id === item.id);
  i < 0 ? list.get().push(item) : (list.get()[i] = item);
}

const MAX_PHOTOS = 500;
const MAX_SUPPLIERS = 200;
// the changes that don't need signing in: ticking a photo off as taken, and a supplier's item as received or collected
const isOpenOp = (op) => (op?.op === "done" && op.kind === "photos") || (op?.op === "tick" && op.kind === "suppliers");

function apply(op) {
  const kind = op.kind;
  const list = Object.hasOwn(LISTS, kind) ? LISTS[kind] : null;
  switch (op.op) {
    case "upsert": {
      const item = list?.clean(op.item);
      if (!item) return false;
      if (kind === "photos" && state.photos.length >= MAX_PHOTOS && !state.photos.some((x) => x.id === item.id)) return false;
      if (kind === "suppliers" && state.suppliers.length >= MAX_SUPPLIERS && !state.suppliers.some((x) => x.id === item.id)) return false;
      // a page that was opened before there was a Koste field doesn't send it: keep the Koste already saved
      if (kind === "budget" && op.item.cost === undefined) item.cost = state.budget.items.find((x) => x.id === item.id)?.cost ?? 0;
      upsertInto(list, item);
      return true;
    }
    case "delete":
      if (!list) return false;
      list.set(list.get().filter((x) => x.id !== op.id));
      return true;
    case "done": {
      // ticking a photo off as taken: the one change anyone may make without signing in (see isOpenOp)
      const p = kind === "photos" && state.photos.find((x) => x.id === op.id);
      if (!p) return false;
      p.done = !!op.done;
      return true;
    }
    case "tick": {
      // a supplier's item received or collected (or not): open to everyone (see isOpenOp)
      const v = kind === "suppliers" && state.suppliers.find((x) => x.id === op.id);
      const i = v && v.items.find((x) => x.id === op.item);
      if (!i || (op.field !== "received" && op.field !== "collected")) return false;
      i[op.field] = !!op.value;
      return true;
    }
    case "reorder": {
      if (!Array.isArray(op.items)) return false;
      // timeline items dragged to a new place: a new time (the neighbour's) and position within that time
      if (kind === "events") {
        op.items.slice(0, 2000).forEach((c) => {
          const e = state.events.find((x) => x.id === c?.id);
          if (e && /^\d{2}:\d{2}$/.test(c.time)) {
            e.time = c.time;
            e.seq = num(c.seq);
          }
        });
        return true;
      }
      // photos moved up or down: new positions only
      if (kind === "photos") {
        op.items.slice(0, MAX_PHOTOS).forEach((c) => {
          const p = state.photos.find((x) => x.id === c?.id);
          if (p) p.seq = num(c.seq);
        });
        return true;
      }
      // drag and drop: new section and position for a batch of TODOs
      if (kind !== "todos") return false;
      op.items.slice(0, 2000).forEach((c) => {
        const t = state.todos.find((x) => x.id === c?.id);
        if (t) {
          t.section = str(c.section, 40);
          t.seq = num(c.seq);
        }
      });
      return true;
    }
    case "bulk": {
      if (kind === "budget") {
        // several budget items changed and/or deleted in one change
        const items = cleanList("budgetItem", op.items);
        const gone = new Set(Array.isArray(op.deleted) ? op.deleted.slice(0, 2000) : []);
        if (!items.length && !gone.size) return false;
        items.forEach((item) => upsertInto(list, item));
        list.set(list.get().filter((x) => !gone.has(x.id)));
        return true;
      }
      // the list's "Kies take" mode: many TODOs changed and/or deleted in one go
      if (kind !== "todos") return false;
      const items = cleanList("todos", op.items);
      const gone = new Set(Array.isArray(op.deleted) ? op.deleted.slice(0, 2000) : []);
      if (!items.length && !gone.size) return false;
      items.forEach((item) => {
        // only existing TODOs: one deleted elsewhere in the meantime stays deleted
        const i = state.todos.findIndex((x) => x.id === item.id);
        if (i >= 0) state.todos[i] = item;
      });
      state.todos = state.todos.filter((t) => !gone.has(t.id));
      return true;
    }
    case "set":
      if (kind === "groups") state.groups = (Array.isArray(op.value) ? op.value : []).map(clean.group).filter(Boolean).slice(0, 100);
      else if (kind === "settings") state.settings = clean.settings(op.value);
      else if (kind === "budgetTotal") state.budget.total = money(op.value);
      else return false;
      return true;
    case "deleteGroup": {
      const key = op.key;
      state.groups = state.groups.filter((g) => g.key !== key);
      state.todos.forEach((t) => (t.who = t.who.filter((k) => k !== key)));
      state.events.forEach((e) => {
        e.who = e.who.filter((k) => k !== key);
        delete e.notes[key];
      });
      return true;
    }
  }
  return false;
}

/* ---------------- live updates (server-sent events) ---------------- */
const clients = new Map(); // open stream -> its request (to check, at every send, whether it is signed in)
// the budget only goes to editors; everyone else gets the state without it
const snapshot = (editor) => JSON.stringify(editor ? state : { ...state, budget: undefined });
function broadcast() {
  const full = `data: ${snapshot(true)}\n\n`;
  const open = `data: ${snapshot(false)}\n\n`;
  clients.forEach((req, res) => res.write(isEditor(req) ? full : open));
}
// keep idle connections open through tunnels and proxies
setInterval(() => clients.forEach((req, res) => res.write(": ping\n\n")), 25000);

/* ---------------- auth ---------------- */
const failures = new Map(); // ip -> { count, since } for wrong passwords
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

// optional view password: HTTP Basic auth, the browser asks once (username can be anything)
function canView(req) {
  if (!VIEW_PASSWORD) return true;
  const m = /^Basic (.+)$/.exec(req.headers.authorization || "");
  if (!m) return false;
  const pass = Buffer.from(m[1], "base64").toString().split(":").slice(1).join(":");
  return same(pass, VIEW_PASSWORD);
}

// edit sessions: signing in with the edit password sets an HttpOnly cookie.
// Only a hash of each token is kept, in sessions.json, so sign-ins survive a restart;
// changing TROUE_WAGWOORD signs everyone out.
const pwStamp = sha("troue:" + PASSWORD).toString("hex");
let sessions = {}; // sha256(token) -> expiry (ms)
try {
  const s = JSON.parse(fs.readFileSync(SESSIONS, "utf8"));
  if (s.pw === pwStamp) sessions = s.tokens || {};
} catch {}
function saveSessions() {
  const now = Date.now();
  for (const [h, exp] of Object.entries(sessions)) if (exp < now) delete sessions[h];
  fs.writeFileSync(SESSIONS, JSON.stringify({ pw: pwStamp, tokens: sessions }));
}
const tokenOf = (req) => /(?:^|;\s*)troue_sessie=([a-f0-9]{64})/.exec(req.headers.cookie || "")?.[1];
function isEditor(req) {
  const t = tokenOf(req);
  const exp = t && sessions[sha(t).toString("hex")];
  return !!exp && exp > Date.now();
}
function cookie(req, value, maxAge) {
  const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  return `troue_sessie=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}
function tooManyFailures(ip) {
  const f = failures.get(ip);
  if (!f) return false;
  if (Date.now() - f.since > 15 * 60 * 1000) {
    failures.delete(ip);
    return false;
  }
  return f.count >= 10;
}
function noteFailure(ip) {
  const f = failures.get(ip) || { count: 0, since: Date.now() };
  f.count++;
  failures.set(ip, f);
}

/* ---------------- bank details page (/bank) ---------------- */
// For guests who want to give a gift: opened from a printed QR code, so it skips the view password.
// The details come from the environment (.env or the host's settings), never from the repo.
// Without TROUE_BANK_REKENING the page answers 404.
const BANK = {
  bank: process.env.TROUE_BANK,
  holder: process.env.TROUE_BANK_HOUER,
  account: process.env.TROUE_BANK_REKENING,
  type: process.env.TROUE_BANK_TIPE,
  branch: process.env.TROUE_BANK_TAKKODE,
  reference: process.env.TROUE_BANK_VERWYSING || "Jou naam en van",
};
const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const bankPage = BANK.account
  ? fs.readFileSync(path.join(DIR, "templates", "bank.html"), "utf8").replace(/\{\{(\w+)\}\}/g, (_, k) => escapeHtml(BANK[k]))
  : null;
/* ---------------- guest photo uploads (/oplaai) ---------------- */
// Guests' phones upload photos and videos straight into a "Troue foto's" folder in the couple's Google Drive.
// The files never pass through this server: for each one it asks Drive for a resumable upload URL, sending
// the page's Origin so Drive lets that browser use it, and hands the URL back (POST /api/oplaai).
// Google access is the drive.file scope: only files and folders this app created itself.
// Set up once with scripts/google-login.js; without all three TROUE_GOOGLE_* settings /oplaai answers 404.
const GOOGLE = {
  id: process.env.TROUE_GOOGLE_CLIENT_ID,
  secret: process.env.TROUE_GOOGLE_CLIENT_SECRET,
  refresh: process.env.TROUE_GOOGLE_REFRESH_TOKEN,
};
const UPLOADS_ON = !!(GOOGLE.id && GOOGLE.secret && GOOGLE.refresh);
const UPLOAD_FOLDER = "Troue foto's";
const MAX_UPLOAD = 2 * 1024 ** 3; // 2 GB per file
const KEEP_FREE = 1024 ** 3; // the Drive is shared with Gmail: refuse uploads that would leave less than 1 GB
const UPLOADS_PER_HOUR = 600; // per IP; generous because everyone on the venue's wifi may share one IP
const MEDIA_TYPE = /^(image|video)\//;
const MEDIA_EXT = /\.(jpe?g|png|gif|webp|heic|heif|avif|dng|mp4|mov|m4v|3gp|webm|mkv|avi)$/i;

let googleAccess = null; // { token, exp }
let googleAccessP = null; // refresh in flight, shared by concurrent requests
function googleToken() {
  if (googleAccess && googleAccess.exp > Date.now() + 60_000) return Promise.resolve(googleAccess.token);
  googleAccessP ||= (async () => {
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: GOOGLE.id, client_secret: GOOGLE.secret, refresh_token: GOOGLE.refresh, grant_type: "refresh_token" }),
    });
    const t = await r.json();
    // invalid_grant: the sign-in was revoked or expired; run scripts/google-login.js again
    if (!r.ok || !t.access_token) throw new Error(`Google sign-in: ${t.error || r.status}`);
    googleAccess = { token: t.access_token, exp: Date.now() + t.expires_in * 1000 };
    return t.access_token;
  })().finally(() => (googleAccessP = null));
  return googleAccessP;
}
async function drive(url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { Authorization: `Bearer ${await googleToken()}`, ...opts.headers } });
  if (!r.ok) throw new Error(`Google Drive ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r;
}

// the upload folder: found by name (drive.file only sees the app's own files) or created; looked up once
let folderP = null;
function uploadFolder() {
  folderP ||= (async () => {
    const q = encodeURIComponent(`name = "${UPLOAD_FOLDER}" and mimeType = "application/vnd.google-apps.folder" and trashed = false`);
    const found = await (await drive(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&orderBy=createdTime`)).json();
    if (found.files.length) return found.files[0].id;
    const made = await drive("https://www.googleapis.com/drive/v3/files?fields=id", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: UPLOAD_FOLDER, mimeType: "application/vnd.google-apps.folder" }),
    });
    return (await made.json()).id;
  })().catch((e) => {
    folderP = null; // try again on the next upload
    throw e;
  });
  return folderP;
}

// free space in the Drive, asked at most once a minute; space handed out since then counts as used
let space = { free: 0, at: 0, promised: 0 };
async function freeSpace() {
  if (Date.now() - space.at > 60_000) {
    const { storageQuota: q } = await (await drive("https://www.googleapis.com/drive/v3/about?fields=storageQuota")).json();
    space = { free: q.limit ? Number(q.limit) - Number(q.usage) : Infinity, at: Date.now(), promised: 0 };
  }
  return space.free - space.promised;
}

const uploadsByIp = new Map(); // ip -> { count, since }
function uploadAllowed(ip) {
  const now = Date.now();
  for (const [k, v] of uploadsByIp) if (now - v.since > 3600_000) uploadsByIp.delete(k);
  const u = uploadsByIp.get(ip) || { count: 0, since: now };
  if (u.count >= UPLOADS_PER_HOUR) return false;
  u.count++;
  uploadsByIp.set(ip, u);
  return true;
}

// a name safe for Drive: no control characters or slashes, trimmed
const plainName = (v, max) => str(v, max * 2).replace(/[\u0000-\u001f\u007f/\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

async function startUpload(req, res, ip) {
  // only the upload page on this same site may ask (browsers always send Origin on a POST)
  const proto = req.headers["x-forwarded-proto"]?.split(",")[0].trim() || "http";
  const origin = req.headers.origin;
  if (!origin || origin !== `${proto}://${req.headers.host}`) return send(res, 403, { error: "nie toegelaat nie" });
  if (!(req.headers["content-type"] || "").startsWith("application/json")) return send(res, 415, { error: "JSON verwag" });
  let b;
  try {
    b = JSON.parse(await readBody(req));
  } catch {
    return send(res, 400, { error: "kon nie verwerk nie" });
  }
  const name = plainName(b?.name, 150) || "lêer";
  const guest = plainName(b?.guest, 60);
  const type = MEDIA_TYPE.test(b?.type) ? str(b.type, 100) : "";
  const size = b?.size;
  if (!type && !MEDIA_EXT.test(name)) return send(res, 415, { error: "Net foto's en video's, asseblief." });
  if (!Number.isSafeInteger(size) || size < 1) return send(res, 400, { error: "leë lêer" });
  if (size > MAX_UPLOAD) return send(res, 413, { error: "Te groot: maksimum 2 GB per lêer." });
  if (!uploadAllowed(ip)) return send(res, 429, { error: "Te veel oplaaie. Probeer oor 'n uur weer." });

  try {
    if ((await freeSpace()) - size < KEEP_FREE) {
      console.warn(`Oplaai geweier: Google Drive is amper vol (${name}, ${size} grepe)`);
      return send(res, 507, { error: "Ons foto-vouer is ongelukkig vol. Stuur dit asseblief direk vir ons." });
    }
    const folder = await uploadFolder();
    const r = await drive("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id", {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Length": String(size),
        ...(type && { "X-Upload-Content-Type": type }),
        Origin: origin,
      },
      body: JSON.stringify({
        name: guest ? `${guest} - ${name}` : name,
        parents: [folder],
        description: `Opgelaai deur ${guest || "'n gas"} op die troue-webwerf, ${new Date().toISOString()}`,
      }),
    });
    const url = r.headers.get("location");
    if (!url) throw new Error("Google Drive gave no upload URL");
    space.promised += size;
    return send(res, 200, { url });
  } catch (e) {
    console.error(`Kon nie oplaai begin nie: ${e.message}`);
    return send(res, 502, { error: "Kon nie nou oplaai nie. Probeer asseblief weer." });
  }
}

// public pages that skip the view password: path -> html (null answers 404).
// /privaatheid is the privacy policy, also the one linked from the Google sign-in app.
const PUBLIC_PAGES = {
  "/bank": { html: bankPage, robots: "noindex, nofollow" },
  "/privaatheid": { html: fs.readFileSync(path.join(DIR, "templates", "privaatheid.html"), "utf8") },
  "/oplaai": { html: UPLOADS_ON ? fs.readFileSync(path.join(DIR, "templates", "oplaai.html"), "utf8") : null, robots: "noindex, nofollow" },
};

/* ---------------- http ---------------- */
function send(res, status, body, type = "application/json; charset=utf-8", extra = {}) {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", ...extra });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const ip = req.headers["x-forwarded-for"]?.split(",")[0].trim() || req.socket.remoteAddress;
  if (tooManyFailures(ip)) return send(res, 429, "Te veel verkeerde wagwoorde. Probeer oor 15 minute weer.", "text/plain; charset=utf-8");
  const pagePath = req.url.split("?")[0].replace(/(.)\/$/, "$1"); // "/bank/" counts as "/bank"
  const page = req.method === "GET" && Object.hasOwn(PUBLIC_PAGES, pagePath) && PUBLIC_PAGES[pagePath];
  if (page) {
    if (!page.html) return send(res, 404, "Nie gevind nie.", "text/plain; charset=utf-8");
    return send(res, 200, page.html, TYPES[".html"], page.robots ? { "X-Robots-Tag": page.robots } : {});
  }
  // the upload page's one API call: public like the page itself
  if (req.method === "POST" && pagePath === "/api/oplaai") {
    if (!UPLOADS_ON) return send(res, 404, { error: "nie beskikbaar nie" });
    return startUpload(req, res, ip).catch((e) => send(res, e.message === "too large" ? 413 : 400, { error: "kon nie verwerk nie" }));
  }
  if (!canView(req)) {
    if (req.headers.authorization) noteFailure(ip);
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Troue Beplanning", charset="UTF-8"', "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Wagwoord nodig.");
  }

  const url = new URL(req.url, "http://x");
  const json = () => (req.headers["content-type"] || "").startsWith("application/json");
  try {
    if (req.method === "GET" && url.pathname === "/api/session") return send(res, 200, { editor: isEditor(req) });
    if (req.method === "POST" && url.pathname === "/api/login") {
      if (!json()) return send(res, 415, { error: "JSON verwag" });
      const { password } = JSON.parse(await readBody(req));
      if (typeof password !== "string" || !same(password, PASSWORD)) {
        noteFailure(ip);
        return send(res, 401, { error: "verkeerde wagwoord" });
      }
      if (!collection) return send(res, 503, { error: "net-lees: geen verbinding met MongoDB nie" });
      failures.delete(ip);
      const token = crypto.randomBytes(32).toString("hex");
      sessions[sha(token).toString("hex")] = Date.now() + SESSION_DAYS * 864e5;
      saveSessions();
      return send(res, 200, { editor: true }, undefined, { "Set-Cookie": cookie(req, token, SESSION_DAYS * 86400) });
    }
    if (req.method === "POST" && url.pathname === "/api/logout") {
      const t = tokenOf(req);
      if (t) delete sessions[sha(t).toString("hex")];
      saveSessions();
      return send(res, 200, { editor: false }, undefined, { "Set-Cookie": cookie(req, "", 0) });
    }
    if (req.method === "GET" && !url.pathname.startsWith("/api/")) {
      // the pages and their css/js/images; nothing outside public/ and only known file types
      const file = path.join(PUBLIC, url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname));
      const type = TYPES[path.extname(file)];
      if (type && file.startsWith(PUBLIC + path.sep) && fs.existsSync(file)) return send(res, 200, fs.readFileSync(file), type);
      return send(res, 404, "Nie gevind nie.", "text/plain; charset=utf-8");
    }
    if (req.method === "GET" && url.pathname === "/api/data") return send(res, 200, snapshot(isEditor(req)));
    if (req.method === "GET" && url.pathname === "/api/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
      res.write(`data: ${snapshot(isEditor(req))}\n\n`);
      clients.set(res, req);
      req.on("close", () => clients.delete(res));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/op") {
      if (!collection) return send(res, 503, { error: "net-lees: geen verbinding met MongoDB nie" });
      if (!json()) return send(res, 415, { error: "JSON verwag" });
      const op = JSON.parse(await readBody(req));
      if (!isEditor(req) && !isOpenOp(op)) return send(res, 401, { error: "teken in om te wysig" });
      if (!apply(op)) return send(res, 400, { error: "ongeldige verandering" });
      state.rev++;
      saveLocal();
      broadcast();
      try {
        await saveRemote();
      } catch (e) {
        // kept in memory and in data.json; the next change that reaches MongoDB carries it along
        console.error(`Kon nie na MongoDB skryf nie: ${e.message}`);
        return send(res, 503, { error: "nie in MongoDB gestoor nie" });
      }
      return send(res, 200, { rev: state.rev });
    }
    send(res, 404, "Nie gevind nie.", "text/plain; charset=utf-8");
  } catch (e) {
    send(res, e.message === "too large" ? 413 : 400, { error: "kon nie verwerk nie" });
  }
});

connect().then(() => server.listen(PORT, HOST, () => {
  console.log(`Troue Beplanning loop op http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}`);
  console.log(`Plaaslike kopie: ${DATA}`);
  console.log(VIEW_PASSWORD ? "Kyk: lees-wagwoord nodig. Wysig: teken in met die wysig-wagwoord." : "Kyk: enigeen met die skakel. Wysig: teken in met die wysig-wagwoord.");
  console.log("Druk Ctrl+C om te stop.");
}));
