#!/usr/bin/env node

import http from "node:http";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const HOST = process.env.OPENCODE_GO_RESPONSES_PROXY_HOST || "127.0.0.1";
const PORT = Number.parseInt(process.env.OPENCODE_GO_RESPONSES_PROXY_PORT || "17654", 10);
const DEFAULT_UPSTREAM_URL =
  process.env.OPENCODE_GO_CHAT_COMPLETIONS_URL ||
  "https://opencode.ai/zen/go/v1/chat/completions";
const DEFAULT_MODEL_CAPABILITIES = Object.freeze({
  "deepseek-v4-flash": { status: "supported" },
  "qwen3.7-plus": { status: "supported" },
  "minimax-m3": { status: "supported" },
  "kimi-k2.7-code": { status: "supported" },
  "deepseek-v4-pro": { status: "supported" },
  "glm-5.2": { status: "supported" },
  "mimo-v2.5": { status: "supported" },
  "qwen3.7-max": {
    status: "unsupported",
    reason:
      "OpenCode Go qwen3.7-max has no confirmed compatible chat-completions path for this Responses proxy. Probe or override before enabling it.",
  },
});
const DEFAULT_REASONING_LEVELS = Object.freeze([
  { effort: "low", description: "Fast responses with lighter reasoning" },
  { effort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
  { effort: "high", description: "Greater reasoning depth for complex tasks" },
]);
const OMITTED_RESPONSES_TOOL_TYPES = new Set([
  "web_search",
  "web_search_preview",
  "image_generation",
  "computer_use_preview",
]);
const REASONING_CONTENT_BY_CALL_ID = new Map();
const REASONING_CONTENT_MAX_ENTRIES = 500;

function rememberReasoningContent(callId, reasoningContent) {
  if (!callId || !reasoningContent) return;
  REASONING_CONTENT_BY_CALL_ID.set(callId, reasoningContent);
  if (REASONING_CONTENT_BY_CALL_ID.size > REASONING_CONTENT_MAX_ENTRIES) {
    const oldestKey = REASONING_CONTENT_BY_CALL_ID.keys().next().value;
    REASONING_CONTENT_BY_CALL_ID.delete(oldestKey);
  }
}

function reasoningContentForCall(callId, fallback) {
  return fallback || REASONING_CONTENT_BY_CALL_ID.get(callId);
}

function json(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function error(res, statusCode, message, details) {
  json(res, statusCode, {
    error: {
      message,
      ...(details === undefined ? {} : { details }),
    },
  });
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) throw new RequestError(400, "request body must be JSON");
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new RequestError(400, "malformed JSON request", err.message);
  }
}

class RequestError extends Error {
  constructor(statusCode, message, details) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
  }
}

function createModelCapabilities(overrides = {}) {
  return new Map(
    Object.entries({ ...DEFAULT_MODEL_CAPABILITIES, ...overrides }).map(([model, capability]) => [
      model,
      { model, ...capability },
    ]),
  );
}

function modelCapabilitySummary(modelCapabilities) {
  return Object.fromEntries(
    Array.from(modelCapabilities.entries()).map(([model, capability]) => [
      model,
      {
        status: capability.status,
        ...(capability.reason ? { reason: capability.reason } : {}),
      },
    ]),
  );
}

function modelsList(modelCapabilities) {
  const models = Array.from(modelCapabilities.values()).map((capability) => ({
    id: capability.model,
    slug: capability.model,
    name: capability.model,
    display_name: capability.model,
    description: capability.reason || "OpenCode Go model served through the local Responses proxy.",
    default_reasoning_level: capability.model.includes("-pro") || capability.model.includes("-max") ? "high" : "medium",
    supported_reasoning_levels: DEFAULT_REASONING_LEVELS,
    shell_type: "shell_command",
    visibility: capability.status === "supported" ? "list" : "hide",
    supported_in_api: capability.status === "supported",
    priority: capability.status === "supported" ? 1 : 0,
    additional_speed_tiers: [],
    service_tiers: [],
    default_service_tier: null,
    availability_nux: null,
    upgrade: null,
    base_instructions: "",
    model_messages: {
      instructions_template: "{{ base_instructions }}",
      instructions_variables: {},
    },
    supports_reasoning_summaries: false,
    default_reasoning_summary: "none",
    support_verbosity: false,
    default_verbosity: "low",
    apply_patch_tool_type: "freeform",
    web_search_tool_type: "text",
    truncation_policy: { mode: "tokens", limit: 10000 },
    supports_parallel_tool_calls: true,
    supports_image_detail_original: false,
    context_window: 128000,
    max_context_window: 128000,
    comp_hash: "opencode-go-local",
    effective_context_window_percent: 95,
    experimental_supported_tools: [],
    input_modalities: ["text"],
    supports_search_tool: false,
    use_responses_lite: false,
    object: "model",
    created: 0,
    owned_by: "opencode-go",
    provider: "opencode-go",
    status: capability.status,
    ...(capability.reason ? { reason: capability.reason } : {}),
  }));
  return {
    object: "list",
    data: models,
    models,
  };
}

