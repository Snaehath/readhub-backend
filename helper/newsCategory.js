// Lightweight topic tagging for articles whose provider has no category
// (GDELT under "All"). Keyword scoring on the headline (counted double) and the
// summary; ties go to the earlier category. English keywords only, so other
// languages usually stay untagged rather than getting a wrong tag.

const KEYWORDS = {
  politics: [
    "election", "elections", "vote", "voters", "voting", "parliament", "senate", "congress", "minister", "ministers",
    "president", "prime minister", "government", "opposition", "political party", "lawmakers", "legislation", "policy",
    "campaign", "diplomat", "diplomatic", "sanctions", "treaty", "cabinet", "governor", "mayor", "referendum", "coalition",
    "white house", "kremlin", "nato", "national security", "security threats", "defence minister", "un security council", "foreign minister", "defence", "defense", "military", "troops",
  ],
  business: [
    "economy", "economic", "market", "markets", "stocks", "stock", "shares", "investors", "investment", "inflation",
    "interest rate", "interest rates", "central bank", "gdp", "revenue", "profit", "profits", "earnings", "startup",
    "company", "companies", "merger", "acquisition", "ipo", "trade", "tariff", "tariffs", "exports", "imports", "bank",
    "banks", "oil prices", "crypto", "bitcoin", "unemployment", "jobs report", "retail", "ceo",
  ],
  technology: [
    "technology", "tech", "software", "app", "apps", "ai", "artificial intelligence", "chatbot", "smartphone", "iphone",
    "android", "google", "apple", "microsoft", "meta", "openai", "nvidia", "chip", "chips", "semiconductor", "cyber",
    "cybersecurity", "hackers", "hack", "data breach", "internet", "5g", "cloud", "robot", "robotics", "digital",
    "algorithm", "startup", "gadget", "electric vehicle", "tesla", "whatsapp", "telecom", "esim",
  ],
  health: [
    "health", "hospital", "hospitals", "doctor", "doctors", "patients", "disease", "virus", "outbreak", "vaccine",
    "vaccines", "cancer", "covid", "flu", "medical", "medicine", "drug", "drugs", "mental health", "world health organization", "pandemic",
    "infection", "diabetes", "obesity", "nutrition", "surgery", "clinic", "healthcare", "dengue", "malaria",
  ],
  sports: [
    "match", "tournament", "league", "cup", "championship", "football", "soccer", "cricket", "tennis", "basketball",
    "nba", "nfl", "fifa", "olympic", "olympics", "goals", "coach", "player", "players", "season",
    "semifinal", "wicket", "innings", "premier league", "grand prix", "f1", "golf", "rugby", "boxing", "medal",
    "stadium", "transfer", "clubs",
  ],
  science: [
    "science", "scientists", "research", "researchers", "study", "space", "nasa", "isro", "rocket", "satellite",
    "planet", "mars", "moon", "astronomers", "telescope", "climate", "climate change", "species", "fossil", "dinosaur",
    "physics", "biology", "chemistry", "ocean", "earthquake", "volcano", "environment", "emissions", "wildlife",
    "experiment", "discovery", "genetic", "dna",
  ],
  entertainment: [
    "film", "films", "movie", "movies", "box office", "actor", "actress", "celebrity", "music", "album", "song",
    "singer", "concert", "netflix", "streaming", "web series", "tv show", "television", "hollywood", "bollywood",
    "festival", "award", "awards", "oscar", "oscars", "grammy", "premiere", "trailer", "director", "fashion",
  ],
};

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// One regex per category with word boundaries, so "ai" doesn't match "said".
const PATTERNS = Object.entries(KEYWORDS).map(([category, words]) => [
  category,
  new RegExp(`\\b(?:${words.map(escapeRegex).join("|")})\\b`, "gi"),
]);

const countMatches = (pattern, text) => (text ? (text.match(pattern) || []).length : 0);

/**
 * Best-guess topic for a headline and summary, or null when nothing clearly
 * applies (needs at least one headline hit or two summary hits).
 */
function inferCategory(title = "", description = "") {
  let best = null;
  let bestScore = 0;
  for (const [category, pattern] of PATTERNS) {
    const score = countMatches(pattern, title) * 2 + countMatches(pattern, description);
    if (score > bestScore) {
      best = category;
      bestScore = score;
    }
  }
  return bestScore >= 2 ? best : null;
}

module.exports = { inferCategory };
