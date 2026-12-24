/**
 * @fileoverview Standalone ConclaveHub interactive terminal shell for `/session/:id`.
 * Replaces the legacy Classic UI dependency for embedded and undocked agent terminals.
 */

const base = (window.__CONCLAVEHUB_BASE__ || '').replace(/\/+$/, '');
const pathMatch = location.pathname.match(/\/session\/([^/?#]+)/);
const sessionId =
  (typeof window.__CONCLAVEHUB_SOLO__ === 'string' && window.__CONCLAVEHUB_SOLO__) ||
  (pathMatch ? decodeURIComponent(pathMatch[1]) : '');

const dotEl = document.getElementById('cc-term-dot');
const titleEl = document.getElementById('cc-term-title');
const stageEl = document.getElementById('cc-term-stage');
const barEl = document.getElementById('cc-term-bar');
const ctrlcBtn = document.getElementById('cc-term-ctrlc');
const reconnectBtn = document.getElementById('cc-term-reconnect');

// Hide redundant top bar when embedded compactly via ?embed=1 or ?embed=terminal
const embedParam = new URLSearchParams(location.search).get('embed');
if ((embedParam === '1' || embedParam === 'terminal') && barEl) {
  barEl.style.display = 'none';
}

function setStatus(state, text) {
  if (dotEl) dotEl.className = `cc-term-dot ${state}`;
  if (titleEl) titleEl.textContent = text;
}

function readTheme() {
  const cs = getComputedStyle(document.documentElement);
  const pick = (name, fallbackVar) => cs.getPropertyValue(name).trim() || cs.getPropertyValue(fallbackVar).trim();
  return {
    background: pick('--ui-term-bg', '--ui-chrome'),
    foreground: pick('--ui-dark-text', '--ui-text'),
    cursor: pick('--ui-accent', '--ui-dark-text'),
  };
}

const SCROLLBACK_LINES = 5000;
const FONT_SIZE = 13;
const MIN_FONT_SIZE = 11;
const MAX_FONT_SIZE = 16;
const RESIZE_DEBOUNCE_MS = 200;
/** Wheel or finger travel per mouse report; a CLI moves about 3 rows on each. */
const WHEEL_REPORT_PX = 50;
/** Travel per page key: a whole page on every wheel step would be too fast to read. */
const PAGE_KEY_PX = 200;
/** Time for the CLI to repaint at its new size before the history is read again. */
const REPAINT_SETTLE_MS = 500;

if (!sessionId) {
  setStatus('warn', 'No session id specified');
} else {
  const TerminalCtor = window.Terminal;
  const FitAddonCtor = window.FitAddon?.FitAddon ?? window.FitAddon;
  const term = new TerminalCtor({
    cursorBlink: true,
    scrollback: SCROLLBACK_LINES,
    fontFamily: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
    fontSize: FONT_SIZE,
    theme: readTheme(),
  });
  const fitAddon = FitAddonCtor ? new FitAddonCtor() : null;
  if (fitAddon) term.loadAddon(fitAddon);
  const Unicode11Ctor = window.Unicode11Addon?.Unicode11Addon ?? window.Unicode11Addon;
  if (Unicode11Ctor) {
    try {
      term.loadAddon(new Unicode11Ctor());
      term.unicode.activeVersion = '11';
    } catch {
      /* unicode11 optional */
    }
  }
  term.open(stageEl);

  const clientId = `cc-${Math.random().toString(36).slice(2, 10)}`;
  let ws = null;
  let seq = 0;
  let retryTimer = null;
  let retryMs = 1000;
  let closed = false;
  let resizeTimer = null;
  let reloadTimer = null;
  let snapshotSize = '';
  let historyStale = false;

  // Claude leaves pieces of its old screen in the history when the column count changes (its own redraw, measured).
  // So a resized window keeps the pane's columns and scales the text; columns change only past readable sizes.
  const fitColumns = () => {
    const want = Number(snapshotSize.split('x')[0]);
    term.options.fontSize = FONT_SIZE;
    const natural = fitAddon?.proposeDimensions()?.cols;
    if (want && natural) {
      let size = Math.min(MAX_FONT_SIZE, Math.floor((FONT_SIZE * natural * 2) / want) / 2);
      for (; size >= MIN_FONT_SIZE; size -= 0.5) {
        term.options.fontSize = size;
        const d = fitAddon.proposeDimensions();
        if (!d || d.cols < want) continue;
        // Far more room than text at the largest size: use the width instead.
        if (d.cols > want * 1.25) break;
        term.resize(want, d.rows);
        return;
      }
      term.options.fontSize = FONT_SIZE;
    }
    fitAddon?.fit();
  };

  const sendResize = () => {
    try {
      fitColumns();
    } catch {
      /* hidden container */
    }
    if (ws && ws.readyState === WebSocket.OPEN && term.cols > 0 && term.rows > 0) {
      ws.send(JSON.stringify({ t: 'z', c: term.cols, r: term.rows, v: 'desktop' }));
    }
  };

  const sendInput = (data) => {
    if (!data) return;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ t: 'i', d: data, cid: clientId, seq: ++seq }));
      return;
    }
    void fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}/input`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: data }),
    }).catch(() => {});
  };

  term.onData(sendInput);
  ctrlcBtn?.addEventListener('click', () => sendInput('\x03'));

  // `full=1` reads tmux's rendered history. Without it the server replays the raw byte recording, whose old
  // repaints (each made for the size of that moment) pile up as repeated, broken screens when scrolling up.
  async function loadSnapshot() {
    try {
      const r = await fetch(
        `${base}/api/sessions/${encodeURIComponent(sessionId)}/terminal?full=1&lines=${SCROLLBACK_LINES}`
      );
      if (!r.ok) return false;
      const body = await r.json();
      const d = body?.data;
      if (d?.captureCols && d?.captureRows) {
        snapshotSize = `${d.captureCols}x${d.captureRows}`;
        try {
          term.resize(d.captureCols, d.captureRows);
        } catch {
          /* ignore */
        }
      }
      if (typeof d?.terminalBuffer === 'string' && d.terminalBuffer.length > 0) {
        historyStale = false;
        await new Promise((resolve) => term.write(`\x1bc${d.terminalBuffer}`, resolve));
      }
      return true;
    } catch {
      return false;
    }
  }

  function connect() {
    if (closed) return;
    clearTimeout(retryTimer);
    if (ws) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      ws = null;
    }
    setStatus('', `Connecting to ${sessionId.slice(0, 8)}…`);
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}${base}/ws/sessions/${encodeURIComponent(sessionId)}/terminal?cid=${encodeURIComponent(clientId)}`;
    const sock = new WebSocket(url);
    ws = sock;

    sock.addEventListener('open', async () => {
      retryMs = 1000;
      setStatus('live', `Session ${sessionId.slice(0, 8)}`);
      await loadSnapshot();
      sendResize();
    });

    sock.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.t === 'o' && typeof msg.d === 'string') {
          historyStale = true;
          term.write(msg.d);
        } else if (msg.t === 'zc' && Number.isInteger(msg.c) && Number.isInteger(msg.r)) {
          if (term.cols !== msg.c || term.rows !== msg.r) term.resize(msg.c, msg.r);
          // The repaint for a new size leaves the old screen in xterm's scrollback, so read the history again.
          if (snapshotSize && snapshotSize !== `${msg.c}x${msg.r}`) {
            clearTimeout(reloadTimer);
            reloadTimer = setTimeout(loadSnapshot, REPAINT_SETTLE_MS);
          }
        } else if (msg.t === 'collab-locked') {
          setStatus('warn', msg.reason || `Locked by ${msg.driver || 'driver'}`);
        }
      } catch {
        /* ignore malformed frame */
      }
    });

    sock.addEventListener('close', (ev) => {
      if (closed || ws !== sock) return;
      if (ev.code === 4004) {
        setStatus('warn', 'Session ended or unavailable');
        return;
      }
      if (ev.code === 4003) {
        setStatus('warn', 'Access denied');
        return;
      }
      setStatus('warn', `Disconnected — reconnecting…`);
      retryTimer = setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 2, 10_000);
    });
  }

  reconnectBtn?.addEventListener('click', () => {
    retryMs = 1000;
    connect();
  });

  // tmux skips lines when output is fast, so xterm's own scrollback has gaps: read the real history when the
  // user starts scrolling up from the bottom.
  const refreshHistory = async () => {
    const { viewportY, baseY } = term.buffer.active;
    if (!historyStale || viewportY < baseY) return;
    historyStale = false;
    if (await loadSnapshot()) term.scrollLines(-3);
  };
  // A full-screen CLI (OpenCode, Claude, Codex, pi) keeps its own history and leaves none here, so it gets the wheel
  // as mouse reports. The server strips its mouse mode from the stream and publishes it as `cliMouseTracking`.
  // Codex keeps its history too but asks for no mouse: with nothing to scroll here it gets PageUp/PageDown.
  const pagesCli = () => window.__CONCLAVEHUB_PAGE_KEYS__ === true && term.buffer.active.baseY < term.rows;
  let cliScrolls = false;
  let cliScrollsAt = 0;
  const readCliScrolls = async () => {
    if (Date.now() - cliScrollsAt < 3000) return;
    cliScrollsAt = Date.now();
    const r = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}`).catch(() => null);
    const body = r?.ok ? await r.json().catch(() => null) : null;
    if (body) cliScrolls = !!(body.data ?? body).cliMouseTracking;
  };
  let pending = 0;
  // Without a sequence number: a lost scroll step must not be sent again later.
  const sendScroll = (d) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ t: 'i', d }));
  const scrollCli = (px, x, y) => {
    if (!cliScrolls) {
      pending += px / PAGE_KEY_PX;
      if (Math.abs(pending) < 1) return;
      sendScroll(pending < 0 ? '\x1b[5~' : '\x1b[6~');
      pending = 0;
      return;
    }
    const box = term.element.querySelector('.xterm-screen').getBoundingClientRect();
    const cell = (at, size, count) => Math.min(count, Math.max(1, Math.ceil((at / size) * count)));
    const col = cell(x - box.left, box.width, term.cols);
    const row = cell(y - box.top, box.height, term.rows);
    pending += px / WHEEL_REPORT_PX;
    const n = Math.min(5, Math.floor(Math.abs(pending)));
    const report = `\x1b[<${pending < 0 ? 64 : 65};${col};${row}M`;
    if (n) pending = 0;
    if (n) sendScroll(report.repeat(n));
  };
  void readCliScrolls();
  // Capture phase: with old rows in its own buffer xterm would take the wheel first.
  stageEl.addEventListener(
    'wheel',
    (ev) => {
      void readCliScrolls();
      if (!(cliScrolls || pagesCli()) || ev.shiftKey || !ev.deltaY) {
        if (ev.deltaY < 0) void refreshHistory();
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      scrollCli(ev.deltaY * [1, 33, 400][ev.deltaMode], ev.clientX, ev.clientY);
    },
    { capture: true, passive: false }
  );
  let touchY = null;
  stageEl.addEventListener(
    'touchstart',
    (ev) => {
      touchY = ev.touches.length === 1 ? ev.touches[0].clientY : null;
      void readCliScrolls();
    },
    { capture: true, passive: true }
  );
  stageEl.addEventListener(
    'touchmove',
    (ev) => {
      if (!cliScrolls && !pagesCli()) return void refreshHistory();
      if (touchY === null) return;
      const { clientX, clientY } = ev.touches[0];
      scrollCli(touchY - clientY, clientX, clientY);
      touchY = clientY;
      ev.preventDefault();
      ev.stopPropagation();
    },
    { capture: true, passive: false }
  );

  // One resize after a drag or animation ends, not one per frame: every width change makes the CLI repaint.
  const ro = new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(sendResize, RESIZE_DEBOUNCE_MS);
  });
  ro.observe(stageEl);
  window.addEventListener('beforeunload', () => {
    closed = true;
    ro.disconnect();
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
  });

  connect();
}
