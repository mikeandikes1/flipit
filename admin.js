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
let refreshTimer;

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...options.headers }
  });
  const result = await response.json();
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
  refreshTimer = setInterval(refreshDashboard, 30000);
}

function addStat(label, value) {
  const card = document.createElement("article");
  card.className = "stat-card";
  const title = document.createElement("span");
  title.textContent = label;
  const number = document.createElement("strong");
  number.textContent = value;
  card.append(title, number);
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
    ["Server uptime", formatDuration(stats.uptimeSeconds)],
    ["Rooms in memory", stats.rooms],
    ["Rooms waiting", stats.waitingRooms],
    ["Rooms in progress", stats.activeRooms],
    ["Players connected", stats.players],
    ["Rooms created", stats.totalRoomsCreated],
    ["Rounds started", stats.totalRoundsStarted],
    ["Valid guesses", stats.totalGuesses],
    ["Word list size", stats.wordCount]
  ].forEach(([label, value]) => addStat(label, value));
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

async function refreshDashboard() {
  dashboardStatus.textContent = "Refreshing…";
  dashboardStatus.classList.remove("error");
  try {
    const stats = await request("/api/admin/stats");
    renderStats(stats);
    renderRooms(stats.recentRooms);
    dashboardStatus.textContent = `Updated ${new Date().toLocaleTimeString()}.`;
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
    await refreshDashboard();
  } catch (error) {
    dashboardStatus.textContent = error.message;
    dashboardStatus.classList.add("error");
  }
}

loginForm.addEventListener("submit", async event => {
  event.preventDefault();
  loginStatus.textContent = "Signing in…";
  loginStatus.classList.remove("error");
  const passwordInput = document.getElementById("password");
  try {
    await request("/api/admin/login", {
      method: "POST",
      body: JSON.stringify({ password: passwordInput.value })
    });
    passwordInput.value = "";
    showDashboard();
    await refreshDashboard();
  } catch (error) {
    loginStatus.textContent = error.message;
    loginStatus.classList.add("error");
    passwordInput.select();
  }
});

refreshButton.addEventListener("click", refreshDashboard);
document.getElementById("logoutButton").addEventListener("click", async () => {
  try {
    await request("/api/admin/logout", { method: "POST" });
    showLogin("You have signed out.");
  } catch (error) {
    dashboardStatus.textContent = error.message;
    dashboardStatus.classList.add("error");
  }
});

clearFinishedButton.addEventListener("click", async () => {
  if (!window.confirm("Remove all finished rooms? This cannot be undone.")) return;
  try {
    const result = await request("/api/admin/rooms/clear-finished", { method: "POST" });
    dashboardStatus.textContent = `Removed ${result.removed} finished room${result.removed === 1 ? "" : "s"}.`;
    await refreshDashboard();
  } catch (error) {
    dashboardStatus.textContent = error.message;
    dashboardStatus.classList.add("error");
  }
});
