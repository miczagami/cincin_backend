/**
 * Phase 3: WebSocket Server (Socket.io)
 *
 * Real-time multiplayer infrastructure for multi-device and remote games.
 * Handles: game rooms, lobby management, simultaneous round orchestration,
 * state sync, disconnection handling (2-min reconnect window).
 *
 * Timeline: Weeks 10–12
 */

const { randomUUID } = require("crypto");
const { Server } = require("socket.io");
const config = require("./index");
const prisma = require("./database");
const { authenticateAccessToken } = require("../middleware/auth");
const { documentsStillRequired } = require("../services/consentService");
const { AppError, withTimeout } = require("../utils/helpers");
const { reportError, errorLogText } = require("../monitoring");
const { errorResponse } = require("../utils/errorStatus");

let io = null;
// Set once the server is shutting down (closeSocketServer): the sockets it closes are not players
// leaving, as they rejoin the server that takes over
let closing = false;

// The deadlines armed in this process and not yet run, by key (schedule), each to its timer
const armed = new Map();

// The work running in this process: socket events being handled, and deadlines running. The
// server finishes it before it closes (closeSocketServer), for at most DRAIN_MS, so a reveal it
// has started is told to its room and written whole
const running = new Set();
const DRAIN_MS = 10 * 1000;
// How long it then tries to record its players' sockets closing before it closes anyway
const CLOSE_WRITE_MS = 2000;

/** Track `work` (a promise) as running until it settles. */
function track(work) {
  running.add(work);
  work.finally(() => running.delete(work)).catch(() => {});
  return work;
}

// Deadlines that have come while nobody was in their game's room here, by game ID, then key: each
// runs when a player joins, or after ELSEWHERE_GRACE_MS (schedule)
const waiting = new Map();
const ELSEWHERE_GRACE_MS = 5 * 1000;

// How often each server reads the live games again (resumeLiveGames), so it also runs the
// deadlines another server set after it started, as during a deploy's overlap, when the old server
// opens a round or a player drops from it (owner decision on #37)
const RESCAN_MS = 10 * 1000;
let rescanTimer = null;

// This server, as the database knows it: it beats (ApiInstance.beatAt) at each read of the live
// games, and each player's row names the server holding their socket. A server that hasn't beaten
// for STALE_MS has stopped without closing its sockets (a crash): its players have left as of its
// last beat (owner decision on #37)
const INSTANCE_ID = randomUUID();
const STALE_MS = 3 * RESCAN_MS;

// ─── Games whose room was told their end failed ───
// By game ID: game:end-failed went to the room, so a player who comes back is told too, until the
// game is told it ended or is seen not in progress. Held in this process, as the ends running are
// (gameService.endGameOnce).
const gamesToldEndFailed = new Set();

// How long after a round's reveal the next round starts
const NEXT_ROUND_DELAY_MS = 3000;

const RECONNECT_WINDOW_MS = 2 * 60 * 1000; // 2 minutes per Section 4.9
let reconnectWindowMs = RECONNECT_WINDOW_MS;

/**
 * Initialise Socket.io on the HTTP server.
 * Called from server.js after Express is listening. `reconnectWindowMs` is how long a player who
 * disconnects has to come back (2 minutes; tests shorten it).
 */
function initSocketServer(httpServer, { reconnectWindowMs: windowMs = RECONNECT_WINDOW_MS } = {}) {
  reconnectWindowMs = windowMs;
  io = new Server(httpServer, {
    cors: {
      origin: config.corsOrigin,
      credentials: true,
    },
    pingInterval: 10000,
    pingTimeout: 5000,
    transports: ["websocket", "polling"],
  });

  // ─── Auth middleware: verify JWT before allowing connection ───
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token
        || socket.handshake.headers?.authorization?.replace("Bearer ", "");

      if (!token) {
        return next(new Error("Authentication required"));
      }

      // Same check as REST requests: valid access token with a live session
      const auth = await authenticateAccessToken(token);
      const user = auth?.user;

      if (!user || !user.ageVerified) {
        return next(new Error("Invalid or unverified user"));
      }

      // The same gate as REST requests (requireAuth): while consent is required, a player behind on
      // the documents plays nothing until they accept them. `data` names what to accept, as the
      // REST 409's details do.
      const required = documentsStillRequired(user);
      if (required.length) return next(Object.assign(new Error("consent_required"), { data: { required } }));

      socket.userId = user.id;
      socket.data.userId = user.id; // as the room's sockets are read (fetchSockets)
      socket.displayName = user.displayName;
      socket.subscriptionTier = user.subscriptionTier;
      next();
    } catch (err) {
      next(new Error("Authentication failed"));
    }
  });

  io.on("connection", (socket) => {
    console.log(`[WS] Connected: ${socket.userId} (${socket.id})`);

    // Each handler acks { success: true, ...result } or { success: false, error }.
    // Faults (anything but an expected 4xx rejection) go to error monitoring. A handler that has
    // reported a fault itself answers { success: false, error } as its result.
    // Every event names its game. A client can send anything, or nothing (then the ack comes
    // first), so a payload without a string gameId that holds more than whitespace is refused
    // before a handler sees it.
    const on = (event, handler) => socket.on(event, (...args) => track(handle(event, handler, args)));
    const handle = async (event, handler, args) => {
      const [data] = args;
      const ack = typeof args.at(-1) === "function" ? args.at(-1) : null;
      try {
        if (typeof data?.gameId !== "string" || data.gameId.trim() === "") {
          throw new AppError("A game ID is required", 400);
        }
        const result = await handler(data);
        if (ack) ack({ success: true, ...result });
      } catch (err) {
        console.error(`[WS] ${event} error:`, err.message);
        reportError(err, { userId: socket.userId, tags: { ws_event: event } });
        // The same answer the REST API gives: in production a fault's own message (Prisma's text,
        // with ids in it) stays on the server
        if (ack) ack({ success: false, error: errorResponse(err).body.error });
      }
    };

    // ── Join game room (lobby or in-progress) ──
    on("game:join", ({ gameId }) => handleJoinRoom(socket, gameId));

    // ── Leave game room ──
    on("game:leave", ({ gameId }) => handleLeaveRoom(socket, gameId));

    // ── Host starts game ──
    on("game:start", ({ gameId }) => handleStartGame(socket, gameId));

    // ── Submit guess (multi-device simultaneous) ──
    on("game:guess", ({ gameId, guessText, flavourNodeId }) => handleGuess(socket, gameId, guessText, flavourNodeId));

    // ── Opt out (multi-device) ──
    on("game:opt-out", ({ gameId }) => handleOptOut(socket, gameId));

    // ── Host ends game ──
    on("game:end", ({ gameId }) => handleHostEnd(socket, gameId));

    // ── Heartbeat / ping ──
    on("game:ping", async ({ gameId }) => {
      // Update lastPingAt for disconnect detection
      await prisma.gamePlayer.updateMany({
        where: { gameId, userId: socket.userId },
        data: { lastPingAt: new Date() },
      }).catch(() => {}); // non-critical
    });

    // ── Disconnect handling ──
    socket.on("disconnect", async (reason) => {
      console.log(`[WS] Disconnected: ${socket.userId} (${reason})`);
      try {
        await handleDisconnect(socket, reason);
      } catch (err) {
        console.error("[WS] disconnect error:", err.message);
        reportError(err, { userId: socket.userId, tags: { ws_event: "disconnect" } });
      }
    });
  });

  console.log("[WS] Socket.io server initialised");
  return io;
}

