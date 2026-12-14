const quoteList = document.querySelector("#quote-list");
const quoteEmpty = document.querySelector("#quote-empty");
const resultCount = document.querySelector("#result-count");
const query = document.querySelector("#query");
const quoteCount = document.querySelector("#quote-count");
const viewerCount = document.querySelector("#viewer-count");
const currentList = document.querySelector("#current-list");
const bestList = document.querySelector("#best-list");
const generatedAt = document.querySelector("#generated-at");

const UNATTRIBUTED_LABEL = "Unattributed quote";

let quotes = [];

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

function renderQuotes() {
    const filter = query.value.trim().toLocaleLowerCase();
    const matching = quotes.filter((quote) => {
        const speaker = quote.speaker || "";
        return `${quote.text} ${speaker}`.toLocaleLowerCase().includes(filter);
    });

    quoteList.replaceChildren();
    matching.forEach((quote) => quoteList.append(createQuote(quote)));
    quoteEmpty.hidden = matching.length > 0;
    quoteEmpty.textContent = filter ? "No quotes match that search." : "No quotes published yet.";
    resultCount.textContent = filter
        ? `${formatNumber(matching.length)} of ${formatNumber(quotes.length)} quotes`
        : `${formatNumber(quotes.length)} quotes`;
}

function renderBoard(list, entries, field) {
    list.replaceChildren();
    entries.forEach((entry) => {
        const item = document.createElement("li");
        const name = document.createElement("span");
        name.textContent = `${entry.rank}. ${entry.displayName}`;
        const value = document.createElement("strong");
        value.textContent = formatNumber(entry[field]);
        item.append(name, value);
        list.append(item);
    });
}

function applySnapshot(snapshot) {
    quotes = Array.isArray(snapshot.quotes) ? snapshot.quotes.slice().reverse() : [];
    const stats = snapshot.stats || {};
    const streaks = stats.streaks || {};

    quoteCount.textContent = formatNumber(stats.quoteCount);
    viewerCount.textContent = formatNumber(streaks.trackedViewers);
    renderBoard(currentList, Array.isArray(streaks.topCurrent) ? streaks.topCurrent : [], "streak");
    renderBoard(bestList, Array.isArray(streaks.topBest) ? streaks.topBest : [], "bestStreak");
    renderQuotes();

    const published = new Date(snapshot.generatedAt);
    if (!Number.isNaN(published.getTime())) {
        generatedAt.textContent = published.toLocaleString();
        generatedAt.dateTime = published.toISOString();
    }
}

async function loadSnapshot() {
    const response = await fetch("data/public.json");
    if (!response.ok) {
        throw new Error("The public archive is unavailable.");
    }
    return response.json();
}

query.addEventListener("input", renderQuotes);
loadSnapshot()
    .then(applySnapshot)
    .catch((error) => {
        resultCount.textContent = error.message;
    });
