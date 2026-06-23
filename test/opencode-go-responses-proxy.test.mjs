import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import {
  createProxyServer,
  responsesRequestToChat,
  responsesToolNameToChatName,
} from "../bin/opencode-go-responses-proxy.mjs";

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

async function withProxy(upstreamHandler, run) {
  const upstreamRequests = [];
  const upstream = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const parsed = body ? JSON.parse(body) : null;
    upstreamRequests.push({ req, body: parsed });
    await upstreamHandler(req, res, parsed);
  });
  const upstreamBaseUrl = await listen(upstream);

  const proxy = createProxyServer({
    upstreamUrl: `${upstreamBaseUrl}/zen/go/v1/chat/completions`,
    apiKey: "test-key",
  });
  const proxyBaseUrl = await listen(proxy);

  try {
    await run({ proxyBaseUrl, upstreamRequests });
  } finally {
    await close(proxy);
    await close(upstream);
  }
}

async function postJson(url, payload, headers = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  const contentType = response.headers.get("content-type") || "";
  return {
    response,
    text,
    json: text && contentType.includes("application/json") ? JSON.parse(text) : null,
  };
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

function sendSse(res, events) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

function parseSse(text) {
  return text
    .trim()
    .split("\n\n")
    .map((event) => {
      const data = event
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice("data: ".length);
      return data && data !== "[DONE]" ? JSON.parse(data) : data;
    })
    .filter(Boolean);
}

const subagentNamespaceTool = {
  type: "namespace",
  name: "multi_agent_v1",
  description: "Subagent tools.",
  tools: [
    {
      type: "function",
      name: "spawn_agent",
      description: "Spawn a subagent.",
      parameters: {
        type: "object",
        properties: {
          agent_type: { type: "string" },
          message: { type: "string" },
        },
        required: ["message"],
        additionalProperties: false,
      },
    },
    {
      type: "function",
      name: "wait_agent",
      description: "Wait for a subagent.",
      parameters: {
        type: "object",
        properties: {
          targets: { type: "array", items: { type: "string" } },
        },
        required: ["targets"],
        additionalProperties: false,
      },
    },
  ],
};

test("translates the tools Codex advertises for subagent-heavy work", () => {
  const chat = responsesRequestToChat({
    model: "deepseek-v4-flash",
    input: "Use a scout if needed.",
    tools: [
      subagentNamespaceTool,
      { type: "web_search" },
      {
        type: "function",
        name: "exec",
        description: "Run a command.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
      {
        type: "function",
        name: "exec",
        description: "Duplicate that must not go upstream.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    ],
  });

  assert.deepEqual(
    chat.tools.map((tool) => tool.function.name),
    ["multi_agent_v1__spawn_agent", "multi_agent_v1__wait_agent", "exec"],
  );
  assert.equal(chat._responsesToolNameMap.get("multi_agent_v1__spawn_agent"), "multi_agent_v1.spawn_agent");
});

test("translates Codex custom tools instead of rejecting the tool inventory", () => {
  const chat = responsesRequestToChat({
    model: "deepseek-v4-flash",
    input: "Read only.",
    tools: [
      {
        type: "custom",
        name: "apply_patch",
        description: "Apply a patch.",
      },
    ],
  });

  assert.equal(chat.tools[0].function.name, "apply_patch");
  assert.deepEqual(chat.tools[0].function.parameters, {
    type: "object",
    properties: { input: { type: "string" } },
    required: ["input"],
    additionalProperties: false,
  });
});

test("maps non-streaming text responses into Responses output", async () => {
  await withProxy(
    async (_req, res, body) => {
      assert.equal(body.stream, false);
      assert.deepEqual(body.messages, [{ role: "user", content: "Say hi." }]);
      sendJson(res, 200, {
        id: "chatcmpl_text",
        model: body.model,
        choices: [{ message: { role: "assistant", content: "hi" } }],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
      });
    },
    async ({ proxyBaseUrl }) => {
      const result = await postJson(`${proxyBaseUrl}/v1/responses`, {
        model: "deepseek-v4-flash",
        input: "Say hi.",
      });

      assert.equal(result.response.status, 200);
      assert.equal(result.json.object, "response");
      assert.equal(result.json.output[0].content[0].text, "hi");
      assert.deepEqual(result.json.usage, { input_tokens: 2, output_tokens: 1, total_tokens: 3 });
    },
  );
});

test("maps streaming text responses and completes the Responses stream", async () => {
  await withProxy(
    async (_req, res, body) => {
      assert.equal(body.stream, true);
      sendSse(res, [
        { choices: [{ delta: { content: "he" } }] },
        { choices: [{ delta: { content: "llo" } }] },
      ]);
    },
    async ({ proxyBaseUrl }) => {
      const result = await postJson(`${proxyBaseUrl}/v1/responses`, {
        model: "deepseek-v4-flash",
        stream: true,
        input: "Say hello.",
      });

      assert.equal(result.response.status, 200);
      const events = parseSse(result.text);
      assert.equal(events.at(-1).type, "response.completed");
      assert.equal(events.at(-1).response.output[0].content[0].text, "hello");
    },
  );
});

test("maps namespace tool names back on non-streaming function-call responses", async () => {
  await withProxy(
    async (_req, res, body) => {
      assert.equal(body.tools[0].function.name, "multi_agent_v1__spawn_agent");
      sendJson(res, 200, {
        id: "chatcmpl_spawn",
        model: body.model,
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_spawn",
                  type: "function",
                  function: {
                    name: "multi_agent_v1__spawn_agent",
                    arguments: "{\"agent_type\":\"opencode-scout\",\"message\":\"map files\"}",
                  },
                },
              ],
            },
          },
        ],
      });
    },
    async ({ proxyBaseUrl }) => {
      const result = await postJson(`${proxyBaseUrl}/v1/responses`, {
        model: "deepseek-v4-flash",
        input: "Spawn a scout.",
        tools: [subagentNamespaceTool],
      });

      assert.equal(result.response.status, 200);
      assert.equal(result.json.output[0].type, "function_call");
      assert.equal(result.json.output[0].name, "multi_agent_v1.spawn_agent");
      assert.equal(result.json.output[0].call_id, "call_spawn");
    },
  );
});

