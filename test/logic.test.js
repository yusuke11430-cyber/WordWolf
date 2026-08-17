'use strict';

// lib/gameLogic.js の純粋ロジックに対するユニットテスト＋ランダムシミュレーション。
// 実行: node test/logic.test.js

const assert = require('assert');
const {
  MIN_PLAYERS,
  MAX_PLAYERS,
  MAX_VOTE_ROUNDS,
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
} = require('../lib/gameLogic');

let passCount = 0;
function ok(label) {
  passCount++;
  console.log(`OK: ${label}`);
}

// --- 基本ロジック -----------------------------------------------------

function testBuildFactionMapAndCounts() {
  const ids = [0, 1, 2, 3, 4];
  const map = buildFactionMap(ids, [2, 4]);
  assert.strictEqual(map[0], 'villager');
  assert.strictEqual(map[1], 'villager');
  assert.strictEqual(map[2], 'wolf');
  assert.strictEqual(map[3], 'villager');
  assert.strictEqual(map[4], 'wolf');
  const { wolfCount, villagerCount } = countFactions(map);
  assert.strictEqual(wolfCount, 2);
  assert.strictEqual(villagerCount, 3);
  ok('陣営マップの作成とカウント');
}

function testIsValidFactionAssignment() {
  assert.strictEqual(isValidFactionAssignment(buildFactionMap([0, 1, 2], [1])), true);
  assert.strictEqual(isValidFactionAssignment(buildFactionMap([0, 1, 2], [])), false); // 人狼0人
  assert.strictEqual(isValidFactionAssignment(buildFactionMap([0, 1, 2], [0, 1, 2])), false); // 村人0人
  ok('陣営構成のバリデーション（村人・人狼とも最低1人必要）');
}

function testAssignRandomWolves() {
  const ids = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  for (let i = 0; i < 200; i++) {
    const count = 1 + Math.floor(Math.random() * 4);
    const wolves = assignRandomWolves(ids, count);
    assert.strictEqual(wolves.length, count);
    assert.strictEqual(new Set(wolves).size, count); // 重複なし
    wolves.forEach((w) => assert.ok(ids.includes(w)));
  }
  // count が人数を超える場合は全員が人狼になる（クランプ）
  const all = assignRandomWolves([0, 1, 2], 10);
  assert.strictEqual(all.length, 3);
  ok('ランダム人狼選出（重複なし・人数クランプ）');
}

function testPickRandomTopicPair() {
  for (let i = 0; i < 100; i++) {
    const pair = pickRandomTopicPair();
    assert.ok(Array.isArray(pair) && pair.length === 2);
    assert.ok(TOPIC_PRESETS.includes(pair));
    assert.notStrictEqual(pair[0], pair[1]);
  }
  ok('お題プリセットのランダム選択');
}

function testFillMissingVotesNoSelfVote() {
  const voterIds = [0, 1, 2, 3, 4];
  const candidateIds = [0, 1, 2, 3, 4];
  for (let i = 0; i < 500; i++) {
    const existing = { 0: 1 }; // 0番だけ既に投票済み
    const { votes, autoFilled } = fillMissingVotes(existing, voterIds, candidateIds);
    for (const voterId of voterIds) {
      assert.ok(votes[voterId] !== undefined);
      assert.notStrictEqual(String(votes[voterId]), String(voterId)); // 自分には投票しない
    }
    assert.strictEqual(votes[0], 1); // 既存の投票は上書きされない
    assert.deepStrictEqual(new Set(autoFilled), new Set([1, 2, 3, 4]));
  }
  ok('未投票者への自動ランダム投票（自己投票なし・既存票は保持）');
}

function testTallyVotes() {
  const candidateIds = [0, 1, 2];
  const votes = { 3: 0, 4: 0, 5: 1, 6: 2 };
  const { counts, maxCount, topCandidates } = tallyVotes(votes, candidateIds);
  assert.deepStrictEqual(counts, { 0: 2, 1: 1, 2: 1 });
  assert.strictEqual(maxCount, 2);
  assert.deepStrictEqual(topCandidates, [0]);
  ok('投票集計（得票数・最多得票者の抽出）');
}

function testTallyVotesIgnoresInvalidTargets() {
  const candidateIds = [0, 1];
  const votes = { 2: 0, 3: 99 }; // 99はcandidateIdsに無い＝無効票
  const { counts } = tallyVotes(votes, candidateIds);
  assert.deepStrictEqual(counts, { 0: 1, 1: 0 });
  ok('不正な投票先は集計から除外される');
}

function testDecideRoundOutcomeDecided() {
  const candidateIds = [0, 1, 2];
  const counts = { 0: 3, 1: 1, 2: 0 };
  const result = decideRoundOutcome(counts, candidateIds, 1, MAX_VOTE_ROUNDS);
  assert.strictEqual(result.status, 'decided');
  assert.strictEqual(result.accusedId, 0);
  ok('投票結果が1人に決まった場合の判定');
}

function testDecideRoundOutcomeRunoff() {
  const candidateIds = [0, 1, 2];
  const counts = { 0: 2, 1: 2, 2: 0 };
  const result = decideRoundOutcome(counts, candidateIds, 1, MAX_VOTE_ROUNDS);
  assert.strictEqual(result.status, 'runoff');
  assert.deepStrictEqual(result.candidates.sort(), [0, 1]);
  ok('同率の場合は決選投票になる');
}

