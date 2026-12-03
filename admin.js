"use strict";

const loginPanel = document.getElementById("loginPanel");
const dashboardPanel = document.getElementById("dashboardPanel");
const loginForm = document.getElementById("loginForm");
const loginStatus = document.getElementById("loginStatus");
const dashboardStatus = document.getElementById("dashboardStatus");
const statsGrid = document.getElementById("statsGrid");
const roomsTableBody = document.getElementById("roomsTableBody");
const emptyRooms = document.getElementById("emptyRooms");
const refreshButton = document.getElementById("refreshButton");
const clearFinishedButton = document.getElementById("clearFinishedButton");
const christmasToggle = document.getElementById("christmasToggle");
const binStatus = document.getElementById("binStatus");
const modeBadge = document.getElementById("modeBadge");
const syncedAt = document.getElementById("syncedAt");
const updateForm = document.getElementById("updateForm");
const updatesStatus = document.getElementById("updatesStatus");
const updatesList = document.getElementById("updatesList");
const publishUpdateButton = document.getElementById("publishUpdateButton");
let refreshTimer;
let christmasState;
let christmasTogglePending = false;
let updatesConfigured = false;
let updateSubmissionPending = false;

async function request(path, options = {}) {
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

function showLogin(message = "") {
  clearInterval(refreshTimer);
  dashboardPanel.hidden = true;
  loginPanel.hidden = false;
  loginStatus.textContent = message;
  loginStatus.classList.toggle("error", Boolean(message));
  if (message) document.getElementById("password").focus();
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

function renderChristmasMode(state) {
  christmasState = state;
  const enabled = state.enabled;
  modeBadge.dataset.enabled = String(enabled);
  modeBadge.textContent = enabled ? "🎄 HOLIDAY MAGIC ON" : "🎁 OFF DUTY";
  christmasToggle.textContent = enabled ? "Turn off Christmas" : "Turn on Christmas";
  christmasToggle.setAttribute("aria-pressed", String(enabled));
  christmasToggle.disabled = !state.configured || christmasTogglePending;
  binStatus.textContent = state.configured
    ? "✅ JSONBin connected · your game setting is in sync."
    : "🔧 Not connected yet. Set JSONBIN_BIN_ID and JSONBIN_API_KEY on the server.";
  binStatus.classList.toggle("error", !state.configured);
  syncedAt.textContent = state.syncedAt
    ? `Last checked ${new Date(state.syncedAt).toLocaleString()}`
    : "Connect JSONBin to save and sync this setting.";
}

async function refreshChristmasMode(force = false) {
  try {
    const state = await request(`/api/admin/christmas-mode${force ? "?refresh=1" : ""}`);
    renderChristmasMode(state);
  } catch (error) {
    if (error.status === 401) {
      showLogin("Your admin session expired. Please sign in again.");
      return;
    }
    binStatus.textContent = `⚠️ JSONBin could not be reached: ${error.message}`;
    binStatus.classList.add("error");
    christmasToggle.disabled = true;
  }
}

function renderUpdates(state) {
  updatesConfigured = state.configured;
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
  try {
    const stats = await request("/api/admin/stats");
    renderStats(stats);
    renderRooms(stats.recentRooms);
    await refreshChristmasMode(force);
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

refreshButton.addEventListener("click", () => refreshDashboard(true));
document.getElementById("logoutButton").addEventListener("click", async () => {
  try {
    await request("/api/admin/logout", { method: "POST" });
    showLogin("You have signed out.");
  } catch (error) {
    dashboardStatus.textContent = error.message;
    dashboardStatus.classList.add("error");
  }
});

christmasToggle.addEventListener("click", async () => {
  if (!christmasState?.configured || christmasTogglePending) return;
  christmasTogglePending = true;
  christmasToggle.disabled = true;
  binStatus.textContent = "🧝 Elves are updating the JSONBin record…";
  binStatus.classList.remove("error");
  try {
    const state = await request("/api/admin/christmas-mode", {
      method: "POST",
      body: JSON.stringify({ enabled: !christmasState.enabled })
    });
    renderChristmasMode(state);
    dashboardStatus.textContent = state.enabled
      ? "🎄 Christmas mode is live! Let it snow!"
      : "Christmas mode switched off. Back to regular word wizardry.";
  } catch (error) {
    if (error.status === 401) {
      showLogin("Your admin session expired. Please sign in again.");
      return;
    }
    binStatus.textContent = `⚠️ Could not update Christmas mode: ${error.message}`;
    binStatus.classList.add("error");
  } finally {
    christmasTogglePending = false;
    christmasToggle.disabled = !christmasState?.configured;
  }
});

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
    updatesStatus.textContent = "🎉 Published! Players will see it when they visit the Christmas game.";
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
