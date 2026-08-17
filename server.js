'use strict';

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const {
  MIN_PLAYERS,
  MAX_PLAYERS,
  MAX_VOTE_ROUNDS,
  VOTE_SECONDS,
  WOLF_GUESS_SECONDS,
  pickRandomTopicPair,
  assignRandomWolves,
  buildFactionMap,
  isValidFactionAssignment,
  fillMissingVotes,
  tallyVotes,
  decideRoundOutcome,
  judgeOutcome
} = require('./lib/gameLogic');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

const PORT = process.env.PORT || 3003;
const SKIN_IDS = new Set(['gold', 'ruby', 'sapphire', 'jade', 'amber', 'violet', 'rose', 'silver']);
const MAX_AVATAR_LENGTH = 80000;
const MAX_NAME_LENGTH = 16;
const MAX_PASSCODE_LENGTH = 24;
const MAX_CHAT_LENGTH = 40;
const MAX_WORD_LENGTH = 20;
const MAX_GUESS_LENGTH = 30;
const MIN_DISCUSSION_SECONDS = 30;
const MAX_DISCUSSION_SECONDS = 1800;
const DEFAULT_DISCUSSION_SECONDS = 180;

app.use(express.static(path.join(__dirname, 'public')));

function sanitizeAvatar(avatar) {
  if (avatar && avatar.type === 'custom' && typeof avatar.value === 'string' &&
      avatar.value.startsWith('data:image/') && avatar.value.length <= MAX_AVATAR_LENGTH) {
    return { type: 'custom', value: avatar.value };
  }
  if (avatar && avatar.type === 'skin' && typeof avatar.value === 'string' && SKIN_IDS.has(avatar.value)) {
    return { type: 'skin', value: avatar.value };
  }
  return { type: 'skin', value: 'gold' };
}

// ---------------------------------------------------------------------------
// 部屋管理
// ---------------------------------------------------------------------------

const rooms = new Map();

function createRoom(passcode) {
  const room = {
    passcode,
    players: [], // { id, name, seat, connected, token, avatar }
    phase: 'waiting', // waiting -> topic -> discussion -> voting -> (wolfguess) -> result
    finished: false,

    villageWord: '',
    wolfWord: '',
    wolfSeats: new Set(),
    discussionSeconds: DEFAULT_DISCUSSION_SECONDS,

    factionMap: {}, // seat -> 'villager' | 'wolf'（ゲーム開始時に確定）
    discussionEndsAt: null,
    discussionTimer: null,

    voteRound: 0,
    voteCandidates: [],
    votes: {}, // seat -> targetSeat（現在のラウンドぶん）
    voteEndsAt: null,
    voteTimer: null,
    voteHistory: [], // 過去ラウンドの集計結果

    accusedSeat: null,
    wolfGuessSeat: null,
    wolfGuessDeadlineAt: null,
    wolfGuessTimer: null,
    wolfGuessText: null,
    wolfGuessResult: null, // null | 'correct' | 'incorrect'

    winner: null, // 'village' | 'wolf'
    winReason: null,

    log: [],
    rematchReady: new Set(),
    createdAt: Date.now()
  };
  rooms.set(passcode, room);
  return room;
}

function isStarted(room) {
  return room.phase !== 'waiting';
}

function addLog(room, message) {
  room.log.push({ t: Date.now(), message });
  if (room.log.length > 60) room.log.shift();
}

function playerBySeat(room, seat) {
  return room.players.find((p) => p.seat === seat);
}

function nameOf(room, seat) {
  const p = playerBySeat(room, seat);
  return p ? p.name : '?';
}

function clearTimer(room, key) {
  if (room[key]) {
    clearTimeout(room[key]);
    room[key] = null;
  }
}

function clearAllTimers(room) {
  clearTimer(room, 'discussionTimer');
  clearTimer(room, 'voteTimer');
  clearTimer(room, 'wolfGuessTimer');
}

function emitToSeat(room, seat, event, payload) {
  const p = playerBySeat(room, seat);
  if (!p) return;
  const sock = io.sockets.sockets.get(p.id);
  if (!sock) return;
  sock.emit(event, payload);
}

