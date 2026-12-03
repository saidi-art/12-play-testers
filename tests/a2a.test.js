// Offline tests for netlify/functions/a2a.js: quote intake, booking, delivery failures
// and abuse limits.
//
// No network and no Netlify account: global fetch is stubbed for Formspree, and with
// @netlify/blobs not installed the handler falls back to its in-memory task and rate-limit
// stores. Each test uses its own client IP so the per-IP budgets do not leak between tests.
// Run with `npm test` (or `node --test tests/*.test.js`).

const { test } = require("node:test");
const assert = require("node:assert/strict");

const sent = [];
let formspreeDown = false;
let formspreeHang = false;
let currentIp = "ip-default";

globalThis.fetch = async (url, opts = {}) => {
  sent.push({ url: String(url), body: opts.body ? JSON.parse(opts.body) : null, hasSignal: !!opts.signal });
  if (String(url).includes("formspree")) {
    // A hung request stays pending until the caller's timeout aborts it.
    if (formspreeHang) {
      return new Promise((resolve, reject) => {
        if (!opts.signal) return resolve(new Response('{"ok":true}', { status: 200 }));
        if (opts.signal.aborted) return reject(opts.signal.reason);
        opts.signal.addEventListener("abort", () => reject(opts.signal.reason), { once: true });
      });
    }
    return formspreeDown
      ? new Response("bad gateway", { status: 502 })
      : new Response('{"ok":true}', { status: 200 });
  }
  return new Response("not found", { status: 404 });
};

const fn = require("../netlify/functions/a2a.js");

let seq = 0;
const useIp = (name) => { currentIp = "ip-" + name; };

