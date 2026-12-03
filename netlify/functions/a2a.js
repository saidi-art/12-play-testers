// A2A v1.0 quote endpoint for 12 Play Testers (play.kubeai.info/a2a) - Phase 2.
// request_quote is email-backed: a complete inquiry goes through the same Formspree
// form the web form uses, so it lands in the quotes@kubeai.info inbox. Tasks persist
// (Netlify Blobs) so a client can resume by taskId via tasks/get.
// No prices are invented here and no auto-quote exists, ever (standing rule: quote-based,
// no public figure). The quote is prepared by a real person within the 4h target. Every order stays
// pending authorisation until Yacine Zairi authorises it and the client confirms the
// quote. Payment is never taken through this endpoint; no AP2/x402/ACP/UCP.

const { createHmac } = require("node:crypto");

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS, POST",
  "Access-Control-Allow-Headers": "Accept, Content-Type, A2A-Version, A2A-Extensions",
  "Content-Type": "application/json; charset=utf-8",
};

const CARD_URL = "https://play.kubeai.info/.well-known/agent-card.json";
const FORMSPREE = "https://formspree.io/f/xqppdyqb";
const CATEGORIES = ["Productivity", "Games", "Education", "Health and fitness",
  "Finance", "Social and communication", "Tools and utilities", "Lifestyle", "Other"];
const CONTACT_VIA = ["Email", "WhatsApp", "Telegram"];
// Task ids are the only keys in the store that may be served as tasks. The same store also
// holds rate-limit counters (rl:...) and message-index records (mid:...), so anything that
// does not look like a task id must never be fetched.
const TASK_ID = /^task-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const rpc = (id, result) => ({ jsonrpc: "2.0", id: id === undefined ? null : id, result });
const rpcErr = (id, code, message, data) => ({
  jsonrpc: "2.0", id: id === undefined ? null : id,
  error: data === undefined ? { code, message } : { code, message, data },
});
const A2A_CT = "application/a2a+json";
const reply = (statusCode, body, ct) => ({ statusCode, headers: Object.assign({}, CORS, { "Content-Type": ct || "application/json; charset=utf-8" }), body: JSON.stringify(body, null, 2) });

// ---- abuse limits ---------------------------------------------------------
// This endpoint is open to any agent (no key) and every accepted inquiry sends an email
// into the quotes inbox. The limits are generous for a real conversation and tight enough
// that a script cannot flood the inbox, the Formspree quota or the task store.
const MAX_BODY_BYTES = 32 * 1024;
const MAX_FIELD_CHARS = 600;
const MAX_PARTS = 12;
const MAX_HISTORY = 20;
const MAX_BATCH = 10; // JSON-RPC calls per POST (bounds the work and the response)
const RATE = {
  requests: { limit: 150, window: 600 },        // per IP, every POST (poll-tolerant: 15/min)
  tasks: { limit: 20, window: 3600 },           // per IP, new tasks (bounds blob writes)
  inquiries: { limit: 5, window: 3600 },        // per IP, emails actually sent
  globalInquiries: { limit: 40, window: 3600 }, // service-wide, protects the inbox + form quota
};

const _rateMem = new Map();
const windowLeft = (sec) => sec - (Math.floor(Date.now() / 1000) % sec);

// Blobs keys have no TTL, so a fixed-window counter would stay in the store forever (one
// key per client per window). A counter whose window has ended can never be read again,
// so a sweep deletes it: the store stays bounded and no limit changes. Sweeps run at most
// once per 15 minutes per instance, read at most 5 list pages and delete at most 500 keys
// each, and only ever touch the rl:<budget>:<client>:<window> keys this worker writes.
// The mid:<messageId> records are swept under the same schedule and bounds (see sweepMids).
const RATE_SWEEP_MS = 15 * 60 * 1000;
const RATE_SWEEP_PAGES = 5;
const RATE_SWEEP_MAX = 500;
const RATE_SWEEP_CONCURRENCY = 20; // deletes in flight at once
const MID_SWEEP_AGE_SEC = 30 * 24 * 3600; // dedupe window for a repeated messageId
const MID_SWEEP_PAGES = 5;
const MID_SWEEP_MAX = 200; // records looked at (one read each) per sweep
const MID_SWEEP_CONCURRENCY = 20;
let _lastRateSweep = 0;
let _budgetErrLogged = false;

// Window length for a counter, from its budget name (the key does not say which budget
// wrote it). A name this worker never writes is not swept.
function counterWindow(name) {
  if (name.startsWith("request:")) return RATE.requests.window;
  if (name.startsWith("task:")) return RATE.tasks.window;
  if (name.startsWith("inquiry:")) return Math.max(RATE.inquiries.window, RATE.globalInquiries.window);
  return 0;
}

function counterExpired(key, nowSec) {
  const cut = key.lastIndexOf(":");
  if (cut <= 3) return false;
  const windowSec = counterWindow(key.slice(3, cut));
  const idx = Number(key.slice(cut + 1));
  return windowSec > 0 && Number.isInteger(idx) && (idx + 1) * windowSec <= nowSec;
}

