#!/usr/bin/env node

const PROXY_URL = process.env.OPENCODE_GO_RESPONSES_PROXY_URL || "http://127.0.0.1:17654";
const MODELS = [
  "deepseek-v4-flash",
  "qwen3.7-plus",
  "minimax-m3",
  "kimi-k2.7-code",
  "deepseek-v4-pro",
  "glm-5.2",
  "mimo-v2.5",
  "qwen3.7-max",
];

async function request(path, init = {}) {
  const response = await fetch(`${PROXY_URL}${path}`, init);
  const text = await response.text();
  const contentType = response.headers.get("content-type") || "";
  return {
    response,
    text,
    json: text && contentType.includes("application/json") ? JSON.parse(text) : null,
  };
}

function authHeaders() {
  const key = process.env.OPENCODE_GO_API_KEY;
  return key ? { authorization: `Bearer ${key}` } : {};
}

async function postResponse(payload) {
  return request("/v1/responses", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...authHeaders(),
    },
    body: JSON.stringify(payload),
  });
}

function assertOk(condition, message) {
  if (!condition) throw new Error(message);
}

async function smokeHealth() {
  const result = await request("/healthz", { headers: authHeaders() });
  assertOk(result.response.status === 200, `health failed: ${result.response.status} ${result.text}`);
  assertOk(result.json?.ok === true, "health did not return ok=true");
  console.error(`health ok: ${result.json.upstream}`);
}

async function smokeText(model) {
  const result = await postResponse({
    model,
    input: "Reply with exactly: ok",
    max_output_tokens: 16,
  });
  assertOk(result.response.status === 200, `${model} text failed: ${result.response.status} ${result.text}`);
  assertOk(result.json?.status === "completed", `${model} text did not complete`);
  console.error(`${model} text ok`);
}

async function smokeStreaming(model) {
  const result = await postResponse({
    model,
    stream: true,
    input: "Reply with exactly: stream-ok",
    max_output_tokens: 24,
  });
  assertOk(result.response.status === 200, `${model} stream failed: ${result.response.status} ${result.text}`);
  assertOk(result.text.includes("response.completed"), `${model} stream did not include response.completed`);
  console.error(`${model} stream ok`);
}

async function smokeTool(model) {
  const payload = {
    model,
    input: "Call the echo tool with value set to ok.",
    tools: [
      {
        type: "function",
        name: "echo",
        description: "Echo a value.",
        parameters: {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
          additionalProperties: false,
        },
      },
    ],
    tool_choice: { type: "function", name: "echo" },
  };
  let result = await postResponse(payload);
  if (
    result.response.status === 400 &&
    JSON.stringify(result.json ?? result.text).toLowerCase().includes("tool_choice")
  ) {
    result = await postResponse({
      ...payload,
      input: "You have an echo function available. Use that function now with value set to ok.",
      tool_choice: "auto",
    });
  }
  assertOk(result.response.status === 200, `${model} tool failed: ${result.response.status} ${result.text}`);
  assertOk(
    result.json?.output?.some((item) => item.type === "function_call" && item.name === "echo"),
    `${model} tool response did not include an echo function_call`,
  );
  console.error(`${model} tool ok`);
}

async function main() {
  await smokeHealth();

  if (!process.env.OPENCODE_GO_API_KEY) {
    console.error("OPENCODE_GO_API_KEY is not set; skipped live text/stream/tool/model smokes.");
    return;
  }

  await smokeText("deepseek-v4-flash");
  await smokeStreaming("deepseek-v4-flash");
  await smokeTool("deepseek-v4-flash");

  for (const model of MODELS) {
    const result = await postResponse({
      model,
      input: "Reply with exactly: model-ok",
      max_output_tokens: 16,
    });
    if (model === "qwen3.7-max") {
      assertOk(
        result.response.status === 200 || result.response.status === 400,
        `${model} returned unexpected status: ${result.response.status} ${result.text}`,
      );
      console.error(`${model} ${result.response.status === 200 ? "ok" : "explicitly unsupported"}`);
      continue;
    }
    assertOk(result.response.status === 200, `${model} failed: ${result.response.status} ${result.text}`);
    console.error(`${model} model smoke ok`);
  }
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exitCode = 1;
});