async function post(body, version = "1.0") {
  const headers = {
    "content-type": "application/json",
    "x-nf-client-connection-ip": currentIp,
  };
  if (version !== null) headers["a2a-version"] = version;
  const res = await fn.default(new Request("https://play.kubeai.info/a2a", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json(), retryAfter: res.headers.get("retry-after") };
}

function send(parts, extra = {}) {
  seq += 1;
  return {
    jsonrpc: "2.0",
    id: seq,
    method: "message/send",
    params: { message: {
      kind: "message", messageId: `m${seq}`, role: "ROLE_USER",
      contextId: `ctx${seq}`, parts, ...extra,
    } },
  };
}

function ask(over = {}) {
  return send([{ kind: "data", data: {
    app_name: "Pocket Planner",
    category: "Productivity",
    console: "Console account registered",
    profile: "Solo creator",
    email: "dev@example.com",
    ...over,
  } }]);
}

function book(quoteTaskId, over = {}) {
  return send([{ kind: "data", data: { app_name: "Pocket Planner", email: "dev@example.com", ...over } }], {
    metadata: { skill_id: "book_cohort", quote_task_id: quoteTaskId },
  });
}

// A fake store page source: list({ paginate: true }) yields pages of { blobs }.
const pagesOf = (pages, size = 1000) => {
  const out = [];
  for (const keys of pages)
    for (let i = 0; i < keys.length; i += size)
      out.push({ blobs: keys.slice(i, i + size).map((key) => ({ key, etag: "x" })) });
  return { [Symbol.asyncIterator]: async function* () { for (const p of out) yield p; } };
};

const taskText = (task) => task.status.message.parts[0].text;
const formspreeCalls = () => sent.filter((call) => call.url.includes("formspree"));

test("request_quote logs a complete inquiry and reports it as working", async () => {
  useIp("quote");
  const quote = (await post(ask())).body.result;

  assert.equal(quote.status.state, "TASK_STATE_WORKING");
  assert.equal(quote.inquirySent, true);
  assert.equal(formspreeCalls().length, 1, "one inquiry reaches Formspree");
  assert.equal(formspreeCalls()[0].body.app_name, "Pocket Planner");
  assert.match(taskText(quote), /quote request is logged/);
});

test("request_quote asks for missing fields instead of sending", async () => {
  useIp("partial");
  const before = formspreeCalls().length;
  const quote = (await post(ask({ category: undefined, email: undefined }))).body.result;

  assert.equal(quote.status.state, "TASK_STATE_INPUT_REQUIRED");
  assert.match(taskText(quote), /category/);
  assert.match(taskText(quote), /email/);
  assert.equal(formspreeCalls().length, before, "nothing is sent for an incomplete request");
});

test("book_cohort books a delivered quote and links the two tasks", async () => {
  useIp("booking");
  const quote = (await post(ask())).body.result;
  const order = (await post(book(quote.id))).body.result;

  assert.equal(order.status.state, "TASK_STATE_AUTH_REQUIRED");
  assert.deepEqual(order.relatedTasks, [quote.id]);
  assert.equal(order.seenFields.app_name, "Pocket Planner", "the quote's intake carries forward");

  const booking = formspreeCalls().filter((call) => /Booking request/.test(call.body._subject));
  assert.equal(booking.length, 1, "exactly one booking notification");
  assert.equal(booking[0].body.app_name, "Pocket Planner");
  assert.match(booking[0].body.message, new RegExp(quote.id));

  const fetched = await post({ jsonrpc: "2.0", id: 99, method: "tasks/get", params: { taskId: order.id } });
  assert.equal(fetched.body.result.status.state, "TASK_STATE_AUTH_REQUIRED");
});

test("booking an already-logged order again sends no second email", async () => {
  useIp("resend");
  const quote = (await post(ask())).body.result;
  const order = (await post(book(quote.id))).body.result;
  const before = sent.length;

  const again = await post(send([{ kind: "text", text: "please resend" }], {
    taskId: order.id,
    metadata: { skill_id: "book_cohort", quote_task_id: quote.id },
  }));

  assert.equal(again.body.result.status.state, "TASK_STATE_AUTH_REQUIRED");
  assert.equal(sent.length, before, "resending does not email again");
});

test("book_cohort rejects a missing quote id", async () => {
  useIp("noquote");
  const order = (await post(send([{ kind: "text", text: "book me" }], {
    metadata: { skill_id: "book_cohort" },
  }))).body.result;

  assert.equal(order.status.state, "TASK_STATE_INPUT_REQUIRED");
  assert.match(taskText(order), /needs a quote request first/);
});

test("book_cohort rejects an unknown quote id", async () => {
  useIp("unknown");
  const order = (await post(book("task-does-not-exist"))).body.result;

  assert.equal(order.status.state, "TASK_STATE_INPUT_REQUIRED");
  assert.match(taskText(order), /could not find a quote request/);
});

test("book_cohort rejects an unfinished quote", async () => {
  useIp("unfinished");
  const partial = (await post(ask({ category: undefined }))).body.result;
  assert.equal(partial.status.state, "TASK_STATE_INPUT_REQUIRED");

  const order = (await post(book(partial.id))).body.result;
  assert.equal(order.status.state, "TASK_STATE_INPUT_REQUIRED");
  assert.match(taskText(order), /has not reached our inbox/);
});

test("book_cohort rejects a contact that differs from the quote", async () => {
  useIp("mismatch");
  const quote = (await post(ask())).body.result;
  const order = (await post(book(quote.id, { email: "someone-else@example.com" }))).body.result;

  assert.equal(order.status.state, "TASK_STATE_INPUT_REQUIRED");
  assert.match(taskText(order), /does not match the quote request/);
});

test("a failed quote delivery is reported honestly and stays retryable", async () => {
  useIp("delivery");
  formspreeDown = true;
  try {
    const failed = (await post(ask())).body.result;

    assert.equal(failed.status.state, "TASK_STATE_FAILED", "not WORKING");
    assert.equal(failed.inquirySent, false);
    assert.match(taskText(failed), /nothing is logged yet/);
    assert.match(taskText(failed), /quotes@kubeai\.info/);
    assert.doesNotMatch(taskText(failed), /a real person aims|within 4h/i,
      "no reply promise when delivery failed");

    const blocked = (await post(book(failed.id))).body.result;
    assert.equal(blocked.status.state, "TASK_STATE_INPUT_REQUIRED");
    assert.match(taskText(blocked), /has not reached our inbox/);

    formspreeDown = false;
    const retried = (await post(send([{ kind: "text", text: "retry please" }], {
      taskId: failed.id,
    }))).body.result;

    assert.equal(retried.status.state, "TASK_STATE_WORKING");
    assert.equal(retried.inquirySent, true);

    const booked = (await post(book(retried.id))).body.result;
    assert.equal(booked.status.state, "TASK_STATE_AUTH_REQUIRED");
  } finally {
    formspreeDown = false;
  }
});

test("the client address is hashed in task records", async () => {
  currentIp = "203.0.113.77"; // a raw address, as the proxy header provides it
  const quote = (await post(ask())).body.result;
  const expected = fn._hashIp("203.0.113.77");

  assert.match(quote.clientIp, /^[0-9a-f]{32}$/, "the task stores a hash, not the address");
  assert.equal(quote.clientIp, expected);
  assert.notEqual(quote.clientIp, "203.0.113.77");

  const fetched = (await post({ jsonrpc: "2.0", id: 99, method: "tasks/get", params: { taskId: quote.id } })).body.result;
  assert.equal(fetched.clientIp, expected, "resuming by taskId returns the hashed record");
  assert.ok(!JSON.stringify(fetched).includes("203.0.113.77"), "no raw address in the stored task");
});

test("a hung inquiry fetch is cut off by the timeout", async () => {
  useIp("timeout");
  const before = formspreeCalls().length;
  let failed;
  formspreeHang = true;
  fn._setFormspreeTimeout(50); // keep the suite fast; production uses 8s
  try {
    const started = Date.now();
    failed = (await post(ask())).body.result;
    assert.ok(Date.now() - started >= 40, "the handler waited for the fetch timeout");
  } finally {
    formspreeHang = false;
    fn._setFormspreeTimeout(8 * 1000);
  }

  assert.equal(formspreeCalls().length, before + 1, "the inquiry was attempted once");
  assert.equal(formspreeCalls().at(-1).hasSignal, true, "the fetch carries an abort signal");
  assert.equal(failed.status.state, "TASK_STATE_FAILED", "a timed-out delivery is not reported as working");
  assert.equal(failed.inquirySent, false);
  assert.match(taskText(failed), /nothing is logged yet/);
  assert.doesNotMatch(taskText(failed), /within 4h/i, "no reply promise when delivery timed out");

  const retried = (await post(send([{ kind: "text", text: "retry please" }], { taskId: failed.id }))).body.result;
  assert.equal(retried.status.state, "TASK_STATE_WORKING", "the timed-out task is retryable");
  assert.equal(retried.inquirySent, true);
});

test("a request without A2A-Version is refused", async () => {
  useIp("version");
  const res = await post(ask(), null);

  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, -32009);
});