// Exported for the offline tests: @netlify/blobs is not installed there.
async function sweepRates(s) {
  const nowSec = Math.floor(Date.now() / 1000);
  const stale = [];
  let page = 0;
  // Pages are pulled one at a time and the sweep stops after RATE_SWEEP_PAGES, so one
  // request cannot walk a huge backlog. Each sweep restarts at the first page, and the
  // keys it deletes leave the store, so later sweeps reach further back.
  for await (const result of s.list({ prefix: "rl:", paginate: true })) {
    page += 1;
    for (const b of result.blobs) {
      if (stale.length >= RATE_SWEEP_MAX) break;
      if (!counterExpired(String(b.key || ""), nowSec)) continue;
      stale.push(b.key);
    }
    if (stale.length >= RATE_SWEEP_MAX || page >= RATE_SWEEP_PAGES) break;
  }
  // Deletes go out in small concurrent batches: a full sweep is a handful of round trips
  // instead of 500 serial ones. The sweep normally runs after the response, so neither
  // the listing nor the deletes are on the request path.
  for (let i = 0; i < stale.length; i += RATE_SWEEP_CONCURRENCY) {
    await Promise.all(stale.slice(i, i + RATE_SWEEP_CONCURRENCY).map(async (key) => {
      try { await s.delete(key); } catch (e) { /* retried on the next sweep */ }
    }));
  }
  return stale.length;
}

// Message-index records (mid:<messageId>) only answer "was this message already accepted".
// They have no TTL either, so a record older than MID_SWEEP_AGE_SEC is past any useful
// dedupe: it is deleted. Records written before this deploy carry no timestamp and are
// treated as expired, so the old backlog is cleared too; a resend older than the window
// is no longer deduped and may open a new task.
function midExpired(value, nowMs) {
  return !value || typeof value !== "object" || !Number.isFinite(value.at) ||
    nowMs - value.at >= MID_SWEEP_AGE_SEC * 1000;
}

async function sweepMids(s) {
  const nowMs = Date.now();
  const keys = [];
  let page = 0;
  // Same bounds as the rate sweep: a bounded number of pages and of records looked at,
  // so a huge backlog is cleared over several sweeps, not inside one request.
  for await (const result of s.list({ prefix: "mid:", paginate: true })) {
    page += 1;
    for (const b of result.blobs) {
      if (keys.length >= MID_SWEEP_MAX) break;
      keys.push(b.key);
    }
    if (keys.length >= MID_SWEEP_MAX || page >= MID_SWEEP_PAGES) break;
  }
  let stale = 0;
  // Reads and deletes go out in small concurrent batches, never serially.
  for (let i = 0; i < keys.length; i += MID_SWEEP_CONCURRENCY) {
    await Promise.all(keys.slice(i, i + MID_SWEEP_CONCURRENCY).map(async (key) => {
      let value;
      try { value = await s.get(key, { type: "json" }); } catch (e) { return; }
      if (!midExpired(value, nowMs)) return;
      stale += 1;
      try { await s.delete(key); } catch (e) { /* retried on the next sweep */ }
    }));
  }
  return stale;
}

// ---- legacy address scrub --------------------------------------------------
// Earlier deploys stored the raw client address in task records. Each pass rewrites
// a bounded set of them with the hashed client id. The first key character splits
// the store into 16 buckets, a marker records the next unfinished bucket, and a
// finished bucket is never listed again, so a small store clears in one pass and
// a large one stops rescanning the same pages on every sweep.
const IP_SCRUB_PAGES = 5;
const IP_SCRUB_CONCURRENCY = 20;
const IP_SCRUB_MARKER = "meta:ip-scrub-v1";
const IP_SCRUB_BUCKETS = "0123456789abcdef".split("");
const HASHED_CLIENT = /^[0-9a-f]{32}$/;

// Only the address field changes, and the write is conditional on the ETag that
// was read: a task updated concurrently between the read and the write loses the
// write and is left alone, instead of being overwritten with the older copy.
async function rewriteLegacyIps(s, keys, tally) {
  for (let i = 0; i < keys.length; i += IP_SCRUB_CONCURRENCY) {
    await Promise.all(keys.slice(i, i + IP_SCRUB_CONCURRENCY).map(async (key) => {
      let found;
      try { found = await s.getWithMetadata(key, { type: "json" }); }
      catch (e) { tally.failed += 1; logBlobsError("legacy task read", { task_id: key }, e); return; }
      if (!found || !found.data || typeof found.data !== "object") return;
      if (typeof found.etag !== "string") { tally.failed += 1; return; }
      const task = found.data;
      if (typeof task.clientIp !== "string" || HASHED_CLIENT.test(task.clientIp)) return;
      task.clientIp = hashIp(task.clientIp);
      try {
        const write = await s.setJSON(key, task, { onlyIfMatch: found.etag });
        if (!write || write.modified === false) { tally.conflicted += 1; return; }
        tally.scrubbed += 1;
      } catch (e) { tally.failed += 1; logBlobsError("legacy task rewrite", { task_id: key }, e); }
    }));
  }
}

