const { GoogleGenerativeAI } = require("@google/generative-ai");
const httpClient = require("./httpClient");
const { geminiTools, openAiTools } = require("./aiTools");
const { isAction } = require("./chatActions");
const { CHAT_SYSTEM_PROMPT } = require("./aiPrompts");
const logger = require("./logger");

const GEMINI_API_KEY = process.env.GEMINI_API_KEY?.trim();
const NVIDIA_API_KEY = process.env.NVIDIA_API_KEY?.trim();
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY?.trim();
// Google retires model IDs regularly; override with a comma-separated GEMINI_MODELS.
const GEMINI_MODELS = (process.env.GEMINI_MODELS || "gemini-3.5-flash-lite,gemini-3.1-flash-lite")
  .split(",").map((model) => model.trim()).filter(Boolean);
// NIM's catalog changes often and keys differ in model access, so it is only
// used when a model is configured explicitly.
const NVIDIA_CHAT_MODEL = process.env.NVIDIA_CHAT_MODEL?.trim();
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || "openrouter/free";
const REQUEST_TIMEOUT_MS = 30000;
// Reasoning models (e.g. gpt-oss) spend part of this budget on hidden reasoning,
// so a small cap can leave the visible answer empty.
const DEFAULT_MAX_TOKENS = 4096;
const MAX_HISTORY_MESSAGES = 8;
const MAX_HISTORY_CHARS = 2500;

const genAI = GEMINI_API_KEY ? new GoogleGenerativeAI(GEMINI_API_KEY) : null;

// Collapse stored chat messages into alternating user/assistant turns that every
// provider accepts, starting with a user turn.
function normalizeHistory(history = []) {
  const normalized = [];
  for (const item of Array.isArray(history) ? history : []) {
    if (!item || typeof item.message !== "string" || !item.message.trim()) continue;
    const role = item.sender === "user" ? "user" : "assistant";
    const content = item.message.slice(0, MAX_HISTORY_CHARS);
    const previous = normalized[normalized.length - 1];
    if (previous?.role === role) {
      previous.content = `${previous.content}\n${content}`.slice(-MAX_HISTORY_CHARS);
    } else {
      normalized.push({ role, content });
    }
  }
  const recent = normalized.slice(-MAX_HISTORY_MESSAGES);
  while (recent[0]?.role === "assistant") recent.shift();
  // The new prompt is a user turn, so the history must end on an assistant turn.
  if (recent[recent.length - 1]?.role === "user") recent.pop();
  return recent;
}

// One turn may ask for several things at once ("dark mode and business news").
const MAX_CALLS_PER_TURN = 4;
const toToolCalls = (calls) => ({ type: "tool_call", calls: calls.slice(0, MAX_CALLS_PER_TURN).map(({ name, args }) => toToolCall(name, args)) });

function toToolCall(name, args) {
  if (name === "research_news_topic" && typeof args?.query === "string" && args.query.trim()) {
    return { functionName: name, args: { query: args.query.trim().slice(0, 200) } };
  }
  if (name === "recommend_books" && typeof args?.interest === "string" && args.interest.trim()) {
    return { functionName: name, args: { interest: args.interest.trim().slice(0, 120) } };
  }
  // Actions validate their own arguments, so a bad one can be explained to the reader.
  if (isAction(name)) return { functionName: name, args: args && typeof args === "object" ? args : {} };
  throw new Error("Provider returned an unsupported tool call.");
}

async function chatWithGemini(modelName, request) {
  const { prompt, history, allowTools, jsonMode, system, signal, maxTokens, timeoutMs } = request;
  // Gemini 3 models are tuned for the default temperature; only cap output size.
  const modelConfig = {
    model: modelName,
    systemInstruction: system,
    generationConfig: {
      maxOutputTokens: maxTokens,
      ...(jsonMode ? { responseMimeType: "application/json" } : {}),
    },
    ...(allowTools ? { tools: [geminiTools] } : {}),
  };
  const model = genAI.getGenerativeModel(modelConfig, { timeout: timeoutMs });
  const chat = model.startChat({
    history: history.map((message) => ({
      role: message.role === "user" ? "user" : "model",
      parts: [{ text: message.content }],
    })),
  });
  const { response } = await chat.sendMessage(prompt, { signal });
  const calls = response.functionCalls();
  if (calls?.length) return toToolCalls(calls);

  const text = response.text();
  if (typeof text !== "string" || !text.trim()) throw new Error("Gemini returned an empty response.");
  return { type: "text", text };
}