test("an oversized payload is refused before it is parsed", async () => {
  useIp("big");
  const res = await post("x".repeat(40 * 1024));

  assert.equal(res.status, 413);
  assert.equal(res.body.error.code, -32600);
  assert.equal(res.body.error.data.limit_bytes, 32 * 1024);
});

test("tasks/get only serves real task ids", async () => {
  useIp("keys");
  const quote = (await post(ask())).body.result;
  const ok = await post({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { taskId: quote.id } });
  assert.equal(ok.body.result.id, quote.id, "a real task id still resolves");

  // The store also holds rate-limit counters and the message index; those keys must never
  // be served as tasks, by tasks/get or by resuming a task with them.
  for (const bogus of [
    "rl:request:203.0.113.9:12345",
    "rl:inquiry:global:12345",
    "mid:m1",
    "task-not-a-uuid",
  ]) {
    const res = await post({ jsonrpc: "2.0", id: 2, method: "tasks/get", params: { taskId: bogus } });
    assert.equal(res.body.error.code, -32001, bogus);

    const resume = await post(send([{ kind: "text", text: "resume" }], { taskId: bogus }));
    assert.equal(resume.body.error.code, -32001, bogus + " (resume)");
  }
});

test("a sweep deletes only rate-limit counters whose window ended", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const tenMin = Math.floor(nowSec / 600);
  const hour = Math.floor(nowSec / 3600);
  const keys = [
    `rl:request:203.0.113.9:${tenMin}`, // current window: the limit still needs it
    `rl:request:203.0.113.9:${tenMin - 2}`, // ended window: delete
    `rl:task:203.0.113.9:${hour}`, // current hour: keep
    `rl:task:203.0.113.9:${hour - 2}`, // ended hour: delete
    "task-9a1c2f3e-4b5d-4c6e-8f70-a1b2c3d4e5f6", // a task is not a counter
    "mid:m1",
    "rl:unknown:203.0.113.9:1",
  ];
  const deleted = [];
  const fake = {
    list: ({ prefix }) => pagesOf([keys.filter((k) => k.startsWith(prefix))]),
    delete: async (key) => { deleted.push(key); },
  };

  const count = await fn._sweepRates(fake);

  assert.equal(count, 2);
  assert.deepEqual(deleted.sort(), [
    `rl:request:203.0.113.9:${tenMin - 2}`,
    `rl:task:203.0.113.9:${hour - 2}`,
  ].sort());
});

