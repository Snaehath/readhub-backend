const { agenticChat } = require("./aiClient");
const { executeTool, TOOL_LABELS } = require("./chatTools");
const { buildPagePrompt, buildResearchPrompt } = require("./aiPrompts");
const { addEvidence, citedEvidence } = require("./pageContext");

const MAX_TOOL_ROUNDS = 2;

/**
 * Agent loop: the model may call up to MAX_TOOL_ROUNDS tools; each result is
 * appended to one evidence list with stable citation numbers, and the final
 * turn runs without tools so the model must answer. `page` (see pageContext.js)
 * is what the reader has on screen; its stories start off the evidence list.
 */
async function runResearchAgent({ userMessage, history, page, pipeline, signal }) {
  const evidence = page ? [...page.evidence] : [];
  const events = [];
  const seenCalls = new Set();
  let prompt = page ? buildPagePrompt({ userQuestion: userMessage, page: page.about, evidence }) : userMessage;

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
    const allowTools = round < MAX_TOOL_ROUNDS;
    pipeline.status(round === 0 ? "Understanding your question" : "Writing the answer");
    const response = await agenticChat(prompt, history, { tools: allowTools, signal });
    if (response.type === "text") return { reply: response.text, evidence: citedEvidence(evidence, response.text), events };

    const { functionName, args } = response;
    const callKey = `${functionName}:${JSON.stringify(args)}`;
    if (!seenCalls.has(callKey)) {
      seenCalls.add(callKey);
      const label = `${TOOL_LABELS[functionName]} for “${args.query || args.interest}”`;
      pipeline.toolCall(functionName, label, args);
      events.push({ type: "tool_call", message: label });

      const records = await executeTool(functionName, args, { signal });
      addEvidence(evidence, records);
      const summary = records.length ? `Found ${records.length} ${functionName === "recommend_books" ? "books" : "articles"}` : "No matching records";
      pipeline.toolResult(functionName, summary);
      events.push({ type: "tool_result", message: summary });
    }
    prompt = buildResearchPrompt({ userQuestion: userMessage, page: page?.about, evidence, canSearchAgain: round + 1 < MAX_TOOL_ROUNDS });
  }
  // Unreachable: the last round runs without tools and always returns text.
  throw new Error("Agent loop ended without a reply.");
}

module.exports = { runResearchAgent };
