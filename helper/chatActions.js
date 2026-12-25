const User = require("../models/user");
const { isValidCountry, isValidLanguage } = require("./globalNews");

// Things the assistant can do for the reader. Each one is harmless and easy to
// reverse: there is deliberately nothing here that deletes data or touches the
// account. Page and article text the model reads is untrusted, so every argument
// is validated before anything happens.
//
// Preferences are saved here; the rest only changes what the browser shows, so
// the validated action is sent to the page to carry out.

const NEWS_CATEGORIES = ["all", "technology", "business", "politics", "health", "sports", "science", "entertainment"];
const BOOK_SUBJECTS = ["all", "history", "business", "health", "sports", "science", "horror", "children"];
const PERIODS = { any: "any time", "24h": "past 24 hours", "7d": "past week", "30d": "past month" };
const SORTS = { latest: "newest first", oldest: "oldest first" };
const THEMES = ["light", "dark", "system"];
const PAGES = { home: "the home page", news: "News", books: "Books", ai_reports: "AI Reports", profile: "your profile" };
const MY_REGIONS = "mine";
const MAX_REGIONS = 10;
const DEFAULT_PREFERENCES = { language: "en", regions: ["world"] };

const REGION_CODES = 'lowercase two-letter ISO country code such as "in", "us" or "gb", or "world" for global news';

const ACTION_DEFINITIONS = [
  {
    name: "show_news",
    description:
      "Open the News page with the filters the reader asked for, or change the filters there. Use when they ask to see, show, switch to, filter or search news on the page, not when they ask you a question about the news. Filters you leave out stay as they are.",
    parameters: {
      type: "object",
      properties: {
        category: { type: "string", enum: NEWS_CATEGORIES },
        region: { type: "string", description: `One ${REGION_CODES}, or "${MY_REGIONS}" for all of the reader's saved regions together.` },
        period: { type: "string", enum: Object.keys(PERIODS), description: "How recent the stories should be." },
        sort: { type: "string", enum: Object.keys(SORTS) },
        search: { type: "string", description: "Words to search headlines for. Only for a named subject no category covers." },
        clear_others: { type: "boolean", description: "True to reset every filter not given here, for example when they ask to start over or for a new subject while an old search is on." },
      },
    },
  },
  {
    name: "show_books",
    description: "Open the Books page on a subject or search. Use when they ask to see or browse books on the page, not when they want a recommendation from you.",
    parameters: {
      type: "object",
      properties: {
        subject: { type: "string", enum: BOOK_SUBJECTS },
        search: { type: "string", description: "Title, author or topic to search for." },
      },
    },
  },
  {
    name: "update_news_preferences",
    description:
      "Save the reader's news language or regions to their profile for every visit. Use when they ask to change, add or remove a preference, setting, language or region they follow. The news language can only be changed here.",
    parameters: {
      type: "object",
      properties: {
        language: { type: "string", description: 'Two-letter language code such as "en", "hi" or "fr".' },
        add_regions: { type: "array", items: { type: "string" }, description: `Regions to add, each a ${REGION_CODES}.` },
        remove_regions: { type: "array", items: { type: "string" }, description: "Regions to remove." },
        only_regions: { type: "array", items: { type: "string" }, description: "Replace all saved regions with exactly these." },
      },
    },
  },
  {
    name: "change_theme",
    description: "Switch ReadHub between light and dark mode, or follow the device.",
    parameters: { type: "object", properties: { theme: { type: "string", enum: THEMES } }, required: ["theme"] },
  },
  {
    name: "open_page",
    description: "Take the reader to a page of ReadHub. Username, avatar and account deletion are on the profile page and can only be changed there by the reader.",
    parameters: { type: "object", properties: { page: { type: "string", enum: Object.keys(PAGES) } }, required: ["page"] },
  },
];

class ActionError extends Error {}

const regionNames = new Intl.DisplayNames(["en"], { type: "region" });
const languageNames = new Intl.DisplayNames(["en"], { type: "language" });
const regionName = (code) => (code === "world" ? "Global" : code === MY_REGIONS ? "all your regions" : regionNames.of(code.toUpperCase()));
const languageName = (code) => languageNames.of(code);
const listNames = (names) => new Intl.ListFormat("en").format(names);

const given = (value) => value !== undefined && value !== null && value !== "";
const lower = (value) => String(value).trim().toLowerCase();

function oneOf(value, allowed, label) {
  if (!given(value)) return undefined;
  const choice = lower(value);
  if (!allowed.includes(choice)) throw new ActionError(`"${String(value).slice(0, 40)}" is not an available ${label}. Available: ${allowed.join(", ")}.`);
  return choice;
}

function regionList(value) {
  if (!given(value)) return [];
  const codes = [...new Set((Array.isArray(value) ? value : [value]).map(lower))];
  const unknown = codes.filter((code) => !isValidCountry(code));
  if (unknown.length) throw new ActionError(`ReadHub has no news region for ${unknown.map((code) => `"${code.slice(0, 40)}"`).join(", ")}.`);
  return codes;
}