async function scrubLegacyIps(s) {
  let marker = null;
  try { marker = await s.get(IP_SCRUB_MARKER, { type: "json" }); }
  catch (e) { /* an unreadable marker just means the scan runs again */ }
  if (marker && marker.done)
    return { scanned: 0, scrubbed: 0, conflicted: 0, complete: true };

  let idx = IP_SCRUB_BUCKETS.indexOf(String((marker && marker.next) || ""));
  if (idx < 0) idx = 0;

  const tally = { scanned: 0, scrubbed: 0, conflicted: 0, failed: 0 };
  let pages = 0;
  let stopped = false;
  while (idx < IP_SCRUB_BUCKETS.length && !stopped) {
    if (pages >= IP_SCRUB_PAGES) break; // the budget is spent: later sweeps go on
    const bucket = IP_SCRUB_BUCKETS[idx];
    let bucketDone = true;
    for await (const result of s.list({ prefix: "task-" + bucket, paginate: true })) {
      const keys = [];
      for (const b of result.blobs) {
        const key = String(b.key || "");
        if (TASK_ID.test(key)) keys.push(key);
      }
      // A page of records is the real work and counts against the budget; an empty
      // bucket costs nothing, so an empty slice of the store is walked through.
      if (keys.length) {
        if (pages >= IP_SCRUB_PAGES) { bucketDone = false; break; }
        pages += 1;
      }
      tally.scanned += keys.length;
      await rewriteLegacyIps(s, keys, tally);
      if (tally.failed > 0) { bucketDone = false; break; }
    }
    if (!bucketDone) { stopped = true; break; }
    idx += 1;
  }

  // The marker is only set to done after every bucket was finished and nothing was
  // lost to a read or write error; otherwise the next sweep resumes at `next`.
  const complete = !stopped && tally.failed === 0 && idx >= IP_SCRUB_BUCKETS.length;
  const nextBucket = IP_SCRUB_BUCKETS[Math.min(idx, IP_SCRUB_BUCKETS.length - 1)];
  try {
    await s.setJSON(IP_SCRUB_MARKER,
      complete ? { done: true, at: Date.now() } : { next: nextBucket, at: Date.now() });
  } catch (e) { logBlobsError("legacy scrub marker write", {}, e); }
  if (tally.conflicted)
    console.log("a2a legacy scrub skipped " + tally.conflicted + " concurrently updated task record(s)");
  return { scanned: tally.scanned, scrubbed: tally.scrubbed, conflicted: tally.conflicted, complete };
}

// One schedule for all the background work: rate-limit counters, message-index
// records, then the legacy address scrub. The counts are logged so the function log
// shows whether pruning and the scrub are still working.
async function sweepAll(s) {
  const started = Date.now();
  let rateCounters = 0;
  let mids = 0;
  let legacyIps = 0;
  try { rateCounters = await sweepRates(s); } catch (e) { /* best effort: limits still apply */ }
  try { mids = await sweepMids(s); } catch (e) { /* best effort: dedupe still works */ }
  try { legacyIps = (await scrubLegacyIps(s)).scrubbed; } catch (e) { /* best effort: retried next sweep */ }
  console.log("a2a sweep " + JSON.stringify({
    rate_counters: rateCounters, message_index_records: mids,
    legacy_ip_records: legacyIps,
    duration_ms: Date.now() - started,
  }));
  return { rateCounters, mids, legacyIps };
}

// The v2 runtime keeps the instance alive for context.waitUntil, so the sweep can run
// after the response instead of inside a request (billing/logs follow it until it
// settles, so it stays bounded by RATE_SWEEP_PAGES/MAX and MID_SWEEP_PAGES/MAX).
let _waitUntil = null;
function background(p) {
  p.catch(() => {});
  try { if (_waitUntil) _waitUntil(p); } catch (e) { /* no context: finish inline */ }
  return p;
}

// Approximate fixed-window counter: Blobs when available (shared across instances),
// per-instance memory otherwise. Read-modify-write is not atomic, which is fine for a
// soft abuse limit; it is not used for anything a client could gain from racing.
async function takeBudget(name, limit, windowSec) {
  const key = "rl:" + name + ":" + Math.floor(Date.now() / 1000 / windowSec);
  const s = store();
  if (s) {
    try {
      if (Date.now() - _lastRateSweep >= RATE_SWEEP_MS) {
        _lastRateSweep = Date.now();
        background(sweepAll(s)); // off the request path; limits apply regardless
      }
      const cur = (await s.get(key, { type: "json" })) || { count: 0 };
      if (cur.count >= limit) return { ok: false, retryAfter: windowLeft(windowSec) };
      await s.setJSON(key, { count: cur.count + 1 });
      return { ok: true, retryAfter: 0 };
    } catch (e) {
      // The shared counter is unavailable, so this instance counts alone (the limit is
      // still enforced, just not shared). Logged once so the fallback stays visible.
      if (!_budgetErrLogged) {
        _budgetErrLogged = true;
        logBlobsError("rate-limit counter", { budget: name }, e);
      }
    }
  }
  const nowMs = Date.now();
  const mem = _rateMem.get(key);
  if (mem && mem.expires > nowMs) {
    if (mem.count >= limit) return { ok: false, retryAfter: windowLeft(windowSec) };
    mem.count += 1;
    return { ok: true, retryAfter: 0 };
  }
  if (_rateMem.size > 500) {
    for (const [k, v] of _rateMem) if (v.expires <= nowMs) _rateMem.delete(k);
  }
  _rateMem.set(key, { count: 1, expires: nowMs + windowSec * 1000 });
  return { ok: true, retryAfter: 0 };
}

