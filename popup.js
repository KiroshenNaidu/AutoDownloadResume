/* The toolbar popup. settings.js and popup-status.js are loaded first (see
   popup.html). This file reads the downloads and the extension's bookkeeping,
   asks popup-status.js how to describe each one, and draws the list. */

const list = document.getElementById("list");
const emptyText = document.getElementById("empty");
const onlinePill = document.getElementById("online");
const quickEnabled = document.getElementById("quick-enabled");
const quickNotifications = document.getElementById("quick-notifications");
const quickRestart = document.getElementById("quick-restart");
const retryBar = document.getElementById("retry-bar");
const retryCount = document.getElementById("retry-count");
const retryButton = document.getElementById("retry-now");
const presetButtons = document.querySelectorAll("[data-preset]");
const customNote = document.getElementById("custom-note");

// One row per download id. Rows are updated in place rather than rebuilt,
// so a button doesn't vanish from under your mouse while you click it.
const rows = new Map();

function makeRow(id) {
  const el = document.createElement("div");
  el.className = "row";

  const name = document.createElement("div");
  name.className = "name";

  const top = document.createElement("div");
  top.className = "line";
  const status = document.createElement("span");
  status.className = "status";
  const size = document.createElement("span");
  size.className = "size";
  top.append(status, size);

  const bar = document.createElement("div");
  bar.className = "bar";
  const fill = document.createElement("div");
  bar.append(fill);

  const detail = document.createElement("div");
  detail.className = "detail";

  const button = document.createElement("button");
  button.type = "button";
  button.addEventListener("click", () => sendRowAction(id, button));

  el.append(name, top, bar, detail, button);
  return { el, name, status, size, bar, fill, detail, button };
}

function updateRow(row, item, info) {
  row.el.dataset.kind = info.kind;
  row.name.textContent = fileName(item);
  row.name.title = fileName(item);
  row.status.textContent = info.status;
  row.size.textContent = progressText(item);
  row.detail.textContent = info.detail;

  // Only show a bar when we know how big the file is.
  row.bar.hidden = !(item.totalBytes > 0);
  if (item.totalBytes > 0) {
    row.fill.style.width = Math.min(100, (item.bytesReceived / item.totalBytes) * 100) + "%";
  }

  // Firefox's own error code, for the curious: hover over the row.
  row.el.title = item.error ? `Firefox error: ${item.error}` : "";

  row.button.hidden = !info.button;
  if (info.button && !row.button.disabled) {
    row.button.textContent = info.button;
    row.button.dataset.action = info.action;
  }
}

// A row's button: ask the background script to retry this one ("resume"),
// or to stop retrying it ("ignore").
async function sendRowAction(id, button) {
  const type = button.dataset.action === "ignore" ? "stop-watching" : "resume-download";
  button.disabled = true;
  button.textContent = "Working on it…";
  try {
    await browser.runtime.sendMessage({ type, id });
  } catch (err) {
    button.textContent = "Couldn't do that — try again";
  }
  button.disabled = false;
  render();
}

async function render() {
  const [running, interrupted, stored] = await Promise.all([
    browser.downloads.search({ state: "in_progress" }),
    browser.downloads.search({ state: "interrupted" }),
    browser.storage.local.get([STATE_KEY, SETTINGS_KEY])
  ]);

  const state = stored[STATE_KEY] || {};
  const settings = cleanSettings(stored[SETTINGS_KEY]).settings;
  const online = navigator.onLine;
  const now = Date.now();

  onlinePill.textContent = online ? "Online" : "Offline";
  onlinePill.className = "pill " + (online ? "online" : "offline");

  // Quick settings: show what's saved right now.
  quickEnabled.checked = settings.AUTO_RESUME_ENABLED;
  quickNotifications.checked = settings.SHOW_NOTIFICATIONS;
  quickRestart.checked = settings.RESTART_WHEN_CANNOT_RESUME;
  const preset = presetOf(settings);
  for (const button of presetButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.preset === preset));
  }
  customNote.hidden = preset !== "custom";

  const items = pickDownloads(running.concat(interrupted), state, now);
  emptyText.hidden = items.length > 0;

  // Add or update a row for every download we're showing...
  const showing = new Set();
  let retrying = 0;
  items.forEach((item, position) => {
    showing.add(item.id);
    if (!rows.has(item.id)) rows.set(item.id, makeRow(item.id));
    const row = rows.get(item.id);
    const info = describeDownload(item, state[item.id], settings, online, now);
    if (info.kind === "retrying") retrying += 1;
    updateRow(row, item, info);
    // Only move it if it's in the wrong place (moving it can interrupt a click).
    if (list.children[position] !== row.el) list.insertBefore(row.el, list.children[position] || null);
  });

  // "Retry now" only makes sense while something is waiting to be retried.
  retryBar.hidden = retrying === 0;
  retryCount.textContent = retrying === 1 ? "1 download waiting to retry" : `${retrying} downloads waiting to retry`;

  // ...and remove rows for downloads that are no longer shown.
  for (const [id, row] of rows) {
    if (!showing.has(id)) {
      row.el.remove();
      rows.delete(id);
    }
  }
}

// Quick settings save straight away — a popup closes as soon as you click
// elsewhere, so there's no room for a Save button. `change` gets the current
// settings and returns the new ones.
async function changeSettings(change) {
  const stored = await browser.storage.local.get(SETTINGS_KEY);
  const current = cleanSettings(stored[SETTINGS_KEY]).settings;
  await browser.storage.local.set({ [SETTINGS_KEY]: change(current) });
  render();
}

quickEnabled.addEventListener("change", () => {
  changeSettings((current) => Object.assign(current, { AUTO_RESUME_ENABLED: quickEnabled.checked }));
});

quickRestart.addEventListener("change", () => {
  changeSettings((current) => Object.assign(current, { RESTART_WHEN_CANNOT_RESUME: quickRestart.checked }));
});

retryButton.addEventListener("click", async () => {
  retryButton.disabled = true;
  try {
    await browser.runtime.sendMessage({ type: "retry-now" });
  } finally {
    retryButton.disabled = false;
    render();
  }
});

document.getElementById("open-folder").addEventListener("click", () => {
  browser.downloads.showDefaultFolder();
  window.close();
});

quickNotifications.addEventListener("change", () => {
  changeSettings((current) => Object.assign(current, { SHOW_NOTIFICATIONS: quickNotifications.checked }));
});

for (const button of presetButtons) {
  button.addEventListener("click", () => {
    changeSettings((current) => applyPreset(current, button.dataset.preset));
  });
}

document.getElementById("open-settings").addEventListener("click", () => {
  browser.runtime.openOptionsPage();
  window.close();
});

render();
setInterval(render, 1000);