test("a sweep deletes at most 500 counters at once", async () => {
  const idx = Math.floor(Date.now() / 1000) - 2 * 3600;
  const keys = Array.from({ length: 700 }, (_, i) => `rl:task:198.51.100.${i}:${Math.floor(idx / 3600)}`);
  let deletes = 0;
  const fake = {
    list: () => pagesOf([keys]),
    delete: async () => { deletes += 1; },
  };

  const count = await fn._sweepRates(fake);

  assert.equal(count, 500);
  assert.equal(deletes, 500);
});

test("a message-index sweep deletes records past the dedupe window", async () => {
  const now = Date.now();
  const record = (at) => (at === undefined ? { taskId: "task-x" } : { taskId: "task-x", at });
  const store = new Map([
    ["mid:fresh", record(now - 1000)],
    ["mid:old", record(now - 31 * 24 * 3600 * 1000)],
    ["mid:legacy", record(undefined)],
  ]);
  const deleted = [];
  const fake = {
    list: () => pagesOf([[...store.keys()]]),
    get: async (key) => store.get(key),
    delete: async (key) => { deleted.push(key); },
  };

  const count = await fn._sweepMids(fake);

  assert.equal(count, 2);
  assert.deepEqual(deleted.sort(), ["mid:legacy", "mid:old"]);
});

test("a message-index sweep looks at a bounded number of records", async () => {
  const now = Date.now();
  const pages = Array.from({ length: 5 }, (_, p) =>
    ({ blobs: Array.from({ length: 1000 }, (_, i) => ({ key: `mid:${p}-${i}`, etag: "x" })) }));
  let reads = 0;
  const fake = {
    list: () => ({ [Symbol.asyncIterator]: async function* () {
      for (const page of pages) yield page;
    } }),
    get: async () => { reads += 1; return { taskId: "task-x", at: now }; },
    delete: async () => { throw new Error("nothing should be deleted"); },
  };

  const count = await fn._sweepMids(fake);

  assert.equal(count, 0);
  assert.equal(reads, 200, "only 200 records are looked at");
});

test("a sweep logs how many counters it deletes", async () => {
  const oldWindow = Math.floor(Date.now() / 1000 / 600) - 2;
  const fake = {
    list: ({ prefix }) => pagesOf([
      prefix === "rl:" ? [`rl:request:198.51.100.1:${oldWindow}`]
        : prefix === "task-" ? [] : ["mid:old"],
    ]),
    get: async () => null,
    delete: async () => {},
    setJSON: async () => {},
  };
  const logs = [];
  const orig = console.log;
  console.log = (...a) => { logs.push(a.join(" ")); };
  let result;
  try { result = await fn._sweepAll(fake); } finally { console.log = orig; }

  assert.deepEqual(result, { rateCounters: 1, mids: 1, legacyIps: 0 });
  const line = logs.find((l) => l.startsWith("a2a sweep "));
  assert.ok(line, "the sweep is logged");
  const logged = JSON.parse(line.slice("a2a sweep ".length));
  assert.equal(logged.rate_counters, 1);
  assert.equal(logged.message_index_records, 1);
  assert.equal(logged.legacy_ip_records, 0);
  assert.ok(Number.isFinite(logged.duration_ms));
});

