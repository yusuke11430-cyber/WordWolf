'use strict';

// ワードウルフ ONLINE — 純粋ロジック。外部パッケージに依存せず、
// server.js と test/logic.test.js の両方から require される。
//
// ゲームの流れ：
// 1. ホストが「村人ワード」「人狼ワード」を決め、参加者それぞれを村人／人狼どちらかの
//    陣営に割り振る（人狼は1人でも複数人でもよい。最低1人ずつ必要）。
// 2. 全員に自分の陣営のワードだけが見える（誰が人狼かは分からない）。
// 3. ホストが議論を開始すると、ホスト設定の時間でタイマーが動く。
// 4. 投票タイムでは、全員が「人狼だと思う1人」に投票する（自分には投票不可）。
//    30秒以内に投票しなければ、自動的にランダムな相手へ投票したことになる。
// 5. 最多得票者が1人に決まらない（同率）場合は、同率だった人たちだけを対象に
//    決選投票を行う。これを最大 MAX_VOTE_ROUNDS 回まで繰り返し、それでも決まらない
//    場合は同率の中からランダムに1人を選んで確定させる（無限ループを防ぐため）。
// 6. 確定した「疑われた人」が人狼なら、その人狼だけに村人ワードを当てる
//    逆転チャンスが与えられる。正解すれば人狼側の逆転勝利、不正解（または未回答）
//    なら村人側の勝ち。疑われた人が村人だった場合は、その時点で人狼側の勝ちとなる。

const MIN_PLAYERS = 3;
const MAX_PLAYERS = 20;
const MAX_VOTE_ROUNDS = 3; // 1回目の投票 + 決選投票を最大2回（計3回）で必ず決着させる
const VOTE_SECONDS = 30; // 投票タイム（決選投票も同じ秒数）
const WOLF_GUESS_SECONDS = 30; // 人狼の逆転チャンス（お題当て）の回答時間

// お題プリセット（村人ワード / 人狼ワード）。似ているようで微妙に違う組み合わせ。
const TOPIC_PRESETS = [
  ['犬', '猫'],
  ['ラーメン', 'うどん'],
  ['夏', '冬'],
  ['映画館', '劇場'],
  ['コーヒー', '紅茶'],
  ['スマホ', 'タブレット'],
  ['山', '丘'],
  ['野球', 'ソフトボール'],
  ['カレー', 'シチュー'],
  ['ピアノ', 'オルガン'],
  ['温泉', '銭湯'],
  ['焼肉', '焼き鳥'],
  ['自転車', 'バイク'],
  ['雨', '雪'],
  ['遊園地', '動物園'],
  ['寿司', '刺身'],
  ['マラソン', '徒競走'],
  ['小説', 'エッセイ'],
  ['ケーキ', 'クッキー'],
  ['地下鉄', 'モノレール'],
  ['サッカー', 'フットサル'],
  ['ホテル', '旅館'],
  ['朝', '早朝'],
  ['図書館', '本屋']
];

function defaultRng() {
  return Math.random();
}