// お題・陣営の「編集中の中身」はホストにしか送らない（他プレイヤーに見えたら即ネタバレになるため）
function sendHostSetupState(room) {
  if (room.phase !== 'waiting') return;
  emitToSeat(room, 0, 'host_setup_state', {
    villageWord: room.villageWord,
    wolfWord: room.wolfWord,
    wolfSeats: Array.from(room.wolfSeats),
    discussionSeconds: room.discussionSeconds
  });
}

// 各プレイヤーには「自分のワードだけ」を個別に送る（自分が村人か人狼かは明示しない）
function sendPrivateWords(room) {
  room.players.forEach((p) => {
    const isWolf = room.factionMap[p.seat] === 'wolf';
    emitToSeat(room, p.seat, 'your_word', { word: isWolf ? room.wolfWord : room.villageWord });
  });
}

function publicState(room) {
  const revealed = room.phase === 'result';
  return {
    passcode: room.passcode,
    phase: room.phase,
    finished: room.finished,
    players: room.players.map((p) => ({
      seat: p.seat,
      name: p.name,
      connected: p.connected,
      avatar: p.avatar,
      voted: room.phase === 'voting' ? Object.prototype.hasOwnProperty.call(room.votes, p.seat) : false,
      ready: room.phase === 'result' ? room.rematchReady.has(p.seat) : false
    })),
    hostSeat: 0,
    minPlayers: MIN_PLAYERS,
    maxPlayers: MAX_PLAYERS,

    topicsReady: !!(room.villageWord && room.wolfWord),
    wolfCount: room.phase === 'waiting' ? null : (room.wolfSeats ? room.wolfSeats.size : null),
    factionReady: room.wolfSeats.size >= 1 && room.wolfSeats.size < room.players.length,

    discussionSeconds: room.discussionSeconds,
    discussionEndsAt: room.phase === 'discussion' ? room.discussionEndsAt : null,

    voteRound: room.phase === 'voting' ? room.voteRound : (room.voteRound || null),
    voteCandidates: room.phase === 'voting' ? room.voteCandidates : [],
    voteEndsAt: room.phase === 'voting' ? room.voteEndsAt : null,
    voteHistory: room.voteHistory,

    accusedSeat: room.accusedSeat,
    wolfGuessSeat: room.wolfGuessSeat,
    wolfGuessDeadlineAt: room.phase === 'wolfguess' ? room.wolfGuessDeadlineAt : null,
    wolfGuessText: room.wolfGuessText,
    wolfGuessResult: room.wolfGuessResult,

    winner: room.winner,
    winReason: room.winReason,
    villageWord: revealed ? room.villageWord : null,
    wolfWord: revealed ? room.wolfWord : null,
    factions: revealed ? room.factionMap : null,

    log: room.log.slice(-50),
    rematchReadySeats: room.phase === 'result' ? Array.from(room.rematchReady) : [],
    serverNow: Date.now()
  };
}

function broadcastState(room) {
  io.to(room.passcode).emit('room_update', publicState(room));
}

// ---------------------------------------------------------------------------
// ゲーム進行
// ---------------------------------------------------------------------------

function startGame(room) {
  clearAllTimers(room);
  room.phase = 'topic';
  room.finished = false;
  const seats = room.players.map((p) => p.seat);
  room.factionMap = buildFactionMap(seats, Array.from(room.wolfSeats));
  room.voteRound = 0;
  room.voteCandidates = [];
  room.votes = {};
  room.voteHistory = [];
  room.accusedSeat = null;
  room.wolfGuessSeat = null;
  room.wolfGuessText = null;
  room.wolfGuessResult = null;
  room.wolfGuessDeadlineAt = null;
  room.discussionEndsAt = null;
  room.voteEndsAt = null;
  room.winner = null;
  room.winReason = null;
  room.rematchReady = new Set();
  room.log = [];

  addLog(room, `ゲーム開始！ ${room.wolfSeats.size}人の人狼が紛れ込んでいます`);
  addLog(room, '各自の画面にお題が表示されます。ホストが「議論を始める」を押すとスタートします');

  broadcastState(room);
  sendPrivateWords(room);
}

function beginDiscussion(room) {
  clearTimer(room, 'discussionTimer');
  room.phase = 'discussion';
  room.discussionEndsAt = Date.now() + room.discussionSeconds * 1000;
  addLog(room, '議論が始まりました！');
  room.discussionTimer = setTimeout(() => onDiscussionTimeout(room), room.discussionSeconds * 1000);
  broadcastState(room);
}