function assertModelSupported(model, modelCapabilities) {
  const capability = modelCapabilities.get(model);
  if (!capability) {
    throw new RequestError(400, `unsupported OpenCode Go model: ${model}`, {
      model,
      known_models: Array.from(modelCapabilities.keys()).sort(),
    });
  }
  if (capability.status !== "supported") {
    throw new RequestError(400, `unsupported OpenCode Go model: ${model}`, {
      model,
      status: capability.status,
      reason: capability.reason,
    });
  }
  return capability;
}

function normalizeTextContent(content, context) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) {
    throw new RequestError(400, `${context} content must be a string or array`);
  }

  const parts = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    if (!part || typeof part !== "object") {
      throw new RequestError(400, `${context} content includes a malformed part`);
    }

    switch (part.type) {
      case "input_text":
      case "output_text":
      case "text":
        parts.push(part.text ?? "");
        break;
      case "refusal":
        parts.push(part.refusal ?? "");
        break;
      default:
        throw new RequestError(400, `unsupported Responses content part: ${part.type || "(missing type)"}`);
    }
  }

  return parts.join("");
}

function messageFromItem(item, index) {
  if (typeof item === "string") {
    return { role: "user", content: item };
  }
  if (!item || typeof item !== "object") {
    throw new RequestError(400, `input item ${index} is malformed`);
  }

  if (item.type === "function_call_output") {
    if (!item.call_id) throw new RequestError(400, "function_call_output is missing call_id");
    return {
      role: "tool",
      tool_call_id: item.call_id,
      content: typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? ""),
    };
  }

  if (item.type === "function_call") {
    if (!item.call_id || !item.name) {
      throw new RequestError(400, "function_call input item is missing call_id or name");
    }
    const message = {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: item.call_id,
          type: "function",
          function: {
            name: responsesToolNameToChatName(item.name),
            arguments:
              typeof item.arguments === "string"
                ? item.arguments
                : JSON.stringify(item.arguments ?? {}),
          },
        },
      ],
    };
    const reasoningContent = reasoningContentForCall(item.call_id, item.reasoning_content);
    if (reasoningContent) message.reasoning_content = reasoningContent;
    return message;
  }

  const role = item.role;
  if (!role) {
    throw new RequestError(400, `input item ${index} is missing role`);
  }
  if (!["system", "developer", "user", "assistant", "tool"].includes(role)) {
    throw new RequestError(400, `unsupported message role: ${role}`);
  }

  const chatMessage = {
    role: role === "developer" ? "system" : role,
    content: normalizeTextContent(item.content ?? "", `input item ${index}`),
  };
  if (item.tool_call_id) chatMessage.tool_call_id = item.tool_call_id;
  if (item.reasoning_content) chatMessage.reasoning_content = item.reasoning_content;
  return chatMessage;
}

function responsesToolNameToChatName(name) {
  return name.includes(".") ? name.replaceAll(".", "__") : name;
}

function responsesInputToMessages(input) {
  if (typeof input === "string") return [{ role: "user", content: input }];
  if (!Array.isArray(input)) {
    throw new RequestError(400, "Responses request must include input as a string or array");
  }
  return input.map(messageFromItem);
}

