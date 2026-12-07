"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const ROOM_TTL_MS = 60 * 60 * 1000;
const MAX_ROOMS = 500;
const MAX_LEADERBOARD_PLAYERS = 10_000;
const MAX_STORED_UPDATES = 50;
const SEASONAL_MODES = new Set(["off", "christmas", "newyear", "valentines", "stpatricks", "easter", "thanksgiving", "halloween", "summer", "backtoschool"]);
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const JSONBIN_BIN_ID = process.env.JSONBIN_BIN_ID || "";
const JSONBIN_API_KEY = process.env.JSONBIN_API_KEY || "";
const JSONBIN_CACHE_TTL_MS = 120_000;
const PAGE_PATH = path.join(__dirname, "index.html");
const PAGE = fs.readFileSync(PAGE_PATH);
const CHRISTMAS_PAGE = fs.readFileSync(path.join(__dirname, "christmas.html"));
const NEWYEAR_PAGE = fs.readFileSync(path.join(__dirname, "newyear.html"));
const LEADERBOARD_PATH = path.resolve(process.env.LEADERBOARD_FILE || path.join(__dirname, "flipit-leaderboard.json"));
const ADMIN_PAGE = fs.readFileSync(path.join(__dirname, "admin.html"));
const ADMIN_CSS = fs.readFileSync(path.join(__dirname, "admin.css"));
const ADMIN_JS = fs.readFileSync(path.join(__dirname, "admin.js"));
const PAGE_TEXT = PAGE.toString("utf8");
const answerBlock = PAGE_TEXT.match(/const ANSWERS = \[([\s\S]*?)\];/);
const extraBlock = PAGE_TEXT.match(/const EXTRA_ANSWERS = `([\s\S]*?)`\.split/);
if (!answerBlock || !extraBlock) throw new Error("Could not load the word list from index.html.");
const WORDS = [...new Set([
  ...[...answerBlock[1].matchAll(/"([a-z]{5})"/g)].map(match => match[1]),
  ...extraBlock[1].trim().split(/\s+/)
])].filter(word => /^[a-z]{5}$/.test(word));
if (!WORDS.length) throw new Error("The word list in index.html is empty.");
const WORD_SET = new Set(WORDS);
const rooms = new Map();
const cloudLeaderboard = loadCloudLeaderboard();
let cloudLeaderboardQueue = Promise.resolve();
const allowedOrigin = process.env.ALLOWED_ORIGIN || "*";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const ADMIN_SESSION_TTL_MS = 30 * 60 * 1000;
const ADMIN_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const ADMIN_LOGIN_MAX_FAILURES = 5;
const adminSessions = new Map();
const adminLoginAttempts = new Map();
const serverStartedAt = Date.now();
let totalRoomsCreated = 0;
let totalRoundsStarted = 0;
let totalGuesses = 0;
let jsonBinRecordCache = null;
let jsonBinRecordCacheAt = 0;
let jsonBinUpdateQueue = Promise.resolve();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function loadCloudLeaderboard() {
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(LEADERBOARD_PATH, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return { version: 1, players: {} };
    throw new Error(`Could not read cloud leaderboard at ${LEADERBOARD_PATH}: ${error.message}`);
  }
  if (!saved || saved.version !== 1 || !saved.players || typeof saved.players !== "object" || Array.isArray(saved.players)) {
    throw new Error(`Cloud leaderboard at ${LEADERBOARD_PATH} has an invalid format.`);
  }
  const players = {};
  for (const [id, player] of Object.entries(saved.players)) {
    if (!/^[a-f0-9]{32}$/.test(id) || !player || typeof player.name !== "string") {
      throw new Error(`Cloud leaderboard at ${LEADERBOARD_PATH} contains an invalid player record.`);
    }
    const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
    players[id] = {
      name: player.name.trim().slice(0, 18) || "Player",
      games: count(player.games),
      wins: count(player.wins),
      losses: count(player.losses),
      draws: count(player.draws),
      currentStreak: count(player.currentStreak),
      bestStreak: count(player.bestStreak),
      updatedAt: Number.isSafeInteger(player.updatedAt) ? player.updatedAt : 0
    };
  }
  return { version: 1, players };
}