// ═══════════════════════════════════════════
//  ROOM MANAGEMENT
// ═══════════════════════════════════════════

/**
 * Handle player joining a game room.
 * Supports both lobby joins and reconnections to in-progress games.
 */
async function handleJoinRoom(socket, gameId) {
  // This server is closing: the player joins the server that takes over, once their socket closes
  if (closing) throw new AppError("The server is restarting. Join again in a moment.", 409);
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    include: {
      players: { include: { user: { select: { id: true, displayName: true } } } },
      guestPlayers: true,
    },
  });

  if (!game) throw new AppError("Game not found", 404);

  // A player coming back to a game whose end failed (the host gone too long, the last opt-out) has
  // missed the room's game:end-failed, so they are told now, even if the game takes no new joins:
  // the app offers the host End Game, and shows the others a message to wait. Only the game's own
  // players are told, and only while it is in progress: a game seen ended (by an end whose answer
  // was lost) is forgotten.
  if (game.status !== "IN_PROGRESS") {
    gamesToldEndFailed.delete(gameId);
  } else if (gamesToldEndFailed.has(gameId) && game.players.some((p) => p.userId === socket.userId)) {
    socket.emit("game:end-failed", { gameId, error: END_FAILED });
  }

  // A player of a game in progress comes back to it: after their socket dropped, a reload, or this
  // server restarting. Their row in the game says they are still playing it (active, or
  // disconnected and within their window), as nothing held in this process survives a restart. A
  // player out of it (frozen, opted out) has no place to come back to
  const player = game.status === "IN_PROGRESS"
    && game.players.find((p) => p.userId === socket.userId && (p.status === "ACTIVE" || p.status === "DISCONNECTED"));
  if (player) return rejoinGame(socket, gameId, player);

  // New join — check lobby status
  if (game.status === "LOBBY") {
    // If not yet a player, they need to join via REST first, then connect WS: the room is told
    // the game's results when it ends
    if (!require("../services/gameService").isInGame(game, socket.userId)) throw new AppError("Join the game first", 403);
    // Check if already joined via REST API (player record exists)
    const existingPlayer = game.players.find((p) => p.userId === socket.userId);
    if (existingPlayer) {
      // Update socket ID
      await instanceReady();
      await prisma.gamePlayer.update({
        where: { id: existingPlayer.id },
        data: { socketId: socket.id, instanceId: INSTANCE_ID },
      });
    }

    socket.join(`game:${gameId}`);
    io.to(`game:${gameId}`).emit("game:player-joined", {
      userId: socket.userId,
      displayName: socket.displayName,
      playerCount: game.players.length + game.guestPlayers.length,
    });

    return { joined: true, lobby: await getLobbyState(gameId) };
  }

  if (game.status === "IN_PROGRESS") {
    // Late join not allowed for in-progress games (except reconnection above)
    throw new AppError("Game already in progress", 409);
  }

  throw new AppError("Game is not joinable", 409);
}

/**
 * A player still playing a game in progress, `player` their row, joins its room again. One who was
 * disconnected is active again. The room is told they are back.
 */
