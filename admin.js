"use strict";

const loginPanel = document.getElementById("loginPanel");
const dashboardPanel = document.getElementById("dashboardPanel");
const loginForm = document.getElementById("loginForm");
const staticLoginForm = document.getElementById("staticLoginForm");
const staticConnectLink = document.getElementById("staticConnectLink");
const loginStatus = document.getElementById("loginStatus");
const dashboardStatus = document.getElementById("dashboardStatus");
const statsGrid = document.getElementById("statsGrid");
const roomsTableBody = document.getElementById("roomsTableBody");
const emptyRooms = document.getElementById("emptyRooms");
const refreshButton = document.getElementById("refreshButton");
const clearFinishedButton = document.getElementById("clearFinishedButton");
const seasonalButtons = [...document.querySelectorAll("[data-seasonal-mode]")];
const seasonalModes = new Set(["off", "christmas", "newyear", "valentines", "stpatricks", "easter", "thanksgiving", "halloween", "summer", "backtoschool"]);
const newYearBinStatus = document.getElementById("newYearBinStatus");
const newYearSyncedAt = document.getElementById("newYearSyncedAt");
const binStatus = document.getElementById("binStatus");
const syncedAt = document.getElementById("syncedAt");
const updateForm = document.getElementById("updateForm");
const updatesStatus = document.getElementById("updatesStatus");
const updatesList = document.getElementById("updatesList");
const publishUpdateButton = document.getElementById("publishUpdateButton");
const updateTitleInput = document.getElementById("updateTitle");
const updateVersionInput = document.getElementById("updateVersion");
const updateMessageInput = document.getElementById("updateMessage");
const statsPanel = document.getElementById("statsGrid");
const roomsPanel = document.getElementById("roomsPanel");
const staticModeNotice = document.getElementById("staticModeNotice");
const playerGameLink = document.getElementById("playerGameLink");
let refreshTimer;
let currentSeasonalMode = "off";
let seasonalModeConfigured = false;
let seasonalModePending = false;
let updatesConfigured = false;
let updateSubmissionPending = false;
let latestStaticUpdate = null;
let jsonBinConnection = null;
let staticWriteQueue = Promise.resolve();
const isGitHubPages = window.location.hostname.endsWith(".github.io");

if (isGitHubPages) {
  loginForm.hidden = true;
  staticLoginForm.hidden = false;
  document.getElementById("loginTitle").textContent = "Connect the workshop";
  document.getElementById("loginDescription").textContent =
    "GitHub Pages is static, so connect your JSONBin directly to manage seasonal modes and player updates.";
} else {
  staticConnectLink.hidden = false;
}

async function request(path, options = {}) {
  if (jsonBinConnection) return requestStaticJsonBin(path, options);
  const response = await fetch(path, {
    ...options,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...options.headers }
  });
  let result;
  try {
    result = await response.json();
  } catch {
    const message = response.status === 405
      ? "Admin sign-in is unavailable on this static host (HTTP 405). Deploy the Node server or connect a serverless API."
      : `The server returned an unreadable response (${response.status}).`;
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  if (!response.ok) {
    const error = new Error(result.error || `Request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return result;
}

async function fetchJsonBinRecord() {
  const { binId, masterKey } = jsonBinConnection;
  let response;
  try {
    response = await fetch(`https://api.jsonbin.io/v3/b/${encodeURIComponent(binId)}/latest`, {
      headers: { "X-Master-Key": masterKey }
    });
  } catch {
    throw new Error("Could not reach JSONBin. Check your connection and try again.");
  }
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error(`JSONBin returned an unreadable response (${response.status}).`);
  }
  if (!response.ok) {
    const message = response.status === 401 || response.status === 403
      ? "JSONBin rejected that Master Key. Check that you entered the bin’s Master Key."
      : response.status === 404
        ? "JSONBin could not find that bin. Check the Bin ID."
        : `JSONBin request failed (${response.status}).`;
    throw new Error(message);
  }
  if (!result.record || typeof result.record !== "object" || Array.isArray(result.record)) {
    throw new Error("The JSONBin record must be a JSON object.");
  }
  return result.record;
}

function staticUpdateState(record) {
  const updates = record.updates === undefined ? [] : record.updates;
  if (!Array.isArray(updates)) throw new Error("The JSONBin updates value must be an array.");
  return {
    configured: true,
    updates: updates.slice(0, 50).map(update => {
      if (!update || typeof update !== "object" || typeof update.id !== "string"
        || typeof update.title !== "string" || typeof update.message !== "string"
        || typeof update.version !== "string" || typeof update.publishedAt !== "string") {
        throw new Error("A JSONBin update has an invalid format.");
      }
      return update;
    })
  };
}

