// A2A v1.0 quote endpoint for 12 Play Testers (play.kubeai.info/a2a) - Phase 2.
// request_quote is email-backed: a complete inquiry goes through the same Formspree
// form the web form uses, so it lands in the quotes@kubeai.info inbox. Tasks persist
// (Netlify Blobs) so a client can resume by taskId via tasks/get.
// No prices are invented here and no auto-quote exists, ever (standing rule: quote-based,
// no public figure). The quote is prepared by a real person within the 4h target. Every order stays
// pending authorisation until Yacine Zairi authorises it and the client confirms the
// quote. Payment is never taken through this endpoint; no AP2/x402/ACP/UCP.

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

const rpc = (id, result) => ({ jsonrpc: "2.0", id: id === undefined ? null : id, result });
const rpcErr = (id, code, message, data) => ({
  jsonrpc: "2.0", id: id === undefined ? null : id,
  error: data === undefined ? { code, message } : { code, message, data },
});
const A2A_CT = "application/a2a+json";
const reply = (statusCode, body, ct) => ({ statusCode, headers: Object.assign({}, CORS, { "Content-Type": ct || "application/json; charset=utf-8" }), body: JSON.stringify(body, null, 2) });

// ---- persistence ----------------------------------------------------------
let _store; // undefined = not tried, false = unavailable, object = store
const _mem = new Map();
function store() {
  if (_store !== undefined) return _store;
  try {
    const { getStore } = require("@netlify/blobs");
    _store = getStore({ name: "a2a_tasks", consistency: "strong" });
  } catch (e) { _store = false; _storeErr = String(e && e.message || e).slice(0, 200); }
  return _store;
}
let _storeErr;
async function putTask(t) {
  _mem.set(t.id, t);
  const s = store();
  if (s) { try { await s.setJSON(t.id, t); await s.setJSON("mid:" + (t.lastMessageId || "none"), { taskId: t.id }); } catch (e) {} }
  return t;
}
async function loadTask(id) {
  const s = store();
  if (s) { try { const t = await s.get(id, { type: "json" }); if (t) { _mem.set(id, t); return t; } } catch (e) {} }
  return _mem.get(id) || null;
}
async function findByMessageId(mid) {
  if (!mid) return null;
  const s = store();
  let hit = null;
  if (s) { try { hit = await s.get("mid:" + mid, { type: "json" }); } catch (e) {} }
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
        const val = String(v).trim();
        if (val) f[key] = val;
      }
    }
  };
  for (const p of msg.parts || []) {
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

async function sendInquiry(task, fl, subjectTag) {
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
    });
    return r.ok;
  } catch (e) { return false; }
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
    task = { kind: "task", id: "task-" + crypto.randomUUID(), contextId: msg.contextId || crypto.randomUUID(),
      createdAt: ts, history: [], seenFields: {} };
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

  if (!task.inquirySent) {
    task.inquirySent = await sendInquiry(task, merged, "[A2A] Quote request");
    task.inquirySentAt = task.inquirySent ? now() : undefined;
  }

  // Delivery is part of the claim: only say a person will reply once the inquiry is actually
  // in the inbox. The task stays resumable, so resending this message retries delivery.
  if (!task.inquirySent) {
    task.status = { state: "TASK_STATE_FAILED", timestamp: now(), message: agentMsg(
      [{ kind: "text", text: "I could not deliver your quote request (task " + task.id + ") to our " +
        "inbox, so nothing is logged yet. Resend this message to retry, or email " +
        "quotes@kubeai.info with your app details. Payment is never taken through this endpoint." }],
      task.id, task.contextId) };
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
  const stop = async (text) => {
    task.status = { state: "TASK_STATE_INPUT_REQUIRED", timestamp: now(), message: agentMsg(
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
  const delivered = await sendInquiry(task, {
    ...quoteFields,
    email: bookingEmail,
    message: "BOOKING REQUEST (A2A book_cohort) for quote task " + qid + note,
  }, "[A2A] Booking request");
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
        "through this endpoint. Agent Card: " + CARD_URL,
    });
  }
  if (m !== "POST") return reply(405, { error: "method_not_allowed", allowed: ["GET", "OPTIONS", "POST"] });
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
    const out = [];
    for (const req of parsed) { const r = await one(req); if (!(r && r.result && r.result.id === undefined)) out.push(r); }
    return reply(200, out.length ? out : null, A2A_CT);
  }
  const res = await one(parsed);
  return reply(200, res, A2A_CT);
};

// Netlify Functions v2 adapter: the v2 runtime provides the Netlify Blobs context.
exports.default = async (req) => {
  const headers = {};
  req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  const url = new URL(req.url);
  const event = {
    httpMethod: req.method,
    headers,
    body: await req.text(),
    queryStringParameters: Object.fromEntries(url.searchParams),
  };
  let r;
  try { r = await handlerV1(event); }
  catch (e) { r = { statusCode: 500, headers: CORS, body: JSON.stringify({ error: "internal_error" }) }; }
  return new Response(r.body, { status: r.statusCode, headers: r.headers });
};
