// takeBudget is the production path behind every A2A abuse limit. The local tests
// (blobs-budget.test.js) run it against the SDK's BlobsServer; this one runs it
// against the real hosted Netlify Blobs store, so the deployed data plane is
// covered too. It is skipped unless hosted credentials are configured:
//
//   NETLIFY_SITE_ID=<site id> NETLIFY_BLOBS_TOKEN=<personal access token> npm test
//
// A base64 NETLIFY_BLOBS_CONTEXT (the value a deployed function receives) also
// works. The test writes a few counters under its own client name, so nothing else
// is touched and the production sweep clears them once their window ends.
const { test } = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const { getStore } = require("@netlify/blobs");

// The API data plane (siteID + token) is used rather than the edge URL the deployed
// context carries: a strong read needs uncachedEdgeURL whenever an edgeURL is set,
// and the API path needs neither.
function hostedCredentials() {
  const siteID = process.env.NETLIFY_SITE_ID;
  const token = process.env.NETLIFY_BLOBS_TOKEN;
  if (siteID && token) return { siteID, token };
  const raw = process.env.NETLIFY_BLOBS_CONTEXT;
  if (!raw) return null;
  try {
    const context = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
    if (context.siteID && context.token) return { siteID: context.siteID, token: context.token };
  } catch (e) { /* not a usable context */ }
  return null;
}

const hosted = hostedCredentials();
if (hosted) {
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify(hosted)).toString("base64");
}
const fn = require("../netlify/functions/a2a.js");

test("takeBudget counts in the hosted Netlify Blobs store",
  { skip: hosted ? false : "set NETLIFY_SITE_ID and NETLIFY_BLOBS_TOKEN to run against the hosted store" },
  async () => {
    const budget = "request:a2a-hosted-" + crypto.randomUUID();
    const limit = 2;
    const windowSec = 600; // the request budget's window, so the production sweep clears the test keys

    for (let i = 0; i < limit; i += 1) {
      assert.deepEqual(await fn._takeBudget(budget, limit, windowSec), { ok: true, retryAfter: 0 });
    }

    const blocked = await fn._takeBudget(budget, limit, windowSec);
    assert.equal(blocked.ok, false, "the call past the limit is denied");
    assert.ok(blocked.retryAfter > 0 && blocked.retryAfter <= windowSec);

    // A fresh handle reads the counter from the hosted store: the in-memory fallback
    // in takeBudget stores nothing, so this also proves the Blobs path was used.
    const s = getStore({ name: "a2a_tasks", consistency: "strong" });
    const { blobs } = await s.list({ prefix: "rl:" + budget + ":" });
    assert.equal(blobs.length, 1, "one counter for the current window");
    assert.deepEqual(await s.get(blobs[0].key, { type: "json" }), { count: limit });
  });