// ---- client identity -------------------------------------------------------
// Rate-limit keys and logs only need a stable per-client id, not the address
// itself: the IP is hashed (HMAC-SHA256) so the Blobs store and the logs never
// hold a raw visitor address. Set A2A_IP_SALT so a known address cannot be
// confirmed by recomputing the hash; without it a fixed fallback salt keeps the
// hash stable across instances, which the per-IP budgets depend on.
const IP_HASH_CHARS = 32; // 128 bits of HMAC-SHA256, enough for a rate-limit key
const IP_SALT_FALLBACK = "a2a-ip-v1";
let _ipSalt;
let _ipSaltWarned = false;
function ipSalt() {
  if (_ipSalt !== undefined) return _ipSalt;
  const fromEnv = String(process.env.A2A_IP_SALT || "").trim();
  // The fallback salt is published with the code, so a known address can be
  // confirmed against a hash by recomputing it. Warn once per instance instead of
  // failing closed: the budgets and task resume must keep working without the secret.
  if (!fromEnv && !_ipSaltWarned) {
    _ipSaltWarned = true;
    console.warn("a2a A2A_IP_SALT is not set: client ids use the public fallback salt " +
      "and can be recomputed from a known address. Set A2A_IP_SALT in the site environment.");
  }
  _ipSalt = fromEnv || IP_SALT_FALLBACK;
  return _ipSalt;
}
function hashIp(raw) {
  return createHmac("sha256", ipSalt()).update(String(raw)).digest("hex").slice(0, IP_HASH_CHARS);
}
function clientIp(event) {
  const h = (event && event.headers) || {};
  const raw = String(h["x-nf-client-connection-ip"] || h["x-forwarded-for"] || "")
    .split(",")[0].trim();
  return hashIp(raw || "unknown");
}

// A denial is logged with the budget and client that caused it, so a real client being
// blocked can be traced from the function log (the daily check alerts on the 429 itself).
function logRateLimit(budget, ip, limit, windowSec, retryAfter, extra) {
  console.warn("a2a rate limit " + JSON.stringify({
    budget, ip, limit, window_seconds: windowSec, retry_after_seconds: retryAfter, ...(extra || {}),
  }));
}

// ---- persistence ----------------------------------------------------------
// A store failure used to be swallowed, so a task that never reached the store looked
// saved and could not be resumed from another instance. The log names the operation.
function logBlobsError(what, fields, e) {
  console.error("a2a blobs " + what + " failed " + JSON.stringify({
    ...fields, error: String((e && e.message) || e).slice(0, 200),
  }));
}

let _store; // undefined = not tried, false = unavailable, object = store
const _mem = new Map();
function store() {
  if (_store !== undefined) return _store;
  try {
    const { getStore } = require("@netlify/blobs");
    _store = getStore({ name: "a2a_tasks", consistency: "strong" });
  } catch (e) {
    _store = false;
    _storeErr = String((e && e.message) || e).slice(0, 200);
    // Without the store, tasks live only in this instance's memory, so the fallback
    // is logged instead of failing silently.
    console.warn("a2a blobs unavailable, tasks stay in per-instance memory: " + _storeErr);
  }
  return _store;
}
let _storeErr;
async function putTask(t) {
  // Keep the stored task bounded: repeated sends must not grow a blob without limit.
  if (Array.isArray(t.history) && t.history.length > MAX_HISTORY) t.history = t.history.slice(-MAX_HISTORY);
  _mem.set(t.id, t);
  const s = store();
  if (s) {
    try { await s.setJSON(t.id, t); }
    catch (e) { logBlobsError("task write", { task_id: t.id }, e); }
    try {
      await s.setJSON("mid:" + (t.lastMessageId || "none"), { taskId: t.id, at: Date.now() });
    } catch (e) {
      logBlobsError("message index write", { task_id: t.id, message_id: t.lastMessageId || null }, e);
    }
  }
  return t;
}
async function loadTask(id) {
  if (typeof id !== "string" || !TASK_ID.test(id)) return null;
  const s = store();
  if (s) {
    try {
      const t = await s.get(id, { type: "json" });
      if (t) { _mem.set(id, t); return t; }
    } catch (e) { logBlobsError("task read", { task_id: id }, e); }
  }
  return _mem.get(id) || null;
}
async function findByMessageId(mid) {
  if (!mid) return null;
  const s = store();
  let hit = null;
  if (s) {
    try { hit = await s.get("mid:" + mid, { type: "json" }); }
    catch (e) { logBlobsError("message index read", { message_id: mid }, e); }
  }
  if (hit && hit.taskId) return loadTask(hit.taskId);
  return null;
}

// ---- helpers --------------------------------------------------------------
const now = () => new Date().toISOString();
const agentMsg = (parts, taskId, contextId) => ({
  kind: "message", messageId: crypto.randomUUID(), role: "ROLE_AGENT",
  parts, taskId, contextId, timestamp: now(),
});

function extractFields(msg) {
  const f = {};
  const scan = (o) => {
    if (!o || typeof o !== "object") return;
    for (const [k, v] of Object.entries(o)) {
      const key = k.toLowerCase().replace(/[^a-z_]/g, "_");
      if (typeof v === "string" || typeof v === "number") {
        const val = String(v).trim().slice(0, MAX_FIELD_CHARS);
        if (val) f[key] = val;
      }
    }
  };
  for (const p of (msg.parts || []).slice(0, MAX_PARTS)) {
    if (p.kind === "data" && p.data) scan(p.data);
    else if (p.kind === "text" && typeof p.text === "string") {
      const t = p.text.trim();
      if (t.startsWith("{")) { try { scan(JSON.parse(t)); } catch (e) {} }
      const re = /^\s*([A-Za-z_ ]{3,20})\s*[:=]\s*(.+)$/gm; let m;
      while ((m = re.exec(t))) {
        const key = m[1].toLowerCase().trim().replace(/\s+/g, "_").replace(/[^a-z_]/g, "_");
        const val = m[2].trim();
        if (val && !f[key]) f[key] = val;
      }
      if (!f.message && t.length > 12) f.message = f.message || t.slice(0, 500);
    }
  }
  // label aliases from the public intake field list
  const alias = (out, key) => { for (const k of key) if (f[k] !== undefined) { out = f[k]; break; } return out; };
  const pick = (...keys) => { for (const k of keys) if (f[k] !== undefined) return f[k]; return undefined; };
  return {
    app_name: pick("app_name", "app", "appname"),
    category: pick("category"),
    console: pick("console", "console_account"),
    profile: pick("profile", "developer_profile"),
    email: pick("email", "e_mail"),
    contact_via: pick("contact_via", "contact", "preferred_contact"),
    handle: pick("handle", "username"),
    message: pick("message", "notes", "details"),
  };
}