function onDiscussionTimeout(room) {
  if (!rooms.has(room.passcode) || room.phase !== 'discussion') return;
  addLog(room, '議論の時間が終了しました');
  beginVoting(room, 1, room.players.map((p) => p.seat));
}

function beginVoting(room, round, candidates) {
  clearAllTimers(room);
  room.phase = 'voting';
  room.voteRound = round;
  room.voteCandidates = candidates.slice();
  room.votes = {};
  room.accusedSeat = null;
  room.voteEndsAt = Date.now() + VOTE_SECONDS * 1000;
  if (round === 1) {
    addLog(room, '投票タイムです。人狼だと思う人に投票してください（30秒以内）');
  } else {
    const names = candidates.map((s) => nameOf(room, s)).join('、');
    addLog(room, `同率だったため決選投票（${round}回目）です。対象: ${names}`);
  }
  room.voteTimer = setTimeout(() => onVoteTimeout(room), VOTE_SECONDS * 1000);
  broadcastState(room);
}

function onVoteTimeout(room) {
  if (!rooms.has(room.passcode) || room.phase !== 'voting') return;
  resolveVoting(room);
}

function resolveVoting(room) {
  clearTimer(room, 'voteTimer');
  const voterSeats = room.players.map((p) => p.seat);
  const { votes: filled, autoFilled } = fillMissingVotes(room.votes, voterSeats, room.voteCandidates);
  const { counts } = tallyVotes(filled, room.voteCandidates);

  if (autoFilled.length > 0) {
    addLog(room, `${autoFilled.length}人が時間内に投票しなかったため、ランダムな相手へ自動投票されました`);
  }

  const outcome = decideRoundOutcome(counts, room.voteCandidates, room.voteRound, MAX_VOTE_ROUNDS);
  room.voteHistory.push({
    round: room.voteRound,
    counts,
    candidates: room.voteCandidates.slice(),
    autoFilledCount: autoFilled.length
  });

  if (outcome.status === 'runoff') {
    beginVoting(room, room.voteRound + 1, outcome.candidates);
    return;
  }

  const accusedSeat = outcome.accusedId;
  room.accusedSeat = accusedSeat;
  addLog(room, `投票の結果、${nameOf(room, accusedSeat)} が最も疑われました`);

  if (room.factionMap[accusedSeat] === 'wolf') {
    beginWolfGuess(room);
  } else {
    finishGame(room, judgeOutcome(accusedSeat, room.factionMap, null));
  }
}

function beginWolfGuess(room) {
  clearTimer(room, 'wolfGuessTimer');
  room.phase = 'wolfguess';
  room.wolfGuessSeat = room.accusedSeat;
  room.wolfGuessText = null;
  room.wolfGuessResult = null;
  room.wolfGuessDeadlineAt = Date.now() + WOLF_GUESS_SECONDS * 1000;
  addLog(room, `${nameOf(room, room.accusedSeat)} は人狼でした！村人のお題を当てれば逆転勝利です（30秒以内）`);
  room.wolfGuessTimer = setTimeout(() => onWolfGuessTimeout(room), WOLF_GUESS_SECONDS * 1000);
  broadcastState(room);
}

function onWolfGuessTimeout(room) {
  if (!rooms.has(room.passcode) || room.phase !== 'wolfguess' || room.wolfGuessResult) return;
  addLog(room, '回答時間切れです');
  finishGame(room, judgeOutcome(room.accusedSeat, room.factionMap, false));
}

function finishGame(room, resultObj) {
  clearAllTimers(room);
  room.phase = 'result';
  room.finished = true;
  room.winner = resultObj.winner;
  room.winReason = resultObj.reason;
  room.rematchReady = new Set();

  addLog(room, `村人ワード「${room.villageWord}」／人狼ワード「${room.wolfWord}」`);
  room.players.forEach((p) => {
    addLog(room, `${p.name}: ${room.factionMap[p.seat] === 'wolf' ? '人狼' : '村人'}`);
  });
  addLog(room, room.winner === 'village' ? '村人側の勝利です！' : '人狼側の勝利です！');

  broadcastState(room);
}

