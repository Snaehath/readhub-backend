const { agenticChat } = require("./aiClient");
const { executeTool, TOOL_LABELS } = require("./chatTools");
const { isAction, runAction, currentPreferences, describePreferences } = require("./chatActions");
const { CHAT_SYSTEM_PROMPT, buildActionPrompt, buildPagePrompt, buildResearchPrompt } = require("./aiPrompts");
const { addEvidence, citedEvidence } = require("./pageContext");

const MAX_TOOL_ROUNDS = 4;
const MAX_SEARCHES = 2;

/**
 * Agent loop: the model may look things up (up to MAX_SEARCHES times) and carry
 * out actions for the reader, MAX_TOOL_ROUNDS in all. Search results are appended
 * to one evidence list with stable citation numbers, and the final turn runs
 * without tools so the model must answer. `page` (see pageContext.js) is what the
 * reader has on screen; its stories start off the evidence list. `reader` is
 * { userId, preferences } and is kept up to date by actions that change it.
 */
async function runResearchAgent({ userMessage, history, page, reader, pipeline, signal }) {
  const evidence = page ? [...page.evidence] : [];
  const events = [];
  const actions = [];
  const seenCalls = new Set();
  let searches = 0;
  let prompt = page ? buildPagePrompt({ userQuestion: userMessage, page: page.about, evidence }) : userMessage;

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
    const allowTools = round < MAX_TOOL_ROUNDS && searches < MAX_SEARCHES;
    pipeline.status(round === 0 ? "Understanding your question" : "Writing the answer");
    const system = CHAT_SYSTEM_PROMPT({ settings: describePreferences(currentPreferences(reader.preferences)) });
    const response = await agenticChat(prompt, history, { tools: allowTools, system, signal });
    if (response.type === "text") return { reply: response.text, evidence: citedEvidence(evidence, response.text), events };

    let progressed = false;
    for (const { functionName, args } of response.calls) {
      const callKey = `${functionName}:${JSON.stringify(args)}`;
      if (seenCalls.has(callKey)) continue;
      seenCalls.add(callKey);
      if (isAction(functionName)) {
        const { ok, message, action } = await runAction(functionName, args, reader);
        actions.push({ ok, change: message });
        if (action) pipeline.action(message, action);
        events.push({ type: "tool_result", message });
      } else {
        if (searches >= MAX_SEARCHES) continue;
        searches += 1;
        const label = `${TOOL_LABELS[functionName]} for “${args.query || args.interest}”`;
        pipeline.toolCall(functionName, label, args);
        events.push({ type: "tool_call", message: label });

        const records = await executeTool(functionName, args, { signal });
        addEvidence(evidence, records);
        const summary = records.length ? `Found ${records.length} ${functionName === "recommend_books" ? "books" : "articles"}` : "No matching records";
        pipeline.toolResult(functionName, summary);
        events.push({ type: "tool_result", message: summary });
      }
      progressed = true;
    }
    // Only repeated calls means the model has nothing new to do, so make it answer.
    if (!progressed) searches = MAX_SEARCHES;
    const canContinue = round + 1 < MAX_TOOL_ROUNDS && searches < MAX_SEARCHES;
    const context = { userQuestion: userMessage, page: page?.about, evidence, actions };
    prompt = events.some((event) => event.type === "tool_call")
      ? buildResearchPrompt({ ...context, canSearchAgain: canContinue })
      : buildActionPrompt({ ...context, canContinue });
  }
  // Unreachable: the last round runs without tools and always returns text.
  throw new Error("Agent loop ended without a reply.");
}

module.exports = { runResearchAgent };
