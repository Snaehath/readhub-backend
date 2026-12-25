const { ACTION_DEFINITIONS } = require("./chatActions");

// Tool definitions shared by every provider. Keep the canonical JSON Schema here
// and derive the provider-specific shapes from it so they cannot drift apart.
const RESEARCH_DEFINITIONS = [
  {
    name: "research_news_topic",
    description:
      "Search ReadHub's saved US and India news archive and return recent articles with their text. Use for current events, named stories, people, companies, places, or 'today/latest' questions.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "2-6 specific keywords such as names, places, or topics (not a full sentence). Use \"top headlines\" for a general briefing.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "recommend_books",
    description: "Search ReadHub's public-domain book catalog by genre, subject, title, or author. Use for reading recommendations.",
    parameters: {
      type: "object",
      properties: {
        interest: {
          type: "string",
          description: "A short genre, subject, author, or title, e.g. \"horror\", \"children\", \"Jane Austen\".",
        },
      },
      required: ["interest"],
    },
  },
];

const TOOL_DEFINITIONS = [...RESEARCH_DEFINITIONS, ...ACTION_DEFINITIONS];

const openAiTools = TOOL_DEFINITIONS.map((tool) => ({
  type: "function",
  function: {
    ...tool,
    parameters: { ...tool.parameters, additionalProperties: false },
  },
}));

const toGeminiSchema = (schema) => ({
  type: schema.type.toUpperCase(),
  ...(schema.description ? { description: schema.description } : {}),
  ...(schema.enum ? { format: "enum", enum: schema.enum } : {}),
  ...(schema.items ? { items: toGeminiSchema(schema.items) } : {}),
  ...(schema.properties
    ? { properties: Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, toGeminiSchema(value)])) }
    : {}),
  ...(schema.required ? { required: schema.required } : {}),
});

const geminiTools = {
  functionDeclarations: TOOL_DEFINITIONS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: toGeminiSchema(tool.parameters),
  })),
};

module.exports = { openAiTools, geminiTools };
