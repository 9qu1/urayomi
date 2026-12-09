// ウラヨミ client
/* global io */
(() => {
  const $ = (id) => document.getElementById(id);

  // socket.io.js が読めなかった場合（Renderコールドスタート直後）は1回だけ自動リロード
  if (typeof io === 'undefined') {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;inset:0;z-index:200;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;background:#FBF5EA;color:#1F2A44;font-weight:700;padding:24px;text-align:center;line-height:1.8;';
    const msg = document.createElement('div');
    const btn = document.createElement('button');
    btn.textContent = '再読み込み';
    btn.style.cssText = 'background:#F2576A;color:#fff;border:none;border-radius:12px;padding:13px 32px;font-size:16px;font-weight:700;font-family:inherit;cursor:pointer;';
    btn.addEventListener('click', () => location.reload());
    box.appendChild(msg);
    box.appendChild(btn);
    document.body.appendChild(box);
    if (!sessionStorage.getItem('uy-io-retry')) {
      sessionStorage.setItem('uy-io-retry', '1');
      msg.textContent = '👁️ サーバーが起き上がるのを待っています…\n5秒後に自動で再読み込みします';
      btn.style.display = 'none';
      setTimeout(() => location.reload(), 5000);
    } else {
      msg.textContent = 'サーバーにつながらなかった…\n少し待ってから再読み込みしてね';
    }
    return;
  }
  sessionStorage.removeItem('uy-io-retry');

  // ★版番号（公開のときに tools/deploy-pages.mjs が index.html に通信の版を入れる）。接続時に名乗り、サーバーの版と違えば読み込み直す
  const metaBuild = document.querySelector('meta[name="build"]');
  const MY_BUILD = metaBuild ? metaBuild.content : '';
  const socket = io({
    reconnectionDelay: 500, reconnectionDelayMax: 2000,   // 切れたら早めにつなぎ直す
    auth: { build: MY_BUILD && MY_BUILD !== '__BUILD__' ? MY_BUILD : 'dev' },
  });

  // pid = このタブだけの合言葉（席の復帰に使う）。同じ名前で席を引き継いだときはその席の pid に替わる
  let pid = sessionStorage.getItem('uy-pid');
  if (!pid) {
    const a = new Uint8Array(12);
    crypto.getRandomValues(a);
    pid = Array.from(a, (x) => x.toString(16).padStart(2, '0')).join('');
    sessionStorage.setItem('uy-pid', pid);
  }
  function setPid(v) {
    if (!v || v === pid) return;
    pid = v;
    sessionStorage.setItem('uy-pid', v);
  }

  let S = null;
  let joinedCode = sessionStorage.getItem('uy-room') || null;
  let deadline = 0;
  let toastTimer = null;
  let leftCode = null;  // 自分で出た部屋。出る前に配られて遅れて届く state を捨てる
  let viewKey = '';     // 画面を作り直すかどうかのキー
  let view = {};        // 現在の画面の参照
  const local = { rankOrder: [], shopStock: 5, shopPrice: 500, animTurn: 0 };

  const SCREENS = ['scr-home', 'scr-lobby', 'scr-rank', 'scr-drive', 'scr-shop'];

  // ---------- utils ----------
  function show(id) { SCREENS.forEach(s => $(s).classList.toggle('hide', s !== id)); }
  function toast(msg, ms) {
    if (!msg) return;
    const t = $('toast');
    t.textContent = msg;
    t.classList.remove('hide');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hide'), ms || 2400);
  }
  function clearEl(el) { while (el.firstChild) el.removeChild(el.firstChild); }
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function btn(cls, text, onClick) {
    const b = el('button', 'btn ' + cls, text);
    b.addEventListener('click', onClick);
    return b;
  }
  // ── 送信 ──
  /** 切れている間は送らずに知らせる（送信待ちのまま再接続すると、部屋に入り直す前に届いて無視されるため）
   *  ★名前は emit。send だと送信ボタンの変数名とぶつかって、押しても何も起きない（スキャナンで踏んだ） */
  function emit(ev, payload) {
    if (!socket.connected) { toast('📡 つながってから、もう一度押してね'); return false; }
    socket.emit(ev, payload);
    return true;
  }
  /** 送って「受け取った」の返事を待つ。6秒返事がなければ失敗として onFail（ボタンを押せる状態に戻す）。
   *  押した瞬間に「送信しました」で固めると、切れているのに気づかない接続で送ったとき押し直せなくなる */
  function emitAck(ev, payload, opts) {
    const { onOk, onFail, quiet } = opts || {};
    if (!socket.connected) { toast('📡 つながってから、もう一度押してね'); if (onFail) onFail(); return false; }
    socket.timeout(6000).emit(ev, payload, (err, res) => {
      if (err) { toast('📡 送れなかった。もう一度押してね'); resync(true); if (onFail) onFail(); return; }
      if (!res || res.error) {
        if (!quiet || !res) toast((res && res.error) || 'うまく受け付けられなかった。もう一度押してね');
        if (res && res.rejoin) resync();
        if (onFail) onFail(res);
        return;
      }
      if (onOk) onOk(res);
    });
    return true;
  }
  const lockBtn = (b) => { if (b) { b.disabled = true; b.classList.add('sending'); } };
  const unlockBtn = (b) => { if (b) { b.disabled = false; b.classList.remove('sending'); } };
  // 画面を進める操作は「見ていた画面」の目印を添える（連打・遅れて届いた押下で画面を飛ばさない）
  const PROGRESS = new Set(['next', 'force', 'skipJudge']);
  function act(type, payload, cb, b) {
    lockBtn(b);
    emitAck('act', { type, payload, pk: PROGRESS.has(type) && S ? S.pk : undefined }, {
      onOk: (res) => { unlockBtn(b); if (cb) cb(res); },
      onFail: () => unlockBtn(b),
    });
  }
  // このページの場所（本番は 9qu1.com/urayomi/ の下・手元は /）。招待リンクやアドレス欄はここからの住所にする
  const PAGE = location.pathname.replace(/[^/]*$/, '');
  // 入っている部屋はアドレス欄にも出す（このページの ?r=コード）。再読み込みで同じ部屋に戻れて、そのまま招待リンクにもなる
  function saveSession(code) {
    joinedCode = code;
    if (code) { sessionStorage.setItem('uy-room', code); sessionStorage.setItem('uy-myname', $('in-name').value.trim().slice(0, 10)); }
    else sessionStorage.removeItem('uy-room');
    try { history.replaceState(null, '', code ? `${PAGE}?r=${code}` : PAGE); } catch (_) {}
  }
  function yen(n) { return (n < 0 ? '−' : '') + '¥' + Math.abs(n).toLocaleString(); }
  function signed(n) { return (n >= 0 ? '+' : '−') + '¥' + Math.abs(n).toLocaleString(); }

  // ---------- home ----------
  const params = new URLSearchParams(location.search);
  const urlCode = (params.get('r') || '').replace(/\D/g, '').slice(0, 4);
  if (urlCode) $('in-code').value = urlCode;
  // 前の部屋の席が残っていても、別の部屋の招待リンクで開いたら新しい部屋を優先する
  if (urlCode && joinedCode && urlCode !== joinedCode) { joinedCode = null; sessionStorage.removeItem('uy-room'); }
  const savedName = localStorage.getItem('uy-name');
  if (savedName) $('in-name').value = savedName;

  function getName() {
    const n = $('in-name').value.trim().slice(0, 10);
    if (!n) { toast('ニックネームを入れてね'); $('in-name').focus(); return null; }
    localStorage.setItem('uy-name', n);
    return n;
  }
  $('btn-create').addEventListener('click', () => {
    const name = getName();
    if (!name) return;
    const b = $('btn-create');
    lockBtn(b);
    leftCode = null;
    emitAck('create', { name, pid }, {
      onOk: (res) => { unlockBtn(b); setPid(res.pid); saveSession(res.code); },
      onFail: () => unlockBtn(b),
    });
  });
  $('btn-join').addEventListener('click', () => {
    const name = getName();
    if (!name) return;
    const code = $('in-code').value.replace(/\D/g, '').slice(0, 4);
    if (code.length !== 4) { toast('4桁のコードを入れてね'); return; }
    const b = $('btn-join');
    lockBtn(b);
    leftCode = null;
    emitAck('join', { code, name, pid }, {
      onOk: (res) => {
        unlockBtn(b);
        setPid(res.pid);
        saveSession(res.code);
        if (res.tookOver) toast('前の席を引き継いだよ');
        else if (res.spectator) toast('ゲーム進行中なので見学から。次のゲームで参加できるよ');
      },
      onFail: () => unlockBtn(b),
    });
  });
  $('in-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-join').click(); });
  $('in-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') ($('in-code').value ? $('btn-join') : $('btn-create')).click(); });

  // ---------- lobby ----------
  $('btn-share').addEventListener('click', async () => {
    if (!S) return;
    const url = `${location.origin}${PAGE}?r=${S.code}`;
    const text = `ウラヨミで遊ぼう！ ルームコード ${S.code}\n${url}`;
    try {
      if (navigator.share) { await navigator.share({ title: 'ウラヨミ', text, url }); return; }
      await navigator.clipboard.writeText(text);
      toast('招待リンクをコピーしたよ');
    } catch (_) {
      $('lobby-link').textContent = url;
    }
  });
  $('btn-start').addEventListener('click', () => {
    const b = $('btn-start');
    lockBtn(b);
    emitAck('start', {}, { onOk: () => unlockBtn(b), onFail: () => unlockBtn(b) });
  });
  $('btn-leave').addEventListener('click', () => {
    if (socket.connected) socket.emit('leave', {});
    goHome();
  });
  $('btn-claimhost').addEventListener('click', () => emit('claimHost'));
  /** 部屋を離れてホームへ（出た部屋から遅れて届く state は捨てる） */
  function goHome(msg) {
    leftCode = (S && S.code) || joinedCode;
    saveSession(null);
    S = null;
    viewKey = '';
    render();
    if (msg) toast(msg);
  }

  // ---------- 絵 ----------
  const IMG = (n) => `img/${n}.webp`;
  function pic(name, cls, alt) {
    const i = el('img', cls);
    i.src = IMG(name);
    i.alt = alt || '';
    i.decoding = 'async';
    i.draggable = false;
    return i;
  }
  /** 顔のアイコン（サーバーが部屋の中で重ならないように 1〜12 を割り当てる）。見つからない人は「？」 */
  function avatarEl(n, cls) {
    if (n >= 1 && n <= 12) return pic('a' + String(n).padStart(2, '0'), 'av' + (cls ? ' ' + cls : ''));
    return el('span', 'av av-none' + (cls ? ' ' + cls : ''), '？');
  }
  // ゲームの state には名前しか載っていないので、メンバー表から顔を引く（部屋の中で名前は重ならない）
  function avatarOfName(name) {
    const p = S && S.players.find(q => q.name === name);
    return p ? p.avatar : 0;
  }
  function who(name, cls) {
    const w = el('span', 'who');
    w.appendChild(avatarEl(avatarOfName(name), cls || 'sm'));
    w.appendChild(el('span', 'who-n', name));
    return w;
  }
  const GAME_ART = { rank: 'card-rank', drive: 'card-drive', shop: 'card-shop' };
  const GAME_TONE = { rank: 'yellow', drive: 'mint', shop: 'pink' };
  // カードの説明はホームと同じ短い文（サーバーの desc は長くてカードが縦に伸びる）
  const GAME_SHORT = {
    rank: '大喜利の答えを「狙った順位」にねじ込む。面白すぎてもダメ。',
    drive: '全員の入力を合わせて1台の車を動かす。各自に秘密の寄り道ミッション。',
    shop: '屋台の仕入れと値段を同時に決める。安くしすぎると大行列で大混乱。',
  };

  // ---------- lobby ----------
  function renderLobby() {
    const codeEl = $('lobby-code');
    clearEl(codeEl);
    for (const ch of S.code) codeEl.appendChild(el('span', 'digit', ch));
    $('lobby-count').textContent = `${S.players.length}人`;
    const wrap = $('lobby-players');
    clearEl(wrap);
    for (const p of S.players) {
      const c = el('div', 'member' + (p.you ? ' you' : '') + (p.connected ? '' : ' dc'));
      c.appendChild(avatarEl(p.avatar));
      c.appendChild(el('div', 'member-n', p.name));
      if (p.isHost) c.appendChild(el('span', 'member-crown', '👑'));
      if (!p.connected) c.appendChild(el('span', 'member-dc', '切断中'));
      if (S.you.isHost && !p.you) {
        const k = el('button', 'kick', '✕');
        k.title = '退出させる';
        k.setAttribute('aria-label', `${p.name} を退出させる`);
        k.addEventListener('click', () => { if (confirm(`${p.name} を退出させる？`)) emit('kick', { id: p.id }); });
        c.appendChild(k);
      }
      wrap.appendChild(c);
    }
    $('lobby-who').textContent = S.you.isHost ? 'あなたがホスト。遊ぶゲームをタップしてね' : `ホストの${S.hostName}がえらびます`;
    const cards = $('game-cards');
    clearEl(cards);
    const n = S.players.length;
    let selected = null;
    for (const g of S.games) {
      const ok = n >= g.min && n <= g.max;
      const c = el('button', `gcard tone-${GAME_TONE[g.id] || 'yellow'}` + (S.gameId === g.id ? ' sel' : '') + (ok ? '' : ' disabled'));
      c.appendChild(pic(GAME_ART[g.id], 'gcard-art'));
      const body = el('div', 'gcard-body');
      body.appendChild(el('div', 'gcard-t', g.name));
      body.appendChild(el('div', 'gcard-m', `${g.min}〜${g.max}人／${g.time}`));
      body.appendChild(el('div', 'gcard-s', GAME_SHORT[g.id] || g.tagline));
      c.appendChild(body);
      if (S.gameId === g.id) c.appendChild(el('span', 'gcard-check', '✓'));
      c.disabled = !S.you.isHost;
      c.addEventListener('click', () => emit('selectGame', { gameId: g.id }));
      cards.appendChild(c);
      if (S.gameId === g.id) selected = { ...g, ok };
    }
    const canStart = S.you.isHost && selected && selected.ok;
    $('btn-start').classList.toggle('hide', !S.you.isHost);
    $('btn-start').disabled = !canStart;
    $('btn-start').textContent = selected ? 'スタート！' : 'ゲームをえらんでね';
    let hint = '';
    if (!selected) hint = S.you.isHost ? '上からゲームをえらんでね' : 'ホストがゲームをえらんでいるよ';
    else if (!selected.ok) hint = `${selected.name}は${selected.min}〜${selected.max}人で遊べるよ（いま${n}人）`;
    else if (!S.you.isHost) hint = `「${selected.name}」をえらんだよ。ホストがスタートするのを待っています…`;
    else hint = `「${selected.name}」で遊ぶよ`;
    $('lobby-hint').textContent = hint;
  }

  // ---------- HUD & timer ----------
  let frozenMs = 0;     // 一時停止中に止まっている残り時間
  function hudRound() {
    const g = S.game;
    if (!g) return '';
    if (S.gameId === 'rank') return g.phase === 'final' ? '最終結果' : `ラウンド ${g.roundNo}/${g.totalRounds}`;
    if (S.gameId === 'shop') return g.phase === 'final' ? '閉店' : `${g.round}日目/${g.rounds}`;
    if (S.gameId === 'drive') return g.phase === 'result' ? '結果' : `ターン ${g.turn}`;
    return '';
  }
  function renderHud() {
    const inRoom = !!S;
    $('hud').classList.toggle('hide', !inRoom || S.screen === 'lobby');
    const inGame = inRoom && S.screen === 'game';
    $('host-dc-bar').classList.toggle('hide', !inGame || S.hostConnected);
    $('pause-bar').classList.toggle('hide', !inGame || !S.paused);
    if (!inRoom) { deadline = 0; frozenMs = 0; tick(); return; }
    $('hud-game').textContent = S.gameName;
    $('hud-code').textContent = S.code;
    const r = hudRound();
    $('hud-round').textContent = r;
    $('hud-round').classList.toggle('hide', !r);
    const hideTimer = S.game && S.game.phase === 'move';
    frozenMs = S.paused && !hideTimer ? S.remainMs : 0;
    deadline = S.remainMs > 0 && !hideTimer && !S.paused ? Date.now() + S.remainMs : 0;
    tick();
  }
  const mmss = (sec) => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  function tick() {
    const t = $('hud-timer');
    const out = $('hud-time');
    if (frozenMs > 0) {
      out.textContent = mmss(Math.ceil(frozenMs / 1000));
      t.className = 'timer frozen';
      return;
    }
    if (!deadline) { out.textContent = ''; t.className = 'timer off'; return; }
    const sec = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    out.textContent = mmss(sec);
    t.className = 'timer' + (sec <= 10 ? ' warn' : '');
  }
  setInterval(tick, 250);

  // ---------- shared pieces ----------
  /** みんなの状況（顔＋名前＋済み/まだ）。list: [{ name, done, connected }] */
  function statusBoard(title, list, doneLabel, waitLabel) {
    const box = el('div', 'card');
    const done = list.filter(x => x.done).length;
    box.appendChild(el('div', 'card-h', `${title}（${done}/${list.length}）`));
    const grid = el('div', 'status-grid');
    for (const p of list) {
      const c = el('div', 'st' + (p.done ? ' done' : '') + (p.connected ? '' : ' dc'));
      c.appendChild(avatarEl(avatarOfName(p.name)));
      c.appendChild(el('div', 'st-n', p.name));
      c.appendChild(el('div', 'st-s', !p.connected ? '切断中' : p.done ? `✓ ${doneLabel}` : `… ${waitLabel}`));
      grid.appendChild(c);
    }
    box.appendChild(grid);
    return box;
  }
  function scoreTable(rows, valueFn, top) {
    const box = el('div', 'scores');
    rows.forEach((r, i) => {
      const first = !!top && valueFn(r) === valueFn(rows[0]);   // 同点の1位はみんな王冠
      const row = el('div', 'score-row' + (r.you ? ' you' : '') + (first ? ' top' : ''));
      row.appendChild(el('span', 'rk', first ? '👑' : String(i + 1)));
      row.appendChild(who(r.name, 'sm'));
      row.appendChild(el('b', null, valueFn(r)));
      box.appendChild(row);
    });
    return box;
  }
  function finalButtons(container) {
    const p = el('div', 'card');
    if (S.you.isHost || !S.hostConnected) {
      if (S.you.isHost) {
        const again = btn('pink', '🔁 同じゲームをもう一回', () => { lockBtn(again); emitAck('start', {}, { onOk: () => unlockBtn(again), onFail: () => unlockBtn(again) }); });
        p.appendChild(again);
      }
      const back = btn('cyan', '🏠 ロビーに戻る（別のゲームをえらぶ）', () => { lockBtn(back); emitAck('toLobby', {}, { onOk: () => unlockBtn(back), onFail: () => unlockBtn(back) }); });
      p.appendChild(back);
    } else {
      p.appendChild(el('div', 'center-note', 'ホストが次を決めるのを待っています…'));
    }
    container.appendChild(p);
  }
  function spectatorNote(container) {
    if (!S.you.spectator) return;
    const p = el('div', 'card');
    p.appendChild(el('div', 'center-note', '👀 見学中。次のゲームから参加できるよ'));
    container.appendChild(p);
  }
  function finalHead(art, title) {
    const h = el('div', 'final-head');
    h.appendChild(pic(art, 'final-art'));
    h.appendChild(el('div', 'go-rank', title));
    return h;
  }

  // ═══════════════ ① それ、何位のつもり？ ═══════════════
  function judgePill(name) {
    const p = el('span', 'pill yellow push');
    p.appendChild(avatarEl(avatarOfName(name), 'xs'));
    p.appendChild(document.createTextNode(`親：${name}`));
    return p;
  }
  function topicCard(text) {
    const c = el('div', 'topic-card');
    c.appendChild(el('span', 'topic-tab', 'お題'));
    const row = el('div', 'topic-row');
    row.appendChild(pic('topic', 'topic-art'));
    row.appendChild(el('div', 'topic-text', text));
    c.appendChild(row);
    return c;
  }
  function targetBadge(label) {
    const t = el('div', 'target');
    t.appendChild(el('span', 'lock', '🔒'));
    t.appendChild(document.createTextNode('狙い：'));
    t.appendChild(el('b', null, label));
    return t;
  }

  function renderRank() {
    const g = S.game;
    const root = $('scr-rank');
    const key = `rank:${S.pk}:${g.isJudge}:${S.you.spectator}`;
    const rebuild = key !== viewKey;
    if (rebuild) { viewKey = key; clearEl(root); view = {}; local.rankOrder = []; }

    if (g.phase === 'final') {
      if (rebuild) {
        const p = el('div', 'card');
        p.appendChild(finalHead('card-rank', '🏆 最終結果'));
        p.appendChild(scoreTable(g.scores, r => `${r.score}点`, true));
        root.appendChild(p);
        finalButtons(root);
      }
      return;
    }

    if (rebuild) {
      const head = el('div');
      const row = el('div', 'pill-row');
      row.appendChild(judgePill(g.judgeName));
      head.appendChild(row);
      head.appendChild(topicCard(g.topic));
      root.appendChild(head);
      view.body = el('div');
      root.appendChild(view.body);
      spectatorNote(root);
    }

    const body = view.body;
    if (g.phase === 'answer') {
      if (rebuild) {
        if (g.isJudge) {
          const p = el('div', 'card');
          p.appendChild(el('div', 'step-title', 'あなたが親！'));
          p.appendChild(el('div', 'note', 'みんなの答えが出そろったら、名前を伏せた答えを「面白い順」に並べてもらうよ。狙いを読まれないように、正直に並べよう。'));
          body.appendChild(p);
        } else if (g.you.isAnswerer) {
          body.appendChild(targetBadge(g.you.targetLabel));
          body.appendChild(el('div', 'target-note', `あなただけに見えています（${g.k}人中）。親の${g.judgeName}がこの順位に置きたくなる答えを書こう。ぴったり+3点・1つズレ+1点`));
          const box = el('div', 'answer-box');
          const ta = el('textarea');
          ta.rows = 3;
          ta.maxLength = 40;
          ta.placeholder = '自分の答えを入力…';
          ta.value = g.you.answerText || '';
          const cnt = el('span', 'answer-count');
          const count = () => { cnt.textContent = `${[...ta.value].length}/40`; };
          ta.addEventListener('input', count);
          count();
          box.appendChild(ta);
          box.appendChild(cnt);
          body.appendChild(box);
          const b = btn('lime big go', '送信する', () => {
            const text = ta.value.trim();
            if (!text) return toast('答えを入れてね');
            act('answer', { text }, () => toast('送信したよ'), b);
          });
          body.appendChild(b);
          view.ta = ta; view.sendBtn = b;
        } else {
          body.appendChild(el('div', 'center-note', 'このラウンドは答えなし（途中参加）'));
        }
        view.status = el('div');
        view.status.style.marginTop = '14px';
        body.appendChild(view.status);
      }
      if (view.sendBtn) {
        view.sendBtn.textContent = g.you.answered ? '送信済み（書き直して再送できる）' : '送信する';
        view.sendBtn.className = 'btn big ' + (g.you.answered ? 'ghost' : 'lime go');
      }
      clearEl(view.status);
      view.status.appendChild(statusBoard('みんなの回答状況', g.answerStatus, '回答済', '未回答'));
      return;
    }

    if (g.phase === 'rank') {
      if (rebuild) {
        const p = el('div', 'card');
        if (g.isJudge) {
          p.appendChild(el('div', 'step-title', '面白い順に並べよう'));
          p.appendChild(el('div', 'note', '1位から順にタップしていってね（誰の答えかは秘密）'));
          const list = el('div', 'ans-list');
          const items = g.list.map(a => {
            const it = el('button', 'ans-item');
            it.appendChild(el('span', 'ans-num', '–'));
            it.appendChild(el('span', 'ans-text', a.text));
            it.addEventListener('click', () => {
              const i = local.rankOrder.indexOf(a.id);
              if (i >= 0) local.rankOrder.splice(i);   // それ以降をやり直し
              else local.rankOrder.push(a.id);
              paint();
            });
            list.appendChild(it);
            return { id: a.id, it };
          });
          p.appendChild(list);
          const submit = btn('lime big go', 'この順で確定', () => {
            if (local.rankOrder.length !== g.list.length) return toast('全部の答えに順位をつけてね');
            act('rank', { order: local.rankOrder }, null, submit);
          });
          const reset = btn('ghost', 'やり直す', () => { local.rankOrder = []; paint(); });
          p.appendChild(submit);
          p.appendChild(reset);
          const paint = () => {
            for (const { id, it } of items) {
              const i = local.rankOrder.indexOf(id);
              it.classList.toggle('picked', i >= 0);
              it.firstChild.textContent = i >= 0 ? `${i + 1}位` : '–';
            }
            submit.disabled = local.rankOrder.length !== g.list.length;
          };
          paint();
        } else {
          p.appendChild(el('div', 'step-title', `親の${g.judgeName}が並べ中…`));
          if (g.you.isAnswerer) {
            p.appendChild(targetBadge(g.you.targetLabel));
            p.appendChild(el('div', 'target-note', `あなたの答え：「${g.you.answerText || '（無回答）'}」`));
          }
          p.appendChild(el('div', 'note', 'みんなの答え（名前は伏せてある）。何位に置かれるか予想しよう'));
          const list = el('div', 'ans-list');
          for (const a of g.list) {
            const it = el('div', 'ans-item');
            it.appendChild(el('span', 'ans-num', '?'));
            it.appendChild(el('span', 'ans-text', a.text));
            list.appendChild(it);
          }
          p.appendChild(list);
          view.skip = el('div');
          p.appendChild(view.skip);
        }
        body.appendChild(p);
      }
      if (view.skip) {
        clearEl(view.skip);
        if (!g.judgeConnected) {
          view.skip.appendChild(el('div', 'center-note', '⚠️ 親が切断中…'));
          if (S.you.isHost) { const sk = btn('ghost sm', '親をスキップして自動で並べる', () => act('skipJudge', {}, null, sk)); view.skip.appendChild(sk); }
        }
      }
      return;
    }

    if (g.phase === 'result') {
      if (rebuild) {
        const r = g.result;
        const p = el('div', 'card');
        p.appendChild(el('div', 'step-title', '結果発表！'));
        if (r.skipped) {
          p.appendChild(el('div', 'note', '答えが2つ未満だったので、このラウンドは流れました'));
        } else {
          if (r.auto) p.appendChild(el('div', 'note', '（時間切れのため自動で並べました）'));
          r.entries.forEach((e, i) => {
            const it = el('div', 'res-item reveal');
            it.style.animationDelay = `${i * 0.12}s`;
            const top = el('div', 'res-top');
            top.appendChild(el('span', 'result-place', `${e.placed}位`));
            top.appendChild(el('span', 'res-text', e.text));
            it.appendChild(top);
            const meta = el('div', 'res-meta');
            const left = el('span', 'who-line');
            left.appendChild(who(e.name, 'xs'));
            left.appendChild(document.createTextNode(` 狙い：${e.targetLabel} `));
            const lol = e.diff >= 2 ? (e.target < e.placed ? '（それで' + e.targetLabel + 'のつもりだったの!?）' : '（' + e.targetLabel + '狙いが上がりすぎ）') : '';
            if (lol) left.appendChild(el('span', 'res-lol', lol));
            meta.appendChild(left);
            const cls = e.diff === 0 ? 'hit' : e.diff === 1 ? 'near' : 'miss';
            meta.appendChild(el('span', 'res-pts ' + cls, e.diff === 0 ? '🎯 +3点' : e.diff === 1 ? '+1点' : '0点'));
            it.appendChild(meta);
            p.appendChild(it);
          });
          if (r.noAnswer && r.noAnswer.length) {
            p.appendChild(el('div', 'note', '無回答: ' + r.noAnswer.map(n => `${n.name}（狙い ${n.targetLabel}）`).join('、')));
          }
        }
        body.appendChild(p);
        const sp = el('div', 'card');
        sp.appendChild(el('div', 'card-h', 'いまの点数'));
        sp.appendChild(scoreTable(g.scores, x => `${x.score}点`));
        body.appendChild(sp);
        view.next = el('div');
        body.appendChild(view.next);
      }
      clearEl(view.next);
      const last = g.roundNo >= g.totalRounds;
      if (S.you.isHost || g.isJudge) {
        const nx = btn('pink big go', last ? '最終結果へ' : '次のラウンドへ', () => act('next', {}, null, nx));
        view.next.appendChild(nx);
      } else {
        view.next.appendChild(el('div', 'center-note', '親かホストが次へ進めます'));
      }
    }
  }

  // ═══════════════ ② みんなでハンドル ═══════════════
  const DIR_JP = { N: '北', S: '南', E: '東', W: '西', X: '停止' };
  const DECO = ['house1', 'house2', 'trees', 'pond'];
  function buildBoard(g) {
    const wrap = el('div', 'board-wrap');
    const board = el('div', 'board');
    board.style.gridTemplateColumns = `repeat(${g.W}, 1fr)`;
    // 何もないマスの飾り（家・木・池）。地図ごとに変わるよう、施設の位置から決める
    const seed = g.places.reduce((a, p) => a * 31 + p.x * 7 + p.y * 3, 7) >>> 0;
    const cells = [];
    for (let y = 0; y < g.H; y++) {
      for (let x = 0; x < g.W; x++) {
        const c = el('div', 'cell');
        const pl = g.places.find(p => p.x === x && p.y === y);
        if (x === g.start.x && y === g.start.y) {
          c.classList.add('start');
          c.appendChild(pic('start', 'pic', 'スタート'));
          c.appendChild(el('span', 'pn', 'スタート'));
        } else if (x === g.goal.x && y === g.goal.y) {
          c.classList.add('goal');
          c.appendChild(pic('goal', 'pic', 'ゴール'));
          c.appendChild(el('span', 'pn', 'ゴール'));
        } else if (pl) {
          c.appendChild(pic(pl.k, 'pic', pl.n));
          c.appendChild(el('span', 'pn', pl.n));
        } else {
          const h = ((x * 73856093) ^ (y * 19349663) ^ seed) >>> 0;
          if (h % 5 < 2) c.appendChild(pic(DECO[(h >>> 3) % DECO.length], 'deco'));
        }
        board.appendChild(c);
        cells.push(c);
      }
    }
    const car = pic('car', 'car', '車');
    board.appendChild(car);
    wrap.appendChild(board);
    const comp = el('div', 'compass');
    comp.appendChild(el('span', null, '← 西'));
    comp.appendChild(el('span', null, '↑ 北　↓ 南'));
    comp.appendChild(el('span', null, '東 →'));
    wrap.appendChild(comp);
    return { wrap, board, cells, car };
  }
  function placeCar(b, g, pos) {
    // マスの位置は実物から測る（すき間や枠の太さを決め打ちしない）
    const cell = b.cells[pos.y * g.W + pos.x];
    if (!cell) return;
    const w = cell.offsetWidth;
    b.car.style.width = `${w * 0.9}px`;
    b.car.style.left = `${cell.offsetLeft + w * 0.05}px`;
    b.car.style.top = `${cell.offsetTop + cell.offsetHeight * 0.18}px`;
  }
  function paintTrail(b, g, trail) {
    for (const c of b.cells) c.classList.remove('trail');
    for (const t of trail) b.cells[t.y * g.W + t.x].classList.add('trail');
  }
  const PUMP = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4" width="10" height="16" rx="2" fill="#1F2A44"/><rect x="5.5" y="6" width="6" height="4.5" rx="1" fill="#fff"/><path d="M13.5 9h2.2a1.8 1.8 0 0 1 1.8 1.8V16a1.5 1.5 0 0 0 3 0V8.5L18 6" fill="none" stroke="#1F2A44" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/><rect x="2" y="19.5" width="13" height="2" rx="1" fill="#1F2A44"/></svg>';
  function fuelBar(g) {
    const f = el('div', 'fuel');
    f.innerHTML = PUMP;
    f.appendChild(el('span', 'fuel-t', `燃料 ${g.fuel}/${g.fuelMax}`));
    const seg = el('div', 'fuel-seg' + (g.fuel <= 2 ? ' low' : ''));
    for (let i = 0; i < g.fuelMax; i++) seg.appendChild(el('i', i < g.fuel ? 'on' : ''));
    f.appendChild(seg);
    return f;
  }
  function missionCard(g) {
    if (!g.you) return el('div');
    const m = el('div', 'mission');
    const body = el('div', 'mission-body');
    body.appendChild(el('div', 'mission-h', '🎯 あなたの秘密ミッション'));
    body.appendChild(el('div', 'mission-x', g.you.missionShort));
    body.appendChild(el('div', 'mission-full', g.you.mission));
    const st = g.you.status;
    body.appendChild(el('span', 'mission-st ' + st, st === 'done' ? '✅ 達成！' : st === 'failed' ? '❌ 失敗…' : '⏳ まだ'));
    m.appendChild(body);
    if (g.you.place) m.appendChild(pic(g.you.place, 'mission-pic'));
    return m;
  }
  function tallyEl(t) {
    const w = el('div', 'tally');
    for (const d of ['N', 'S', 'E', 'W', 'X']) w.appendChild(el('span', t[d] ? '' : 'z', `${DIR_JP[d]} ${t[d]}`));
    return w;
  }
  function moveText(last) {
    if (!last.moved) return '🛑 打ち消し合って動かなかった！';
    const parts = [];
    if (last.mx) parts.push(`${last.mx > 0 ? '東' : '西'}へ${Math.abs(last.mx)}`);
    if (last.my) parts.push(`${last.my > 0 ? '南' : '北'}へ${Math.abs(last.my)}`);
    return '🚗 ' + parts.join('、') + (last.reached ? ' → 🏁ゴール！' : '');
  }
  const HILLS = '<svg class="dpad-hills" viewBox="0 0 400 90" preserveAspectRatio="none" aria-hidden="true"><path d="M0 60 Q60 20 130 52 T260 46 T400 40 V90 H0z" fill="#CFEAB2"/><path d="M0 74 Q90 44 190 70 T400 62 V90 H0z" fill="#A9DA86"/><g fill="#6FBF5B"><circle cx="34" cy="52" r="11"/><circle cx="52" cy="58" r="8"/><circle cx="352" cy="46" r="12"/><circle cx="372" cy="54" r="8"/></g><g fill="#7A5A3A"><rect x="32" y="60" width="4" height="10"/><rect x="350" y="55" width="4" height="10"/></g></svg>';
  /** 方向パッド。ボタンの文字は「↑ 北」「東 →」のまま（テストもこの文字で押す） */
  function dpad() {
    const wrap = el('div', 'dpad-wrap');
    wrap.innerHTML = HILLS;
    const pad = el('div', 'dpad');
    const btns = {};
    const make = (d) => {
      const b = el('button', 'dbtn');
      if (d === 'N' || d === 'S') {
        b.appendChild(el('span', 'arw', d === 'N' ? '↑' : '↓'));
        b.appendChild(document.createTextNode(' '));
        b.appendChild(el('span', null, DIR_JP[d]));
      } else if (d === 'W') {
        b.classList.add('row');
        b.appendChild(el('span', 'arw', '←')); b.appendChild(document.createTextNode(' ')); b.appendChild(el('span', null, '西'));
      } else if (d === 'E') {
        b.classList.add('row');
        b.appendChild(el('span', null, '東')); b.appendChild(document.createTextNode(' ')); b.appendChild(el('span', 'arw', '→'));
      } else {
        b.classList.add('stop');
        b.appendChild(el('span', 'sq'));
        b.appendChild(el('span', null, '停止'));
      }
      b.addEventListener('click', () => act('input', { dir: d }, null, b));
      btns[d] = b;
      return b;
    };
    for (const d of [null, 'N', null, 'W', 'X', 'E', null, 'S', null]) pad.appendChild(d ? make(d) : el('div'));
    wrap.appendChild(pad);
    return { wrap, btns };
  }

  function renderDrive() {
    const g = S.game;
    const root = $('scr-drive');
    const key = `drive:${S.pk}:${S.you.spectator}`;
    const rebuild = key !== viewKey;
    if (rebuild) { viewKey = key; clearEl(root); view = {}; }

    if (rebuild) {
      const top = el('div');
      view.board = buildBoard(g);
      top.appendChild(view.board.wrap);
      view.fuel = el('div');
      top.appendChild(view.fuel);
      root.appendChild(top);
      view.body = el('div');
      root.appendChild(view.body);
      spectatorNote(root);

      // 車の位置と軌跡（move フェーズは前の位置から順に動かす）。マスの大きさは描いたあとで測る
      const b = view.board;
      requestAnimationFrame(() => {
        if (view.board !== b) return;
        if (g.phase === 'move' && g.last && local.animTurn !== g.last.turn) {
          local.animTurn = g.last.turn;
          const path = g.last.path;
          const before = g.trail.slice(0, g.trail.length - path.length);
          paintTrail(b, g, before);
          b.car.style.transition = 'none';
          placeCar(b, g, before[before.length - 1]);
          void b.car.offsetWidth;
          b.car.style.transition = '';
          path.forEach((pos, i) => {
            setTimeout(() => {
              if (view.board !== b) return;
              placeCar(b, g, pos);
              b.cells[pos.y * g.W + pos.x].classList.add('trail');
            }, 400 * (i + 1));
          });
        } else {
          paintTrail(b, g, g.trail);
          b.car.style.transition = 'none';
          placeCar(b, g, g.car);
          void b.car.offsetWidth;
          b.car.style.transition = '';
        }
      });
    }
    clearEl(view.fuel);
    view.fuel.appendChild(fuelBar(g));
    const body = view.body;

    if (g.phase === 'input') {
      if (rebuild) {
        body.appendChild(missionCard(g));
        if (g.you) {
          const pad = dpad();
          body.appendChild(pad.wrap);
          view.dbtns = pad.btns;
          body.appendChild(el('div', 'note', `全員の入力を合わせて動く（東と西は打ち消し合い、1方向に最大${g.cap}マス）。横→縦の順に進む。`));
        }
        view.status = el('div');
        view.status.style.marginTop = '12px';
        body.appendChild(view.status);
        view.host = el('div');
        body.appendChild(view.host);
        if (g.last) {
          const lp = el('div', 'card');
          lp.appendChild(el('div', 'card-h', `前のターン（${g.last.turn}）の入力`));
          lp.appendChild(tallyEl(g.last.tally));
          lp.appendChild(el('div', 'move-text', moveText(g.last)));
          body.appendChild(lp);
        }
      }
      if (view.dbtns) for (const d in view.dbtns) view.dbtns[d].classList.toggle('sel', !!g.you && g.you.input === d);
      clearEl(view.status);
      view.status.appendChild(statusBoard('入力（時間切れは停止あつかい）', g.drivers, '入力済', '考え中'));
      clearEl(view.host);
      if (S.you.isHost) { const fb = btn('ghost sm', '締め切って進める', () => act('force', {}, null, fb)); view.host.appendChild(fb); }
      return;
    }

    if (g.phase === 'move') {
      if (rebuild) {
        const p = el('div', 'card');
        p.style.marginTop = '12px';
        p.appendChild(el('div', 'card-h', `ターン ${g.last.turn} の入力`));
        p.appendChild(tallyEl(g.last.tally));
        p.appendChild(el('div', 'move-text', moveText(g.last)));
        body.appendChild(p);
        body.appendChild(missionCard(g));
      }
      return;
    }

    if (g.phase === 'result') {
      if (rebuild) {
        const r = g.result;
        const p = el('div', 'card');
        p.style.marginTop = '12px';
        p.appendChild(finalHead(r.goal ? 'goal' : 'car', r.goal ? '🏁 ゴール！' : '⛽ ガス欠…'));
        p.appendChild(el('div', 'center-note', r.goal ? `${r.turns}ターンで到着（燃料残り${r.fuelLeft}）。全員+3点` : `${r.turns}ターン走って燃料切れ。ゴールの点はなし`));
        p.appendChild(el('div', 'card-h', '秘密ミッション公開'));
        r.players.forEach((x, i) => {
          const row = el('div', 'mres reveal ' + (x.ok ? 'ok' : 'ng'));
          row.style.animationDelay = `${i * 0.15}s`;
          row.appendChild(who(x.name, 'sm'));
          row.appendChild(el('span', 'mm', x.mission));
          row.appendChild(el('span', 'mo', (x.ok ? '✅' : '❌') + ` ${x.pts}点`));
          p.appendChild(row);
        });
        body.appendChild(p);

        const hp = el('div', 'card');
        hp.appendChild(el('div', 'card-h', '誰がどこを押してたか'));
        const sx = el('div', 'scroll-x');
        const tbl = el('table', 'hist');
        const thead = el('tr');
        thead.appendChild(el('th', null, 'T'));
        for (const inp of r.history[0].inputs) thead.appendChild(el('th', null, inp.name));
        tbl.appendChild(thead);
        for (const h of r.history) {
          const tr = el('tr');
          tr.appendChild(el('td', null, String(h.turn)));
          for (const inp of h.inputs) tr.appendChild(el('td', null, inp.label));
          tbl.appendChild(tr);
        }
        sx.appendChild(tbl);
        hp.appendChild(sx);
        body.appendChild(hp);
        finalButtons(body);
      }
    }
  }
  // 画面の幅が変わったら車を置き直す（マスの大きさが変わるため）
  window.addEventListener('resize', () => {
    if (S && S.game && S.gameId === 'drive' && view.board) placeCar(view.board, S.game, S.game.car);
  });

  // ═══════════════ ③ ピッタリ閉店 ═══════════════
  const EV_PIC = { normal: 'ev-normal', rain: 'ev-rain', storm: 'ev-storm', hot: 'ev-hot', fes: 'ev-fes', tv: 'ev-tv', holiday: 'ev-holiday' };
  function forecastCard(g) {
    const fc = el('div', 'fc');
    fc.appendChild(pic(EV_PIC[g.event.k] || 'stall', 'fc-pic', g.event.name));
    const b = el('div', 'fc-body');
    b.appendChild(el('div', 'fc-ev', g.event.name));
    b.appendChild(el('div', 'note', g.event.text));
    const n = el('div', 'fc-num');
    n.appendChild(document.createTextNode('予想客数 '));
    n.appendChild(el('b', null, `約${g.forecast.expected}人`));
    n.appendChild(document.createTextNode(`（${g.forecast.low}〜${g.forecast.high}人）`));
    b.appendChild(n);
    fc.appendChild(b);
    return fc;
  }
  function resultRows(res, youName) {
    const box = el('div');
    if (res.surprise) box.appendChild(el('div', 'surprise', '⚡ ' + res.surprise));
    box.appendChild(el('div', 'lost-note', `実際の客数: ${res.actual}人` + (res.lost ? `（${res.lost}人は買えずに帰った）` : '')));
    res.rows.forEach((r, i) => {
      const row = el('div', 'srow reveal' + (r.name === youName ? ' you' : ''));
      row.style.animationDelay = `${i * 0.12}s`;
      const top = el('div', 'srow-top');
      top.appendChild(el('span', 'rk', String(i + 1)));
      top.appendChild(who(r.name, 'sm'));
      top.appendChild(el('span', 'sp ' + (r.profit >= 0 ? 'plus' : 'minus'), signed(r.profit)));
      row.appendChild(top);
      row.appendChild(el('div', 'srow-meta', `¥${r.price} × 仕入れ${r.stock}個 → 来客${r.came}人・販売${r.served}個` + (r.penalty ? `・混乱−¥${r.penalty}` : '') + (r.bonus ? `・ボーナス+¥${r.bonus}` : '')));
      if (r.tags.length) row.appendChild(el('div', 'srow-tags', r.tags.join('　')));
      box.appendChild(row);
    });
    return box;
  }

  function renderShop() {
    const g = S.game;
    const root = $('scr-shop');
    const key = `shop:${S.pk}:${S.you.spectator}`;
    const rebuild = key !== viewKey;
    if (rebuild) { viewKey = key; clearEl(root); view = {}; }

    if (g.phase === 'final') {
      if (rebuild) {
        const p = el('div', 'card');
        p.appendChild(finalHead('card-shop', '🏆 閉店！最終結果'));
        p.appendChild(scoreTable(g.standings, r => yen(r.money), true));
        root.appendChild(p);
        const lp = el('div', 'card');
        lp.appendChild(el('div', 'card-h', `最終日（${g.lastResult.round}日目）の結果`));
        lp.appendChild(resultRows(g.lastResult, S.you.name));
        root.appendChild(lp);
        const hp = el('div', 'card');
        hp.appendChild(el('div', 'card-h', '日ごとの利益'));
        const sx = el('div', 'scroll-x');
        const tbl = el('table', 'hist');
        const names = g.history[0].rows.map(r => r.name).sort();
        const thead = el('tr');
        thead.appendChild(el('th', null, '日'));
        for (const n of names) thead.appendChild(el('th', null, n));
        tbl.appendChild(thead);
        for (const h of g.history) {
          const tr = el('tr');
          tr.appendChild(el('td', null, `${h.round} ${h.event.e}${h.actual}人`));
          for (const n of names) {
            const r = h.rows.find(x => x.name === n);
            tr.appendChild(el('td', null, r ? signed(r.profit) : '-'));
          }
          tbl.appendChild(tr);
        }
        sx.appendChild(tbl);
        hp.appendChild(sx);
        root.appendChild(hp);
        finalButtons(root);
      }
      return;
    }

    if (rebuild) {
      root.appendChild(forecastCard(g));
      view.body = el('div');
      root.appendChild(view.body);
      spectatorNote(root);
    }
    const body = view.body;

    if (g.phase === 'input') {
      if (rebuild) {
        const p = el('div', 'card');
        if (g.you) {
          const mr = el('div', 'money-row');
          mr.appendChild(el('span', 'lbl', 'あなたの所持金'));
          mr.appendChild(el('span', 'money-big', yen(g.you.money)));
          p.appendChild(mr);
          const init = g.you.order || g.you.lastOrder || { stock: local.shopStock, price: local.shopPrice };
          local.shopStock = init.stock; local.shopPrice = init.price;

          p.appendChild(el('div', 'lbl', `仕入れ数（1個 ¥${g.cost}・さばけるのは1日${g.cap}人まで）`));
          const st = el('div', 'stepper');
          const minus = el('button', null, '−');
          minus.setAttribute('aria-label', '1個へらす');
          const val = el('div', 'val');
          const plus = el('button', null, '＋');
          plus.setAttribute('aria-label', '1個ふやす');
          st.appendChild(minus); st.appendChild(val); st.appendChild(plus);
          p.appendChild(st);

          p.appendChild(el('div', 'lbl', '値段（お客さんは安い店から順に行く）'));
          const chips = el('div', 'price-chips');
          const chipEls = g.prices.map(pr => {
            const c = el('button', 'pchip', `¥${pr}`);
            c.addEventListener('click', () => { local.shopPrice = pr; paint(); });
            chips.appendChild(c);
            return { pr, c };
          });
          p.appendChild(chips);
          const sum = el('div', 'order-sum');
          p.appendChild(sum);
          const orderBtn = btn('gold big go', '注文を確定', () => act('order', { stock: local.shopStock, price: local.shopPrice }, () => toast('確定したよ'), orderBtn));
          p.appendChild(orderBtn);
          view.send = orderBtn;
          const paint = () => {
            val.textContent = '';
            val.appendChild(document.createTextNode(String(local.shopStock)));
            val.appendChild(el('small', null, '個'));
            for (const { pr, c } of chipEls) c.classList.toggle('sel', pr === local.shopPrice);
            const cost = local.shopStock * g.cost;
            const maxRev = Math.min(local.shopStock, g.cap) * local.shopPrice;
            sum.textContent = `仕入れ代 ¥${cost.toLocaleString()}　／　全部さばけたら最大 ¥${maxRev.toLocaleString()}（利益 ${signed(maxRev - cost)}）` + (local.shopStock > g.cap ? `　⚠️${g.cap}人より多く来ると混乱` : '');
          };
          minus.addEventListener('click', () => { local.shopStock = Math.max(0, local.shopStock - 1); paint(); });
          plus.addEventListener('click', () => { local.shopStock = Math.min(g.maxStock, local.shopStock + 1); paint(); });
          paint();
          const det = el('details', 'howto');
          det.appendChild(el('summary', null, 'ルールをおさらい'));
          const rb = el('div', 'rule-box');
          rb.textContent = `お客さんは在庫のある店の中でいちばん安い店へ行く（同じ値段なら半々）。${g.cap}人を超えて来ると1人につき−¥${g.chaosPenalty}で、その分は売れない。売れ残りは仕入れ代がムダに。仕入れた分をピッタリ売り切ると+¥${g.bonus}ボーナス。`;
          det.appendChild(rb);
          p.appendChild(det);
        }
        body.appendChild(p);
        view.status = el('div');
        body.appendChild(view.status);
        view.host = el('div');
        body.appendChild(view.host);
        if (g.prevResult) {
          const pp = el('div', 'card');
          const det = el('details', 'howto');
          det.appendChild(el('summary', null, `前の日（${g.prevResult.round}日目）の結果を見る`));
          det.appendChild(resultRows(g.prevResult, S.you.name));
          pp.appendChild(det);
          body.appendChild(pp);
        }
      }
      if (view.send) {
        view.send.textContent = g.you.ordered ? `確定済み（${g.you.order.stock}個・¥${g.you.order.price}）変更もできる` : '注文を確定';
        view.send.className = 'btn big ' + (g.you.ordered ? 'ghost' : 'gold go');
      }
      clearEl(view.status);
      view.status.appendChild(statusBoard('みんなの注文', g.shops, '注文済', '考え中'));
      clearEl(view.host);
      if (S.you.isHost) { const fb = btn('ghost sm', '締め切って開店する', () => act('force', {}, null, fb)); view.host.appendChild(fb); }
      return;
    }

    if (g.phase === 'result') {
      if (rebuild) {
        const p = el('div', 'card');
        p.appendChild(el('div', 'step-title', `${g.round}日目の営業結果`));
        p.appendChild(resultRows(g.lastResult, S.you.name));
        body.appendChild(p);
        const sp = el('div', 'card');
        sp.appendChild(el('div', 'card-h', '所持金ランキング'));
        sp.appendChild(scoreTable(g.standings, r => yen(r.money)));
        body.appendChild(sp);
        view.next = el('div');
        body.appendChild(view.next);
      }
      clearEl(view.next);
      if (S.you.isHost || !S.hostConnected) { const nx = btn('pink big go', '次の日へ', () => act('next', {}, null, nx)); view.next.appendChild(nx); }
      else view.next.appendChild(el('div', 'center-note', 'ホストが次へ進めます'));
    }
  }

  // ---------- master render ----------
  function render() {
    renderHud();
    if (!S) { show('scr-home'); return; }
    if (S.screen === 'lobby') { viewKey = ''; show('scr-lobby'); renderLobby(); return; }
    if (S.gameId === 'rank') { show('scr-rank'); renderRank(); }
    else if (S.gameId === 'drive') { show('scr-drive'); renderDrive(); }
    else if (S.gameId === 'shop') { show('scr-shop'); renderShop(); }
    if (viewKey !== render.lastKey) { window.scrollTo({ top: 0 }); render.lastKey = viewKey; }
  }

  socket.on('state', (st) => {
    // 入っている部屋の state だけ受け取る（出た部屋から遅れて届いたものでゲーム画面に引き戻されない）
    if (!st || !joinedCode || st.code !== joinedCode || st.code === leftCode) return;
    const wasPaused = S && S.paused;
    if (S && S.screen === 'lobby' && st.screen !== 'lobby') window.kazoe?.('play'); // 遊ばれた回数
    S = st;
    netUp();
    if (st.paused && !wasPaused) toast('つながっている人が2人未満なので一時停止中');
    render();
  });
  socket.on('kicked', () => goHome('ルームから退出しました'));

  // ── つなぎ直し ──
  // ★同期ズレ対策: 画面復帰・フォーカス・オンライン復帰・12秒ごとに resume（何度呼んでも安全）
  let superseded = false;      // 別タブ・別端末に席を取られて待機中
  let lastRecycleAt = 0;
  let lastRxAt = Date.now();   // サーバーから最後に何か届いた時刻（返事・state・ping）
  socket.io.on('packet', () => { lastRxAt = Date.now(); });
  socket.io.on('ping', () => { lastRxAt = Date.now(); });

  /** watch=true のときだけウォッチドッグを動かす（画面に戻ったとき・送信に失敗したとき）。
   *  定期の resume のたびに「すぐ返事がなければ張り直し」をすると、遅いだけの回線を自分で切ってしまう */
  function resync(watch) {
    if (!joinedCode || superseded) return;
    if (!socket.connected) { socket.connect(); return; }   // 再接続の待ち時間を飛ばして即つなぐ
    const sentAt = Date.now();
    let acked = false;
    const code = joinedCode;
    socket.emit('resume', { code, pid }, (res) => {
      acked = true;
      if (res && res.ok) return;
      if (res && res.gone && joinedCode === code) rejoinByName(code);
    });
    if (!watch) return;
    // ★ゾンビ接続のウォッチドッグ：返事も ping も何も届かない「つながってるつもり」の接続だけ作り直す
    setTimeout(() => {
      if (acked || lastRxAt > sentAt) return;   // 何か届いた＝遅いだけで生きている
      if (!superseded && joinedCode && socket.connected &&
          document.visibilityState === 'visible' && Date.now() - lastRecycleAt > 15000) {
        lastRecycleAt = Date.now();
        socket.disconnect().connect();
      }
    }, 5000);
  }
  /** 席が見つからなかった（ロビーで長く離れていた・サーバーが入れ替わった）→ 同じ名前で入り直す */
  function rejoinByName(code) {
    const name = sessionStorage.getItem('uy-myname') || localStorage.getItem('uy-name');
    if (!name) return roomGone();
    socket.timeout(6000).emit('join', { code, name, pid }, (err, res) => {
      if (err) return;                           // 返事なし → 次の resume でもう一度
      if (res && res.ok) {
        setPid(res.pid);
        if (res.spectator) toast('ゲーム進行中なので見学から。次のゲームで参加できるよ');
        return;
      }
      roomGone();
    });
  }
  /** 部屋が消えていた（サーバーの更新・時間切れ）。読み込み直して最新の画面でホームへ */
  function roomGone() {
    let why = '部屋が見つからなかった。もう一度参加してね';
    try { if (sessionStorage.getItem('uy-restarted')) { why = 'サーバーの更新で部屋が終了しました。お手数ですが作り直してね'; sessionStorage.removeItem('uy-restarted'); } } catch (_) {}
    saveSession(null);
    // ★読み込み直す（古い JS のまま遊び続けない）。保存が効かない端末は無限に繰り返すので、その場でホームへ
    try {
      sessionStorage.setItem('uy-toast', why);
      if (sessionStorage.getItem('uy-toast') === why) { location.replace(PAGE); return; }
    } catch (_) {}
    goHome(why);
  }
  socket.on('connect', () => { netUp(); resync(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') resync(true); });
  window.addEventListener('focus', () => resync(true));
  window.addEventListener('online', () => resync(true));
  setInterval(() => { if (document.visibilityState === 'visible') resync(); }, 12000);

  // ── 通信が切れたときの帯（すぐ戻る切断でちらつかないよう1.5秒たってから出す） ──
  let netDownAt = 0, netShown = false, netTimer = null;
  function netDown() {
    if (!joinedCode || superseded || netDownAt) return;
    netDownAt = Date.now();
    netTimer = setTimeout(() => {
      if (!netDownAt || superseded) return;
      netShown = true;
      $('net-bar').classList.remove('hide');
    }, 1500);
  }
  function netUp() {
    clearTimeout(netTimer);
    const was = netShown;
    netDownAt = 0; netShown = false;
    $('net-bar').classList.add('hide');
    if (was) toast('つながりました！');
  }
  socket.on('disconnect', (reason) => {
    // サーバーから切られた＝別のタブ・端末が同じ席で入ってきた（タブの複製など）。
    // 黙って奪い返すと2画面が数秒おきに席を取り合うので、待機画面を出して手で選んでもらう
    if (reason === 'io server disconnect' && joinedCode) {
      superseded = true;
      netUp();
      $('takeover').classList.remove('hide');
      return;
    }
    netDown();
  });
  socket.on('connect_error', () => netDown());
  $('btn-retake').addEventListener('click', () => {
    superseded = false;
    $('takeover').classList.add('hide');
    socket.connect();                            // connect → resume で席を取り返す
  });
  $('btn-takeover-home').addEventListener('click', () => {
    superseded = false;
    $('takeover').classList.add('hide');
    goHome();
    socket.connect();
  });

  // ★サーバーが新しい版になっていたら読み込み直す（同じ版には1回だけ・読み込み直しのループ防止）
  socket.on('hello', (h) => {
    const build = h && h.build;
    if (!build || !MY_BUILD || MY_BUILD === '__BUILD__' || build === MY_BUILD) return;
    try {
      if (sessionStorage.getItem('uy-reloaded-for') === build) return;
      sessionStorage.setItem('uy-reloaded-for', build);
    } catch (_) { return; }
    location.reload();
  });
  // ★サーバーが再起動する直前の予告（デプロイなど）
  socket.on('server:restart', () => {
    try { sessionStorage.setItem('uy-restarted', '1'); } catch (_) {}
    toast('サーバーを更新中。部屋は作り直しになります', 6000);
  });

  // 見た目の確認用: ?netbar=1 で帯、?takeover=1 で待機画面を出す
  if (params.get('netbar') === '1') $('net-bar').classList.remove('hide');
  if (params.get('takeover') === '1') $('takeover').classList.remove('hide');
  try {
    const t = sessionStorage.getItem('uy-toast');
    if (t) { sessionStorage.removeItem('uy-toast'); setTimeout(() => toast(t, 5000), 300); }
  } catch (_) {}
})();
