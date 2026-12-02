import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { createTriageServer } from "./server.mjs";

const manualReview = { status: "manual_review", topic: null, draft: null };

test("API: validation, successful replies and model failures", async (t) => {
  const server = createTriageServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const url = `http://127.0.0.1:${server.address().port}/api/triage`;
  async function post(body) {
    const reply = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body,
    });
    return { status: reply.status, body: await reply.json() };
  }

  for (const body of ["", "{", "null", "[]", "{}", '"text"',
    '{"text":null}', '{"text":42}', '{"text":false}',
    '{"text":{}}', '{"text":[]}', '{"text":""}', '{"text":"  \\n "}']) {
    await t.test(`invalid input: ${JSON.stringify(body)}`, async () => {
      assert.deepEqual(await post(body), { status: 400, body: { status: "invalid_input" } });
    });
  }

  for (const [text, topic] of [["Когда доставка?", "delivery"],
    ["Какая стоимость?", "pricing"], ["Здравствуйте", "other"]]) {
    await t.test(`ready: ${topic}`, async () => {
      const reply = await post(JSON.stringify({ text }));
      assert.equal(reply.status, 200);
      assert.equal(reply.body.status, "ready");
      assert.equal(reply.body.topic, topic);
      assert.ok(reply.body.draft.trim());
      assert.deepEqual(Object.keys(reply.body).sort(), ["draft", "status", "topic"]);
    });
  }

  for (const marker of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]", "[timeout]"]) {
    await t.test(`manual review: ${marker}`, async () => {
      const start = performance.now();
      assert.deepEqual(await post(JSON.stringify({ text: marker })), {
        status: 200, body: manualReview,
      });
      if (marker === "[timeout]") {
        // Allow scheduling overhead, but reject waiting for the full 1200 ms mock delay.
        assert.ok(performance.now() - start < 900, "Model wait must be bounded");
      }
    });
  }
  await t.test("server remains usable after failures", async () => {
    assert.equal((await post('{"text":"доставка"}')).body.status, "ready");
  });
});

test("page clears the previous draft on manual review, network failure and empty input", async () => {
  const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
  const elements = Object.fromEntries(
    ["form", "#result", "#message", "button", "#answer", "#topic", "#draft"]
      .map((selector) => [selector, { textContent: "", value: "", disabled: false, focus() {} }]),
  );
  let submit;
  let response;
  let requests = 0;
  elements.form.addEventListener = (_, handler) => { submit = handler; };
  runInNewContext(html.match(/<script type="module">([\s\S]*?)<\/script>/)[1], {
    document: { querySelector: (selector) => elements[selector] },
    fetch: async () => {
      requests++;
      if (response instanceof Error) throw response;
      return { ok: true, status: 200, json: async () => response };
    },
  });
  const send = () => submit({ preventDefault() {} });
  for (const failure of [manualReview, new Error("Offline"), "empty"]) {
    elements["#message"].value = "доставка";
    response = { status: "ready", topic: "delivery", draft: "Предыдущий черновик" };
    await send();
    assert.equal(elements["#draft"].textContent, "Предыдущий черновик");
    assert.equal(elements["#answer"].hidden, false);

    response = failure;
    if (failure === "empty") elements["#message"].value = "   ";
    const previousRequests = requests;
    const pending = send();
    assert.equal(elements["#draft"].textContent, "");
    await pending;
    assert.equal(elements["#topic"].textContent, "");
    assert.equal(elements["#answer"].hidden, true);
    assert.equal(elements.button.disabled, false);
    if (failure === "empty") {
      assert.equal(requests, previousRequests);
      assert.match(elements["#result"].textContent, /Введите/);
    } else {
      assert.match(elements["#result"].textContent, /ручной разбор/);
    }
  }
});
