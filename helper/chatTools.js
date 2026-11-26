const Books = require("../models/books");
const { searchNewsContext, extractTerms } = require("./newsSearch");
const { loadArticleText } = require("./articleText");

const NEWS_RESULTS = 5;
const NEWS_TEXT_CHARS = 1500;
const BOOK_RESULTS = 6;

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function researchNews({ query }, { signal }) {
  const articles = await searchNewsContext(query, NEWS_RESULTS);
  const texts = await Promise.all(articles.map((article) => loadArticleText(article, signal)));
  return articles.map((article, index) => ({
    kind: "news",
    title: article.title,
    publisher: article.source?.name || "Unknown publisher",
    url: article.url || "",
    publishedAt: article.publishedAt ? new Date(article.publishedAt).toISOString().slice(0, 10) : undefined,
    region: article.sourceRegion,
    text: texts[index].slice(0, NEWS_TEXT_CHARS),
  }));
}

// Generic request words that would otherwise match almost every book summary.
const BOOK_STOPWORDS = new Set(["book", "books", "read", "reading", "reads", "novel", "novels", "recommend", "recommendation",
  "recommendations", "suggest", "suggestion", "must", "best", "good", "great", "classic", "classics", "titles", "title", "pick", "picks"]);
const BOOK_FIELDS = { title: 1, authors: 1, summaries: 1, category: 1, readUrl: 1 };

async function recommendBooks({ interest }) {
  const terms = extractTerms(interest).filter((term) => !BOOK_STOPWORDS.has(term)).slice(0, 6);
  // Normalise simple plurals ("childrens" -> "children", "biographies" stays a substring match).
  const stems = terms.map((term) => term.replace(/(?<=n)s$/, ""));
  let books = [];
  if (stems.length) {
    // Category matches are the strongest signal; fill remaining slots with text matches.
    const byCategory = await Books.find({ category: { $in: stems } }).select(BOOK_FIELDS).limit(BOOK_RESULTS).lean();
    const byText = byCategory.length >= BOOK_RESULTS ? [] : await Books.find({
      _id: { $nin: byCategory.map((book) => book._id) },
      $or: stems.flatMap((term) => {
        const regex = { $regex: escapeRegex(term), $options: "i" };
        return [{ title: regex }, { "authors.name": regex }, { summaries: regex }];
      }),
    }).select(BOOK_FIELDS).limit(BOOK_RESULTS - byCategory.length).lean();
    books = [...byCategory, ...byText];
  }
  const matchedRequest = books.length > 0;
  // Give the model something real to recommend instead of an empty catalog.
  if (!matchedRequest) {
    books = await Books.aggregate([{ $sample: { size: BOOK_RESULTS } }, { $project: BOOK_FIELDS }]);
  }
  return books.map((book) => ({
    kind: "book",
    title: book.title,
    publisher: (book.authors || []).map((author) => author.name).filter(Boolean).join(", ") || "Unknown author",
    url: book.readUrl || "",
    categories: book.category || [],
    text: (book.summaries || [])[0]?.slice(0, 400) || "",
    matchedRequest,
  }));
}

const TOOL_HANDLERS = {
  research_news_topic: researchNews,
  recommend_books: recommendBooks,
};

const TOOL_LABELS = {
  research_news_topic: "Searching the news archive",
  recommend_books: "Searching the book catalog",
};

/** Run a validated tool call and return evidence records (without citation numbers). */
async function executeTool(name, args, context) {
  const handler = TOOL_HANDLERS[name];
  if (!handler) throw new Error("Unsupported AI tool requested.");
  return handler(args, context);
}

module.exports = { executeTool, TOOL_LABELS };