async function rejoinGame(socket, gameId, player) {
  await prisma.gamePlayer.updateMany({
    where: { id: player.id, status: "DISCONNECTED" },
    data: { status: "ACTIVE", reconnectedAt: new Date() },
  });
  await instanceReady();
  await prisma.gamePlayer.update({ where: { id: player.id }, data: { socketId: socket.id, instanceId: INSTANCE_ID } });

  socket.join(`game:${gameId}`);
  runWaiting(gameId);
  io.to(`game:${gameId}`).emit("game:player-reconnected", {
    userId: socket.userId,
    displayName: socket.displayName,
  });

  console.log(`[WS] Player reconnected: ${socket.userId} to game ${gameId}`);
  return { reconnected: true, gameState: await getGameRoomState(gameId) };
}

/**
 * Handle player leaving a game room.
 */
async function handleLeaveRoom(socket, gameId) {
  socket.leave(`game:${gameId}`);
  io.to(`game:${gameId}`).emit("game:player-left", {
    userId: socket.userId,
    displayName: socket.displayName,
  });
}

// ═══════════════════════════════════════════
//  GAME LIFECYCLE (Multi-device)
// ═══════════════════════════════════════════

/**
 * Host starts the game — transitions from LOBBY to IN_PROGRESS.
 * Kicks off the first round for multi-device games.
 */
async function handleStartGame(socket, gameId) {
  const gameService = require("../services/gameService");
  const game = await gameService.startGame(gameId, socket.userId);

  if (game.multiplayerType !== "PASS_THE_PHONE") {
    // Multi-device/remote: gameService.startGame already created round 1 — open it now
    await beginRound(gameId, 1);
  }

  io.to(`game:${gameId}`).emit("game:started", {
    gameId,
    multiplayerType: game.multiplayerType,
    roundTimerSecs: game.roundTimerSecs,
    mode: game.mode,
    tasteMode: game.tasteMode,
  });

  return { started: true };
}

/**
 * Start a new simultaneous round for multi-device games, the one after `revealedRound`.
 * All active players get the round timer and submit within it.
 * Another server may start it at the same time (a restart's overlap): only the one that creates
 * the round opens it, and once the game has moved past `revealedRound`, nothing is started.
 */
async function startNewRound(gameId, revealedRound) {
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    include: { players: true },
  });

  if (!game || game.status !== "IN_PROGRESS" || game.currentRound !== revealedRound) return;

  const newRoundNumber = game.currentRound + 1;

  // Check max rounds
  if (newRoundNumber > game.maxRounds) {
    await endGame(gameId, "MAX_ROUNDS_REACHED");
    return;
  }

  // Made here, or already (by another server, or by a server that stopped before opening it)
  await prisma.round.createMany({
    data: [{ gameId, roundNumber: newRoundNumber }],
    skipDuplicates: true,
  });

  await beginRound(gameId, newRoundNumber);
}

/**
 * Open an existing round: reset submissions, broadcast round-start, and arm the round timer.
 * A round is opened once, by the call that moves the game on to it (from the round before, or,
 * for round 1, from a game started with no round open yet), however many servers try at once.
 */
async function beginRound(gameId, roundNumber) {
  const { count } = await prisma.game.updateMany({
    where: {
      id: gameId,
      OR: [{ currentRound: roundNumber - 1 }, { currentRound: roundNumber, roundStartedAt: null }],
    },
    data: {
      currentRound: roundNumber,
      roundStartedAt: new Date(),
      roundSubmissions: 0,
    },
  });
  if (!count) return; // another server has opened it
  const game = await prisma.game.findUnique({ where: { id: gameId }, include: { players: true } });

  const round = await prisma.round.findFirst({ where: { gameId, roundNumber } });

  // Get claimed notes for reveal-proof display
  const gameService = require("../services/gameService");
  const gameState = await gameService.getGameState(gameId, game.hostId);

  io.to(`game:${gameId}`).emit("game:round-start", {
    roundNumber,
    roundId: round?.id,
    timerSecs: game.roundTimerSecs,
    deadline: gameService.roundDeadline(game).toISOString(), // the app counts down to it
    claimedNotes: gameState.claimedNotes || [],
    activePlayers: game.players.filter((p) => p.status === "ACTIVE").length,
  });

  // Auto-skip and reveal at the deadline the room was just sent
  armRoundDeadline(gameId, roundNumber, gameService.roundDeadline(game));
}

/** Reveal round `roundNumber` of the game at `deadline` (at once, if overdue), skipping whoever hasn't guessed. */
function armRoundDeadline(gameId, roundNumber, deadline) {
  schedule(`round:${gameId}:${roundNumber}`, gameId, () => handleRoundTimeout(gameId, roundNumber), deadline);
}

/** Start the round after `revealedRound`, revealed at `revealedAt`, NEXT_ROUND_DELAY_MS after its reveal. */
function armNextRound(gameId, revealedRound, revealedAt) {
  schedule(`next:${gameId}:${revealedRound}`, gameId, () => startNewRound(gameId, revealedRound), new Date(revealedAt.getTime() + NEXT_ROUND_DELAY_MS));
}

/**
 * Run `task` (async), the deadline `key` names in game `gameId`, at `deadline` (a Date; at once,
 * if it has passed), unless that deadline is already armed here, so reading
 * the games again (resumeLiveGames) arms each deadline once. A fault is reported: nobody waits on a
 * timer. The deadline can be armed again once its task has run, so a failed one is tried again at
 * the next read.
 * Only a server with players in the game's room can tell them what the deadline did, and every
 * server running the deadline races to do it, so a server with nobody in the room waits
 * ELSEWHERE_GRACE_MS first: the server the players are on (the old one, during a deploy's overlap)
 * does it, unless it has stopped. A player joining the room here runs it at once (runWaiting).
 */