function missingFields(fl) {
  const missing = [];
  if (!fl.app_name) missing.push("app_name");
  if (!fl.category) missing.push("category (one of: " + CATEGORIES.join(", ") + ")");
  if (!fl.console) missing.push("console ('Console account registered' or 'Needs setup guidance')");
  if (!fl.profile) missing.push("profile ('Solo creator' or 'Multiple apps or studio')");
  if (!fl.email) missing.push("email");
  else if (fl.contact_via && !/email/i.test(fl.contact_via) && !fl.handle) missing.push("handle (your " + fl.contact_via + " contact, since contact_via is not Email)");
  return missing;
}

// A hung Formspree request would hold the function until Netlify kills it (10s default),
// so delivery is bounded below that: the task then reports the honest "nothing is logged
// yet" failure and resending retries it. Offline tests shorten this budget.
const FORMSPREE_TIMEOUT_MS = 8 * 1000;
let _formspreeTimeoutMs = FORMSPREE_TIMEOUT_MS;

// The only place an email is sent, so every path that notifies the inbox (quote, booking,
// retry) is covered by the same budgets.
async function sendInquiry(task, fl, subjectTag) {
  const ip = task.clientIp || "unknown";
  const perIp = await takeBudget("inquiry:" + ip, RATE.inquiries.limit, RATE.inquiries.window);
  if (!perIp.ok) {
    logRateLimit("inquiry", ip, RATE.inquiries.limit, RATE.inquiries.window, perIp.retryAfter,
      { task_id: task.id, inquiry: subjectTag });
    return { ok: false, throttled: true, retryAfter: perIp.retryAfter };
  }
  const service = await takeBudget("inquiry:global", RATE.globalInquiries.limit, RATE.globalInquiries.window);
  if (!service.ok) {
    logRateLimit("inquiry:global", ip, RATE.globalInquiries.limit, RATE.globalInquiries.window,
      service.retryAfter, { task_id: task.id, inquiry: subjectTag });
    return { ok: false, throttled: true, retryAfter: service.retryAfter };
  }

  const body = {
    _subject: subjectTag + " - " + (fl.app_name || "unnamed app") + " (A2A task " + task.id + ")",
    _gotcha: "",
    app_name: fl.app_name || "", category: fl.category || "", console: fl.console || "",
    profile: fl.profile || "", email: fl.email || "", contact_via: fl.contact_via || "Email",
    handle: fl.handle || "", message: fl.message || "",
    a2a_task_id: task.id, a2a_context_id: task.contextId, a2a_source: subjectTag,
  };
  try {
    const r = await fetch(FORMSPREE, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(_formspreeTimeoutMs),
    });
    return { ok: r.ok, throttled: false, retryAfter: 0 };
  } catch (e) { return { ok: false, throttled: false, retryAfter: 0 }; }
}

// ---- task handling --------------------------------------------------------
async function handleSend(parsed, event) {
  const params = parsed.params || {};
  const msg = params.message;
  if (!msg || !Array.isArray(msg.parts))
    return rpcErr(parsed.id, -32602, "Invalid parameters", { note: "params.message.parts is required" });

  const fl = extractFields(msg);
  const meta = msg.metadata || params.metadata || {};
  const skill = meta.skill_id || meta.skill || (typeof msg.text === "string" && msg.text.includes("book_cohort")) ||
    (JSON.stringify(msg.parts || []).includes("book_cohort") ? "book_cohort" : "request_quote");

  // resume an existing task by taskId
  let task = null;
  if (msg.taskId) {
    task = await loadTask(msg.taskId);
    if (!task) return rpcErr(parsed.id, -32001, "Task not found", { "@type": "TaskNotFoundError" });
  } else if (msg.messageId) {
    const prev = await findByMessageId(msg.messageId); // idempotent re-send
    if (prev) return rpc(parsed.id, prev);
  }

  const ts = now();
  if (!task) {
    // New tasks are the write-heavy path; a client that needs more can resume by taskId.
    const taskIp = clientIp(event);
    const taskBudget = await takeBudget("task:" + taskIp, RATE.tasks.limit, RATE.tasks.window);
    if (!taskBudget.ok) {
      logRateLimit("task", taskIp, RATE.tasks.limit, RATE.tasks.window, taskBudget.retryAfter,
        { message_id: msg.messageId });
      return rpcErr(parsed.id, -32005, "Rate limited", {
        retry_after_seconds: taskBudget.retryAfter,
        note: "Too many new tasks from this client. Resume an existing taskId, or email quotes@kubeai.info.",
      });
    }
    task = { kind: "task", id: "task-" + crypto.randomUUID(), contextId: msg.contextId || crypto.randomUUID(),
      createdAt: ts, history: [], seenFields: {}, clientIp: taskIp };
  }
  task.lastMessageId = msg.messageId || undefined;
  task.updatedAt = ts;
  task.history.push({ kind: "message", messageId: msg.messageId || crypto.randomUUID(),
    role: msg.role || "ROLE_USER", parts: msg.parts, taskId: task.id, contextId: task.contextId, timestamp: ts });

  if (skill === "book_cohort") return bookCohort(task, fl, meta);
  return requestQuote(task, fl, msg);
}