function responsesToolsToChatTools(tools) {
  if (tools === undefined) return { tools: undefined, nameMap: new Map() };
  if (!Array.isArray(tools)) throw new RequestError(400, "tools must be an array");

  const chatTools = [];
  const seenNames = new Set();
  const nameMap = new Map();
  const addTool = (chatTool) => {
    const name = chatTool.function?.name;
    if (!name || seenNames.has(name)) return;
    seenNames.add(name);
    chatTools.push(chatTool);
  };
  for (const [index, tool] of tools.entries()) {
    if (!tool || typeof tool !== "object") {
      throw new RequestError(400, `tool ${index} is malformed`);
    }

    if (tool.type === "namespace") {
      if (!Array.isArray(tool.tools)) {
        throw new RequestError(400, `namespace tool ${tool.name || index} is missing tools array`);
      }
      for (const [nestedIndex, nestedTool] of tool.tools.entries()) {
        if (!nestedTool || nestedTool.type !== "function") {
          throw new RequestError(
            400,
            `unsupported nested tool type in namespace ${tool.name || index}`,
            { type: nestedTool?.type, name: nestedTool?.name, index: nestedIndex },
          );
        }
        const namespace = tool.name || "namespace";
        const upstreamName = `${namespace}__${nestedTool.name}`;
        addTool(
          chatFunctionTool(
            nestedTool,
            `${namespace} tool ${nestedIndex}`,
            tool.description,
            upstreamName,
            nestedTool.name,
          ),
        );
        nameMap.set(upstreamName, `${namespace}.${nestedTool.name}`);
      }
      continue;
    }

    if (tool.type !== "function") {
      if (OMITTED_RESPONSES_TOOL_TYPES.has(tool.type)) continue;
      if (tool.type === "custom") {
        addTool(chatCustomTool(tool, `custom tool ${index}`));
        continue;
      }
      throw new RequestError(400, `unsupported tool type: ${tool.type || "(missing type)"}`, {
        type: tool.type,
        name: tool.name,
      });
    }

    addTool(chatFunctionTool(tool, `tool ${index}`));
  }

  return { tools: chatTools, nameMap };
}

function chatCustomTool(tool, context) {
  if (!tool.name) throw new RequestError(400, `${context} is missing tool name`);
  return {
    type: "function",
    function: {
      name: responsesToolNameToChatName(tool.name),
      description:
        tool.description ||
        "Custom Codex tool. Provide the raw custom tool input in the input string field.",
      parameters: {
        type: "object",
        properties: {
          input: { type: "string" },
        },
        required: ["input"],
        additionalProperties: false,
      },
    },
  };
}

function chatFunctionTool(tool, context, namespaceDescription, upstreamName, originalName) {
  const fn = tool.function ?? tool;
  if (!fn.name) throw new RequestError(400, `${context} is missing function name`);

  const description = [
    originalName ? `Original function name: ${originalName}` : null,
    namespaceDescription,
    fn.description,
  ]
    .filter(Boolean)
    .join("\n\n");
  return {
    type: "function",
    function: {
      name: upstreamName || fn.name,
      ...(description ? { description } : {}),
      parameters: fn.parameters ?? {},
    },
  };
}

function responsesToolChoiceToChat(toolChoice) {
  if (toolChoice === undefined || toolChoice === null) return undefined;
  if (typeof toolChoice === "string") return toolChoice;
  if (toolChoice.type === "function" && toolChoice.name) {
    return { type: "function", function: { name: responsesToolNameToChatName(toolChoice.name) } };
  }
  if (toolChoice.type === "function" && toolChoice.function?.name) {
    return { type: "function", function: { name: responsesToolNameToChatName(toolChoice.function.name) } };
  }
  throw new RequestError(400, "unsupported tool_choice shape");
}

function responsesRequestToChat(body) {
  const chat = {
    model: body.model,
    messages: responsesInputToMessages(body.input),
    stream: Boolean(body.stream),
  };

  if (!chat.model) throw new RequestError(400, "request is missing model");

  const passthrough = ["temperature", "top_p", "presence_penalty", "frequency_penalty", "seed"];
  for (const key of passthrough) {
    if (body[key] !== undefined) chat[key] = body[key];
  }
  if (body.max_output_tokens !== undefined) chat.max_tokens = body.max_output_tokens;
  if (body.max_tokens !== undefined) chat.max_tokens = body.max_tokens;
  if (body.parallel_tool_calls !== undefined) chat.parallel_tool_calls = body.parallel_tool_calls;
  if (body.store !== undefined) chat.store = body.store;

  const { tools, nameMap } = responsesToolsToChatTools(body.tools);
  if (tools?.length) chat.tools = tools;
  chat._responsesToolNameMap = nameMap;

  const toolChoice = responsesToolChoiceToChat(body.tool_choice);
  if (toolChoice !== undefined) chat.tool_choice = toolChoice;

  return chat;
}