function schedule(key, gameId, task, deadline) {
  // A closing server leaves its deadlines to the server that takes over
  if (closing || armed.has(key)) return;
  let ran = false;
  const run = () => {
    if (ran) return;
    ran = true;
    waiting.get(gameId)?.delete(key);
    track(task()).catch((err) => {
      console.error(`[WS] timer failed: ${errorLogText(err)}`);
      reportError(err, { tags: { live_games: "deadline" } });
    }).finally(() => armed.delete(key));
  };
  armed.set(key, setTimeout(() => {
    if (isGameLive(gameId)) return run();
    armed.set(key, setTimeout(run, ELSEWHERE_GRACE_MS));
    if (!waiting.has(gameId)) waiting.set(gameId, new Map());
    waiting.get(gameId).set(key, () => { clearTimeout(armed.get(key)); run(); });
  }, deadline.getTime() - Date.now()));
}

/** Run now the deadlines of game `gameId` waiting for its players (schedule), as one has joined. */
function runWaiting(gameId) {
  const runs = [...(waiting.get(gameId)?.values() ?? [])];
  waiting.delete(gameId);
  runs.forEach((run) => run());
}

/**
 * Take up the multi-device games in progress after this server starts (a deploy, a crash), as the
 * server that ran them held their timers in memory: each open round is revealed at its deadline,
 * read from the game (when the round started, and its timer), and a revealed round's next round
 * starts NEXT_ROUND_DELAY_MS after its reveal; a disconnected player is frozen (a host, the game
 * ended) once the reconnect window from their disconnectedAt has passed, as is a player whose
 * socket closed as a server stopped and who hasn't rejoined, and one on a server that has stopped
 * beating (a crash), from its last beat. A deadline that has passed fires at once. Deadlines already armed here are left as they are. Resolves to how many games are live.
 */
async function resumeLiveGames() {
  const games = await prisma.game.findMany({
    where: { status: "IN_PROGRESS", multiplayerType: { not: "PASS_THE_PHONE" } },
    include: {
      // The current round, and one made after it but not opened (its server stopped in between)
      rounds: { orderBy: { roundNumber: "desc" }, take: 2 },
      players: {
        where: { OR: [{ AND: [{ disconnectedAt: { not: null } }, LEFT_GAME] }, onStoppedServer(new Date(Date.now() - STALE_MS))] },
        include: { user: { select: { displayName: true } }, instance: true },
      },
    },
  });
  for (const game of games) {
    const round = game.rounds.find((r) => r.roundNumber === game.currentRound);
    if (round?.endedAt) {
      armNextRound(game.id, round.roundNumber, round.endedAt);
    } else if (round && game.roundStartedAt) {
      // A game started over REST has no round timer running (roundStartedAt is unset)
      armRoundDeadline(game.id, round.roundNumber, require("../services/gameService").roundDeadline(game));
    }
    for (const player of game.players) {
      const absence = player.socketId ? absenceWithServer(player, game) : absenceSince(player.disconnectedAt);
      armReconnectDeadline(game, { userId: player.userId, displayName: player.user.displayName, ...absence });
    }
  }
  return games.length;
}

// Resolves once this server's row exists, so a player's row can name it: from its first beat,
// which a player joining before the first read of the live games waits on (tried again if it fails)
let instanceRow = null;
function instanceReady() {
  instanceRow ??= beat().catch((err) => {
    instanceRow = null;
    throw err;
  });
  return instanceRow;
}

/** Record that this server is running, as of now (INSTANCE_ID). */
function beat() {
  const beatAt = new Date();
  return prisma.apiInstance.upsert({ where: { id: INSTANCE_ID }, create: { id: INSTANCE_ID, beatAt }, update: { beatAt } });
}

/**
 * Take up the live games once this server is listening (resumeLiveGames), and again every
 * RESCAN_MS until it shuts down, each time after beating. A read that fails is reported.
 */
function startLiveGames() {
  const read = (first) => (first ? instanceReady() : beat()).then(resumeLiveGames).then((count) => {
    if (first && count) console.log(`[WS] Resumed ${count} live game(s)`);
  }, (err) => {
    console.error(`[WS] live games not read: ${errorLogText(err)}`);
    reportError(err, { tags: { live_games: "resume" } });
  });
  read(true);
  rescanTimer = setInterval(() => read(false), RESCAN_MS);
  rescanTimer.unref();
}

/**
 * Handle a guess submission in multi-device mode.
 * Uses the existing gameService.submitGuess for evaluation.
 */
async function handleGuess(socket, gameId, guessText, flavourNodeId) {
  const gameService = require("../services/gameService");

  const result = await gameService.submitGuess(gameId, socket.userId, guessText, {
    isGuest: false,
    guestPlayerId: null,
    // Picked on the flavour wheel (Priority 14): anything but a short id is ignored, as over REST
    flavourNodeId: typeof flavourNodeId === "string" && flavourNodeId.length <= 64 ? flavourNodeId : null,
  });

  // Track submission count
  const game = await prisma.game.update({
    where: { id: gameId },
    data: { roundSubmissions: { increment: 1 } },
    include: { players: { where: { status: "ACTIVE" } } },
  });

  // Send private result to the submitting player only
  socket.emit("game:guess-result", {
    ...result,
    private: true, // only this player sees their own result
  });

  // Notify room that a player has submitted (without revealing what)
  io.to(`game:${gameId}`).emit("game:player-submitted", {
    userId: socket.userId,
    submissionsCount: game.roundSubmissions,
    totalActive: game.players.length,
  });

  // Check if all active players have submitted
  if (game.roundSubmissions >= game.players.length) {
    await revealRoundResults(gameId, game.currentRound);
  }

  return result;
}