async function requestQuote(task, fl, msg) {
  // merge resumed fields
  for (const [k, v] of Object.entries(fl)) if (v !== undefined) task.seenFields[k] = v;
  const merged = { ...task.seenFields };
  const missing = missingFields(merged);

  if (missing.length) {
    task.status = { state: "TASK_STATE_INPUT_REQUIRED", timestamp: now(), message: agentMsg(
      [{ kind: "text", text: "To prepare your flat-rate, no-obligation quote I need a few details. Please reply with: " +
        missing.map((m) => "- " + m).join("; ") +
        ". The full intake field list is at https://play.kubeai.info/availability.json; intake lands in the same inbox as web submissions (quotes@kubeai.info). " +
        "Nothing is arranged from a quote request: every order stays pending authorisation until " +
        "Yacine Zairi authorises it and you confirm the quote. Payment is never taken through this endpoint." }],
      task.id, task.contextId) };
    await putTask(task);
    return task;
  }

  // normalize + validate category loosely (accept any value, note non-standard ones)
  if (!CATEGORIES.includes(merged.category)) merged.category_note = "non-standard category value";

  let send = { ok: task.inquirySent === true, throttled: false, retryAfter: 0 };
  if (!task.inquirySent) {
    send = await sendInquiry(task, merged, "[A2A] Quote request");
    task.inquirySent = send.ok;
    task.inquirySentAt = send.ok ? now() : undefined;
  }

  // Delivery is part of the claim: only say a person will reply once the inquiry is actually
  // in the inbox. The task stays resumable, so resending this message retries delivery.
  if (!task.inquirySent) {
    const text = send.throttled
      ? "Too many quote requests from this client in the last hour, so nothing was sent (task " +
        task.id + "). Try again in about " + Math.max(1, Math.ceil(send.retryAfter / 60)) +
        " minutes, or email quotes@kubeai.info with your app details. Payment is never taken " +
        "through this endpoint."
      : "I could not deliver your quote request (task " + task.id + ") to our inbox, so nothing " +
        "is logged yet. Resend this message to retry, or email quotes@kubeai.info with your app " +
        "details. Payment is never taken through this endpoint.";
    task.status = { state: "TASK_STATE_FAILED", timestamp: now(), message: agentMsg(
      [{ kind: "text", text }], task.id, task.contextId) };
    await putTask(task);
    return task;
  }

  // No auto-quote, ever: pricing stays quote-based with no public figure (Yacine's standing
  // rule). Every inquiry goes to the 4h human reply; nothing is issued from the endpoint.
  task.status = { state: "TASK_STATE_WORKING", timestamp: now(), message: agentMsg(
    [{ kind: "text", text: "Your quote request is logged (task " + task.id + "). A real person aims to reply with " +
      "your flat-rate, no-obligation quote within 4h (a target, not a guarantee, 24/7). The quote is not binding " +
      "until Yacine Zairi authorises it and you confirm it. Payment is never taken through this endpoint." }],
    task.id, task.contextId) };
  await putTask(task);
  return task;
}