test("a legacy-address scrub rewrites raw client addresses once", async () => {
  const raw = "203.0.113.9";
  const hashed = fn._hashIp("198.51.100.7");
  const rawId = "task-11111111-1111-4111-8111-111111111111";
  const hashedId = "task-22222222-2222-4222-8222-222222222222";
  const records = new Map([
    [rawId, { id: rawId, clientIp: raw }],
    [hashedId, { id: hashedId, clientIp: hashed }],
  ]);
  const etags = new Map([[rawId, "etag-1"], [hashedId, "etag-2"]]);
  const writes = [];
  let version = 2;
  const fake = {
    list: ({ prefix }) => pagesOf([[...records.keys()].filter((key) => key.startsWith(prefix))]),
    get: async (key) => records.get(key) || null,
    getWithMetadata: async (key) => (records.has(key) ? { data: records.get(key), etag: etags.get(key) } : null),
    setJSON: async (key, value, options) => {
      if (key.startsWith("meta:")) { writes.push(key); records.set(key, value); return { modified: true }; }
      if (!options || options.onlyIfMatch !== etags.get(key)) return { modified: false };
      version += 1;
      etags.set(key, "etag-" + version);
      writes.push(key);
      records.set(key, value);
      return { modified: true };
    },
  };

  const first = await fn._scrubLegacyIps(fake);
  assert.equal(first.scanned, 2);
  assert.equal(first.scrubbed, 1);
  assert.equal(first.complete, true, "empty buckets are free, so one pass reaches the end");
  assert.equal(records.get(rawId).clientIp, fn._hashIp(raw), "the raw address is rewritten to its hash");
  assert.equal(records.get(hashedId).clientIp, hashed, "an already-hashed record is left alone");
  assert.equal(records.get("meta:ip-scrub-v1").done, true, "a finished pass is marked done");

  const second = await fn._scrubLegacyIps(fake);
  assert.deepEqual(second, { scanned: 0, scrubbed: 0, conflicted: 0, complete: true }, "the marker stops later scans");
});

test("a legacy-address scrub moves past finished buckets", async () => {
  const buckets = "0123456789abcdef".split("");
  const ids = buckets.slice(0, 7).map((c) => `task-${c}0000000-0000-4000-8000-000000000000`);
  const records = new Map(ids.map((key) => [key, { id: key, clientIp: "203.0.113.9" }]));
  const etags = new Map(ids.map((key, i) => [key, "etag-" + i]));
  const prefixes = [];
  let version = 100;
  const fake = {
    list: ({ prefix }) => {
      prefixes.push(prefix);
      return pagesOf([[...records.keys()].filter((key) => key.startsWith(prefix))]);
    },
    get: async (key) => records.get(key) || null,
    getWithMetadata: async (key) => (records.has(key) ? { data: records.get(key), etag: etags.get(key) } : null),
    setJSON: async (key, value, options) => {
      if (key.startsWith("meta:")) { records.set(key, value); return { modified: true }; }
      if (!options || options.onlyIfMatch !== etags.get(key)) return { modified: false };
      version += 1;
      etags.set(key, "etag-" + version);
      records.set(key, value);
      return { modified: true };
    },
  };

  const first = await fn._scrubLegacyIps(fake);
  const afterFirst = prefixes.slice();
  assert.equal(first.scrubbed, 5, "only the page budget is rewritten per pass");
  assert.equal(first.complete, false);

  const second = await fn._scrubLegacyIps(fake);
  const afterSecond = prefixes.slice(afterFirst.length);
  assert.ok(!afterSecond.some((p) => afterFirst.includes(p)),
    "a bucket finished in the first pass is not listed again: " + JSON.stringify(afterSecond));
  assert.equal(second.scrubbed, 2, "the remaining records are rewritten in the next pass");
  assert.equal(records.get("meta:ip-scrub-v1").done, true, "all buckets are done");
});

test("a legacy-address scrub never overwrites a newer task record", async () => {
  const id = "task-11111111-1111-4111-8111-111111111111";
  const newer = { id, clientIp: fn._hashIp("203.0.113.9"), note: "written by a newer request" };
  const records = new Map([[id, { id, clientIp: "203.0.113.9" }]]);
  let conditional = null;
  const fake = {
    list: ({ prefix }) => pagesOf([[id].filter((key) => key.startsWith(prefix))]),
    get: async (key) => records.get(key) || null,
    getWithMetadata: async (key) => (records.has(key) ? { data: records.get(key), etag: "etag-1" } : null),
    setJSON: async (key, value, options) => {
      if (key.startsWith("meta:")) { records.set(key, value); return { modified: true }; }
      conditional = options && options.onlyIfMatch;
      // The ETag moved on: another request wrote this task after it was read.
      records.set(key, newer);
      return { modified: false };
    },
  };

  const result = await fn._scrubLegacyIps(fake);

  assert.equal(conditional, "etag-1", "the rewrite is conditional on the ETag that was read");
  assert.equal(result.scrubbed, 0);
  assert.equal(result.conflicted, 1, "the lost race is reported, not written over the newer record");
  assert.equal(records.get(id).note, "written by a newer request", "the newer record is untouched");
});

