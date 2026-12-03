// takeBudget is the production path behind every A2A abuse limit, and the fake store
// in a2a.test.js cannot show that it really reaches Netlify Blobs. These run it against
// the SDK's own BlobsServer with NETLIFY_BLOBS_CONTEXT set, the same environment a
// deployed Netlify function gets, so the handler's own store() builds a real client.
// BlobsServer is the SDK's filesystem-backed server, not Netlify's hosted store.
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { BlobsServer } = require("@netlify/blobs/server");
const { getStore } = require("@netlify/blobs");

const TOKEN = "a2a-budget-test-token";
const SITE_ID = "00000000-0000-0000-0000-000000000000";
let server;
let directory;
let fn;

before(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-budget-"));
  server = new BlobsServer({ directory, port: 0, token: TOKEN });
  await server.start();
  // The base64 context the Netlify runtime injects into a deployed function: store()
  // then builds its own real client, with no test-only code path.
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({
    siteID: SITE_ID,
    token: TOKEN,
    edgeURL: server.address,
    uncachedEdgeURL: server.address,
  })).toString("base64");
  fn = require("../netlify/functions/a2a.js");
});

after(async () => {
  delete process.env.NETLIFY_BLOBS_CONTEXT;
  if (server) await server.stop();
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

// A fresh handle to the same store, so a read here does not come from the function's
// in-process cache.
const store = () => getStore({
  name: "a2a_tasks", siteID: SITE_ID, token: TOKEN,
  edgeURL: server.address, uncachedEdgeURL: server.address,
});

test("takeBudget counts down in a real Netlify Blobs store", async () => {
  const budget = "request:198.51.100.77";
  const limit = 3;
  const windowSec = 3600;

  for (let i = 0; i < limit; i += 1) {
    const allowed = await fn._takeBudget(budget, limit, windowSec);
    assert.deepEqual(allowed, { ok: true, retryAfter: 0 }, `call ${i + 1} fits the budget`);
  }

  const blocked = await fn._takeBudget(budget, limit, windowSec);
  assert.equal(blocked.ok, false, "the call past the limit is denied");
  assert.ok(blocked.retryAfter > 0 && blocked.retryAfter <= windowSec);

  // The counter is in the store, not in the in-memory fallback: the key is the one
  // takeBudget computes, and a fresh handle reads it back with the denied count.
  const window = Math.floor(Date.now() / 1000 / windowSec);
  const key = "rl:" + budget + ":" + window;
  assert.deepEqual(await store().get(key, { type: "json" }), { count: limit });

  // The background sweep only clears ended windows, so the live counter survives it.
  const { blobs } = await store().list({ prefix: "rl:" + budget + ":" });
  assert.deepEqual(blobs.map((b) => b.key), [key]);
});