const searchText = (value) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 100) : "");
const capitalise = (value) => value.charAt(0).toUpperCase() + value.slice(1);

function currentPreferences(preferences) {
  return {
    language: preferences?.language || DEFAULT_PREFERENCES.language,
    regions: preferences?.regions?.length ? [...preferences.regions] : [...DEFAULT_PREFERENCES.regions],
  };
}

const describePreferences = ({ language, regions }) => `${languageName(language)}; regions: ${listNames(regions.map(regionName))}`;

/** Apply an update_news_preferences call to the saved preferences. Pure, so it is easy to test. */
function nextPreferences(current, args) {
  const language = given(args.language) ? lower(args.language) : current.language;
  if (language === "all" || !isValidLanguage(language)) throw new ActionError(`"${language.slice(0, 40)}" is not an available news language.`);
  const only = regionList(args.only_regions);
  const removed = regionList(args.remove_regions);
  const regions = [...new Set([...(only.length ? only : current.regions), ...regionList(args.add_regions)])].filter((code) => !removed.includes(code));
  if (regions.length === 0) throw new ActionError("At least one region has to stay selected.");
  if (regions.length > MAX_REGIONS) throw new ActionError(`Only ${MAX_REGIONS} regions can be saved; one has to be removed first.`);
  return { language, regions };
}

const HANDLERS = {
  show_news(args, { preferences }) {
    const filters = {
      category: oneOf(args.category, NEWS_CATEGORIES, "news category"),
      period: oneOf(args.period, Object.keys(PERIODS), "time period"),
      sort: oneOf(args.sort, Object.keys(SORTS), "sort order"),
    };
    if (given(args.region)) {
      const region = lower(args.region);
      if (region === MY_REGIONS) {
        if (preferences.regions.filter((code) => code !== "world").length < 2) throw new ActionError("They follow fewer than two countries, so there is no combined view.");
        filters.region = region;
      } else [filters.region] = regionList(region);
    }
    // An empty search is meaningful here: it clears the search box.
    if (typeof args.search === "string") filters.search = searchText(args.search);
    const details = [
      filters.search && `“${filters.search}”`,
      filters.search === "" && "search cleared",
      filters.category && (filters.category === "all" ? "all topics" : capitalise(filters.category)),
      filters.region && regionName(filters.region),
      filters.period && PERIODS[filters.period],
      filters.sort && SORTS[filters.sort],
    ].filter(Boolean);
    const reset = args.clear_others === true;
    return {
      message: details.length ? `News: ${details.join(" · ")}` : reset ? "News filters cleared" : "Opened News",
      action: { type: "news", filters, reset },
    };
  },

  show_books(args) {
    const subject = oneOf(args.subject, BOOK_SUBJECTS, "book subject");
    const search = searchText(args.search);
    const details = [search && `“${search}”`, subject && (subject === "all" ? "all subjects" : capitalise(subject))].filter(Boolean);
    return { message: details.length ? `Books: ${details.join(" · ")}` : "Opened Books", action: { type: "books", subject, search } };
  },

  async update_news_preferences(args, reader) {
    const previous = currentPreferences(reader.preferences);
    const preferences = nextPreferences(previous, args);
    if (preferences.language === previous.language && preferences.regions.join() === previous.regions.join()) {
      return { message: `Already set to ${describePreferences(previous)}` };
    }
    const saved = await User.updateOne({ _id: reader.userId }, { $set: { preferences: { ...preferences, onboarded: true } } });
    if (saved.matchedCount === 0) throw new ActionError("The preferences could not be saved.");
    reader.preferences = preferences;
    return { message: `News preferences saved: ${describePreferences(preferences)}`, action: { type: "preferences", preferences, previous } };
  },

  change_theme(args) {
    const theme = oneOf(args.theme, THEMES, "theme");
    if (!theme) throw new ActionError("No theme was given.");
    return { message: theme === "system" ? "Theme now follows your device" : `Switched to ${theme} mode`, action: { type: "theme", theme } };
  },

  open_page(args) {
    const page = oneOf(args.page, Object.keys(PAGES), "page");
    if (!page) throw new ActionError("No page was given.");
    return { message: `Opened ${PAGES[page]}`, action: { type: "open", page } };
  },
};

const isAction = (name) => Object.hasOwn(HANDLERS, name);

/**
 * Carry out one action. Returns { ok, message, action? }: `message` is shown to
 * the reader and told to the model, `action` is for the page to carry out.
 */
async function runAction(name, args, reader) {
  try {
    return { ok: true, ...(await HANDLERS[name](args || {}, reader)) };
  } catch (error) {
    return { ok: false, message: error instanceof ActionError ? error.message : "That change could not be made." };
  }
}

module.exports = { ACTION_DEFINITIONS, isAction, runAction, nextPreferences, currentPreferences, describePreferences };
