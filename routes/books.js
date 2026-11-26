const express = require("express");
const httpClient = require("../helper/httpClient");
const Books = require("../models/books");
const logger = require("../helper/logger");
const { requireAdmin } = require("../helper/authMiddleware");
const { adminJobLimiter } = require("../helper/rateLimit");

const router = express.Router();
const BOOK_CATEGORIES = ["biography", "history", "science", "sports", "business", "horror", "fantasy", "children"];

// Admin: import public-domain books from Gutendex into the catalog the AI
// assistant recommends from.
router.post("/fetch/books", requireAdmin, adminJobLimiter, async (_req, res) => {
  try {
    const batches = await Promise.all(BOOK_CATEGORIES.map(async (category) => {
      const response = await httpClient.get("https://gutendex.com/books", { params: { topic: category } });
      return { category, books: response.data?.results || [] };
    }));

    const operations = batches.flatMap(({ category, books }) => books
      .map((book) => ({ book, readUrl: book.formats?.["text/html"] || book.formats?.["text/plain; charset=us-ascii"] }))
      .filter(({ book, readUrl }) => book.id && book.title && readUrl)
      .map(({ book, readUrl }) => ({
        updateOne: {
          filter: { gutenbergId: book.id },
          update: {
            $setOnInsert: {
              title: book.title,
              authors: (book.authors || []).map((author) => ({ name: author.name })),
              summaries: book.summaries || [],
              readUrl,
              coverImage: book.formats?.["image/jpeg"] || "",
              gutenbergId: book.id,
            },
            $addToSet: { category },
          },
          upsert: true,
        },
      })));
    if (operations.length) await Books.bulkWrite(operations, { ordered: false });

    return res.status(200).json({ message: `Imported books for: ${BOOK_CATEGORIES.join(", ")}`, count: operations.length });
  } catch (error) {
    logger.error("gutendex_import_failed", { code: error.response?.status || error.code || "unknown" });
    return res.status(500).json({ error: "Failed to import books." });
  }
});

router.get("/fetch/books/:category", async (req, res) => {
  const category = req.params.category.trim().toLowerCase();
  if (category !== "general" && !BOOK_CATEGORIES.includes(category)) {
    return res.status(400).json({ error: "Invalid category" });
  }
  try {
    const books = await Books.find(category === "general" ? {} : { category }).limit(20).lean();
    res.set("Cache-Control", "public, max-age=0, s-maxage=3600, stale-while-revalidate=86400");
    return res.status(200).json({ count: books.length, books });
  } catch (error) {
    logger.error("books_fetch_failed", { code: error.code || error.name || "unknown" });
    return res.status(500).json({ error: "Failed to fetch books." });
  }
});

module.exports = router;
