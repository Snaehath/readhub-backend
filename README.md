# ReadHub Backend

The Express API for ReadHub. It serves a live global news feed, retains saved US and India coverage for AI features, serves the book catalog, and handles account, chat, and report APIs.

---

## Main capabilities

- Live global news metadata search through GDELT, plus ingestion and keyword search across saved US and India articles used by AI features.
- AI assistant and article analysis with provider failover.
- AI reports built from live (GDELT, GNews) and saved reporting, with inline citations and links to their sources.
- Cookie-based authentication, chat history, books, health checks, and account lifecycle endpoints.

### On-demand AI reports

Admins can generate one-off reports in the app. `helper/reportWriter.js` turns the topic into search words and a country, searches GDELT, GNews and the saved US/India news together, lets the model drop off-topic matches, and writes from up to 6 readable sources. GDELT often refuses requests when busy, so it is retried for up to 70 seconds; if it stays busy, matching stories from the GDELT feeds cached in the last day are used instead. Each saved source records where it was found (`foundVia`). The report is an AI-written synthesis, not a replacement for publisher reporting, and includes links to source articles.

News refresh and report generation are on demand; no scheduler is configured in this repository. When a US or India feed is read (including by the home page) or refreshed and the saved copy is more than 4 hours old, the backend pulls new headlines (one run at a time, retried at most every 15 minutes after a failure). Ordinary reads do not wait for it unless the copy is over 24 hours old, and then for at most 15 seconds. Admins can still force a pull with `POST /api/news/fetch-categories/us|in`. The global feed refreshes in the background when read after 4 hours, and re-fetches from GDELT on Refresh when its cache is more than 2 minutes old. The backend retains a cron-secret-protected daily report endpoint for future automation, but nothing calls it while scheduling is disabled.

### Global news feed

`GET /api/news/world/pagination` and `GET /api/news/search/world` serve a live global feed from the GDELT DOC API (no key), with GNews as a budgeted fallback. GDELT is slow (often 10–30 s) and strictly rate-limited (one request per ~5 s, sometimes answered with a plain-text 200), so `helper/globalNews.js` never makes visitors wait on it when avoidable: results are cached in memory and in MongoDB (`feedcaches`, stale-while-revalidate: fresh for 10 minutes, then served stale up to 24 hours while a refresh runs in the background on the next request), all GDELT calls are queued 6 s apart, identical concurrent requests share one call, and a 429 triggers a 2-minute cooldown. Nothing runs on a timer (to stay within Render and MongoDB free tiers): feeds are fetched on demand, only plain feeds are persisted (searches stay in memory), and cached feeds expire after a day. Pages are fetched in batches (75 articles first, 250 when someone pages further) because GDELT has no offset pagination; responses include `hasMore`. Only a visitor waiting on an empty cache may use the GNews fallback, so background refreshes never spend the GNews quota. US and India English feeds paginate directly from the saved MongoDB collections.

---

## Project structure

```text
backend/
├── helper/
│   ├── aiClient.js       # Multi-provider AI client (Gemini → OpenRouter → NVIDIA failover)
│   ├── aiPrompts.js      # System prompts and prompt builders for every model call
│   ├── aiTools.js        # Tool schema (single source, converted for Gemini/OpenAI)
│   ├── researchAgent.js  # Chat agent loop: tool rounds, evidence, citations
│   ├── chatTools.js      # Tool implementations (news archive, book catalog)
│   ├── newsSearch.js     # Keyword search with stopwords and relevance ranking
│   ├── articleText.js    # Full-text loading with scrape-on-demand caching
│   ├── scraperAgent.js   # SSRF-safe article fetcher and text extractor
│   ├── eventPipeline.js  # Server-Sent Events writer for the chat stream
│   ├── articleInsights.js # Ask AI / Forecast generation with a 24 h cache
│   ├── globalNews.js     # GDELT feed with caching, queueing and GNews fallback
│   ├── reportWriter.js   # AI reports: plan, gather, select and write
│   ├── reporterPersonas.js # AI desk personas for reports
│   ├── httpClient.js     # Shared axios instance (timeouts, size limits, no retries)
│   ├── logger.js         # Structured JSON logs
│   ├── authMiddleware.js # JWT cookie auth, requireAuth/requireAdmin
│   └── rateLimit.js      # Per-IP and per-user limits
├── models/               # Mongoose schemas only
├── routes/               # news, books, user, chatbot (/api/ai), aiReporter (/api/ai-hub/news)
├── tests/                # node:test unit tests
└── scrapeNewsContent.js  # Maintenance job: npm run scrape:content
```

## Tech stack

Node.js, Express 5, MongoDB/Mongoose, Cheerio, Axios. Text generation fails over across Gemini → NVIDIA NIM (optional) → OpenRouter.

---

## ⚙️ Setup & Installation

1. **Clone the repository**:

   ```bash
   git clone https://github.com/Snaehath/readhub-backend.git
   cd readhub-backend
   ```

2. **Install dependencies**:

   ```bash
   npm ci
   ```

3. **Environment Variables**:
   Copy `.env.example` to `.env`. `MONGO_URI`, a `JWT_SECRET` of at least 32 bytes, and at least one of `GEMINI_API_KEY`, `NVIDIA_API_KEY`, or `OPENROUTER_API_KEY` are required. Optionally set `FRONTEND_ORIGINS` to extra frontend origins, separated by commas (requests through the frontend proxy are accepted automatically). Set provider model overrides only when needed. Keep `.env` private; it is excluded by `.gitignore`.