function seasonalModeFromRecord(record) {
  if ("seasonalMode" in record
    && (typeof record.seasonalMode !== "string" || !seasonalModes.has(record.seasonalMode))) {
    throw new Error("The JSONBin seasonalMode value is invalid.");
  }
  if ("christmasMode" in record && typeof record.christmasMode !== "boolean") {
    throw new Error("The JSONBin christmasMode value must be true or false.");
  }
  if ("newYearMode" in record && typeof record.newYearMode !== "boolean") {
    throw new Error("The JSONBin newYearMode value must be true or false.");
  }
  if (typeof record.seasonalMode === "string") return record.seasonalMode;
  if (record.newYearMode === true) return "newyear";
  if (record.christmasMode === true) return "christmas";
  return "off";
}

function updatePreview() {
  const title = updateTitleInput.value.trim();
  const message = updateMessageInput.value.trim();
  const version = updateVersionInput.value.trim();
  document.getElementById("updatePreviewTitle").textContent = title || "Your update title goes here";
  document.getElementById("updatePreviewMessage").textContent =
    message || "Your announcement will appear in a welcome popup when players open the game link.";
  document.getElementById("updatePreviewVersion").textContent = version ? `Version ${version}` : "No version added";
  document.getElementById("titleCount").textContent = `${updateTitleInput.value.length} / 100`;
  document.getElementById("messageCount").textContent = `${updateMessageInput.value.length} / 2000`;
}