function resetToWaiting(room) {
  clearAllTimers(room);
  room.phase = 'waiting';
  room.finished = false;
  room.villageWord = '';
  room.wolfWord = '';
  room.wolfSeats = new Set();
  room.factionMap = {};
  room.voteRound = 0;
  room.voteCandidates = [];
  room.votes = {};
  room.voteHistory = [];
  room.accusedSeat = null;
  room.wolfGuessSeat = null;
  room.wolfGuessText = null;
  room.wolfGuessResult = null;
  room.wolfGuessDeadlineAt = null;
  room.discussionEndsAt = null;
  room.voteEndsAt = null;
  room.winner = null;
  room.winReason = null;
  room.rematchReady = new Set();
  addLog(room, '次のラウンドの準備中です。ホストがお題と陣営を設定してください');
  broadcastState(room);
  sendHostSetupState(room);
}

function removePlayerFromRoom(room, socketId) {
  const idx = room.players.findIndex((p) => p.id === socketId);
  if (idx === -1) return;
  const player = room.players[idx];

  if (!isStarted(room)) {
    room.players.splice(idx, 1);
    room.players.forEach((p, i) => (p.seat = i));
    addLog(room, `${player.name} が退室しました`);
    if (room.wolfSeats.size > 0) {
      room.wolfSeats = new Set(); // 座席番号がずれるため、陣営割り当てはリセットする
      addLog(room, '退室者がいたため、陣営の割り当てをリセットしました。再度設定してください');
    }
    if (room.players.length === 0) {
      rooms.delete(room.passcode);
      return;
    }
    sendHostSetupState(room);
  } else {
    player.connected = false;
    room.rematchReady.delete(player.seat);
    addLog(room, `${player.name} が切断しました`);
  }
  broadcastState(room);
}

function abortRoom(room, byName) {
  clearAllTimers(room);
  io.to(room.passcode).emit('game_aborted', { by: byName || '?' });
  const socketIds = room.players.map((p) => p.id);
  rooms.delete(room.passcode);
  socketIds.forEach((id) => {
    const sock = io.sockets.sockets.get(id);
    if (!sock) return;
    sock.leave(room.passcode);
    sock.data.passcode = undefined;
    sock.data.seat = undefined;
  });
}

// ---------------------------------------------------------------------------
// Socket.io
// ---------------------------------------------------------------------------