/**
 * Handle opt-out in multi-device mode.
 */
async function handleOptOut(socket, gameId) {
  const gameService = require("../services/gameService");
  // The game is ended here, once everyone is out, so a failed end is tried again
  // allOut is for ending the game here, and is not part of the answer
  const { allOut, ...result } = await gameService.optOut(gameId, socket.userId, {
    isGuest: false,
    guestPlayerId: null,
  });

  // Increment submission count (opt-out counts as a submission for the round)
  const game = await prisma.game.update({
    where: { id: gameId },
    data: { roundSubmissions: { increment: 1 } },
    include: { players: { where: { status: "ACTIVE" } } },
  });

  io.to(`game:${gameId}`).emit("game:player-opted-out", {
    userId: socket.userId,
    displayName: socket.displayName,
  });

  // Check if all active players submitted or opted out
  const activePlayers = game.players.filter((p) => p.status === "ACTIVE");
  if (allOut) {
    await endGame(gameId, "ALL_OPTED_OUT", { userId: socket.userId, refuseEndedOtherwise: true });
  } else if (game.roundSubmissions >= activePlayers.length + 1) {
    // +1 because the opt-out player was active when we queried but just opted out
    await revealRoundResults(gameId, game.currentRound);
  }

  return result;
}

/**
 * Handle host manually ending the game.
 */
async function handleHostEnd(socket, gameId) {
  const game = await prisma.game.findUnique({ where: { id: gameId } });
  if (!game || game.hostId !== socket.userId) {
    throw new AppError("Only the host can end the game", 403);
  }
  // As over REST, a game that has ended (or expired, or was cancelled) can't be ended again. Over
  // sockets the host can also end a game still in its lobby, which cancels it (#48)
  if (game.status !== "IN_PROGRESS" && game.status !== "LOBBY") {
    throw require("../services/gameService").gameNotInProgress();
  }
  if (game.status === "LOBBY") {
    await require("../services/gameService").cancelLobby(gameId);
    await announceEnded(gameId, "HOST_ENDED", { cancelled: true });
    return { ended: true };
  }

  if (!(await endGame(gameId, "HOST_ENDED", { userId: socket.userId, answered: true }))) {
    return { success: false, error: END_FAILED };
  }
  return { ended: true };
}

// ═══════════════════════════════════════════
//  ROUND MANAGEMENT
// ═══════════════════════════════════════════

/**
 * When the round timer expires, auto-skip any players who haven't submitted
 * and reveal results.
 */
async function handleRoundTimeout(gameId, roundNumber) {
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    include: { players: { where: { status: "ACTIVE" } } },
  });

  // Guard: game might have ended or moved to next round
  if (!game || game.status !== "IN_PROGRESS" || game.currentRound !== roundNumber) {
    return;
  }

  const round = await prisma.round.findFirst({
    where: { gameId, roundNumber },
    include: { guesses: true },
  });

  if (!round) return;
  // Already revealed (everyone submitted before the timer ran out, or another server's deadline).
  // The server that revealed it may have stopped before the next round: it starts from here too,
  // NEXT_ROUND_DELAY_MS after the reveal, unless it has started by then
  if (round.endedAt) {
    armNextRound(gameId, roundNumber, round.endedAt);
    return;
  }
  // Another server may run the same deadline: the one that ends the round skips and reveals
  if (!(await endRound(round.id))) return;

  // Auto-skip players who didn't submit
  const submittedPlayerIds = new Set(round.guesses.map((g) => g.gamePlayerId));
  const gameService = require("../services/gameService");

  for (const player of game.players) {
    if (!submittedPlayerIds.has(player.id)) {
      await gameService.autoSkipTurn(gameId, game.hostId, {
        isGuest: false,
        playerId: player.id,
      }).catch(() => {}); // non-critical if already ended
    }
  }

  await announceReveal(gameId, roundNumber);
}

/**
 * End the round, `roundId`, unless it has ended already. Resolves to whether this call ended it:
 * a round is revealed once, by the call that ended it, however many servers or players reach its
 * end at once.
 */
async function endRound(roundId) {
  const { count } = await prisma.round.updateMany({
    where: { id: roundId, endedAt: null },
    data: { endedAt: new Date() },
  });
  return count > 0;
}

/**
 * Reveal round results to all players simultaneously (delayed reveal), once the round has ended
 * here (a round already ended has been revealed).
 */
async function revealRoundResults(gameId, roundNumber) {
  const round = await prisma.round.findFirst({ where: { gameId, roundNumber } });
  if (!round || !(await endRound(round.id))) return;
  await announceReveal(gameId, roundNumber);
}

/**
 * Tell the room round `roundNumber` has ended: which notes were claimed but not by whom (Section
 * 4.6), and each player their own result. Then end the game, or start the next round.
 */