async function mutateStaticJsonBin(mutate) {
  const operation = staticWriteQueue.then(async () => {
    const record = await fetchJsonBinRecord();
    const updated = mutate(record);
    const response = await fetch(`https://api.jsonbin.io/v3/b/${encodeURIComponent(jsonBinConnection.binId)}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Master-Key": jsonBinConnection.masterKey
      },
      body: JSON.stringify(updated)
    });
    if (!response.ok) throw new Error(`JSONBin update failed (${response.status}).`);
    return updated;
  });
  staticWriteQueue = operation.catch(() => {});
  return operation;
}

async function requestStaticJsonBin(path, options) {
  if (path === "/api/admin/seasonal-mode" && (!options.method || options.method === "GET")) {
    return {
      configured: true,
      mode: seasonalModeFromRecord(await fetchJsonBinRecord()),
      syncedAt: new Date().toISOString()
    };
  }
  if (path === "/api/admin/seasonal-mode" && options.method === "POST") {
    const { mode } = JSON.parse(options.body || "{}");
    if (typeof mode !== "string" || !seasonalModes.has(mode)) throw new Error("Choose a valid seasonal mode.");
    const record = await mutateStaticJsonBin(current => ({
      ...current,
      seasonalMode: mode,
      christmasMode: mode === "christmas",
      newYearMode: mode === "newyear"
    }));
    return { configured: true, mode: seasonalModeFromRecord(record), syncedAt: new Date().toISOString() };
  }
  if (path === "/api/admin/christmas-mode" && (!options.method || options.method === "GET")) {
    const record = await fetchJsonBinRecord();
    return { configured: true, enabled: seasonalModeFromRecord(record) === "christmas", syncedAt: new Date().toISOString() };
  }
  if (path === "/api/admin/christmas-mode" && options.method === "POST") {
    const { enabled } = JSON.parse(options.body || "{}");
    if (typeof enabled !== "boolean") throw new Error("Christmas mode must be true or false.");
    const record = await mutateStaticJsonBin(current => ({
      ...current,
      seasonalMode: enabled ? "christmas" : "off",
      christmasMode: enabled,
      newYearMode: false
    }));
    return { configured: true, enabled: seasonalModeFromRecord(record) === "christmas", syncedAt: new Date().toISOString() };
  }
  if (path === "/api/admin/newyear-mode" && (!options.method || options.method === "GET")) {
    const record = await fetchJsonBinRecord();
    return { configured: true, enabled: seasonalModeFromRecord(record) === "newyear", syncedAt: new Date().toISOString() };
  }
  if (path === "/api/admin/newyear-mode" && options.method === "POST") {
    const { enabled } = JSON.parse(options.body || "{}");
    if (typeof enabled !== "boolean") throw new Error("New Year mode must be true or false.");
    const record = await mutateStaticJsonBin(current => ({
      ...current,
      seasonalMode: enabled ? "newyear" : "off",
      christmasMode: false,
      newYearMode: enabled
    }));
    return { configured: true, enabled: seasonalModeFromRecord(record) === "newyear", syncedAt: new Date().toISOString() };
  }
  if (path.startsWith("/api/admin/updates") && (!options.method || options.method === "GET")) {
    return staticUpdateState(await fetchJsonBinRecord());
  }
  if (path === "/api/admin/updates" && options.method === "POST") {
    const body = JSON.parse(options.body || "{}");
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const message = typeof body.message === "string" ? body.message.trim() : "";
    const version = typeof body.version === "string" ? body.version.trim() : "";
    if (!title || title.length > 100) throw new Error("Update title must be between 1 and 100 characters.");
    if (!message || message.length > 2000) throw new Error("Update message must be between 1 and 2000 characters.");
    if (version.length > 24) throw new Error("Update version must be 24 characters or fewer.");
    const entry = {
      id: crypto.randomUUID(),
      title,
      message,
      version,
      publishedAt: new Date().toISOString()
    };
    const record = await mutateStaticJsonBin(current => ({
      ...current,
      updates: [entry, ...staticUpdateState(current).updates].slice(0, 50)
    }));
    return staticUpdateState(record);
  }
  const error = new Error("This action requires the Node admin backend.");
  error.status = 501;
  throw error;
}

function showLogin(message = "") {
  clearInterval(refreshTimer);
  dashboardPanel.hidden = true;
  loginPanel.hidden = false;
  loginStatus.textContent = message;
  loginStatus.classList.toggle("error", Boolean(message));
  if (message) (jsonBinConnection ? document.getElementById("binId") : document.getElementById("password")).focus();
}

function showDashboard() {
  loginPanel.hidden = true;
  dashboardPanel.hidden = false;
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => refreshDashboard(false), 30_000);
}

function addStat(label, value, emoji) {
  const card = document.createElement("article");
  card.className = "stat-card";
  const icon = document.createElement("span");
  icon.className = "stat-icon";
  icon.textContent = emoji;
  const title = document.createElement("span");
  title.className = "stat-label";
  title.textContent = label;
  const number = document.createElement("strong");
  number.textContent = value;
  card.append(icon, title, number);
  statsGrid.appendChild(card);
}

function formatDuration(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  return hours ? `${hours}h ${minutes}m` : `${minutes}m`;
}

function renderStats(stats) {
  statsGrid.replaceChildren();
  [
    ["Server uptime", formatDuration(stats.uptimeSeconds), "⏱️"],
    ["Rooms in memory", stats.rooms, "🏠"],
    ["Rooms waiting", stats.waitingRooms, "⏳"],
    ["Rooms in progress", stats.activeRooms, "🎯"],
    ["Players connected", stats.players, "🧑‍🎄"],
    ["Rooms created", stats.totalRoomsCreated, "🚀"],
    ["Rounds started", stats.totalRoundsStarted, "🔁"],
    ["Valid guesses", stats.totalGuesses, "🔤"],
    ["Word list size", stats.wordCount.toLocaleString(), "📚"]
  ].forEach(([label, value, emoji]) => addStat(label, String(value), emoji));
}

function renderRooms(rooms) {
  roomsTableBody.replaceChildren();
  emptyRooms.hidden = rooms.length > 0;
  clearFinishedButton.disabled = !rooms.some(room => room.status === "finished");
  for (const room of rooms) {
    const row = document.createElement("tr");
    const code = document.createElement("td");
    code.className = "room-code";
    code.textContent = room.code;
    const status = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = `room-status${room.status === "finished" ? " finished" : ""}`;
    badge.textContent = room.status;
    status.appendChild(badge);
    const players = document.createElement("td");
    players.textContent = room.players.join(", ") || "—";
    const round = document.createElement("td");
    round.textContent = room.round;
    const activity = document.createElement("td");
    activity.textContent = new Date(room.updatedAt).toLocaleString();
    const action = document.createElement("td");
    const closeButton = document.createElement("button");
    closeButton.type = "button";
    closeButton.className = "row-action";
    closeButton.textContent = "Close room";
    closeButton.addEventListener("click", () => closeRoom(room.code));
    action.appendChild(closeButton);
    row.append(code, status, players, round, activity, action);
    roomsTableBody.appendChild(row);
  }
}

function renderSeasonalMode(state) {
  currentSeasonalMode = state.mode;
  seasonalModeConfigured = state.configured;
  for (const button of seasonalButtons) {
    const mode = button.dataset.seasonalMode;
    const label = button.dataset.label;
    const enabled = mode === currentSeasonalMode;
    button.setAttribute("aria-pressed", String(enabled));
    button.textContent = `${enabled ? "Turn off" : "Turn on"} ${label}`;
    button.disabled = !seasonalModeConfigured || seasonalModePending;
    const badge = document.querySelector(`[data-seasonal-badge="${mode}"]`);
    if (badge) {
      badge.dataset.enabled = String(enabled);
      if (mode === "christmas") badge.textContent = enabled ? "🎄 HOLIDAY MAGIC ON" : "🎁 OFF DUTY";
      else if (mode === "newyear") badge.textContent = enabled ? "🎆 NEW YEAR ON" : "🌙 OFF DUTY";
      else badge.textContent = enabled ? `${badge.textContent.split(" ")[0]} EVENT ON` : `${badge.textContent.split(" ")[0]} OFF DUTY`;
    }
  }
  const status = state.configured
    ? `✅ Seasonal setting synced${state.syncedAt ? ` · Last checked ${new Date(state.syncedAt).toLocaleString()}` : ""}.`
    : "🔧 Not connected yet. Set JSONBIN_BIN_ID and JSONBIN_API_KEY on the server.";
  binStatus.textContent = status;
  newYearBinStatus.textContent = status;
  binStatus.classList.toggle("error", !state.configured);
  newYearBinStatus.classList.toggle("error", !state.configured);
  syncedAt.textContent = state.syncedAt ? `Last checked ${new Date(state.syncedAt).toLocaleString()}` : "Connect JSONBin to save and sync this setting.";
  newYearSyncedAt.textContent = syncedAt.textContent;
  if (jsonBinConnection) updatePlayerGameLink(jsonBinConnection.binId, currentSeasonalMode, latestStaticUpdate);
}

function updatePlayerGameLink(binId, mode, update = latestStaticUpdate) {
  const playerUrl = new URL("./index.html", window.location.href);
  playerUrl.searchParams.set("christmasBin", binId);
  playerUrl.searchParams.set("updatesBin", binId);
  if (mode !== "off") playerUrl.searchParams.set("seasonalMode", mode);
  else playerUrl.searchParams.delete("seasonalMode");
  if (update) playerUrl.searchParams.set("announcement", JSON.stringify(update));
  else playerUrl.searchParams.delete("announcement");
  playerGameLink.href = playerUrl.toString();
  playerGameLink.hidden = false;
}

async function refreshSeasonalMode(force = false) {
  try {
    const state = await request(`/api/admin/seasonal-mode${force ? "?refresh=1" : ""}`);
    renderSeasonalMode(state);
  } catch (error) {
    if (error.status === 401) {
      showLogin("Your admin session expired. Please sign in again.");
      return;
    }
    binStatus.textContent = `⚠️ JSONBin could not be reached: ${error.message}`;
    binStatus.classList.add("error");
    newYearBinStatus.textContent = `⚠️ JSONBin could not be reached: ${error.message}`;
    newYearBinStatus.classList.add("error");
    seasonalButtons.forEach(button => { button.disabled = true; });
  }
}

function renderUpdates(state) {
  updatesConfigured = state.configured;
  latestStaticUpdate = state.updates[0] || null;
  if (jsonBinConnection) {
    try {
      localStorage.setItem("flipit_published_updates_v1", JSON.stringify({
        binId: jsonBinConnection.binId,
        updates: state.updates.slice(0, 10)
      }));
    } catch {}
  }
  publishUpdateButton.disabled = !updatesConfigured || updateSubmissionPending;
  updatesList.replaceChildren();
  if (!updatesConfigured) {
    updatesStatus.textContent = "Configure JSONBIN_BIN_ID and JSONBIN_API_KEY on the server to publish updates.";
    updatesStatus.classList.add("error");
    return;
  }
  updatesStatus.classList.remove("error");
  if (!state.updates.length) {
    updatesStatus.textContent = "No updates yet. Write the first little bit of elf-mail!";
    const empty = document.createElement("p");
    empty.className = "muted updates-empty";
    empty.textContent = "Your published updates will appear here.";
    updatesList.appendChild(empty);
    return;
  }
  updatesStatus.textContent = `${state.updates.length} update${state.updates.length === 1 ? "" : "s"} published.`;
  for (const update of state.updates) {
    const card = document.createElement("article");
    card.className = "update-entry";
    const heading = document.createElement("div");
    heading.className = "update-entry-heading";
    const title = document.createElement("h3");
    title.textContent = update.title;
    const meta = document.createElement("span");
    const date = new Date(update.publishedAt).toLocaleString();
    meta.textContent = [update.version && `v${update.version}`, date].filter(Boolean).join(" · ");
    const message = document.createElement("p");
    message.textContent = update.message;
    heading.append(title, meta);
    card.append(heading, message);
    updatesList.appendChild(card);
  }
  if (jsonBinConnection) updatePlayerGameLink(jsonBinConnection.binId, currentSeasonalMode, latestStaticUpdate);
}

async function refreshUpdates(force = false) {
  try {
    const state = await request(`/api/admin/updates${force ? "?refresh=1" : ""}`);
    renderUpdates(state);
  } catch (error) {
    if (error.status === 401) {
      showLogin("Your admin session expired. Please sign in again.");
      return;
    }
    updatesStatus.textContent = `⚠️ Could not load updates: ${error.message}`;
    updatesStatus.classList.add("error");
    publishUpdateButton.disabled = true;
  }
}

async function refreshDashboard(force = true) {
  dashboardStatus.textContent = "Checking the workshop…";
  dashboardStatus.classList.remove("error");
  if (jsonBinConnection) {
    statsPanel.hidden = true;
    roomsPanel.hidden = true;
    staticModeNotice.hidden = false;
    document.getElementById("dashboardDescription").textContent = "Manage seasonal settings and announcements for the GitHub Pages game.";
    document.getElementById("securityNote").textContent =
      "The JSONBin Master Key is held in this tab’s memory only and cleared when you sign out or close the tab.";
    try {
      const record = await fetchJsonBinRecord();
      renderSeasonalMode({ configured: true, mode: seasonalModeFromRecord(record), syncedAt: new Date().toISOString() });
      renderUpdates(staticUpdateState(record));
      dashboardStatus.textContent = `Connected to JSONBin · Updated ${new Date().toLocaleTimeString()}.`;
    } catch (error) {
      dashboardStatus.textContent = error.message;
      dashboardStatus.classList.add("error");
    }
    return;
  }
  statsPanel.hidden = false;
  roomsPanel.hidden = false;
  staticModeNotice.hidden = true;
  document.getElementById("dashboardDescription").textContent = "A little game ops, a lot of seasonal cheer. Server stats reset on restart.";
  document.getElementById("securityNote").textContent =
    "Signed-in admin actions use a short-lived, HttpOnly, SameSite session cookie.";
  try {
    const stats = await request("/api/admin/stats");
    renderStats(stats);
    renderRooms(stats.recentRooms);
    await refreshSeasonalMode(force);
    await refreshUpdates(force);
    dashboardStatus.textContent = `Updated ${new Date().toLocaleTimeString()}. The workshop is humming!`;
  } catch (error) {
    if (error.status === 401) {
      showLogin("Your admin session expired. Please sign in again.");
      return;
    }
    dashboardStatus.textContent = error.message;
    dashboardStatus.classList.add("error");
  }
}

async function closeRoom(code) {
  if (!window.confirm(`Close room ${code}? Players will be disconnected.`)) return;
  try {
    await request(`/api/admin/rooms/${encodeURIComponent(code)}`, { method: "DELETE" });
    await refreshDashboard(false);
  } catch (error) {
    dashboardStatus.textContent = error.message;
    dashboardStatus.classList.add("error");
  }
}

loginForm.addEventListener("submit", async event => {
  event.preventDefault();
  loginStatus.textContent = "Opening the workshop…";
  loginStatus.classList.remove("error");
  const passwordInput = document.getElementById("password");
  try {
    await request("/api/admin/login", {
      method: "POST",
      body: JSON.stringify({ password: passwordInput.value })
    });
    passwordInput.value = "";
    showDashboard();
    await refreshDashboard(true);
  } catch (error) {
    loginStatus.textContent = error.message;
    loginStatus.classList.add("error");
    passwordInput.select();
  }
});

staticConnectLink.addEventListener("click", () => {
  loginForm.hidden = true;
  staticLoginForm.hidden = false;
  document.getElementById("loginTitle").textContent = "Connect the workshop";
  document.getElementById("loginDescription").textContent =
    "Connect your JSONBin directly. The Master Key stays in memory only until you sign out or close this tab.";
});

staticLoginForm.addEventListener("submit", async event => {
  event.preventDefault();
  loginStatus.textContent = "Checking the JSONBin connection…";
  loginStatus.classList.remove("error");
  const binId = document.getElementById("binId").value.trim();
  const masterKey = document.getElementById("binKey").value.trim();
  jsonBinConnection = { binId, masterKey };
  try {
    const record = await fetchJsonBinRecord();
    staticUpdateState(record);
    renderSeasonalMode({ configured: true, mode: seasonalModeFromRecord(record), syncedAt: new Date().toISOString() });
    document.getElementById("binKey").value = "";
    showDashboard();
    await refreshDashboard(true);
  } catch (error) {
    jsonBinConnection = null;
    loginStatus.textContent = error.message;
    loginStatus.classList.add("error");
  }
});

updateTitleInput.addEventListener("input", updatePreview);
updateVersionInput.addEventListener("input", updatePreview);
updateMessageInput.addEventListener("input", updatePreview);
updatePreview();

refreshButton.addEventListener("click", () => refreshDashboard(true));
document.getElementById("logoutButton").addEventListener("click", async () => {
  if (jsonBinConnection) {
    jsonBinConnection = null;
    staticLoginForm.reset();
    showLogin("Disconnected from JSONBin. The Master Key was cleared from memory.");
    return;
  }
  try {
    await request("/api/admin/logout", { method: "POST" });
    showLogin("You have signed out.");
  } catch (error) {
    dashboardStatus.textContent = error.message;
    dashboardStatus.classList.add("error");
  }
});

seasonalButtons.forEach(button => button.addEventListener("click", async () => {
  if (!seasonalModeConfigured || seasonalModePending) return;
  seasonalModePending = true;
  seasonalButtons.forEach(toggle => { toggle.disabled = true; });
  binStatus.textContent = "🧝 Updating the seasonal setting…";
  binStatus.classList.remove("error");
  try {
    const mode = button.dataset.seasonalMode === currentSeasonalMode ? "off" : button.dataset.seasonalMode;
    const state = await request("/api/admin/seasonal-mode", {
      method: "POST",
      body: JSON.stringify({ mode })
    });
    renderSeasonalMode(state);
    const label = button.dataset.label;
    dashboardStatus.textContent = state.mode === "off"
      ? "Seasonal mode switched off."
      : `${label} mode is on! The game will use the selected seasonal theme.`;
  } catch (error) {
    if (error.status === 401) {
      showLogin("Your admin session expired. Please sign in again.");
      return;
    }
    binStatus.textContent = `⚠️ Could not update seasonal mode: ${error.message}`;
    binStatus.classList.add("error");
  } finally {
    seasonalModePending = false;
    seasonalButtons.forEach(toggle => { toggle.disabled = !seasonalModeConfigured; });
  }
}));

clearFinishedButton.addEventListener("click", async () => {
  if (!window.confirm("Sweep all finished rooms out of the workshop? This cannot be undone.")) return;
  try {
    const result = await request("/api/admin/rooms/clear-finished", { method: "POST" });
    dashboardStatus.textContent = `🧹 Cleared ${result.removed} finished room${result.removed === 1 ? "" : "s"}.`;
    await refreshDashboard(false);
  } catch (error) {
    dashboardStatus.textContent = error.message;
    dashboardStatus.classList.add("error");
  }
});

updateForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (!updatesConfigured || updateSubmissionPending) return;
  updateSubmissionPending = true;
  publishUpdateButton.disabled = true;
  updatesStatus.textContent = "🧝 Writing your update into the JSONBin record…";
  updatesStatus.classList.remove("error");
  try {
    const result = await request("/api/admin/updates", {
      method: "POST",
      body: JSON.stringify({
        title: document.getElementById("updateTitle").value,
        version: document.getElementById("updateVersion").value,
        message: document.getElementById("updateMessage").value
      })
    });
    updateForm.reset();
    renderUpdates(result);
    if (jsonBinConnection) {
      updatePlayerGameLink(jsonBinConnection.binId, currentSeasonalMode, result.updates[0] || null);
    }
    updatesStatus.textContent = "🎉 Published! Players will see it when they visit the game.";
  } catch (error) {
    if (error.status === 401) {
      showLogin("Your admin session expired. Please sign in again.");
      return;
    }
    updatesStatus.textContent = `⚠️ Could not publish update: ${error.message}`;
    updatesStatus.classList.add("error");
  } finally {
    updateSubmissionPending = false;
    publishUpdateButton.disabled = !updatesConfigured;
  }
});