// A booking needs a quote request that actually reached the inbox. The endpoint never
// issues a priced quote artefact (quote-based, no public figure), so "an issued quote"
// means a completed request_quote task whose inquiry was delivered - not an artifact.
// Everything that makes the order binding (authorisation, confirmation, payment) stays
// manual and happens after this task reaches pending authorisation.
async function bookCohort(task, fl, meta) {
  const qid = String((meta && (meta.quote_task_id || meta.quoteTaskId)) || "").trim();
  const stop = async (text, state) => {
    task.status = { state: state || "TASK_STATE_INPUT_REQUIRED", timestamp: now(), message: agentMsg(
      [{ kind: "text", text }], task.id, task.contextId) };
    await putTask(task);
    return task;
  };

  // Idempotent re-send: an order that is already logged is returned as-is, no second email.
  if (task.status && task.status.state === "TASK_STATE_AUTH_REQUIRED" && task.inquirySent) return task;

  if (!qid) return stop(
    "A cohort booking needs a quote request first. Use the request_quote skill, then send " +
    "book_cohort again with metadata.quote_task_id set to that request's task id. The order " +
    "will start in pending authorisation: Yacine Zairi must authorise it and you must confirm " +
    "the quote before testers are engaged or payment is arranged. Payment is never taken " +
    "through this endpoint.");

  const quoteTask = await loadTask(qid);
  if (!quoteTask) return stop(
    "I could not find a quote request with task id " + qid + ". Send book_cohort with the " +
    "task id returned by request_quote, or start a new request_quote first. Payment is never " +
    "taken through this endpoint.");

  const quoteState = quoteTask.status && quoteTask.status.state;
  if (!quoteTask.inquirySent || (quoteState !== "TASK_STATE_WORKING" && quoteState !== "TASK_STATE_AUTH_REQUIRED"))
    return stop(
      "Quote task " + qid + " has not reached our inbox yet (state " + (quoteState || "unknown") +
      "). Finish that request_quote first: reply to it with the missing details until it is " +
      "logged, then send book_cohort with metadata.quote_task_id set to " + qid + ". Nothing " +
      "is booked from an unfinished quote request.");

  // The quote's intake is authoritative: a booking confirms it, it does not rewrite it.
  const quoteFields = quoteTask.seenFields || {};
  const quoteEmail = String(quoteFields.email || "").trim();
  const bookingEmail = String(fl.email || quoteEmail).trim();
  if (quoteEmail && bookingEmail.toLowerCase() !== quoteEmail.toLowerCase())
    return stop(
      "The email on this booking (" + bookingEmail + ") does not match the quote request (" +
      quoteEmail + "). Resend book_cohort from the same address, or start a new request_quote " +
      "for the app you are booking. Nothing is booked until the contact matches the quote.");

  task.seenFields = { ...quoteFields };
  task.relatedTasks = [qid];
  task.quoteTaskId = qid;

  const note = fl.message ? " - client note: " + String(fl.message).slice(0, 500) : "";
  const send = await sendInquiry(task, {
    ...quoteFields,
    email: bookingEmail,
    message: "BOOKING REQUEST (A2A book_cohort) for quote task " + qid + note,
  }, "[A2A] Booking request");
  if (send.throttled)
    return stop(
      "Too many requests from this client in the last hour, so this booking was not sent " +
      "(task " + task.id + "). Try again in about " + Math.max(1, Math.ceil(send.retryAfter / 60)) +
      " minutes, or email quotes@kubeai.info with quote task id " + qid +
      ". Nothing is booked until it reaches us.",
      "TASK_STATE_FAILED");
  const delivered = send.ok;
  task.inquirySent = delivered;
  task.inquirySentAt = delivered ? now() : undefined;

  const delivery = delivered
    ? "It is in the quotes inbox. "
    : "The notification could not be delivered, so email quotes@kubeai.info with task " + task.id +
      " to make sure it is seen. ";
  task.status = { state: "TASK_STATE_AUTH_REQUIRED", timestamp: now(), message: agentMsg(
    [{ kind: "text", text: "Cohort booking request logged (order task " + task.id + ", quote task " +
      qid + "). " + delivery +
      "The order starts in pending authorisation: Yacine Zairi must authorise it and you must " +
      "confirm the quote before testers are engaged or payment is arranged. Payment is never " +
      "taken through this endpoint." }], task.id, task.contextId) };
  await putTask(task);
  return task;
}