function validateChatCompletion(chat) {
  if (!chat || typeof chat !== "object") return false;
  if (!Array.isArray(chat.choices)) return false;
  const message = chat.choices[0]?.message;
  return Boolean(message && typeof message === "object");
}

function outputItemsFromChatMessage(message, toolNameMap = new Map()) {
  const output = [];
  const content = Array.isArray(message.content)
    ? message.content.map((part) => part.text ?? "").join("")
    : message.content;

  if (content) {
    output.push({
      id: `msg_${randomUUID().replaceAll("-", "")}`,
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: content, annotations: [] }],
    });
  }

  for (const call of message.tool_calls ?? []) {
    if (call.type && call.type !== "function") continue;
    const callId = call.id || `call_${randomUUID().replaceAll("-", "")}`;
    rememberReasoningContent(callId, message.reasoning_content);
    output.push({
      id: `fc_${randomUUID().replaceAll("-", "")}`,
      type: "function_call",
      status: "completed",
      call_id: callId,
      name: toolNameMap.get(call.function?.name) || call.function?.name,
      arguments: call.function?.arguments ?? "{}",
      ...(message.reasoning_content ? { reasoning_content: message.reasoning_content } : {}),
    });
  }

  return output;
}

function chatToResponse(chat, requestModel, toolNameMap = new Map()) {
  const choice = chat.choices?.[0] ?? {};
  const message = choice.message ?? { role: "assistant", content: "" };
  const now = Math.floor(Date.now() / 1000);
  return {
    id: chat.id || `resp_${randomUUID().replaceAll("-", "")}`,
    object: "response",
    created_at: now,
    status: "completed",
    model: chat.model || requestModel,
    output: outputItemsFromChatMessage(message, toolNameMap),
    parallel_tool_calls: true,
    usage: chat.usage
      ? {
          input_tokens: chat.usage.prompt_tokens ?? 0,
          output_tokens: chat.usage.completion_tokens ?? 0,
          total_tokens: chat.usage.total_tokens ?? 0,
        }
      : null,
  };
}

