// The sweep tests in a2a.test.js inject a fake store, so they cannot show that real
// list/get/delete calls work. These run the same sweep functions against @netlify/blobs:
// BlobsServer is the SDK's own server implementation backed by the filesystem, so the
// real client and protocol are used (it is not Netlify's hosted production store).
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { getStore } = require("@netlify/blobs");
const { BlobsServer } = require("@netlify/blobs/server");
const fn = require("../netlify/functions/a2a.js");

const TOKEN = "a2a-sweep-test-token";
let server;
let directory;

before(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-blobs-"));
  server = new BlobsServer({ directory, port: 0, token: TOKEN });
  await server.start();
});

after(async () => {
  if (server) await server.stop();
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

// A distinct store per test keeps the sweeps from seeing each other's seeded keys.
const newStore = (name) =>
  getStore({ name, edgeURL: server.address, token: TOKEN, siteID: "00000000-0000-0000-0000-000000000000" });

test("a real sweep deletes expired rate-limit counters", async () => {
  const s = newStore("rates");
  const nowSec = Math.floor(Date.now() / 1000);
  const oldWindow = Math.floor(nowSec / 600) - 2;
  const stale = Array.from({ length: 3 }, (_, i) => `rl:request:198.51.100.${i}:${oldWindow}`);
  const live = `rl:request:198.51.100.9:${Math.floor(nowSec / 600)}`;
  const task = "task-11111111-1111-1111-1111-111111111111";
  for (const key of stale) await s.setJSON(key, { count: 4 });
  await s.setJSON(live, { count: 1 });
  await s.setJSON(task, { kind: "task" });

  const count = await fn._sweepRates(s);

  assert.equal(count, 3);
  for (const key of stale) assert.equal(await s.get(key, { type: "json" }), null);
  assert.deepEqual(await s.get(live, { type: "json" }), { count: 1 });
  assert.ok(await s.get(task, { type: "json" }), "a task is not a rate counter");
  // The deletes are real: a fresh handle to the same store lists only the live key.
  const { blobs } = await newStore("rates").list({ prefix: "rl:" });
  assert.deepEqual(blobs.map((b) => b.key), [live]);
});

test("a real sweep stops at 500 deletions", async () => {
  const s = newStore("cap");
  const oldWindow = Math.floor((Math.floor(Date.now() / 1000) - 7200) / 3600);
  const keys = Array.from({ length: 700 }, (_, i) => `rl:task:198.51.100.${i}:${oldWindow}`);
  for (const key of keys) await s.setJSON(key, { count: 1 });

  const count = await fn._sweepRates(s);

  assert.equal(count, 500);
  const { blobs } = await s.list({ prefix: "rl:" });
  assert.equal(blobs.length, 200, "the remaining 200 are cleared by later sweeps");
});

test("a real sweep deletes message-index records past the dedupe window", async () => {
  const s = newStore("mids");
  const now = Date.now();
  await s.setJSON("mid:fresh", { taskId: "task-a", at: now - 1000 });
  await s.setJSON("mid:old", { taskId: "task-b", at: now - 31 * 24 * 3600 * 1000 });
  await s.setJSON("mid:legacy", { taskId: "task-c" });

  const count = await fn._sweepMids(s);

  assert.equal(count, 2);
  assert.equal(await s.get("mid:old", { type: "json" }), null);
  assert.equal(await s.get("mid:legacy", { type: "json" }), null);
  assert.deepEqual(await s.get("mid:fresh", { type: "json" }), { taskId: "task-a", at: now - 1000 });
});

test("a real sweep logs how many counters it deletes", async () => {
  const s = newStore("log");
  const oldWindow = Math.floor(Date.now() / 1000 / 600) - 2;
  await s.setJSON(`rl:request:198.51.100.1:${oldWindow}`, { count: 2 });
  await s.setJSON("mid:legacy", { taskId: "task-d" });
  const logs = [];
  const original = console.log;
  console.log = (...args) => { logs.push(args.join(" ")); };
  let result;
  try { result = await fn._sweepAll(s); } finally { console.log = original; }

  assert.deepEqual(result, { rateCounters: 1, mids: 1, legacyIps: 0 });
  const line = logs.find((l) => l.startsWith("a2a sweep "));
  assert.ok(line, "the sweep is logged");
  const logged = JSON.parse(line.slice("a2a sweep ".length));
  assert.equal(logged.rate_counters, 1);
  assert.equal(logged.message_index_records, 1);
  assert.equal(logged.legacy_ip_records, 0);
  assert.ok(Number.isFinite(logged.duration_ms));

  // Nothing expired is left, so a second sweep deletes nothing.
  assert.deepEqual(await fn._sweepAll(s), { rateCounters: 0, mids: 0, legacyIps: 0 });
});

test("a real scrub rewrites legacy client addresses", async () => {
  const s = newStore("legacy-ip");
  const mk = (n) => `task-${String(n).padStart(8, "0")}-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const rawKey = mk(1);
  const hashedKey = mk(2);
  const raw = "203.0.113.9";
  const hashed = fn._hashIp("198.51.100.7");
  await s.setJSON(rawKey, { id: rawKey, clientIp: raw });
  await s.setJSON(hashedKey, { id: hashedKey, clientIp: hashed });
  await s.setJSON("mid:legacy", { taskId: "task-d" }); // not a task record

  const result = await fn._scrubLegacyIps(s);

  assert.equal(result.scrubbed, 1);
  assert.equal(result.complete, true);
  const scrubbed = await s.get(rawKey, { type: "json" });
  assert.equal(scrubbed.clientIp, fn._hashIp(raw), "the raw address is rewritten to its hash");
  assert.equal(scrubbed.id, rawKey, "the rest of the record is kept");
  assert.equal((await s.get(hashedKey, { type: "json" })).clientIp, hashed, "a hashed record is left alone");
  assert.equal((await s.get("meta:ip-scrub-v1", { type: "json" })).done, true, "the finished pass is marked");

  const again = await fn._scrubLegacyIps(s);
  assert.equal(again.scanned, 0, "the marker stops the scan");
});