function shuffle(arr, rng) {
  const r = rng || defaultRng;
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function pickRandomTopicPair(rng) {
  const r = rng || defaultRng;
  const idx = Math.floor(r() * TOPIC_PRESETS.length);
  return TOPIC_PRESETS[idx];
}

// playerIds の中から count 人をランダムに人狼として選ぶ（ホストの「ランダムに◯人」補助用）
function assignRandomWolves(playerIds, count, rng) {
  const n = Math.max(0, Math.min(count, playerIds.length));
  return shuffle(playerIds, rng).slice(0, n);
}

// playerIds 全員ぶんの陣営マップを作る（wolfIds に含まれる人だけ 'wolf'、それ以外は 'villager'）
function buildFactionMap(playerIds, wolfIds) {
  const wolfSet = new Set(wolfIds);
  const map = {};
  for (const id of playerIds) {
    map[id] = wolfSet.has(id) ? 'wolf' : 'villager';
  }
  return map;
}

function countFactions(factionMap) {
  let wolfCount = 0;
  let villagerCount = 0;
  for (const key of Object.keys(factionMap)) {
    if (factionMap[key] === 'wolf') wolfCount++;
    else villagerCount++;
  }
  return { wolfCount, villagerCount };
}

// スタート可能な陣営構成かどうか（村人・人狼どちらも最低1人ずつ必要）
function isValidFactionAssignment(factionMap) {
  const { wolfCount, villagerCount } = countFactions(factionMap);
  return wolfCount >= 1 && villagerCount >= 1;
}

// 投票していない人に、ランダムな（自分以外の）対象を自動で割り当てる。
// votes・voterIds・candidateIds を破壊せず、新しいオブジェクトを返す。
// 戻り値: { votes: {voterId: candidateId, ...}, autoFilled: [voterId, ...] }
function fillMissingVotes(votes, voterIds, candidateIds, rng) {
  const r = rng || defaultRng;
  const filled = { ...votes };
  const autoFilled = [];
  for (const voterId of voterIds) {
    if (filled[voterId] !== undefined && filled[voterId] !== null) continue;
    const options = candidateIds.filter((c) => String(c) !== String(voterId));
    if (options.length === 0) continue; // 万一選択肢が無い場合はスキップ（起こらない想定）
    const pick = options[Math.floor(r() * options.length)];
    filled[voterId] = pick;
    autoFilled.push(voterId);
  }
  return { votes: filled, autoFilled };
}

// 投票結果を集計する。candidateIds に含まれる対象への票だけを数える（不正な票は無視）。
// 戻り値: { counts: {candidateId: number}, maxCount: number, topCandidates: [candidateId,...] }
function tallyVotes(votes, candidateIds) {
  const counts = {};
  candidateIds.forEach((id) => { counts[id] = 0; });
  for (const voterId of Object.keys(votes)) {
    const target = votes[voterId];
    if (Object.prototype.hasOwnProperty.call(counts, target)) {
      counts[target]++;
    }
  }
  let maxCount = 0;
  for (const id of candidateIds) {
    if (counts[id] > maxCount) maxCount = counts[id];
  }
  const topCandidates = candidateIds.filter((id) => counts[id] === maxCount);
  return { counts, maxCount, topCandidates };
}

// 1回の投票ラウンドの結果を受けて、次に何をすべきかを決める。
// - 最多得票が1人に決まれば 'decided'
// - 同率で、まだ決選投票の余地があれば 'runoff'（同率だった人だけが次の投票対象）
// - 同率のまま MAX_VOTE_ROUNDS に達したら 'random-tiebreak'（同率の中からランダムに決定）
function decideRoundOutcome(counts, candidateIds, roundNumber, maxRounds, rng) {
  const r = rng || defaultRng;
  const max = candidateIds.reduce((m, id) => Math.max(m, counts[id] || 0), 0);
  const top = candidateIds.filter((id) => (counts[id] || 0) === max);
  if (top.length === 1) {
    return { status: 'decided', accusedId: top[0], candidates: top };
  }
  const limit = typeof maxRounds === 'number' ? maxRounds : MAX_VOTE_ROUNDS;
  if (roundNumber < limit) {
    return { status: 'runoff', candidates: top };
  }
  const accusedId = top[Math.floor(r() * top.length)];
  return { status: 'random-tiebreak', accusedId, candidates: top };
}

// 疑われた人（accusedId）の正体と、人狼の逆転チャンスの結果から、最終的な勝敗を決める。
// wolfGuessCorrect: 疑われた人が人狼だった場合のみ意味を持つ（true/false）。
// 疑われた人が村人だった場合は無視される（その時点で人狼側の勝ち）。
function judgeOutcome(accusedId, factionMap, wolfGuessCorrect) {
  const accusedIsWolf = factionMap[accusedId] === 'wolf';
  if (!accusedIsWolf) {
    return { winner: 'wolf', reason: 'villager-accused' };
  }
  if (wolfGuessCorrect === true) {
    return { winner: 'wolf', reason: 'comeback-correct' };
  }
  return { winner: 'village', reason: 'wolf-caught' };
}

module.exports = {
  MIN_PLAYERS,
  MAX_PLAYERS,
  MAX_VOTE_ROUNDS,
  VOTE_SECONDS,
  WOLF_GUESS_SECONDS,
  TOPIC_PRESETS,
  shuffle,
  pickRandomTopicPair,
  assignRandomWolves,
  buildFactionMap,
  countFactions,
  isValidFactionAssignment,
  fillMissingVotes,
  tallyVotes,
  decideRoundOutcome,
  judgeOutcome
};