Text generation tries the Gemini models in `GEMINI_MODELS` (default `gemini-3.5-flash-lite,gemini-3.1-flash-lite`), then NVIDIA NIM when both `NVIDIA_API_KEY` and `NVIDIA_CHAT_MODEL` are set, and finally OpenRouter (`openrouter/free` by default). Google retires model IDs regularly; when a model returns 404, update `GEMINI_MODELS` rather than code. News research uses ranked keyword retrieval against saved articles.

The chat assistant can search twice (news archive, book catalog) and carry out actions, up to four tool rounds in all. It merges results into one evidence list with stable citation numbers, then answers without tools. Chat is limited to 30 messages and article analysis to 15 requests per user per 15 minutes; each user keeps at most 30 sessions of 60 messages.

Authentication uses a short-lived HttpOnly cookie. The frontend should call the backend through its `/api` proxy so the cookie remains first-party. In production, configure the frontend's server-side `BACKEND_API_URL`.

State-changing requests are CSRF-checked by `Origin`. A request is accepted when its origin is in `FRONTEND_ORIGINS` (or the built-in production/localhost list), when it arrives through the frontend proxy with a matching `X-Forwarded-Host` (this covers preview deploys, LAN IPs, and other ports automatically), or, outside production, from any `localhost` port. Rejections are logged as `request_origin_rejected` with the origin, so a blocked custom domain is easy to diagnose.

### Assistant actions

`helper/chatActions.js` defines what the assistant can do for a reader: change news filters, browse books, open a page, switch theme, and save news language and regions. Arguments are validated there. Preferences are saved by the backend; every other action is sent to the browser as an `action` event on the chat stream and carried out by the frontend. Keep actions harmless and reversible, because the model also reads untrusted article text: nothing here deletes data or touches the account.

### Assistant page context

`POST /api/ai/chat-stream` accepts an optional `page` describing what the reader has on screen: `{ type: "report", id }` for an AI report (its text is loaded from the database) or `{ type: "list", label, items: [{ title, by, url, publishedAt, summary }] }` for visible stories or books (at most 24, trimmed). `helper/pageContext.js` validates it and numbers list items by position so answers can cite them. Page text is passed to the model as untrusted data and is not stored; an unusable `page` is ignored.

### Ask AI and Forecast

`POST /api/ai/chat` (explain) and `POST /api/ai/futureNews` (forecast) accept a saved article (`{ id, selectedCountry }`) or a live global-feed article (`{ article: { title, url, ... } }`). The server loads the article's full text (scraping the publisher once and caching it on saved articles, since NewsAPI/GNews store only truncated text), then:

- Explain returns Markdown with What happened / Background / Why it matters / Open questions.
- Forecast returns structured JSON: outlook, a 6-month / 1-year / 3-year timeline, three scenarios with likelihood and drivers, signals to watch, and assumptions.

Results are cached per article for 24 hours (`articleinsights` collection, TTL index); cache hits are instant and do not count against the 15-per-15-minutes limit. Each request has an 8 s article-fetch budget, a 12 s per-provider AI timeout, and a 30 s overall deadline, and is cancelled if the client disconnects. Responses include `basis: "full_text" | "summary_only"` so the UI can say when only the headline was available.

### AI report personas

Reports are written by named AI desk personas (`helper/reporterPersonas.js`): Atlas (world & politics), Ledger (business), Orbit (science & tech), Pulse (health), Sideline (sports), Marquee (culture), and Dispatch for the daily edition. The persona is chosen from the source articles' categories and sets tone and editorial emphasis only. Personas are always disclosed as AI in the byline, never presented as human journalists, and are instructed never to claim interviews, travel, or personal experience. Add a persona by appending to the `PERSONAS` list in that file with its categories and style guide.

4. **Run the application**:
   - `npm run dev` for local development with hot reload.
   - `npm start` to run the production server with Node.js.

## Privacy and account lifecycle

- Chat messages, source references, likes, and bookmarks are stored in the user's MongoDB record until the user clears chat history or deletes their account.
- `DELETE /api/user/account` requires the current password. It permanently deletes the user record, including chat history and saved preferences, and clears the authentication cookie.
- There is no automatic chat-history expiration configured. MongoDB/provider backups can retain deleted records according to the retention policy configured for that database; set and document that policy in the hosting account.
- News records are pruned to the latest 50 per region during ingestion. Scraped article text is cached in those records.
- Chat history is capped at 30 sessions per user and 60 messages per session; older entries are dropped.

## Operations and deployment checklist

- Configure `MONGO_URI`, a unique `JWT_SECRET` (32+ bytes), AI provider keys, and the exact `FRONTEND_ORIGINS`; never put provider secrets in frontend variables.
- Configure database backups and periodically verify a restore. The app does not schedule or verify backups itself.
- `/health/live` checks the process and `/health/ready` checks MongoDB connectivity. Add external uptime monitoring against readiness.
- Provider calls have request timeouts and automatic provider failover. JSON logs include provider, model, failure code, and server lifecycle events without logging prompts or API keys.
- API throttles currently use an in-process store. Configure a shared rate-limit store before scaling to multiple backend instances.
- News ingestion accepts an admin request or a trusted scheduler sending `X-Cron-Secret`. News refresh runs when a saved feed is read, and report generation is manual in the current deployment. `NEWS_INGESTION_CRON_SECRET` is only needed if you later configure an external scheduler; there are no GitHub Actions workflows in this repository.
- Before release, verify frontend/backend origins, production secrets, DB connectivity and restore plan, AI failover, manual news refresh and report generation, account deletion, and health checks. Configure and verify a scheduler only if you re-enable automatic ingestion or daily editions. Run `npm test` and `npm run check` locally, and review Dependabot alerts.

The server exposes `/health/live` for process liveness and `/health/ready` for MongoDB readiness. API requests are rate-limited in-process; use a shared limiter store before running multiple backend instances.

---