test("maps split streaming subagent tool-call deltas back to Responses events", async () => {
  await withProxy(
    async (_req, res, body) => {
      assert.equal(body.stream, true);
      sendSse(res, [
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_spawn",
                    type: "function",
                    function: { name: "multi_agent_v1__spawn_agent", arguments: "{\"agent_type\"" },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    function: { arguments: ":\"opencode-scout\",\"message\":\"inspect\"}" },
                  },
                ],
              },
            },
          ],
        },
      ]);
    },
    async ({ proxyBaseUrl }) => {
      const result = await postJson(`${proxyBaseUrl}/v1/responses`, {
        model: "deepseek-v4-flash",
        stream: true,
        input: "Spawn a scout.",
        tools: [subagentNamespaceTool],
      });

      assert.equal(result.response.status, 200);
      const events = parseSse(result.text);
      const completed = events.find((event) => event.type === "response.completed");
      assert.ok(completed);
      assert.equal(completed.response.output[0].name, "multi_agent_v1.spawn_agent");
      assert.equal(completed.response.output[0].arguments, "{\"agent_type\":\"opencode-scout\",\"message\":\"inspect\"}");
    },
  );
});

test("translates follow-up turns after a subagent tool result", async () => {
  await withProxy(
    async (_req, res, body) => {
      assert.deepEqual(body.messages, [
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_spawn",
              type: "function",
              function: {
                name: "multi_agent_v1__spawn_agent",
                arguments: "{\"agent_type\":\"opencode-scout\",\"message\":\"inspect\"}",
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_spawn",
          content: "{\"id\":\"agent_1\"}",
        },
        {
          role: "user",
          content: "Wait for it.",
        },
      ]);
      sendJson(res, 200, {
        id: "chatcmpl_followup",
        model: body.model,
        choices: [{ message: { role: "assistant", content: "agent_1 is running" } }],
      });
    },
    async ({ proxyBaseUrl }) => {
      const result = await postJson(`${proxyBaseUrl}/v1/responses`, {
        model: "deepseek-v4-flash",
        input: [
          {
            type: "function_call",
            call_id: "call_spawn",
            name: "multi_agent_v1.spawn_agent",
            arguments: "{\"agent_type\":\"opencode-scout\",\"message\":\"inspect\"}",
          },
          {
            type: "function_call_output",
            call_id: "call_spawn",
            output: "{\"id\":\"agent_1\"}",
          },
          {
            role: "user",
            content: [{ type: "input_text", text: "Wait for it." }],
          },
        ],
        tools: [subagentNamespaceTool],
      });

      assert.equal(result.response.status, 200);
      assert.equal(result.json.output[0].content[0].text, "agent_1 is running");
    },
  );
});

