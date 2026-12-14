const quoteList = document.querySelector("#quote-list");
const quoteEmpty = document.querySelector("#quote-empty");
const resultCount = document.querySelector("#result-count");
const loadStatus = document.querySelector("#load-status");
const retry = document.querySelector("#retry");
const query = document.querySelector("#query");
const quoteCount = document.querySelector("#quote-count");
const viewerCount = document.querySelector("#viewer-count");
const currentList = document.querySelector("#current-list");
const bestList = document.querySelector("#best-list");
const generatedAt = document.querySelector("#generated-at");

const UNATTRIBUTED_LABEL = "Unattributed quote";
const LOAD_FAILED_MESSAGE = "The public archive could not be read.";
const LOCALE = "en";
export const LIVE_DELAY_MS = 200;

let quotes = [];
let totalQuotes = 0;
let liveTimer = null;

function formatNumber(value) {
    const number = Number(value || 0);
    return Number.isFinite(number) ? number.toLocaleString() : "0";
}

function createQuote(quote) {
    const item = document.createElement("li");
    const text = document.createElement("p");
    text.textContent = quote.text;
    const attribution = document.createElement("p");
    attribution.className = "attribution";
    attribution.textContent = quote.speaker || UNATTRIBUTED_LABEL;
    item.append(text, attribution);
    return item;
}

function countText(filter, matchingCount) {
    if (filter) {
        return `${formatNumber(matchingCount)} of ${formatNumber(quotes.length)} quotes`;
    }
    if (totalQuotes > quotes.length) {
        return `Showing the newest ${formatNumber(quotes.length)} of ${formatNumber(totalQuotes)} quotes`;
    }
    return `${formatNumber(quotes.length)} quotes`;
}

function flushResultCount(text) {
    if (liveTimer !== null) {
        clearTimeout(liveTimer);
        liveTimer = null;
    }
    resultCount.textContent = text;
}

function scheduleResultCount(text, immediate = false) {
    if (immediate) {
        flushResultCount(text);
        return;
    }
    if (liveTimer !== null) {
        clearTimeout(liveTimer);
    }
    liveTimer = setTimeout(() => {
        liveTimer = null;
        resultCount.textContent = text;
    }, LIVE_DELAY_MS);
}

function renderQuotes(options = {}) {
    const filter = query.value.trim().toLocaleLowerCase(LOCALE);
    const matching = quotes.filter((quote) => {
        const speaker = quote.speaker || "";
        return `${quote.text} ${speaker}`.toLocaleLowerCase(LOCALE).includes(filter);
    });

    quoteList.replaceChildren();
    matching.forEach((quote) => quoteList.append(createQuote(quote)));
    quoteEmpty.hidden = matching.length > 0;
    quoteEmpty.textContent = filter ? "No quotes match that search." : "No quotes published yet.";
    scheduleResultCount(countText(filter, matching.length), options.immediate === true);
}

function renderBoard(list, entries, field) {
    list.replaceChildren();
    entries.forEach((entry) => {
        const item = document.createElement("li");
        const rank = document.createElement("span");
        rank.className = "rank";
        rank.setAttribute("aria-hidden", "true");
        rank.textContent = `${entry.rank}.`;
        const name = document.createElement("span");
        name.className = "name";
        name.textContent = entry.displayName;
        const value = document.createElement("strong");
        value.className = "value";
        const formatted = formatNumber(entry[field]);
        value.textContent = `${formatted} ${formatted === "1" ? "day" : "days"}`;
        item.append(rank, name, value);
        list.append(item);
    });
}

function applySnapshot(snapshot) {
    quotes = Array.isArray(snapshot.quotes) ? snapshot.quotes.slice().reverse() : [];
    const stats = snapshot.stats || {};
    const streaks = stats.streaks || {};
    totalQuotes = Math.max(Number(stats.quoteCount) || 0, quotes.length);

    quoteCount.textContent = formatNumber(stats.quoteCount);
    viewerCount.textContent = formatNumber(streaks.trackedViewers);
    renderBoard(currentList, Array.isArray(streaks.topCurrent) ? streaks.topCurrent : [], "streak");
    renderBoard(bestList, Array.isArray(streaks.topBest) ? streaks.topBest : [], "bestStreak");
    renderQuotes({ immediate: true });

    const published = new Date(snapshot.generatedAt);
    if (!Number.isNaN(published.getTime())) {
        generatedAt.textContent = published.toLocaleString();
        generatedAt.dateTime = published.toISOString();
    }

    loadStatus.hidden = true;
    retry.hidden = true;
}

async function loadSnapshot() {
    const response = await fetch("data/public.json");
    if (!response.ok) {
        throw new Error(`Snapshot request failed with ${response.status}`);
    }
    return response.json();
}

function showLoadFailure(error) {
    console.error(error);
    quotes = [];
    totalQuotes = 0;
    quoteList.replaceChildren();
    renderBoard(currentList, [], "streak");
    renderBoard(bestList, [], "bestStreak");
    quoteCount.textContent = "";
    viewerCount.textContent = "";
    quoteEmpty.hidden = false;
    quoteEmpty.textContent = "The archive failed to load.";
    loadStatus.textContent = LOAD_FAILED_MESSAGE;
    loadStatus.hidden = false;
    retry.hidden = false;
    flushResultCount("");
}

function refresh() {
    loadSnapshot().then(applySnapshot).catch(showLoadFailure);
}

query.addEventListener("input", renderQuotes);
retry.addEventListener("click", refresh);
refresh();