test("a sweep deletes counters in concurrent batches", async () => {
  const idx = Math.floor(Date.now() / 1000 / 600) - 2;
  const keys = Array.from({ length: 500 }, (_, i) => `rl:request:198.51.100.${i}:${idx}`);
  let inFlight = 0;
  let max = 0;
  const fake = {
    list: () => pagesOf([keys]),
    delete: async () => {
      inFlight += 1;
      max = Math.max(max, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
    },
  };

  const count = await fn._sweepRates(fake);

  assert.equal(count, 500);
  assert.ok(max > 1, "deletes are not one round trip each");
  assert.ok(max <= 20, "at most 20 deletes are in flight");
});

test("a sweep never pages through a huge backlog in one request", async () => {
  const idx = Math.floor(Date.now() / 1000 / 600);
  // 20 pages of counters from the current window: all live, none deleted, but the sweep
  // must stop reading after a bounded number of pages.
  const pages = Array.from({ length: 20 }, () =>
    ({ blobs: [{ key: `rl:request:203.0.113.9:${idx}`, etag: "x" }] }));
  let read = 0;
  const fake = {
    list: () => ({ [Symbol.asyncIterator]: async function* () {
      for (const page of pages) { read += 1; yield page; }
    } }),
    delete: async () => { throw new Error("nothing should be deleted"); },
  };

  const count = await fn._sweepRates(fake);

  assert.equal(count, 0);
  assert.equal(read, 5, "only five list pages are pulled");
});

test("new tasks per IP are capped", async () => {
  useIp("tasks");
  for (let i = 0; i < 20; i += 1) {
    const res = await post(ask({ category: undefined }));
    assert.equal(res.status, 200);
    assert.ok(!res.body.error, `task ${i + 1} is created`);
  }
  const blocked = await post(ask({ category: undefined }));
  assert.equal(blocked.body.error.code, -32005);
  assert.match(blocked.body.error.message, /Rate limited/);
});

test("an IP that floods the endpoint gets 429 with Retry-After", async () => {
  useIp("flood");
  const first = await post(ask({ category: undefined }));
  assert.equal(first.status, 200);
  const taskId = first.body.result.id;
  const resume = (i) => send([{ kind: "text", text: "status check " + i }], { taskId });

  for (let i = 1; i < 150; i += 1) {
    const res = await post(resume(i));
    assert.equal(res.status, 200, `request ${i + 1} should be accepted`);
  }
  const blocked = await post(resume(150));
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.error.code, -32005);
  assert.ok(Number(blocked.retryAfter) > 0, "Retry-After header is set");
});

test("rate-limit denials are logged with the budget and client", async () => {
  const lines = [];
  const original = console.warn;
  console.warn = (msg) => lines.push(String(msg));
  try {
    useIp("logged-flood");
    for (let i = 0; i < 151; i += 1) await post({}); // 150 fit the budget, the 151st is denied
    useIp("logged-greedy");
    for (let i = 0; i < 6; i += 1) await post(ask()); // the sixth inquiry is refused
  } finally {
    console.warn = original;
  }

  const records = lines
    .filter((l) => l.startsWith("a2a rate limit "))
    .map((l) => JSON.parse(l.slice("a2a rate limit ".length)));

  const flood = records.filter((r) => r.budget === "request");
  assert.equal(flood.length, 1, "the request denial is logged once");
  assert.equal(flood[0].ip, fn._hashIp("ip-logged-flood"), "the log holds the hashed client");
  assert.equal(flood[0].limit, 150);
  assert.ok(flood[0].retry_after_seconds > 0);

  const inquiry = records.filter((r) => r.budget === "inquiry");
  assert.equal(inquiry.length, 1, "the inquiry denial is logged once");
  assert.equal(inquiry[0].ip, fn._hashIp("ip-logged-greedy"), "the log holds the hashed client");
  assert.match(inquiry[0].task_id, /^task-/);
  assert.match(inquiry[0].inquiry, /Quote request/);

  assert.ok(!lines.some((l) => l.includes("ip-logged-flood") || l.includes("ip-logged-greedy")),
    "no raw client address reaches the logs");
});