async function announceReveal(gameId, roundNumber) {
  const round = await prisma.round.findFirst({
    where: { gameId, roundNumber },
    include: {
      guesses: {
        include: { tastingNote: { select: { note: true, genericNote: true } } },
      },
      guestGuesses: {
        include: { tastingNote: { select: { note: true, genericNote: true } } },
      },
    },
  });

  // Build reveal data — notes claimed this round (without attribution)
  const claimedThisRound = [...round.guesses, ...round.guestGuesses]
    .filter((g) => g.isCorrect && g.tastingNote)
    .map((g) => ({
      note: g.tastingNote.note,
      genericNote: g.tastingNote.genericNote,
      isSpecific: g.isSpecific,
    }));

  // Get current scoreboard
  const gameService = require("../services/gameService");
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    include: {
      players: { include: { user: { select: { displayName: true } } } },
      guestPlayers: true,
    },
  });

  const scoreboard = [
    ...game.players.map((p) => ({
      userId: p.userId,
      displayName: p.user.displayName,
      score: p.totalScore,
      status: p.status,
      isGuest: false,
    })),
    ...game.guestPlayers.map((g) => ({
      guestPlayerId: g.id,
      displayName: g.displayName,
      score: g.totalScore,
      status: g.status,
      isGuest: true,
    })),
  ].sort((a, b) => b.score - a.score);

  // Send public round results to all
  io.to(`game:${gameId}`).emit("game:round-reveal", {
    roundNumber,
    claimedThisRound,
    scoreboard: game.scoreboardVisible ? scoreboard : null,
    totalClaimedNotes: claimedThisRound.length, // always shown
  });

  // Send each player their private result
  for (const guess of round.guesses) {
    const player = game.players.find((p) => p.id === guess.gamePlayerId);
    if (player?.socketId) {
      io.to(player.socketId).emit("game:my-round-result", {
        roundNumber,
        guessText: guess.guessText,
        isCorrect: guess.isCorrect,
        isSpecific: guess.isSpecific,
        pointsAwarded: guess.pointsAwarded,
        matchedNote: guess.tastingNote?.note || null,
      });
    }
  }

  // Check game end conditions
  const gameState = await gameService.getGameState(gameId, game.hostId);

  if (gameState.allNotesClaimed && game.mode === "COMPETITIVE") {
    await endGame(gameId, "ALL_NOTES_CLAIMED");
    return;
  }

  // Auto-advance to next round after a brief delay
  armNextRound(gameId, roundNumber, new Date());
}

const END_FAILED = "The game could not be ended. Please try again.";

/**
 * End the game and broadcast results, for an end over a socket or the last opt-out over REST.
 * Resolves to whether the game has ended. Only the end that ended it broadcasts, so the room is
 * told once.
 * gameService.endGameOnce tries a failed end again itself, and reports a fault after the end has
 * committed (recording palate stats) without passing it on, as the game has ended. If the end
 * still fails, the fault is reported (naming `userId`, the player whose event ended the game, if
 * any), nobody is told the game ended, and its room stays, so a later end can complete it. Unless
 * the end is `answered` (the host's own End, whose caller answers the failure), nobody is waiting
 * on an answer (the last opt-out, the last round, every note claimed, the host gone), so the room
 * gets game:end-failed { gameId, error }, and the app can then offer the host End Game: once, as an
 * end tried again that fails again is neither reported nor told to the room. An end that waited on
 * another end of the game, which failed, leaves the report and the room to that end. A game
 * cancelled or expired meanwhile has ended otherwise, with nothing to report or tell the room (#53):
 * an end a player asked for is refused, "Game is not in progress", as an end of an ended game is:
 * the last opt-out (`refuseEndedOtherwise`), and the host's End, which `answered` implies it for.
 * Any other end (nobody asked for it) resolves to true.
 */
async function endGame(gameId, reason, { userId, answered = false, refuseEndedOtherwise = answered } = {}) {
  const gameService = require("../services/gameService");

  let endedNow;
  let unread;
  try {
    ({ endedNow, unread } = await gameService.endGameOnce(gameId, reason, { userId }));
  } catch (err) {
    if (err.waitedOnAnotherEnd) return false;
    // The game was cancelled or expired meanwhile: nothing failed. A player who asked for the end is
    // refused, as for an ended game
    if (err.endedOtherwise) {
      if (refuseEndedOtherwise) throw err;
      return true;
    }
    // The end tried again (each read of the live games tries a revealed last round's end again)
    // and failing again has nothing new to tell the room, or to report
    if (!answered && gamesToldEndFailed.has(gameId)) return false;
    console.error(`[WS] endGame failed, game ${gameId} left in progress: ${err.message}`);
    reportError(err, { userId }); // tagged by endGameOnce with the end that failed
    if (!answered) {
      broadcastToGame(gameId, "game:end-failed", { gameId, error: END_FAILED });
      gamesToldEndFailed.add(gameId);
    }
    return false;
  }
  // Another end completed the game meanwhile, and told the room
  if (endedNow) await announceEnded(gameId, reason, { userId, unread });
  return true;
}

/**
 * Tell the game's room it has ended, by `reason`: game:ended { gameId, reason, status, results },
 * `status` the game's: COMPLETED, or CANCELLED for a lobby its host ended (`cancelled`), which has
 * no results. Only the end that ended the game calls this, over REST or a socket, so the room is
 * told once. The results go only to the game's players and host, as GET /results shows them only to
 * those: a socket in the room whose user is neither (no longer in the game) is told with results
 * null. `userId`: the user whose action ended the game, named in the report of a fault. `unread`:
 * the end could not read the game it ended (and reported that), so the room is told with no
 * results, and they are not read.
 */
