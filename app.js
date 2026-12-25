(() => {
  'use strict';

  const API = 'https://osu.direct/api';
  const PAGE_SIZE = 50;
  const DOWNLOAD_INTERVAL = 5_000; // ダウンロード開始の最短間隔。規約で連打が禁止されているため短くしすぎない
  const SEARCH_INTERVAL = 1_000;
  const MAX_OSZ_BYTES = 150 * 1024 * 1024;
  const MAX_FAILURES = 5;          // 連続でこの回数失敗したら止める
  const CACHE_SIZE = 4;            // 前後に移動したとき再ダウンロードしないよう、直近の曲を残す数
  const SOURCES = {
    ranked: { status: '1', sort: 'ranked_date:desc' },
    loved: { status: '4', sort: 'ranked_date:desc' },
    leaderboard: { status: '1,2,4', sort: 'ranked_date:desc' }, // osu!公式と同じく Ranked・Approved・Loved
    all: { sort: 'submitted_date:desc' },
  };
  const ICONS = {
    play: 'M7 4.5v15l12.5-7.5z',
    pause: 'M6.5 5H10v14H6.5zM14 5h3.5v14H14z',
    minimize: 'M6 15l6-6 6 6',
    expand: 'M6 9l6 6 6-6',
  };

  const $ = (id) => document.getElementById(id);
  const audio = $('audio');
  const seek = $('seek');

  // ---- 小道具 ----

  class SkipError extends Error {}  // この曲だけ諦める
  class StopError extends Error {}  // 自動では進めない

  const sleep = (ms, signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });

  function spacer(interval) {
    let nextAt = 0;
    return async (signal) => {
      const wait = nextAt - Date.now();
      if (wait > 0) await sleep(wait, signal);
      nextAt = Date.now() + interval;
    };
  }
  const spaceDownload = spacer(DOWNLOAD_INTERVAL);
  const spaceSearch = spacer(SEARCH_INTERVAL);

  const formatTime = (sec) => {
    const s = Math.max(0, Math.floor(sec || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };

  // 設定はcookieに保存する。ファイルを直接開いたとき (file:) はcookieが使えないため、localStorageで代用する
  const STORE_KEY = 'osu-latest-radio';
  const store = {
    load() {
      try {
        const text = location.protocol === 'file:'
          ? localStorage.getItem(STORE_KEY)
          : decodeURIComponent(document.cookie.match(new RegExp(`(?:^|; )${STORE_KEY}=([^;]*)`))?.[1] ?? '');
        return JSON.parse(text) ?? {};
      } catch {
        return {};
      }
    },
    save(value) {
      const text = JSON.stringify(value);
      try {
        if (location.protocol === 'file:') localStorage.setItem(STORE_KEY, text);
        else {
          const path = location.pathname.replace(/[^/]*$/, '');
          const secure = location.protocol === 'https:' ? '; Secure' : '';
          document.cookie = `${STORE_KEY}=${encodeURIComponent(text)}; Path=${path}; Max-Age=31536000; SameSite=Lax${secure}`;
        }
      } catch { /* 保存できなくても再生には影響しない */ }
    },
  };

  // ---- osu.direct との通信 ----

  // 429のとき、ダウンロード枠を使い切っていれば枠が戻る時刻まで待つ
  async function waitAfterLimit(attempt, signal) {
    let ms = Math.min(300_000, 15_000 * 2 ** attempt);
    try {
      const { hourly, daily } = await (await fetch(`${API}/d/budget`, { signal })).json();
      if (daily.remainingBytes <= 0) ms = daily.resetAt - Date.now();
      else if (hourly.remaining <= 0) ms = hourly.resetAt - Date.now();
    } catch {
      signal.throwIfAborted();
    }
    ms = Math.max(5_000, ms + 1_000);
    const at = new Date(Date.now() + ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    setStatus(`osu.direct download limit reached. Resuming automatically around ${at}.`);
    await sleep(ms, signal);
  }

  async function request(url, space, signal) {
    let limited = 0;
    let attempt = 0;
    for (;;) {
      await space(signal);
      let response = null;
      try {
        response = await fetch(url, { signal });
      } catch {
        signal.throwIfAborted();
      }
      if (response?.ok) {
        if (limited || attempt) setStatus('');
        return response;
      }
      if (response?.status === 429) {
        await waitAfterLimit(limited++, signal);
        continue;
      }
      if (response && response.status < 500) throw new SkipError(`Unavailable (${response.status})`);
      if (++attempt >= 4) {
        throw response
          ? new SkipError(`Server error (${response.status})`)
          : new StopError('Can’t reach osu.direct. Check your network connection.');
      }
      setStatus('osu.direct isn’t responding. Retrying shortly.');
      await sleep(2_000 * 2 ** attempt, signal);
    }
  }

  async function download(set, withVideo, signal, report) {
    report('Waiting to download');
    const response = await request(`${API}/d/${set.id}${withVideo ? '' : '?noVideo=1'}`, spaceDownload, signal);
    const total = Number(response.headers.get('content-length')) || 0;
    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      if (Math.max(total, received) > MAX_OSZ_BYTES) {
        await reader.cancel();
        // 動画つきで大きすぎるなら、動画なしで取り直す
        if (withVideo) return download(set, false, signal, report);
        throw new SkipError('File is too large');
      }
      chunks.push(value);
      report(total ? `Downloading ${Math.floor((received / total) * 100)}%` : 'Downloading');
    }
    return new Blob(chunks).arrayBuffer();
  }

  // ---- 曲の用意 ----

  const cache = new Map(); // 古い順に並ぶ
  const wantsVideo = (set) => Boolean(set.video) && $('video').checked;
  const cacheKey = (set) => `${set.id}:${wantsVideo(set)}`;

  async function loadTrack(set, signal, report) {
    const key = cacheKey(set);
    let track = cache.get(key);
    if (!track) {
      const withVideo = wantsVideo(set);
      const buffer = await download(set, withVideo, signal, report);
      track = { set, ...await Osz.extractTrack(buffer, { withVideo }) };
      signal.throwIfAborted();
      makeThumbnail(track.cover).then((url) => { if (url) rowFor(set).querySelector('.row-image').src = url; });
    }
    cache.delete(key);
    cache.set(key, track);
    if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value);
    report('Ready');
    return track;
  }

  // リスト用の小さな画像。元の画像を持ち続けないように縮小しておく
  async function makeThumbnail(cover) {
    if (!cover) return '';
    try {
      const image = await createImageBitmap(cover);
      const canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = 144;
      const scale = Math.max(canvas.width / image.width, canvas.height / image.height);
      const width = image.width * scale;
      const height = image.height * scale;
      canvas.getContext('2d').drawImage(image, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
      image.close();
      return canvas.toDataURL('image/jpeg', 0.8);
    } catch {
      return '';
    }
  }

  // ---- 譜面リスト ----
  // 新しい順の一列のリスト。「次」は古い方へ、「前」は新しい方へ進む。

  const songKey = (set) => `${set.artist}\n${set.title}`.toLowerCase();
  const played = new Set(); // このページで再生した譜面のID

  class BeatmapList {
    constructor(settings) {
      this.settings = settings;
      this.sets = [];
      this.ids = new Set();
      this.songs = new Set();
      this.offset = 0;
      this.ended = false;
      this.position = null; // 最後に再生した譜面
      this.furthest = null; // これまでに進んだ一番古い譜面
      this.listed = new Set(); // 再生前だが、次の曲として画面に出した譜面のID
    }

    async fetchPage(offset, signal) {
      const { source, mode, featured } = this.settings;
      const params = new URLSearchParams({ amount: PAGE_SIZE, offset, ...SOURCES[source] });
      if (mode) params.set('mode', mode);
      if (featured) params.set('q', '[track_id IS NOT NULL]');
      const response = await request(`${API}/v2/search?${params}`, spaceSearch, signal);
      return response.json();
    }

    // 初めて見るものだけ残す。同じ曲の別譜面も除く
    accept(sets) {
      return sets.filter((set) => {
        if (set.availability?.download_disabled || this.ids.has(set.id) || this.songs.has(songKey(set))) return false;
        this.ids.add(set.id);
        this.songs.add(songKey(set));
        return true;
      });
    }

    async loadOlder(signal) {
      const page = await this.fetchPage(this.offset, signal);
      this.offset += page.length;
      this.ended = page.length === 0;
      this.sets.push(...this.accept(page));
    }

    async loadNewer(signal) {
      const fresh = this.accept(await this.fetchPage(0, signal));
      this.offset += fresh.length;
      this.sets.unshift(...fresh);
    }

    find(set) { return set && this.sets.find(({ id }) => id === set.id); }

    visit(set) {
      const found = this.find(set);
      if (!found) return; // 条件を変える前に用意していた曲なら、位置を動かさない
      this.position = found;
      if (this.sets.indexOf(found) > this.sets.indexOf(this.furthest)) this.furthest = found;
    }

    // 1つ古い譜面。戻ってきた範囲では隣へ、まだ進んでいない範囲では再生済みを飛ばす
    async after(set, signal) {
      let anchor = set;
      for (;;) {
        const index = this.sets.indexOf(anchor) + 1;
        const next = this.sets[index];
        if (next) {
          if (index <= this.sets.indexOf(this.furthest) || !played.has(next.id)) return next;
          anchor = next;
        } else if (this.ended) {
          return null;
        } else {
          await this.loadOlder(signal);
        }
      }
    }

    // 1つ新しい譜面。先頭まで来ていたら最新のリストを読み直し、増えていなければ null
    async before(set, signal) {
      if (this.sets.indexOf(set) <= 0) await this.loadNewer(signal);
      return this.sets[this.sets.indexOf(set) - 1] ?? null;
    }

    // 最後まで流したので、最新のリストに戻る
    async restart(signal) {
      await this.loadNewer(signal);
      this.position = null;
      this.furthest = this.sets.at(-1) ?? null;
    }
  }

  async function findNext(list, signal) {
    let anchor = list.position;
    for (let failures = 0; failures < MAX_FAILURES;) {
      let set = await list.after(anchor, signal);
      if (!set) {
        await list.restart(signal);
        set = list.sets[0];
        if (!set) throw new StopError('No songs match these filters. Try changing them.');
      }
      upNext = set.id;
      const isNew = !played.has(set.id) && !list.listed.has(set.id);
      list.listed.add(set.id);
      renderQueue();
      if (isNew) revealCurrent();
      try {
        return await loadTrack(set, signal, (state) => setNext(set, state));
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof StopError) throw error;
        console.warn('Skipped:', set.id, error);
        list.listed.delete(set.id);
        failures++;
        anchor = set;
      }
    }
    throw new StopError(`${MAX_FAILURES} songs in a row couldn’t be loaded. Wait a while, then try again.`);
  }

  // ---- 曲の移動 ----

  let list = null;
  let ahead = null;      // 先読み中の次の曲 { promise, controller }
  let navigation = null; // 利用者か自動送りによる移動 { kind, controller }
  let current = null;
  let upNext = null;     // 先読みしている譜面のID
  let playFailures = 0;
  let audioUrl = '';

  function prefetch() {
    ahead?.controller.abort();
    const controller = new AbortController();
    const promise = findNext(list, controller.signal);
    ahead = { promise, controller, failed: false };
    const own = ahead;
    promise.catch(() => { own.failed = true; }); // エラーは移動するときに受け取る
  }

  // work は再生する曲を返す。null なら今の曲に留まる
  async function navigate(kind, work) {
    if (navigation?.kind === kind) return;
    navigation?.controller.abort();
    const own = { kind, controller: new AbortController() };
    navigation = own;
    renderControls();
    let track = null;
    let failed = false;
    try {
      track = await work(own.controller.signal);
    } catch (error) {
      if (navigation !== own) return;
      failed = true;
      if (!(error instanceof StopError)) console.error(error);
      const canRetry = kind === 'next';
      setStatus(error instanceof StopError ? error.message : 'That song couldn’t be loaded.', canRetry);
    }
    if (navigation !== own) return;
    navigation = null;
    if (track) {
      play(track);
    } else if (kind !== 'next') {
      if (ahead.failed || ahead.controller.signal.aborted) prefetch();
      if (audio.ended) goNext(); // 待っている間に曲が終わっていた
      if (failed) clearStatusLater();
    }
    renderControls();
  }

  function goNext() {
    return navigate('next', async () => {
      if (!ahead || ahead.failed || ahead.controller.signal.aborted) prefetch();
      return ahead.promise;
    });
  }

  function goPrevious() {
    return navigate('previous', async (signal) => {
      // 条件を変えた直後で今の曲がリストにないなら、まずリスト上の位置へ戻る
      let set = list.find(current.set) ? await list.before(list.position, signal) : list.position;
      for (let failures = 0; set && failures < MAX_FAILURES; failures++) {
        try {
          return await loadNow(set, signal);
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof StopError) throw error;
          console.warn('Skipped:', set.id, error);
          set = await list.before(set, signal);
        }
      }
      setStatus('You’re at the newest song. No newer beatmaps yet.');
      clearStatusLater();
      return null;
    });
  }

  // リストで選んだ曲へ。先読み中の曲なら、その読み込みをそのまま使う
  function goTo(set) {
    if (set.id === upNext && !ahead.failed && !ahead.controller.signal.aborted) return goNext();
    return navigate(set.id, (signal) => loadNow(set, signal));
  }

  // すぐ聴きたい曲を優先するため、先読みを止めてから読み込む
  function loadNow(set, signal) {
    if (!cache.has(cacheKey(set))) ahead?.controller.abort();
    setStatus('');
    return loadTrack(set, signal, (state) => setNext(set, state, 'Loading'));
  }

  function play(track) {
    current = track;
    played.add(track.set.id);
    list.visit(track.set);

    URL.revokeObjectURL(audioUrl);
    audioUrl = URL.createObjectURL(track.audio);
    const coverUrl = track.cover && URL.createObjectURL(track.cover);
    sizeChoice = null;
    showScene(track, coverUrl);
    setStatus('');
    audio.src = audioUrl;
    audio.play().catch((error) => {
      if (error.name === 'NotAllowedError') setStatus('Your browser blocked autoplay. Press play to continue.');
    });
    renderTrack(track.set, coverUrl);
    prefetch();
    renderQueue();
    revealCurrent();
  }

  function start() {
    list ??= new BeatmapList(readSettings());
    setStatus('Looking for the newest beatmaps.');
    goNext();
  }

  function changeSettings() {
    saveSettings();
    if (!list) return;
    list = new BeatmapList(readSettings());
    upNext = null;
    setNext(null);
    prefetch();
    const interrupted = navigation?.kind === 'next' || navigation?.kind === 'previous';
    if (interrupted) {
      navigation.controller.abort();
      navigation = null;
    }
    if (!current || audio.ended || interrupted) {
      setStatus('Looking for the newest beatmaps.');
      goNext();
    } else {
      setStatus('New filters apply from the next song.');
      clearStatusLater();
    }
  }

  // ---- 背景 ----
  // 曲ごとに「場面」を1枚作って重ね、前の場面はフェードが終わってから片付ける

  let scene = null;

  async function showScene(track, coverUrl) {
    const previous = scene;
    const element = document.createElement('div');
    element.className = 'scene';
    scene = { element, video: null, offset: 0, urls: coverUrl ? [coverUrl] : [] };
    const own = scene;

    let image = null;
    if (coverUrl) {
      image = new Image();
      image.alt = '';
      image.src = coverUrl;
      element.append(image);
    }
    if (track.video && $('video').checked) {
      const video = document.createElement('video');
      const videoUrl = URL.createObjectURL(track.video.blob);
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.src = videoUrl;
      // 再生できない形式なら、背景画像のまま続ける
      video.addEventListener('error', () => removeVideo(own), { once: true });
      element.append(video);
      Object.assign(own, { video, offset: track.video.offset });
      own.urls.push(videoUrl);
    }
    $('backdrop').append(element);
    renderSize();

    await image?.decode().catch(() => {});
    element.getBoundingClientRect(); // 初期状態を確定させてからフェードを始める
    element.classList.add('visible');
    await sleep(1_000);
    if (previous) removeScene(previous);
  }

  function removeVideo(target) {
    if (!target?.video) return;
    target.video.pause();
    target.video.remove();
    target.video = null;
    renderSize();
  }

  function removeScene(target) {
    removeVideo(target);
    target.element.remove();
    target.urls.forEach((url) => URL.revokeObjectURL(url));
  }

  // 曲の今の位置で、動画が映っているはずか
  function videoOnScreen() {
    if (!scene?.video) return false;
    const time = audio.currentTime - scene.offset;
    // 読み込み前は長さが分からない。すぐ始まる動画なら、最初から映っているものとして扱う
    return scene.video.duration > 0 ? time >= 0 && time < scene.video.duration : scene.offset <= 0;
  }

  // 動画を曲の再生位置に合わせる。少しのずれは許し、毎回シークしてカクつくのを避ける
  function syncVideo() {
    renderSize();
    const video = scene?.video;
    if (!video || !(video.duration > 0)) return;
    const time = audio.currentTime - scene.offset;
    const onScreen = videoOnScreen();
    video.classList.toggle('visible', onScreen);
    if (onScreen && !video.seeking && Math.abs(video.currentTime - time) > 0.3) video.currentTime = time;
    if (onScreen && !audio.paused && !document.hidden) video.play().catch(() => {});
    else video.pause();
  }

  // ---- 画面 ----

  const nameOf = (set) => `${set.title} / ${set.artist}`;
  const originalOf = (set) => `${set.title_unicode || set.title} / ${set.artist_unicode || set.artist}`;
  const pageOf = (set) => `https://osu.ppy.sh/beatmapsets/${Number(set.id)}`;

  let statusTimer = 0;
  function setStatus(text, retry = false) {
    clearTimeout(statusTimer);
    $('status').textContent = text;
    $('retry').hidden = !retry;
  }
  function clearStatusLater() {
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => setStatus(''), 5_000);
  }

  function setNext(set, state = '', label = 'Up next') {
    $('next-label').textContent = set ? label : '';
    $('next-song').textContent = set ? nameOf(set) : '';
    $('next-state').textContent = state;
  }

  function setButton(id, label, icon) {
    $(id).title = label;
    $(id).setAttribute('aria-label', label);
    if (icon) $(id).querySelector('path').setAttribute('d', ICONS[icon]);
  }

  function renderControls() {
    const playing = !audio.paused && !audio.ended;
    const loading = Boolean(navigation);
    setButton('play', playing ? 'Pause' : 'Play', playing ? 'pause' : 'play');
    $('play').disabled = loading && !current;
    $('previous').disabled = !current || navigation?.kind === 'previous';
    $('skip').disabled = !current || navigation?.kind === 'next';
    $('player').classList.toggle('loading', loading);
    seek.disabled = !current;
    renderQueue();
  }

  // 動画が映っている間は自動で小さくする。ボタンで選んだ大きさは、その曲の間だけ優先する
  let sizeChoice = null;
  const isMini = () => sizeChoice ?? videoOnScreen();
  function renderSize() {
    const mini = isMini();
    if (document.body.classList.contains('mini') === mini) return;
    document.body.classList.toggle('mini', mini);
    setButton('size', mini ? 'Expand player' : 'Minimize player', mini ? 'expand' : 'minimize');
  }

  function renderTrack(set, coverUrl) {
    $('title').textContent = set.title;
    $('title').title = set.title; // 長い曲名は省略表示になるため、全文を見られるようにする
    $('artist').textContent = set.artist;
    $('original').textContent = originalOf(set) === nameOf(set) ? '' : originalOf(set);
    $('mapper').textContent = `Mapped by ${set.creator}`;
    $('page').href = pageOf(set);
    $('credit').hidden = false;
    $('cover').hidden = !coverUrl;
    if (coverUrl) $('cover').src = coverUrl;
    else $('cover').removeAttribute('src');
    document.title = `${nameOf(set)} | osu! latest radio`;

    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: set.title,
        artist: set.artist,
        album: 'osu! latest radio',
        artwork: coverUrl ? [{ src: coverUrl, type: current.cover.type }] : [],
      });
    }
  }

  // 譜面リスト: 新しい順のまま、再生した曲と次の1曲だけを出す
  const rows = new Map(); // 譜面ID → 行

  function rowFor(set) {
    let row = rows.get(set.id);
    if (row) return row;
    row = $('queue-row').content.firstElementChild.cloneNode(true);
    const part = (name) => row.querySelector(`.${name}`);
    part('row-title').textContent = set.title;
    part('row-artist').textContent = set.artist;
    part('row-mapper').textContent = `Mapped by ${set.creator}`;
    part('row-play').addEventListener('click', () => goTo(set));
    part('row-link').href = pageOf(set);
    part('row-link').setAttribute('aria-label', `Beatmap page for ${set.title}`);
    rows.set(set.id, row);
    return row;
  }

  function renderQueue() {
    const visible = list?.sets.filter(({ id }) => played.has(id) || list.listed.has(id)) ?? [];
    // 変わった行だけ動かす。全部入れ直すと、押したボタンのフォーカスが外れる
    let place = $('queue-list').firstElementChild;
    for (const set of visible) {
      const row = rowFor(set);
      if (row === place) place = place.nextElementSibling;
      else $('queue-list').insertBefore(row, place);

      const isCurrent = set.id === current?.set.id;
      const isLoading = navigation?.kind === set.id || (navigation?.kind === 'next' && set.id === upNext);
      row.classList.toggle('current', isCurrent);
      row.classList.toggle('loading', isLoading);
      row.querySelector('.row-play').setAttribute('aria-current', String(isCurrent));
      row.querySelector('.row-state').textContent = isLoading ? 'Loading' : isCurrent ? 'Now playing' : set.id === upNext ? 'Up next' : '';
    }
    while (place) {
      const next = place.nextElementSibling;
      place.remove();
      place = next;
    }
    $('queue').hidden = visible.length === 0;
  }

  // 今の曲と次の曲が見えるように、リストの中だけをスクロールする
  function revealCurrent() {
    const box = $('queue-list');
    const row = rows.get(current?.set.id);
    if (!row?.isConnected) return;
    const bottom = row.offsetTop + row.offsetHeight * 2;
    if (row.offsetTop < box.scrollTop) box.scrollTo({ top: row.offsetTop, behavior: 'smooth' });
    else if (bottom > box.scrollTop + box.clientHeight) box.scrollTo({ top: bottom - box.clientHeight, behavior: 'smooth' });
  }

  // ダイヤル: 曲の長さに合わせて目盛りを引き、kiai区間を帯で示す
  function drawDial(duration, kiai) {
    const svg = $('scale');
    svg.replaceChildren();
    if (!(duration > 0 && duration < 86_400)) return; // 長さを偽った音源で、目盛りを際限なく描かないようにする
    const add = (tag, attrs, text) => {
      const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      if (text) node.textContent = text;
      svg.append(node);
    };
    const at = (sec) => `${(sec / duration) * 100}%`;

    for (const { start: from, end } of kiai.slice(0, 1_000)) {
      const left = Math.max(0, from);
      const right = Math.min(duration, end);
      if (right > left) add('rect', { class: 'kiai', x: at(left), width: at(right - left), y: 0, height: '100%' });
    }
    const minor = duration <= 180 ? 5 : duration <= 600 ? 10 : 60;
    const major = [30, 60, 120, 300, 600, 1200].find((step) => duration / step <= 6) ?? 3600;
    for (let sec = 0; sec <= duration; sec += minor) {
      const isMajor = sec % major === 0;
      add('line', { x1: at(sec), x2: at(sec), y1: 0, y2: isMajor ? 20 : 10, class: isMajor ? 'major' : 'minor' });
      if (isMajor && sec > 0 && sec < duration * 0.96) add('text', { x: at(sec), y: 41 }, formatTime(sec));
    }
    $('kiai-note').textContent = kiai.length ? 'Highlighted: kiai (the song’s peaks)' : '';
  }

  function renderTime() {
    const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
    const ratio = duration ? audio.currentTime / duration : 0;
    seek.max = duration || 1;
    seek.value = audio.currentTime;
    seek.setAttribute('aria-valuetext', `${formatTime(audio.currentTime)} of ${formatTime(duration)}`);
    $('needle').style.left = `${ratio * 100}%`;
    $('time').textContent = duration ? `${formatTime(audio.currentTime)} / ${formatTime(duration)}` : '';
  }

  // ---- 設定 ----

  const readSettings = () => ({ source: $('source').value, mode: $('mode').value, featured: $('featured').checked });
  const saveSettings = () => store.save({ ...readSettings(), video: $('video').checked, volume: audio.volume });

  function restoreSettings() {
    const saved = store.load();
    if (Object.hasOwn(SOURCES, saved.source)) $('source').value = saved.source;
    if (['', '0', '1', '2', '3'].includes(saved.mode)) $('mode').value = saved.mode;
    $('featured').checked = saved.featured ?? true;
    $('video').checked = saved.video ?? !matchMedia('(prefers-reduced-motion: reduce)').matches;
    audio.volume = typeof saved.volume === 'number' ? Math.min(1, Math.max(0, saved.volume)) : 0.5;
    $('volume').value = audio.volume;
  }

  // ---- イベント ----

  const resume = () => audio.play().catch(() => {});

  $('play').addEventListener('click', () => {
    if (!current) start();
    else if (audio.paused) resume();
    else audio.pause();
  });
  $('skip').addEventListener('click', goNext);
  $('previous').addEventListener('click', goPrevious);
  $('size').addEventListener('click', () => { sizeChoice = !isMini(); renderSize(); });
  $('retry').addEventListener('click', () => {
    setStatus('Trying again.');
    goNext();
  });
  $('volume').addEventListener('input', () => { audio.volume = Number($('volume').value); });
  $('volume').addEventListener('change', saveSettings);
  for (const id of ['source', 'mode', 'featured']) $(id).addEventListener('change', changeSettings);
  $('video').addEventListener('change', () => {
    saveSettings();
    if (!$('video').checked) removeVideo(scene); // オンにしたときは次の曲から反映される
  });
  seek.addEventListener('input', () => { audio.currentTime = Number(seek.value); });

  audio.addEventListener('loadedmetadata', () => {
    rowFor(current.set).querySelector('.row-length').textContent = formatTime(audio.duration);
    drawDial(audio.duration, current.kiai);
    renderTime();
  });
  audio.addEventListener('timeupdate', () => { renderTime(); syncVideo(); });
  audio.addEventListener('play', () => { renderControls(); syncVideo(); });
  audio.addEventListener('pause', () => { renderControls(); syncVideo(); });
  document.addEventListener('visibilitychange', syncVideo);
  audio.addEventListener('playing', () => { playFailures = 0; });
  audio.addEventListener('ended', () => { if (!navigation) goNext(); });
  audio.addEventListener('error', () => {
    if (++playFailures >= MAX_FAILURES) setStatus('Several songs in a row can’t be played in this browser.', true);
    else if (!navigation) goNext();
  });

  if ('mediaSession' in navigator) {
    navigator.mediaSession.setActionHandler('play', resume);
    navigator.mediaSession.setActionHandler('pause', () => audio.pause());
    navigator.mediaSession.setActionHandler('nexttrack', () => { if (current) goNext(); });
    navigator.mediaSession.setActionHandler('previoustrack', () => { if (current) goPrevious(); });
  }

  restoreSettings();
  drawDial(180, []); // 再生前も目盛りを見せておく
  renderControls();
})();
