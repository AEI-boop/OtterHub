const assert = require("node:assert/strict");
const path = require("node:path");
const esbuild = require("esbuild");

// Exercise real Hono routes and provider-selection code; only the paid network
// boundary is replaced. Nothing is sent to a live provider by these tests.
function loadRoute() {
  const code = esbuild.buildSync({
    entryPoints: [path.join(__dirname, "../functions/routes/file/analyze.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    tsconfig: path.join(__dirname, "../functions/tsconfig.json"),
    write: false,
    logLevel: "silent",
  }).outputFiles[0].text;
  const mod = { exports: {} };
  new Function("module", "exports", "require", code)(mod, mod.exports, require);
  return mod.exports.analyzeRoutes;
}

const route = loadRoute();
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);
const custom = {
  provider: "openai-compatible",
  apiUrl: "https://vision.example.com/v1",
  model: "vision-test",
  apiKey: "test-key-only",
};

function request(headers = { Authorization: "Bearer test-token" }) {
  const form = new FormData();
  form.append("image", new Blob([png], { type: "image/png" }), "image.png");
  return new Request("http://localhost/img:test.jpg/analyze", {
    method: "POST",
    headers,
    body: form,
  });
}

function env(config, ai) {
  return {
    API_TOKEN: "test-token",
    oh_file_url: { get: async () => JSON.stringify(config) },
    ...(ai ? { AI: ai } : {}),
  };
}

describe("Manual image analysis provider routing", function () {
  let originalFetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("uses saved custom vision API without requiring a Workers AI binding", async function () {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return Response.json({
        choices: [{ message: { content: "red square, geometric" } }],
      });
    };
    const response = await route.fetch(request(), env(custom));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.data.desc, "red square, geometric");
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].url,
      "https://vision.example.com/v1/chat/completions"
    );
    assert.equal(calls[0].body.model, "vision-test");
    assert.ok(
      calls[0].body.messages[0].content[1].image_url.url.startsWith(
        "data:image/png;base64,"
      )
    );
  });

  it("does not silently switch to Workers AI when the selected custom API fails", async function () {
    let workersCalls = 0;
    globalThis.fetch = async () =>
      Response.json(
        { error: { message: "upstream unavailable" } },
        { status: 503 }
      );
    const response = await route.fetch(
      request(),
      env(custom, {
        run: async () => {
          workersCalls++;
          return { answer: "wrong provider" };
        },
      })
    );
    const body = await response.json();
    assert.equal(response.status, 502, JSON.stringify(body));
    assert.equal(workersCalls, 0);
    assert.ok(!JSON.stringify(body).includes("test-key-only"));
  });

  it("reports provider truncation instead of the unhelpful generic empty-result error", async function () {
    const response = await route.fetch(
      request(),
      env(
        { provider: "workers-ai" },
        {
          run: async () => ({
            finish_reason: "length",
            answer: "",
            metrics: { output_tokens: 64 },
          }),
        }
      )
    );
    const body = await response.json();
    assert.equal(response.status, 502, JSON.stringify(body));
    assert.match(body.message, /截断|token/i);
  });

  it("generates a nonempty description from the selected Workers AI binding", async function () {
    const response = await route.fetch(
      request(),
      env(
        { provider: "workers-ai" },
        {
          run: async () => ({
            finish_reason: "stop",
            answer: "red square, geometric",
          }),
        }
      )
    );
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.data.desc, "red square, geometric");
  });

  it("uses a vision model that returns non-empty content for the default Workers AI provider", async function () {
    const calls = [];
    const response = await route.fetch(
      request(),
      env(
        { provider: "workers-ai", model: "grok-4.7" },
        {
          run: async (model, inputs) => {
            calls.push({ model, inputs });
            return {
              choices: [
                {
                  message: { content: "lock, padlock, green, icon" },
                  finish_reason: "stop",
                },
              ],
            };
          },
        }
      )
    );
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.data.desc, "lock, padlock, green, icon");
    assert.equal(calls.length, 1);
    assert.notEqual(calls[0].model, "@cf/moondream/moondream3.1-9B-A2B");
    assert.ok(
      calls[0].inputs.messages?.[0]?.content?.[1]?.image_url?.url?.startsWith(
        "data:image/png;base64,"
      ),
      "Workers AI request must use chat messages with an image data URI"
    );
  });

  it("asks custom reasoning models for enough output tokens and a short tag prompt", async function () {
    let captured;
    globalThis.fetch = async (url, init) => {
      captured = JSON.parse(init.body);
      return Response.json({
        choices: [
          {
            message: { content: "otter, icon, teal" },
            finish_reason: "stop",
          },
        ],
      });
    };
    const response = await route.fetch(request(), env(custom));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.ok(
      captured.max_tokens >= 1024,
      `custom reasoning model needs a larger budget, got ${captured.max_tokens}`
    );
    assert.match(captured.messages[0].content[0].text, /comma-separated/i);
    assert.ok(
      captured.messages[0].content[0].text.length < 120,
      "short prompt reduces wasted tokens"
    );
  });

  it("explains when a reasoning model exhausts its token budget before producing content", async function () {
    globalThis.fetch = async () =>
      Response.json({
        choices: [
          {
            message: {
              content: "",
              reasoning_content: "thinking for a very long time...",
            },
            finish_reason: "length",
          },
        ],
      });
    const response = await route.fetch(request(), env(custom));
    const body = await response.json();
    assert.equal(response.status, 502, JSON.stringify(body));
    assert.match(body.message, /推理|token|截断|额度/i);
  });

  it("does not expose an upstream HTML 502 error page to the client", async function () {
    globalThis.fetch = async () =>
      new Response(
        "<!DOCTYPE html><html><head><title>bad gateway</title></head><body>502</body></html>",
        { status: 502, headers: { "Content-Type": "text/html" } }
      );
    const response = await route.fetch(request(), env(custom));
    const body = await response.json();
    assert.equal(response.status, 502, JSON.stringify(body));
    assert.match(body.message, /502/);
    assert.ok(!body.message.includes("<!DOCTYPE"));
  });

  it("sends provider reasoning controls when thinking mode is off", async function () {
    let captured;
    globalThis.fetch = async (url, init) => {
      captured = JSON.parse(init.body);
      return Response.json({
        choices: [
          { message: { content: "otter, icon" }, finish_reason: "stop" },
        ],
      });
    };
    const response = await route.fetch(
      request(),
      env({ ...custom, thinkingMode: "off" })
    );
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(captured.enable_thinking, false);
    assert.equal(captured.reasoning_effort, "none");
    assert.deepEqual(captured.thinking, { type: "disabled" });
  });

  it("keeps low reasoning enabled instead of disabling it", async function () {
    let captured;
    globalThis.fetch = async (url, init) => {
      captured = JSON.parse(init.body);
      return Response.json({
        choices: [
          { message: { content: "otter, icon" }, finish_reason: "stop" },
        ],
      });
    };
    const response = await route.fetch(
      request(),
      env({ ...custom, thinkingMode: "low" })
    );
    assert.equal(response.status, 200);
    assert.equal(captured.reasoning_effort, "low");
    assert.equal(captured.enable_thinking, undefined);
  });

  it("reports unsupported thinking mode instead of silently disabling it", async function () {
    const bodies = [];
    globalThis.fetch = async (url, init) => {
      const payload = JSON.parse(init.body);
      bodies.push(payload);
      if (bodies.length === 1) {
        return Response.json(
          { error: { message: "Unsupported parameter: enable_thinking" } },
          { status: 400 }
        );
      }
      return Response.json({ choices: [] });
    };
    const response = await route.fetch(
      request(),
      env({ ...custom, thinkingMode: "off" })
    );
    const body = await response.json();
    assert.equal(response.status, 502, JSON.stringify(body));
    assert.equal(bodies.length, 1);
    assert.match(body.message, /不支持|思考档位/);
  });
});