async function announceEnded(gameId, reason, { userId, unread = false, cancelled = false } = {}) {
  gamesToldEndFailed.delete(gameId);
  if (!io) return;
  const gameService = require("../services/gameService");
  const status = cancelled ? "CANCELLED" : "COMPLETED";
  // The results are part of the news, not the news: a fault reading them, or who is in the game,
  // still tells the room, with no results to anyone, and is reported
  const room = unread || cancelled ? null : await gameService.getRoomResults(gameId).catch((err) => {
    console.error(`[WS] results of ended game ${gameId} not read: ${err.message}`);
    reportError(err, { userId, tags: { game_end: reason } });
    return null;
  });
  for (const socket of await io.in(`game:${gameId}`).fetchSockets()) {
    socket.emit("game:ended", { gameId, reason, status, results: room?.isInGame(socket.data.userId) ? room.results : null });
  }
}

// ═══════════════════════════════════════════
//  DISCONNECT HANDLING (Section 4.9)
// ═══════════════════════════════════════════

/**
 * Handle socket disconnection.
 * Starts 2-minute reconnect timer for in-progress games.
 */
async function handleDisconnect(socket, _reason) {
  if (closing) return;
  // Find all games this user is currently in, on this socket: a player who has joined again on
  // another (a reload, or another server after a restart) is still there
  const activeGames = await prisma.gamePlayer.findMany({
    where: {
      userId: socket.userId,
      socketId: socket.id,
      status: "ACTIVE",
      game: { status: "IN_PROGRESS" },
    },
    include: { game: true },
  });

  for (const gp of activeGames) {
    const gameId = gp.gameId;

    // Mark as disconnected
    const disconnectedAt = new Date();
    await prisma.gamePlayer.update({
      where: { id: gp.id },
      data: {
        status: "DISCONNECTED",
        disconnectedAt,
        socketId: null,
      },
    });

    // If host disconnected, pause the game for all players
    if (gp.game.hostId === socket.userId) {
      io.to(`game:${gameId}`).emit("game:host-disconnected", {
        message: "Host disconnected. Waiting 2 minutes for reconnection...",
        reconnectDeadline: reconnectDeadline(disconnectedAt).toISOString(),
      });
    } else {
      io.to(`game:${gameId}`).emit("game:player-disconnected", {
        userId: socket.userId,
        displayName: socket.displayName,
        reconnectDeadline: reconnectDeadline(disconnectedAt).toISOString(),
      });
    }

    // Start 2-minute reconnect timer
    armReconnectDeadline(gp.game, { userId: socket.userId, displayName: socket.displayName, ...absenceSince(disconnectedAt) });
  }
}

// A player who has left their game, at their disconnectedAt: disconnected, or still active but with
// no socket, as it closed when the server stopped (closeSocketServer). Joining again on any server
// gives them a socket again (rejoinGame).
const LEFT_GAME = { OR: [{ status: "DISCONNECTED" }, { status: "ACTIVE", socketId: null }] };

// A player still active on a socket held by a server that hasn't beaten since `before` (a Date): it
// has stopped without closing its sockets (a crash)
const onStoppedServer = (before) => ({ status: "ACTIVE", socketId: { not: null }, instance: { beatAt: { lt: before } } });

/** A player who left at `disconnectedAt`, and is still gone as of then (armReconnectDeadline). */
const absenceSince = (disconnectedAt) => ({ leftAt: disconnectedAt, stillLeft: { disconnectedAt, ...LEFT_GAME } });

/**
 * A player, `row` (with its instance), of `game`, on a server that has stopped beating: they left
 * at its last beat, or at the game's start if that came later (they were in its lobby, which a
 * player can sit in without coming back), and are still gone while the server hasn't beaten since
 * (a server that only stalled beats again) and they haven't joined elsewhere (armReconnectDeadline).
 */
const absenceWithServer = ({ socketId, instanceId, instance }, game) => ({
  leftAt: game.startedAt > instance.beatAt ? game.startedAt : instance.beatAt,
  stillLeft: { status: "ACTIVE", socketId, instanceId, instance: { beatAt: instance.beatAt } },
});

/**
 * Freeze a player of `game` who left at `leftAt` once their reconnect window from then has passed,
 * unless they have come back by then (or left again since, which starts a window of its own):
 * `stillLeft` (a filter on their row) says they are still gone as they were. A host who doesn't
 * come back ends the game (HOST_DISCONNECTED); the room is told of anyone else frozen. Only the
 * server whose freeze changed the player goes on to that, so a deadline two servers both run (a
 * restart's overlap) ends the game, or tells the room, once.
 */
function armReconnectDeadline(game, { userId, displayName, leftAt, stillLeft }) {
  const gameId = game.id;
  schedule(`freeze:${gameId}:${userId}:${leftAt.getTime()}`, gameId, async () => {
    const { count } = await prisma.gamePlayer.updateMany({
      where: { gameId, userId, ...stillLeft },
      data: { status: "FROZEN" },
    });
    if (!count) return;

    if (game.hostId === userId) {
      // Host didn't reconnect — end game
      await endGame(gameId, "HOST_DISCONNECTED");
    } else {
      io.to(`game:${gameId}`).emit("game:player-frozen", {
        userId,
        displayName,
        message: "Player did not reconnect. Score frozen.",
      });
    }
  }, reconnectDeadline(leftAt));
}

/** When a player who left at `disconnectedAt` is frozen, unless they have come back. */
function reconnectDeadline(disconnectedAt) {
  return new Date(disconnectedAt.getTime() + reconnectWindowMs);
}

// ═══════════════════════════════════════════
//  STATE HELPERS
// ═══════════════════════════════════════════