function writeSse(res, event, data) {
  const payload =
    data && typeof data === "object" && !Array.isArray(data) && data.type === undefined
      ? { type: event, ...data }
      : data;
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function emptyStreamingResponse(model) {
  return {
    id: `resp_${randomUUID().replaceAll("-", "")}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "in_progress",
    model,
    output: [],
  };
}

function emitTextDelta(state, res, delta) {
  if (!delta) return;
  if (!state.messageItem) {
    state.messageItem = {
      id: `msg_${randomUUID().replaceAll("-", "")}`,
      type: "message",
      status: "in_progress",
      role: "assistant",
      content: [],
    };
    state.messageContentIndex = 0;
    writeSse(res, "response.output_item.added", {
      output_index: state.outputIndex++,
      item: state.messageItem,
    });
    writeSse(res, "response.content_part.added", {
      item_id: state.messageItem.id,
      output_index: state.outputIndex - 1,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    });
  }
  state.text += delta;
  writeSse(res, "response.output_text.delta", {
    item_id: state.messageItem.id,
    output_index: state.outputIndex - 1,
    content_index: 0,
    delta,
  });
}

function accumulateToolCall(state, toolCall) {
  const index = toolCall.index ?? 0;
  const current =
    state.toolCalls.get(index) ??
    {
      id: toolCall.id || `call_${randomUUID().replaceAll("-", "")}`,
      name: "",
      arguments: "",
      outputIndex: null,
      itemId: `fc_${randomUUID().replaceAll("-", "")}`,
    };

  if (toolCall.id) current.id = toolCall.id;
  if (toolCall.function?.name) current.name += toolCall.function.name;
  if (toolCall.function?.arguments) current.arguments += toolCall.function.arguments;
  state.toolCalls.set(index, current);
  return current;
}

function accumulateReasoningContent(state, delta) {
  if (typeof delta.reasoning_content === "string") state.reasoningContent += delta.reasoning_content;
}

function emitFunctionDelta(state, res, toolCall) {
  const current = accumulateToolCall(state, toolCall);
  const responseName = state.toolNameMap.get(current.name) || current.name || toolCall.function?.name || "";
  if (current.outputIndex === null) {
    current.outputIndex = state.outputIndex++;
    writeSse(res, "response.output_item.added", {
      output_index: current.outputIndex,
      item: {
        id: current.itemId,
        type: "function_call",
        status: "in_progress",
        call_id: current.id,
        name: responseName,
        arguments: "",
      },
    });
  }
  if (toolCall.function?.arguments) {
    writeSse(res, "response.function_call_arguments.delta", {
      item_id: current.itemId,
      output_index: current.outputIndex,
      delta: toolCall.function.arguments,
    });
  }
}

function finishStream(state, res) {
  if (state.messageItem) {
    writeSse(res, "response.output_text.done", {
      item_id: state.messageItem.id,
      output_index: 0,
      content_index: 0,
      text: state.text,
    });
    writeSse(res, "response.content_part.done", {
      item_id: state.messageItem.id,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: state.text, annotations: [] },
    });
    writeSse(res, "response.output_item.done", {
      output_index: 0,
      item: {
        ...state.messageItem,
        status: "completed",
        content: [{ type: "output_text", text: state.text, annotations: [] }],
      },
    });
  }

  for (const call of state.toolCalls.values()) {
    const responseName = state.toolNameMap.get(call.name) || call.name;
    rememberReasoningContent(call.id, state.reasoningContent);
    writeSse(res, "response.function_call_arguments.done", {
      item_id: call.itemId,
      output_index: call.outputIndex,
      arguments: call.arguments || "{}",
    });
    writeSse(res, "response.output_item.done", {
      output_index: call.outputIndex,
      item: {
        id: call.itemId,
        type: "function_call",
        status: "completed",
        call_id: call.id,
        name: responseName,
        arguments: call.arguments || "{}",
        ...(state.reasoningContent ? { reasoning_content: state.reasoningContent } : {}),
      },
    });
  }

  const completed = {
    ...state.response,
    status: "completed",
    output: [
      ...(state.messageItem
        ? [
            {
              ...state.messageItem,
              status: "completed",
              content: [{ type: "output_text", text: state.text, annotations: [] }],
            },
          ]
        : []),
      ...Array.from(state.toolCalls.values()).map((call) => ({
        id: call.itemId,
        type: "function_call",
        status: "completed",
        call_id: call.id,
        name: state.toolNameMap.get(call.name) || call.name,
        arguments: call.arguments || "{}",
        ...(state.reasoningContent ? { reasoning_content: state.reasoningContent } : {}),
      })),
    ],
  };
  writeSse(res, "response.completed", { response: completed });
  res.end();
}

async function forwardNonStreaming(res, chatRequest, authHeader, upstreamUrl) {
  const { _responsesToolNameMap, ...upstreamChatRequest } = chatRequest;
  const upstream = await fetch(upstreamUrl, {
    method: "POST",
    headers: {
      authorization: authHeader,
      "content-type": "application/json",
    },
    body: JSON.stringify({ ...upstreamChatRequest, stream: false }),
  });

  const text = await upstream.text();
  if (!upstream.ok) {
    return writeUpstreamError(res, upstream.status, text, "OpenCode Go chat completions request failed");
  }

  const chat = safeJson(text);
  if (!chat) return error(res, 502, "OpenCode Go returned malformed JSON", text);
  if (!validateChatCompletion(chat)) {
    return error(res, 502, "OpenCode Go returned malformed chat completion", chat);
  }
  json(res, 200, chatToResponse(chat, chatRequest.model, _responsesToolNameMap));
}

async function forwardStreaming(res, chatRequest, authHeader, upstreamUrl) {
  const { _responsesToolNameMap, ...upstreamChatRequest } = chatRequest;
  const upstream = await fetch(upstreamUrl, {
    method: "POST",
    headers: {
      authorization: authHeader,
      "content-type": "application/json",
    },
    body: JSON.stringify({ ...upstreamChatRequest, stream: true }),
  });

  if (!upstream.ok) {
    const text = await upstream.text();
    return writeUpstreamError(res, upstream.status, text, "OpenCode Go streaming request failed");
  }
  if (!upstream.body) return error(res, 502, "OpenCode Go returned no stream body");

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
  });

  const response = emptyStreamingResponse(chatRequest.model);
  const state = {
    response,
    text: "",
    messageItem: null,
    outputIndex: 0,
    toolCalls: new Map(),
    toolNameMap: _responsesToolNameMap,
    reasoningContent: "",
  };

  writeSse(res, "response.created", { response });
  writeSse(res, "response.in_progress", { response });

  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of upstream.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const events = buffer.split("\n\n");
    buffer = events.pop() ?? "";
    for (const event of events) {
      const dataLines = event
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim());
      if (!dataLines.length) continue;
      const data = dataLines.join("\n");
      if (data === "[DONE]") {
        finishStream(state, res);
        return;
      }
      const payload = safeJson(data);
      if (!payload) continue;
      const delta = payload.choices?.[0]?.delta ?? {};
      accumulateReasoningContent(state, delta);
      emitTextDelta(state, res, delta.content);
      for (const toolCall of delta.tool_calls ?? []) {
        emitFunctionDelta(state, res, toolCall);
      }
    }
  }

  finishStream(state, res);
}

function upstreamStatusCode(statusCode, details) {
  if (statusCode === 401 || statusCode === 403) return 401;
  if (statusCode === 404) return 400;
  if (statusCode === 400) {
    const message = JSON.stringify(details ?? "").toLowerCase();
    if (message.includes("model") || message.includes("unsupported") || message.includes("support") || message.includes("capability")) {
      return 400;
    }
    return 502;
  }
  if (statusCode >= 500) return 502;
  return statusCode;
}

function writeUpstreamError(res, statusCode, text, fallbackMessage) {
  const details = safeJson(text) ?? text;
  const localStatus = upstreamStatusCode(statusCode, details);
  const message =
    localStatus === 401
      ? "OpenCode Go authentication failed"
      : localStatus === 400
        ? "OpenCode Go rejected the requested model or capability"
        : fallbackMessage;
  return error(res, localStatus, message, details);
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function handleResponses(req, res, options = {}) {
  const token = req.headers.authorization?.trim()
    ? req.headers.authorization.trim()
    : options.apiKey || process.env.OPENCODE_GO_API_KEY
      ? `Bearer ${options.apiKey || process.env.OPENCODE_GO_API_KEY}`
      : null;

  if (!token) {
    return error(res, 401, "missing Authorization header and OPENCODE_GO_API_KEY is not set");
  }

  const body = await readJson(req);
  const chatRequest = responsesRequestToChat(body);
  assertModelSupported(chatRequest.model, options.modelCapabilities || createModelCapabilities());

  if (chatRequest.stream) {
    return forwardStreaming(res, chatRequest, token, options.upstreamUrl || DEFAULT_UPSTREAM_URL);
  }
  return forwardNonStreaming(res, chatRequest, token, options.upstreamUrl || DEFAULT_UPSTREAM_URL);
}

function createProxyServer(options = {}) {
  const upstreamUrl = options.upstreamUrl || DEFAULT_UPSTREAM_URL;
  const modelCapabilities = options.modelCapabilities || createModelCapabilities(options.modelCapabilityOverrides);
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || `${HOST}:${PORT}`}`);
      if (req.method === "GET" && url.pathname === "/healthz") {
        return json(res, 200, {
          ok: true,
          upstream: upstreamUrl,
          auth: {
            available: Boolean(req.headers.authorization || options.apiKey || process.env.OPENCODE_GO_API_KEY),
            sources: {
              authorization_header: Boolean(req.headers.authorization),
              option_api_key: Boolean(options.apiKey),
              environment: Boolean(process.env.OPENCODE_GO_API_KEY),
            },
          },
          models: modelCapabilitySummary(modelCapabilities),
        });
      }
      if (req.method === "GET" && url.pathname === "/v1/models") {
        return json(res, 200, modelsList(modelCapabilities));
      }
      if (req.method === "GET" && url.pathname.startsWith("/v1/models/")) {
        const model = decodeURIComponent(url.pathname.slice("/v1/models/".length));
        const capability = modelCapabilities.get(model);
        if (!capability) return error(res, 404, `unknown OpenCode Go model: ${model}`);
        return json(res, 200, modelsList(new Map([[model, capability]])).data[0]);
      }
      if (req.method === "POST" && url.pathname === "/v1/responses") {
        return await handleResponses(req, res, { ...options, upstreamUrl, modelCapabilities });
      }

      return error(res, 404, "not found");
    } catch (err) {
      if (err instanceof RequestError) {
        return error(res, err.statusCode, err.message, err.details);
      }
      console.error(err);
      return error(res, 500, "internal proxy error", err.message);
    }
  });
}

export {
  createProxyServer,
  createModelCapabilities,
  responsesRequestToChat,
  chatToResponse,
  responsesToolNameToChatName,
};

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createProxyServer();
  server.listen(PORT, HOST, () => {
    console.error(`opencode-go-responses-proxy listening on http://${HOST}:${PORT}`);
  });
}
