const { agenticChat } = require("../models/aiClient");
const { executeTool, TOOL_LABELS } = require("./chatTools");
const { buildResearchPrompt } = require("./aiPrompts");

const MAX_TOOL_ROUNDS = 2;

/**
 * Agent loop: the model may call up to MAX_TOOL_ROUNDS tools; each result is
 * appended to one evidence list with stable citation numbers, and the final
 * turn runs without tools so the model must answer.
 */
async function runResearchAgent({ userMessage, history, pipeline, signal }) {
  const evidence = [];
  const events = [];
  const seenCalls = new Set();
  let prompt = userMessage;

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
    const allowTools = round < MAX_TOOL_ROUNDS;
    pipeline.status(round === 0 ? "Understanding your question" : "Writing the answer");
    const response = await agenticChat(prompt, history, { tools: allowTools, signal });
    if (response.type === "text") return { reply: response.text, evidence, events };

    const { functionName, args } = response;
    const callKey = `${functionName}:${JSON.stringify(args)}`;
    if (!seenCalls.has(callKey)) {
      seenCalls.add(callKey);
      const label = `${TOOL_LABELS[functionName]} for “${args.query || args.interest}”`;
      pipeline.toolCall(functionName, label, args);
      events.push({ type: "tool_call", message: label });

      const records = await executeTool(functionName, args, { signal });
      for (const record of records) {
        if (record.url && evidence.some((item) => item.url === record.url)) continue;
        evidence.push({ citationNumber: evidence.length + 1, ...record });
      }
      const summary = records.length ? `Found ${records.length} ${functionName === "recommend_books" ? "books" : "articles"}` : "No matching records";
      pipeline.toolResult(functionName, summary);
      events.push({ type: "tool_result", message: summary });
    }
    prompt = buildResearchPrompt({ userQuestion: userMessage, evidence, canSearchAgain: round + 1 < MAX_TOOL_ROUNDS });
  }
  // Unreachable: the last round runs without tools and always returns text.
  throw new Error("Agent loop ended without a reply.");
}

module.exports = { runResearchAgent };