test("the per-IP inquiry budget stops a sixth email and blocks booking", async () => {
  useIp("greedy");
  const before = formspreeCalls().length;
  const quotes = [];
  for (let i = 0; i < 5; i += 1) {
    const quote = (await post(ask())) .body.result;
    assert.equal(quote.status.state, "TASK_STATE_WORKING", `quote ${i + 1} is logged`);
    quotes.push(quote);
  }
  assert.equal(formspreeCalls().length, before + 5, "five inquiries were sent");

  const throttled = (await post(ask())).body.result;
  assert.equal(throttled.status.state, "TASK_STATE_FAILED");
  assert.match(taskText(throttled), /Too many quote requests/);
  assert.equal(formspreeCalls().length, before + 5, "the sixth inquiry is not sent");

  const booking = (await post(book(quotes[4].id))).body.result;
  assert.equal(booking.status.state, "TASK_STATE_FAILED");
  assert.match(taskText(booking), /booking was not sent/);
  assert.equal(formspreeCalls().length, before + 5, "no booking email either");
});

// ---- caps on a single POST -------------------------------------------------
// A JSON-RPC batch used to be expanded without a limit, and the v2 adapter used to
// read the whole body before the size check ran, so one POST could buffer any amount.
const A2A_URL = "https://play.kubeai.info/a2a";
const JSON_HEADERS = { "content-type": "application/json", "a2a-version": "1.0" };

test("a JSON-RPC batch is capped instead of expanded", async () => {
  useIp("batch");
  const call = (i) => ({ jsonrpc: "2.0", id: i, method: "tasks/get", params: { taskId: "task-00000000-0000-4000-8000-000000000000" } });

  const oversized = await post(Array.from({ length: 11 }, (_, i) => call(i + 1)));
  assert.equal(oversized.status, 200);
  assert.ok(!Array.isArray(oversized.body), "one bounded error, not a list of answers");
  assert.equal(oversized.body.error.code, -32600);
  assert.match(oversized.body.error.message, /Batch too large/);
  assert.equal(oversized.body.error.data.limit, 10);

  const atCap = await post(Array.from({ length: 10 }, (_, i) => call(i + 1)));
  assert.ok(Array.isArray(atCap.body), "a batch at the cap is still answered in full");
  assert.equal(atCap.body.length, 10);
  for (const entry of atCap.body) assert.equal(entry.error.code, -32001, "each call ran");
});

test("a payload over the cap is refused before it is buffered", async () => {
  useIp("stream");
  const declared = await fn.default(new Request(A2A_URL, {
    method: "POST",
    headers: { ...JSON_HEADERS, "content-length": String(64 * 1024) },
    body: "{}",
  }));
  assert.equal(declared.status, 413);
  assert.equal((await declared.json()).error.data.limit_bytes, 32 * 1024);

  // A streamed body has no declared length, so reading itself must stop at the cap.
  let pulled = 0;
  const body = new ReadableStream({
    pull(controller) {
      pulled += 1;
      if (pulled > 128) { controller.close(); return; }
      controller.enqueue(new TextEncoder().encode("x".repeat(1024)));
    },
  });
  const streamed = await fn.default(new Request(A2A_URL, {
    method: "POST", headers: JSON_HEADERS, body, duplex: "half",
  }));
  assert.equal(streamed.status, 413);
  assert.equal((await streamed.json()).error.code, -32600);
  assert.ok(pulled < 128, "the stream is cancelled at the cap, after " + pulled + " chunks");
});

test("a payload exactly at the cap still reaches the handler", async () => {
  useIp("atcap");
  const base = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { taskId: "nope" } });
  const atCap = base + " ".repeat(32 * 1024 - Buffer.byteLength(base));
  assert.equal(Buffer.byteLength(atCap), 32 * 1024);

  const res = await fn.default(new Request(A2A_URL, {
    method: "POST", headers: JSON_HEADERS, body: atCap,
  }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).error.code, -32001, "the padded request is parsed and served");
});