test("preserves DeepSeek reasoning_content across function-call follow-up turns", async () => {
  await withProxy(
    async (_req, res, body) => {
      if (body.messages[0].role === "user") {
        sendJson(res, 200, {
          id: "chatcmpl_reasoning",
          model: body.model,
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                reasoning_content: "I should inspect first.",
                tool_calls: [
                  {
                    id: "call_exec_reasoning",
                    type: "function",
                    function: { name: "exec", arguments: "{\"cmd\":\"rtk pwd\"}" },
                  },
                ],
              },
            },
          ],
        });
        return;
      }

      assert.equal(body.messages[0].role, "assistant");
      assert.equal(body.messages[0].reasoning_content, "I should inspect first.");
      sendJson(res, 200, {
        id: "chatcmpl_reasoning_followup",
        model: body.model,
        choices: [{ message: { role: "assistant", content: "done" } }],
      });
    },
    async ({ proxyBaseUrl }) => {
      const first = await postJson(`${proxyBaseUrl}/v1/responses`, {
        model: "deepseek-v4-flash",
        input: "Inspect.",
        tools: [
          {
            type: "function",
            name: "exec",
            parameters: { type: "object", properties: {}, additionalProperties: true },
          },
        ],
      });
      assert.equal(first.response.status, 200);
      assert.equal(first.json.output[0].reasoning_content, "I should inspect first.");

      const second = await postJson(`${proxyBaseUrl}/v1/responses`, {
        model: "deepseek-v4-flash",
        input: [
          first.json.output[0],
          { type: "function_call_output", call_id: "call_exec_reasoning", output: "cwd" },
        ],
      });
      assert.equal(second.response.status, 200);
      assert.equal(second.json.output[0].content[0].text, "done");
    },
  );
});

test("keeps normal function tools usable for shell-heavy developer tasks", async () => {
  await withProxy(
    async (_req, res, body) => {
      assert.equal(body.tools[0].function.name, "exec");
      sendJson(res, 200, {
        id: "chatcmpl_exec",
        model: body.model,
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_exec",
                  type: "function",
                  function: {
                    name: "exec",
                    arguments: "{\"cmd\":\"rtk rg --files\"}",
                  },
                },
              ],
            },
          },
        ],
      });
    },
    async ({ proxyBaseUrl }) => {
      const result = await postJson(`${proxyBaseUrl}/v1/responses`, {
        model: "deepseek-v4-flash",
        input: "List files.",
        tools: [
          {
            type: "function",
            name: "exec",
            description: "Run a command.",
            parameters: {
              type: "object",
              properties: { cmd: { type: "string" } },
              required: ["cmd"],
              additionalProperties: false,
            },
          },
        ],
      });

      assert.equal(result.response.status, 200);
      assert.equal(result.json.output[0].name, "exec");
      assert.equal(result.json.output[0].arguments, "{\"cmd\":\"rtk rg --files\"}");
    },
  );
});

test("returns a clear error for unsupported Responses input parts", async () => {
  await withProxy(
    async () => assert.fail("upstream should not be called"),
    async ({ proxyBaseUrl, upstreamRequests }) => {
      const result = await postJson(`${proxyBaseUrl}/v1/responses`, {
        model: "deepseek-v4-flash",
        input: [
          {
            role: "user",
            content: [{ type: "input_image", image_url: "file:///tmp/screenshot.png" }],
          },
        ],
      });

      assert.equal(result.response.status, 400);
      assert.match(result.json.error.message, /unsupported Responses content part/);
      assert.equal(upstreamRequests.length, 0);
    },
  );
});

test("fails unsupported qwen3.7-max before calling upstream", async () => {
  await withProxy(
    async () => assert.fail("upstream should not be called"),
    async ({ proxyBaseUrl, upstreamRequests }) => {
      const result = await postJson(`${proxyBaseUrl}/v1/responses`, {
        model: "qwen3.7-max",
        input: "hello",
      });

      assert.equal(result.response.status, 400);
      assert.match(result.json.error.message, /unsupported OpenCode Go model: qwen3\.7-max/);
      assert.match(result.json.error.details.reason, /no confirmed compatible/);
      assert.equal(upstreamRequests.length, 0);
    },
  );
});

