// Offline tests for netlify/functions/a2a.js: quote intake, booking, delivery failures.
//
// No network and no Netlify account: global fetch is stubbed for Formspree, and with
// @netlify/blobs not installed the handler falls back to its in-memory task store.
// Run with `npm test` (or `node --test tests/`).

const { test } = require("node:test");
const assert = require("node:assert/strict");

const sent = [];
let formspreeDown = false;

globalThis.fetch = async (url, opts = {}) => {
  sent.push({ url: String(url), body: opts.body ? JSON.parse(opts.body) : null });
  if (String(url).includes("formspree")) {
    return formspreeDown
      ? new Response("bad gateway", { status: 502 })
      : new Response('{"ok":true}', { status: 200 });
  }
  return new Response("not found", { status: 404 });
};

const fn = require("../netlify/functions/a2a.js");

let seq = 0;

async function post(body, version = "1.0") {
  const headers = { "content-type": "application/json" };
  if (version !== null) headers["a2a-version"] = version;
  const res = await fn.default(new Request("https://play.kubeai.info/a2a", {
    method: "POST", headers, body: JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json() };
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

const taskText = (task) => task.status.message.parts[0].text;
const formspreeCalls = () => sent.filter((call) => call.url.includes("formspree"));

test("request_quote logs a complete inquiry and reports it as working", async () => {
  const res = await post(ask());
  const quote = res.body.result;

  assert.equal(quote.status.state, "TASK_STATE_WORKING");
  assert.equal(quote.inquirySent, true);
  assert.equal(formspreeCalls().length, 1, "one inquiry reaches Formspree");
  assert.equal(formspreeCalls()[0].body.app_name, "Pocket Planner");
  assert.match(taskText(quote), /quote request is logged/);
});

test("request_quote asks for missing fields instead of sending", async () => {
  const before = formspreeCalls().length;
  const quote = (await post(ask({ category: undefined, email: undefined }))).body.result;

  assert.equal(quote.status.state, "TASK_STATE_INPUT_REQUIRED");
  assert.match(taskText(quote), /category/);
  assert.match(taskText(quote), /email/);
  assert.equal(formspreeCalls().length, before, "nothing is sent for an incomplete request");
});

test("book_cohort books a delivered quote and links the two tasks", async () => {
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
  const order = (await post(send([{ kind: "text", text: "book me" }], {
    metadata: { skill_id: "book_cohort" },
  }))).body.result;

  assert.equal(order.status.state, "TASK_STATE_INPUT_REQUIRED");
  assert.match(taskText(order), /needs a quote request first/);
});

test("book_cohort rejects an unknown quote id", async () => {
  const order = (await post(book("task-does-not-exist"))).body.result;

  assert.equal(order.status.state, "TASK_STATE_INPUT_REQUIRED");
  assert.match(taskText(order), /could not find a quote request/);
});

test("book_cohort rejects an unfinished quote", async () => {
  const partial = (await post(ask({ category: undefined }))).body.result;
  assert.equal(partial.status.state, "TASK_STATE_INPUT_REQUIRED");

  const order = (await post(book(partial.id))).body.result;
  assert.equal(order.status.state, "TASK_STATE_INPUT_REQUIRED");
  assert.match(taskText(order), /has not reached our inbox/);
});

test("book_cohort rejects a contact that differs from the quote", async () => {
  const quote = (await post(ask())).body.result;
  const order = (await post(book(quote.id, { email: "someone-else@example.com" }))).body.result;

  assert.equal(order.status.state, "TASK_STATE_INPUT_REQUIRED");
  assert.match(taskText(order), /does not match the quote request/);
});

test("a failed quote delivery is reported honestly and stays retryable", async () => {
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

test("a request without A2A-Version is refused", async () => {
  const res = await post(ask(), null);

  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, -32009);
});