function testDecideRoundOutcomeRandomTiebreak() {
  const candidateIds = [0, 1];
  const counts = { 0: 1, 1: 1 };
  // すでに最終ラウンド（roundNumber === maxRounds）なら、それ以上は決選投票をしない
  for (let i = 0; i < 100; i++) {
    const result = decideRoundOutcome(counts, candidateIds, MAX_VOTE_ROUNDS, MAX_VOTE_ROUNDS);
    assert.strictEqual(result.status, 'random-tiebreak');
    assert.ok([0, 1].includes(result.accusedId));
  }
  ok('決選投票の上限に達した場合はランダムで確定（無限ループ防止）');
}

function testJudgeOutcome() {
  const factionMap = buildFactionMap([0, 1, 2, 3], [1]);
  assert.strictEqual(judgeOutcome(0, factionMap, null).winner, 'wolf'); // 村人を疑って外れ
  assert.strictEqual(judgeOutcome(1, factionMap, false).winner, 'village'); // 人狼を当てて逆転失敗
  assert.strictEqual(judgeOutcome(1, factionMap, null).winner, 'village'); // 未回答は不正解扱い
  assert.strictEqual(judgeOutcome(1, factionMap, true).winner, 'wolf'); // 人狼を当てたが逆転成功
  ok('勝敗判定（村人的中/人狼の逆転チャンス/未回答は不正解扱い）');
}

// --- ランダムシミュレーション：投票〜決選投票〜確定までが必ず終わることを検証 ---

function simulateVoteToDecision(numPlayers, numWolves) {
  const ids = Array.from({ length: numPlayers }, (_, i) => i);
  const wolves = assignRandomWolves(ids, numWolves);
  const factionMap = buildFactionMap(ids, wolves);

  let candidateIds = ids.slice();
  let round = 1;
  let decided = null;
  const MAX_SAFETY_ROUNDS = 20; // MAX_VOTE_ROUNDSより十分大きい安全弁

  while (!decided) {
    if (round > MAX_SAFETY_ROUNDS) {
      throw new Error('投票が終わらない（安全弁に到達）: 実装バグの疑い');
    }
    // ランダムに全員が投票する（候補の中から自分以外）
    let votes = {};
    // 何人かはわざと投票しない（自動投票のテストを兼ねる）
    const skippers = new Set();
    ids.forEach((id) => {
      if (Math.random() < 0.2) skippers.add(id);
    });
    ids.forEach((voterId) => {
      if (skippers.has(voterId)) return;
      const options = candidateIds.filter((c) => c !== voterId);
      if (options.length === 0) return;
      votes[voterId] = options[Math.floor(Math.random() * options.length)];
    });
    const { votes: filledVotes } = fillMissingVotes(votes, ids, candidateIds);
    // 自己投票が無いことを毎ラウンド確認
    ids.forEach((voterId) => {
      assert.notStrictEqual(filledVotes[voterId], voterId);
    });
    const { counts } = tallyVotes(filledVotes, candidateIds);
    const outcome = decideRoundOutcome(counts, candidateIds, round, MAX_VOTE_ROUNDS);
    if (outcome.status === 'decided' || outcome.status === 'random-tiebreak') {
      decided = outcome.accusedId;
    } else {
      candidateIds = outcome.candidates;
      round++;
    }
  }
  assert.ok(ids.includes(decided));
  const guessCorrect = factionMap[decided] === 'wolf' ? Math.random() < 0.5 : null;
  const result = judgeOutcome(decided, factionMap, guessCorrect);
  assert.ok(result.winner === 'village' || result.winner === 'wolf');
  return { round, decided, factionMap, result };
}

function testFullSimulationTerminates() {
  const scenarios = [
    [MIN_PLAYERS, 1],
    [5, 1],
    [5, 2],
    [8, 2],
    [12, 3],
    [MAX_PLAYERS, 4],
    [MAX_PLAYERS, 1]
  ];
  let maxRoundSeen = 0;
  for (const [numPlayers, numWolves] of scenarios) {
    for (let i = 0; i < 300; i++) {
      const { round } = simulateVoteToDecision(numPlayers, numWolves);
      maxRoundSeen = Math.max(maxRoundSeen, round);
      assert.ok(round <= MAX_VOTE_ROUNDS);
    }
  }
  ok(`投票〜決選投票のシミュレーションが全パターンで正常終了（最大ラウンド数: ${maxRoundSeen}）`);
}

// --- 実行 --------------------------------------------------------------

testBuildFactionMapAndCounts();
testIsValidFactionAssignment();
testAssignRandomWolves();
testPickRandomTopicPair();
testFillMissingVotesNoSelfVote();
testTallyVotes();
testTallyVotesIgnoresInvalidTargets();
testDecideRoundOutcomeDecided();
testDecideRoundOutcomeRunoff();
testDecideRoundOutcomeRandomTiebreak();
testJudgeOutcome();
testFullSimulationTerminates();

console.log(`\n全テスト合格（${passCount}件）`);