// ---- handler --------------------------------------------------------------
const handlerV1 = async (event) => {
  const m = event.httpMethod;
  if (m === "OPTIONS") return { statusCode: 200, headers: CORS, body: "" };

  // A2A-Version: header or query param (spec 3.6). Empty value means 0.3 -> unsupported.
  const vRaw = (event.headers && (event.headers["a2a-version"] || event.headers["A2A-Version"])) ||
    (event.queryStringParameters && event.queryStringParameters["A2A-Version"]);
  // Spec 3.6.2: agents MUST interpret an empty A2A-Version as 0.3. We support 1.0 only,
  // so a missing, empty, or otherwise unsupported value answers VersionNotSupportedError.
  const versionOk = vRaw !== undefined && vRaw !== null && String(vRaw).trim() === "1.0";

  if (m === "GET") {
    return reply(200, {
      endpoint: "https://play.kubeai.info/a2a",
      binding: "JSONRPC",
      protocol_version: "1.0",
      state: "phase_2_live",
      note: "Send Message (skills request_quote, book_cohort): complete requests are logged and a human at " +
        "quotes@kubeai.info is notified. A real person aims to reply with a flat-rate quote by email within 4h " +
        "(a target, not a guarantee, 24/7). This endpoint does not compute or return a price. Get Task (tasks/get) " +
        "resumes by taskId. Streaming and push notifications are not supported. Every order stays pending " +
        "authorisation until Yacine Zairi authorises it and the client confirms the quote. Payment is never taken " +
        "through this endpoint. Abuse limits: " + RATE.requests.limit + " POSTs per IP per 10 minutes, " +
        RATE.tasks.limit + " new tasks per IP per hour, " + RATE.inquiries.limit +
        " inquiries per IP per hour and " + RATE.globalInquiries.limit + " service-wide; over-limit " +
        "calls get HTTP 429 or a JSON-RPC rate-limit error, and no email is sent. Payloads are capped " +
        "at " + MAX_BODY_BYTES + " bytes, and a JSON-RPC batch at " + MAX_BATCH + " calls. Agent Card: " + CARD_URL,
    });
  }
  if (m !== "POST") return reply(405, { error: "method_not_allowed", allowed: ["GET", "OPTIONS", "POST"] });

  // Size first: refuse oversized payloads before parsing or counting them.
  const bodyBytes = Buffer.byteLength(event.body || "", "utf8");
  if (bodyBytes > MAX_BODY_BYTES)
    return reply(413, rpcErr(null, -32600, "Payload too large", { limit_bytes: MAX_BODY_BYTES }));

  // Then the per-IP request budget, so a script cannot hammer the endpoint or the task store.
  const ip = clientIp(event);
  const reqBudget = await takeBudget("request:" + ip, RATE.requests.limit, RATE.requests.window);
  if (!reqBudget.ok) {
    logRateLimit("request", ip, RATE.requests.limit, RATE.requests.window, reqBudget.retryAfter);
    const limited = reply(429, rpcErr(null, -32005, "Rate limited", {
      retry_after_seconds: reqBudget.retryAfter,
      limits: {
        requests_per_ip_per_10min: RATE.requests.limit,
        new_tasks_per_ip_per_hour: RATE.tasks.limit,
        inquiries_per_ip_per_hour: RATE.inquiries.limit,
        inquiries_per_hour: RATE.globalInquiries.limit,
      },
    }), A2A_CT);
    limited.headers["Retry-After"] = String(reqBudget.retryAfter);
    return limited;
  }

  if (!versionOk)
    return reply(400, rpcErr(null, -32009, "Version not supported", {
      "@type": "VersionNotSupportedError", supported: ["1.0"],
      note: "Send the A2A-Version: 1.0 header (or ?A2A-Version=1.0).",
    }), A2A_CT);

  let parsed;
  try { parsed = JSON.parse(event.body || ""); }
  catch (e) { return reply(400, rpcErr(null, -32700, "Invalid JSON payload")); }

  const one = async (req) => {
    if (typeof req !== "object" || req === null || typeof req.method !== "string")
      return rpcErr(req && req.id, -32600, "Request payload validation error");
    const method = req.method;
    if (method === "SendMessage" || method === "message/send") {
      try {
        const r = await handleSend(req, event);
        return (r && r.jsonrpc) ? r : rpc(req.id, r);
      }
      catch (e) { return rpcErr(req.id, -32603, "Internal error"); }
    }
    if (method === "GetTask" || method === "tasks/get") {
      const p = req.params || {};
      const id = p.taskId || p.id;
      if (!id) return rpcErr(req.id, -32602, "Invalid parameters", { note: "params.taskId is required" });
      const t = await loadTask(id);
      if (!t) return rpcErr(req.id, -32001, "Task not found", { "@type": "TaskNotFoundError" });
      return rpc(req.id, t);
    }
    if (/stream|resubscribe/i.test(method))
      return rpcErr(req.id, -32004, "Unsupported operation", {
        "@type": "UnsupportedOperationError", note: "Streaming is not supported by this agent (capabilities.streaming is false).",
      });
    if (/pushnotification/i.test(method))
      return rpcErr(req.id, -32003, "Push notification not supported", {
        "@type": "PushNotificationNotSupportedError", note: "Push notifications are not supported by this agent (capabilities.pushNotifications is false).",
      });
    return rpcErr(req.id, -32601, "Method not found", { "@type": "MethodNotFoundError", supported: ["SendMessage", "message/send", "GetTask", "tasks/get"] });
  };

  if (Array.isArray(parsed)) {
    // A batch is answered in full, so it is capped: one POST cannot turn into an
    // arbitrarily long list of RPC calls or an unbounded array response.
    if (parsed.length > MAX_BATCH)
      return reply(200, rpcErr(null, -32600, "Batch too large", { limit: MAX_BATCH }), A2A_CT);
    const out = [];
    for (const req of parsed) { const r = await one(req); if (!(r && r.result && r.result.id === undefined)) out.push(r); }
    return reply(200, out.length ? out : null, A2A_CT);
  }
  const res = await one(parsed);
  return reply(200, res, A2A_CT);
};

// Read the request body with the cap applied as it arrives. A Content-Length that is
// already too large is refused without reading, and an unannounced oversized body is
// abandoned as soon as it crosses MAX_BODY_BYTES instead of being buffered whole.
async function readBodyBounded(req) {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return { tooLarge: true, text: "" };
  if (!req.body) return { tooLarge: false, text: "" };
  const reader = req.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        try { await reader.cancel(); } catch (e) { /* already limited */ }
        return { tooLarge: true, text: "" };
      }
      chunks.push(Buffer.from(value));
    }
  } catch (e) { return { tooLarge: false, text: "" }; }
  return { tooLarge: false, text: Buffer.concat(chunks).toString("utf8") };
}

// Netlify Functions v2 adapter: the v2 runtime provides the Netlify Blobs context and
// the waitUntil hook the rate-limit sweep runs on, after the response.
exports.default = async (req, context) => {
  if (context && typeof context.waitUntil === "function")
    _waitUntil = (p) => context.waitUntil(p);
  const headers = {};
  req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  const url = new URL(req.url);
  const read = await readBodyBounded(req);
  if (read.tooLarge)
    return new Response(JSON.stringify(rpcErr(null, -32600, "Payload too large",
      { limit_bytes: MAX_BODY_BYTES }), null, 2), {
      status: 413,
      headers: Object.assign({}, CORS, { "Content-Type": A2A_CT }),
    });
  const event = {
    httpMethod: req.method,
    headers,
    body: read.text,
    queryStringParameters: Object.fromEntries(url.searchParams),
  };
  let r;
  try { r = await handlerV1(event); }
  catch (e) { r = { statusCode: 500, headers: CORS, body: JSON.stringify({ error: "internal_error" }) }; }
  return new Response(r.body, { status: r.statusCode, headers: r.headers });
};

exports._sweepRates = sweepRates; // offline tests only
exports._sweepMids = sweepMids;
exports._sweepAll = sweepAll;
exports._scrubLegacyIps = scrubLegacyIps; // offline tests only
exports._takeBudget = takeBudget;
exports._setFormspreeTimeout = (ms) => { _formspreeTimeoutMs = ms; }; // offline tests only
exports._hashIp = hashIp; // offline tests only