async function persistCloudLeaderboard(next) {
  await fs.promises.mkdir(path.dirname(LEADERBOARD_PATH), { recursive: true });
  const temporaryPath = `${LEADERBOARD_PATH}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.promises.writeFile(temporaryPath, JSON.stringify(next), { encoding: "utf8", mode: 0o600 });
    await fs.promises.rename(temporaryPath, LEADERBOARD_PATH);
  } catch (error) {
    try {
      await fs.promises.unlink(temporaryPath);
    } catch (cleanupError) {
      if (cleanupError.code !== "ENOENT") console.error("Could not remove temporary leaderboard file:", cleanupError);
    }
    throw new Error(`Could not save cloud leaderboard: ${error.message}`);
  }
}

function publicLeaderboard() {
  const players = Object.values(cloudLeaderboard.players)
    .filter(player => player.games > 0)
    .sort((a, b) => b.wins - a.wins || b.bestStreak - a.bestStreak || b.currentStreak - a.currentStreak || a.name.localeCompare(b.name))
    .slice(0, 10)
    .map(player => ({
      name: player.name,
      wins: player.wins,
      losses: player.losses,
      draws: player.draws,
      games: player.games,
      bestStreak: player.bestStreak
    }));
  return { players, totalPlayers: Object.keys(cloudLeaderboard.players).length };
}

async function recordOnlineResult(room) {
  const draw = !room.winnerId
    && room.players.length === 2
    && room.players.every(player => player.guesses.length >= 6);
  if ((!room.winnerId && !draw) || room.resultsRecorded) return;
  if (room.resultPromise) return room.resultPromise;

  const update = cloudLeaderboardQueue.then(async () => {
    if (room.resultsRecorded) return;
    const updated = JSON.parse(JSON.stringify(cloudLeaderboard));
    const now = Date.now();
    for (const player of room.players) {
      const record = updated.players[player.profileId] || {
        name: player.name,
        games: 0,
        wins: 0,
        losses: 0,
        draws: 0,
        currentStreak: 0,
        bestStreak: 0,
        updatedAt: now
      };
      record.name = player.name;
      record.games++;
      record.updatedAt = now;
      if (draw) {
        record.draws++;
        record.currentStreak = 0;
      } else if (player.id === room.winnerId) {
        record.wins++;
        record.currentStreak++;
        record.bestStreak = Math.max(record.bestStreak, record.currentStreak);
      } else {
        record.losses++;
        record.currentStreak = 0;
      }
      updated.players[player.profileId] = record;
    }
    const rankedIds = Object.entries(updated.players)
      .sort(([, a], [, b]) => b.wins - a.wins || b.bestStreak - a.bestStreak || b.currentStreak - a.currentStreak)
      .slice(0, MAX_LEADERBOARD_PLAYERS)
      .map(([id]) => id);
    updated.players = Object.fromEntries(rankedIds.map(id => [id, updated.players[id]]));
    await persistCloudLeaderboard(updated);
    for (const id of Object.keys(cloudLeaderboard.players)) delete cloudLeaderboard.players[id];
    Object.assign(cloudLeaderboard.players, updated.players);
    room.resultsRecorded = true;
  });
  cloudLeaderboardQueue = update.catch(error => {
    console.error("Cloud leaderboard update failed:", error);
  });
  room.resultPromise = update;
  try {
    await room.resultPromise;
  } finally {
    room.resultPromise = null;
  }
}

function randomCode() {
  let code;
  do {
    code = [...crypto.randomBytes(6)].map(byte => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join("");
  } while (rooms.has(code));
  return code;
}

function randomWord() {
  return WORDS[crypto.randomInt(WORDS.length)].toUpperCase();
}

function newPlayer(name, profileId) {
  return {
    id: crypto.randomBytes(24).toString("hex"),
    profileId: typeof profileId === "string" && /^[a-f0-9]{32}$/.test(profileId)
      ? profileId
      : crypto.randomBytes(16).toString("hex"),
    name: String(name || "Player").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 18) || "Player",
    guesses: []
  };
}

function scoreGuess(guess, answer) {
  const result = Array(5).fill("absent");
  const remaining = answer.split("");
  for (let i = 0; i < 5; i++) {
    if (guess[i] === answer[i]) {
      result[i] = "correct";
      remaining[i] = null;
    }
  }
  for (let i = 0; i < 5; i++) {
    if (result[i] === "correct") continue;
    const index = remaining.indexOf(guess[i]);
    if (index !== -1) {
      result[i] = "present";
      remaining[index] = null;
    }
  }
  return result;
}

function getRoom(code) {
  const room = rooms.get(code.toUpperCase());
  if (!room) throw new HttpError(404, "Room code not found. Check the code or create a new room.");
  room.updatedAt = Date.now();
  return room;
}

function getPlayer(room, playerId) {
  const player = room.players.find(candidate => candidate.id === playerId);
  if (!player) throw new HttpError(401, "This device is no longer connected to the room. Join again with the room code.");
  return player;
}

function requestOrigin(request) {
  const forwardedProto = process.env.TRUST_PROXY === "true"
    ? String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim()
    : "";
  const protocol = request.socket.encrypted || forwardedProto === "https" ? "https" : "http";
  return `${protocol}://${request.headers.host || "localhost"}`;
}