test("maps upstream auth errors to local 401", async () => {
  await withProxy(
    async (_req, res) => {
      sendJson(res, 403, { error: { message: "bad key" } });
    },
    async ({ proxyBaseUrl }) => {
      const result = await postJson(`${proxyBaseUrl}/v1/responses`, {
        model: "deepseek-v4-flash",
        input: "hello",
      });

      assert.equal(result.response.status, 401);
      assert.match(result.json.error.message, /authentication failed/);
    },
  );
});

test("maps upstream model errors to local 400 without calling them auth failures", async () => {
  await withProxy(
    async (_req, res) => {
      sendJson(res, 400, { error: { message: "unsupported model capability" } });
    },
    async ({ proxyBaseUrl }) => {
      const result = await postJson(`${proxyBaseUrl}/v1/responses`, {
        model: "deepseek-v4-flash",
        input: "hello",
      });

      assert.equal(result.response.status, 400);
      assert.match(result.json.error.message, /model or capability/);
      assert.doesNotMatch(result.json.error.message, /auth/i);
    },
  );
});

test("maps malformed upstream chat completions to 502", async () => {
  await withProxy(
    async (_req, res) => {
      sendJson(res, 200, { id: "not_a_chat_completion" });
    },
    async ({ proxyBaseUrl }) => {
      const result = await postJson(`${proxyBaseUrl}/v1/responses`, {
        model: "deepseek-v4-flash",
        input: "hello",
      });

      assert.equal(result.response.status, 502);
      assert.match(result.json.error.message, /malformed chat completion/);
    },
  );
});

test("health reports upstream auth availability and model capabilities without secrets", async () => {
  await withProxy(
    async () => assert.fail("upstream should not be called"),
    async ({ proxyBaseUrl }) => {
      const response = await fetch(`${proxyBaseUrl}/healthz`);
      const body = await response.json();

      assert.equal(response.status, 200);
      assert.equal(body.ok, true);
      assert.equal(body.auth.available, true);
      assert.equal(body.auth.sources.option_api_key, true);
      assert.equal(body.models["deepseek-v4-flash"].status, "supported");
      assert.equal(body.models["qwen3.7-max"].status, "unsupported");
      assert.doesNotMatch(JSON.stringify(body), /test-key/);
    },
  );
});

test("serves model metadata from the local capability registry", async () => {
  await withProxy(
    async () => assert.fail("upstream should not be called"),
    async ({ proxyBaseUrl }) => {
      const listResponse = await fetch(`${proxyBaseUrl}/v1/models?client_version=0.142.0`);
      const list = await listResponse.json();

      assert.equal(listResponse.status, 200);
      assert.equal(list.object, "list");
      assert.ok(list.data.some((model) => model.id === "deepseek-v4-flash" && model.status === "supported"));
      assert.ok(
        list.models.some(
          (model) => model.id === "deepseek-v4-flash" && model.slug === "deepseek-v4-flash" && model.status === "supported",
        ),
      );
      assert.ok(list.data.some((model) => model.id === "qwen3.7-max" && model.status === "unsupported"));

      const detailResponse = await fetch(`${proxyBaseUrl}/v1/models/deepseek-v4-flash`);
      const detail = await detailResponse.json();
      assert.equal(detailResponse.status, 200);
      assert.equal(detail.id, "deepseek-v4-flash");
      assert.equal(detail.slug, "deepseek-v4-flash");
      assert.equal(detail.display_name, "deepseek-v4-flash");
      assert.equal(detail.object, "model");
    },
  );
});

test("uses chat-safe names for explicit namespace tool choices", () => {
  assert.equal(responsesToolNameToChatName("multi_agent_v1.spawn_agent"), "multi_agent_v1__spawn_agent");
  const chat = responsesRequestToChat({
    model: "deepseek-v4-flash",
    input: "Spawn a scout.",
    tools: [subagentNamespaceTool],
    tool_choice: { type: "function", name: "multi_agent_v1.spawn_agent" },
  });

  assert.deepEqual(chat.tool_choice, {
    type: "function",
    function: { name: "multi_agent_v1__spawn_agent" },
  });
});
