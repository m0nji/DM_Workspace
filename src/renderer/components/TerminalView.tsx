import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Terminal } from '@xterm/xterm';
import type { ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { SerializeAddon } from '@xterm/addon-serialize';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import { remoteConnKey, useStore } from '../store';
import { getTheme } from '../../shared/themes';
import { createActivityContentObserver } from '../terminal/activity-content';
import { createPaneActivity } from '../pane-activity';
import { registerSearch, unregisterSearch } from '../search-registry';
import {
  registerAgentEnd, unregisterAgentEnd, registerTerminal, unregisterTerminal, clearTerminal, clearTerminals, refreshTerminalLayoutAfterCommit,
  registerTerminalFocus, unregisterTerminalFocus,
  registerTerminalLayoutRefresh, unregisterTerminalLayoutRefresh, registerTerminalRepaint, unregisterTerminalRepaint,
  registerTerminalInputTracking, unregisterTerminalInputTracking, trackTerminalInput
} from '../terminal-registry';
import { parseOsc7, parseOsc9 } from '../../shared/osc-cwd';
import { stripTrailingWhitespace, selectionAsCommand } from '../../shared/copy-text';
import { collectPaneIds } from '../../shared/layout-tree';
import { agentResetPlan, liveResetEntries } from '../agent-reset';
import { builtinAgentProfile } from '../../shared/agent-profiles';
// Eigenständige Terminal-Belange: jedes Modul hält Auf- und Abbau beieinander
// und gibt seinen Disposer zurück (siehe die Disposer-Liste im Mount-Effect).
import { registerE2EHooks } from '../terminal/e2e-hooks';
import { resizeConptyTerminal } from '../terminal/conpty-resize';
import { attachLinkHandling, canOpenInBrowser, type LinkHandling } from '../terminal/links';
import { attachClipboardShortcuts } from '../terminal/clipboard';
import { attachFileDrop } from '../terminal/file-drop';
import { attachClickToMove } from '../terminal/click-to-move';
import { attachMouseSelectionGuard } from '../terminal/mouse-selection-guard';
import { PSREADLINE_CLEAR_SCREEN_SEQUENCE, PSREADLINE_HEAL_SEQUENCE } from '../../shared/psreadline-heal';
import { conptyClearSequence, cursorLineRows } from '../../shared/conpty-clear';
import { promptMarkerDecision, type AgentBootLaunch } from '../../shared/agent-boot-prompt';
import {
  STUCK_MODE_RESET,
  sanitizeRestoredScrollback,
  parkRestoredHistory
} from '../../shared/terminal-reset';
import { ContextMenu, type MenuItem } from './ContextMenu';
import { ConfirmDialog } from './ConfirmDialog';
import { RemotePaneBar } from './RemotePaneBar';
import { describeIpcError } from '../ipc-error';
import { parseRemotePaneKey, remoteScopeFromKey } from '../../shared/remote-pane-key';
import { isPaneWritable } from '../store';
import type { SpawnTarget } from '../../shared/types';
import { TERMINAL_FONT_SIZE_DEFAULT } from '../../shared/types';
import { createResizeScheduler } from '../resize-scheduler';
import { createSaveScheduler, type SaveScheduler } from '../save-scheduler';
import {
  createPaneAutoTitleTracker, DMWS_PROMPT_OSC, isPromptPayload
} from '../../shared/pane-auto-title';

interface Props { paneId: string; cwd: string; active?: boolean; }

// Scrollback kept in the live xterm buffer AND exported by the serializer (the
// two must match: serializing more than the buffer holds is pointless, less
// would silently drop restorable history). Also caps scrollback.json growth.
const SCROLLBACK_LINES = 1000;

// Backoff for re-acquiring WebGL after a context loss when creation fails.
// Chromium blocks new WebGL contexts for ~2 min after repeated GPU-process
// crashes; the cap keeps the pane at most this long on the DOM renderer once
// the block lifts.
const WEBGL_RETRY_MIN_MS = 2000;
const WEBGL_RETRY_MAX_MS = 15_000;

// Remove the legacy in-buffer notice; new notices live in the translated UI.
const RESTORE_MARKER_TEXT = 'vorherige Sitzung wiederhergestellt (Prozess neu gestartet)';


// The translucent terminal background as an rgba() string (opacity baked into the
// alpha so a translucent terminal reveals the window vibrancy). This is painted as
// a CSS backdrop *behind* the canvas — see bgColor's use in syncBackgrounds. The
// background can be overridden (customBg).
function bgColor(themeId: string, opacity: number, customBg?: string): string {
  const t = getTheme(themeId);
  const a = Math.min(1, Math.max(0, opacity));
  const bgHex = customBg ?? t.background;
  const m = /^#?([0-9a-f]{6})$/i.exec(bgHex.trim());
  if (!m) return bgHex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

// Build an xterm ITheme from a theme id + opacity. The background is the themed
// colour with opacity baked into the alpha (so a translucent terminal reveals the
// window vibrancy). The WebGL renderer paints this; keeping it opaque (alpha-baked,
// not fully transparent) is required — a fully transparent canvas makes the WebGL
// renderer draw written cells with an opaque-black background (visible boxes).
function buildTheme(themeId: string, opacity: number, customBg?: string): ITheme {
  const t = getTheme(themeId);
  const [
    black, red, green, yellow, blue, magenta, cyan, white,
    brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite
  ] = t.ansi;
  return {
    background: bgColor(themeId, opacity, customBg), foreground: t.foreground, cursor: t.cursor,
    // Thin, macOS-like overlay scrollbar slider (xterm v6 fades it when idle).
    scrollbarSliderBackground: 'rgba(190, 190, 190, 0.4)',
    scrollbarSliderHoverBackground: 'rgba(190, 190, 190, 0.55)',
    scrollbarSliderActiveBackground: 'rgba(190, 190, 190, 0.7)',
    black, red, green, yellow, blue, magenta, cyan, white,
    brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite
  };
}

// FitAddon rounds the terminal to a whole number of rows, so the host is usually
// a little taller than rows×cellHeight. The WebGL renderer paints that leftover
// slack as opaque black (an opaque compositing layer the DOM background can't show
// through), which is the black bar seen at the bottom of every pane. We fix it by
// pinning the host to an exact multiple of the cell height after each fit, so the
// WebGL region has no uncovered slack; the few remaining pixels live in the host
// wrapper below it (plain CSS, no WebGL) which we paint with the themed background
// so they blend in. We also set the viewport background for the DOM-renderer
// fallback path, which xterm normally themes itself but only for that renderer.
function syncBackgrounds(host: HTMLElement | null, background: string | undefined): void {
  if (!host || !background) return;
  const vp = host.querySelector('.xterm-viewport') as HTMLElement | null;
  if (vp) vp.style.backgroundColor = background;
  // The wrapper holds the sub-cell slack strip below the pinned host.
  if (host.parentElement) host.parentElement.style.backgroundColor = background;
}

export function TerminalView({ paneId, cwd, active = true }: Props): React.JSX.Element {
  const { t } = useTranslation();
  // Remote-Pane? Der namespaced Schlüssel trägt Server/Projekt/Server-Pane in
  // sich (shared/remote-pane-key.ts); für die Lebenszeit der Pane konstant.
  const remoteRef = parseRemotePaneKey(paneId);
  // Der Mount-Effect läuft bewusst nur einmal pro Pane, schreibt aber eine
  // übersetzte Meldung (Prozess beendet). Nähme er `t` in die Deps, würde ein
  // Sprachwechsel zur Laufzeit das Terminal disposen und die Shell neu starten —
  // ungleich schlimmer als der Fehler, den es behebt. Über die Ref liest er
  // stattdessen immer die aktuelle Übersetzungsfunktion.
  const tRef = useRef(t);
  tRef.current = t;
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  // The pane holds a WebGL/GPU context only while its workspace is active. Electron
  // caps live WebGL contexts (~16); one per mounted-but-hidden pane would exhaust
  // them and force xterm to drop the oldest context. syncWebgl disposes the addon
  // when the workspace goes inactive and recreates it on return. The xterm buffer
  // stays in memory either way, so no output is lost and the DOM renderer (xterm's
  // fallback, same path used on context loss) covers the hidden pane.
  const webglRef = useRef<WebglAddon | null>(null);
  const linksRef = useRef<LinkHandling | null>(null);
  const webglFailedRef = useRef(false); // first creation threw (no GL at all) — stop retrying
  // Once a pane has had WebGL, a later failure is transient (GPU still waking up)
  // and must not switch the pane to the DOM renderer for good.
  const webglEverRef = useRef(false);
  // Pending re-acquire timer after a context loss, plus a short-window loss counter
  // so a genuinely dead GPU can't spin re-creating contexts forever (see onContextLoss).
  const webglRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const webglLossRef = useRef({ count: 0, last: 0 });
  const webglRetryDelayRef = useRef(WEBGL_RETRY_MIN_MS);
  const activeRef = useRef(active);
  // The mount effect owns the scheduler; the active effect steers its cadence.
  const saveSchedulerRef = useRef<SaveScheduler | null>(null);
  const fontSize = useStore((s) => s.settings.terminalFontSize ?? TERMINAL_FONT_SIZE_DEFAULT);
  const themeId = useStore((s) => s.settings.themeId);
  const opacity = useStore((s) => s.settings.terminalOpacity);
  const customBg = useStore((s) => s.settings.terminalBackground);
  const setPaneStatus = useStore((s) => s.setPaneStatus);
  const setSearchOpen = useStore((s) => s.setSearchOpen);
  const requestClosePane = useStore((s) => s.requestClosePane);
  const [atBottom, setAtBottom] = useState(true);
  const [startError, setStartError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [exited, setExited] = useState<number | null>(null);
  const [historyRestored, setHistoryRestored] = useState(false);
  const retryStartRef = useRef<(() => void) | null>(null);
  // link: the terminal link under the pointer when the menu opened, if any.
  const [menu, setMenu] = useState<{ x: number; y: number; link: string | null } | null>(null);
  // Snapshot the affected pane ids and the agentResetPlan at the moment the
  // dialog opens: it drives both the counts shown in the message and exactly
  // which panes get a reset command on confirm, so a state change while the
  // dialog is open (e.g. an agent finishing) can't silently change the plan
  // the user is looking at.
  const [confirmClearAll, setConfirmClearAll] = useState<{ paneIds: string[]; plan: ReturnType<typeof agentResetPlan> } | null>(null);
  const [confirmSingleReset, setConfirmSingleReset] = useState<{ paneId: string; command: string; name: string } | null>(null);

  // Acquire or release the WebGL renderer to match whether this pane should hold a
  // GPU context (see webglRef comment). Idempotent: re-acquiring an existing
  // context, or releasing a missing one, is a no-op. Called from the mount effect
  // (initial state) and from the active effect (on workspace switch).
  const syncWebgl = useCallback((shouldHave: boolean): void => {
    const term = termRef.current;
    if (!term || window.api.disableWebgl || webglFailedRef.current) return;
    const retryLater = (delayMs: number): void => {
      if (webglRetryRef.current) clearTimeout(webglRetryRef.current);
      webglRetryRef.current = setTimeout(() => {
        webglRetryRef.current = null;
        if (activeRef.current) syncWebgl(true);
      }, delayMs);
    };
    if (shouldHave && !webglRef.current) {
      let created: WebglAddon | null = null;
      try {
        const addon = new WebglAddon();
        created = addon;
        // Context loss (GPU sleep/reset/switch) frees the context: drop the addon so
        // xterm falls back to the DOM renderer — then re-acquire WebGL automatically
        // after a short settle delay, so the pane doesn't stay stuck on the slow DOM
        // renderer (sluggish scroll + different scrollbar) until the next workspace
        // switch or restart. Bounded: if losses keep recurring back-to-back the GPU
        // is genuinely gone, so we stop retrying and stay on the DOM renderer.
        addon.onContextLoss(() => {
          addon.dispose();
          if (webglRef.current === addon) webglRef.current = null;
          const now = Date.now();
          const loss = webglLossRef.current;
          loss.count = now - loss.last < 10_000 ? loss.count + 1 : 1;
          loss.last = now;
          if (loss.count > 5) return; // repeated immediate losses → give up
          retryLater(1000);
        });
        term.loadAddon(addon);
        webglRef.current = addon;
        webglRetryDelayRef.current = WEBGL_RETRY_MIN_MS;
        // The DOM renderer (used while the pane was hidden, e.g. during standby)
        // measures cells differently: WebGL floors the device-pixel width, DOM
        // does not. cols/rows and the pinned host height are still those of the
        // previous renderer, so TUI footers land in the wrong place until the next
        // resize. Refit once the new renderer is in place; an unchanged grid sends
        // no pty:resize. The very first acquire runs at mount, before the initial
        // fit, and needs none.
        if (webglEverRef.current) refreshTerminalLayoutAfterCommit(paneId);
        webglEverRef.current = true;
      } catch {
        // loadAddon registers the addon before activate() throws — unregister it.
        created?.dispose();
        if (!webglEverRef.current && webglLossRef.current.last === 0) {
          webglFailedRef.current = true; // no GL context available at all — don't retry
          return;
        }
        // Re-acquire after a context loss or a standby failed: after repeated
        // GPU-process crashes, or while the GPU is still waking up, Chromium
        // refuses new WebGL contexts for a while. Keep retrying
        // with backoff so the pane returns to WebGL once the block lifts instead
        // of scrolling on the DOM renderer until the app restarts.
        const delay = webglRetryDelayRef.current;
        webglRetryDelayRef.current = Math.min(delay * 2, WEBGL_RETRY_MAX_MS);
        retryLater(delay);
      }
    } else if (!shouldHave && webglRef.current) {
      webglRef.current.dispose();
      webglRef.current = null;
    }
  }, [paneId]);

  useEffect(() => {
    const host = hostRef.current!;
    let disposed = false;
    let historyLoaded = false;
    let processEnded = false;
    // Im Effect neu abgeleitet (statt remoteRef aus dem Render zu schließen):
    // der Effect hängt bewusst nur an paneId, und der Schlüssel bestimmt das
    // Ziel vollständig.
    const remote = parseRemotePaneKey(paneId);
    const localWindows = !remote && window.api.platform === 'win32';
    const term = new Terminal({
      // ConPTY keeps rows in scrollback on resize. xterm must use the same
      // policy; keep modern Windows reflow enabled using the actual OS build.
      ...(localWindows ? { windowsPty: { backend: 'conpty' as const, buildNumber: window.api.windowsBuild } } : {}),
      fontFamily: 'Menlo, "Cascadia Mono", monospace',
      fontSize: useStore.getState().settings.terminalFontSize ?? TERMINAL_FONT_SIZE_DEFAULT,
      allowTransparency: true,
      theme: buildTheme(
        useStore.getState().settings.themeId,
        useStore.getState().settings.terminalOpacity,
        useStore.getState().settings.terminalBackground
      ),
      cursorBlink: true,
      scrollback: SCROLLBACK_LINES,
      // xterm's native alt-click only ever emits ←/→ and models the prompt as
      // one wrapped logical line, so it can't reach another line of a multi-line
      // editor. Disable it; the custom mouseup handler below handles ↑/↓ too.
      altClickMovesCursor: false,
      // While a TUI (Codex, Claude Code) tracks the mouse, xterm forces a
      // selection with Shift on Windows/Linux but only with Option on macOS, and
      // only with this flag. Without it the Mac had no way to select there.
      macOptionClickForcesSelection: true
    });
    termRef.current = term;
    // Jeder attach*/register* unten gibt seinen eigenen Disposer zurück und legt
    // ihn hier ab; das Cleanup ruft die Liste rückwärts auf. Vorher stand jeder
    // Teardown-Schritt einzeln am Ende des Effects, teils 400 Zeilen von seinem
    // Setup entfernt — genau so gingen zwei der drei e2e-Hooks verloren.
    const disposers: Array<() => void> = [];

    disposers.push(registerE2EHooks(paneId, term));

    const fit = new FitAddon();
    term.loadAddon(fit);
    const search = new SearchAddon();
    term.loadAddon(search);
    registerSearch(paneId, search);
    const serializeAddon = new SerializeAddon();
    term.loadAddon(serializeAddon);
    term.open(host);

    const autoTitleTracker = createPaneAutoTitleTracker({
      onTitle: (title) => useStore.getState().setPaneAutoTitle(paneId, title),
      onAgent: (agent) => useStore.getState().setPaneDetectedAgent(paneId, agent)
    });

    // GPU renderer. xterm's default DOM renderer chokes on high-throughput
    // streaming output (e.g. an active Claude Code session) and on scrolling
    // through a large buffer, which shows up as visible lag. WebGL fixes that.
    // Only acquired while the workspace is active (see syncWebgl); failures fall
    // back to the DOM renderer rather than crash.
    syncWebgl(activeRef.current);

    // Clicking a link opens the right-hand preview panel instead of the OS browser;
    // right-clicking one offers the browser via the context menu.
    const links = attachLinkHandling(term, { paneId, spawnCwd: cwd });
    linksRef.current = links;
    disposers.push(() => { links.dispose(); if (linksRef.current === links) linksRef.current = null; });

    // Track whether the viewport is scrolled to the bottom (controls the
    // floating scroll-to-bottom button). baseY is the topmost scrollback row;
    // viewportY === baseY means we are at the bottom.
    const updateAtBottom = (): void => {
      const b = term.buffer.active;
      setAtBottom(b.viewportY >= b.baseY);
    };
    const scrollDisp = term.onScroll(updateAtBottom);

    // Shift+wheel always scrolls the viewport — even while a program has mouse
    // tracking enabled, where xterm otherwise reports wheel events to the
    // program instead of scrolling. A guaranteed manual escape from a hijacked
    // wheel (matching iTerm2/GNOME Terminal); plain wheel behavior is unchanged.
    // Ctrl+wheel stays reserved for UI zoom, Alt/Meta for programs.
    term.attachCustomWheelEventHandler((e) => {
      if (!e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.deltaY === 0) return true;
      const lines = Math.max(1, Math.round(Math.abs(e.deltaY) / 40));
      term.scrollLines(e.deltaY < 0 ? -lines : lines);
      return false;
    });

    // Live cwd reporting from the shell: OSC 9;9 (PowerShell) or OSC 7 (POSIX).
    // Update the pane title via the store; return true to mark the OSC handled.
    const reportCwd = (path: string | null): boolean => {
      if (path) useStore.getState().setPaneCwd(paneId, path);
      return true;
    };
    term.parser.registerOscHandler(9, (data) => reportCwd(parseOsc9(data)));
    term.parser.registerOscHandler(7, (data) => reportCwd(parseOsc7(data)));
    // Heilung der PSReadLine-Eingabespalte nach einer Verbreiterung.
    //
    // PSReadLine 2.0.0 rechnet bei jeder Konsolengrößenänderung
    // `_initialX %= BufferWidth`. War das PTY dabei schmaler als der Prompt
    // lang ist, bleibt die Spalte dauerhaft falsch und jede Eingabe wird
    // mitten in den Prompt gezeichnet. Nur `InvokePrompt()` repariert das; der
    // Bootstrap legt es auf F24, wir drücken die Taste danach für den Nutzer
    // (siehe src/shared/psreadline-heal.ts und den Plan im docs-Ordner).
    //
    // Drei Bedingungen, alle notwendig:
    //  * win32 und lokal — die Bytes sind win32-input-mode. Conhost verwirft
    //    ein unbekanntes CSI still, eine POSIX-Pty hat aber gar keinen Parser
    //    dafür und würde sie als getippt in die Kommandozeile schreiben.
    //  * Die Pane hat den privaten Prompt-Marker mit unserem Nonce gezeigt.
    //    Auf win32 bekommt nur powershell/pwsh den Bootstrap (siehe
    //    shellArgs) — der Marker IST also der Beleg, dass hier eine
    //    PowerShell mit gebundenem F24 sitzt.
    //  * Seit diesem Marker wurde keine Zeile abgeschickt. Nur dann kann ein
    //    Programm laufen, das die Bytes statt PSReadLine abbekäme.
    const healEnabled = !remote && window.api.platform === 'win32';
    // Die Heilung muss dem Resize folgen, nicht ihm vorauslaufen: InvokePrompt
    // liest Console.CursorLeft, und vor dem Reflow steht der noch auf der
    // umgebrochenen Position. Umgekehrt darf die Verzögerung nicht in die Nähe
    // menschlicher Reaktionszeit kommen — wer nach dem Ziehen sofort tippt,
    // soll nicht doch in den kaputten Prompt schreiben. Beides zusammen ist
    // eine kurze Frist: das Resize geht als IPC raus und wird im Main synchron
    // an ResizePseudoConsole durchgereicht, die Tastenbytes nehmen danach
    // denselben Weg.
    const HEAL_DELAY_MS = 30;
    let promptArmed = false;
    let healTimer: ReturnType<typeof setTimeout> | null = null;
    // Pending shell-side "Clear Window" (see clearBuffer): armed when F23 is
    // sent, settled by the next prompt marker, else the fallback runs.
    const SHELL_CLEAR_TIMEOUT_MS = 1000;
    let shellClearTimer: ReturnType<typeof setTimeout> | null = null;
    // Set right before a queued agent profile is spawned into this (brand new)
    // pane and updated by the spawn result; see the OSC prompt handler below
    // and shared/agent-boot-prompt.ts for why it exists.
    let agentBootLaunch: AgentBootLaunch | null = null;
    // User input and programmatic commands must retire the same prompt state.
    const trackInput = (data: string): void => {
      // Erst das Absenden einer Zeile kann ein Programm starten, das die Bytes
      // der Heilung abbekäme. Eine angefangene Eingabe ist harmlos: dort liegt
      // PSReadLine noch selbst am Ruder und zeichnet sie nach InvokePrompt an
      // der korrigierten Spalte neu — genau der Fall, für den die Heilung da
      // ist. Bis zum nächsten Prompt-Marker bleibt sie danach aus.
      if (/[\r\n]/.test(data)) {
        promptArmed = false;
        if (healTimer !== null) { clearTimeout(healTimer); healTimer = null; }
        // 'running' heißt nur: seit dem letzten Prompt wurde eine Zeile
        // abgeschickt. NICHT: hier arbeitet gerade etwas. Der Unterschied ist
        // gemessen, an echten Claude- und Codex-Sitzungen: startet die Zeile ein
        // interaktives Unterprogramm — Agent, ssh, REPL, tmux —, druckt das
        // seinen eigenen Prompt, aber nie unseren Marker (Multiplexer schlucken
        // den privaten OSC zusätzlich, siehe den Handler oben). Der Zustand
        // bleibt dann bis zum Ende dieses Programms stehen, obwohl der Agent
        // längst auf Eingabe wartet.
        //
        // Deshalb wertet pane-busy.ts nur 'atPrompt' als Auskunft und lässt
        // sonst die Ausgabe entscheiden. Wer diesen Melder liest, darf ihn also
        // nicht als „läuft" verstehen — er ist die Gegenprobe zu 'atPrompt'.
        useStore.getState().setPaneShell(paneId, 'running');
      }
      autoTitleTracker.onInput(data);
    };
    registerTerminalInputTracking(paneId, trackInput);
    const scheduleHeal = (): void => {
      if (!healEnabled) return;
      if (healTimer !== null) clearTimeout(healTimer);
      healTimer = setTimeout(() => {
        healTimer = null;
        if (!promptArmed) return;
        // Bewusst ohne autoTitleTracker/activity: das sind synthetische Bytes,
        // kein Nutzer-Input. Der Marker, den InvokePrompt danach erneut
        // ausgibt, trifft eine Pane am leeren Prompt — der Titel ist dort
        // ohnehin schon leer, das Re-Arming ist also folgenlos.
        window.api.input({ paneId, data: PSREADLINE_HEAL_SEQUENCE });
      }, HEAL_DELAY_MS);
    };

    // A private marker emitted only by DM Workspace's LOCAL shell hook. Unlike
    // OSC 7, it is not forwarded by a remote SSH shell, so it safely tells the
    // title tracker when a command ended and the local prompt is ready again.
    term.parser.registerOscHandler(DMWS_PROMPT_OSC, (data) => {
      // Only a marker carrying this launch's nonce counts: the sequence is
      // plain bytes in the output stream, so without that check any program —
      // or the remote end of an ssh session — could print it and re-arm title
      // capture for the next line the user types (a sudo password).
      if (isPromptPayload(data, window.api.promptNonce)) {
        autoTitleTracker.onShellPrompt();
        // A pane freshly spawned for an agent shows its shell's own first,
        // ordinary boot prompt before the queued launch command has even been
        // read by the shell — checkAgentRequirements and agents.prepare() can
        // still be in flight (or their IPC round-trip merely still settling)
        // when this marker's xterm parsing catches up. Reporting it as "shell"
        // to the main process would retire the agent registration moments
        // after it is created, marking the session ended before it started.
        // Exactly one such boot prompt exists per spawn (nothing can run in a
        // shell that does not exist yet); once consumed, every further marker
        // reports normally.
        const decision = promptMarkerDecision(agentBootLaunch);
        agentBootLaunch = null;
        if (decision.reportShellReturn) window.api.agentShellReturned(paneId);
        // Ab hier steht ein leerer lokaler Prompt — der einzige Zustand, in dem
        // die Heilung gefahrlos gesendet werden darf. Nicht aber, wenn der
        // Agent schon gestartet ist: dann läse er die Heilungsbytes.
        promptArmed = decision.shell === 'atPrompt';
        // A shell-side clear just redrew its prompt: the console buffer is
        // empty, drop our scrollback to match and persist the cleared state.
        if (shellClearTimer !== null) {
          clearTimeout(shellClearTimer);
          shellClearTimer = null;
          term.write('\x1b[3J', flushSave);
        }
        // Zusätzlich melden, damit die Navigation es sehen kann. promptArmed
        // bleibt lokal, weil die Heilung es synchron braucht; hier wird nur
        // gemeldet, nicht abgeleitet — was der Zustand bedeutet, entscheidet
        // shared/pane-busy.ts.
        useStore.getState().setPaneShell(paneId, decision.shell);
        // The local prompt is on screen, so no full-screen program owns the
        // terminal: an alt screen or mouse tracking still active here is stale —
        // left behind by a TUI that crashed or was killed (e.g. by an app
        // update mid-session) — and hijacks the wheel so the pane can't scroll.
        // Clear it automatically instead of waiting for a manual context-menu
        // "Reset terminal". Multiplexers (tmux, screen, zellij) swallow this
        // private OSC from inner shells, so it never fires while they hold the
        // terminal with mouse tracking legitimately on.
        if (term.buffer.active.type === 'alternate' || term.modes.mouseTrackingMode !== 'none') {
          term.write(STUCK_MODE_RESET);
        }
      }
      return true;
    });

    // Activity follows rendered content changes; redraw traffic alone is not work.
    const activity = createPaneActivity({
      onChange: (status) => setPaneStatus(paneId, status),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
    });
    disposers.push(attachClipboardShortcuts(host, term, {
      paneId,
      onInput: () => activity.onInput()
    }));

    disposers.push(attachFileDrop(host, term, {
      onInput: () => activity.onInput()
    }));

    disposers.push(attachClickToMove(host, term, {
      paneId,
      plainClickEnabled: () => useStore.getState().settings.clickMovesCursor ?? false,
      onInput: () => activity.onInput()
    }));

    disposers.push(attachMouseSelectionGuard(host, term));

    const safeFit = (): boolean => {
      // Clear any previous pin so we measure (and fit to) the full wrapper height,
      // then pin the host to the exact rendered rows height. fit.fit() makes xterm
      // set .xterm-screen's height to rows×cellHeight synchronously, so reading it
      // back is reliable even before the first WebGL render. Pinning leaves the
      // WebGL region with no uncovered slack to paint black (see syncBackgrounds).
      host.style.height = '';
      host.style.width = '';
      // Observers must interpret cursor movements in the driver's grid, even
      // when their own pane is smaller or hidden. Only the driver may fit.
      const conn = remote ? useStore.getState().remote[remoteConnKey(remote.serverId, remote.scopeKey)] : undefined;
      const remotePane = conn?.panes.find(p => p.paneId === remote?.remotePaneId);
      const observing = !!remote && !isPaneWritable(useStore.getState(), paneId);
      host.parentElement?.classList.toggle('remote-observer', observing);
      if (observing) {
        if (!remotePane) return false;
        term.resize(remotePane.cols, remotePane.rows);
        const screen = host.querySelector<HTMLElement>('.xterm-screen');
        if (screen?.offsetHeight) host.style.height = `${screen.offsetHeight}px`;
        if (screen?.offsetWidth) host.style.width = `${screen.offsetWidth}px`;
        return true;
      }
      if (host.clientWidth <= 0 || host.clientHeight <= 0) return false;
      if (localWindows) {
        const size = fit.proposeDimensions();
        if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) return false;
        resizeConptyTerminal(term, size.cols, size.rows);
      } else {
        fit.fit();
      }
      const screen = host.querySelector('.xterm-screen') as HTMLElement | null;
      if (screen && screen.offsetHeight > 0) host.style.height = `${screen.offsetHeight}px`;
      return true;
    };

    // Persist the *rendered* terminal buffer (text + colors) rather than the raw
    // PTY byte stream, so a restart replays clean, reflowable history instead of
    // control-character garbage. excludeModes/excludeAltBuffer are essential:
    // without them serialize() appends the live DECSET modes (mouse tracking,
    // bracketed paste, focus reporting) and any active alternate-screen frame,
    // and replaying those on restart poisons the fresh pane — stuck in the alt
    // screen with a hijacked wheel, the "restored session can't scroll" bug.
    // Live gelesen statt über eine Effect-Dependency: der Mount-Effect hängt an
    // [paneId], eine zusätzliche Dependency würde bei jedem Umschalten das
    // Terminal neu aufbauen und den laufenden Prozess killen. Gleiches Muster
    // wie plainClickEnabled weiter oben.
    // Remote-Panes speichern keinen lokalen Verlauf: ihr Scrollback kommt beim
    // (Re-)Subscribe vom Server (Seq-Resume) — eine lokale Kopie würde beim
    // nächsten Start doppelt replayed.
    const historyEnabled = (): boolean =>
      !remote && useStore.getState().settings.restoreTerminalHistory !== false;

    const doSave = (): void => {
      // Vor dem serialize(): der Aufruf läuft den kompletten Puffer ab, und das
      // Ergebnis würde im Main-Prozess ohnehin verworfen.
      if (!historyEnabled() || !historyLoaded) return;
      const data = serializeAddon.serialize({
        scrollback: SCROLLBACK_LINES,
        excludeModes: true,
        excludeAltBuffer: true
      });
      // Never persist the restore separator — serialize captures the rendered
      // buffer, so without this each restart's separator would be saved and they
      // would accumulate across restarts.
      const cleaned = data.split('\n').filter((line) => !line.includes(RESTORE_MARKER_TEXT)).join('\n');
      window.api.saveScrollback(paneId, cleaned);
    };
    // Serialize walks the whole buffer on the renderer thread, so hidden panes
    // save on a slow cadence (plus once when their workspace is switched away)
    // instead of every second — see save-scheduler.ts.
    const saveScheduler = createSaveScheduler({ save: doSave });
    saveScheduler.setActive(activeRef.current);
    saveSchedulerRef.current = saveScheduler;
    const flushSave = (): void => saveScheduler.flush();

    // Wipe the buffer (scrollback + viewport), keeping the current prompt line as
    // the new first line, then persist immediately so a restart doesn't replay
    // the history we just cleared. Driven from the context menu via the registry.
    // A local Windows pane keeps the prompt on its row instead: ConPTY still
    // thinks it is there and would paint the next keystroke on that row — see
    // shared/conpty-clear.ts.
    //
    // Better still, at a PowerShell prompt the shell clears ConPTY's copy
    // itself (F23, see PSREADLINE_CLEAR_SCREEN_CHORD) — otherwise the next resize
    // would repaint the old content. The prompt marker the redrawn prompt emits
    // confirms it (see the OSC handler); only the scrollback is left for us.
    // Same gating as the heal: without a marker nobody bound F23.
    const clearBuffer = (): void => {
      if (remote || window.api.platform !== 'win32') {
        term.clear();
        flushSave();
        return;
      }
      if (promptArmed) {
        if (shellClearTimer !== null) clearTimeout(shellClearTimer);
        shellClearTimer = setTimeout(() => {
          shellClearTimer = null;
          clearKeepingPromptRow();
        }, SHELL_CLEAR_TIMEOUT_MS);
        window.api.input({ paneId, data: PSREADLINE_CLEAR_SCREEN_SEQUENCE });
        return;
      }
      clearKeepingPromptRow();
    };
    const clearKeepingPromptRow = (): void => {
      const buf = term.buffer.active;
      const [top, bottom] = cursorLineRows(
        buf.cursorY, term.rows, (row) => buf.getLine(buf.baseY + row)?.isWrapped ?? false
      );
      term.write(conptyClearSequence(top, bottom, term.rows, term.cols), flushSave);
    };
    registerTerminal(paneId, clearBuffer);
    registerTerminalFocus(paneId, () => term.focus());

    const contentActivity = createActivityContentObserver(term, () => {
      if (!disposed && !processEnded) activity.onOutput();
    }, () => activeRef.current);
    disposers.push(() => contentActivity.dispose());

    // Attach listeners BEFORE spawning so the shell's first prompt is never missed.
    const offData = window.api.onData(paneId, (data) => {
      term.write(data, () => { updateAtBottom(); contentActivity.output(); });
      if (historyEnabled()) saveScheduler.schedule();
    });
    let agentExitReceived: (() => void) | null = null;
    const offExit = window.api.onExit(paneId, (exitCode) => {
      processEnded = true;
      // Remote session lifecycle remains server-owned; a later server restart
      // must not leave its reattached terminal with input disabled locally.
      if (!remote) {
        setExited(exitCode);
        term.options.disableStdin = true;
      }
      activity.reset();
      useStore.getState().setPaneAutoTitle(paneId, '');
      // Eine tote Pane arbeitet nicht mehr. Ohne das bliebe der zuletzt
      // gemeldete Zustand stehen — bei einem Prozess, der mitten in einem
      // Kommando stirbt, also 'running', und der Indikator hinge für immer.
      // 'unknown' statt 'atPrompt': es gibt keinen Prompt mehr, der Rückfall
      // auf die Heuristik ist hier die ehrlichere Aussage.
      useStore.getState().setPaneShell(paneId, 'unknown');
      // tRef statt t: die Meldung erscheint in der Sprache, die beim Beenden des
      // Prozesses eingestellt ist — nicht in der, die beim Mount der Pane galt.
      term.write(`\r\n[${tRef.current('terminal.processExited', { code: exitCode })}]\r\n`);
      agentExitReceived?.();
    });
    const inputDisp = term.onData((data) => {
      // Driver-Gating: Ohne Schreibrecht wird Input einer Remote-Pane lokal
      // verworfen (der Server lehnt ihn ohnehin ab) — so tippt niemand
      // "ins Leere" mit sichtbarer Verzögerung bis zur Server-Ablehnung.
      if (remote && !isPaneWritable(useStore.getState(), paneId)) return;
      trackInput(data);
      window.api.input({ paneId, data });
      activity.onInput();
    });

    // Replay any saved scrollback once, before the fresh shell starts writing, so
    // restored history appears above the new prompt rather than interleaved with it.
    let restorePromise: Promise<void> | null = null;
    const restoreOnce = (): Promise<void> => {
      if (!restorePromise) {
        // Main liefert bei ausgeschalteter Option ohnehin null; die Prüfung spart
        // den IPC-Round-Trip und verhindert den Restore-Separator im leeren Pane.
        if (!historyEnabled()) {
          historyLoaded = true;
          restorePromise = Promise.resolve();
          return restorePromise;
        }
        restorePromise = window.api.getScrollback(paneId).then((saved) => {
          if (disposed) return;
          historyLoaded = true;
          if (saved) {
            // Sanitize first: saves from versions ≤ 0.9.30 embed the terminal
            // modes and alt-screen frame active at save time, which would put
            // the fresh pane straight back into the stuck state they came from.
            term.write(sanitizeRestoredScrollback(saved).split('\n')
              .filter((line) => !line.includes(RESTORE_MARKER_TEXT)).join('\n'));
            setHistoryRestored(true);
            // Hand the shell an empty viewport. Everything above is now in the
            // scrollback, out of reach of the full repaints the shell performs
            // at its first prompt and on every resize — those address the
            // viewport absolutely and would otherwise paint over this history.
            term.write(parkRestoredHistory(term.rows));
          }
        }).catch((error: unknown) => {
          restorePromise = null; // A transient read failure can be retried.
          throw error;
        });
      }
      return restorePromise;
    };

    let spawned = false;
    let spawnSent = false; // true once the spawn IPC has actually gone out
    // Zuletzt an das PTY gemeldete Geometrie — der Spawn zählt als erste
    // Meldung. Ohne das schickt der Scheduler nach jedem Fit ein pty:resize,
    // auch wenn sich cols/rows gar nicht geändert haben.
    let sentCols = 0;
    let sentRows = 0;
    let agentRestartCwd: string | null = null;
    const spawnNow = (): void => {
      if (spawned || disposed) return;
      spawned = true;
      setStarting(true);
      setExited(null);
      processEnded = false;
      // Unmittelbar vor dem Spawn noch einmal fitten: zwischen dem letzten Fit
      // und dem Ablauf des Breiten-Debounce (siehe spawnOnce) kann sich die
      // Pane bewegt haben, und die Spawn-Dimensionen sind genau die, mit denen
      // die Shell ihren ersten Prompt zeichnet.
      safeFit();
      void restoreOnce().then(async () => {
        if (disposed) return;
        // Remote-Panes spawnen mit target: der BackendRouter reicht sie an das
        // RemotePtyBackend weiter (Subscribe statt lokalem PTY). Der scopeKey
        // aus dem Pane-Schlüssel bestimmt Projekt- vs. User-Scope.
        const target: SpawnTarget | undefined = remote
          ? {
              kind: 'remote',
              serverId: remote.serverId,
              scope: remoteScopeFromKey(remote.scopeKey),
              remotePaneId: remote.remotePaneId
            }
          : undefined;
        // Ein fehlgeschlagener Spawn hinterlässt eine tote Pane — sichtbar machen
        // statt als stillen Rejection verpuffen zu lassen.
        const cols = term.cols || 80;
        const rows = term.rows || 24;
        const agentStart = useStore.getState().pendingAgentStarts[paneId];
        if (agentStart) { term.options.disableStdin = true; agentBootLaunch = 'pending'; }
        const result = await window.api.spawn({ paneId, cwd: agentStart?.cwd ?? agentRestartCwd ?? cwd, cols, rows,
          ...(target ? { target } : {}), ...(agentStart ? { agentProfile: agentStart.profile } : {}) });
        if (agentStart) {
          useStore.getState().finishAgentStart(paneId);
          const launch = result?.agent;
          // Boot prompt not parsed yet: tell its marker how the launch went.
          if (agentBootLaunch !== null) agentBootLaunch = launch === 'started' ? 'started' : 'failed';
          // A closed pane keeps neither a running state nor a launch notice.
          if (launch === 'started' && !disposed) {
            // Main typed the launch line, so no renderer input has marked the
            // pane running. Do it like startAgentInPane: 'running' plus the
            // CLI name for the title tracker (queued until the boot prompt).
            trackInput(`\x05\x15${agentStart.profile.command}\r`);
          }
          if (launch && launch !== 'started' && !disposed) {
            useStore.getState().setAgentLaunchIssue(paneId, { profile: agentStart.profile, check: launch });
          }
        }
        if (disposed || processEnded) return;
        setStartError(null);
        term.options.disableStdin = false;
        sentCols = cols;
        sentRows = rows;
        spawnSent = true;
        // Remote spawn only subscribes; it does not apply the requested size.
        if (remote && isPaneWritable(useStore.getState(), paneId)) {
          window.api.resize({ paneId, cols, rows });
        }
        // One-shot startup command for a pane created from a template. Consuming
        // clears it (and persists) so it never runs again after a restart. The
        // PTY buffers the input until the shell is ready to read it.
        const command = useStore.getState().consumeStartupCommand(paneId);
        if (command) {
          const data = `${command}\r`;
          autoTitleTracker.onInput(data);
          window.api.input({ paneId, data });
          activity.onInput();
        }
      }).catch((error: unknown) => {
        if (!disposed) setStartError(describeIpcError(error));
      }).finally(() => {
        retrying = false;
        if (!disposed) setStarting(false);
      });
    };
    let retrying = false;
    retryStartRef.current = () => {
      if (retrying || disposed) return;
      retrying = true;
      spawned = false;
      spawnNow();
    };

    let endingAgent = false;
    registerAgentEnd(paneId, async (generation) => {
      if (remote || disposed || endingAgent || processEnded) throw new Error('Terminal unavailable');
      endingAgent = true;
      const exitReceived = new Promise<void>(resolve => { agentExitReceived = resolve; });
      let exitTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        agentRestartCwd = useStore.getState().paneCwd[paneId] ?? cwd;
        await window.api.endAgentSession(paneId, generation);
        // The invoke reply can overtake the PTY exit notification (notably
        // with ConPTY). Process that old exit before resetting for a new shell.
        await Promise.race([exitReceived, new Promise<never>((_resolve, reject) => {
          exitTimer = setTimeout(() => reject(new Error('Terminal exit notification missing')), 5000);
        })]);
        if (disposed) return;
        // Keep the xterm instance and scrollback; replace only the ended PTY.
        // Leaving alternate-screen mode can restore an old saved cursor.
        // Move to the bottom before parking the entire viewport in scrollback.
        term.write(STUCK_MODE_RESET + `\x1b[${term.rows};1H` + parkRestoredHistory(term.rows));
        retryStartRef.current?.();
      } finally {
        clearTimeout(exitTimer);
        agentExitReceived = null;
        endingAgent = false;
      }
    });

    // Spawnen erst, wenn die Panebreite stabil ist.
    //
    // Die Shell zeichnet ihren ersten Prompt sofort nach dem Spawn. Ändert sich
    // die Spaltenzahl danach noch einmal, rechnet PowerShells PSReadLine 2.0.0
    // `_initialX = _initialX % BufferWidth` — war das PTY dabei schmaler als
    // der Prompt lang ist, landet jede Eingabe fortan mitten im Prompt
    // (docs/superpowers/plans/2026-08-22-psreadline-initialx-fix.md). Zwei
    // Frames wie bisher reichen dafür nicht: WebGL-Messung, Host-Pinning und
    // ein Workspace-Wechsel verschieben die Breite noch danach.
    //
    // Panes ohne messbare Breite (verstecktes Workspace, clientWidth === 0)
    // spawnen unverändert sofort mit dem 80x24-Fallback — dort gäbe es sonst
    // nie einen Prozess. Die Deckelung verhindert, dass eine Pane, deren Breite
    // sich dauernd ändert (laufender Splitter-Drag), gar nicht mehr startet.
    const SPAWN_SETTLE_MS = 100;
    const SPAWN_SETTLE_MAX = 10;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let settleWidth = -1;
    let settleTries = 0;
    const paneWidth = (): number => (host.parentElement ?? host).clientWidth;
    const spawnOnce = (): void => {
      if (spawned) return;
      const width = paneWidth();
      if (width <= 0) { spawnNow(); return; }
      if (settleTimer !== null) {
        if (width === settleWidth) return; // schon armiert, Breite unverändert
        clearTimeout(settleTimer);
      }
      settleWidth = width;
      settleTimer = setTimeout(() => {
        settleTimer = null;
        // Breite hat sich seit dem Armieren wieder bewegt: neu abwarten, bis
        // das Budget aufgebraucht ist.
        if (paneWidth() !== settleWidth && settleTries++ < SPAWN_SETTLE_MAX) {
          spawnOnce();
          return;
        }
        spawnNow();
      }, SPAWN_SETTLE_MS);
    };

    // Fit + spawn after the flex layout has settled so the PTY starts at the
    // real terminal size and the first prompt renders correctly.
    let raf1 = 0;
    let raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        safeFit();
        spawnOnce();
        const s = useStore.getState().settings;
        syncBackgrounds(host, bgColor(s.themeId, s.terminalOpacity, s.terminalBackground));
      });
    });

    // Fit once per frame (the terminal keeps reflowing live while a splitter is
    // dragged), but debounce the pty:resize IPC so the shell gets one SIGWINCH
    // when the drag settles instead of a storm — see resize-scheduler.ts.
    const resizeScheduler = createResizeScheduler({
      deferAll: localWindows,
      fit: () => {
        if (!safeFit()) return false;
        spawnOnce();
        // Don't let a resize IPC race ahead of the (async) spawn IPC — the
        // spawn itself carries the freshly fitted cols/rows, so nothing is lost.
        return spawnSent;
      },
      // Unveränderte Geometrie nicht melden: jedes pty:resize löst am anderen
      // Ende ein SIGWINCH bzw. einen ConPTY-Repaint aus, und genau der bringt
      // PSReadLine dazu, seine Eingabespalte neu zu rechnen. Der Spawn zählt
      // als erste Meldung (siehe sentCols/sentRows).
      sendResize: () => {
        if (remote && !isPaneWritable(useStore.getState(), paneId)) return;
        if (term.cols === sentCols && term.rows === sentRows) return;
        const widened = term.cols > sentCols;
        sentCols = term.cols;
        sentRows = term.rows;
        window.api.resize({ paneId, cols: term.cols, rows: term.rows });
        // Nur Verbreiterungen: beim Schmalerwerden ist die von PSReadLine neu
        // gerechnete Spalte korrekt (der Prompt bricht dort wirklich um), erst
        // das spätere Verbreitern macht sie falsch.
        if (widened) scheduleHeal();
      },
      // The wrapper's width: unlike the host it is never pinned, so it always
      // tracks the pane layout. Width changes defer the fit (see scheduler).
      getWidth: () => (host.parentElement ?? host).clientWidth
    });
    if (remote) {
      const key = remoteConnKey(remote.serverId, remote.scopeKey);
      disposers.push(useStore.subscribe((next, previous) => {
        const current = next.remote[key];
        const old = previous.remote[key];
        const pane = current?.panes.find(p => p.paneId === remote.remotePaneId);
        const oldPane = old?.panes.find(p => p.paneId === remote.remotePaneId);
        if (pane?.cols === oldPane?.cols && pane?.rows === oldPane?.rows
          && pane?.driver === oldPane?.driver && current?.clientId === old?.clientId
          && current?.status === old?.status) return;
        // A previously rejected observer resize is not a sent driver size.
        // Force a fresh resize when control or the connection changes.
        if (isPaneWritable(next, paneId) && (!isPaneWritable(previous, paneId)
          || (current?.status === 'connected' && old?.status !== 'connected'))) {
          sentCols = 0;
          sentRows = 0;
        }
        resizeScheduler.flush();
      }));
    }
    // Observe the wrapper, not the host: safeFit pins the host to a fixed pixel
    // height, so a height-only pane resize (splitter drag, maximize) never
    // changes the host's size and would never fire the observer. The wrapper
    // always tracks the pane layout and is never pinned.
    //
    // While the window is hidden (lock screen, standby, macOS occlusion) resizes
    // are only noted. On wake the displays reconfigure and the pane can pass
    // through several sizes before returning to its old one; each of them used to
    // reflow xterm and SIGWINCH the TUI. Claude Code and opencode repaint on the
    // normal buffer with relative cursor moves, so every intermediate width or
    // height left their prompt and footer a few rows higher. Hidden panes also
    // run on the DOM renderer, whose wider cells produce a wrong grid. One fit
    // when the window is visible again settles on the final size — usually the
    // unchanged one, which sends no pty:resize at all. Before the first spawn
    // every resize still goes through: the spawn waits for a fitted size.
    let resizedWhileHidden = false;
    const ro = new ResizeObserver(() => {
      if (document.hidden && spawnSent) { resizedWhileHidden = true; return; }
      resizeScheduler.onResize();
    });
    ro.observe(host.parentElement ?? host);
    const onVisibility = (): void => {
      if (document.hidden || !resizedWhileHidden) return;
      resizedWhileHidden = false;
      // Two frames: the active effect re-acquires WebGL first, so the fit uses
      // the cell size the pane is actually drawn with.
      refreshTerminalLayoutAfterCommit(paneId);
    };
    document.addEventListener('visibilitychange', onVisibility);
    disposers.push(() => document.removeEventListener('visibilitychange', onVisibility));

    registerTerminalLayoutRefresh(paneId, () => {
      resizeScheduler.flush();
      // fit() updates the geometry synchronously. Invalidate the viewport too,
      // so an idle normal-buffer app cannot retain torn rows from the old width.
      if (term.rows > 0) term.refresh(0, term.rows - 1);
    });

    // After a system wake (or a display-scale change) the pane may be in any of
    // these states, each of which left TUI footers misplaced until a manual resize:
    // - the GPU dropped the glyph texture silently (no context-loss event):
    //   rebuild the atlas so xterm re-uploads it;
    // - WebGL could not be re-acquired yet and the pane still shows the DOM
    //   renderer: try again now instead of waiting for the backoff;
    // - cell metrics changed (renderer swap, new devicePixelRatio) while the grid
    //   and the pinned host height did not: refit. An unchanged grid sends no
    //   pty:resize, a changed one lets the TUI redraw like a manual resize.
    // Hidden panes are skipped: they are unmeasurable and refit on activation.
    registerTerminalRepaint(paneId, () => {
      if (!activeRef.current) return;
      if (!webglRef.current) {
        if (webglRetryRef.current) { clearTimeout(webglRetryRef.current); webglRetryRef.current = null; }
        syncWebgl(true);
      }
      if (webglRef.current) term.clearTextureAtlas();
      resizeScheduler.flush();
      if (term.rows > 0) term.refresh(0, term.rows - 1);
    });

    // The very first fit can run before the WebGL renderer has measured the cell
    // size, so .xterm-screen still has no height and the host can't be pinned —
    // which leaves the black bottom bar on idle panes (no output → no resize/render
    // to retry). Poll across a few frames until the screen reports a real height,
    // then pin once. Cancelled on unmount.
    let pinRaf = 0;
    let pinTries = 0;
    const pinWhenReady = (): void => {
      const screen = host.querySelector('.xterm-screen') as HTMLElement | null;
      if (screen && screen.offsetHeight > 0) {
        host.style.height = `${screen.offsetHeight}px`;
        return;
      }
      if (pinTries++ < 60) pinRaf = requestAnimationFrame(pinWhenReady);
    };
    pinWhenReady();

    return () => {
      disposed = true;
      retryStartRef.current = null;
      flushSave();
      saveSchedulerRef.current = null;
      saveScheduler.dispose();
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      if (settleTimer !== null) { clearTimeout(settleTimer); settleTimer = null; }
      if (healTimer !== null) { clearTimeout(healTimer); healTimer = null; }
      if (shellClearTimer !== null) { clearTimeout(shellClearTimer); shellClearTimer = null; }
      ro.disconnect();
      resizeScheduler.dispose();
      unregisterTerminalLayoutRefresh(paneId);
      unregisterTerminalRepaint(paneId);
      unregisterTerminalInputTracking(paneId);
      unregisterAgentEnd(paneId);
      autoTitleTracker.dispose();
      cancelAnimationFrame(pinRaf);
      // Rückwärts, damit die Reihenfolge das Spiegelbild des Aufbaus ist.
      for (let i = disposers.length - 1; i >= 0; i--) disposers[i]();
      offData();
      offExit();
      inputDisp.dispose();
      scrollDisp.dispose();
      activity.dispose();
      unregisterSearch(paneId);
      unregisterTerminal(paneId);
      unregisterTerminalFocus(paneId);
      if (webglRetryRef.current) { clearTimeout(webglRetryRef.current); webglRetryRef.current = null; }
      webglRef.current?.dispose();
      webglRef.current = null;
      term.dispose();
      termRef.current = null;
    };
    // paneId is stable for the component's lifetime; cwd only matters at spawn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId]);

  useEffect(() => {
    const term = termRef.current;
    if (term && term.options.fontSize !== fontSize) {
      term.options.fontSize = fontSize;
      refreshTerminalLayoutAfterCommit(paneId);
    }
  }, [fontSize, paneId]);

  // Apply theme changes live (theme / opacity / background override) without
  // recreating the terminal.
  useEffect(() => {
    const term = termRef.current;
    if (term) {
      term.options.theme = buildTheme(themeId, opacity, customBg);
      syncBackgrounds(hostRef.current, bgColor(themeId, opacity, customBg));
    }
  }, [themeId, opacity, customBg]);

  // Acquire/release the GPU context as this pane's workspace becomes active or
  // inactive. The xterm buffer is untouched, so switching back is still instant —
  // only the WebGL renderer is re-attached. On re-activation force one repaint so
  // the fresh renderer paints the existing buffer right away rather than waiting
  // for the next output or resize.
  useEffect(() => {
    const wasActive = activeRef.current;
    activeRef.current = active;
    syncWebgl(active);
    // Hidden panes serialize their scrollback on a slow cadence; going hidden
    // flushes a pending save so the last-seen state is what a crash restores.
    saveSchedulerRef.current?.setActive(active);
    if (active && !wasActive) {
      const term = termRef.current;
      if (term) term.refresh(0, Math.max(0, term.rows - 1));
    }
  }, [active, syncWebgl]);

  const scrollToBottom = (): void => { termRef.current?.scrollToBottom(); };

  // Shown above the regular entries when the menu was opened on a link.
  const linkMenuItems = (link: string): MenuItem[] => {
    const term = termRef.current;
    const links = linksRef.current;
    return [
      ...(canOpenInBrowser(link)
        ? [{ label: t('menu.openInBrowser'), onClick: () => { void links?.openInBrowser(link); term?.focus(); } }]
        : []),
      { label: t('menu.openInPreview'), onClick: () => { void links?.openInPreview(link); term?.focus(); } },
      { label: t('menu.copyLink'), onClick: () => { window.api.clipboardWrite(link); term?.focus(); } },
      { label: '-' }
    ];
  };

  const menuItems = (link: string | null): MenuItem[] => {
    const term = termRef.current;
    const hasSelection = !!term?.hasSelection();
    return [
      ...(link ? linkMenuItems(link) : []),
      {
        label: t('menu.copy'),
        disabled: !hasSelection,
        // Refocus the terminal: clicking a menu button moves focus onto the
        // button, and on close it falls to <body>, not back to xterm's hidden
        // textarea — so keystrokes (e.g. Enter after Paste) are dropped until
        // the user clicks into the terminal. term.focus() restores it.
        // Trailing padding is layout (TUIs paint boxes with real space cells),
        // so the default copy strips it; leading indentation stays (code).
        onClick: () => { const sel = term?.getSelection(); if (sel) window.api.clipboardWrite(stripTrailingWhitespace(sel)); term?.focus(); }
      },
      {
        // Multi-line command displayed by a TUI → one pasteable line: fully
        // trimmed, blank lines dropped, fragments joined with single spaces.
        label: t('menu.copyAsCommand'),
        disabled: !hasSelection,
        onClick: () => {
          const sel = term?.getSelection();
          const cmd = sel ? selectionAsCommand(sel) : '';
          if (cmd) window.api.clipboardWrite(cmd);
          term?.focus();
        }
      },
      {
        label: t('menu.paste'),
        // Kein async-Handler: MenuItem.onClick erwartet void, ein zurückgegebenes
        // Promise würde niemand auswerten — ein Fehler beim Clipboard-Lesen wäre
        // ein stiller Rejection.
        onClick: () => {
          void window.api.clipboardRead().then((text) => {
            if (text) term?.paste(text);
            term?.focus();
          });
        }
      },
      { label: t('menu.selectAll'), onClick: () => { term?.selectAll(); term?.focus(); } },
      { label: '-' },
      {
        label: t('menu.clearWindow'),
        onClick: () => {
          term?.focus();
          const s = useStore.getState();
          const plan = agentResetPlan([paneId], { agentStates: s.agentStates, paneShell: s.paneShell, paneDetectedAgents: s.paneDetectedAgents });
          const resetEntry = plan.reset[0];
          if (!resetEntry) { clearTerminal(paneId); return; }
          const detected = s.paneDetectedAgents[paneId];
          const name = s.agentStates[paneId]?.profileName ?? (detected ? builtinAgentProfile(detected).name : '');
          setConfirmSingleReset({ paneId, command: resetEntry.command, name });
        }
      },
      {
        label: t('menu.clearAllWindows'),
        onClick: () => {
          term?.focus();
          const s = useStore.getState();
          const paneIds = collectPaneIds(s.activeWorkspace()?.layout ?? null);
          const plan = agentResetPlan(paneIds, { agentStates: s.agentStates, paneShell: s.paneShell, paneDetectedAgents: s.paneDetectedAgents });
          setConfirmClearAll({ paneIds, plan });
        }
      },
      // Unstick the terminal's input/mouse modes without wiping its contents — e.g.
      // after a TUI crashed and left mouse tracking on, hijacking the wheel.
      { label: t('menu.resetTerminal'), onClick: () => { term?.write(STUCK_MODE_RESET); term?.focus(); } },
      { label: '-' },
      { label: t('menu.search'), onClick: () => setSearchOpen(paneId) },
      // Auch für Remote-Panes: requestClosePane entscheidet im Store zwischen
      // lokalem Layout und pane.close und stellt in beiden Fällen die Rückfrage.
      { label: t('menu.closeTerminal'), onClick: () => { term?.focus(); requestClosePane(paneId); } }
    ];
  };

  const hostWrap = (
    <div
      className="xterm-host-wrap"
      onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, link: linksRef.current?.hoveredLink() ?? null }); }}
    >
      <div className="xterm-host" ref={hostRef} />
      {/* Drop-zone overlay: shown (via the `.drop-target` class the drag handlers
          toggle on .xterm-host) while a file is dragged over the terminal. It
          blurs the terminal behind it and shows a full-area hint. pointer-events
          stay off so the underlying host keeps receiving the drag/drop events. */}
      <div className="drop-overlay" aria-hidden>
        <div className="drop-overlay-inner">
          <svg className="drop-overlay-icon" width="40" height="40" viewBox="0 0 24 24"
               fill="none" stroke="currentColor" strokeWidth="1.5"
               strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" />
            <circle cx="8.5" cy="8.5" r="1.5" />
            <path d="M21 15l-5-5L5 21" />
          </svg>
          <div className="drop-overlay-text">{t('terminal.dropFiles')}</div>
          <div className="drop-overlay-sub">{t('terminal.dropFilesSub')}</div>
        </div>
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.link)} onClose={() => setMenu(null)} />}
      {confirmClearAll && (
        <ConfirmDialog
          title={t('terminal.clearAllTitle')}
          message={[
            confirmClearAll.plan.reset.length > 0 ? t('terminal.clearAllResetCount', { count: confirmClearAll.plan.reset.length }) : null,
            confirmClearAll.plan.busy.length > 0 ? t('terminal.clearAllBusyCount', { count: confirmClearAll.plan.busy.length }) : null,
            t('terminal.clearAllMessage')
          ].filter(Boolean).join(' ')}
          confirmLabel={t('terminal.clearAllConfirm')}
          tone="danger"
          onConfirm={() => {
            const { paneIds, plan } = confirmClearAll;
            // Clear every affected pane's display first, then send each reset
            // pane its new-conversation command — so the agent's fresh prompt
            // never lands on the old scrollback.
            clearTerminals(paneIds);
            // A reset pane may have been closed between opening this dialog
            // and confirming it — drop it rather than sending a command into
            // a pane that no longer exists.
            const livePaneIds = useStore.getState().workspaces.flatMap((ws) => collectPaneIds(ws.layout));
            for (const { paneId: resetPaneId, command } of liveResetEntries(plan.reset, livePaneIds)) {
              const data = `${command}\r`;
              trackTerminalInput(resetPaneId, data);
              window.api.input({ paneId: resetPaneId, data });
            }
            setConfirmClearAll(null);
          }}
          onCancel={() => setConfirmClearAll(null)}
        />
      )}
      {confirmSingleReset && (
        <ConfirmDialog
          title={t('terminal.clearWindowResetTitle', { name: confirmSingleReset.name })}
          message={t('terminal.clearWindowResetMessage')}
          confirmLabel={t('terminal.clearWindowResetConfirm')}
          tone="danger"
          onConfirm={() => {
            const { paneId: resetPaneId, command } = confirmSingleReset;
            clearTerminal(resetPaneId);
            // Same cheap guard as "Alle Fenster leeren": skip the command if
            // this pane was closed while the dialog was open.
            const livePaneIds = useStore.getState().workspaces.flatMap((ws) => collectPaneIds(ws.layout));
            if (liveResetEntries([{ paneId: resetPaneId, command }], livePaneIds).length > 0) {
              const data = `${command}\r`;
              trackTerminalInput(resetPaneId, data);
              window.api.input({ paneId: resetPaneId, data });
            }
            setConfirmSingleReset(null);
          }}
          onCancel={() => setConfirmSingleReset(null)}
        />
      )}
      {!atBottom && (
        <button className="scroll-bottom-btn" title={t('terminal.scrollToBottom')} onClick={scrollToBottom}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
               strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M4 6l4 4 4-4" />
            <path d="M4 11h8" />
          </svg>
        </button>
      )}
    </div>
  );

  return (
    <div className="terminal-pane-stack">
      {remoteRef && <RemotePaneBar paneId={paneId} />}
      {startError && (
        <div className="terminal-notice terminal-start-error" role="alert">
          <strong>{t('terminal.startFailed')}</strong>
          <span>{t(remoteRef ? 'terminal.startFailedRemoteHint' : 'terminal.startFailedHint')}</span>
          <details><summary>{t('terminal.errorDetails')}</summary><pre>{startError}</pre></details>
          <button type="button" className="cwd-btn" disabled={starting} onClick={() => retryStartRef.current?.()}>
            {t(starting ? 'terminal.starting' : 'terminal.retryStart')}
          </button>
        </div>
      )}
      {exited !== null && !startError && (
        <div className="terminal-notice" role="status">
          <span>{t('terminal.processExited', { code: exited })}</span>
          {!remoteRef && <button type="button" className="cwd-btn" disabled={starting} onClick={() => retryStartRef.current?.()}>{t('terminal.restartShell')}</button>}
        </div>
      )}
      {historyRestored && !startError && !starting && exited === null && (
        <div className="terminal-notice" role="status">
          <span>{t('terminal.historyRestored')}</span>
          <button type="button" className="cwd-btn" onClick={() => setHistoryRestored(false)}>{t('terminal.dismissNotice')}</button>
        </div>
      )}
      {hostWrap}
    </div>
  );
}