function isAdminOrigin(request) {
  return request.headers.origin === requestOrigin(request);
}

function setAdminCookie(response, request, token, maxAge) {
  const secure = request.socket.encrypted
    || (process.env.TRUST_PROXY === "true" && String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https");
  response.setHeader("Set-Cookie", `flipit_admin_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`);
}

function getAdminSession(request) {
  const cookie = String(request.headers.cookie || "").split(";").map(value => value.trim())
    .find(value => value.startsWith("flipit_admin_session="));
  const token = cookie ? cookie.slice("flipit_admin_session=".length) : "";
  const expiresAt = adminSessions.get(token);
  if (!expiresAt || expiresAt <= Date.now()) {
    if (token) adminSessions.delete(token);
    throw new HttpError(401, "Admin sign-in required.");
  }
  return token;
}

function requireAdmin(request) {
  getAdminSession(request);
}

function getAdminRoomStats() {
  const now = Date.now();
  const roomList = [...rooms.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 100)
    .map(room => {
      const finished = Boolean(room.winnerId) || room.players.length === 2
        && room.players.every(player => player.guesses.length >= 6);
      return {
        code: room.code,
        players: room.players.map(player => player.name),
        playerCount: room.players.length,
        round: room.round,
        status: finished ? "finished" : room.players.length === 1 ? "waiting" : "playing",
        updatedAt: room.updatedAt
      };
    });
  return {
    uptimeSeconds: Math.floor((now - serverStartedAt) / 1000),
    rooms: rooms.size,
    waitingRooms: [...rooms.values()].filter(room => room.players.length === 1).length,
    activeRooms: [...rooms.values()].filter(room => room.players.length === 2
      && !room.winnerId && !room.players.every(player => player.guesses.length >= 6)).length,
    players: [...rooms.values()].reduce((total, room) => total + room.players.length, 0),
    totalRoomsCreated,
    totalRoundsStarted,
    totalGuesses,
    wordCount: WORDS.length,
    recentRooms: roomList
  };
}

function isJsonBinConfigured() {
  return Boolean(JSONBIN_BIN_ID && JSONBIN_API_KEY);
}

async function requestJsonBin(method, record) {
  if (!isJsonBinConfigured()) {
    throw new HttpError(503, "Configure JSONBIN_BIN_ID and JSONBIN_API_KEY to manage Christmas mode and updates.");
  }
  let response;
  try {
    response = await fetch(`https://api.jsonbin.io/v3/b/${encodeURIComponent(JSONBIN_BIN_ID)}${method === "GET" ? "/latest" : ""}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-Master-Key": JSONBIN_API_KEY
      },
      ...(record ? { body: JSON.stringify(record) } : {}),
      signal: AbortSignal.timeout(10_000)
    });
  } catch (error) {
    throw new HttpError(502, `Could not reach JSONBin: ${error.message}`);
  }
  let result;
  try {
    result = await response.json();
  } catch {
    throw new HttpError(502, "JSONBin returned an unreadable response.");
  }
  if (!response.ok) {
    throw new HttpError(502, `JSONBin request failed (${response.status}). Check the bin ID and API key.`);
  }
  return result;
}

function validateJsonBinRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new HttpError(502, "The JSONBin record must be a JSON object.");
  }
  return record;
}

async function readJsonBinRecord(forceRefresh = false) {
  if (!isJsonBinConfigured()) {
    throw new HttpError(503, "Configure JSONBIN_BIN_ID and JSONBIN_API_KEY to manage Christmas mode and updates.");
  }
  if (!forceRefresh && jsonBinRecordCache && Date.now() - jsonBinRecordCacheAt < JSONBIN_CACHE_TTL_MS) {
    return jsonBinRecordCache;
  }
  const result = await requestJsonBin("GET");
  jsonBinRecordCache = validateJsonBinRecord(result.record);
  jsonBinRecordCacheAt = Date.now();
  return jsonBinRecordCache;
}

function christmasModeState(enabled, syncedAt = new Date().toISOString()) {
  return { configured: isJsonBinConfigured(), enabled, syncedAt };
}

function seasonalModeFromRecord(record) {
  if ("seasonalMode" in record
    && (typeof record.seasonalMode !== "string" || !SEASONAL_MODES.has(record.seasonalMode))) {
    throw new HttpError(502, "The JSONBin seasonalMode value is invalid.");
  }
  if ("christmasMode" in record && typeof record.christmasMode !== "boolean") {
    throw new HttpError(502, "The JSONBin christmasMode value must be true or false.");
  }
  if ("newYearMode" in record && typeof record.newYearMode !== "boolean") {
    throw new HttpError(502, "The JSONBin newYearMode value must be true or false.");
  }
  if (typeof record.seasonalMode === "string") return record.seasonalMode;
  if (record.newYearMode === true) return "newyear";
  if (record.christmasMode === true) return "christmas";
  return "off";
}

function seasonalModeState(mode, syncedAt = new Date().toISOString()) {
  return { configured: isJsonBinConfigured(), mode, syncedAt };
}

async function readSeasonalMode(forceRefresh = false) {
  if (!isJsonBinConfigured()) return seasonalModeState("off", null);
  const record = await readJsonBinRecord(forceRefresh);
  return seasonalModeState(seasonalModeFromRecord(record));
}

async function readChristmasMode(forceRefresh = false) {
  const state = await readSeasonalMode(forceRefresh);
  return christmasModeState(state.mode === "christmas", state.syncedAt);
}

function readPublishedUpdates(record) {
  const updates = record.updates === undefined ? [] : record.updates;
  if (!Array.isArray(updates)) throw new HttpError(502, "The JSONBin updates value must be an array.");
  return updates.slice(0, MAX_STORED_UPDATES).map(update => {
    if (!update || typeof update !== "object" || Array.isArray(update)
      || typeof update.id !== "string" || typeof update.title !== "string"
      || typeof update.message !== "string" || typeof update.version !== "string"
      || typeof update.publishedAt !== "string" || !Number.isFinite(Date.parse(update.publishedAt))) {
      throw new HttpError(502, "A JSONBin update has an invalid format.");
    }
    return {
      id: update.id,
      title: update.title,
      message: update.message,
      version: update.version,
      publishedAt: update.publishedAt
    };
  });
}

async function readUpdates(forceRefresh = false) {
  if (!isJsonBinConfigured()) return { configured: false, updates: [] };
  const record = await readJsonBinRecord(forceRefresh);
  return { configured: true, updates: readPublishedUpdates(record) };
}

async function mutateJsonBinRecord(mutate) {
  const update = jsonBinUpdateQueue.then(async () => {
    const result = await requestJsonBin("GET");
    const record = mutate(validateJsonBinRecord(result.record));
    await requestJsonBin("PUT", record);
    jsonBinRecordCache = record;
    jsonBinRecordCacheAt = Date.now();
    return record;
  });
  jsonBinUpdateQueue = update.catch(() => {});
  return update;
}

async function updateChristmasMode(enabled) {
  const state = await updateSeasonalMode(enabled ? "christmas" : "off");
  return christmasModeState(state.mode === "christmas", state.syncedAt);
}

async function updateSeasonalMode(mode) {
  const record = await mutateJsonBinRecord(current => ({
    ...current,
    seasonalMode: mode,
    christmasMode: mode === "christmas",
    newYearMode: mode === "newyear"
  }));
  return seasonalModeState(seasonalModeFromRecord(record));
}

async function publishUpdate(body) {
  const title = typeof body.title === "string" ? body.title.trim() : "";
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const version = typeof body.version === "string" ? body.version.trim() : "";
  if (!title || title.length > 100) throw new HttpError(400, "Update title must be between 1 and 100 characters.");
  if (!message || message.length > 2000) throw new HttpError(400, "Update message must be between 1 and 2000 characters.");
  if (version.length > 24) throw new HttpError(400, "Update version must be 24 characters or fewer.");
  const entry = {
    id: crypto.randomUUID(),
    title,
    message,
    version,
    publishedAt: new Date().toISOString()
  };
  const record = await mutateJsonBinRecord(current => ({
    ...current,
    updates: [entry, ...readPublishedUpdates(current)].slice(0, MAX_STORED_UPDATES)
  }));
  return { configured: true, updates: readPublishedUpdates(record) };
}

async function handleAdminApi(request, response, url) {
  if (request.method === "POST" && url.pathname === "/api/admin/login") {
    if (!isAdminOrigin(request)) throw new HttpError(403, "Sign-in request origin was rejected.");
    if (ADMIN_PASSWORD.length < 12) {
      throw new HttpError(503, "Configure ADMIN_PASSWORD with at least 12 characters before signing in.");
    }
    const ip = request.socket.remoteAddress || "unknown";
    const now = Date.now();
    const attempts = adminLoginAttempts.get(ip);
    if (attempts && attempts.resetAt <= now) adminLoginAttempts.delete(ip);
    const currentAttempts = adminLoginAttempts.get(ip);
    if (currentAttempts?.failures >= ADMIN_LOGIN_MAX_FAILURES) {
      throw new HttpError(429, "Too many failed sign-in attempts. Try again later.");
    }

    const body = await readJson(request);
    const provided = typeof body.password === "string" ? body.password : "";
    const matches = crypto.timingSafeEqual(
      crypto.createHash("sha256").update(provided).digest(),
      crypto.createHash("sha256").update(ADMIN_PASSWORD).digest()
    );
    if (!matches) {
      const failure = currentAttempts && currentAttempts.resetAt > now
        ? currentAttempts
        : { failures: 0, resetAt: now + ADMIN_LOGIN_WINDOW_MS };
      failure.failures++;
      adminLoginAttempts.set(ip, failure);
      throw new HttpError(401, "Incorrect admin password.");
    }

    adminLoginAttempts.delete(ip);
    const token = crypto.randomBytes(32).toString("hex");
    adminSessions.set(token, now + ADMIN_SESSION_TTL_MS);
    setAdminCookie(response, request, token, Math.floor(ADMIN_SESSION_TTL_MS / 1000));
    sendJson(response, 200, { ok: true });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/admin/logout") {
    if (!isAdminOrigin(request)) throw new HttpError(403, "Sign-out request origin was rejected.");
    const cookie = String(request.headers.cookie || "").split(";").map(value => value.trim())
      .find(value => value.startsWith("flipit_admin_session="));
    if (cookie) adminSessions.delete(cookie.slice("flipit_admin_session=".length));
    setAdminCookie(response, request, "", 0);
    sendJson(response, 200, { ok: true });
    return;
  }

  requireAdmin(request);
  if (request.method === "GET" && url.pathname === "/api/admin/stats") {
    sendJson(response, 200, getAdminRoomStats());
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/admin/christmas-mode") {
    sendJson(response, 200, await readChristmasMode(url.searchParams.get("refresh") === "1"));
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/admin/seasonal-mode") {
    sendJson(response, 200, await readSeasonalMode(url.searchParams.get("refresh") === "1"));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/admin/seasonal-mode") {
    if (!isAdminOrigin(request)) throw new HttpError(403, "Admin action origin was rejected.");
    const body = await readJson(request);
    if (typeof body.mode !== "string" || !SEASONAL_MODES.has(body.mode)) {
      throw new HttpError(400, "Choose a valid seasonal mode.");
    }
    sendJson(response, 200, await updateSeasonalMode(body.mode));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/admin/christmas-mode") {
    if (!isAdminOrigin(request)) throw new HttpError(403, "Admin action origin was rejected.");
    const body = await readJson(request);
    if (typeof body.enabled !== "boolean") throw new HttpError(400, "Christmas mode must be true or false.");
    sendJson(response, 200, await updateChristmasMode(body.enabled));
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/admin/newyear-mode") {
    const state = await readSeasonalMode(url.searchParams.get("refresh") === "1");
    sendJson(response, 200, { configured: state.configured, enabled: state.mode === "newyear", syncedAt: state.syncedAt });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/admin/newyear-mode") {
    if (!isAdminOrigin(request)) throw new HttpError(403, "Admin action origin was rejected.");
    const body = await readJson(request);
    if (typeof body.enabled !== "boolean") throw new HttpError(400, "New Year mode must be true or false.");
    const state = await updateSeasonalMode(body.enabled ? "newyear" : "off");
    sendJson(response, 200, { configured: state.configured, enabled: state.mode === "newyear", syncedAt: state.syncedAt });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/admin/updates") {
    sendJson(response, 200, await readUpdates(url.searchParams.get("refresh") === "1"));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/admin/updates") {
    if (!isAdminOrigin(request)) throw new HttpError(403, "Admin action origin was rejected.");
    sendJson(response, 201, await publishUpdate(await readJson(request)));
    return;
  }

  if (request.method === "DELETE" && url.pathname.startsWith("/api/admin/rooms/")) {
    if (!isAdminOrigin(request)) throw new HttpError(403, "Admin action origin was rejected.");
    const code = url.pathname.slice("/api/admin/rooms/".length).toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(code)) throw new HttpError(400, "Invalid room code.");
    if (!rooms.delete(code)) throw new HttpError(404, "Room not found.");
    sendJson(response, 200, { ok: true });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/admin/rooms/clear-finished") {
    if (!isAdminOrigin(request)) throw new HttpError(403, "Admin action origin was rejected.");
    let removed = 0;
    for (const [code, room] of rooms) {
      const finished = Boolean(room.winnerId) || room.players.length === 2
        && room.players.every(player => player.guesses.length >= 6);
      if (finished) {
        rooms.delete(code);
        removed++;
      }
    }
    sendJson(response, 200, { ok: true, removed });
    return;
  }

  throw new HttpError(404, "Admin API route not found.");
}

function snapshot(room, player) {
  const winner = room.players.find(candidate => candidate.id === room.winnerId);
  const noTurnsLeft = room.players.length === 2 && room.players.every(candidate => candidate.guesses.length >= 6);
  const finished = Boolean(room.winnerId) || noTurnsLeft;
  return {
    code: room.code,
    round: room.round,
    started: room.players.length === 2,
    finished,
    ...(finished ? { answer: room.answer } : {}),
    youWon: room.winnerId === player.id,
    winnerName: winner ? winner.name : "",
    players: room.players.map(candidate => ({
      name: candidate.name,
      isYou: candidate.id === player.id,
      isWinner: candidate.id === room.winnerId,
      turnsUsed: candidate.guesses.length,
      finished: candidate.guesses.length >= 6 || candidate.id === room.winnerId
    })),
    you: {
      name: player.name,
      turnsUsed: player.guesses.length,
      finished: player.guesses.length >= 6 || player.id === room.winnerId,
      guesses: player.guesses
    }
  };
}

function setCorsHeaders(response, request) {
  const origin = request.headers.origin;
  if (request.url && request.url.startsWith("/api/admin/")) {
    if (origin && origin !== requestOrigin(request)) return;
    response.setHeader("Access-Control-Allow-Origin", origin || requestOrigin(request));
    response.setHeader("Vary", "Origin");
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Content-Type");
    return;
  }
  if (allowedOrigin === "*" || !origin || origin === allowedOrigin) {
    response.setHeader("Access-Control-Allow-Origin", allowedOrigin);
    response.setHeader("Vary", "Origin");
  }
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
}

function sendJson(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

async function readJson(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > 8192) throw new HttpError(413, "Request body is too large.");
  }
  if (!body) return {};
  try {
    const parsed = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch {
    throw new HttpError(400, "Request body must be a JSON object.");
  }
}

function createRoom(name, profileId) {
  if (rooms.size >= MAX_ROOMS) throw new HttpError(503, "The room server is full. Try again later.");
  const code = randomCode();
  const player = newPlayer(name, profileId);
  const room = {
    code,
    hostId: player.id,
    players: [player],
    answer: randomWord(),
    winnerId: null,
    round: 1,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  rooms.set(code, room);
  totalRoomsCreated++;
  totalRoundsStarted++;
  return { code, playerId: player.id, isHost: true, state: snapshot(room, player) };
}

function joinRoom(code, name, profileId) {
  const room = getRoom(code);
  if (room.players.length >= 2) throw new HttpError(409, "This room already has two players.");
  const player = newPlayer(name, profileId);
  if (room.players.some(candidate => candidate.profileId === player.profileId)) {
    throw new HttpError(409, "You cannot join your own room from the same player profile.");
  }
  room.players.push(player);
  room.updatedAt = Date.now();
  return { code: room.code, playerId: player.id, isHost: false, state: snapshot(room, player) };
}

async function handleApi(request, response, url) {
  if (request.method === "GET" && url.pathname === "/api/updates") {
    const { updates } = await readUpdates();
    sendJson(response, 200, { updates });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/christmas-mode") {
    sendJson(response, 200, await readChristmasMode());
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/seasonal-mode") {
    sendJson(response, 200, await readSeasonalMode());
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/leaderboard") {
    sendJson(response, 200, publicLeaderboard());
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/rooms") {
    const body = await readJson(request);
    sendJson(response, 201, createRoom(body.name, body.profileId));
    return;
  }

  const match = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]{6})(?:\/(join|guess|restart))?$/i);
  if (!match) throw new HttpError(404, "API route not found.");
  const code = match[1].toUpperCase();
  const action = match[2] || "";

  if (action === "join" && request.method === "POST") {
    const body = await readJson(request);
    sendJson(response, 200, joinRoom(code, body.name, body.profileId));
    return;
  }

  const room = getRoom(code);
  const authorization = request.headers.authorization || "";
  const playerId = authorization.startsWith("Bearer ") ? authorization.slice(7) : url.searchParams.get("playerId");
  const player = getPlayer(room, playerId);

  if (!action && request.method === "GET") {
    await recordOnlineResult(room);
    sendJson(response, 200, snapshot(room, player));
    return;
  }

  if (action === "guess" && request.method === "POST") {
    const body = await readJson(request);
    if (body.playerId !== player.id) throw new HttpError(401, "Invalid player session.");
    if (room.players.length !== 2) throw new HttpError(409, "Waiting for another player to join.");
    if (room.winnerId) throw new HttpError(409, "This round is already over.");
    if (player.guesses.length >= 6) throw new HttpError(409, "You have used all six guesses.");
    const guess = String(body.guess || "").toLowerCase();
    if (!/^[a-z]{5}$/.test(guess) || !WORD_SET.has(guess)) throw new HttpError(400, "Enter a valid five-letter word.");
    if (player.guesses.some(entry => entry.word === guess)) throw new HttpError(409, "You already tried that word.");
    player.guesses.push({ word: guess, result: scoreGuess(guess, room.answer) });
    totalGuesses++;
    if (guess.toUpperCase() === room.answer) room.winnerId = player.id;
    room.updatedAt = Date.now();
    await recordOnlineResult(room);
    sendJson(response, 200, snapshot(room, player));
    return;
  }

  if (action === "restart" && request.method === "POST") {
    const body = await readJson(request);
    if (body.playerId !== player.id) throw new HttpError(401, "Invalid player session.");
    if (player.id !== room.hostId) throw new HttpError(403, "Only the player who created the room can start a rematch.");
    if (room.players.length !== 2) throw new HttpError(409, "A second player must join before starting a rematch.");
    const roundFinished = Boolean(room.winnerId) || room.players.every(candidate => candidate.guesses.length >= 6);
    if (!roundFinished) throw new HttpError(409, "Finish the current round before starting a rematch.");
    await recordOnlineResult(room);
    room.answer = randomWord();
    room.winnerId = null;
    room.round++;
    room.resultsRecorded = false;
    totalRoundsStarted++;
    room.players.forEach(candidate => { candidate.guesses = []; });
    room.updatedAt = Date.now();
    sendJson(response, 200, snapshot(room, player));
    return;
  }

  throw new HttpError(405, "Method not allowed.");
}

const server = http.createServer(async (request, response) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  setCorsHeaders(response, request);
  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }

  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  try {
    if (request.method === "GET" && url.pathname === "/health") {
      sendJson(response, 200, { ok: true });
      return;
    }
    if (url.pathname.startsWith("/api/admin/")) {
      await handleAdminApi(request, response, url);
      return;
    }
    const adminAssets = {
      "/admin": ["text/html; charset=utf-8", ADMIN_PAGE],
      "/admin.html": ["text/html; charset=utf-8", ADMIN_PAGE],
      "/admin.css": ["text/css; charset=utf-8", ADMIN_CSS],
      "/admin.js": ["text/javascript; charset=utf-8", ADMIN_JS]
    };
    if (request.method === "GET" && adminAssets[url.pathname]) {
      const [contentType, content] = adminAssets[url.pathname];
      response.writeHead(200, {
        "Content-Type": contentType,
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
      });
      response.end(content);
      return;
    }
    if (request.method === "GET" && url.pathname === "/christmas.html") {
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        "Content-Security-Policy": "default-src 'self' 'unsafe-inline' data:; connect-src 'self' https: http:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'"
      });
      response.end(CHRISTMAS_PAGE);
      return;
    }
    if (request.method === "GET" && url.pathname === "/newyear.html") {
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        "Content-Security-Policy": "default-src 'self' 'unsafe-inline' data:; connect-src 'self' https: http:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'"
      });
      response.end(NEWYEAR_PAGE);
      return;
    }
    if (url.pathname.startsWith("/api/")) {
      await handleApi(request, response, url);
      return;
    }
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        "Content-Security-Policy": "default-src 'self' 'unsafe-inline' data:; connect-src 'self' https: http:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'"
      });
      response.end(PAGE);
      return;
    }
    throw new HttpError(404, "Not found.");
  } catch (error) {
    if (!(error instanceof HttpError)) console.error(error);
    if (!response.headersSent) sendJson(response, error.status || 500, { error: error.message || "Internal server error." });
    else response.end();
  }
});

const cleanupTimer = setInterval(() => {
  const now = Date.now();
  const cutoff = now - ROOM_TTL_MS;
  for (const [code, room] of rooms) {
    if (room.updatedAt < cutoff) rooms.delete(code);
  }
  for (const [token, expiresAt] of adminSessions) {
    if (expiresAt <= now) adminSessions.delete(token);
  }
  for (const [ip, attempt] of adminLoginAttempts) {
    if (attempt.resetAt <= now) adminLoginAttempts.delete(ip);
  }
}, 60_000);
cleanupTimer.unref();

server.listen(PORT, HOST, () => {
  console.log(`FlipIt is listening on http://${HOST}:${PORT}`);
});