async function chatWithOpenAiCompatible({ provider, endpoint, key, model, extraHeaders }, request) {
  const { prompt, history, allowTools, jsonMode, system, signal, maxTokens, timeoutMs } = request;
  const payload = {
    model,
    messages: [{ role: "system", content: system }, ...history, { role: "user", content: prompt }],
    max_tokens: maxTokens,
    temperature: 0.3,
    stream: false,
    ...(allowTools ? { tools: openAiTools, tool_choice: "auto" } : {}),
    ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
  };

  const response = await httpClient.post(endpoint, payload, {
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...extraHeaders },
    timeout: timeoutMs,
    signal,
  });
  const message = response.data?.choices?.[0]?.message;
  if (message?.tool_calls?.length) {
    return toToolCalls(message.tool_calls.map((toolCall) => {
      try {
        return { name: toolCall.function?.name, args: JSON.parse(toolCall.function?.arguments || "{}") };
      } catch (_error) {
        throw new Error(`${provider} returned malformed tool arguments.`);
      }
    }));
  }
  if (typeof message?.content !== "string" || !message.content.trim()) {
    throw new Error(`${provider} returned an empty response.`);
  }
  return { type: "text", text: message.content };
}

const providers = [
  ...(genAI
    ? GEMINI_MODELS.map((model) => ({ name: "Gemini", model, run: (request) => chatWithGemini(model, request) }))
    : []),
  ...(NVIDIA_API_KEY && NVIDIA_CHAT_MODEL
    ? [{
        name: "NVIDIA NIM",
        model: NVIDIA_CHAT_MODEL,
        run: (request) => chatWithOpenAiCompatible({
          provider: "NVIDIA NIM",
          endpoint: "https://integrate.api.nvidia.com/v1/chat/completions",
          key: NVIDIA_API_KEY,
          model: NVIDIA_CHAT_MODEL,
        }, request),
      }]
    : []),
  ...(OPENROUTER_API_KEY
    ? [{
        name: "OpenRouter",
        model: OPENROUTER_MODEL,
        run: (request) => chatWithOpenAiCompatible({
          provider: "OpenRouter",
          endpoint: "https://openrouter.ai/api/v1/chat/completions",
          key: OPENROUTER_API_KEY,
          model: OPENROUTER_MODEL,
          extraHeaders: { "X-Title": "ReadHub" },
        }, request),
      }]
    : []),
];

/**
 * Run one model turn, failing over across configured providers in order.
 * Returns { type: "text", text } or { type: "tool_call", calls: [{ functionName, args }] }.
 *
 * @param {string} prompt
 * @param {Array<{sender: string, message: string}>} history stored chat messages
 * @param {{ tools?: boolean, jsonMode?: boolean, system?: string, signal?: AbortSignal, maxTokens?: number, providerTimeoutMs?: number }} options
 *   providerTimeoutMs caps each provider attempt so a hung provider cannot use up
 *   the caller's whole deadline (pass an AbortSignal for the overall deadline).
 */
async function agenticChat(prompt, history = [], options = {}) {
  if (providers.length === 0) throw new Error("No text-generation provider is configured.");
  const request = {
    prompt,
    history: normalizeHistory(history),
    allowTools: options.tools !== false,
    jsonMode: options.jsonMode === true,
    system: options.system || CHAT_SYSTEM_PROMPT(),
    signal: options.signal,
    maxTokens: options.maxTokens || DEFAULT_MAX_TOKENS,
    timeoutMs: Math.min(options.providerTimeoutMs || REQUEST_TIMEOUT_MS, REQUEST_TIMEOUT_MS),
  };

  const failures = [];
  for (const provider of providers) {
    try {
      return await provider.run(request);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const code = error.response?.status || error.status || error.code || error.name || "unknown";
      failures.push(`${provider.name}/${provider.model}:${code}`);
      logger.warn("ai_provider_failed", { provider: provider.name, model: provider.model, code });
    }
  }

  const error = new Error(`All configured AI providers failed: ${failures.join(", ")}`);
  error.code = "AI_PROVIDERS_EXHAUSTED";
  throw error;
}

/** Parse a JSON object from model output, tolerating Markdown fences or preambles. */
function parseJsonObject(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return JSON.parse(start >= 0 && end > start ? text.slice(start, end + 1) : text);
}

/**
 * Ask for a JSON object and check it with `validate`. Models now and then return
 * cut-off or malformed JSON, so a bad answer is asked for again.
 */
async function agenticJson(prompt, { validate = () => true, attempts = 3, ...options } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const { text } = await agenticChat(prompt, [], { ...options, tools: false, jsonMode: true });
    try {
      const value = parseJsonObject(text);
      if (value && typeof value === "object" && validate(value)) return value;
    } catch {
      // Not valid JSON; try again below.
    }
    logger.warn("ai_json_invalid", { attempt, chars: text.length });
  }
  const error = new Error("The AI provider kept returning unusable JSON.");
  error.code = "AI_INVALID_JSON";
  throw error;
}

module.exports = { agenticChat, agenticJson, parseJsonObject, normalizeHistory };