io.on('connection', (socket) => {
  socket.on('join_room', ({ passcode, name, avatar }, ack) => {
    try {
      const code = String(passcode || '').trim();
      const playerName = String(name || '').trim().slice(0, MAX_NAME_LENGTH) || 'プレイヤー';
      const safeAvatar = sanitizeAvatar(avatar);

      if (!code) return ack && ack({ ok: false, error: 'パスコードを入力してください' });
      if (code.length > MAX_PASSCODE_LENGTH) return ack && ack({ ok: false, error: 'パスコードが長すぎます' });

      let room = rooms.get(code);
      if (!room) room = createRoom(code);

      if (isStarted(room)) {
        return ack && ack({ ok: false, error: 'このパスコードの部屋はすでにゲームが開始されています' });
      }
      if (room.players.length >= MAX_PLAYERS) {
        return ack && ack({ ok: false, error: `この部屋は満員です（最大${MAX_PLAYERS}人）` });
      }

      const seat = room.players.length;
      const token = crypto.randomBytes(12).toString('hex');
      room.players.push({ id: socket.id, name: playerName, seat, connected: true, token, avatar: safeAvatar });

      socket.data.passcode = code;
      socket.data.seat = seat;
      socket.join(code);

      addLog(room, `${playerName} が入室しました（${room.players.length}/${MAX_PLAYERS}）`);

      ack && ack({ ok: true, seat, passcode: code, token });
      broadcastState(room);
      if (seat === 0) sendHostSetupState(room);
    } catch (err) {
      console.error(err);
      ack && ack({ ok: false, error: 'サーバーエラーが発生しました' });
    }
  });

  socket.on('update_avatar', ({ avatar }) => {
    const code = socket.data.passcode;
    const seat = socket.data.seat;
    if (code === undefined || seat === undefined) return;
    const room = rooms.get(code);
    if (!room || isStarted(room)) return;
    const player = playerBySeat(room, seat);
    if (!player) return;
    player.avatar = sanitizeAvatar(avatar);
    broadcastState(room);
  });

  socket.on('update_topic', ({ villageWord, wolfWord }, ack) => {
    const code = socket.data.passcode;
    const seat = socket.data.seat;
    if (code === undefined || seat === undefined) return ack && ack({ ok: false, error: '不正な状態です' });
    const room = rooms.get(code);
    if (!room || isStarted(room)) return ack && ack({ ok: false, error: '今は変更できません' });
    if (seat !== 0) return ack && ack({ ok: false, error: 'ホストだけが設定できます' });

    const v = String(villageWord || '').trim().slice(0, MAX_WORD_LENGTH);
    const w = String(wolfWord || '').trim().slice(0, MAX_WORD_LENGTH);
    if (!v || !w) return ack && ack({ ok: false, error: '両方のワードを入力してください' });
    if (v.toLowerCase() === w.toLowerCase()) {
      return ack && ack({ ok: false, error: '村人ワードと人狼ワードは違う言葉にしてください' });
    }

    room.villageWord = v;
    room.wolfWord = w;
    ack && ack({ ok: true });
    sendHostSetupState(room);
    broadcastState(room);
  });

  socket.on('random_topic', (ack) => {
    const code = socket.data.passcode;
    const seat = socket.data.seat;
    if (code === undefined || seat === undefined) return ack && ack({ ok: false, error: '不正な状態です' });
    const room = rooms.get(code);
    if (!room || isStarted(room)) return ack && ack({ ok: false, error: '今は変更できません' });
    if (seat !== 0) return ack && ack({ ok: false, error: 'ホストだけが設定できます' });

    const [v, w] = pickRandomTopicPair();
    room.villageWord = v;
    room.wolfWord = w;
    ack && ack({ ok: true, villageWord: v, wolfWord: w });
    sendHostSetupState(room);
    broadcastState(room);
  });

  socket.on('update_discussion_seconds', ({ seconds }, ack) => {
    const code = socket.data.passcode;
    const seat = socket.data.seat;
    if (code === undefined || seat === undefined) return ack && ack({ ok: false, error: '不正な状態です' });
    const room = rooms.get(code);
    if (!room || isStarted(room)) return ack && ack({ ok: false, error: '今は変更できません' });
    if (seat !== 0) return ack && ack({ ok: false, error: 'ホストだけが設定できます' });

    const n = Math.round(Number(seconds));
    if (!Number.isFinite(n) || n < MIN_DISCUSSION_SECONDS || n > MAX_DISCUSSION_SECONDS) {
      return ack && ack({ ok: false, error: `${MIN_DISCUSSION_SECONDS}〜${MAX_DISCUSSION_SECONDS}秒の範囲で指定してください` });
    }
    room.discussionSeconds = n;
    ack && ack({ ok: true });
    sendHostSetupState(room);
    broadcastState(room);
  });

  socket.on('update_wolf_seats', ({ wolfSeats }, ack) => {
    const code = socket.data.passcode;
    const seat = socket.data.seat;
    if (code === undefined || seat === undefined) return ack && ack({ ok: false, error: '不正な状態です' });
    const room = rooms.get(code);
    if (!room || isStarted(room)) return ack && ack({ ok: false, error: '今は変更できません' });
    if (seat !== 0) return ack && ack({ ok: false, error: 'ホストだけが設定できます' });
    if (!Array.isArray(wolfSeats)) return ack && ack({ ok: false, error: '不正な指定です' });

    const validSeats = new Set(room.players.map((p) => p.seat));
    const chosen = Array.from(new Set(wolfSeats.filter((s) => validSeats.has(s))));
    if (chosen.length > room.players.length - 1) {
      return ack && ack({ ok: false, error: '村人が最低1人は必要です' });
    }
    room.wolfSeats = new Set(chosen);
    ack && ack({ ok: true });
    sendHostSetupState(room);
    broadcastState(room);
  });

  socket.on('random_wolves', ({ count }, ack) => {
    const code = socket.data.passcode;
    const seat = socket.data.seat;
    if (code === undefined || seat === undefined) return ack && ack({ ok: false, error: '不正な状態です' });
    const room = rooms.get(code);
    if (!room || isStarted(room)) return ack && ack({ ok: false, error: '今は変更できません' });
    if (seat !== 0) return ack && ack({ ok: false, error: 'ホストだけが設定できます' });

    const n = Math.round(Number(count));
    if (!Number.isFinite(n) || n < 1 || n > room.players.length - 1) {
      return ack && ack({ ok: false, error: '人狼の人数が不正です（村人が最低1人は必要）' });
    }
    room.wolfSeats = new Set(assignRandomWolves(room.players.map((p) => p.seat), n));
    ack && ack({ ok: true });
    sendHostSetupState(room);
    broadcastState(room);
  });

  socket.on('start_game', (ack) => {
    const code = socket.data.passcode;
    const seat = socket.data.seat;
    if (code === undefined || seat === undefined) return ack && ack({ ok: false, error: '不正な状態です' });
    const room = rooms.get(code);
    if (!room || isStarted(room)) return ack && ack({ ok: false, error: '開始できません' });
    if (seat !== 0) return ack && ack({ ok: false, error: 'ホストだけがゲームを開始できます' });
    if (room.players.length < MIN_PLAYERS) {
      return ack && ack({ ok: false, error: `最低${MIN_PLAYERS}人集まってから開始してください` });
    }
    if (!room.villageWord || !room.wolfWord) {
      return ack && ack({ ok: false, error: 'お題（村人ワード・人狼ワード）を設定してください' });
    }
    const seats = room.players.map((p) => p.seat);
    const factionMap = buildFactionMap(seats, Array.from(room.wolfSeats));
    if (!isValidFactionAssignment(factionMap)) {
      return ack && ack({ ok: false, error: '人狼を最低1人、村人を最低1人は割り当ててください' });
    }
    ack && ack({ ok: true });
    startGame(room);
  });

  socket.on('start_discussion', (ack) => {
    const code = socket.data.passcode;
    const seat = socket.data.seat;
    if (code === undefined || seat === undefined) return ack && ack({ ok: false, error: '不正な状態です' });
    const room = rooms.get(code);
    if (!room || room.phase !== 'topic') return ack && ack({ ok: false, error: '今は開始できません' });
    if (seat !== 0) return ack && ack({ ok: false, error: 'ホストだけが開始できます' });
    ack && ack({ ok: true });
    beginDiscussion(room);
  });

  socket.on('end_discussion', (ack) => {
    const code = socket.data.passcode;
    const seat = socket.data.seat;
    if (code === undefined || seat === undefined) return ack && ack({ ok: false, error: '不正な状態です' });
    const room = rooms.get(code);
    if (!room || room.phase !== 'discussion') return ack && ack({ ok: false, error: '今は終了できません' });
    if (seat !== 0) return ack && ack({ ok: false, error: 'ホストだけが終了できます' });
    ack && ack({ ok: true });
    addLog(room, 'ホストが議論を切り上げました');
    beginVoting(room, 1, room.players.map((p) => p.seat));
  });

  socket.on('cast_vote', ({ targetSeat }, ack) => {
    const code = socket.data.passcode;
    const seat = socket.data.seat;
    if (code === undefined || seat === undefined) return ack && ack({ ok: false, error: '不正な状態です' });
    const room = rooms.get(code);
    if (!room || room.phase !== 'voting') return ack && ack({ ok: false, error: '今は投票できません' });
    if (typeof targetSeat !== 'number' || !room.voteCandidates.includes(targetSeat)) {
      return ack && ack({ ok: false, error: '不正な投票先です' });
    }
    if (targetSeat === seat) return ack && ack({ ok: false, error: '自分には投票できません' });

    room.votes[seat] = targetSeat;
    ack && ack({ ok: true });
    broadcastState(room);
  });

  socket.on('submit_wolf_guess', ({ text }, ack) => {
    const code = socket.data.passcode;
    const seat = socket.data.seat;
    if (code === undefined || seat === undefined) return ack && ack({ ok: false, error: '不正な状態です' });
    const room = rooms.get(code);
    if (!room || room.phase !== 'wolfguess') return ack && ack({ ok: false, error: '今は回答できません' });
    if (room.wolfGuessSeat !== seat) return ack && ack({ ok: false, error: 'あなたが回答する場面ではありません' });
    if (room.wolfGuessResult) return ack && ack({ ok: false, error: 'すでに判定済みです' });

    const clean = String(text || '').trim().slice(0, MAX_GUESS_LENGTH);
    if (!clean) return ack && ack({ ok: false, error: '回答を入力してください' });

    room.wolfGuessText = clean;
    clearTimer(room, 'wolfGuessTimer');
    room.wolfGuessDeadlineAt = null; // 回答済みなので、以後はホストの判定待ち（カウントダウンは止める）
    addLog(room, `${nameOf(room, seat)} が「${clean}」と回答しました。ホストの判定をお待ちください`);
    ack && ack({ ok: true });
    broadcastState(room);
  });

  socket.on('judge_wolf_guess', ({ correct }, ack) => {
    const code = socket.data.passcode;
    const seat = socket.data.seat;
    if (code === undefined || seat === undefined) return ack && ack({ ok: false, error: '不正な状態です' });
    const room = rooms.get(code);
    if (!room || room.phase !== 'wolfguess') return ack && ack({ ok: false, error: '今は判定できません' });
    if (seat !== 0) return ack && ack({ ok: false, error: 'ホストだけが判定できます' });
    if (room.wolfGuessResult) return ack && ack({ ok: false, error: 'すでに判定済みです' });

    const isCorrect = !!correct;
    room.wolfGuessResult = isCorrect ? 'correct' : 'incorrect';
    ack && ack({ ok: true });
    finishGame(room, judgeOutcome(room.accusedSeat, room.factionMap, isCorrect));
  });

  socket.on('rejoin', ({ passcode, token }, ack) => {
    try {
      const code = String(passcode || '').trim();
      const room = rooms.get(code);
      if (!room) return ack && ack({ ok: false, error: '部屋が見つかりませんでした' });

      const player = room.players.find((p) => p.token === token);
      if (!player) return ack && ack({ ok: false, error: '再接続できませんでした' });

      player.id = socket.id;
      player.connected = true;

      socket.data.passcode = code;
      socket.data.seat = player.seat;
      socket.join(code);

      addLog(room, `${player.name} が再接続しました`);

      ack && ack({ ok: true, seat: player.seat, passcode: code, token, name: player.name });
      broadcastState(room);
      if (player.seat === 0 && room.phase === 'waiting') sendHostSetupState(room);
      if (isStarted(room) && room.phase !== 'result' && room.factionMap[player.seat]) {
        const isWolf = room.factionMap[player.seat] === 'wolf';
        emitToSeat(room, player.seat, 'your_word', { word: isWolf ? room.wolfWord : room.villageWord });
      }
    } catch (err) {
      console.error(err);
      ack && ack({ ok: false, error: 'サーバーエラーが発生しました' });
    }
  });

  socket.on('play_again', () => {
    const code = socket.data.passcode;
    const seat = socket.data.seat;
    if (code === undefined || seat === undefined) return;
    const room = rooms.get(code);
    if (!room || room.phase !== 'result') return;

    const player = playerBySeat(room, seat);
    if (!player || !player.connected) return;

    room.rematchReady.add(seat);
    addLog(room, `${player.name} が「もう一度遊ぶ」を選びました（${room.rematchReady.size}/${room.players.length}）`);

    const allConnected = room.players.every((p) => p.connected);
    if (allConnected && room.rematchReady.size === room.players.length) {
      resetToWaiting(room);
    } else {
      broadcastState(room);
    }
  });

  socket.on('abandon_game', () => {
    const code = socket.data.passcode;
    const seat = socket.data.seat;
    if (code === undefined || seat === undefined) return;
    const room = rooms.get(code);
    if (!room || !isStarted(room) || room.phase === 'result') return;
    const player = playerBySeat(room, seat);
    abortRoom(room, player ? player.name : '?');
  });

  socket.on('send_chat', ({ text }) => {
    const code = socket.data.passcode;
    const seat = socket.data.seat;
    if (code === undefined || seat === undefined) return;
    const room = rooms.get(code);
    if (!room) return;
    const player = playerBySeat(room, seat);
    if (!player) return;
    const clean = String(text || '').trim().slice(0, MAX_CHAT_LENGTH);
    if (!clean) return;
    io.to(code).emit('chat_message', {
      seat,
      name: player.name,
      text: clean,
      t: Date.now()
    });
  });

  socket.on('leave_room', () => {
    const code = socket.data.passcode;
    if (!code) return;
    const room = rooms.get(code);
    if (room) removePlayerFromRoom(room, socket.id);
    socket.leave(code);
    socket.data.passcode = undefined;
    socket.data.seat = undefined;
  });

  socket.on('disconnect', () => {
    const code = socket.data.passcode;
    if (!code) return;
    const room = rooms.get(code);
    if (room) removePlayerFromRoom(room, socket.id);
  });
});

server.listen(PORT, () => {
  console.log(`ワードウルフ ONLINE サーバー起動: http://localhost:${PORT}`);
});
