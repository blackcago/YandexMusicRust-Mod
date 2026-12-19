(function () {
  if (window !== window.top) return;

  const runtime = __YM_RUNTIME_INFO__;
  const listeners = new Map();
  let reqCounter = 1;
  const pending = new Map();

  function send(channel, payload) {
    try {
      window.ipc.postMessage(JSON.stringify({ type: 'send', channel, payload }));
    } catch (e) {
      console.error('[YM-Rust] IPC send failed:', channel, e);
    }
  }

  function invoke(channel, payload) {
    return new Promise((resolve) => {
      const id = reqCounter++;
      pending.set(id, resolve);
      try {
        window.ipc.postMessage(JSON.stringify({ type: 'invoke', id, channel, payload }));
      } catch (e) {
        pending.delete(id);
        resolve(undefined);
      }
    });
  }

  function subscribe(channel, listener) {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel).add(listener);
    return () => {
      const set = listeners.get(channel);
      if (set) set.delete(listener);
    };
  }

  window.__ymDispatch = function (channel, payload) {
    const set = listeners.get(channel);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(payload);
      } catch (e) {
        console.error('[YM-Rust] Listener error:', channel, e);
      }
    }
  };

  window.__ymResolve = function (id, result) {
    const resolve = pending.get(id);
    if (resolve) {
      pending.delete(id);
      resolve(result);
    }
  };

  // --- Track & Playback state tracking ---
  const trackState = {
    trackId: null,
    title: '',
    artist: '',
    coverUrl: '',
    position: 0,
    duration: 0,
    isPlaying: false,
    posUpdatedAt: Date.now(),
  };

  const bridge = {
    runtime,
    window: {
      minimize: () => send('desktop:window:minimize'),
      maximize: () => send('desktop:window:maximize'),
      close: () => send('desktop:window:close'),
    },
    app: {
      ready: (language) => send('desktop:application:ready', language),
      setTheme: (theme) => send('desktop:application:theme', theme),
      installUpdate: () => send('desktop:application:install-update'),
      onUpdateAvailable: (l) => subscribe('desktop:application:update-available', l),
      onRefreshData: (l) => subscribe('desktop:application:refresh-data', l),
      onFirstLaunch: (l) => subscribe('desktop:application:first-launch', l),
      onProbabilityBucket: (l) => subscribe('desktop:application:probability-bucket', l),
      onLoadReleaseNotes: (l) => subscribe('desktop:application:load-release-notes', l),
    },
    authorization: {
      getPassportLogin: () => invoke('desktop:authorization:get-passport-login'),
      getYandexUid: () => invoke('desktop:authorization:get-yandex-uid'),
      reportDiagnostic: (payload) => send('desktop:authorization:diagnostic', payload),
    },
    player: {
      reportState: (state) => {
        if (state && typeof state.isPlaying === 'boolean') {
          if (trackState.isPlaying !== state.isPlaying) {
            // Freeze current extrapolated position on pause
            if (!state.isPlaying && trackState.duration > 0) {
              const dt = (Date.now() - trackState.posUpdatedAt) / 1000;
              trackState.position = Math.min(trackState.duration, trackState.position + dt);
            }
            trackState.posUpdatedAt = Date.now();
            trackState.isPlaying = state.isPlaying;
            scheduleDiscordSync(true);
          }
        }
        send('desktop:player:state', state);
      },
      onAction: (l) => subscribe('desktop:player:action', l),
    },
    navigation: {
      onOpenDeeplink: (l) => subscribe('desktop:navigation:open-deeplink', l),
    },
    offline: {
      setSyncConfig: (config) => send('desktop:offline:sync-config', config),
      notifyTracksAvailabilityUpdated: () => send('desktop:offline:tracks-availability-updated'),
      notifyRepositoryMetaUpdated: () => send('desktop:offline:repository-meta-updated'),
      onRefreshTracksAvailability: (l) => subscribe('desktop:offline:refresh-tracks-availability', l),
      onRefreshRepositoryMeta: (l) => subscribe('desktop:offline:refresh-repository-meta', l),
    },
    files: {
      savePng: (defaultPath, buffer) => send('desktop:files:save-png', { defaultPath, buffer }),
    },
  };

  Object.defineProperty(window, 'musicDesktop', {
    value: bridge,
    writable: false,
    configurable: false,
  });

  Object.defineProperty(window, 'musicDesktopCommon', {
    value: {
      window: {
        close: () => send('desktop:common:window:close'),
      },
    },
    writable: false,
    configurable: false,
  });

  // --- Frameless window dragging ---
  function isInteractiveTarget(el) {
    if (!el || !el.closest) return false;
    return !!el.closest(
      'button, a, input, textarea, select, label, [role="button"], [role="link"], [contenteditable="true"], #ym-mod-drawer, #ym-banner-bar'
    );
  }

  function isInDragRegion(e) {
    if (isInteractiveTarget(e.target)) return false;
    if (e.clientY <= 40) return true;
    let node = e.target;
    while (node && node !== document.body) {
      try {
        const style = window.getComputedStyle(node);
        const region = style.getPropertyValue('-webkit-app-region') || style.webkitAppRegion;
        if (region === 'no-drag') return false;
        if (region === 'drag') return true;
      } catch (_) {}
      node = node.parentElement;
    }
    return false;
  }

  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.detail > 1) return;
    if (isInDragRegion(e)) send('desktop:window:drag');
  });

  document.addEventListener('dblclick', (e) => {
    if (e.button !== 0) return;
    if (isInDragRegion(e)) send('desktop:window:maximize');
  });

  // --- Intercept fetch to know current playing trackId ---
  const origFetch = window.fetch ? window.fetch.bind(window) : null;
  if (origFetch) {
    window.fetch = function (input, init) {
      try {
        const urlStr = typeof input === 'string' ? input : input && input.url ? input.url : '';
        if (urlStr.includes('get-file-info')) {
          const u = new URL(urlStr, window.location.origin);
          const tid = u.searchParams.get('trackId');
          if (tid) trackState.trackId = tid.split(':')[0];
        } else {
          const m = urlStr.match(/\/tracks\/(\d+)(?:\/download-info)?/);
          if (m && urlStr.includes('download-info')) trackState.trackId = m[1];
        }
      } catch (_) {}
      return origFetch(input, init);
    };
  }

  // --- Hook MediaSession for accurate title, artist, cover, position, duration ---
  if (navigator.mediaSession) {
    const origSetPos = navigator.mediaSession.setPositionState
      ? navigator.mediaSession.setPositionState.bind(navigator.mediaSession)
      : null;
    if (origSetPos) {
      navigator.mediaSession.setPositionState = function (state) {
        if (state && typeof state.duration === 'number' && isFinite(state.duration)) {
          trackState.duration = state.duration;
          trackState.position = typeof state.position === 'number' ? state.position : 0;
          trackState.posUpdatedAt = Date.now();
          scheduleDiscordSync(true);
        }
        return origSetPos(state);
      };
    }
    try {
      const desc = Object.getOwnPropertyDescriptor(MediaSession.prototype, 'metadata');
      if (desc && desc.set && desc.get) {
        Object.defineProperty(navigator.mediaSession, 'metadata', {
          configurable: true,
          get() { return desc.get.call(this); },
          set(val) {
            desc.set.call(this, val);
            scheduleDiscordSync(true);
          },
        });
      }
    } catch (_) {}
  }

  function readMediaSessionMetadata() {
    try {
      const ms = navigator.mediaSession;
      if (ms && ms.metadata) {
        const m = ms.metadata;
        if (m.title) trackState.title = m.title;
        if (m.artist) trackState.artist = m.artist;
        if (Array.isArray(m.artwork) && m.artwork.length > 0) {
          const best = m.artwork[m.artwork.length - 1];
          if (best && best.src) {
            trackState.coverUrl = best.src.replace(/\/\d+x\d+$/, '/400x400');
          }
        }
        if (ms.playbackState === 'playing') trackState.isPlaying = true;
        else if (ms.playbackState === 'paused') trackState.isPlaying = false;
      }
    } catch (_) {}
  }

  // --- Mods Config ---
  const MODS_STORAGE_KEY = 'ym_rust_mods_v2';
  const BANNER_API = 'http://localhost:3456';

  function loadModsConfig() {
    const defaults = {
      showPodcasts: true,
      ynison: true,
      shortcuts: true,
      downloadScope: 'current',
      downloadQuality: 'max',
      downloadDir: '',
      snowEnabled: false,
      snowCount: 65,
      snowSpeed: 1.0,
      discordEnabled: true,
      discordShowPaused: false,
      discordShowTimestamps: true,
      hidePromo: false,
      customCss: '',
    };
    try {
      const raw = window.localStorage.getItem(MODS_STORAGE_KEY);
      if (raw) return { ...defaults, ...JSON.parse(raw) };
    } catch (_) {}
    return defaults;
  }

  // Track only the native Ynison connection, never its credentials or queue.
  const ynisonConfig = loadModsConfig();
  let ynisonStatus = 'Клиент ещё не подключался к Ynison';
  let ynisonHub;
  function showYnison(message = ynisonStatus) {
    ynisonStatus = message;
    const label = document.getElementById('ym-ynison-status');
    if (!label) return;
    const cfg = loadModsConfig();
    const changed = cfg.ynison !== ynisonConfig.ynison ||
      !!cfg.ynisonPlayer !== !!ynisonConfig.ynisonPlayer;
    label.textContent = changed ? 'Переподключитесь для применения настроек' :
      !cfg.ynison ? 'Синхронизация выключена' : message;
    document.getElementById('ym-pref-ynisonPlayer').disabled = !cfg.ynison;
  }

  function playerHandshake(data) {
    if (typeof data !== 'string' || !/update_full_state|connect_command/.test(data)) return data;
    let message;
    try { message = JSON.parse(data); } catch { return data; }
    const device = message?.update_full_state?.device || message?.connect_command?.device_snapshot;
    if (device?.capabilities?.can_be_player !== true) return data;
    const spectator = device.connection_type === 'SPECTATOR' || device.is_shadow === true;
    if (spectator && ynisonConfig.ynisonPlayer) {
      // Request the normal player role only for our own outgoing registration.
      if (device.connection_type === 'SPECTATOR') device.connection_type = 'STANDARD';
      if (device.is_shadow === true) device.is_shadow = false;
      showYnison('Запрошен режим плеера');
      return JSON.stringify(message);
    }
    if (spectator) showYnison('Режим наблюдателя. Попробуйте режим плеера.');
    return data;
  }

  if (location.hostname === 'music-application.localhost') {
    const NativeSocket = window.WebSocket;
    window.WebSocket = class extends NativeSocket {
      constructor(url, ...args) {
        const {hostname, pathname} = new URL(url, location.href);
        const ynison = /(^|\.)ynison\.music\.yandex\.(ru|com|kz|by)$/.test(hostname);
        if (ynison && !ynisonConfig.ynison) {
          throw new DOMException('Ynison отключён в мод-панели', 'SecurityError');
        }
        super(url, ...args);
        if (!ynison) return;
        const redirect = pathname.includes('GetRedirectToYnison');
        if (!redirect) ynisonHub = this;
        showYnison('Подключение к Ynison…');
        this.addEventListener('error', () => {
          if (!ynisonHub || this === ynisonHub) showYnison('Ошибка подключения к Ynison');
        });
        if (redirect) return;
        this.addEventListener('open', () => {
          if (this === ynisonHub) showYnison('Соединение с сервером открыто');
        });
        this.addEventListener('message', event => {
          if (this !== ynisonHub || typeof event.data !== 'string') return;
          let packet;
          try { packet = JSON.parse(event.data); } catch { return; }
          const devices = packet?.devices || packet?.full_state?.devices;
          if (!Array.isArray(devices)) return;
          const mobile = devices.some(d => /^(ANDROID|IOS|IPHONE|IPAD)$/.test(d?.info?.type));
          showYnison(mobile ? 'Мобильное устройство в списке Ynison' :
            'Устройств в списке Ynison — ' + devices.length + '. Телефон не обнаружен.');
        });
        this.addEventListener('close', event => {
          if (this !== ynisonHub) return;
          ynisonHub = null;
          showYnison('Соединение закрыто · код ' + event.code);
        });
      }
      send(data) {
        return super.send(this === ynisonHub ? playerHandshake(data) : data);
      }
    };
  }

  function saveModsConfig(cfg) {
    try {
      window.localStorage.setItem(MODS_STORAGE_KEY, JSON.stringify(cfg));
    } catch (_) {}
    applyMods(cfg);
  }

  function applyMods(cfg) {
    let styleEl = document.getElementById('ym-rust-mods-style');
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'ym-rust-mods-style';
      document.head.appendChild(styleEl);
    }
    const rules = [];
    if (!cfg.showPodcasts) rules.push('[class*="NavbarDesktop_root"] :is(a[href^="/non-music"],li:has(a[href^="/non-music"])) {display:none!important}');
    if (cfg.staticWave) rules.push('[class*="VibeBlock_vibeAnimation"],[class*="VibePage_vibeAnimation"],[class*="VibeAnimation_root"] {visibility:hidden!important}');
    if (cfg.dimWave) rules.push('[class*="VibeAnimation_root"] {filter:saturate(.4) brightness(.65)!important}');
    if (cfg.hideWaveSettings) rules.push('[class*="VibeBlock_settingsButton"] {display:none!important}');
    const cover = '[class*="PlayerBarDesktopWithBackgroundProgressBar_cover"]';
    if (cfg.roundArt) rules.push(cover + ', '+cover+' img {border-radius:50%!important;overflow:hidden}');
    if (cfg.hideArt) rules.push(cover + ' {display:none!important}');
    if (cfg.hideArtists) rules.push('[class*="PlayerBarDesktopWithBackgroundProgressBar_artists"] {display:none!important}');
    if (cfg.hidePromo) {
      rules.push(
        '[class*="Paywall"], [class*="PlusBadge"], [class*="PromoBanner"], [class*="DonationBanner"] { display: none !important; }'
      );
    }
    if (cfg.customCss && cfg.customCss.trim()) {
      rules.push(cfg.customCss);
    }
    styleEl.textContent = rules.join('\n');
    updateSnowEffect(cfg);
  }

  // --- Discord RPC Sync ---
  let discordConnected = false;
  let discordSyncTimer = null;
  let lastMetaSig = '';

  subscribe('desktop:discord:status', (st) => {
    discordConnected = !!(st && st.connected);
    updateDiscordStatusUi();
  });

  function updateDiscordStatusUi() {
    const cfg = loadModsConfig();
    const pill = document.getElementById('ym-mod-status-pill');
    const detail = document.getElementById('ym-discord-status-text');
    let text = 'Выкл';
    let color = 'rgba(255,255,255,0.45)';
    if (cfg.discordEnabled) {
      if (discordConnected) {
        text = 'Discord онлайн';
        color = '#4ade80';
      } else {
        text = 'Discord офлайн';
        color = '#fbbf24';
      }
    }
    if (pill) {
      pill.textContent = text;
      pill.style.color = color;
    }
    if (detail) {
      detail.textContent = cfg.discordEnabled
        ? discordConnected
          ? 'Подключено к Discord'
          : 'Discord не запущен или не отвечает'
        : 'Интеграция отключена';
      detail.style.color = color;
    }
  }

  function pushDiscordState() {
    const cfg = loadModsConfig();
    readMediaSessionMetadata();
    let pos = trackState.position;
    if (trackState.isPlaying && trackState.duration > 0) {
      const dt = (Date.now() - trackState.posUpdatedAt) / 1000;
      pos = Math.min(trackState.duration, pos + Math.max(0, dt));
    }
    lastMetaSig = `${trackState.title}|${trackState.artist}|${trackState.coverUrl}|${trackState.isPlaying}|${Math.round(trackState.duration)}`;
    send('desktop:discord:update', {
      enabled: !!cfg.discordEnabled,
      title: trackState.title,
      artist: trackState.artist,
      coverUrl: trackState.coverUrl || null,
      position: pos,
      duration: trackState.duration,
      isPlaying: trackState.isPlaying,
      showWhenPaused: !!cfg.discordShowPaused,
      showTimestamps: !!cfg.discordShowTimestamps,
    });
  }

  function scheduleDiscordSync(immediate) {
    if (immediate) {
      if (discordSyncTimer) clearTimeout(discordSyncTimer);
      discordSyncTimer = setTimeout(pushDiscordState, 35);
    }
  }

  // --- Falling Snow Canvas Effect ---
  let snowRaf = null;
  let snowFlakes = [];

  function updateSnowEffect(cfg) {
    let canvas = document.getElementById('ym-snow-canvas');
    if (!cfg.snowEnabled) {
      if (snowRaf) {
        cancelAnimationFrame(snowRaf);
        snowRaf = null;
      }
      if (canvas) canvas.remove();
      return;
    }
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.id = 'ym-snow-canvas';
      canvas.style.cssText =
        'position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:999990;';
      document.body.appendChild(canvas);
    }
    const ctx = canvas.getContext('2d');
    const resize = () => {
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
    };
    resize();

    const targetCount = Math.max(15, Math.min(180, Number(cfg.snowCount) || 65));
    if (snowFlakes.length !== targetCount) {
      snowFlakes = Array.from({ length: targetCount }, () => ({
        x: Math.random() * window.innerWidth,
        y: Math.random() * window.innerHeight,
        r: 1.2 + Math.random() * 2.6,
        vy: 0.4 + Math.random() * 1.1,
        vx: (Math.random() - 0.5) * 0.5,
        alpha: 0.25 + Math.random() * 0.55,
      }));
    }

    if (snowRaf) cancelAnimationFrame(snowRaf);
    const speedMul = Math.max(0.3, Math.min(3.0, Number(cfg.snowSpeed) || 1.0));

    function frame() {
      if (!document.getElementById('ym-snow-canvas')) return;
      if (canvas.width !== window.innerWidth || canvas.height !== window.innerHeight) resize();
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (const f of snowFlakes) {
        f.y += f.vy * speedMul;
        f.x += f.vx * speedMul + Math.sin(f.y * 0.015) * 0.25;
        if (f.y > canvas.height + 5) {
          f.y = -5;
          f.x = Math.random() * canvas.width;
        }
        if (f.x < -5) f.x = canvas.width + 5;
        if (f.x > canvas.width + 5) f.x = -5;
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(255,255,255,${f.alpha})`;
        ctx.fill();
      }
      snowRaf = requestAnimationFrame(frame);
    }
    snowRaf = requestAnimationFrame(frame);
  }

  // --- Minimal MD5 for Yandex Music download-info signing ---
  function md5(str) {
    function cmn(q, a, b, x, s, t) {
      a = (a + q + x + t) | 0;
      return (((a << s) | (a >>> (32 - s))) + b) | 0;
    }
    function ff(a, b, c, d, x, s, t) { return cmn((b & c) | (~b & d), a, b, x, s, t); }
    function gg(a, b, c, d, x, s, t) { return cmn((b & d) | (c & ~d), a, b, x, s, t); }
    function hh(a, b, c, d, x, s, t) { return cmn(b ^ c ^ d, a, b, x, s, t); }
    function ii(a, b, c, d, x, s, t) { return cmn(c ^ (b | ~d), a, b, x, s, t); }
    const bytes = new TextEncoder().encode(str);
    const n = bytes.length;
    const words = [];
    for (let i = 0; i < n; i++) words[i >> 2] |= bytes[i] << ((i % 4) * 8);
    words[n >> 2] |= 0x80 << ((n % 4) * 8);
    const len = (((n + 8) >> 6) + 1) * 16;
    while (words.length < len) words.push(0);
    words[len - 2] = (n * 8) & 0xffffffff;
    words[len - 1] = Math.floor((n * 8) / 0x100000000);
    let a = 1732584193, b = -271733879, c = -1732584194, d = 271733878;
    for (let i = 0; i < words.length; i += 16) {
      const oa = a, ob = b, oc = c, od = d;
      const w = words;
      a = ff(a, b, c, d, w[i+0]|0, 7, -680876936); d = ff(d, a, b, c, w[i+1]|0, 12, -389564586);
      c = ff(c, d, a, b, w[i+2]|0, 17, 606105819); b = ff(b, c, d, a, w[i+3]|0, 22, -1044525330);
      a = ff(a, b, c, d, w[i+4]|0, 7, -176418897); d = ff(d, a, b, c, w[i+5]|0, 12, 1200080426);
      c = ff(c, d, a, b, w[i+6]|0, 17, -1473231341); b = ff(b, c, d, a, w[i+7]|0, 22, -45705983);
      a = ff(a, b, c, d, w[i+8]|0, 7, 1770035416); d = ff(d, a, b, c, w[i+9]|0, 12, -1958414417);
      c = ff(c, d, a, b, w[i+10]|0, 17, -42063); b = ff(b, c, d, a, w[i+11]|0, 22, -1990404162);
      a = ff(a, b, c, d, w[i+12]|0, 7, 1804603682); d = ff(d, a, b, c, w[i+13]|0, 12, -40341101);
      c = ff(c, d, a, b, w[i+14]|0, 17, -1502002290); b = ff(b, c, d, a, w[i+15]|0, 22, 1236535329);
      a = gg(a, b, c, d, w[i+1]|0, 5, -165796510); d = gg(d, a, b, c, w[i+6]|0, 9, -1069501632);
      c = gg(c, d, a, b, w[i+11]|0, 14, 643717713); b = gg(b, c, d, a, w[i+0]|0, 20, -373897302);
      a = gg(a, b, c, d, w[i+5]|0, 5, -701558691); d = gg(d, a, b, c, w[i+10]|0, 9, 38016083);
      c = gg(c, d, a, b, w[i+15]|0, 14, -660478335); b = gg(b, c, d, a, w[i+4]|0, 20, -405537848);
      a = gg(a, b, c, d, w[i+9]|0, 5, 568446438); d = gg(d, a, b, c, w[i+14]|0, 9, -1019803690);
      c = gg(c, d, a, b, w[i+3]|0, 14, -187363961); b = gg(b, c, d, a, w[i+8]|0, 20, 1163531501);
      a = gg(a, b, c, d, w[i+13]|0, 5, -1444681467); d = gg(d, a, b, c, w[i+2]|0, 9, -51403784);
      c = gg(c, d, a, b, w[i+7]|0, 14, 1735328473); b = gg(b, c, d, a, w[i+12]|0, 20, -1926607734);
      a = hh(a, b, c, d, w[i+5]|0, 4, -378558); d = hh(d, a, b, c, w[i+8]|0, 11, -2022574463);
      c = hh(c, d, a, b, w[i+11]|0, 16, 1839030562); b = hh(b, c, d, a, w[i+14]|0, 23, -35309556);
      a = hh(a, b, c, d, w[i+1]|0, 4, -1530992060); d = hh(d, a, b, c, w[i+4]|0, 11, 1272893353);
      c = hh(c, d, a, b, w[i+7]|0, 16, -155497632); b = hh(b, c, d, a, w[i+10]|0, 23, -1094730640);
      a = hh(a, b, c, d, w[i+13]|0, 4, 681279174); d = hh(d, a, b, c, w[i+0]|0, 11, -358537222);
      c = hh(c, d, a, b, w[i+3]|0, 16, -722521979); b = hh(b, c, d, a, w[i+6]|0, 23, 76029189);
      a = hh(a, b, c, d, w[i+9]|0, 4, -640364487); d = hh(d, a, b, c, w[i+12]|0, 11, -421815835);
      c = hh(c, d, a, b, w[i+15]|0, 16, 530742520); b = hh(b, c, d, a, w[i+2]|0, 23, -995338651);
      a = ii(a, b, c, d, w[i+0]|0, 6, -198630844); d = ii(d, a, b, c, w[i+7]|0, 10, 1126891415);
      c = ii(c, d, a, b, w[i+14]|0, 15, -1416354905); b = ii(b, c, d, a, w[i+5]|0, 21, -57434055);
      a = ii(a, b, c, d, w[i+12]|0, 6, 1700485571); d = ii(d, a, b, c, w[i+3]|0, 10, -1894986606);
      c = ii(c, d, a, b, w[i+10]|0, 15, -1051523); b = ii(b, c, d, a, w[i+1]|0, 21, -2054922799);
      a = ii(a, b, c, d, w[i+8]|0, 6, 1873313359); d = ii(d, a, b, c, w[i+15]|0, 10, -30611744);
      c = ii(c, d, a, b, w[i+6]|0, 15, -1560198380); b = ii(b, c, d, a, w[i+13]|0, 21, 1309151649);
      a = ii(a, b, c, d, w[i+4]|0, 6, -145523070); d = ii(d, a, b, c, w[i+11]|0, 10, -1120210379);
      c = ii(c, d, a, b, w[i+2]|0, 15, 718787259); b = ii(b, c, d, a, w[i+9]|0, 21, -343485551);
      a = (a + oa) | 0; b = (b + ob) | 0; c = (c + oc) | 0; d = (d + od) | 0;
    }
    return [a, b, c, d]
      .map((x) => {
        let s = '';
        for (let j = 0; j < 4; j++) s += ((x >> (j * 8)) & 0xff).toString(16).padStart(2, '0');
        return s;
      })
      .join('');
  }

  function getOAuthToken() {
    try {
      const raw = window.localStorage.getItem('oauth');
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && parsed.value ? parsed.value : null;
    } catch (_) {
      return null;
    }
  }

  async function ymApi(path, method = 'GET', body = null) {
    const token = getOAuthToken();
    if (!token) throw new Error('Не найден OAuth токен — войдите в аккаунт');
    const headers = {
      Authorization: `OAuth ${token}`,
      'X-Yandex-Music-Client': `YandexMusicDesktopAppWindows/${runtime.version}`,
    };
    const opts = { method, headers };
    if (body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      opts.body = body;
    }
    const resp = await origFetch(`https://api.music.yandex.net${path}`, opts);
    if (!resp.ok) throw new Error(`API HTTP ${resp.status}`);
    return resp.json();
  }

  async function resolveTrackDownloadUrl(trackId, quality) {
    const infoResp = await ymApi(`/tracks/${trackId}/download-info`);
    const list = (infoResp.result || []).filter((x) => !x.preview && x.codec === 'mp3');
    if (!list.length) throw new Error('Нет доступных ссылок для скачивания');
    list.sort((a, b) => (b.bitrateInKbps || 0) - (a.bitrateInKbps || 0));
    let chosen = list[0];
    if (quality === '192') {
      chosen = list.find((x) => x.bitrateInKbps <= 192) || list[list.length - 1];
    } else if (quality === '128') {
      chosen = list[list.length - 1];
    }
    const xmlResp = await origFetch(`${chosen.downloadInfoUrl}&format=json`);
    const data = await xmlResp.json();
    const sign = md5('XGRlBW9FXlekgbPrRHuSiA' + data.path.slice(1) + data.s);
    return {
      url: `https://${data.host}/get-mp3/${sign}/${data.ts}${data.path}`,
      ext: chosen.codec || 'mp3',
    };
  }

  async function getTracksFromCurrentPage() {
    const url = new URL(window.location.href);
    const p = url.pathname;
    const sp = url.searchParams;

    if (p.includes('/album') && sp.get('albumId')) {
      const data = await ymApi(`/albums/${sp.get('albumId')}/with-tracks`);
      const vols = data.result?.volumes || [];
      return vols.flat();
    }
    if (p.includes('/playlist')) {
      const owner = sp.get('owner');
      const kinds = sp.get('kinds');
      if (owner && kinds) {
        const data = await ymApi(`/users/${encodeURIComponent(owner)}/playlists/${kinds}`);
        return (data.result?.tracks || []).map((t) => t.track || t);
      }
      const uuid = sp.get('playlistUuid');
      if (uuid) {
        const data = await ymApi(`/playlist/${encodeURIComponent(uuid)}`);
        return (data.result?.tracks || []).map((t) => t.track || t);
      }
    }
    if (p.includes('/artist') && sp.get('artistId')) {
      const data = await ymApi(`/artists/${sp.get('artistId')}/tracks?page-size=50`);
      return data.result?.tracks || [];
    }
    return null;
  }

  // --- Left Drawer Mod Panel UI ---
  const presets = [
    ['default', 'Стандартный', 'Яндекс Музыка'],
    ['pressstart', 'Майнкрафт', 'Press Start 2P'],
    ['russoone', 'Киберпанк', 'Russo One'],
    ['comfortaa', 'Мягкий округлый', 'Comfortaa'],
    ['caveat', 'Рукописный', 'Caveat'],
    ['lora', 'Книжный', 'Lora'],
  ];
  let customFont;
  let currentFont = 'default';
  let activeFace;
  let fontRequest = 0;

  // Keep the uploaded file and selection together, outside the localStorage quota.
  function mediaStore(value, key = 'font') {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open('ym-mod-fonts', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('settings');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('settings', value ? 'readwrite' : 'readonly');
        const store = tx.objectStore('settings');
        const request = value ? store.put(value, key) : store.get(key);
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error);
        db.close();
      };
    });
  }

  function showFont(message = '') {
    const grid = document.getElementById('ym-font-grid');
    if (!grid) return;
    for (const button of grid.querySelectorAll('[data-font]')) {
      button.setAttribute('aria-pressed', String(button.dataset.font === currentFont));
    }
    const custom = grid.querySelector('[data-font="custom"]');
    custom.hidden = !customFont;
    custom.querySelector('small').textContent = customFont?.name || '';
    document.getElementById('ym-font-remove').hidden = !customFont;
    document.getElementById('ym-font-message').textContent = message;
  }

  async function chooseFont(id, file = customFont, restore = false) {
    const ticket = ++fontRequest;
    try {
      if (!presets.some(([key]) => key === id) && id !== 'custom') return;
      let face = activeFace;
      if (file !== customFont) {
        face = file ? await new FontFace('ym-custom', await file.arrayBuffer()).load() : null;
      }
      if (id === 'custom' && !face) throw Error();
      if (id !== 'default' && id !== 'custom') {
        const loaded = await document.fonts.load('16px ym-' + id, 'Музыка');
        if (!loaded.length) throw Error();
      }
      if (ticket !== fontRequest) return;
      if (!restore) await mediaStore({id, file});
      if (ticket !== fontRequest) return;
      if (activeFace) document.fonts.delete(activeFace);
      if (face) document.fonts.add(face);
      activeFace = face;
      customFont = file;
      currentFont = id;
      const style = document.getElementById('ym-font-rule');
      style.textContent = id === 'default' ? '' :
        'body *:not(#ym-mod-drawer, #ym-mod-drawer *, #ym-mod-panel-wrap *, svg, svg *, [class*="icon-font"]) {font-family:ym-' + id + ', sans-serif !important}';
      showFont();
    } catch {
      if (ticket === fontRequest) showFont('Не удалось загрузить или сохранить шрифт. Проверьте файл и свободное место.');
    }
  }

  function initFonts() {
    const css = document.createElement('style');
    css.textContent = presets.slice(1).map(([id]) =>
      `@font-face{font-family:ym-${id};src:url("/mod-fonts/${id}.ttf") format("truetype");font-display:swap;${id === 'caveat' ? 'size-adjust:120%;font-weight:400 700;' : ''}}`
    ).join('');
    const rule = document.createElement('style');
    rule.id = 'ym-font-rule';
    document.head.append(css, rule);
    mediaStore().then(saved => {
      if (saved && !fontRequest) chooseFont(saved.id, saved.file, true);
    }).catch(() => showFont('Локальное хранилище недоступно.'));
  }

  const backgrounds = [
    ['default', 'Как в Яндекс Музыке', 'linear-gradient(120deg,#f5f5f5 49%,#171719 50%)'],
    ['black', 'Чёрный', '#000'],
    ['white', 'Белый', '#fff'],
    ['aurora', 'Северное сияние', 'radial-gradient(ellipse at 15% 0%,#11534f,transparent 65%),linear-gradient(130deg,#081820,#271745)'],
    ['sunset', 'Закат', 'radial-gradient(ellipse at 90% 95%,#813f24,transparent 65%),linear-gradient(140deg,#21142e,#581a40)'],
    ['ice', 'Лёд', 'linear-gradient(135deg,#d2f3ff,#f7faff 48%,#e1ddff)'],
  ];
  let backdropId = 'default';
  let wallpaper;
  let wallpaperUrl = '';
  let backgroundRequest = 0;

  function syncBackground() {
    const layout = document.querySelector('[class*="CommonLayout_root__"]');
    if (!layout) return;
    if (backdropId === 'default' && !layout.hasAttribute('data-ym-bg')) return;
    if (!layout.hasAttribute('data-ym-bg')) {
      layout.dataset.ymOriginalTheme = [...layout.classList].filter(c =>
        c === 'ym-dark-theme' || c === 'ym-light-theme').join(' ');
    }
    const original = layout.dataset.ymOriginalTheme || '';
    const light = backdropId === 'white' || backdropId === 'ice';
    const theme = backdropId === 'default' ? original : light ? 'ym-light-theme' : 'ym-dark-theme';
    for (const name of ['ym-dark-theme', 'ym-light-theme']) {
      layout.classList.toggle(name, theme.includes(name));
    }
    if (backdropId === 'default') {
      delete layout.dataset.ymOriginalTheme;
      delete layout.dataset.ymBg;
      layout.style.removeProperty('--ym-mod-bg');
      return;
    }
    const paint = backdropId === 'custom'
      ? `linear-gradient(#080911aa,#080911aa), center / cover no-repeat url("${wallpaperUrl}")`
      : backgrounds.find(([id]) => id === backdropId)[2];
    if (layout.dataset.ymBg !== backdropId) layout.dataset.ymBg = backdropId;
    if (layout.style.getPropertyValue('--ym-mod-bg') !== paint) {
      layout.style.setProperty('--ym-mod-bg', paint);
    }
  }

  function showBackground() {
    const grid = document.getElementById('ym-bg-grid');
    if (!grid) return;
    for (const button of grid.children) {
      button.setAttribute('aria-pressed', String(button.dataset.bg === backdropId));
      if (button.dataset.bg === 'custom') {
        button.hidden = !wallpaper;
        button.firstElementChild.style.background = wallpaper ? `center / cover url("${wallpaperUrl}")` : '';
      }
    }
    document.getElementById('ym-bg-remove').hidden = !wallpaper;
  }

  async function setBackground(id, file = wallpaper, restore = false) {
    const ticket = ++backgroundRequest;
    let url = wallpaperUrl;
    try {
      if (id !== 'custom' && !backgrounds.some(([key]) => key === id)) return;
      if (id === 'custom' && !file) throw Error();
      if (file !== wallpaper) {
        url = '';
        if (file) {
          if (!['image/png','image/jpeg','image/webp'].includes(file.type) || file.size > 10485760) throw Error();
          url = URL.createObjectURL(file);
          const image = new Image();
          image.src = url;
          await image.decode();
        }
      }
      if (ticket !== backgroundRequest) return;
      if (!restore) await mediaStore({id, file}, 'background');
      if (ticket !== backgroundRequest) return;
      if (wallpaperUrl && url !== wallpaperUrl) URL.revokeObjectURL(wallpaperUrl);
      wallpaper = file;
      wallpaperUrl = url;
      backdropId = id;
      syncBackground();
      showBackground();
      const error = document.getElementById('ym-bg-error');
      if (error) error.textContent = '';
    } catch {
      const error = document.getElementById('ym-bg-error');
      if (error && ticket === backgroundRequest) error.textContent = 'Не удалось сохранить фон. Выберите JPG, PNG или WebP до 10 МБ.';
    } finally {
      if (url && url !== wallpaperUrl) URL.revokeObjectURL(url);
    }
  }

  function setupBackgrounds(drawer) {
    const grid = drawer.querySelector('#ym-bg-grid');
    for (const [id, label, paint] of [...backgrounds, ['custom', 'Моя картинка', '']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.bg = id;
      const preview = document.createElement('span');
      preview.style.background = paint;
      button.append(preview, label);
      button.onclick = () => setBackground(id);
      grid.append(button);
    }
    const file = drawer.querySelector('#ym-bg-file');
    drawer.querySelector('#ym-bg-upload').onclick = () => file.click();
    file.onchange = () => {
      if (file.files[0]) setBackground('custom', file.files[0]);
      file.value = '';
    };
    drawer.querySelector('#ym-bg-remove').onclick = () =>
      setBackground(backdropId === 'custom' ? 'default' : backdropId, null);
    showBackground();
  }

  // Settings that affect Windows are persisted by the Rust host.
  const nativePrefs = { ...runtime.preferences };
  // WebView2 reuses the initial runtime snapshot on a page reload.
  function refreshPreferences() {
    invoke('desktop:preferences:get').then(saved => {
      if (!saved) return;
      Object.assign(nativePrefs, saved);
      for (const [key, value] of Object.entries(saved)) {
        const input = document.getElementById('ym-pref-' + key);
        if (input && !input.disabled) input.checked = value;
      }
    });
  }
  let scrobbleSession = null;
  let lastfmName = '';
  let lastfmPending = false;
  const controls = {
    library: ['Меню и разделы', 'M3 5h18M3 12h18M3 19h18', [
      ['showPodcasts','Показывать «Подкасты и книги»'],
    ]],
    shortcuts: ['Горячие клавиши','M2 5h20v14H2zM6 9h1m4 0h1m4 0h1M7 15h10', [
      ['shortcuts','Включить в окне приложения'],
    ]],
    animation: ['Анимация Моей волны','M2 12h3l3-9 5 18 4-14 2 5h3', [
      ['staticWave','Скрыть анимацию'],['dimWave','Приглушить цвета'],
    ]],
    wave: ['Поведение Моей волны','M6 4l13 8-13 8z', [
      ['autoWave','Запускать волну при старте'],['hideWaveSettings','Скрыть кнопку настройки волны'],
    ]],
    player: ['Панель плеера','M3 6h18v12H3zM7 10v4m4-4v4m4-2h3', [
      ['roundArt','Круглая обложка'],['hideArt','Скрыть обложку'],['hideArtists','Скрыть имена исполнителей'],
    ]],
    window: ['Поведение окна','M3 4h18v16H3zM3 9h18M6 6.5h1', [
      ['alwaysOnTop','Поверх других окон','native'],['quitOnClose','Выход вместо сворачивания в трей','native'],
    ]],
    lastfm: ['Скробблинг · Last.fm','M2 12h4l3-7 5 14 3-7h5', [
      ['scrobble','Отправлять прослушивания'],
    ]],
    listenbrainz: ['Скробблинг · ListenBrainz','M3 9v6m4-10v14m5-16v18m5-14v10m4-8v6', [
      ['listenBrainz','Отправлять в ListenBrainz'],
    ]],
    system: ['Системные настройки','M3 4h18v12H3zM12 16v4m-5 0h10', [
      ['autostart','Запускать при входе в Windows','native'],['disableGpu','Отключить аппаратное ускорение','native'],
    ]],
    ynison: ['Ynison Remote','M3 4h12v13H3zM18 8h4v13h-4zM6 20h6', [
      ['ynison','Разрешить синхронизацию устройств'],
      ['ynisonPlayer','Режим плеера · экспериментальный'],
    ]],
    developer: ['Режим разработчика','M8 6l-6 6 6 6M16 6l6 6-6 6M14 3l-4 18', [
      ['developer','Разрешить DevTools','native'],
    ]],
    updates: ['Обновления','M20 6v6h-6M4 18v-6h6M20 12a8 8 0 0 0-14-5M4 12a8 8 0 0 0 14 5', [
      ['manualUpdates','Проверять только вручную','native'],
    ]],
    about: ['О приложении','M12 11v6m0-10v.2M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0', []],
    other: ['Остальные настройки','M4 3h10l6 6v12H4zM14 3v6h6M8 13h8m-8 4h6', []],
  };

  function extraCards() {
    const button = (key, label) => `<button type="button" class="ym-small-btn" id="ym-${key}">${label}</button>`;
    const details = {
      shortcuts: 'Alt + M — мод-панель<br>Alt + пробел — пауза / продолжить<br>Alt + ← / → — предыдущий / следующий трек',
      wave: 'Автозапуск сработает, если при открытии есть кнопка волны и музыка ещё не играет.',
      system: 'Настройка ускорения вступит в силу после полного выхода и запуска приложения.',
      ynison: `<div id="ym-ynison-status" role="status"></div>
        Войдите в один аккаунт на ПК и телефоне. Запустите трек на ПК и откройте список устройств в плеере телефона.
        Если ПК не виден, включите режим плеера и переподключитесь. Это перезагрузит приложение и прервёт музыку.
        ${button('ynison-reconnect','Переподключиться')}`,
      listenbrainz: `<div id="ym-lb-status" role="status"></div>
        Бесплатная история прослушиваний и статистика. История публичная. Передаются исполнитель, трек и время начала.
        <div id="ym-lb-fields">
          ${button('lb-site','Получить токен ListenBrainz')}
          <input class="ym-input" id="ym-lb-token" type="password" placeholder="User token" autocomplete="off">
          ${button('lb-connect','Подключить')}
        </div>
        ${button('lb-disconnect','Отключить и удалить токен')}`,
      developer: 'После изменения перезапустите приложение через трей.' +
        (runtime.preferences?.developer ? button('open-devtools','Открыть DevTools') : ''),
      updates: `Установлена версия ${runtime.version}` + button('check-now','Проверить и установить'),
      about: `Яндекс Музыка · Rust Mod ${runtime.version}<br>Windows x64 · WebView2 · ${runtime.branch || ''}` +
        button('project','Проект на GitHub'),
      other: 'В config.json находятся идентификаторы клиента. Не публикуйте его содержимое.' +
        button('config','Открыть config.json'),
      lastfm: `<div id="ym-fm-status" role="status"></div>
        История прослушиваний, рекомендации и топ исполнителей.
        <div id="ym-fm-fields">
          Зарегистрируйте своё приложение на Last.fm и введите его ключи.
          ${button('fm-site','Получить ключи Last.fm')}
          <input class="ym-input" id="ym-fm-key" placeholder="API key" autocomplete="off">
          <input class="ym-input" id="ym-fm-secret" type="password" placeholder="Shared secret" autocomplete="off">
          ${button('fm-start','Войти через Last.fm')}
        </div>
        ${button('fm-finish','Я подтвердил доступ')}
        ${button('fm-disconnect','Отключить и удалить ключи')}
        При включении отправляются название трека, исполнитель и время начала прослушивания.`,
    };
    return Object.entries(controls).map(([id,[label,path,rows]]) =>
      `<div class="ym-acc" data-acc="${id}">
        <button type="button" class="ym-acc-head">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>
          <span>${label}</span>
          <svg class="ym-acc-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
        </button>
        <div class="ym-acc-content">
          ${rows.map(([key,title]) => `<label class="ym-toggle-row"><span>${title}</span><input type="checkbox" id="ym-pref-${key}"></label>`).join('')}
          ${details[id] ? `<div class="ym-pref-details">${details[id]}</div>` : ''}
        </div>
      </div>`).join('');
  }

  function setupPreferences(drawer) {
    const get = id => drawer.querySelector('#ym-' + id);
    for (const [,,rows] of Object.values(controls)) {
      for (const [key,,native] of rows) {
        const input = get('pref-' + key);
        input.checked = !!(native ? nativePrefs : loadModsConfig())[key];
        input.onchange = async () => {
          if (!native) {
            saveModsConfig({...loadModsConfig(), [key]:input.checked});
            if (key === 'ynison' || key === 'ynisonPlayer') showYnison();
            if (key === 'listenBrainz') brainzSession = null;
            if (key === 'scrobble') scrobbleSession = null;
            return;
          }
          const next = {...nativePrefs, [key]:input.checked};
          const group = Object.values(controls).flatMap(c=>c[2]).filter(r=>r[2]).map(r=>get('pref-'+r[0]));
          group.forEach(el => el.disabled = true);
          const result = await invoke('desktop:preferences', next);
          group.forEach(el => el.disabled = false);
          if (result?.ok) Object.assign(nativePrefs, next);
          else {
            input.checked = !!nativePrefs[key];
            updateNotice('Не удалось сохранить настройку Windows', true);
          }
        };
      }
    }
    showYnison();
    get('ynison-reconnect').onclick = () => location.reload();
    get('lb-site').onclick = () => send('desktop:open-external','https://listenbrainz.org/settings/');
    get('lb-connect').onclick = async () => {
      const token = get('lb-token').value;
      get('lb-token').value = '';
      get('lb-connect').disabled = true;
      renderBrainz('Проверяем токен…');
      await listenBrainz({action:'connect',token});
      get('lb-connect').disabled = false;
    };
    get('lb-disconnect').onclick = () => listenBrainz({action:'disconnect'});
    renderBrainz();
    get('check-now').onclick = handleHeaderUpdateClick;
    get('config').onclick = () => send('desktop:config:open');
    get('project').onclick = () => send('desktop:open-external','https://github.com/blackcago/YandexMusicRust-Mod');
    get('fm-site').onclick = () => send('desktop:open-external','https://www.last.fm/api/account/create');
    for (const action of ['start','finish','disconnect']) {
      get('fm-'+action).onclick = async () => {
        const payload = {action};
        if (action === 'start') {
          payload.key = get('fm-key').value;
          payload.secret = get('fm-secret').value;
          get('fm-secret').value = '';
        }
        get('fm-'+action).disabled = true;
        renderLastfm('Подождите…');
        await lastfm(payload);
        get('fm-'+action).disabled = false;
      };
    }
    renderLastfm();
  }

  function renderLastfm(message) {
    const el = id => document.getElementById('ym-'+id);
    if (!el('fm-status')) return;
    el('fm-status').textContent = message || (lastfmName ? 'Подключён профиль ' + lastfmName :
      lastfmPending ? 'Подтвердите доступ в браузере' : 'Нет подключения');
    el('fm-fields').hidden = !!lastfmName || lastfmPending;
    el('fm-finish').hidden = !lastfmPending;
    el('fm-disconnect').hidden = !lastfmName && !lastfmPending;
    el('pref-scrobble').disabled = !lastfmName;
  }

  async function lastfm(payload) {
    const result = await invoke('desktop:lastfm',payload);
    if (!result || result.error) return renderLastfm(result?.error || 'Нет ответа');
    lastfmName = result.name || '';
    lastfmPending = !!result.pending;
    if (payload.action === 'disconnect') {
      scrobbleSession = null;
      saveModsConfig({...loadModsConfig(),scrobble:false});
      document.getElementById('ym-pref-scrobble').checked = false;
      document.getElementById('ym-fm-key').value = '';
    }
    renderLastfm(payload.action === 'scrobble' ? 'Отправлено в Last.fm' : '');
  }

  let lbName = '';
  function renderBrainz(message) {
    const el = id => document.getElementById('ym-'+id);
    if (!el('lb-status')) return;
    el('lb-status').textContent = message || (lbName ? 'Подключён профиль ' + lbName : 'Нет подключения');
    el('lb-fields').hidden = !!lbName;
    el('lb-disconnect').hidden = !lbName;
    el('pref-listenBrainz').disabled = !lbName;
  }

  async function listenBrainz(payload) {
    const result = await invoke('desktop:listenbrainz',payload);
    if (!result || result.error) return renderBrainz(result?.error || 'Нет ответа');
    lbName = result.name || '';
    if (payload.action === 'disconnect') {
      brainzSession = null;
      saveModsConfig({...loadModsConfig(),listenBrainz:false});
      document.getElementById('ym-pref-listenBrainz').checked = false;
    }
    renderBrainz(payload.action === 'scrobble' ? 'Отправлено в ListenBrainz' : '');
  }

  let brainzSession = null;
  function countListening() {
    const cfg = loadModsConfig();
    scrobbleSession = lastfmName && cfg.scrobble ? countForService(scrobbleSession,lastfm) : null;
    brainzSession = lbName && cfg.listenBrainz ? countForService(brainzSession,listenBrainz) : null;
  }

  function countForService(scrobbleSession, submit) {
    const {artist,title,duration,isPlaying,position} = trackState;
    const now = Date.now();
    const key = JSON.stringify([artist,title]);
    if (!artist || !title || duration <= 30) { scrobbleSession = null; return; }
    if (scrobbleSession?.key !== key || (scrobbleSession.sent && position < 3 && scrobbleSession.position > duration - 5)) {
      scrobbleSession = {key, started:String(Math.floor(now/1000)), last:now, seconds:0};
    }
    const session = scrobbleSession;
    if (isPlaying && !session.playing && !session.seconds) session.started = String(Math.floor(now/1000));
    if (isPlaying && session.playing) session.seconds += Math.min(2, (now-session.last)/1000);
    Object.assign(session,{last:now,playing:isPlaying,position});
    if (!session.sent && session.seconds >= Math.min(240,duration/2)) {
      session.sent = true;
      submit({action:'scrobble',artist,track:title,timestamp:session.started});
    }
    return session;
  }

  function initPreferences() {
    refreshPreferences();
    lastfm({action:'status'});
    listenBrainz({action:'status'});
    setInterval(countListening,1000);
    window.addEventListener('keydown', e => {
      if (!e.altKey || e.ctrlKey || e.shiftKey || e.metaKey || e.repeat ||
          e.target.closest?.('input:not([type=checkbox]):not([type=range]),textarea,select,[contenteditable=true]') || !loadModsConfig().shortcuts) return;
      const action = {ArrowLeft:'MOVE_BACKWARD',ArrowRight:'MOVE_FORWARD',Space:trackState.isPlaying?'PAUSE':'PLAY'}[e.code];
      if (!action && e.code !== 'KeyM') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (action) window.__ymDispatch('desktop:player:action',action);
      else if (document.querySelector('#ym-mod-drawer.open')) closeModDrawer();
      else openModDrawer();
    }, true);
    if (loadModsConfig().autoWave && !sessionStorage.getItem('ym-wave-started')) {
      sessionStorage.setItem('ym-wave-started','1');
      let tries = 0;
      const timer = setInterval(() => {
        const button = document.querySelector('button[class*="VibeBlock_playButton"],[class*="VibeBlock_playButton"] button');
        if (trackState.isPlaying || !loadModsConfig().autoWave || ++tries > 20) clearInterval(timer);
        else if (button && !button.disabled && button.getClientRects().length) {
          clearInterval(timer);
          button.click();
        }
      },500);
    }
  }

  function setupDrawer(drawer) {
    setupPreferences(drawer);
    setupBackgrounds(drawer);
    const grid = drawer.querySelector('#ym-font-grid');
    for (const [id, label, name] of [...presets, ['custom', 'Свой файл', '']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.font = id;
      button.title = name;
      button.innerHTML = '<strong></strong><span aria-hidden="true"></span><small></small>';
      button.querySelector('strong').textContent = label;
      button.querySelector('small').hidden = id !== 'custom';
      const sample = button.querySelector('span');
      sample.style.fontFamily = id === 'default' ? 'inherit' : 'ym-' + id;
      sample.textContent = 'Музыка';
      button.querySelector('small').textContent = name;
      button.onclick = () => chooseFont(id);
      grid.append(button);
    }
    showFont();
    const input = drawer.querySelector('#ym-font-file');
    drawer.querySelector('#ym-font-upload').onclick = () => input.click();
    input.onchange = () => {
      const file = input.files[0];
      input.value = '';
      if (!file) return;
      if (!/\.(ttf|otf|woff2?)$/i.test(file.name) || file.size > 10 * 1024 * 1024) {
        return showFont('Выберите TTF, OTF, WOFF или WOFF2 до 10 МБ.');
      }
      chooseFont('custom', file);
    };
    drawer.querySelector('#ym-font-remove').onclick = () =>
      chooseFont(currentFont === 'custom' ? 'default' : currentFont, null);

    const search = drawer.querySelector('#ym-search');
    const cards = [...drawer.querySelectorAll('.ym-acc')];
    search.oninput = () => {
      const query = search.value.trim().toLowerCase();
      for (const card of cards) {
        const text = [card.textContent, card.dataset.keywords, ...Array.from(card.querySelectorAll('[title]'), el => el.title)].join(' ');
        card.hidden = !text.toLowerCase().includes(query);
      }
      drawer.querySelector('#ym-empty').hidden = cards.some(card => !card.hidden);
      drawer.querySelector('.ym-drawer-body').scrollTop = 0;
    };
    drawer.addEventListener('keydown', e => {
      if (e.key === 'Escape') closeModDrawer();
    });
  }


  function ensureModPanelStyles() {
    if (document.getElementById('ym-mod-panel-base-css')) return;
    const style = document.createElement('style');
    style.id = 'ym-mod-panel-base-css';
    style.textContent = `
      [class*="TitleBar_root__"] [class*="TitleBar_button__"] {
        background: rgba(23,23,30,.88) !important;
        color: white !important;
      }
      [class*="TitleBar_button__"] [class*="TitleBar_icon"] { color: white !important; }
      [class*="TitleBar_root__"] [class*="TitleBar_button__"]:first-of-type { border-bottom-left-radius: 9px; }
      [class*="TitleBar_root__"] [class*="TitleBar_button__"]:is(:hover,:focus-visible) {
        background: #50505e !important;
      }
      [class*="TitleBar_root__"] [class*="TitleBar_closeButton__"]:is(:hover,:focus-visible) {
        background: #be1637 !important;
      }
      #ym-mod-panel-wrap {
        padding: 4px 12px 6px 12px;
        width: 100%;
        box-sizing: border-box;
        flex-shrink: 0;
      }
      #ym-mod-panel-btn {
        width:100%; display:flex; align-items:center; gap:9px;
        padding:11px 12px; box-sizing:border-box; border-radius:14px;
        background:#ffdb4d; color:#17150c; border:1px solid #d5ac20;
        font:600 14px/20px "Segoe UI",sans-serif; cursor:pointer;
        transition:background .15s ease;
      }
      #ym-mod-panel-btn:hover {background:#ffe575}
      #ym-mod-panel-btn:active {background:#efc325}
      #ym-mod-panel-btn:focus-visible {outline:2px solid currentColor; outline-offset:-4px}
      #ym-mod-panel-btn .ym-mod-label {color:inherit; font:inherit}
      #ym-mod-panel-btn svg { width: 20px; height: 20px; flex-shrink: 0; }
      #ym-mod-panel-wrap.ym-collapsed { padding: 4px 8px 6px 8px; }
      #ym-mod-panel-wrap.ym-collapsed #ym-mod-panel-btn { justify-content: center; padding: 10px 0; }
      #ym-mod-panel-wrap.ym-collapsed .ym-mod-label { display: none; }

      #ym-mod-drawer-backdrop {
        position: fixed;
        inset: 0;
        z-index: 999995;
        background: rgba(0, 0, 0, 0.48);
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.2s ease;
      }
      #ym-mod-drawer-backdrop.open {
        opacity: 1;
        pointer-events: auto;
      }
      #ym-mod-drawer {
        position: fixed;
        top: 0;
        left: 0;
        bottom: 0;
        width: 348px;
        max-width: 92vw;
        z-index: 999996;
        background: #0d0d0f;
        color: #f4f4f5;
        border-right: 1px solid rgba(255, 255, 255, 0.08);
        box-shadow: 12px 0 40px rgba(0, 0, 0, 0.65);
        display: flex;
        flex-direction: column;
        overflow: hidden;
        visibility: hidden;
        pointer-events: none;
        transform: translateX(-100%);
        transition: transform 0.22s cubic-bezier(0.22, 1, 0.36, 1), visibility 0s 0.22s;
        font-family: inherit;
        box-sizing: border-box;
      }
      #ym-mod-drawer.open {
        visibility: visible;
        pointer-events: auto;
        transition-delay: 0s;
        transform: translateX(0);
      }

      .ym-drawer-head {
        flex-wrap: wrap;
        margin: 12px 12px 8px;
        padding: 10px 12px;
        background: #141417;
        border: 1px solid rgba(255, 255, 255, 0.09);
        border-radius: 14px;
        display: flex;
        align-items: center;
        gap: 10px;
      }
      .ym-drawer-logo {
        width: 28px;
        height: 28px;
        border-radius: 8px;
        background: #09090b;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }
      .ym-drawer-brand {
        line-height: 1.15;
        font-weight: 700;
        font-size: 13px;
        color: #fff;
      }
      .ym-drawer-ver {
        font-size: 11px;
        color: rgba(255, 255, 255, 0.5);
        margin-left: 2px;
      }
      .ym-drawer-pill {
        margin-right:auto;
        margin-left: auto;
        padding: 5px 10px;
        border-radius: 9px;
        border: 1px solid rgba(255, 255, 255, 0.1);
        background: #1b1b1f;
        font-size: 11px;
        font-weight: 600;
        color: rgba(255, 255, 255, 0.65);
        white-space: nowrap;
      }
      .ym-drawer-upd-btn {
        padding: 5px 10px;
        border-radius: 9px;
        border: 1px solid rgba(255, 255, 255, 0.12);
        background: #1b1b1f;
        color: #f4f4f5;
        font-family: inherit;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
        flex-shrink: 0;
        transition: background 0.15s ease, border-color 0.15s ease;
      }
      .ym-drawer-upd-btn:hover { background: #27272d; }
      .ym-drawer-upd-btn.has-update {
        background: #ffdb4d;
        color: #111;
        border-color: #ffdb4d;
      }
      .ym-drawer-upd-btn.has-update:hover { background: #ffe374; }
      .ym-drawer-discord-btn {
        width: 32px;
        height: 32px;
        border-radius: 9px;
        border: 1px solid rgba(88, 101, 242, 0.4);
        background: rgba(88, 101, 242, 0.16);
        color: #5865f2;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        flex-shrink: 0;
      }
      .ym-drawer-discord-btn:hover { background: rgba(88, 101, 242, 0.28); }

      .ym-drawer-body {
        flex: 1;
        overflow-y: auto;
        padding: 4px 12px 12px;
      }
      .ym-drawer-body::-webkit-scrollbar { width: 5px; }
      .ym-drawer-body::-webkit-scrollbar-thumb {
        background: rgba(255, 255, 255, 0.15);
        border-radius: 99px;
      }

      .ym-acc {
        background: #141417;
        border: 1px solid rgba(255, 255, 255, 0.08);
        border-radius: 14px;
        margin-bottom: 10px;
        overflow: hidden;
      }
      .ym-acc-head {
        width: 100%;
        padding: 13px 14px;
        background: transparent;
        border: none;
        color: #f4f4f5;
        display: flex;
        align-items: center;
        gap: 10px;
        font-family: inherit;
        font-size: 14px;
        font-weight: 600;
        cursor: pointer;
        text-align: left;
      }
      .ym-acc-head:hover { background: rgba(255, 255, 255, 0.03); }
      .ym-acc-chev {
        margin-left: auto;
        width: 16px;
        height: 16px;
        opacity: 0.65;
        transition: transform 0.18s ease;
      }
      .ym-acc.open .ym-acc-chev { transform: rotate(180deg); }
      .ym-acc-content {
        display: none;
        padding: 2px 14px 14px;
      }
      .ym-acc.open .ym-acc-content { display: block; }

      .ym-field-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        margin-bottom: 10px;
      }
      .ym-field-label {
        font-size: 13px;
        color: rgba(255, 255, 255, 0.82);
        font-weight: 500;
      }
      .ym-select, .ym-input {
        background: #1c1c21;
        color: #f4f4f5;
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 10px;
        padding: 7px 10px;
        font-family: inherit;
        font-size: 13px;
        outline: none;
        box-sizing: border-box;
      }
      .ym-select { width: 185px; cursor: pointer; }
      .ym-input { width: 100%; }
      .ym-select:focus, .ym-input:focus { border-color: rgba(255, 219, 77, 0.55); }

      .ym-path-row {
        display: flex;
        gap: 6px;
        margin-bottom: 10px;
      }
      .ym-icon-btn {
        width: 36px;
        height: 36px;
        border-radius: 10px;
        border: 1px solid rgba(255, 255, 255, 0.12);
        background: #1c1c21;
        color: #e4e4e7;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        flex-shrink: 0;
      }
      .ym-icon-btn:hover { background: #27272d; }

      .ym-gold-btn {
        width: 100%;
        padding: 10px 14px;
        border-radius: 10px;
        border: none;
        background: #a38728;
        color: #0b0b0d;
        font-family: inherit;
        font-size: 14px;
        font-weight: 700;
        cursor: pointer;
        transition: background 0.15s ease;
      }
      .ym-gold-btn:hover { background: #c2a132; }
      .ym-gold-btn:disabled { opacity: 0.55; cursor: wait; }

      .ym-info-box {
        margin-top: 10px;
        padding: 10px 12px;
        border-radius: 12px;
        border: 1px solid rgba(255, 255, 255, 0.08);
        background: rgba(255, 255, 255, 0.02);
        display: flex;
        gap: 8px;
        font-size: 12px;
        line-height: 1.4;
        color: rgba(255, 255, 255, 0.65);
      }

      .ym-toggle-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 8px 0;
        cursor: pointer;
        font-size: 13px;
      }
      .ym-toggle-row input[type="checkbox"] {
        width: 17px;
        height: 17px;
        accent-color: #ffdb4d;
        cursor: pointer;
      }

      .ym-small-btn {
        padding: 8px 12px;
        border-radius: 9px;
        border: 1px solid rgba(255, 255, 255, 0.12);
        background: #1c1c21;
        color: #f4f4f5;
        font-family: inherit;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
      }
      .ym-small-btn:hover { background: #27272d; }

      .ym-status-line {
        font-size: 12px;
        color: rgba(255, 255, 255, 0.7);
        margin-top: 8px;
        min-height: 16px;
        word-break: break-word;
      }

      .ym-drawer-foot {
        gap:10px; align-items:center; flex-wrap:wrap;
        padding: 10px 12px 12px;
        border-top: 1px solid rgba(255, 255, 255, 0.08);
        display: flex;
        justify-content: flex-end;
      }
      .ym-back-btn {
        min-width: 130px;
        padding: 9px 18px;
        border-radius: 10px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: #18181c;
        color: #f4f4f5;
        font-family: inherit;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
      }
      .ym-back-btn:hover { background: #24242a; }

      /* Bottom Banner Bar */
      #ym-banner-bar {
        position: fixed;
        bottom: 12px;
        left: 268px;
        right: 92px;
        max-width: 540px;
        margin: 0 auto;
        z-index: 999980;
        height: 54px;
        border-radius: 14px;
        background: rgba(18, 18, 22, 0.88);
        backdrop-filter: blur(14px);
        border: 1px solid rgba(255, 255, 255, 0.1);
        box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 0 14px;
        cursor: pointer;
        transition: transform 0.15s ease, border-color 0.15s ease, background 0.15s ease;
        box-sizing: border-box;
        overflow: hidden;
      }
      #ym-banner-bar:hover {
        border-color: rgba(255, 219, 77, 0.45);
        background: rgba(24, 24, 30, 0.94);
        transform: translateY(-1px);
      }
      #ym-banner-bar.ym-banner-compact {
        left: 92px;
      }
      .ym-banner-img {
        width: 38px;
        height: 38px;
        border-radius: 9px;
        object-fit: cover;
        flex-shrink: 0;
      }
      .ym-banner-badge {
        padding: 3px 9px;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 700;
        color: #fff;
        flex-shrink: 0;
      }
      .ym-banner-text {
        min-width: 0;
        flex: 1;
        display: flex;
        flex-direction: column;
        justify-content: center;
      }
      .ym-banner-title {
        font-size: 13px;
        font-weight: 700;
        color: #fff;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .ym-banner-sub {
        font-size: 11.5px;
        color: rgba(255, 255, 255, 0.65);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .ym-banner-cta {
        padding: 6px 14px;
        border-radius: 9px;
        font-size: 12px;
        font-weight: 700;
        color: #111;
        background: #ffdb4d;
        flex-shrink: 0;
      }
      .ym-banner-dots {
        display: flex;
        gap: 4px;
        flex-shrink: 0;
      }
      .ym-banner-dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: rgba(255, 255, 255, 0.25);
        border: none;
        padding: 0;
        cursor: pointer;
      }
      .ym-banner-dot.active {
        background: #ffdb4d;
        width: 14px;
        border-radius: 99px;
      }
      .ym-banner-close {
        width: 24px;
        height: 24px;
        border-radius: 7px;
        border: none;
        background: rgba(255, 255, 255, 0.06);
        color: rgba(255, 255, 255, 0.6);
        font-size: 14px;
        cursor: pointer;
        flex-shrink: 0;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .ym-banner-close:hover {
        background: rgba(255, 255, 255, 0.14);
        color: #fff;
      }
      #ym-mod-drawer { width: 396px; background:#101013; font-family:"Segoe UI",sans-serif; }
      #ym-mod-drawer [hidden] {display:none!important}
      #ym-mod-drawer button {cursor:pointer}
      #ym-mod-drawer :focus-visible {outline:2px solid #ffdc53; outline-offset:-2px}
      #ym-mod-drawer .ym-drawer-head {
        margin:0; padding:20px 18px 14px; border:0; border-radius:0;
        background:linear-gradient(145deg,#29251a,transparent 74%); gap:8px;
      }
      #ym-mod-drawer .ym-drawer-brand {font-size:18px; letter-spacing:-.5px}
      #ym-mod-drawer .ym-drawer-ver {margin-right:auto; color:#bdbbc2}
      #ym-mod-drawer .ym-drawer-logo {width:32px; height:32px; background:#393122; color:#ffdb4d; border-radius:10px}
      #ym-mod-drawer .ym-drawer-logo svg {fill:none}
      #ym-mod-drawer .ym-drawer-upd-btn {min-height:32px}
      .ym-search-box {display:flex; align-items:center; gap:9px; margin:0 16px 12px; padding:0 12px;
        border-radius:13px; background:#212126; color:#a5a5af; border:1px solid #313137}
      .ym-search-box:focus-within {border-color:#ffdb4d}
      #ym-mod-drawer #ym-search {width:100%; min-width:0; height:40px; outline:none; background:none;
        border:none; font-family:inherit; color:white; font-size:14px}
      #ym-search::placeholder {color:#a5a5af}
      #ym-mod-drawer .ym-drawer-body {padding:2px 16px 12px}
      #ym-mod-drawer .ym-acc {background:#1b1b20; border-radius:18px; transition:border-color .18s}
      #ym-mod-drawer .ym-acc.open {border-color:#444239}
      #ym-mod-drawer .ym-acc-head {padding:14px; font-size:15px; gap:12px}
      #ym-mod-drawer .ym-acc-head svg:first-child {color:#ffdc63; background:#353023;
        border-radius:10px; padding:7px; box-sizing:content-box; flex:none}
      #ym-mod-drawer .ym-acc.open .ym-acc-content {animation:ym-in .18s ease-out}
      @keyframes ym-in {from {opacity:0; transform:translateY(-4px)}}
      #ym-mod-drawer .ym-toggle-row input[type=checkbox] {
        appearance:none; width:38px; height:22px; background:#484850; border:none; border-radius:20px;
        padding:3px; flex:none; box-sizing:border-box; transition:background .18s}
      #ym-mod-drawer .ym-toggle-row input:checked {background:#ffdb4d}
      #ym-mod-drawer .ym-toggle-row input::after {content:""; display:block; width:16px; height:16px;
        border-radius:50%; background:white; transition:transform .18s}
      #ym-mod-drawer .ym-toggle-row input:checked::after {transform:translateX(16px); background:#171717}
      [data-ym-bg], [data-ym-bg] [class*="Content_main__"] {
        background:var(--ym-mod-bg)!important;
        color:var(--ym-controls-color-primary-text-enabled_variant);
      }
      #ym-mod-drawer .ym-pref-details {font-size:13px; color:#c0c0c7; line-height:1.55; overflow-wrap:anywhere}
      #ym-mod-drawer .ym-pref-details :is(input,button) {margin:6px 0; width:100%; display:block; box-sizing:border-box}
      #ym-mod-drawer .ym-toggle-row {gap:12px}
      #ym-fm-status, #ym-lb-status, #ym-ynison-status {color:#ffdc63; margin-bottom:8px}
      #ym-bg-grid {display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px}
      #ym-bg-grid button {padding:6px 6px 9px; border-radius:14px; color:#f6f6f6; background:#26262c;
        border:1px solid transparent; font:600 13px/18px "Segoe UI",sans-serif}
      #ym-bg-grid button:hover {background:#323239}
      #ym-bg-grid button[aria-pressed=true] {border-color:#ffdb4d; background:#352f20; color:#ffdf68}
      #ym-bg-grid span {display:block; height:48px; border-radius:9px; margin-bottom:7px}
      #ym-bg-grid [data-bg=custom] {grid-column:1/-1}
      #ym-bg-error {color:#ffb6aa; font-size:13px}
      #ym-font-grid {display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px}
      #ym-font-grid button {border-radius:13px; background:#26262c; border:1px solid transparent;
        text-align:left; color:white; min-width:0; padding:12px 10px; transition:background .15s}
      #ym-font-grid [data-font=custom] {grid-column:1/-1}
      #ym-font-grid button:hover {background:#313139}
      #ym-font-grid button[aria-pressed=true] {border-color:#ffdb4d; background:#352f20; color:#ffdf68}
      #ym-font-grid strong {display:block; font:600 14px/20px "Segoe UI",sans-serif; overflow-wrap:anywhere}
      #ym-font-grid span {display:block; font-size:19px; line-height:32px; margin-top:3px; color:#eeeef3}
      #ym-font-grid small[hidden] {display:none}
      #ym-font-grid small {display:block; color:#b5b4be; font:12px/18px "Segoe UI",sans-serif;
        overflow:hidden; text-overflow:ellipsis; white-space:nowrap}
      #ym-font-grid [data-font=pressstart] span {font-size:13px}
      #ym-font-grid [data-font=caveat] span {font-size:22px; font-weight:600}
      #ym-font-upload, #ym-bg-upload {width:100%; margin-top:10px; padding:10px; background:none; color:#ffdb4d;
        border:1px dashed #71633c; border-radius:12px; font-weight:600}
      #ym-font-upload:hover, #ym-bg-upload:hover {background:#302b20}
      #ym-font-message {color:#ffb6aa; font-size:13px}
      .ym-font-note {color:#aeacb6; font-size:12px; line-height:1.45; margin:8px 0}
      #ym-empty {text-align:center; color:#aaa; padding:20px}
      @media (max-width:380px) {#ym-font-grid {grid-template-columns:1fr}}
      @media (prefers-reduced-motion:reduce) {
        #ym-mod-drawer, #ym-mod-drawer * {animation:none!important; transition:none!important}
      }
    `;
    document.head.appendChild(style);
  }

  function closeModDrawer() {
    document.getElementById('ym-mod-drawer')?.classList.remove('open');
    document.getElementById('ym-mod-drawer-backdrop')?.classList.remove('open');
  }

  async function openModDrawer() {
    ensureModPanelStyles();
    let cfg = loadModsConfig();
    if (!cfg.downloadDir) {
      const defDir = await invoke('desktop:mod:get-default-dir');
      if (defDir) {
        cfg.downloadDir = defDir;
        saveModsConfig(cfg);
      }
    }

    let backdrop = document.getElementById('ym-mod-drawer-backdrop');
    let drawer = document.getElementById('ym-mod-drawer');
    if (!drawer) {
      backdrop = document.createElement('div');
      backdrop.id = 'ym-mod-drawer-backdrop';
      backdrop.addEventListener('click', closeModDrawer);
      document.body.appendChild(backdrop);

      drawer = document.createElement('aside');
      drawer.id = 'ym-mod-drawer';
      drawer.innerHTML = `
        <div class="ym-drawer-head">
          <div class="ym-drawer-logo" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
              <path d="M3 5h3m5 0h10M3 12h10m5 0h3M3 19h5m5 0h8"/>
              <circle cx="8.5" cy="5" r="2.5"/><circle cx="15.5" cy="12" r="2.5"/><circle cx="10.5" cy="19" r="2.5"/>
            </svg>
          </div>
          <div class="ym-drawer-brand">Мод-панель</div>
          <span class="ym-drawer-ver">v${runtime.version}</span>

          <button class="ym-drawer-upd-btn" id="ym-head-upd-btn" type="button" title="Проверить обновления">Обновить</button>
          <button class="ym-drawer-discord-btn" id="ym-head-discord-btn" title="Интеграция с Discord">
            <svg width="18" height="14" viewBox="0 0 127.14 96.36" fill="currentColor">
              <path d="M107.7,8.07A105.15,105.15,0,0,0,81.47,0a72.06,72.06,0,0,0-3.36,6.83A97.68,97.68,0,0,0,49,6.83,72.37,72.37,0,0,0,45.64,0,105.89,105.89,0,0,0,19.39,8.09C2.79,32.65-1.71,56.6.54,80.21h0A105.73,105.73,0,0,0,32.71,96.36,77.7,77.7,0,0,0,39.6,85.25a68.42,68.42,0,0,1-10.85-5.18c.91-.66,1.8-1.34,2.66-2a75.57,75.57,0,0,0,64.32,0c.87.71,1.76,1.39,2.66,2a68.68,68.68,0,0,1-10.87,5.19,77,77,0,0,0,6.89,11.1A105.25,105.25,0,0,0,126.6,80.22h0C129.24,52.84,122.09,29.11,107.7,8.07ZM42.45,65.69C36.18,65.69,31,60,31,53s5-12.74,11.43-12.74S54,46,53.89,53,48.84,65.69,42.45,65.69Zm42.24,0C78.41,65.69,73.25,60,73.25,53s5-12.74,11.44-12.74S96.23,46,96.12,53,91.08,65.69,84.69,65.69Z"/>
            </svg>
          </button>
        </div>

        <label class="ym-search-box">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>
          <input type="search" id="ym-search" placeholder="Поиск по настройкам" aria-label="Поиск по настройкам"/>
        </label>
        <div class="ym-drawer-body">
          <div id="ym-empty" hidden>Ничего не найдено</div>
          <div class="ym-acc" data-acc="background" data-keywords="обои фон тема оформление черный белый картинка">
            <button type="button" class="ym-acc-head">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="4"/><circle cx="9" cy="9" r="2"/><path d="m3 17 5-4 4 3 5-6 4 5"/></svg>
              <span>Фон приложения</span>
              <svg class="ym-acc-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
            </button>
            <div class="ym-acc-content">
              <div id="ym-bg-grid"></div>
              <input hidden type="file" id="ym-bg-file" accept="image/jpeg,image/png,image/webp"/>
              <button type="button" id="ym-bg-upload">＋ Загрузить свой фон</button>
              <div class="ym-font-note">JPG, PNG или WebP до 10 МБ. Картинка хранится на этом устройстве.</div>
              <button hidden type="button" class="ym-small-btn" id="ym-bg-remove">Удалить картинку</button>
              <div id="ym-bg-error" role="status"></div>
            </div>
          </div>
          <div class="ym-acc" data-acc="fonts" data-keywords="майнкрафт minecraft пиксель от руки классика cyberpunk шрифты оформление">
            <button type="button" class="ym-acc-head">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7V4h16v3M12 4v16M8 20h8"/></svg>
              <span>Шрифт приложения</span>
              <svg class="ym-acc-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
            </button>
            <div class="ym-acc-content">
              <div id="ym-font-grid"></div>
              <input hidden type="file" id="ym-font-file" accept=".ttf,.otf,.woff,.woff2"/>
              <button type="button" id="ym-font-upload">＋ Загрузить свой шрифт</button>
              <div class="ym-font-note">TTF, OTF, WOFF или WOFF2 до 10 МБ. Файл хранится на этом устройстве.</div>
              <button hidden type="button" class="ym-small-btn" id="ym-font-remove">Удалить свой шрифт</button>
              <div id="ym-font-message" role="status"></div>
            </div>
          </div>
          <!-- 1. Скачать треки -->
          <div class="ym-acc" data-acc="download">
            <button class="ym-acc-head" type="button">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
              <span>Скачать треки</span>
              <svg class="ym-acc-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
            </button>
            <div class="ym-acc-content">
              <div class="ym-field-row">
                <span class="ym-field-label">Скачать</span>
                <select class="ym-select" id="ym-dl-scope">
                  <option value="current">Текущий трек</option>
                  <option value="page">Всю открытую страницу</option>
                </select>
              </div>
              <div class="ym-field-row">
                <span class="ym-field-label">Качество</span>
                <select class="ym-select" id="ym-dl-quality">
                  <option value="max">Максимальное</option>
                  <option value="192">Среднее (192 kbps)</option>
                  <option value="128">Эконом (128 kbps)</option>
                </select>
              </div>
              <div class="ym-path-row">
                <input class="ym-input" id="ym-dl-dir" type="text" placeholder="Папка сохранения..." />
                <button class="ym-icon-btn" id="ym-dl-pick" title="Выбрать папку">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
                </button>
                <button class="ym-icon-btn" id="ym-dl-open" title="Открыть папку">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 6a2 2 0 0 1 2-2h5l2 2h9a2 2 0 0 1 2 2v2H2V6z"/><path d="M2 10h20l-2 9a2 2 0 0 1-2 1H6a2 2 0 0 1-2-1l-2-9z"/></svg>
                </button>
              </div>
              <button class="ym-gold-btn" id="ym-dl-start" type="button">Скачать</button>
              <div class="ym-status-line" id="ym-dl-status"></div>
              <div class="ym-info-box">
                <span style="flex-shrink:0;">ⓘ</span>
                <span>Для загрузки всех треков артиста, плейлиста или альбома — откройте соответствующую страницу</span>
              </div>
            </div>
          </div>

          <!-- 2. Падающий снежок -->
          <div class="ym-acc" data-acc="snow">
            <button class="ym-acc-head" type="button">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="2" x2="12" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/><line x1="19.07" y1="4.93" x2="4.93" y2="19.07"/></svg>
              <span>Падающий снежок</span>
              <svg class="ym-acc-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
            </button>
            <div class="ym-acc-content">
              <label class="ym-toggle-row">
                <span>Включить снежок</span>
                <input type="checkbox" id="ym-snow-enabled" />
              </label>
              <div class="ym-field-row" style="margin-top:6px;">
                <span class="ym-field-label">Снежинок: <b id="ym-snow-count-val">65</b></span>
                <input type="range" id="ym-snow-count" min="15" max="160" value="65" style="width:140px;accent-color:#ffdb4d;" />
              </div>
              <div class="ym-field-row">
                <span class="ym-field-label">Скорость: <b id="ym-snow-speed-val">1.0</b></span>
                <input type="range" id="ym-snow-speed" min="0.4" max="2.5" step="0.1" value="1.0" style="width:140px;accent-color:#ffdb4d;" />
              </div>
            </div>
          </div>

          <!-- 3. Интеграция с Discord -->
          <div class="ym-acc" data-acc="discord" data-keywords="Discord RPC">
            <button class="ym-acc-head" type="button">
              <svg width="18" height="14" viewBox="0 0 127.14 96.36" fill="#5865f2"><path d="M107.7,8.07A105.15,105.15,0,0,0,81.47,0a72.06,72.06,0,0,0-3.36,6.83A97.68,97.68,0,0,0,49,6.83,72.37,72.37,0,0,0,45.64,0,105.89,105.89,0,0,0,19.39,8.09C2.79,32.65-1.71,56.6.54,80.21h0A105.73,105.73,0,0,0,32.71,96.36,77.7,77.7,0,0,0,39.6,85.25a68.42,68.42,0,0,1-10.85-5.18c.91-.66,1.8-1.34,2.66-2a75.57,75.57,0,0,0,64.32,0c.87.71,1.76,1.39,2.66,2a68.68,68.68,0,0,1-10.87,5.19,77,77,0,0,0,6.89,11.1A105.25,105.25,0,0,0,126.6,80.22h0C129.24,52.84,122.09,29.11,107.7,8.07ZM42.45,65.69C36.18,65.69,31,60,31,53s5-12.74,11.43-12.74S54,46,53.89,53,48.84,65.69,42.45,65.69Zm42.24,0C78.41,65.69,73.25,60,73.25,53s5-12.74,11.44-12.74S96.23,46,96.12,53,91.08,65.69,84.69,65.69Z"/></svg>
              <span>Интеграция с Discord</span>
              <svg class="ym-acc-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
            </button>
            <div class="ym-acc-content">
              <div class="ym-status-line" id="ym-discord-status-text" style="margin-top:0;margin-bottom:6px;"></div>
              <label class="ym-toggle-row">
                <span>Включить Discord Rich Presence</span>
                <input type="checkbox" id="ym-dc-enabled" />
              </label>
              <label class="ym-toggle-row">
                <span>Показывать прогресс трека</span>
                <input type="checkbox" id="ym-dc-ts" />
              </label>
              <label class="ym-toggle-row">
                <span>Показывать на паузе</span>
                <input type="checkbox" id="ym-dc-paused" />
              </label>
            </div>
          </div>

          <!-- 4. Перенести треки из плейлиста -->
          <div class="ym-acc" data-acc="transfer">
            <button class="ym-acc-head" type="button">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
              <span>Перенести треки из плейлиста</span>
              <svg class="ym-acc-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
            </button>
            <div class="ym-acc-content">
              <div class="ym-field-label" style="font-size:12px;margin-bottom:8px;opacity:0.75;">
                Откройте любой плейлист или альбом и добавьте все его треки в «Мне нравится» одним нажатием.
              </div>
              <button class="ym-gold-btn" id="ym-transfer-likes" type="button">Добавить треки в «Мне нравится»</button>
              <div class="ym-status-line" id="ym-transfer-status"></div>
            </div>
          </div>

          <!-- 5. Инструменты и Custom CSS -->
          <div class="ym-acc" data-acc="tools">
            <button class="ym-acc-head" type="button">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
              <span>Инструменты и CSS</span>
              <svg class="ym-acc-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
            </button>
            <div class="ym-acc-content">
              <label class="ym-toggle-row">
                <span>Скрыть промо-баннеры</span>
                <input type="checkbox" id="ym-hide-promo" />
              </label>
              <textarea id="ym-custom-css" class="ym-input" style="min-height:74px;margin-top:6px;font-family:Consolas,monospace;font-size:12px;" placeholder="/* Custom CSS */"></textarea>
              <div style="display:flex;gap:6px;margin-top:8px;">
                <button class="ym-small-btn" id="ym-save-css" style="flex:1;">Применить CSS</button>

                <button class="ym-small-btn" id="ym-reload-app">↻</button>
              </div>
            </div>
          </div>
          ${extraCards()}
        </div>

        <div class="ym-drawer-foot">
          <span class="ym-drawer-pill" id="ym-mod-status-pill">Проверка...</span>
          <button class="ym-back-btn" id="ym-drawer-back" type="button">Назад</button>
        </div>
      `;
      document.body.appendChild(drawer);
      setupDrawer(drawer);

      // Accordion toggles
      drawer.querySelectorAll('.ym-acc-head').forEach((btn) => {
        btn.addEventListener('click', () => {
          btn.closest('.ym-acc').classList.toggle('open');
        });
      });

      document.getElementById('ym-head-discord-btn')?.addEventListener('click', () => {
        const dcAcc = drawer.querySelector('[data-acc="discord"]');
        if (dcAcc) {
          const search = drawer.querySelector('#ym-search');
          search.value = '';
          search.oninput();
          dcAcc.classList.add('open');
          dcAcc.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      });

      document.getElementById('ym-head-upd-btn')?.addEventListener('click', handleHeaderUpdateClick);

      document.getElementById('ym-drawer-back')?.addEventListener('click', closeModDrawer);

      // Download handlers
      document.getElementById('ym-dl-scope')?.addEventListener('change', (e) => {
        const c = loadModsConfig();
        c.downloadScope = e.target.value;
        saveModsConfig(c);
      });
      document.getElementById('ym-dl-quality')?.addEventListener('change', (e) => {
        const c = loadModsConfig();
        c.downloadQuality = e.target.value;
        saveModsConfig(c);
      });
      document.getElementById('ym-dl-dir')?.addEventListener('change', (e) => {
        const c = loadModsConfig();
        c.downloadDir = e.target.value;
        saveModsConfig(c);
      });
      document.getElementById('ym-dl-pick')?.addEventListener('click', async () => {
        const cur = document.getElementById('ym-dl-dir')?.value || '';
        const picked = await invoke('desktop:mod:pick-folder', cur);
        if (picked) {
          const inp = document.getElementById('ym-dl-dir');
          if (inp) inp.value = picked;
          const c = loadModsConfig();
          c.downloadDir = picked;
          saveModsConfig(c);
        }
      });
      document.getElementById('ym-dl-open')?.addEventListener('click', () => {
        const dir = document.getElementById('ym-dl-dir')?.value || '';
        if (dir) send('desktop:mod:open-folder', dir);
      });
      document.getElementById('ym-dl-start')?.addEventListener('click', async () => {
        const btn = document.getElementById('ym-dl-start');
        const st = document.getElementById('ym-dl-status');
        const c = loadModsConfig();
        const dir = document.getElementById('ym-dl-dir')?.value || c.downloadDir;
        btn.disabled = true;
        try {
          let tracks = [];
          if (c.downloadScope === 'page') {
            st.textContent = 'Получаем список треков страницы...';
            const list = await getTracksFromCurrentPage();
            if (!list || !list.length) {
              throw new Error('Откройте страницу альбома, плейлиста или артиста');
            }
            tracks = list;
          } else {
            if (!trackState.trackId) {
              throw new Error('Включите любой трек, чтобы скачать его');
            }
            const info = await ymApi(`/tracks/${trackState.trackId}`);
            const t = Array.isArray(info.result) ? info.result[0] : null;
            tracks = [
              t || {
                id: trackState.trackId,
                title: trackState.title || `track_${trackState.trackId}`,
                artists: trackState.artist ? [{ name: trackState.artist }] : [],
              },
            ];
          }

          let okCount = 0;
          for (let i = 0; i < tracks.length; i++) {
            const t = tracks[i];
            const tid = String(t.id || t.trackId || '').split(':')[0];
            if (!tid) continue;
            const artist = (t.artists || []).map((a) => a.name).join(', ') || 'Unknown';
            const title = t.title || tid;
            st.textContent = `Скачивание ${i + 1}/${tracks.length}: ${artist} — ${title}`;
            const { url, ext } = await resolveTrackDownloadUrl(tid, c.downloadQuality);
            const res = await invoke('desktop:mod:download-url', {
              url,
              dir,
              filename: `${artist} - ${title}.${ext}`,
            });
            if (res && res.ok) okCount++;
          }
          st.textContent = `Готово! Скачано треков: ${okCount} из ${tracks.length}`;
        } catch (err) {
          st.textContent = `Ошибка: ${err.message || err}`;
        } finally {
          btn.disabled = false;
        }
      });

      // Snow handlers
      document.getElementById('ym-snow-enabled')?.addEventListener('change', (e) => {
        const c = loadModsConfig();
        c.snowEnabled = !!e.target.checked;
        saveModsConfig(c);
      });
      document.getElementById('ym-snow-count')?.addEventListener('input', (e) => {
        const val = Number(e.target.value);
        document.getElementById('ym-snow-count-val').textContent = String(val);
        const c = loadModsConfig();
        c.snowCount = val;
        saveModsConfig(c);
      });
      document.getElementById('ym-snow-speed')?.addEventListener('input', (e) => {
        const val = Number(e.target.value);
        document.getElementById('ym-snow-speed-val').textContent = val.toFixed(1);
        const c = loadModsConfig();
        c.snowSpeed = val;
        saveModsConfig(c);
      });

      // Discord handlers
      const saveDiscord = () => {
        const c = loadModsConfig();
        c.discordEnabled = !!document.getElementById('ym-dc-enabled')?.checked;
        c.discordShowTimestamps = !!document.getElementById('ym-dc-ts')?.checked;
        c.discordShowPaused = !!document.getElementById('ym-dc-paused')?.checked;
        saveModsConfig(c);
        pushDiscordState();
      };
      document.getElementById('ym-dc-enabled')?.addEventListener('change', saveDiscord);
      document.getElementById('ym-dc-ts')?.addEventListener('change', saveDiscord);
      document.getElementById('ym-dc-paused')?.addEventListener('change', saveDiscord);

      // Playlist transfer handler
      document.getElementById('ym-transfer-likes')?.addEventListener('click', async () => {
        const btn = document.getElementById('ym-transfer-likes');
        const st = document.getElementById('ym-transfer-status');
        btn.disabled = true;
        try {
          const list = await getTracksFromCurrentPage();
          if (!list || !list.length) {
            throw new Error('Откройте страницу альбома, плейлиста или артиста');
          }
          const acc = await ymApi('/account/status');
          const uid = acc.result?.account?.uid;
          if (!uid) throw new Error('Не удалось определить UID пользователя');
          const ids = list.map((t) => String(t.id || t.trackId || '').split(':')[0]).filter(Boolean);
          st.textContent = `Добавляем ${ids.length} треков...`;
          await ymApi(
            `/users/${uid}/likes/tracks/add-multiple`,
            'POST',
            `track-ids=${encodeURIComponent(ids.join(','))}`
          );
          st.textContent = `Готово! Добавлено треков: ${ids.length}`;
        } catch (err) {
          st.textContent = `Ошибка: ${err.message || err}`;
        } finally {
          btn.disabled = false;
        }
      });

      // Tools & CSS handlers
      document.getElementById('ym-hide-promo')?.addEventListener('change', (e) => {
        const c = loadModsConfig();
        c.hidePromo = !!e.target.checked;
        saveModsConfig(c);
      });
      document.getElementById('ym-save-css')?.addEventListener('click', () => {
        const c = loadModsConfig();
        c.customCss = document.getElementById('ym-custom-css')?.value || '';
        saveModsConfig(c);
      });
      document.getElementById('ym-open-devtools')?.addEventListener('click', () => {
        send('desktop:devtools:open');
      });
      document.getElementById('ym-reload-app')?.addEventListener('click', () => {
        window.location.reload();
      });
    }

    // Sync input values with current config
    cfg = loadModsConfig();
    document.getElementById('ym-dl-scope').value = cfg.downloadScope;
    document.getElementById('ym-dl-quality').value = cfg.downloadQuality;
    document.getElementById('ym-dl-dir').value = cfg.downloadDir || '';
    document.getElementById('ym-snow-enabled').checked = !!cfg.snowEnabled;
    document.getElementById('ym-snow-count').value = cfg.snowCount;
    document.getElementById('ym-snow-count-val').textContent = String(cfg.snowCount);
    document.getElementById('ym-snow-speed').value = cfg.snowSpeed;
    document.getElementById('ym-snow-speed-val').textContent = Number(cfg.snowSpeed).toFixed(1);
    document.getElementById('ym-dc-enabled').checked = !!cfg.discordEnabled;
    document.getElementById('ym-dc-ts').checked = !!cfg.discordShowTimestamps;
    document.getElementById('ym-dc-paused').checked = !!cfg.discordShowPaused;
    document.getElementById('ym-hide-promo').checked = !!cfg.hidePromo;
    document.getElementById('ym-custom-css').value = cfg.customCss || '';

    drawer.querySelector('[data-acc="fonts"]').classList.remove('open');
    updateDiscordStatusUi();
    renderUpdateButton();
    requestAnimationFrame(() => {
      backdrop.classList.add('open');
      drawer.classList.add('open');
    });
  }

  // Only Rust selects the release and verifies the installer.
  let updateBusy = false;
  let updateLabel = 'Обновить';
  let statusTimer;

  function renderUpdateButton() {
    const button = document.getElementById('ym-head-upd-btn');
    if (!button) return;
    button.textContent = updateLabel;
    button.disabled = updateBusy;
  }

  function updateNotice(text, temporary = false) {
    clearTimeout(statusTimer);
    let box = document.getElementById('ym-update-notice');
    if (!box) {
      box = document.createElement('div');
      box.id = 'ym-update-notice';
      box.setAttribute('role', 'status');
      box.style.cssText = 'position:fixed;bottom:100px;left:50%;transform:translateX(-50%);z-index:2147483647;max-width:80vw;padding:14px 20px;border-radius:16px;background:#212125;color:#ffdc63;font:600 15px/1.5 "Segoe UI",sans-serif;box-shadow:0 6px 32px #0008;pointer-events:none';
      document.body.appendChild(box);
    }
    box.textContent = text;
    if (temporary) statusTimer = setTimeout(() => box.remove(), 5000);
  }

  subscribe('desktop:update:progress', text => {
    updateLabel = 'Обновление…';
    renderUpdateButton();
    updateNotice(text);
  });

  async function checkAppUpdate(startup) {
    if (updateBusy) return;
    updateBusy = true;
    updateLabel = 'Проверка…';
    renderUpdateButton();
    const result = await invoke('desktop:app:update', { startup });
    updateBusy = false;
    const error = result ? result.error : 'Проверка недоступна';
    updateLabel = error || result?.skipped ? 'Обновить' : 'Актуально';
    renderUpdateButton();
    if (result?.skipped) {
      if (!startup) updateNotice('Обновление доступно в установленном приложении', true);
    } else if (error) {
      if (!startup || document.getElementById('ym-update-notice')) updateNotice(error, true);
    } else if (!startup) {
      updateNotice('Установлена последняя версия', true);
    }
  }

  function handleHeaderUpdateClick() {
    checkAppUpdate(false);
  }

  function injectModPanelButton() {
    if (window.location.hostname !== 'music-application.localhost') return;
    ensureModPanelStyles();

    syncBackground();
    const navbar = document.querySelector('[class*="NavbarDesktop_root"]');
    if (!navbar) return;

    let wrap = document.getElementById('ym-mod-panel-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.id = 'ym-mod-panel-wrap';
      wrap.innerHTML = `
        <button id="ym-mod-panel-btn" type="button" aria-label="Мод-панель" title="Мод-панель">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>
          </svg>
          <span class="ym-mod-label">Мод-панель</span>
        </button>
      `;
      wrap.querySelector('#ym-mod-panel-btn').addEventListener('click', openModDrawer);
    }

    const userBlock =
      navbar.querySelector('[class*="NavbarDesktopUserWidget"]') ||
      navbar.querySelector('[class*="UserWidget"]') ||
      navbar.lastElementChild;

    if (userBlock && userBlock !== wrap && userBlock.parentElement === navbar) {
      if (wrap.nextElementSibling !== userBlock) {
        navbar.insertBefore(wrap, userBlock);
      }
    } else if (!navbar.contains(wrap)) {
      navbar.appendChild(wrap);
    }

    const isCollapsed = navbar.getBoundingClientRect().width < 120;
    wrap.classList.toggle('ym-collapsed', isCollapsed);
    const bannerBar = document.getElementById('ym-banner-bar');
    if (bannerBar) bannerBar.classList.toggle('ym-banner-compact', isCollapsed);
  }

  // --- Bottom Banner Widget (fed by Node Banner API) ---
  let bannerItems = [];
  let bannerIdx = 0;
  let bannerDismissed = false;
  let bannerRotateTimer = null;

  function renderBannerBar() {
    const existing = document.getElementById('ym-banner-bar');
    if (bannerDismissed || !bannerItems.length) {
      if (existing) existing.remove();
      return;
    }

    const b = bannerItems[bannerIdx % bannerItems.length];
    let bar = existing;
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'ym-banner-bar';
      document.body.appendChild(bar);
    }

    const navbar = document.querySelector('[class*="NavbarDesktop_root"]');
    if (navbar) {
      bar.classList.toggle('ym-banner-compact', navbar.getBoundingClientRect().width < 120);
    }

    const accent = b.accentColor || '#ffdb4d';
    const imgHtml = b.imageUrl ? `<img class="ym-banner-img" src="${b.imageUrl}" alt="" />` : '';
    const badgeHtml = b.badge ? `<span class="ym-banner-badge" style="background:${accent};">${b.badge}</span>` : '';
    const dotsHtml =
      bannerItems.length > 1
        ? `<div class="ym-banner-dots">${bannerItems
            .map(
              (_, i) =>
                `<button class="ym-banner-dot ${i === bannerIdx % bannerItems.length ? 'active' : ''}" data-idx="${i}" title="Баннер ${i + 1}"></button>`
            )
            .join('')}</div>`
        : '';

    bar.innerHTML = `
      ${imgHtml}
      ${badgeHtml}
      <div class="ym-banner-text">
        <div class="ym-banner-title"></div>
        <div class="ym-banner-sub"></div>
      </div>
      ${dotsHtml}
      <span class="ym-banner-cta">${b.buttonText || 'Перейти'}</span>
      <button class="ym-banner-close" title="Скрыть">×</button>
    `;
    bar.querySelector('.ym-banner-title').textContent = b.title || '';
    bar.querySelector('.ym-banner-sub').textContent = b.subtitle || '';

    bar.onclick = (e) => {
      if (e.target.closest('.ym-banner-close') || e.target.closest('.ym-banner-dot')) return;
      if (b.url) {
        if (origFetch) {
          origFetch(`${BANNER_API}/api/banners/${encodeURIComponent(b.id)}/click`, { method: 'POST' }).catch(() => {});
        }
        send('desktop:open-external', b.url);
      }
    };

    bar.querySelector('.ym-banner-close')?.addEventListener('click', (e) => {
      e.stopPropagation();
      bannerDismissed = true;
      bar.remove();
    });

    bar.querySelectorAll('.ym-banner-dot').forEach((dot) => {
      dot.addEventListener('click', (e) => {
        e.stopPropagation();
        bannerIdx = Number(dot.getAttribute('data-idx')) || 0;
        renderBannerBar();
      });
    });
  }

  async function loadAndRenderBanners() {
    try {
      const resp = await (origFetch || fetch)(`${BANNER_API}/api/banners`, { cache: 'no-store' });
      if (!resp.ok) return;
      const data = await resp.json();
      if (Array.isArray(data.banners)) {
        bannerItems = data.banners;
        if (bannerIdx >= bannerItems.length) bannerIdx = 0;
        renderBannerBar();
      }
    } catch (_) {
      // Banner API server might be offline; fail silently
    }
  }

  let injectScheduled = false;
  function scheduleInjectUi() {
    if (injectScheduled) return;
    injectScheduled = true;
    setTimeout(() => {
      injectScheduled = false;
      injectModPanelButton();
    }, 250);
  }

  document.addEventListener('DOMContentLoaded', () => {
    let theme = 'dark';
    try {
      const item = window.localStorage.getItem('theme');
      if (item) {
        const val = JSON.parse(item)?.value;
        if (val === 'light' || val === 'dark') theme = val;
      } else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
        theme = 'light';
      }
    } catch (_) {}
    document.documentElement.style.backgroundColor = theme === 'light' ? '#FFFFFF' : '#000000';

    if (window.location.hostname === 'music-application.localhost') {
      initPreferences();
      if (!nativePrefs.manualUpdates) checkAppUpdate(true);
      applyMods(loadModsConfig());
      initFonts();
      mediaStore(undefined, 'background').then(saved => {
        if (saved && !backgroundRequest) setBackground(saved.id, saved.file, true);
      }).catch(() => {});
      injectModPanelButton();
      const obs = new MutationObserver(scheduleInjectUi);
      obs.observe(document.body, { childList: true, subtree: true });
      window.addEventListener('resize', scheduleInjectUi);

      // Fast Discord RPC check (only sends IPC when metadata/play-state actually changes)
      setInterval(() => {
        readMediaSessionMetadata();
        const sig = `${trackState.title}|${trackState.artist}|${trackState.coverUrl}|${trackState.isPlaying}|${Math.round(trackState.duration)}`;
        if (sig !== lastMetaSig) {
          pushDiscordState();
        }
      }, 300);
      setTimeout(pushDiscordState, 800);

      // Load and rotate banners from Node Banner API
      loadAndRenderBanners();
      setInterval(loadAndRenderBanners, 30000);
      bannerRotateTimer = setInterval(() => {
        if (bannerItems.length > 1 && !bannerDismissed) {
          bannerIdx = (bannerIdx + 1) % bannerItems.length;
          renderBannerBar();
        }
      }, 12000);
    }
  });
})();
