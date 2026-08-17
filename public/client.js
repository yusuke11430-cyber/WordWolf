(() => {
  const socket = io();

  const SESSION_KEY = 'wordwolf_session_v1';
  const NAME_KEY = 'wordwolf_last_name';
  const SOUND_KEY = 'wordwolf_sound_muted';
  const AVATAR_KEY = 'wordwolf_avatar_v1';

  const SKINS = [
    { id: 'gold', icon: '✦' },
    { id: 'ruby', icon: '♥' },
    { id: 'sapphire', icon: '♦' },
    { id: 'jade', icon: '♣' },
    { id: 'amber', icon: '🦁' },
    { id: 'violet', icon: '🦊' },
    { id: 'rose', icon: '🐱' },
    { id: 'silver', icon: '🐺' }
  ];
  const SKIN_MAP = Object.fromEntries(SKINS.map((s) => [s.id, s]));

  const PHASE_LABEL = {
    topic: 'お題確認',
    discussion: '議論中',
    voting: '投票タイム',
    wolfguess: '人狼の逆転チャンス'
  };
  const WIN_REASON_LABEL = {
    'villager-accused': '（村人が誤って疑われました）',
    'wolf-caught': '（人狼が見破られました）',
    'comeback-correct': '（人狼がお題を言い当てて逆転勝利）'
  };

  let mySeat = null;
  let myPasscode = null;
  let myName = null;
  let myWord = null;
  let latestState = null;
  let hostSetupState = { villageWord: '', wolfWord: '', wolfSeats: [], discussionSeconds: 180 };
  let selectedAvatar = { type: 'skin', value: 'gold' };
  let logBaselineSet = false;
  let lastSeenLogTime = 0;
  let lastResultShown = false;
  let previousPhase = null;
  let previousVoteRound = null;
  let myVoteTarget = null;
  let clockOffset = 0;

  const screens = {
    lobby: document.getElementById('screen-lobby'),
    waiting: document.getElementById('screen-waiting'),
    game: document.getElementById('screen-game'),
    result: document.getElementById('screen-result')
  };

  function showScreen(name) {
    Object.values(screens).forEach((el) => el.classList.remove('active'));
    screens[name].classList.add('active');
    document.body.classList.toggle('in-game', name === 'game');
  }

  // --- アバター（アップロード画像 or プリセットスキン）の見た目を要素に反映 ---
  function applyAvatarVisual(el, player) {
    if (!el || !player) return;
    const avatar = player.avatar || { type: 'skin', value: 'gold' };
    el.innerHTML = '';
    SKINS.forEach((s) => el.classList.remove('skin-' + s.id));
    el.classList.remove('avatar-has-image');

    if (avatar.type === 'custom' && typeof avatar.value === 'string' && avatar.value.startsWith('data:image/')) {
      el.classList.add('avatar-has-image');
      const img = document.createElement('img');
      img.src = avatar.value;
      img.alt = '';
      el.appendChild(img);
    } else {
      const skin = SKIN_MAP[avatar.value] || SKIN_MAP.gold;
      el.classList.add('skin-' + skin.id);
      const span = document.createElement('span');
      span.className = 'avatar-icon';
      span.textContent = skin.icon;
      el.appendChild(span);
    }
  }

  // --- セッション保存（通信切れ・誤操作からの自動再接続用） ---
  function saveSession(obj) {
    try { localStorage.setItem(SESSION_KEY, JSON.stringify(obj)); } catch (e) { /* noop */ }
  }
  function loadSession() {
    try { return JSON.parse(localStorage.getItem(SESSION_KEY)); } catch (e) { return null; }
  }
  function clearSession() {
    try { localStorage.removeItem(SESSION_KEY); } catch (e) { /* noop */ }
  }

  // ---------------------------------------------------------------------
  // サウンド（Web Audio APIで生成、外部音源不要）
  // ---------------------------------------------------------------------
  let audioCtx = null;
  let soundMuted = false;
  try { soundMuted = localStorage.getItem(SOUND_KEY) === '1'; } catch (e) { /* noop */ }

  function getAudioCtx() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }

  function playTone({ freq = 440, duration = 0.15, type = 'sine', gain = 0.16, delay = 0, freqEnd = null }) {
    if (soundMuted) return;
    const ctx = getAudioCtx();
    if (!ctx) return;
    try {
      const t0 = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, t0);
      if (freqEnd) osc.frequency.linearRampToValueAtTime(freqEnd, t0 + duration);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(gain, t0 + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
      osc.connect(g).connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + duration + 0.03);
    } catch (e) { /* noop */ }
  }

  const sfx = {
    click: () => playTone({ freq: 700, duration: 0.05, type: 'square', gain: 0.07 }),
    join: () => {
      playTone({ freq: 520, duration: 0.12, type: 'triangle', gain: 0.13 });
      playTone({ freq: 720, duration: 0.14, type: 'triangle', gain: 0.11, delay: 0.07 });
    },
    start: () => [523, 659, 784].forEach((f, i) => playTone({ freq: f, duration: 0.16, type: 'triangle', gain: 0.15, delay: i * 0.09 })),
    ping: () => {
      playTone({ freq: 880, duration: 0.14, type: 'sine', gain: 0.18 });
      playTone({ freq: 1318, duration: 0.22, type: 'sine', gain: 0.15, delay: 0.1 });
    },
    discussionStart: () => [440, 660].forEach((f, i) => playTone({ freq: f, duration: 0.14, type: 'triangle', gain: 0.13, delay: i * 0.08 })),
    voteStart: () => [660, 523].forEach((f, i) => playTone({ freq: f, duration: 0.12, type: 'square', gain: 0.12, delay: i * 0.07 })),
    submit: () => playTone({ freq: 500, duration: 0.08, type: 'square', gain: 0.1, freqEnd: 700 }),
    wolfReveal: () => {
      playTone({ freq: 200, duration: 0.3, type: 'sawtooth', gain: 0.15 });
      playTone({ freq: 140, duration: 0.4, type: 'sawtooth', gain: 0.13, delay: 0.18 });
    },
    win: () => [523, 659, 784, 1046].forEach((f, i) => playTone({ freq: f, duration: 0.22, type: 'triangle', gain: 0.17, delay: i * 0.12 })),
    lose: () => {
      playTone({ freq: 220, duration: 0.3, type: 'sawtooth', gain: 0.13 });
      playTone({ freq: 160, duration: 0.45, type: 'sawtooth', gain: 0.13, delay: 0.22 });
    }
  };

  const muteBtn = document.getElementById('btn-mute');
  function updateMuteBtn() {
    muteBtn.textContent = soundMuted ? '🔇' : '🔊';
    muteBtn.classList.toggle('muted', soundMuted);
    muteBtn.title = soundMuted ? '音声はオフです（クリックでオン）' : '音声はオンです（クリックでオフ）';
  }
  updateMuteBtn();
  muteBtn.addEventListener('click', () => {
    soundMuted = !soundMuted;
    try { localStorage.setItem(SOUND_KEY, soundMuted ? '1' : '0'); } catch (e) { /* noop */ }
    updateMuteBtn();
    if (!soundMuted) { getAudioCtx(); sfx.click(); }
  });
  ['pointerdown', 'keydown'].forEach((evt) => document.addEventListener(evt, () => getAudioCtx(), { once: true }));

  // ---------------------------------------------------------------------
  // トースト通知
  // ---------------------------------------------------------------------
  function showToast(text) {
    const container = document.getElementById('toast-container');
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = text;
    container.appendChild(el);
    setTimeout(() => el.remove(), 3000);
  }

  // ---------------------------------------------------------------------
  // ニコニコ動画風の右から左に流れるコメントチャット
  // ---------------------------------------------------------------------
  const NICO_LANE_COUNT = 8;
  const nicoLaneNextFree = new Array(NICO_LANE_COUNT).fill(0);

  function spawnNicoComment({ text }) {
    const layer = document.getElementById('nico-comments-layer');
    if (!layer || !text) return;
    const el = document.createElement('div');
    el.className = 'nico-comment';
    el.textContent = text;
    layer.appendChild(el);

    const now = Date.now();
    let lane = 0;
    for (let i = 0; i < NICO_LANE_COUNT; i++) {
      lane = i;
      if (nicoLaneNextFree[i] <= now) break;
    }
    el.style.top = (lane * (100 / NICO_LANE_COUNT)) + '%';

    requestAnimationFrame(() => {
      const width = el.offsetWidth;
      const duration = 6 + Math.random() * 2.5;
      el.style.transition = `transform ${duration}s linear`;
      el.style.transform = `translateX(calc(-100vw - ${width}px))`;
      nicoLaneNextFree[lane] = now + duration * 1000 * 0.45;
    });

    setTimeout(() => el.remove(), 10000);
  }

  // ---------------------------------------------------------------------
  // 派手な演出（人狼発覚・勝敗発表など）
  // ---------------------------------------------------------------------
  const ALL_TIERS = ['fire-big', 'fire-small', 'fire-lose'];
  const TIER_CLASS = { big: 'fire-big', small: 'fire-small', lose: 'fire-lose' };

  function triggerBigEffect({ main = '', sub = '', tier = 'small' } = {}) {
    const flash = document.getElementById('effect-flash');
    const rays = document.getElementById('effect-rays');
    const textWrap = document.getElementById('effect-text');
    const textMain = document.getElementById('effect-text-main');
    const textSub = document.getElementById('effect-text-sub');
    const tierClass = TIER_CLASS[tier] || 'fire-small';

    flash.classList.remove(...ALL_TIERS);
    void flash.offsetWidth;
    flash.classList.add(tierClass);

    rays.classList.remove(...ALL_TIERS);
    if (tier !== 'small') {
      void rays.offsetWidth;
      rays.classList.add(tierClass);
    }

    textMain.textContent = main;
    textSub.textContent = sub;
    textWrap.classList.remove(...ALL_TIERS);
    void textWrap.offsetWidth;
    textWrap.classList.add(tierClass);

    if (navigator.vibrate) navigator.vibrate(tier === 'small' ? 30 : [50, 30, 60]);
  }

  // ---------------------------------------------------------------------
  // 紙吹雪演出（Canvasベースのパーティクル）
  // ---------------------------------------------------------------------
  const CONFETTI_COLORS = ['#ff5c8a', '#ffd166', '#5ad1ff', '#7ee787', '#c792ff', '#ffffff', '#ff8c42', '#f4d98a'];
  let confettiCanvas = null;
  let confettiCtx = null;
  let confettiRAF = null;
  let confettiParticles = [];

  function ensureConfettiCanvas() {
    if (confettiCanvas) return confettiCanvas;
    const layer = document.getElementById('confetti-layer');
    confettiCanvas = document.createElement('canvas');
    confettiCanvas.width = window.innerWidth;
    confettiCanvas.height = window.innerHeight;
    layer.appendChild(confettiCanvas);
    confettiCtx = confettiCanvas.getContext('2d');
    window.addEventListener('resize', () => {
      if (!confettiCanvas) return;
      confettiCanvas.width = window.innerWidth;
      confettiCanvas.height = window.innerHeight;
    });
    return confettiCanvas;
  }

  function spawnConfetti(count) {
    ensureConfettiCanvas();
    const w = confettiCanvas.width;
    const h = confettiCanvas.height;
    for (let i = 0; i < count; i++) {
      confettiParticles.push({
        x: Math.random() * w,
        y: -20 - Math.random() * h * 0.4,
        vx: (Math.random() - 0.5) * 3,
        vy: 2 + Math.random() * 3,
        size: 6 + Math.random() * 7,
        color: CONFETTI_COLORS[Math.floor(Math.random() * CONFETTI_COLORS.length)],
        rotation: Math.random() * Math.PI * 2,
        rotationSpeed: (Math.random() - 0.5) * 0.35,
        life: 0,
        maxLife: 130 + Math.random() * 130
      });
    }
    if (!confettiRAF) confettiTick();
  }

  function confettiTick() {
    const ctx = confettiCtx;
    const w = confettiCanvas.width;
    const h = confettiCanvas.height;
    ctx.clearRect(0, 0, w, h);
    const gravity = 0.16;
    confettiParticles.forEach((p) => {
      p.vy += gravity;
      p.x += p.vx;
      p.y += p.vy;
      p.rotation += p.rotationSpeed;
      p.life++;
      const fadeStart = p.maxLife * 0.7;
      const alpha = p.life < fadeStart ? 1 : Math.max(0, 1 - (p.life - fadeStart) / (p.maxLife - fadeStart));
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rotation);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2);
      ctx.restore();
    });
    confettiParticles = confettiParticles.filter((p) => p.life < p.maxLife && p.y < h + 60);
    if (confettiParticles.length > 0) {
      confettiRAF = requestAnimationFrame(confettiTick);
    } else {
      confettiRAF = null;
      ctx.clearRect(0, 0, w, h);
    }
  }

  // ---------------------------------------------------------------------
  // アバター選択（プリセットスキン or 画像アップロード）
  // ---------------------------------------------------------------------
  function persistAvatar() {
    try { localStorage.setItem(AVATAR_KEY, JSON.stringify(selectedAvatar)); } catch (e) { /* noop */ }
  }
  function loadAvatar() {
    try {
      const raw = localStorage.getItem(AVATAR_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && (parsed.type === 'skin' || parsed.type === 'custom') && parsed.value) return parsed;
    } catch (e) { /* noop */ }
    return null;
  }
  function pushAvatarUpdateIfInRoom() {
    if (myPasscode && latestState && latestState.phase === 'waiting') {
      socket.emit('update_avatar', { avatar: selectedAvatar });
    }
  }

  const avatarPreview = document.getElementById('avatar-preview');
  const skinRow = document.getElementById('skin-row');
  const btnUploadAvatar = document.getElementById('btn-upload-avatar');
  const btnRemoveAvatar = document.getElementById('btn-remove-avatar');
  const inputAvatarFile = document.getElementById('input-avatar-file');

  function updateAvatarPickerUI() {
    applyAvatarVisual(avatarPreview, { avatar: selectedAvatar });
    skinRow.querySelectorAll('.skin-swatch').forEach((btn) => {
      btn.classList.toggle('selected', selectedAvatar.type === 'skin' && btn.dataset.skin === selectedAvatar.value);
    });
    btnRemoveAvatar.style.display = selectedAvatar.type === 'custom' ? '' : 'none';
  }

  SKINS.forEach((s) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'skin-swatch skin-' + s.id;
    btn.dataset.skin = s.id;
    btn.title = s.id;
    btn.innerHTML = '<span class="avatar-icon">' + s.icon + '</span>';
    btn.addEventListener('click', () => {
      sfx.click();
      selectedAvatar = { type: 'skin', value: s.id };
      persistAvatar();
      updateAvatarPickerUI();
      pushAvatarUpdateIfInRoom();
    });
    skinRow.appendChild(btn);
  });

  btnUploadAvatar.addEventListener('click', () => inputAvatarFile.click());
  btnRemoveAvatar.addEventListener('click', () => {
    sfx.click();
    selectedAvatar = { type: 'skin', value: 'gold' };
    persistAvatar();
    updateAvatarPickerUI();
    pushAvatarUpdateIfInRoom();
  });

  inputAvatarFile.addEventListener('change', () => {
    const file = inputAvatarFile.files && inputAvatarFile.files[0];
    inputAvatarFile.value = '';
    if (!file || !file.type.startsWith('image/')) return;

    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const size = 128;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        const side = Math.min(img.width, img.height);
        const sx = (img.width - side) / 2;
        const sy = (img.height - side) / 2;
        ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
        let dataUrl = canvas.toDataURL('image/jpeg', 0.75);
        if (dataUrl.length > 78000) dataUrl = canvas.toDataURL('image/jpeg', 0.55);
        if (dataUrl.length > 78000) {
          showToast('画像が大きすぎます。別の画像をお試しください');
          return;
        }
        selectedAvatar = { type: 'custom', value: dataUrl };
        persistAvatar();
        updateAvatarPickerUI();
        pushAvatarUpdateIfInRoom();
      };
      img.onerror = () => showToast('画像を読み込めませんでした');
      img.src = reader.result;
    };
    reader.onerror = () => showToast('画像を読み込めませんでした');
    reader.readAsDataURL(file);
  });

  (function initAvatar() {
    const saved = loadAvatar();
    if (saved) selectedAvatar = saved;
    updateAvatarPickerUI();
  })();

  // --- ロビー ---
  const joinForm = document.getElementById('join-form');
  const lobbyError = document.getElementById('lobby-error');
  const nameInput = document.getElementById('input-name');
  const passInput = document.getElementById('input-passcode');

  try {
    const savedName = localStorage.getItem(NAME_KEY);
    if (savedName) nameInput.value = savedName;
  } catch (e) { /* noop */ }

  const urlCode = new URLSearchParams(window.location.search).get('code');
  if (urlCode) passInput.value = urlCode;

  joinForm.addEventListener('submit', (e) => {
    e.preventDefault();
    lobbyError.textContent = '';
    const name = nameInput.value.trim();
    const passcode = passInput.value.trim();
    if (!name || !passcode) return;

    const submitBtn = joinForm.querySelector('button');
    submitBtn.disabled = true;

    socket.emit('join_room', { passcode, name, avatar: selectedAvatar }, (res) => {
      submitBtn.disabled = false;
      if (!res || !res.ok) {
        lobbyError.textContent = (res && res.error) || '入室に失敗しました';
        return;
      }
      mySeat = res.seat;
      myPasscode = res.passcode;
      myName = name;
      try { localStorage.setItem(NAME_KEY, name); } catch (err) { /* noop */ }
      saveSession({ passcode: res.passcode, token: res.token });
      document.getElementById('waiting-passcode').textContent = myPasscode;
      showScreen('waiting');
    });
  });

  // --- ページ読み込み時の自動再接続 ---
  (function attemptAutoRejoin() {
    const saved = loadSession();
    if (!saved || !saved.passcode || !saved.token) return;
    const overlay = document.getElementById('reconnect-overlay');
    overlay.style.display = 'flex';
    socket.emit('rejoin', { passcode: saved.passcode, token: saved.token }, (res) => {
      overlay.style.display = 'none';
      if (res && res.ok) {
        mySeat = res.seat;
        myPasscode = res.passcode;
        myName = res.name;
        document.getElementById('waiting-passcode').textContent = myPasscode;
        saveSession({ passcode: res.passcode, token: saved.token });
      } else {
        clearSession();
      }
    });
  })();

  // --- サーバーからの状態更新 ---
  socket.on('room_update', (state) => {
    const prevState = latestState;
    latestState = state;
    clockOffset = state.serverNow - Date.now();

    if (!logBaselineSet) {
      const times = (state.log || []).map((e) => e.t);
      lastSeenLogTime = times.length ? Math.max(...times) : 0;
      logBaselineSet = true;
    } else {
      processLogEntries(state);
    }

    if (state.voteRound !== previousVoteRound) {
      myVoteTarget = null;
      previousVoteRound = state.voteRound;
    }
    checkAttentionNotification(state);

    if (state.phase === 'waiting') {
      lastResultShown = false;
      renderWaiting(state);
      showScreen('waiting');
      return;
    }
    if (state.phase === 'result') {
      renderResult(state, prevState);
      showScreen('result');
      return;
    }
    renderGame(state);
    showScreen('game');
  });

  socket.on('host_setup_state', (data) => {
    hostSetupState = data || hostSetupState;
    if (latestState && latestState.phase === 'waiting') renderWaiting(latestState);
  });

  socket.on('your_word', ({ word }) => {
    myWord = word;
    if (latestState && (latestState.phase === 'topic' || latestState.phase === 'discussion')) {
      renderGame(latestState);
    }
  });

  socket.on('chat_message', (msg) => {
    if (!msg) return;
    spawnNicoComment({ text: `${msg.name}: ${msg.text}` });
  });

  socket.on('game_aborted', ({ by } = {}) => {
    showToast(`⚠️ ${by || '?'} が試合を中断しました。ロビーに戻ります…`);
    clearSession();
    setTimeout(() => window.location.reload(), 1800);
  });

  // ---------------------------------------------------------------------
  // ログの差分検知 → サウンド/トースト
  // ---------------------------------------------------------------------
  function processLogEntries(state) {
    const entries = (state.log || []).filter((e) => e.t > lastSeenLogTime);
    entries.forEach((e) => handleLogEntry(e.message));
    if (entries.length) lastSeenLogTime = entries[entries.length - 1].t;
  }

  function handleLogEntry(message) {
    if (message.includes('が入室しました')) {
      sfx.join();
    } else if (message.startsWith('ゲーム開始！')) {
      sfx.start();
    } else if (message === '議論が始まりました！') {
      sfx.discussionStart();
    } else if (message.startsWith('投票タイムです') || message.includes('決選投票')) {
      sfx.voteStart();
    } else if (message.includes('は人狼でした！')) {
      sfx.wolfReveal();
      triggerBigEffect({ main: '人狼発覚！', sub: '逆転チャンス', tier: 'small' });
    } else if (message.includes('時間内に投票しなかったため')) {
      showToast('⏱ ' + message);
    } else if (message === '回答時間切れです') {
      showToast('⏱ ' + message);
    } else if (message.includes('が切断しました')) {
      showToast('⚠️ ' + message);
    } else if (message.includes('が再接続しました')) {
      showToast('🔌 ' + message);
    } else if (message.includes('が退室しました')) {
      showToast('👋 ' + message);
    } else if (message.includes('陣営の割り当てをリセットしました')) {
      showToast('⚠️ ' + message);
    }
  }

  const ORIGINAL_TITLE = document.title;
  let titleFlashTimer = null;
  function startTitleFlash(message) {
    if (titleFlashTimer) return;
    let toggle = false;
    titleFlashTimer = setInterval(() => {
      document.title = toggle ? ORIGINAL_TITLE : message;
      toggle = !toggle;
    }, 1000);
  }
  function stopTitleFlash() {
    if (titleFlashTimer) {
      clearInterval(titleFlashTimer);
      titleFlashTimer = null;
      document.title = ORIGINAL_TITLE;
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) stopTitleFlash();
  });

  function checkAttentionNotification(state) {
    const needsAttention = state.phase === 'voting' ||
      (state.phase === 'wolfguess' && state.wolfGuessSeat === mySeat && !state.wolfGuessResult);
    if (needsAttention && previousPhase !== state.phase) {
      if (navigator.vibrate) navigator.vibrate([60, 40, 60]);
      if (document.hidden) startTitleFlash('🔔 あなたの番です！');
    }
    if (!needsAttention) stopTitleFlash();
    previousPhase = state.phase;
  }

  // ---------------------------------------------------------------------
  // 待機画面（ホストがお題・陣営・時間を設定）
  // ---------------------------------------------------------------------
  function isHostOf(state) {
    return mySeat === (state.hostSeat || 0);
  }

  function renderWaiting(state) {
    const list = document.getElementById('waiting-list');
    list.innerHTML = '';
    state.players.forEach((p) => {
      const li = document.createElement('li');
      const avatar = document.createElement('span');
      avatar.className = 'avatar-mini';
      applyAvatarVisual(avatar, p);
      li.appendChild(avatar);

      const label = document.createElement('span');
      label.className = 'li-name';
      label.textContent = p.name + (p.seat === mySeat ? '（あなた）' : '') + (p.seat === (state.hostSeat || 0) ? '（ホスト）' : '');
      li.appendChild(label);

      const badge = document.createElement('span');
      badge.className = 'badge' + (p.connected ? '' : ' off');
      badge.textContent = p.connected ? '接続中' : '切断';
      li.appendChild(badge);

      list.appendChild(li);
    });

    const minP = state.minPlayers || 3;
    const maxP = state.maxPlayers || 20;
    document.getElementById('waiting-count').textContent =
      `${state.players.length} 人参加中（最大${maxP}人・${minP}人以上でホストが開始できます）`;

    const isHost = isHostOf(state);
    document.getElementById('host-setup').style.display = isHost ? '' : 'none';
    if (isHost) renderHostSetup(state);

    const startBtn = document.getElementById('btn-start-game');
    const hostHint = document.getElementById('waiting-host-hint');
    if (isHost) {
      startBtn.style.display = '';
      hostHint.style.display = 'none';
      const reasons = [];
      if (state.players.length < minP) reasons.push(`あと${minP - state.players.length}人必要`);
      if (!state.topicsReady) reasons.push('お題を設定してください');
      if (!state.factionReady) reasons.push('人狼を1人以上割り当ててください');
      startBtn.disabled = reasons.length > 0;
      startBtn.textContent = reasons.length > 0 ? `ゲームを始める（${reasons.join('・')}）` : 'ゲームを始める';
    } else {
      startBtn.style.display = 'none';
      hostHint.style.display = '';
      const readyBits = [
        `お題: ${state.topicsReady ? '✓ 設定済み' : '未設定'}`,
        `陣営: ${state.factionReady ? '✓ 設定済み' : '未設定'}`
      ];
      hostHint.textContent = `ホストが準備中です…（${readyBits.join(' ／ ')}）`;
    }
  }

  function renderHostSetup(state) {
    const vInput = document.getElementById('input-village-word');
    const wInput = document.getElementById('input-wolf-word');
    if (document.activeElement !== vInput) vInput.value = hostSetupState.villageWord || '';
    if (document.activeElement !== wInput) wInput.value = hostSetupState.wolfWord || '';

    const topicStatus = document.getElementById('topic-setup-status');
    topicStatus.textContent = (hostSetupState.villageWord && hostSetupState.wolfWord)
      ? `✓ 村人「${hostSetupState.villageWord}」／人狼「${hostSetupState.wolfWord}」に設定済み`
      : '未設定です。ワードを入力して「この内容で確定」を押してください';

    const secInput = document.getElementById('input-discussion-seconds');
    if (document.activeElement !== secInput) secInput.value = hostSetupState.discussionSeconds || 180;
    document.querySelectorAll('.discussion-preset').forEach((btn) => {
      btn.classList.toggle('selected', Number(btn.dataset.seconds) === hostSetupState.discussionSeconds);
    });

    const wolfSeatSet = new Set(hostSetupState.wolfSeats || []);
    const grid = document.getElementById('faction-grid');
    grid.innerHTML = '';
    state.players.forEach((p) => {
      const isWolf = wolfSeatSet.has(p.seat);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'faction-chip' + (isWolf ? ' is-wolf' : ' is-villager');
      const avatar = document.createElement('span');
      avatar.className = 'avatar-mini';
      applyAvatarVisual(avatar, p);
      btn.appendChild(avatar);
      const label = document.createElement('span');
      label.className = 'faction-chip-name';
      label.textContent = p.name + (p.seat === mySeat ? '（あなた）' : '');
      btn.appendChild(label);
      const tag = document.createElement('span');
      tag.className = 'faction-chip-tag';
      tag.textContent = isWolf ? '🐺 人狼' : '🐑 村人';
      btn.appendChild(tag);
      btn.addEventListener('click', () => {
        sfx.click();
        const next = new Set(wolfSeatSet);
        if (next.has(p.seat)) next.delete(p.seat); else next.add(p.seat);
        emitUpdateWolfSeats(Array.from(next));
      });
      grid.appendChild(btn);
    });

    const wolfCount = wolfSeatSet.size;
    document.getElementById('faction-summary').textContent =
      `村人 ${state.players.length - wolfCount}人 ／ 人狼 ${wolfCount}人`;

    const randCountInput = document.getElementById('input-random-wolf-count');
    if (document.activeElement !== randCountInput && !randCountInput.value) randCountInput.value = 1;
  }

  function emitUpdateWolfSeats(wolfSeats) {
    socket.emit('update_wolf_seats', { wolfSeats }, (res) => {
      if (!res || !res.ok) showToast((res && res.error) || '陣営を変更できませんでした');
    });
  }

  document.getElementById('btn-save-topic').addEventListener('click', () => {
    sfx.click();
    const villageWord = document.getElementById('input-village-word').value;
    const wolfWord = document.getElementById('input-wolf-word').value;
    socket.emit('update_topic', { villageWord, wolfWord }, (res) => {
      if (!res || !res.ok) showToast((res && res.error) || 'お題を設定できませんでした');
      else showToast('お題を設定しました');
    });
  });

  document.getElementById('btn-random-topic').addEventListener('click', () => {
    sfx.click();
    socket.emit('random_topic', (res) => {
      if (!res || !res.ok) showToast((res && res.error) || 'お題を設定できませんでした');
    });
  });

  document.querySelectorAll('.discussion-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      sfx.click();
      socket.emit('update_discussion_seconds', { seconds: Number(btn.dataset.seconds) }, (res) => {
        if (!res || !res.ok) showToast((res && res.error) || '設定できませんでした');
      });
    });
  });

  document.getElementById('input-discussion-seconds').addEventListener('change', (e) => {
    socket.emit('update_discussion_seconds', { seconds: Number(e.target.value) }, (res) => {
      if (!res || !res.ok) {
        showToast((res && res.error) || '設定できませんでした');
        renderHostSetup(latestState);
      }
    });
  });

  document.getElementById('btn-random-wolves').addEventListener('click', () => {
    sfx.click();
    const count = Number(document.getElementById('input-random-wolf-count').value) || 1;
    socket.emit('random_wolves', { count }, (res) => {
      if (!res || !res.ok) showToast((res && res.error) || '割り振れませんでした');
    });
  });

  document.getElementById('btn-clear-wolves').addEventListener('click', () => {
    sfx.click();
    emitUpdateWolfSeats([]);
  });

  document.getElementById('btn-start-game').addEventListener('click', () => {
    sfx.click();
    socket.emit('start_game', (res) => {
      if (!res || !res.ok) showToast((res && res.error) || '開始できませんでした');
    });
  });

  // ---------------------------------------------------------------------
  // ゲーム画面（お題確認・議論・投票・逆転チャンス）
  // ---------------------------------------------------------------------
  function renderGame(state) {
    document.getElementById('phase-banner').textContent = PHASE_LABEL[state.phase] || '';
    ['topic', 'discussion', 'voting', 'wolfguess'].forEach((p) => {
      document.getElementById('phase-' + p).style.display = state.phase === p ? '' : 'none';
    });
    if (state.phase === 'topic') renderPhaseTopic(state);
    if (state.phase === 'discussion') renderPhaseDiscussion(state);
    if (state.phase === 'voting') renderPhaseVoting(state);
    if (state.phase === 'wolfguess') renderPhaseWolfguess(state);
    renderStatusBoard(state);
    renderLog(state);
  }

  function renderPhaseTopic(state) {
    document.getElementById('topic-word-text').textContent = myWord || '-';
    document.getElementById('topic-wolf-count-badge').textContent =
      state.wolfCount ? `このゲームには人狼が ${state.wolfCount} 人います` : '';
    const isHost = isHostOf(state);
    document.getElementById('topic-host-controls').style.display = isHost ? '' : 'none';
    document.getElementById('topic-wait-message').textContent = isHost
      ? ''
      : 'ホストが議論を開始するのを待っています…（自分のワードを他の人に言わないように！）';
  }

  function renderPhaseDiscussion(state) {
    document.getElementById('discussion-word-text').textContent = myWord || '-';
    const isHost = isHostOf(state);
    document.getElementById('discussion-host-controls').style.display = isHost ? '' : 'none';
  }

  function renderPhaseVoting(state) {
    const label = state.voteRound > 1 ? `決選投票（${state.voteRound}回目）` : '投票タイム';
    document.getElementById('voting-round-label').textContent = label;

    const wrap = document.getElementById('voting-candidates');
    wrap.innerHTML = '';
    state.voteCandidates.filter((seat) => seat !== mySeat).forEach((seat) => {
      const p = state.players.find((pl) => pl.seat === seat);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'vote-candidate-btn' + (myVoteTarget === seat ? ' selected' : '');
      const avatar = document.createElement('span');
      avatar.className = 'avatar-mini';
      applyAvatarVisual(avatar, p || {});
      btn.appendChild(avatar);
      const name = document.createElement('span');
      name.textContent = p ? p.name : '?';
      btn.appendChild(name);
      btn.addEventListener('click', () => castVote(seat));
      wrap.appendChild(btn);
    });

    const historyEl = document.getElementById('voting-history');
    historyEl.innerHTML = '';
    (state.voteHistory || []).forEach((h) => {
      const row = document.createElement('div');
      row.className = 'vote-history-row';
      const parts = h.candidates.map((seat) => {
        const p = state.players.find((pl) => pl.seat === seat);
        return `${p ? p.name : '?'}: ${h.counts[seat] || 0}票`;
      });
      row.textContent = `${h.round}回目 — ${parts.join(' / ')}`;
      historyEl.appendChild(row);
    });
  }

  function castVote(targetSeat) {
    sfx.click();
    myVoteTarget = targetSeat;
    if (latestState) renderPhaseVoting(latestState);
    socket.emit('cast_vote', { targetSeat }, (res) => {
      if (!res || !res.ok) {
        showToast((res && res.error) || '投票できませんでした');
        myVoteTarget = null;
        if (latestState) renderPhaseVoting(latestState);
      }
    });
  }

  function renderPhaseWolfguess(state) {
    document.getElementById('wolfguess-title').textContent =
      `${nameOfSeat(state, state.wolfGuessSeat)} は人狼でした！村人のワードを当てれば逆転勝利です`;

    const iAmWolf = state.wolfGuessSeat === mySeat;
    const selfArea = document.getElementById('wolfguess-self-area');
    const othersWait = document.getElementById('wolfguess-others-wait');
    const submittedEl = document.getElementById('wolfguess-submitted-text');
    const judgeArea = document.getElementById('wolfguess-host-judge');

    selfArea.style.display = (iAmWolf && !state.wolfGuessText) ? '' : 'none';
    othersWait.textContent = iAmWolf
      ? ''
      : (state.wolfGuessText ? '' : `${nameOfSeat(state, state.wolfGuessSeat)} が回答中です…`);

    if (state.wolfGuessText) {
      submittedEl.style.display = '';
      submittedEl.textContent = `回答: 「${state.wolfGuessText}」` +
        (state.wolfGuessResult ? `（${state.wolfGuessResult === 'correct' ? '正解！' : '不正解'}）` : '（判定待ち）');
    } else {
      submittedEl.style.display = 'none';
    }

    const isHost = isHostOf(state);
    judgeArea.style.display = (isHost && state.wolfGuessText && !state.wolfGuessResult) ? '' : 'none';
  }

  document.getElementById('wolfguess-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('input-wolfguess');
    const text = input.value.trim().slice(0, 30);
    if (!text) return;
    socket.emit('submit_wolf_guess', { text }, (res) => {
      if (!res || !res.ok) {
        showToast((res && res.error) || '回答できませんでした');
      } else {
        sfx.submit();
        input.value = '';
      }
    });
  });

  document.getElementById('btn-wolfguess-correct').addEventListener('click', () => {
    sfx.click();
    socket.emit('judge_wolf_guess', { correct: true }, (res) => {
      if (!res || !res.ok) showToast((res && res.error) || '判定できませんでした');
    });
  });
  document.getElementById('btn-wolfguess-incorrect').addEventListener('click', () => {
    sfx.click();
    socket.emit('judge_wolf_guess', { correct: false }, (res) => {
      if (!res || !res.ok) showToast((res && res.error) || '判定できませんでした');
    });
  });

  document.getElementById('btn-start-discussion').addEventListener('click', () => {
    sfx.click();
    socket.emit('start_discussion', (res) => {
      if (!res || !res.ok) showToast((res && res.error) || '開始できませんでした');
    });
  });
  document.getElementById('btn-end-discussion').addEventListener('click', () => {
    sfx.click();
    socket.emit('end_discussion', (res) => {
      if (!res || !res.ok) showToast((res && res.error) || '終了できませんでした');
    });
  });

  function nameOfSeat(state, seat) {
    const p = state.players.find((pl) => pl.seat === seat);
    return p ? p.name : '?';
  }

  function renderStatusBoard(state) {
    const el = document.getElementById('status-board');
    el.innerHTML = '';
    state.players.forEach((p) => {
      const row = document.createElement('div');
      row.className = 'score-row';
      const avatar = document.createElement('span');
      avatar.className = 'avatar-mini';
      applyAvatarVisual(avatar, p);
      row.appendChild(avatar);

      const name = document.createElement('span');
      name.className = 'score-name';
      name.textContent = p.name + (p.seat === mySeat ? '（あなた）' : '') + (!p.connected ? '（切断中）' : '');
      row.appendChild(name);

      const status = document.createElement('span');
      status.className = 'score-count status-tag';
      if (state.phase === 'voting') {
        status.textContent = p.voted ? '✅ 投票済み' : '⌛';
      } else if (!p.connected) {
        status.textContent = '⚠️';
      } else {
        status.textContent = '';
      }
      row.appendChild(status);

      el.appendChild(row);
    });
  }

  function renderLog(state) {
    const logList = document.getElementById('log-list');
    logList.innerHTML = '';
    state.log.forEach((entry) => {
      const li = document.createElement('li');
      li.textContent = entry.message;
      logList.appendChild(li);
    });
    logList.scrollTop = logList.scrollHeight;
  }

  // ---------------------------------------------------------------------
  // タイマー表示（サーバーの締切時刻を元にローカルでカウントダウン）
  // ---------------------------------------------------------------------
  function setTimerText(id, remainMs) {
    const el = document.getElementById(id);
    if (!el) return;
    const remain = Math.max(0, Math.ceil(remainMs / 1000));
    const mm = String(Math.floor(remain / 60)).padStart(2, '0');
    const ss = String(remain % 60).padStart(2, '0');
    el.textContent = `${mm}:${ss}`;
    el.classList.toggle('timer-warning', remain <= 10 && remain > 0);
  }

  function tickTimers() {
    if (!latestState || latestState.phase === 'waiting' || latestState.phase === 'result') return;
    const state = latestState;
    const now = Date.now() + clockOffset;
    if (state.phase === 'discussion' && state.discussionEndsAt) {
      setTimerText('discussion-timer', state.discussionEndsAt - now);
    }
    if (state.phase === 'voting' && state.voteEndsAt) {
      setTimerText('voting-timer', state.voteEndsAt - now);
    }
    if (state.phase === 'wolfguess') {
      if (state.wolfGuessDeadlineAt && !state.wolfGuessText) {
        setTimerText('wolfguess-timer', state.wolfGuessDeadlineAt - now);
      } else {
        const el = document.getElementById('wolfguess-timer');
        if (el) { el.textContent = state.wolfGuessResult ? '判定済み' : '判定待ち'; el.classList.remove('timer-warning'); }
      }
    }
  }
  setInterval(tickTimers, 200);

  // ---------------------------------------------------------------------
  // 結果画面
  // ---------------------------------------------------------------------
  function renderResult(state, prevState) {
    const isFresh = !lastResultShown;
    lastResultShown = true;

    const titleEl = document.getElementById('result-winner-title');
    const winnerLabel = state.winner === 'village' ? '村人側の勝利！' : '人狼側の勝利！';
    titleEl.textContent = winnerLabel + (WIN_REASON_LABEL[state.winReason] || '');

    document.getElementById('result-word-reveal').textContent =
      `村人ワード「${state.villageWord}」／人狼ワード「${state.wolfWord}」`;

    const list = document.getElementById('result-rankings');
    list.innerHTML = '';
    state.players.forEach((p) => {
      const faction = state.factions ? state.factions[p.seat] : null;
      const li = document.createElement('li');
      li.className = 'rank-row' + (p.seat === mySeat ? ' me' : '');
      const text = document.createElement('span');
      text.className = 'rank-text';
      text.textContent = `${faction === 'wolf' ? '🐺 人狼' : '🐑 村人'} — ${p.name}${p.seat === mySeat ? '（あなた）' : ''}`;
      li.appendChild(text);
      list.appendChild(li);
    });

    if (isFresh) {
      const myFaction = state.factions ? state.factions[mySeat] : null;
      const iWon = myFaction === 'wolf' ? state.winner === 'wolf' : state.winner === 'village';
      const iconEl = document.getElementById('result-icon');
      if (iWon) {
        iconEl.textContent = '🏆';
        sfx.win();
        spawnConfetti(140);
        triggerBigEffect({ main: 'WIN!!', sub: winnerLabel, tier: 'big' });
      } else {
        iconEl.textContent = '🌙';
        sfx.lose();
        triggerBigEffect({ main: '結果発表', sub: winnerLabel, tier: 'lose' });
      }
    }

    renderRematchBox(state);
  }

  function renderRematchBox(state) {
    const readySeats = new Set(state.rematchReadySeats || []);
    const players = state.players;
    const allConnected = players.every((p) => p.connected);

    const statusEl = document.getElementById('rematch-status');
    const listEl = document.getElementById('rematch-list');
    const btn = document.getElementById('btn-rematch');

    listEl.innerHTML = '';
    players.forEach((p) => {
      const li = document.createElement('li');
      const av = document.createElement('div');
      av.className = 'r-avatar' + (readySeats.has(p.seat) ? ' ready' : '') + (!p.connected ? ' offline' : '');
      applyAvatarVisual(av, p);
      li.appendChild(av);
      const label = document.createElement('span');
      label.textContent = p.seat === mySeat ? 'あなた' : p.name;
      li.appendChild(label);
      listEl.appendChild(li);
    });

    if (!allConnected) {
      statusEl.textContent = '切断した人がいるため再戦できません。タイトルに戻ってやり直してください。';
      btn.disabled = true;
    } else {
      statusEl.textContent = `${readySeats.size} / ${players.length} 人が再戦を希望しています（次のラウンドはホストがお題・陣営を設定し直します）`;
      btn.disabled = readySeats.has(mySeat);
      btn.textContent = readySeats.has(mySeat) ? '他のプレイヤーを待っています…' : 'もう一度遊ぶ（同じメンバーで）';
    }
  }

  document.getElementById('btn-rematch').addEventListener('click', () => {
    sfx.click();
    socket.emit('play_again');
  });

  function leaveAndReturnToTitle() {
    socket.emit('leave_room');
    clearSession();
    window.location.reload();
  }
  document.getElementById('btn-replay').addEventListener('click', leaveAndReturnToTitle);
  document.getElementById('btn-waiting-leave').addEventListener('click', leaveAndReturnToTitle);

  window.addEventListener('beforeunload', () => {
    socket.emit('leave_room');
  });

  // --- 招待リンクのコピー ---
  document.getElementById('btn-copy-link').addEventListener('click', async () => {
    const btn = document.getElementById('btn-copy-link');
    const url = `${window.location.origin}${window.location.pathname}?code=${encodeURIComponent(myPasscode || '')}`;
    try {
      await navigator.clipboard.writeText(url);
      btn.classList.add('copied');
      btn.textContent = '✅ コピーしました';
      showToast('招待リンクをコピーしました');
      setTimeout(() => {
        btn.classList.remove('copied');
        btn.textContent = '🔗 招待リンクをコピー';
      }, 2000);
    } catch (e) {
      showToast('コピーに失敗しました。手動でURLを共有してください');
    }
  });

  // --- 遊び方モーダル ---
  const helpModal = document.getElementById('help-modal');
  document.getElementById('btn-help').addEventListener('click', () => {
    sfx.click();
    helpModal.style.display = 'flex';
  });
  document.getElementById('btn-help-close').addEventListener('click', () => {
    helpModal.style.display = 'none';
  });
  helpModal.addEventListener('click', (e) => {
    if (e.target === helpModal) helpModal.style.display = 'none';
  });

  // --- 試合中断（ロビーに戻る） ---
  const abandonModal = document.getElementById('abandon-confirm-modal');
  document.getElementById('btn-abandon').addEventListener('click', () => {
    sfx.click();
    abandonModal.style.display = 'flex';
  });
  document.getElementById('btn-abandon-cancel').addEventListener('click', () => {
    abandonModal.style.display = 'none';
  });
  document.getElementById('btn-abandon-confirm').addEventListener('click', () => {
    abandonModal.style.display = 'none';
    socket.emit('abandon_game');
  });
  abandonModal.addEventListener('click', (e) => {
    if (e.target === abandonModal) abandonModal.style.display = 'none';
  });

  // --- ニコニコ動画風チャットの送信 ---
  document.getElementById('chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('chat-input');
    const text = input.value.trim().slice(0, 40);
    if (!text) return;
    socket.emit('send_chat', { text });
    input.value = '';
  });
})();