/**
 * Get current lobby state for a game.
 */
async function getLobbyState(gameId) {
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    include: {
      players: { include: { user: { select: { id: true, displayName: true, avatarUrl: true } } } },
      guestPlayers: { select: { id: true, displayName: true, playerOrder: true } },
      host: { select: { id: true, displayName: true } },
    },
  });

  if (!game) return null;

  return {
    gameId: game.id,
    gameCode: game.gameCode,
    hostId: game.hostId,
    hostName: game.host.displayName,
    status: game.status,
    multiplayerType: game.multiplayerType,
    mode: game.mode,
    tasteMode: game.tasteMode,
    roundTimerSecs: game.roundTimerSecs,
    maxRounds: game.maxRounds,
    lobbyExpiresAt: game.lobbyExpiresAt,
    players: game.players.map((p) => ({
      userId: p.userId,
      displayName: p.user.displayName,
      avatarUrl: p.user.avatarUrl,
      isHost: p.userId === game.hostId,
      isGuest: false,
    })),
    guestPlayers: game.guestPlayers.map((g) => ({
      guestPlayerId: g.id,
      displayName: g.displayName,
      isGuest: true,
    })),
  };
}

/**
 * Get in-progress game room state (for reconnections).
 */
async function getGameRoomState(gameId) {
  const gameService = require("../services/gameService");
  try {
    // Use the host as context user (game state is the same for all in multi-device)
    const game = await prisma.game.findUnique({ where: { id: gameId } });
    if (!game) return null;
    return await gameService.getGameState(gameId, game.hostId);
  } catch {
    return null;
  }
}

/**
 * Broadcast to a specific game room.
 */
function broadcastToGame(gameId, event, data) {
  if (io) {
    io.to(`game:${gameId}`).emit(event, data);
  }
}

/**
 * Send to a specific socket.
 */
function sendToSocket(socketId, event, data) {
  if (io) {
    io.to(socketId).emit(event, data);
  }
}

/**
 * Whether any player's socket is in the game's room on this server. Its round timers and
 * reconnect windows run here too, so the game is still being run, however long since it last
 * changed. Rooms are held in this process: the API runs as one instance.
 */
function isGameLive(gameId) {
  return Boolean(io?.sockets.adapter.rooms.get(`game:${gameId}`)?.size);
}

/**
 * Close the socket server as the API shuts down (SIGTERM): its sockets close without their players
 * being marked disconnected, so they rejoin the server that takes over as the players they were.
 * Each player of a game in progress whose socket this is has left as of now, still active, with
 * no socket, so one who doesn't rejoin any server within the reconnect window is frozen (a host,
 * the game ended), as if they had disconnected (owner decision on #37). This server runs no more
 * deadlines, and takes no more joins, but first finishes what it has started (a deadline running,
 * an event being handled), for at most DRAIN_MS, so a reveal under way reaches its room and each
 * player, and is written whole. Resolves once that work is done and the sockets' closing written
 * (or has failed, which is reported); `callback` runs once the server has closed.
 */
async function closeSocketServer(callback) {
  closing = true;
  // The deadlines are the next server's to run now
  clearInterval(rescanTimer);
  armed.forEach((timer) => clearTimeout(timer));
  armed.clear();
  waiting.clear();
  // The sockets open now close with the server: their players are still told what the work
  // finished below sends them (a reveal, their own result), before that is recorded
  const socketIds = [...io.sockets.sockets.keys()];
  // Work that starts while it finishes (another game's last guess) is finished too, by the same time
  const until = Date.now() + DRAIN_MS;
  while (running.size && Date.now() < until) {
    await Promise.race([
      Promise.allSettled([...running]),
      new Promise((resolve) => setTimeout(resolve, until - Date.now()).unref()),
    ]);
  }
  if (socketIds.length) {
    // A row being written (by work the drain gave up on) is passed over, so it holds neither the
    // others nor the stop: unrecorded, its player is gone as of this server's last beat instead. A
    // write that only refers to the row (a guess another server adds) doesn't hold it
    const recorded = prisma.$transaction(async (tx) => {
      const unlocked = await tx.$queryRaw`SELECT p.id FROM game_players p JOIN games g ON g.id = p."gameId"
        WHERE p."socketId" = ANY(${socketIds}) AND g.status = 'IN_PROGRESS' FOR NO KEY UPDATE OF p SKIP LOCKED`;
      return tx.gamePlayer.updateMany({
        where: { id: { in: unlocked.map((row) => row.id) } },
        data: { socketId: null, disconnectedAt: new Date() },
      });
    });
    recorded.catch(() => {}); // given up on below, it may still fail as the process exits
    // A database too slow to answer doesn't hold the stop past its time either
    await withTimeout(recorded, CLOSE_WRITE_MS, `not written within ${CLOSE_WRITE_MS} ms`).catch((err) => {
      console.error(`[WS] players' sockets closing not recorded: ${errorLogText(err)}`);
      reportError(err, { tags: { live_games: "shutdown" } });
    });
  }
  io.close(callback);
}

/**
 * Get the Socket.io instance.
 */
function getIO() {
  return io;
}

module.exports = {
  initSocketServer,
  RESCAN_MS,
  RECONNECT_WINDOW_MS,
  DRAIN_MS,
  CLOSE_WRITE_MS,
  startLiveGames,
  closeSocketServer,
  endGame,
  announceEnded,
  broadcastToGame,
  sendToSocket,
  getIO,
  getLobbyState,
  isGameLive,
};
