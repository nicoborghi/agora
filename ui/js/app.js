// Main window. Plain DOM, no framework: the only state is `S`, and every
// render function rebuilds one region from it. Only the open conversation's
// messages live in memory (capped), everything else stays in the Rust archive.
import { invoke, listen, esc, initials, toast, icon, OS, MEDIA_ORIGIN } from './api.js';
import { renderMarkdown, emoji, EMOJI, COMMON_EMOJI, QUICK_REACTIONS, extractUrls, setCustomEmoji } from './markdown.js';
import { editImage } from './editor.js';
import { EMOJI_GROUPS } from './emoji-data.js';
import { CHANGES, compareVersions } from './changelog.js';
import { galleryItems, openGallery, itemDate } from './gallery.js';
import { openSettings, settingsOpen, closeSettings, settingsAccountsChanged, fmtBytes, settingsBack, closeQrScan } from './settings.js';

// Phones show one screen at a time with larger touch targets (see html.mobile in style.css).
const MOBILE = /Android/i.test(navigator.userAgent);
if (MOBILE) document.documentElement.classList.add('mobile');

const PAGE = 50;
const MAX_LOADED = 400;
const TYPING_MS = 6000;

export const S = {
  accounts: [],
  /** Messages whose long code blocks were opened. */
  openCode: new Set(),
  /** Workspace emoji per account: name to picture URL. */
  customEmoji: {},
  conn: {},
  channels: new Map(),
  settings: null,
  rail: 'all',
  open: null, // { a, c }
  messages: [],
  hasOlder: true,
  loadingOlder: false,
  openToken: 0,
  panel: null, // { type: 'thread', a, c, root, messages, back } | { type: 'gallery' } | { type: 'search', ... }
  me: {}, // account id -> { user, presence } | null while loading
  typing: new Map(), // key -> Map(name -> expiry)
  editing: null, // { a, c, id }
  previewOn: false,
  newSince: null, // last-read time when the open conversation was opened with news
  threadSince: null, // last-read time of the open conversation when opened: thread replies after it are new
  seenThreads: new Map(), // thread root -> newest reply seen in its panel during this visit
  seenBars: new Set(), // unread markers looked at during this visit (they fade, then stay off)
  stick: true, // the message list follows the bottom
  bookmarks: new Set(), // bkey() of bookmarked messages
  bookmarkList: [], // the bookmarked messages, newest bookmark first
  todos: [], // the to-do list: { todo, message }, open ones first
  todoView: null, // { show: 'open' | 'done' | 'all', project: null | '' | name, sort: 'priority' | 'newest' | 'due' }
  drafts: {}, // key(a, c) -> unsent text
  update: { available: null, checking: false, checked: false, error: '' }, // self-update state
};

const key = (a, c) => `${a}\u0001${c}`;
const $ = (sel) => document.querySelector(sel);
const account = (id) => S.accounts.find((a) => a.id === id);
const enabledAccounts = () => S.accounts.filter((a) => a.enabled);
const isDirect = (c) => c.kind === 'dm' || c.kind === 'group';
const isOpen = (a, c) => S.open && S.open.a === a && S.open.c === c;
// The workspace selected in the left bar, or null for Home and All.
const railAccount = () => (['all', 'home', 'bookmarks', 'todo'].includes(S.rail) ? null : S.rail);
// Pages of their own, across every workspace: they replace the conversation list.
const isPage = (id) => id === 'home' || id === 'bookmarks' || id === 'todo';
const isSaved = (id) => id === 'bookmarks' || id === 'todo';
// The to-do page or the bookmarks, whichever was shown last (they share one button).
const savedPage = () => (load('savedPage') === 'bookmarks' ? 'bookmarks' : 'todo');
/** The switch between the two pages behind that button, with how many each holds. */
function savedTabs() {
  const open = openTodos();
  const n = S.bookmarkList?.length || 0;
  return `<div class="seg big home-tabs">${[['todo', `To-do${open ? ` <span>${open}</span>` : ''}`], ['bookmarks', `Bookmarks${n ? ` <span>${n}</span>` : ''}`]]
    .map(([k, l]) => `<button class="${S.rail === k ? 'on' : ''}" data-rail="${k}">${l}</button>`).join('')}</div>`;
}
const KIND_NAMES = { slack: 'Slack', mattermost: 'Mattermost', rocketchat: 'Rocket.Chat', demo: 'Demo' };
export const kindName = (k) => KIND_NAMES[k] || k;

// Keys saved under the app's earlier name (armos.) are still read until saved again.
function load(k) { try { return JSON.parse(localStorage.getItem(`agora.${k}`) ?? localStorage.getItem(`armos.${k}`)); } catch { return null; } }
function save(k, v) { try { localStorage.setItem(`agora.${k}`, JSON.stringify(v)); } catch { /* storage unavailable */ } }

// ------------------------------------------------------------ batched rendering

const RENDER = {};
const dirty = new Set();
let frame = 0;
function schedule(...parts) {
  parts.forEach((p) => dirty.add(p));
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    const todo = [...dirty];
    dirty.clear();
    todo.forEach((p) => RENDER[p]());
    if (MOBILE) renderScreen();
  });
}

// ------------------------------------------------------------ phone screens
/**
 * Phones show one screen at a time: the conversation list, a page (Home, Bookmarks, To-do),
 * a conversation, or a panel (thread, profile...) on top of it, and Settings over everything.
 * Android's back button asks `window.agoraBack` (MainActivity.kt) to step back one level.
 */
function renderScreen() {
  const screen = S.panel ? 'panel' : S.open ? 'chat' : isPage(S.rail) ? 'page' : 'list';
  // The message box was measured while its screen was hidden (height 0): measure it again.
  if (screen === 'chat' && document.body.dataset.screen !== 'chat') autosize($('#input'));
  document.body.dataset.screen = screen;
}
/** Settings opened, closed or changed level: the gear's state follows. */
export function screenChanged() { schedule('rail'); }
/** One level back; false when already at the top (Android then leaves the app). */
function mobileBack() {
  if (closeQrScan()) return true;
  if (!$('#popover').hidden) { closePopover(); return true; }
  if ($('#gallery-view')?.open) { $('#gallery-view').close(); return true; }
  if (settingsOpen()) { settingsBack(); return true; }
  if (S.panel) { S.panel = null; schedule('panel', 'header'); return true; }
  if (S.open) { closeChannel(); return true; }
  return false;
}
if (MOBILE) {
  window.agoraBack = mobileBack;
  // Called by MainActivity when Agora leaves or returns to the screen (see Engine::set_foreground).
  window.agoraForeground = (on) => {
    // The camera (settings QR code) never keeps running behind another app.
    if (!on) closeQrScan();
    invoke('set_foreground', { visible: !!on }).catch(() => {});
  };
}
export function refreshAll() { schedule('rail', 'sidebar', 'header', 'messages', 'panel', 'status', 'me', 'home'); }

// ------------------------------------------------------------ start-up

async function init() {
  restoreLayout();
  const b = await invoke('bootstrap');
  S.accounts = b.accounts;
  S.conn = b.connections;
  S.settings = b.settings;
  b.channels.forEach((c) => S.channels.set(key(c.account_id, c.id), c));
  S.rail = load('rail') || 'home';
  // A phone opens on the recap of every workspace: Home, Catch-up.
  if (MOBILE) { S.rail = 'home'; S.homeTab = 'catchup'; }
  if (railAccount() && !account(S.rail)) S.rail = 'home';
  if (S.rail === 'all' && S.settings.show_all_conversations === false) S.rail = 'home';
  applyTheme();
  await listen('agora', onEvent);
  S.drafts = load('drafts') || {};
  loadBookmarks();
  loadTodos();
  // After an update, once: what changed since the version used before.
  // Versions before 0.3.0 did not record it: someone with workspaces is updating, not new.
  const seen = load('seen-version') || (S.accounts.length ? CHANGES.find((c) => compareVersions(c.version, S.settings.version) < 0)?.version : null);
  if (seen && compareVersions(S.settings.version, seen) > 0) setTimeout(() => showWhatsNew(seen), 1200);
  if (seen !== S.settings.version) save('seen-version', S.settings.version);
  // Updates: a quiet check shortly after start, then every 6 hours.
  setTimeout(() => checkForUpdate(false), 20e3);
  setInterval(() => checkForUpdate(false), 6 * 3600e3);
  await listen('agora-sound', playSound);
  await listen('agora-open', (p) => openTarget(p.account_id, p.channel_id, p.message_id, p.thread_root));
  setCustomEmoji((a, name) => S.customEmoji[a]?.[name]);
  S.accounts.filter((a) => S.conn[a.id]?.state === 'online').forEach((a) => loadCustomEmoji(a.id));
  bindUi();
  loadOutbox();
  refreshAll();
  // A phone starts on the list, not inside the last conversation.
  const last = !MOBILE && load('last-open');
  if (last && S.channels.has(key(last.a, last.c))) openChannel(last.a, last.c);
}

export function applyTheme() {
  const t = S.settings?.theme;
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
  if (S.settings) {
    // Presets that no longer exist fall back to their nearest one.
    if (S.settings.sidebar_size === 'larger') S.settings.sidebar_size = 'large';
    if (S.settings.sidebar_width === 'wider') S.settings.sidebar_width = 'wide';
  }
  document.documentElement.dataset.sbWidth = S.settings?.sidebar_width || 'compact';
  if (S.settings?.font === 'lato') S.settings.font = 'system'; // Lato is the default now
  const font = FONTS.find(([id]) => id === S.settings?.font) || FONTS[0];
  // The emoji font comes first in the stack; it only covers emoji code points.
  document.documentElement.style.setProperty('--font', `"Agora Emoji", ${font[2]}`);
  const accent = ACCENTS.find(([id]) => id === S.settings?.accent) || ACCENTS[0];
  document.documentElement.style.setProperty('--accent-light', accent[2]);
  document.documentElement.style.setProperty('--accent-dark', accent[3]);
  // Text size zooms the whole window, so every part scales together.
  const zoom = TEXT_SIZES[S.settings?.sidebar_size] || TEXT_SIZES.normal;
  if (zoom !== appliedZoom) {
    appliedZoom = zoom;
    invoke('set_zoom', { scale: zoom }).catch(() => {});
  }
  paintTitlebar();
}

/** The title bar takes the colour of the rail and sidebar below it (fully on Windows 11). */
function paintTitlebar() {
  const css = getComputedStyle(document.documentElement);
  const v = (name) => css.getPropertyValue(name).trim();
  const bar = { dark: css.colorScheme === 'dark', caption: v('--bg-2'), text: v('--fg'), border: v('--line') };
  const sig = JSON.stringify(bar);
  if (sig === paintedBar) return;
  paintedBar = sig;
  invoke('set_titlebar', bar).catch(() => {});
}
let paintedBar = '';
// "As system" follows the system switching between light and dark while Agora runs.
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', paintTitlebar);

// Every size is larger than the WebView's own 100%: Windows UI text at 13px reads small.
export const TEXT_SIZES = { small: 1.1, normal: 1.2, large: 1.3 };
let appliedZoom = 1;

/** A sidebar width preset replaces a width set by dragging the divider. */
export function resetSidebarWidth() {
  document.documentElement.style.removeProperty('--sb-w');
  const l = load('layout') || {};
  delete l.sb;
  save('layout', l);
}

// Lato (bundled) plus fonts the system already has (shared with every app, so they cost no
// memory); each system lists only the ones it ships. "system" is the default id (Lato), "segoe"
// the system's own interface font (the id predates macOS and Linux).
export const FONTS = [
  // Bundled with Agora (two small files); an installed Lato wins.
  ['system', 'Lato (default)', 'Lato, system-ui, sans-serif', 'all'],
  ['segoe', { windows: 'Segoe UI', mac: 'San Francisco (system)', linux: 'System font' }[OS],
    'system-ui, -apple-system, "Segoe UI Variable Text", "Segoe UI", Ubuntu, Cantarell, sans-serif', 'all'],
  ['calibri', 'Calibri', 'Calibri, "Segoe UI", sans-serif', 'windows'],
  ['arial', 'Arial', 'Arial, Helvetica, sans-serif', 'windows mac'],
  ['verdana', 'Verdana (wide, very legible)', 'Verdana, sans-serif', 'windows mac'],
  ['georgia', 'Georgia (serif)', 'Georgia, "Times New Roman", serif', 'all'],
].filter(([, , , on]) => on === 'all' || on.split(' ').includes(OS));

// Accent colours: [id, label, light theme, dark theme].
export const ACCENTS = [
  ['blue', 'Blue', '#2f6fd6', '#5b8def'],
  ['indigo', 'Indigo', '#5048c8', '#8a84f2'],
  ['violet', 'Violet', '#7a45c9', '#a986f0'],
  ['teal', 'Teal', '#0e8282', '#3dbdbd'],
  ['green', 'Green', '#2c8450', '#5cbd82'],
  ['amber', 'Amber', '#b06a0a', '#e3a33f'],
  ['rose', 'Rose', '#c33561', '#ec7097'],
  ['graphite', 'Graphite', '#4a505c', '#a7abb5'],
];

// ------------------------------------------------------------ events from Rust

function onEvent(ev) {
  switch (ev.type) {
    case 'connection':
      S.conn[ev.account_id] = ev.state;
      if (ev.state?.state === 'online' && !S.customEmoji[ev.account_id]) loadCustomEmoji(ev.account_id);
      schedule('rail', 'status', 'home');
      break;
    case 'message':
      onMessage(ev.message);
      break;
    case 'outbox':
      loadOutbox();
      break;
    case 'message_deleted': {
      for (const list of [S.messages, S.panel?.messages || []]) {
        const m = list.find((x) => x.account_id === ev.account_id && x.channel_id === ev.channel_id && x.id === ev.id);
        if (m) Object.assign(m, { deleted: true, text: '', reactions: [], attachments: [], links: [] });
      }
      schedule('messages', 'panel');
      break;
    }
    case 'channel':
      S.channels.set(key(ev.channel.account_id, ev.channel.id), ev.channel);
      schedule('sidebar', 'rail', 'home');
      if (isOpen(ev.channel.account_id, ev.channel.id)) schedule('header');
      break;
    case 'channels_reloaded':
      reloadChannels(ev.account_id);
      delete S.me[ev.account_id]; // profile may have changed on (re)connect
      schedule('me');
      break;
    case 'history':
      if (isOpen(ev.account_id, ev.channel_id)) reloadOpen();
      // Catch-up asked for it: what was downloaded joins the lists.
      if (S.rail === 'home' && !S.open && homeTab() === 'catchup') schedule('home');
      break;
    case 'typing': {
      const k = key(ev.account_id, ev.channel_id);
      if (!S.typing.has(k)) S.typing.set(k, new Map());
      S.typing.get(k).set(ev.user_name, Date.now() + TYPING_MS);
      schedule('typing');
      setTimeout(() => schedule('typing'), TYPING_MS + 50);
      break;
    }
    case 'presence':
      for (const c of S.channels.values()) {
        if (c.account_id !== ev.account_id) continue;
        for (const p of c.peers) if (p.id === ev.user_id) p.presence = ev.presence;
      }
      if (S.me[ev.account_id]?.user.id === ev.user_id) { S.me[ev.account_id].presence = ev.presence; schedule('me', 'panel'); }
      schedule('sidebar');
      break;
    case 'accounts':
      reloadAccounts();
      break;
  }
}

function onMessage(m) {
  S.typing.get(key(m.account_id, m.channel_id))?.delete(m.author_name);
  schedule('typing');
  if (isOpen(m.account_id, m.channel_id)) {
    const i = S.messages.findIndex((x) => x.id === m.id);
    if (i >= 0) S.messages[i] = m;
    else if (!S.messages.length || m.ts >= S.messages[0].ts || !S.hasOlder) {
      S.messages.push(m);
      S.messages.sort((x, y) => x.ts - y.ts);
      trimLoaded();
    }
    schedule('messages');
  }
  const p = S.panel;
  if (p?.type === 'thread' && p.a === m.account_id && p.c === m.channel_id && (m.id === p.root || m.thread_root === p.root)) {
    const i = p.messages.findIndex((x) => x.id === m.id);
    if (i >= 0) p.messages[i] = m;
    else p.messages.push(m);
    // A reply arriving in the open thread is read there.
    if (m.thread_root === p.root) S.seenThreads.set(p.root, Math.max(S.seenThreads.get(p.root) ?? 0, m.ts));
    schedule('panel');
  }
}

/** Keeps the in-memory window bounded while the user sits at the bottom of a busy channel. */
function trimLoaded() {
  const box = $('#messages');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  if (S.messages.length > MAX_LOADED && atBottom) {
    S.messages.splice(0, S.messages.length - (MAX_LOADED - 100));
    S.hasOlder = true;
  }
}

async function reloadChannels(accountId) {
  const list = await invoke('list_channels', { account_id: accountId });
  for (const [k, c] of S.channels) if (c.account_id === accountId) S.channels.delete(k);
  list.forEach((c) => S.channels.set(key(c.account_id, c.id), c));
  schedule('sidebar', 'rail', 'header', 'home');
}

async function reloadAccounts() {
  S.accounts = await invoke('list_accounts');
  const ids = new Set(S.accounts.map((a) => a.id));
  for (const [k, c] of S.channels) if (!ids.has(c.account_id)) S.channels.delete(k);
  if (railAccount() && !account(S.rail)?.enabled) S.rail = 'home';
  if (S.open && !account(S.open.a)?.enabled) closeChannel();
  refreshAll();
  settingsAccountsChanged();
}

async function reloadOpen() {
  const { a, c } = S.open;
  const msgs = await invoke('get_messages', { account_id: a, channel_id: c, limit: Math.min(200, Math.max(PAGE, S.messages.length)) });
  if (!isOpen(a, c)) return;
  S.messages = msgs;
  // A slow connection may have given a short first page: what came later can be scrolled to.
  if (msgs.length >= PAGE) S.hasOlder = true;
  S.opening = false;
  schedule('messages');
}

// ------------------------------------------------------------ rail

RENDER.rail = function renderRail() {
  // Same rule as the tray: conversations with notifications off (Silent) add no dot, unless
  // someone mentioned you and mentions override levels.
  const unread = new Set();
  const mentionsBreakThrough = S.settings?.notifications?.mentions_override !== false;
  for (const c of S.channels.values()) {
    const news = c.unread > 0 || c.mentions > 0;
    if (news && (!c.muted || (c.mentions > 0 && mentionsBreakThrough))) unread.add(c.account_id);
  }
  const inSettings = settingsOpen();
  const on = (id) => (!inSettings && S.rail === id ? 'active' : '');
  let html = `<div class="rail-item home ${on('home')}" data-id="home" title="Home (Ctrl+0)">${icon('grid')}<span class="num">0</span></div>
    ${S.settings?.show_all_conversations !== false ? `<div class="rail-item all ${on('all')}" data-id="all" title="All conversations">${icon('chats')}</div>` : ''}<div class="rail-sep"></div>`;
  enabledAccounts().forEach((a, i) => {
    const st = S.conn[a.id];
    const cls = st?.state === 'auth_expired' ? 'expired' : st?.state === 'offline' ? 'offline' : '';
    const state = st?.state === 'auth_expired' ? ' - signed out' : st?.state === 'offline' ? ' - offline' : '';
    const title = `${a.name} (${kindName(a.kind)})${i < 9 ? ` - Ctrl+${i + 1}` : ''}${state}`;
    html += `<div class="rail-item ${cls} ${a.icon_image ? 'has-logo' : ''} ${on(a.id)}" data-id="${esc(a.id)}" draggable="true"
      style="--c:${esc(a.color)}" title="${esc(title)}">${accountIcon(a)}
      ${unread.has(a.id) ? '<span class="dot"></span>' : ''}${i < 9 ? `<span class="num">${i + 1}</span>` : ''}</div>`;
  });
  // To-do and bookmarks span every workspace, so they sit below them: one button for both
  // pages, reopening the one shown last.
  const open = openTodos();
  html += `<div class="rail-sep"></div><div class="rail-item all todo ${isSaved(S.rail) && !inSettings ? 'active' : ''}" data-id="${savedPage()}"
    title="To-do and bookmarks${open ? ` - ${open} open` : ''}">${icon('todo')}
    ${open ? `<span class="count">${open > 99 ? '99+' : open}</span>` : ''}</div>`;
  const focus = !!S.settings?.notifications?.focus;
  html += '<div class="rail-spacer"></div>';
  // No notifications on a phone, so no Focus mode either.
  if (!MOBILE) html += `<div class="rail-item gear focus ${focus ? 'on' : ''}" data-act="focus"
    title="${focus ? 'Focus mode is on: no notifications. Click to turn it off' : 'Focus mode: turn off all notifications'}">${icon(focus ? 'bellOff' : 'bell')}</div>`;
  html += `<div class="rail-item gear ${inSettings ? 'active' : ''}" data-act="settings"
    title="${inSettings ? 'Close settings (Esc)' : 'Settings (Ctrl+,)'}">${icon('gear')}</div>`;
  $('#rail').innerHTML = html;
};

/** Settings open and close from the gear, which stays highlighted while they are open. */
export function toggleSettings(section) {
  if (settingsOpen() && !section) closeSettings();
  else openSettings(section);
  schedule('rail');
}

// ------------------------------------------------------------ workspace menu (right click in the bar)

const SWATCHES = ['#2f6fd6', '#7a4fc4', '#d23c41', '#3b8f5a', '#d97a1e', '#c2408f', '#1f9bb0', '#6b7280'];
const LEVEL_CHOICES = [['', 'Default'], ['alert', 'Alert'], ['dot', 'Dot'], ['silent', 'Silent']];
const LEVEL_NAMES = { alert: 'Alert', dot: 'Dot only', silent: 'Silent' };

function showWorkspaceMenu(anchor, a) {
  const n = S.settings.notifications;
  const own = n.accounts?.[a.id] || {};
  const st = S.conn[a.id]?.state;
  const status = { online: 'Connected', offline: 'Offline, retrying', auth_expired: 'Signed out', connecting: 'Connecting' }[st] || 'Not connected';
  const seg = (k, label, global) => `<div class="seg-row"><span>${label}</span><div class="seg" data-k="${k}">
    ${LEVEL_CHOICES.map(([v, l]) => `<button data-v="${v}" class="${(own[`${k}_level`] || '') === v ? 'on' : ''}"
      title="${v ? LEVEL_NAMES[v] : `Same as the global setting: ${LEVEL_NAMES[global]}`}">${l}</button>`).join('')}</div></div>`;
  showPopover(anchor, `<div class="menu ws-menu">
      <div class="menu-head"><span class="rail-item ${a.icon_image ? 'has-logo' : ''}" style="--c:${esc(a.color)}">${accountIcon(a)}</span>
        <div><b>${esc(a.name)}</b><div class="muted">${esc(kindName(a.kind))} · ${status}</div></div></div>
      <button data-act="reload">${icon('refresh')}Reload</button>
      <div class="menu-label">Notifications in this workspace</div>
      ${seg('dm', 'Direct messages', n.dm_level)}${seg('channel', 'Channels', n.channel_level)}
      <div class="menu-label">Alert: popup and tray dot · Dot: tray dot only · Silent: nothing</div>
      <div class="menu-label">Color in the bar and the tray</div>
      <div class="swatches">${SWATCHES.map((c) => `<button data-color="${c}" style="--c:${c}" class="${a.color === c ? 'on' : ''}" title="${c}"></button>`).join('')}
        <label class="custom" title="Other color"><input type="color" value="${esc(a.color)}"></label></div>
      <hr><button data-act="ws-settings">${icon('gear')}Workspace settings...</button></div>`, (pop) => {
    const saveLevels = async () => {
      n.accounts = n.accounts || {};
      const levels = {};
      pop.querySelectorAll('.seg').forEach((s) => { levels[`${s.dataset.k}_level`] = s.querySelector('.on')?.dataset.v || null; });
      if (!levels.dm_level && !levels.channel_level) delete n.accounts[a.id];
      else n.accounts[a.id] = levels;
      try { await invoke('save_settings', { settings: S.settings }); } catch (e) { toast(String(e)); }
    };
    const setColor = async (color) => {
      try { await invoke('update_account', { account: { ...a, color } }); a.color = color; } catch (e) { toast(String(e)); }
      pop.querySelectorAll('.swatches button').forEach((b) => b.classList.toggle('on', b.dataset.color === color));
    };
    pop.addEventListener('click', async (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.v !== undefined) {
        b.parentElement.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
        saveLevels();
      } else if (b.dataset.color) {
        setColor(b.dataset.color);
      } else if (b.dataset.act === 'reload') {
        closePopover();
        invoke('reconnect_account', { account_id: a.id }).then(() => toast(`${a.name}: reconnecting`)).catch((x) => toast(String(x)));
      } else if (b.dataset.act === 'ws-settings') {
        closePopover();
        toggleSettings('accounts');
      }
    });
    pop.querySelector('input[type="color"]').addEventListener('change', (e) => setColor(e.target.value));
  });
}

/** The workspace logo when there is one (from the service or chosen), else the initials. */
export const accountIcon = (a) => (a.icon_image
  ? `<img class="logo" src="${esc(a.icon_image)}" alt="">`
  : `<span class="ico">${a.icon ? esc(a.icon.slice(0, 2)) : initials(a.name)}</span>`);

function selectRail(id) {
  if (settingsOpen()) closeSettings();
  // The right-hand panel (thread, profile, members...) belongs to what was shown before.
  if (id !== S.rail && S.panel) { S.panel = null; schedule('panel', 'header'); }
  S.rail = id;
  save('rail', id);
  if (isSaved(id)) save('savedPage', id);
  if (isPage(id)) closeChannel();
  // Messages may have changed since the list was loaded.
  if (id === 'todo') loadTodos();
  // A workspace never shows another one's chat: reopen its last conversation, else its newest.
  // On a phone a workspace opens on its conversation list instead.
  if (MOBILE && S.open && (isPage(id) || (railAccount() && S.open.a !== id))) closeChannel();
  else if (railAccount() && S.open?.a !== id && !MOBILE) {
    const mine = [...S.channels.values()].filter((c) => c.account_id === id);
    const last = lastByAccount[id];
    const ch = (last && S.channels.get(key(id, last))) || mine.sort((x, y) => y.last_activity - x.last_activity)[0];
    if (ch) openChannel(id, ch.id); else closeChannel();
  }
  schedule('rail', 'sidebar', 'me', 'home');
}
// The conversation last open in each workspace (a per-viewer convenience, so localStorage).
const lastByAccount = load('last-by-account') || {};

// ------------------------------------------------------------ sidebar

function glyph(c) {
  if (!c) return '';
  if (c.kind === 'public') return '<span class="glyph">#</span>';
  if (c.kind === 'private') return `<span class="glyph" title="Private channel">${icon('lock')}</span>`;
  // People get their profile picture (initials until it loads, or when there is none).
  const face = (p, fallback) => (p?.avatar
    ? `<img src="${esc(p.avatar)}" alt="" loading="lazy" data-fallback="${initials(p?.name || fallback)}">`
    : initials(p?.name || fallback));
  if (c.kind === 'dm') {
    const p = c.peers[0];
    return `<span class="av sm">${face(p, c.display_name)}<i class="presence ${esc(p?.presence || '')}"></i></span>`;
  }
  const [p1, p2] = c.peers;
  return `<span class="av-stack"><span class="av">${face(p1, '?')}</span><span class="av">${face(p2, '+')}</span></span>`;
}

/** The workspace's logo in miniature (All view), instead of a plain colored dot. */
function serviceMark(acc) {
  if (!acc) return '';
  return acc.icon_image
    ? `<img class="svc-logo" src="${esc(acc.icon_image)}" alt="" title="${esc(acc.name)}">`
    : `<span class="svc" style="--c:${esc(acc.color)}" title="${esc(acc.name)}"></span>`;
}

const isUnread = (c) => c.unread > 0 || c.mentions > 0;
const count = (n) => (n > 99 ? '99+' : String(n));

/** Like Mattermost: a filled pill for mentions (and every DM message), bold name only for other unread. */
/** Text color that stays readable on a given background color (black on light colors). */
export function inkFor(hex) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '');
  if (!m) return '#fff';
  const [r, g, b] = m.slice(1).map((h) => parseInt(h, 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.6 ? '#111' : '#fff';
}

/** Badges use the workspace color, the same as its dot in the bar and on the taskbar. */
function badgeHtml(c) {
  const color = account(c.account_id)?.color || '';
  const style = color ? ` style="--c:${esc(color)};--cf:${inkFor(color)}"` : '';
  // Notifications off: only a mention can still show (when mentions override levels).
  const mentionsShow = !c.muted || S.settings?.notifications?.mentions_override !== false;
  if (c.mentions > 0 && mentionsShow) return `<span class="badge mention"${style} title="${c.mentions} mention${c.mentions === 1 ? '' : 's'}">${count(c.mentions)}</span>`;
  if (isDirect(c) && c.unread > 0 && !c.muted) return `<span class="badge mention"${style}>${count(c.unread)}</span>`;
  return '';
}

function rowHtml(c, showService) {
  const acc = account(c.account_id);
  return `<div class="row ${isOpen(c.account_id, c.id) ? 'active' : ''} ${isUnread(c) ? 'unread' : ''} ${c.muted ? 'muted' : ''}" data-a="${esc(c.account_id)}" data-c="${esc(c.id)}" draggable="true"
    title="${esc([c.group, acc?.name, c.muted ? 'notifications off' : ''].filter(Boolean).join(' · '))}">${glyph(c)}<span class="name">${esc(c.display_name)}</span>
    ${S.drafts[key(c.account_id, c.id)] && !isOpen(c.account_id, c.id) ? `<span class="draft-mark" title="Draft">${icon('edit')}</span>` : ''}
    ${c.muted ? `<span class="muted-bell" title="Notifications off">${icon('bellOff')}</span>` : ''}
    ${showService ? serviceMark(acc) : ''}${badgeHtml(c)}</div>`;
}

function visibleChannels() {
  const enabled = new Set(enabledAccounts().map((a) => a.id));
  return [...S.channels.values()]
    .filter((c) => enabled.has(c.account_id) && (!railAccount() || c.account_id === S.rail))
    .sort((a, b) => b.last_activity - a.last_activity);
}

// Collapsed sections (per viewer convenience, so localStorage is enough).
const collapsed = new Set(load('collapsed') || []);
const byName = (x, y) => x.localeCompare(y, undefined, { sensitivity: 'base' });

/** A collapsible section. Collapsed, it still shows unread and open conversations, like Mattermost. */
function sectionHtml(id, title, rows, row, { group = false, body = null } = {}) {
  if (!rows.length && !group) return '';
  const shut = collapsed.has(id);
  const shown = shut ? rows.filter((c) => isUnread(c) || isOpen(c.account_id, c.id)) : rows;
  const hidden = rows.length - shown.length;
  const content = shut ? shown.map(row).join('') : body ?? rows.map(row).join('');
  const hint = group && !rows.length && !shut ? '<div class="empty-group">Drag a conversation here</div>' : '';
  return `<div class="section ${shut ? 'shut' : ''} ${group ? 'local' : ''}" data-sec="${esc(id)}">
      <span class="chev">${icon('chevron')}</span><span class="t">${title}</span>${shut && hidden ? `<span class="n">${hidden}</span>` : ''}</div>${content}${hint}`;
}

/** Channels of one team (or of every team-less account): each of the user's own sections
 *  (Slack sidebar sections, Mattermost categories) is a full section like any other, then the
 *  channels in none of them under the team's name. `tag` marks which team a section belongs to
 *  when several are shown. */
function teamSections(id, title, chans, row, tag = '') {
  const cats = [...new Set(chans.map((c) => c.category).filter(Boolean))].sort(byName);
  let html = '';
  for (const cat of cats) {
    html += sectionHtml(`${id}\u0002${cat}`, esc(cat) + tag, chans.filter((c) => c.category === cat), row);
  }
  return html + sectionHtml(id, title, chans.filter((c) => !c.category), row);
}

RENDER.sidebar = function renderSidebar() {
  const list = visibleChannels();
  const showService = !railAccount() && enabledAccounts().length > 1;
  const row = (c) => rowHtml(c, showService);
  const groups = S.settings?.groups || [];
  const groupIds = new Set(groups.map((g) => g.id));
  // Favorites first (just the conversation name), then Agora groups, then the service's own structure.
  const fav = list.filter((c) => c.starred);
  const rest = list.filter((c) => !c.starred);
  let html = sectionHtml('fav', 'Favorites', fav, row);
  for (const g of groups) html += sectionHtml(`g:${g.id}`, esc(g.name), rest.filter((c) => c.local_group === g.id), row, { group: true });
  const free = rest.filter((c) => !groupIds.has(c.local_group));
  const chans = free.filter((c) => !isDirect(c));
  // One section per team (Mattermost accounts with several teams); "Channels" for the rest.
  const teams = new Map();
  for (const c of chans) {
    const k = c.group ? `${c.account_id}\u0001${c.group}` : '';
    if (!teams.has(k)) teams.set(k, []);
    teams.get(k).push(c);
  }
  const named = [...teams.keys()].filter(Boolean).sort((x, y) => byName(x.split('\u0001')[1], y.split('\u0001')[1]));
  for (const k of named) {
    const [acc, name] = k.split('\u0001');
    const dot = showService ? ` <span class="svc" style="--c:${esc(account(acc)?.color || '')}"></span>` : '';
    // With several teams, a section of the user's own says which team it is in.
    const tag = named.length > 1 || teams.has('') ? ` <span class="sec-tag">${esc(name)}</span>` : '';
    html += teamSections(`t:${k}`, esc(name) + dot, teams.get(k), row, tag + dot);
  }
  if (teams.has('')) html += teamSections('chans', 'Channels', teams.get(''), row);
  html += sectionHtml('dm', 'Direct messages', free.filter(isDirect), row);
  if (!S.accounts.length) html = `<p class="section">No accounts yet. Add one in <a href="#" data-act="settings">Settings</a>.</p>`;
  $('#channel-list').innerHTML = html;
  $('#sidebar-title').textContent = S.rail === 'home' ? 'Home' : S.rail === 'all' ? 'All conversations' : account(S.rail)?.name || '';
};

function toggleSection(id) {
  if (collapsed.has(id)) collapsed.delete(id); else collapsed.add(id);
  save('collapsed', [...collapsed]);
  schedule('sidebar');
}

RENDER.status = function renderStatus() {
  const items = [];
  const offline = [];
  for (const a of enabledAccounts()) {
    const s = S.conn[a.id];
    if (s?.state === 'offline') offline.push(a.name);
    else if (s?.state === 'auth_expired') {
      items.push(`${esc(a.name)}: ${esc(s.reason)} <button data-act="relogin" data-id="${esc(a.id)}">Sign in</button>`);
    }
  }
  // All offline workspaces on one line; retries keep going on their own.
  if (offline.length) {
    items.unshift(`<span title="${esc(offline.join(', '))}">${offline.length > 1 ? `${offline.length} workspaces` : esc(offline[0])} offline</span>
      <button data-act="reconnect">Retry</button>`);
  }
  const el = $('#status-line');
  el.hidden = !items.length;
  el.innerHTML = items.join('<br>');
};

// ------------------------------------------------------------ status bar (you)

/** The account the bar shows: the selected workspace, else the open conversation's, else the first. */
function meAccount() {
  if (railAccount()) return account(S.rail);
  if (S.open) return account(S.open.a);
  return enabledAccounts()[0];
}

const PRESENCE = [['online', 'Online'], ['away', 'Away'], ['dnd', 'Do not disturb'], ['offline', 'Offline']];
const presenceLabel = (p) => PRESENCE.find(([k]) => k === p)?.[1] || 'Status unknown';

function avatarHtml(user, fallback, presence, cls = 'md') {
  const pic = user?.avatar_url ? `<img src="${esc(user.avatar_url)}" alt="" data-fallback="${initials(fallback)}">` : initials(fallback);
  return `<span class="av ${cls}">${pic}${presence !== undefined ? `<i class="presence ${esc(presence || '')}"></i>` : ''}</span>`;
}

RENDER.me = function renderMe() {
  const el = $('#me-bar');
  const a = meAccount();
  if (!a) { el.hidden = true; return; }
  if (!(a.id in S.me)) {
    S.me[a.id] = null;
    invoke('get_me', { account_id: a.id }).then((v) => { S.me[a.id] = v; schedule('me'); }).catch(() => {});
  }
  const me = S.me[a.id];
  const u = me?.user;
  const name = u ? u.display_name || u.name : a.name;
  el.hidden = false;
  el.innerHTML = `<button class="me" data-act="me-menu" title="${esc(presenceLabel(me?.presence))} - status and account">
      ${avatarHtml(u, name, me?.presence || '')}
      <span class="me-text"><b>${esc(name)}</b><span>${u ? `@${esc(u.name)} · ` : ''}${esc(a.name)}</span></span>
      </button>`;
};

/** You on this workspace: status, and links for what Agora does not manage. Docked on the right. */
function showMeMenu() {
  const a = meAccount();
  if (!a) return;
  if (S.panel?.type === 'account' && S.panel.a === a.id) { S.panel = null; schedule('panel', 'header'); return; }
  const p = { type: 'account', a: a.id, profile: null };
  S.panel = p;
  schedule('panel', 'header');
  // Your own profile as the workspace shows it to others (title, time zone, custom status...).
  const me = a.self_user_id || S.me[a.id]?.user?.id;
  if (!me) return;
  invoke('get_profile', { account_id: a.id, user_id: me }).then((profile) => {
    p.profile = profile;
    if (S.panel === p) schedule('panel');
  }).catch(() => {});
}

function accountPanelHtml(a) {
  const me = S.me[a.id];
  const canSetStatus = a.kind !== 'demo' && S.conn[a.id]?.state === 'online';
  const web = /^https?:\/\//.test(a.server_url);
  return `<div class="side-head">${avatarHtml(me?.user, me?.user?.display_name || a.name, me?.presence || '', 'lg')}
      <div><b>${esc(me?.user?.display_name || me?.user?.name || a.name)}</b>
      <div class="muted">${me?.user ? `@${esc(me.user.name)}` : ''}</div>
      <div class="muted">${esc(a.name)} · ${esc(kindName(a.kind))}</div></div></div>
    ${S.panel?.type === 'account' && S.panel.profile ? profileFactsHtml(S.panel.profile) : ''}
    ${canSetStatus ? `<div class="side-label">Status</div><div class="menu">${PRESENCE.map(([k, l]) =>
      `<button data-presence="${k}" class="${me?.presence === k ? 'on' : ''}"><i class="presence ${k}"></i>${l}</button>`).join('')}</div>` : ''}
    <div class="side-label">More</div><div class="menu">
      ${web ? `<button data-act="open-web">${icon('external')}Open ${esc(kindName(a.kind))} (profile, preferences)</button>` : ''}
      <button data-act="acc-settings">${icon('gear')}Account settings in Agora</button></div>`;
}

export async function relogin(id) {
  const a = account(id);
  const command = { mattermost: 'mattermost_sign_in', rocketchat: 'rocketchat_sign_in', slack: 'slack_sign_in' }[a?.kind];
  if (!command) { toast('Sign-in is not available for this account.'); return; }
  toast('Finish signing in in the window that opened.', 4000);
  try {
    await invoke(command, { server: a.server_url, token: null, user_id: null, cookie: null, account_id: id });
    toast(`${a.name}: signed in`);
  } catch (e) {
    toast(String(e), 5000);
  }
}

// ------------------------------------------------------------ conversation

/** Keeps what is typed in the open conversation's composer as its draft (not while editing a message). */
function saveDraft() {
  if (!S.open || S.editing) return;
  const k = key(S.open.a, S.open.c);
  const text = $('#input').value;
  if (text.trim()) S.drafts[k] = text; else delete S.drafts[k];
  save('drafts', S.drafts);
}

async function openChannel(a, c) {
  const ch = S.channels.get(key(a, c));
  if (!ch) return;
  if (S.rail !== 'all' && S.rail !== a) S.rail = a;
  const switching = !isOpen(a, c);
  if (switching) { saveDraft(); clearPending(); closeAutocomplete(); $('#gallery-view')?.close(); }
  S.open = { a, c };
  if (switching) S.openCode.clear();
  S.messages = [];
  S.hasOlder = true;
  S.editing = null;
  if (S.panel?.type === 'thread') S.panel = null;
  save('last-open', { a, c });
  lastByAccount[a] = c;
  save('last-by-account', lastByAccount);
  $('#empty').hidden = true;
  $('#composer').hidden = false;
  hideInfo();
  const input = $('#input');
  input.placeholder = `Message ${isDirect(ch) ? ch.display_name : '#' + ch.display_name}`;
  // Each conversation has its own draft.
  if (switching) { input.value = S.drafts[key(a, c)] || ''; autosize(input); }
  // With news, open at the first unread message (everything after it is highlighted);
  // otherwise at the newest. Read before open_channel, which marks the conversation read.
  S.newSince = isUnread(ch) && ch.last_read > 0 ? ch.last_read : null;
  // Thread replies do not make a conversation unread: those since the last visit are new.
  S.threadSince = ch.last_read > 0 ? ch.last_read : null;
  S.seenThreads = new Map();
  S.seenBars = new Set();
  schedule('header', 'sidebar', 'rail', 'panel', 'typing', 'messages', 'me', 'home');
  invoke('open_channel', { account_id: a, channel_id: c });
  const token = ++S.openToken;
  S.opening = true;
  try {
    const msgs = await invoke('get_messages', { account_id: a, channel_id: c, limit: PAGE });
    if (token !== S.openToken) return;
    S.messages = msgs;
    S.hasOlder = msgs.length >= PAGE;
    S.opening = false;
    renderMessages('open');
  } catch (e) {
    if (token === S.openToken) { S.opening = false; schedule('messages'); }
    toast(String(e));
  }
  // On a phone the keyboard would cover half the conversation: it opens on a tap instead.
  if (!MOBILE) input.focus();
}

function closeChannel() {
  saveDraft();
  if (S.open) $('#input').value = '';
  S.open = null;
  S.messages = [];
  S.panel = null;
  invoke('open_channel', {});
  $('#empty').hidden = S.rail === 'home';
  $('#composer').hidden = true;
  refreshAll();
}

// ------------------------------------------------------------ home

/** Plain one-line text of a Markdown message. */
const plain = (md, max = 140) => {
  const t = String(md || '').replace(/```[\s\S]*?```/g, '[code]').replace(/[*_~`>#]/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

let homeTimer = 0;
RENDER.home = function renderHome() {
  const show = isPage(S.rail) && !S.open;
  document.body.classList.toggle('home-mode', show);
  $('#home').hidden = !show;
  if (!S.open) $('#empty').hidden = show;
  if (!show) return;
  if (S.rail === 'bookmarks') { renderBookmarks(); return; }
  if (S.rail === 'todo') { renderTodos(); return; }
  // Bursts of events (catch-up after connecting): at most one reload every 600 ms.
  if (!homeTimer) homeTimer = setTimeout(() => { homeTimer = 0; (homeTab() === 'catchup' ? loadCatchUp : loadHome)(); }, 600);
};

// Home shows the workspace cards, or the Catch-up across all of them.
const homeTab = () => (S.homeTab ??= load('homeTab') || 'workspaces');
const homeTabs = () => `<div class="seg big home-tabs">${[['workspaces', 'Workspaces'], ['catchup', 'Catch-up']]
  .map(([k, l]) => `<button class="${homeTab() === k ? 'on' : ''}" data-home-tab="${k}">${l}</button>`).join('')}</div>`;
const homeHello = () => { const h = new Date().getHours(); return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'; };

function setHomeTab(k) {
  S.homeTab = k;
  save('homeTab', k);
  if (k === 'catchup') { catchData = null; renderCatchUp(); loadCatchUp(); } else loadHome();
}

// ------------------------------------------------------------ catch-up

const SINCE = [['unread', 'Unread'], ['today', 'Today'], ['24h', '24 hours'], ['3d', '3 days'], ['7d', '7 days']];
const catchSince = () => (S.catchSince ??= load('catchSince') || 'unread');
/** The start of the time looked at; null for "since each conversation was last read". */
function sinceTime(k) {
  const day = 86400000;
  return { today: dayStart(), '24h': Date.now() - day, '3d': Date.now() - 3 * day, '7d': Date.now() - 7 * day }[k] ?? null;
}
let catchData = null; // the last catch-up, while it is on screen

async function loadCatchUp() {
  let data;
  try {
    data = await invoke('catch_up', { since: sinceTime(catchSince()) });
  } catch (e) {
    toast(String(e));
    return;
  }
  if (S.rail !== 'home' || S.open || homeTab() !== 'catchup') return;
  catchData = data;
  renderCatchUp();
}

/** A time that reads well whatever the span: the hour today, the day before. */
const whenShort = (ts) => (ts >= dayStart() ? fmtTime(ts) : `${shortDay(ts)} ${fmtTime(ts)}`);

function renderCatchUp() {
  const d = catchData;
  const where = (a, c) => {
    const ch = S.channels.get(key(a, c));
    return `<span class="cu-where">${ch ? `${glyph(ch)}<span>${esc(ch.display_name)}</span>` : '<span>A conversation</span>'}<span>${esc(account(a)?.name || '')}</span></span>`;
  };
  const line = (m) => `<div class="cu-line"><b>${esc(m.author_name)}</b><span>${esc(plain(m.text, 220) || (m.attachments?.length ? 'sent a file' : ''))}</span></div>`;
  const WHY = { direct: 'Direct', mention: 'Mention', everyone: '@channel' };

  const forYou = (d?.for_you || []).map(({ message: m, why, read }) => `
    <div class="cu-row ${read ? 'read' : ''}" data-a="${esc(m.account_id)}" data-c="${esc(m.channel_id)}" data-id="${esc(m.id)}" data-root="${esc(m.thread_root || '')}" data-kind="for-you">
      ${messageAvatar(m)}
      <div class="cu-main">
        <div class="cu-top"><b>${esc(m.author_name)}</b><span class="cu-why ${why}">${WHY[why]}</span>${where(m.account_id, m.channel_id)}
          ${m.thread_root ? `<span class="cu-in">${icon('reply')}in a thread</span>` : ''}<time>${esc(whenShort(m.ts))}</time></div>
        <div class="cu-text">${esc(plain(m.text, 400) || (m.attachments?.length ? 'sent a file' : ''))}</div>
      </div>
      <div class="cu-acts">
        <button class="icon-btn ${todoOf(m) ? 'on' : ''}" data-act="cu-todo" title="${todoOf(m) ? 'In your to-do list' : 'Add to to-do list'}">${icon('todo')}</button>
        <button class="todo-go" data-act="cu-open">Open${icon('chevron')}</button></div>
    </div>`).join('');
  const more = d && d.for_you_total > d.for_you.length ? `<p class="muted cu-more">and ${d.for_you_total - d.for_you.length} more, older</p>` : '';

  const threads = (d?.threads || []).map((t) => `
    <div class="cu-card ${t.read ? 'read' : ''}" data-a="${esc(t.account_id)}" data-c="${esc(t.channel_id)}" data-id="${esc(t.messages.at(-1)?.id || '')}" data-root="${esc(t.root?.id || t.messages.at(-1)?.thread_root || '')}" data-kind="thread">
      <div class="cu-top">${where(t.account_id, t.channel_id)}<span class="cu-count">${t.count} new ${t.count === 1 ? 'reply' : 'replies'}</span>
        <time>${esc(whenShort(t.messages.at(-1)?.ts || 0))}</time><button class="todo-go" data-act="cu-open">Open thread${icon('chevron')}</button></div>
      ${t.root ? `<div class="cu-root">${icon('reply')}<b>${esc(t.root.author_name)}</b><span>${esc(plain(t.root.text, 160))}</span></div>` : ''}
      ${t.messages.map(line).join('')}
    </div>`).join('');

  const busy = (d?.busy || []).map((b) => `
    <div class="cu-card ${b.read ? 'read' : ''}" data-a="${esc(b.account_id)}" data-c="${esc(b.channel_id)}" data-id="${esc(b.messages.at(-1)?.id || '')}" data-root="" data-kind="busy">
      <div class="cu-top">${where(b.account_id, b.channel_id)}<span class="cu-count">${b.count} ${b.count === 1 ? 'message' : 'messages'}</span>
        <span class="cu-people">${b.people} ${b.people === 1 ? 'person' : 'people'}</span><time>${esc(whenShort(b.messages.at(-1)?.ts || 0))}</time>
        <span class="cu-btns">${b.read ? '<span class="cu-done">Read</span>' : '<button class="btn" data-act="cu-read">Mark read</button>'}<button class="todo-go" data-act="cu-open">Open${icon('chevron')}</button></span></div>
      ${b.messages.map(line).join('')}
    </div>`).join('');

  // The service counts news the archive does not have yet: listed while it downloads.
  const pending = (d?.pending || []).map((p) => `
    <div class="cu-card" data-a="${esc(p.account_id)}" data-c="${esc(p.channel_id)}" data-id="" data-root="" data-kind="pending">
      <div class="cu-top">${where(p.account_id, p.channel_id)}<span class="cu-count">${p.count} new</span>
        ${p.mentions ? `<span class="cu-why mention">${p.mentions} ${p.mentions === 1 ? 'mention' : 'mentions'}</span>` : ''}
        <span class="cu-people">downloading...</span>
        <span class="cu-btns"><button class="btn" data-act="cu-read">Mark read</button><button class="todo-go" data-act="cu-open">Open${icon('chevron')}</button></span></div>
    </div>`).join('');

  const empty = d && !forYou && !threads && !busy && !pending;
  // A time span also lists what is read already: only the rest can be marked read.
  const unread = d && [...d.for_you, ...d.threads, ...d.busy, ...d.pending].some((x) => !x.read);
  const muted = d?.muted ? `<p class="muted cu-empty">${empty ? '' : 'Also: '}news in ${d.muted} ${d.muted === 1 ? 'conversation' : 'conversations'} set to Silent, not shown here.</p>` : '';
  const stat = (n, label, hot) => `<div class="cu-stat ${hot && n ? 'hot' : ''}"><b>${d ? count(n) : '-'}</b><span>${label}</span></div>`;
  const summary = !d ? 'Looking through your conversations...'
    : empty ? 'You are all caught up.'
    : `${d.messages} ${d.messages === 1 ? 'message' : 'messages'} in ${d.conversations} ${d.conversations === 1 ? 'conversation' : 'conversations'}.`;
  const section = (title, body, extra = '') => body ? `<section class="cu-section"><h2>${title}</h2>${body}${extra}</section>` : '';
  $('#home').innerHTML = `<div class="home-head"><h1>${homeHello()}</h1><p class="muted">${esc(summary)}</p></div>${homeTabs()}
    <div class="cu-bar"><div class="seg big">${SINCE.map(([k, l]) => `<button class="${catchSince() === k ? 'on' : ''}" data-since="${k}">${l}</button>`).join('')}</div>
      ${d && !empty && unread ? '<button class="btn" data-act="cu-read-all">Mark all read</button>' : ''}</div>
    <div class="cu-stats">${stat(d?.for_you_total || 0, 'for you', true)}${stat(d?.threads.length || 0, 'threads with replies')}
      ${stat(d?.messages || 0, 'messages')}${stat(d?.conversations || 0, 'conversations')}</div>
    ${empty ? `<p class="muted cu-empty">Nothing new ${catchSince() === 'unread' ? 'since you last read your conversations' : 'in this time'}.</p>` : ''}
    ${section('For you', forYou, more)}${section('Replies in your threads', threads)}${section('Busiest conversations', busy)}
    ${section('Not downloaded yet', pending)}${muted}`;
}

/** Clicks on the Catch-up; false when the click was not for it. */
function onCatchClick(e) {
  const tab = e.target.closest('[data-home-tab]');
  if (tab) { setHomeTab(tab.dataset.homeTab); return true; }
  if (homeTab() !== 'catchup') return false;
  const since = e.target.closest('[data-since]');
  if (since) {
    S.catchSince = since.dataset.since;
    save('catchSince', S.catchSince);
    catchData = null;
    renderCatchUp();
    loadCatchUp();
    return true;
  }
  if (e.target.closest('[data-act="cu-read-all"]')) {
    const d = catchData;
    const all = [...(d?.for_you || []).map((f) => [f.message.account_id, f.message.channel_id]), ...[...(d?.threads || []), ...(d?.busy || []), ...(d?.pending || [])].map((x) => [x.account_id, x.channel_id])];
    markRead([...new Map(all.map((p) => [p.join('\u0001'), p])).values()]);
    return true;
  }
  const row = e.target.closest('.cu-row, .cu-card');
  if (!row) return false;
  const { a, c, id, root } = row.dataset;
  if (e.target.closest('[data-act="cu-read"]')) { markRead([[a, c]]); return true; }
  if (e.target.closest('[data-act="cu-todo"]')) {
    const f = catchData?.for_you.find((x) => x.message.id === id && x.message.channel_id === c);
    if (f) addTodo(f.message).then(() => renderCatchUp());
    return true;
  }
  // Anywhere else on a row opens it: a reply in its thread, a message where it is.
  if (root) { openTarget(a, c, id || null, root); return true; }
  const m = catchData?.for_you.find((x) => x.message.id === id)?.message;
  if (m) jumpTo(a, c, id, m); else openChannel(a, c);
  return true;
}

async function markRead(channels) {
  try {
    await invoke('mark_conversations_read', { channels });
  } catch (e) {
    toast(String(e));
    return;
  }
  loadCatchUp();
}

// ------------------------------------------------------------ updates

/** Asks for a newer signed version. `manual`: from Settings, so errors are shown. */
export async function checkForUpdate(manual) {
  if (S.update.checking) return;
  Object.assign(S.update, { checking: true, error: '' });
  try {
    S.update.available = await invoke('check_update');
    S.update.checked = true;
  } catch (e) {
    // Offline or no release yet: quiet unless asked for.
    S.update.error = manual ? `Could not check: ${e}` : '';
  }
  S.update.checking = false;
  renderUpdateBar();
}

export async function installUpdate() {
  const u = S.update.available;
  if (!u) return;
  // Phone: the signed APK downloads in the browser, and Android installs it (only over this app
  // when it carries the same signature).
  if (MOBILE) {
    if (!u.download) { toast('This release has no APK attached yet'); return; }
    invoke('open_url', { url: u.download }).catch((x) => toast(String(x)));
    toast(`Downloading Agora ${u.version} in the browser: open the file when it is done to install it`, 8000);
    return;
  }
  toast(`Downloading Agora ${u.version}... Agora restarts when it is installed.`, 8000);
  try {
    await invoke('install_update');
  } catch (e) {
    toast(String(e), 6000);
  }
}

/** A small bar above your name when a newer version is ready to install. */
function renderUpdateBar() {
  let bar = $('#update-bar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'update-bar';
    $('#me-bar').before(bar);
    bar.addEventListener('click', (e) => { if (e.target.closest('[data-act="install-update"]')) installUpdate(); });
  }
  const u = S.update.available;
  bar.hidden = !u;
  bar.innerHTML = u ? `<span>Agora ${esc(u.version)} is available</span>
    <button data-act="install-update">${MOBILE ? 'Download' : 'Update and restart'}</button>` : '';
}

// ------------------------------------------------------------ bookmarks

const bkey = (m) => `${m.account_id}\u0001${m.channel_id}\u0001${m.id}`;

async function loadBookmarks() {
  try {
    S.bookmarkList = await invoke('get_bookmarks');
  } catch (e) {
    S.bookmarkList = [];
  }
  S.bookmarks = new Set(S.bookmarkList.map(bkey));
  schedule('messages', 'rail', 'home');
}

async function toggleBookmark(m) {
  const on = !S.bookmarks.has(bkey(m));
  try {
    await invoke('set_bookmark', { account_id: m.account_id, channel_id: m.channel_id, message_id: m.id, on });
  } catch (e) {
    toast(String(e));
    return;
  }
  if (on) {
    S.bookmarks.add(bkey(m));
    S.bookmarkList.unshift(m);
    toast('Bookmarked');
  } else {
    S.bookmarks.delete(bkey(m));
    S.bookmarkList = S.bookmarkList.filter((b) => bkey(b) !== bkey(m));
  }
  schedule('messages', 'rail', 'home');
}

/** Every bookmarked message, newest bookmark first, with where it is and a way back to it. */
function renderBookmarks() {
  const list = S.bookmarkList || [];
  const items = list.map((m) => {
    const ch = S.channels.get(key(m.account_id, m.channel_id));
    const acc = account(m.account_id);
    return `<article class="bm-item" data-a="${esc(m.account_id)}" data-c="${esc(m.channel_id)}" data-id="${esc(m.id)}">
      <div class="bm-where">${serviceMark(acc)}<span class="muted">${esc(acc?.name || '')}</span>
        ${ch ? `${glyph(ch)}<b>${esc(ch.display_name)}</b>` : '<b class="muted">Conversation not in your sidebar</b>'}
        <time>${esc(new Date(m.ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }))}</time></div>
      <div class="bm-msg">${messageHtml(m, false, true)}</div>
      <div class="bm-actions">
        ${ch ? `<button class="btn" data-act="bm-open">${icon('reply')}Go to message</button>` : ''}
        <button class="btn" data-act="bm-remove">${icon('close')}Remove bookmark</button></div>
    </article>`;
  }).join('');
  $('#home').innerHTML = `<div class="home-head"><h1>Bookmarks</h1>
      <p class="muted">${list.length ? `${list.length} saved ${list.length === 1 ? 'message' : 'messages'}, kept in Agora only.`
        : 'Bookmark a message with its bookmark button to find it here, whatever the workspace.'}</p></div>${savedTabs()}
    <div class="bm-list">${items}</div>`;
}

// ------------------------------------------------------------ to-do list

const PRIORITIES = [[1, 'High'], [2, 'Medium'], [3, 'Low']];
// Same form as bkey() of the message it is about; your own have an empty account and conversation.
const tkey = (t) => `${t.todo.account_id}\u0001${t.todo.channel_id}\u0001${t.todo.message_id}`;
const todoOf = (m) => S.todos.find((t) => tkey(t) === bkey(m));
const openTodos = () => S.todos.filter((t) => !t.todo.done_at).length;
// Cards whose whole message is shown, and cards with the note field opened (bkey of the message).
const todoExpanded = new Set();
const todoNoting = new Set();
const todoView = () => (S.todoView ??= { show: 'open', project: null, sort: 'priority', ...(load('todoView') || {}) });

async function loadTodos() {
  try {
    S.todos = await invoke('get_todos');
  } catch (e) {
    S.todos = [];
  }
  schedule('messages', 'rail', 'home');
}

/** From a message's hover bar: onto the list, or to the list when it is already there. */
async function addTodo(m) {
  if (todoOf(m)) { selectRail('todo'); return; }
  try {
    await invoke('add_todo', { account_id: m.account_id, channel_id: m.channel_id, message_id: m.id });
  } catch (e) {
    toast(String(e));
    return;
  }
  const todo = { account_id: m.account_id, channel_id: m.channel_id, message_id: m.id, created_at: Date.now(),
    priority: 0, project: '', note: '', due: null, done_at: null };
  S.todos.unshift({ todo, message: m });
  toast('Added to your to-do list');
  schedule('messages', 'rail', 'home');
}

/** A to-do of your own, typed on the page; it joins the project being shown. */
async function addOwnTodo(input) {
  const text = input.value.trim();
  if (!text) return;
  const v = todoView();
  try {
    const todo = await invoke('add_own_todo', { text, project: v.project || '' });
    S.todos.unshift({ todo, message: null });
  } catch (e) {
    toast(String(e));
    return;
  }
  input.value = '';
  if (v.show === 'done') setTodoView({ show: 'open' });
  schedule('rail', 'home');
}

/** Saves `changes` (priority, project, note, due, done, text) for one to-do. */
async function updateTodo(t, changes) {
  const { done = !!t.todo.done_at, ...fields } = changes;
  try {
    t.todo = await invoke('update_todo', { todo: { ...t.todo, ...fields }, done });
  } catch (e) {
    toast(String(e));
  }
  schedule('rail', 'home');
}

async function removeTodo(t) {
  try {
    await invoke('remove_todo', { account_id: t.todo.account_id, channel_id: t.todo.channel_id, message_id: t.todo.message_id });
  } catch (e) {
    toast(String(e));
    return;
  }
  S.todos = S.todos.filter((x) => x !== t);
  schedule('messages', 'rail', 'home');
}

/** Due dates are whole days: local midnight, shown and typed as YYYY-MM-DD. */
const dayStart = (ms = Date.now()) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
const dayInput = (ms) => { if (!ms) return ''; const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const dayFromInput = (v) => { const [y, m, d] = v.split('-').map(Number); return y ? new Date(y, m - 1, d).getTime() : null; };
const shortDay = (ms) => new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short', year: new Date(ms).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });

/** How long until a due day, in words, with how urgent it looks. */
function daysLeft(due, today) {
  const n = Math.round((due - today) / 86400000);
  if (n < 0) return { cls: 'late', text: `${-n} ${-n === 1 ? 'day' : 'days'} late` };
  if (n === 0) return { cls: 'late', text: 'Due today' };
  if (n === 1) return { cls: 'soon', text: 'Tomorrow' };
  return { cls: n <= 3 ? 'soon' : '', text: `${n} days left` };
}

/** The priority picker: one row per level, each with its coloured flag. */
function showPriorityMenu(anchor, t) {
  const row = (p, label) => `<button class="prio-opt p${p} ${t.todo.priority === p ? 'on' : ''}" data-p="${p}">${icon('flag')}${label}</button>`;
  showPopover(anchor, `<div class="menu prio-menu">${PRIORITIES.map(([p, label]) => row(p, label)).join('')}${row(0, 'No priority')}</div>`, (pop) => {
    // Under the pill, from its left edge (popovers open leftwards by default).
    pop.style.left = `${Math.max(8, Math.min(anchor.getBoundingClientRect().left, window.innerWidth - pop.offsetWidth - 8))}px`;
    pop.addEventListener('click', (e) => {
      const b = e.target.closest('[data-p]');
      if (!b) return;
      closePopover();
      updateTodo(t, { priority: +b.dataset.p });
    });
  });
}

function sortTodos(list, sort) {
  const prio = (t) => t.todo.priority || 9;
  const due = (t) => t.todo.due ?? Infinity;
  const by = {
    priority: (a, b) => prio(a) - prio(b) || due(a) - due(b) || b.todo.created_at - a.todo.created_at,
    due: (a, b) => due(a) - due(b) || prio(a) - prio(b) || b.todo.created_at - a.todo.created_at,
    newest: (a, b) => b.todo.created_at - a.todo.created_at,
  }[sort] || (() => 0);
  // Open first in the chosen order; done ones after, most recently done first.
  return [...list].sort((a, b) => !!a.todo.done_at - !!b.todo.done_at
    || (a.todo.done_at ? b.todo.done_at - a.todo.done_at : by(a, b)));
}

/** The to-do list: filters by state and project, then one card per message. */
function renderTodos() {
  const v = todoView();
  const all = S.todos;
  const open = openTodos();
  const projects = [...new Set(all.map((t) => t.todo.project).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  if (v.project && !projects.includes(v.project)) v.project = null;
  const inProject = (t) => v.project === null || t.todo.project === v.project;
  const shown = sortTodos(all.filter((t) => inProject(t)
    && (v.show === 'all' || (v.show === 'done') === !!t.todo.done_at)), v.sort);
  const openIn = (p) => all.filter((t) => !t.todo.done_at && t.todo.project === p).length;
  const today = dayStart();

  const seg = (val, label) => `<button class="${v.show === val ? 'on' : ''}" data-todo-show="${val}">${label}</button>`;
  const projChip = (p, label, n) => `<button class="todo-proj ${v.project === p ? 'on' : ''}" data-todo-project="${esc(p ?? '\u0000')}">${esc(label)}${n ? `<span>${n}</span>` : ''}</button>`;
  const bar = all.length ? `<div class="todo-bar">
      <div class="seg big">${seg('open', `Open${open ? ` <span>${open}</span>` : ''}`)}${seg('done', 'Done')}${seg('all', 'All')}</div>
      <div class="todo-projs">${projChip(null, 'All projects', 0)}${projects.map((p) => projChip(p, p, openIn(p))).join('')}
        ${projects.length && all.some((t) => !t.todo.project) ? projChip('', 'No project', openIn('')) : ''}</div>
      <label class="todo-sort muted">Sort <select data-todo-sort>
        ${[['priority', 'Priority'], ['due', 'Due date'], ['newest', 'Newest']].map(([k, l]) => `<option value="${k}" ${v.sort === k ? 'selected' : ''}>${l}</option>`).join('')}
      </select></label></div>` : '';

  const items = shown.map((t) => {
    const { todo, message: m } = t;
    const k = tkey(t);
    const prioName = PRIORITIES.find(([p]) => p === todo.priority)?.[1];
    const left = todo.due && !todo.done_at ? daysLeft(todo.due, today) : null;
    const when = `<time title="${todo.done_at ? 'Done' : 'Added'} ${esc(new Date(todo.done_at || todo.created_at).toLocaleString())}">${todo.done_at ? `done ${esc(shortDay(todo.done_at))}` : `added ${esc(shortDay(todo.created_at))}`}</time>`;
    let about;
    if (m) {
      const ch = S.channels.get(key(m.account_id, m.channel_id));
      const acc = account(m.account_id);
      const files = m.attachments?.length ? `<span class="todo-files">${icon('clip')}${m.attachments.length}</span>` : '';
      about = `<div class="todo-where"><span class="chan">${serviceMark(acc)}${ch ? `${glyph(ch)}${esc(ch.display_name)}` : 'Conversation not in your sidebar'}</span>
          <span>${esc(acc?.name || '')}</span>${when}
          ${ch ? `<button class="todo-go" data-act="todo-open">Open in chat${icon('chevron')}</button>` : ''}</div>
        <div class="todo-text ${todoExpanded.has(k) ? 'open' : ''}" title="Click to show all"><b>${esc(m.author_name)}</b> ${files}${namedChannelRefs(renderMarkdown(m.text, m.account_id), m.account_id)}</div>`;
    } else {
      about = `<div class="todo-where"><span class="chan">${icon('person')}Your own to-do</span>${when}</div>
        <input type="text" class="todo-own" data-field="text" value="${esc(todo.text)}" placeholder="What to do" spellcheck="true">`;
    }
    return `<article class="todo-item ${todo.done_at ? 'done' : ''}" data-a="${esc(todo.account_id)}" data-c="${esc(todo.channel_id)}" data-id="${esc(todo.message_id)}">
      <button class="todo-check" data-act="todo-done" title="${todo.done_at ? 'Mark not done' : 'Mark done'}">${icon('todo')}</button>
      <div class="todo-main">
        <div class="todo-top">
          <button class="todo-prio p${todo.priority}" data-act="todo-prio" title="Set the priority">${icon('flag')}${prioName || 'Priority'}</button>
          <label class="todo-due ${todo.due ? `set ${left?.cls || ''}` : ''}" title="${todo.due ? 'Change the due date' : 'Set a due date'}">${icon('clock')}${todo.due
            ? `<span class="due-day">${esc(shortDay(todo.due))}</span>${left ? `<span>${esc(left.text)}</span>` : ''}` : 'Due date'}
            <input type="date" data-field="due" value="${dayInput(todo.due)}" tabindex="-1"></label>
          <label class="todo-project ${todo.project ? 'set' : ''}" title="Project">${icon('folder')}<input type="text" data-field="project"
            list="todo-projects" placeholder="Project" value="${esc(todo.project)}" spellcheck="false"></label>
          <span class="todo-acts">
            <button class="icon-btn ${todo.note ? 'on' : ''}" data-act="todo-note" title="Note">${icon('edit')}</button>
            <button class="icon-btn" data-act="todo-remove" title="Remove from the list">${icon('trash')}</button></span>
        </div>
        ${about}
        ${todo.note || todoNoting.has(k) ? `<input type="text" class="todo-note" data-field="note" placeholder="Add a note..." value="${esc(todo.note)}">` : ''}
      </div>
    </article>`;
  }).join('');

  const counts = all.length ? `${open} open, ${all.length - open} done. Kept in Agora only.`
    : 'Type a to-do below, or add a message with the to-do button in its hover bar. Then give it a priority, a due date and a project, and tick it off when it is done.';
  const composer = `<form class="todo-new">${icon('plus')}<input type="text" data-new-todo
      placeholder="Add a to-do${v.project ? ` to ${esc(v.project)}` : ''}... (Enter)" spellcheck="true"><button class="btn primary">Add</button></form>`;
  const empty = all.length && !shown.length
    ? `<p class="muted todo-empty">${v.show === 'open' ? 'Nothing open here. Well done.' : 'Nothing here.'}</p>` : '';
  // Saves and incoming events redraw the page: keep the field being typed in, with its text.
  const focused = document.activeElement?.closest?.('#home .todo-item [data-field], #home [data-new-todo]');
  const refocus = focused && { id: focused.closest('.todo-item')?.dataset.id, field: focused.dataset.field,
    value: focused.value, at: focused.type === 'text' ? focused.selectionStart : null };
  $('#home').innerHTML = `<div class="home-head"><h1>To-do</h1><p class="muted">${counts}</p></div>${savedTabs()}${bar}${composer}
    <datalist id="todo-projects">${projects.map((p) => `<option value="${esc(p)}">`).join('')}</datalist>
    <div class="bm-list todo-list">${items}${empty}</div>`;
  if (refocus) {
    const item = [...$('#home').querySelectorAll('.todo-item')].find((x) => x.dataset.id === refocus.id);
    const field = refocus.field ? item?.querySelector(`[data-field="${refocus.field}"]`) : $('#home [data-new-todo]');
    if (field) {
      field.value = refocus.value;
      field.focus();
      if (refocus.at !== null) field.setSelectionRange(refocus.at, refocus.at);
    }
  }
}

function setTodoView(changes) {
  Object.assign(todoView(), changes);
  save('todoView', S.todoView);
  schedule('home');
}

/** Clicks on the to-do page; false when the click was not for it. */
function onTodoClick(e) {
  const show = e.target.closest('[data-todo-show]');
  if (show) { setTodoView({ show: show.dataset.todoShow }); return true; }
  const proj = e.target.closest('[data-todo-project]');
  if (proj) { const p = proj.dataset.todoProject; setTodoView({ project: p === '\u0000' ? null : p }); return true; }
  const t = todoAt(e.target);
  if (!t) return false;
  const k = tkey(t);
  if (e.target.closest('[data-act="todo-done"]')) { updateTodo(t, { done: !t.todo.done_at }); return true; }
  const prio = e.target.closest('[data-act="todo-prio"]');
  if (prio) { showPriorityMenu(prio, t); return true; }
  // The date field is hidden under the label: open the system's date picker.
  const due = e.target.closest('.todo-due');
  if (due) { e.preventDefault(); try { due.querySelector('input').showPicker(); } catch { /* picker unavailable */ } return true; }
  if (e.target.closest('[data-act="todo-note"]')) {
    todoNoting.add(k);
    renderTodos();
    [...$('#home').querySelectorAll('.todo-item')].find((x) => todoAt(x) === t)?.querySelector('.todo-note')?.focus();
    return true;
  }
  if (e.target.closest('[data-act="todo-remove"]')) { removeTodo(t); return true; }
  if (e.target.closest('[data-act="todo-open"]')) { jumpTo(t.message.account_id, t.message.channel_id, t.message.id, t.message); return true; }
  const link = e.target.closest('a[data-url]');
  if (link) { e.preventDefault(); invoke('open_url', { url: link.dataset.url }).catch((x) => toast(String(x))); return true; }
  // The message shows two lines; a click shows all of it (and back), unless text is being selected.
  const text = e.target.closest('.todo-text');
  if (text && !String(getSelection())) {
    if (todoExpanded.has(k)) todoExpanded.delete(k); else todoExpanded.add(k);
    text.classList.toggle('open', todoExpanded.has(k));
  }
  return true;
}

const todoAt = (el) => {
  const item = el.closest('.todo-item');
  return item && S.todos.find((t) => t.todo.account_id === item.dataset.a && t.todo.channel_id === item.dataset.c && t.todo.message_id === item.dataset.id);
};

/** Project, note, due date and your own text are saved when the field is left (or Enter is pressed). */
function onTodoChange(e) {
  if (e.target.matches('[data-todo-sort]')) { setTodoView({ sort: e.target.value }); return; }
  const field = e.target.dataset.field;
  const t = field && todoAt(e.target);
  if (!t) return;
  const value = field === 'due' ? dayFromInput(e.target.value) : e.target.value;
  // A to-do of your own always says something.
  if (field === 'text' && !value.trim()) { e.target.value = t.todo.text; return; }
  if (field === 'note' && !value) todoNoting.delete(tkey(t));
  if ((t.todo[field] ?? null) !== (value ?? null)) updateTodo(t, { [field]: value });
}

async function loadHome() {
  let items = [];
  try { items = await invoke('home'); } catch (e) { toast(String(e)); }
  if (S.rail !== 'home' || S.open) return;
  const accounts = enabledAccounts();
  const totals = { mentions: 0, unread: 0 };
  const stats = new Map(accounts.map((a) => [a.id, { mentions: 0, unread: 0 }]));
  for (const c of S.channels.values()) {
    const s = stats.get(c.account_id);
    if (!s || !isUnread(c)) continue;
    s.mentions += c.mentions;
    s.unread += 1;
    totals.mentions += c.mentions;
    totals.unread += 1;
  }
  const hello = homeHello();
  const summary = !accounts.length ? 'Add a workspace in Settings to get started.'
    : !totals.unread ? 'You are all caught up.'
    : `${totals.unread} ${totals.unread === 1 ? 'conversation' : 'conversations'} with news${totals.mentions ? `, ${totals.mentions} ${totals.mentions === 1 ? 'mention' : 'mentions'}` : ''}.`;
  const STATUS = { online: ['ok', 'Connected'], offline: ['warn', 'Offline'], auth_expired: ['bad', 'Signed out'], connecting: ['warn', 'Connecting'] };
  const card = (a) => {
    const s = stats.get(a.id);
    const [cls, label] = STATUS[S.conn[a.id]?.state] || ['warn', 'Not connected'];
    const mine = items.filter((i) => i.channel.account_id === a.id);
    // Conversations as small threads: name, then the latest lines as speech bubbles.
    const body = mine.length ? mine.map((i) => `<button class="home-item" data-a="${esc(a.id)}" data-c="${esc(i.channel.id)}"
        data-id="${esc(i.messages.at(-1)?.id || '')}" data-root="${esc(i.messages.at(-1)?.thread_root || '')}">
        <div class="hi-where">${glyph(i.channel)}<b>${esc(i.channel.display_name)}</b>${i.channel.group ? `<span class="muted">${esc(i.channel.group)}</span>` : ''}${badgeHtml(i.channel)}</div>
        ${i.messages.slice(-2).map((m) => `<div class="hi-msg">${messageAvatar(m, 'xs')}<div class="bubble"><span class="who">${esc(m.author_name)}${m.thread_root ? `<span class="in-thread">${icon('reply')}in thread</span>` : ''}</span>
          <span class="txt">${esc(plain(m.text) || (m.attachments?.length ? 'sent a file' : ''))}</span></div><time>${fmtTime(m.ts)}</time></div>`).join('')}
      </button>`).join('')
      : `<div class="all-read">${s.unread ? 'News in muted conversations' : 'Nothing new here'}</div>`;
    const ink = inkFor(a.color);
    return `<section class="ws-card ${mine.length ? '' : 'calm'}" style="--c:${esc(a.color)};--cf:${ink}">
      <header data-rail="${esc(a.id)}" title="Open ${esc(a.name)}">
        <span class="ws-mark">${accountIcon(a)}</span>
        <div class="ws-title"><b>${esc(a.name)}</b><span><i class="conn ${cls}"></i>${esc(kindName(a.kind))} · ${label}</span></div>
        <div class="ws-counts">
          <span class="count ${s.mentions ? 'hot' : ''}"><b>${count(s.mentions)}</b><small>mentions</small></span>
          <span class="count"><b>${count(s.unread)}</b><small>with news</small></span>
        </div>
      </header>
      <div class="ws-body">${body}</div>
      </section>`;
  };
  if (homeTab() !== 'workspaces') return;
  $('#home').innerHTML = `<div class="home-head"><h1>${hello}</h1><p class="muted">${esc(summary)}</p></div>${accounts.length ? homeTabs() : ''}
    <div class="home-grid">${accounts.map(card).join('')}</div>`;
}

/** Channel headers are Markdown too (links to agendas, minutes...): render them on one line. */
function inlineMarkdown(text) {
  if (!text.trim()) return '';
  return renderMarkdown(text.replace(/\s*\n+\s*/g, '  ·  '))
    .replace(/<\/?(p|ul|ol|li|blockquote|h\d)[^>]*>/g, ' ')
    .replace(/<br\s*\/?>/g, ' ');
}

RENDER.header = function renderHeader() {
  const h = $('#ch-header');
  const c = S.open && S.channels.get(key(S.open.a, S.open.c));
  if (!c) { h.innerHTML = ''; return; }
  const acc = account(c.account_id);
  // The workspace in view needs no naming; Home, All conversations and Bookmarks mix them.
  const where = [c.group, railAccount() ? null : acc?.name].filter(Boolean).join(' · ');
  const back = MOBILE ? `<button class="icon-btn m-back" data-act="m-back" title="Back">${icon('back')}</button>` : '';
  h.innerHTML = `${back}<div class="hdr-title">${glyph(c)}<b>${esc(c.display_name)}</b>
      <span class="svc-name">${esc(where)}</span><span class="topic" title="${esc(c.topic || '')}">${inlineMarkdown(c.topic || '')}</span></div>
    <button class="icon-btn ${c.starred ? 'on' : ''}" data-act="star" title="${c.starred ? 'Remove from favorites' : 'Add to favorites'}">${icon('star')}</button>
    ${MOBILE ? '' : `<button class="icon-btn" data-act="prefs" title="Notifications for this conversation${c.muted ? ' (off)' : ''}">${icon(c.muted ? 'bellOff' : 'bell')}</button>`}
    <button class="icon-btn ${S.panel?.type === 'gallery' ? 'on' : ''}" data-act="gallery" title="Details: description, members, bookmarks, pins">${icon('info')}</button>
    <button class="icon-btn ${S.panel?.type === 'media' ? 'on' : ''}" data-act="media" title="Images, links and files">${icon('shared')}</button>
    ${peopleButton(c)}`;
};

/** A direct message's person (a conversation's members are in Details). */
function peopleButton(c) {
  const peer = c.kind === 'dm' ? c.peers[0] : null;
  if (!peer) return '';
  const on = S.panel?.type === 'person' && S.panel.u === peer.id;
  return `<button class="icon-btn ${on ? 'on' : ''}" data-act="peer" title="Profile">${icon('person')}</button>`;
}

const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function fmtDay(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(Date.now() - 864e5);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}

/** "Ada Lovelace, Grace Hopper and you": who reacted, you last. */
function reactorNames(m, r) {
  const me = account(m.account_id)?.self_user_id;
  const names = r.users.filter((u) => u !== me).map((u) => m.reactors?.[u]?.name || 'someone');
  if (r.users.includes(me)) names.push('you');
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] || '';
}

function reactionsHtml(m) {
  if (!m.reactions?.length) return '';
  const me = account(m.account_id)?.self_user_id;
  return `<div class="reactions">${m.reactions.map((r) => `<button class="reaction ${r.users.includes(me) ? 'mine' : ''}"
    data-act="toggle-reaction" data-emoji="${esc(r.emoji)}" title=":${esc(r.emoji)}: ${esc(reactorNames(m, r))} (right-click for the list)">${emoji(r.emoji, m.account_id)} ${r.users.length}</button>`).join('')}</div>`;
}

/** Everyone who reacted with one emoji, with their picture; a name opens their profile. */
function showReactors(anchor, m, name, inPanel) {
  const r = m.reactions?.find((x) => x.emoji === name);
  if (!r) return;
  const me = account(m.account_id)?.self_user_id;
  const rows = r.users.map((u) => {
    const p = m.reactors?.[u];
    const shown = u === me ? `${p?.name || 'You'} (you)` : p?.name || 'Someone';
    return `<button data-person="${esc(u)}">${avatarHtml({ avatar_url: p?.avatar }, p?.name || '?', undefined, 'xs')}<span>${esc(shown)}</span></button>`;
  }).join('');
  showPopover(anchor, `<div class="menu reactors"><div class="menu-label">${emoji(name)} :${esc(name)}: · ${r.users.length}</div>${rows}</div>`, (pop) => {
    pop.addEventListener('click', (e) => {
      const b = e.target.closest('[data-person]');
      if (!b) return;
      closePopover();
      openPerson(m.account_id, b.dataset.person, inPanel ? S.panel : null);
    });
  });
}

const fmtSize = (n) => (!n ? '' : n < 1e3 ? `${n} B` : n < 1e6 ? `${Math.round(n / 1e3)} KB` : `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`);
/** "PDF", "DOCX"...: the file's extension, for its card. */
const fileKind = (name) => (/\.([a-z0-9]{1,5})$/i.exec(name || '')?.[1] || 'file').toUpperCase();

/**
 * Images open in the viewer; any other file is a card (its preview when the service has one)
 * that Agora downloads signed in and opens with the system's app.
 */
function attachmentsHtml(m) {
  if (!m.attachments?.length) return '';
  return `<div class="attachments">${m.attachments.map((f) => isVideo(f) && filePath(f, m.account_id) ? videoCardHtml(f, m.account_id) : ((f.mime || '').startsWith('image/')
    // A GIF's thumbnail is a still frame: the file itself is shown, so it moves.
    ? `<img src="${esc(isGif(f) ? f.url : f.thumb_url || f.url)}" data-full="${esc(f.url)}" alt="${esc(f.name)}" loading="lazy">`
    : `<button class="file-card" data-file="${esc(filePath(f, m.account_id))}" data-mime="${esc(f.mime || '')}" data-name="${esc(f.name)}" data-href="${esc(f.url)}" title="Open ${esc(f.name)}">
        ${f.thumb_url ? `<img class="file-thumb" src="${esc(f.thumb_url)}" alt="" loading="lazy">` : pdfThumbHtml(f, m.account_id)}
        <span class="file-line"><span class="file-kind">${esc(fileKind(f.name))}</span><span class="file-name">${esc(f.name)}</span>
        <span class="file-size">${esc(fmtSize(f.size))}</span></span></button>`)).join('')}</div>`;
}

// ------------------------------------------------------------ videos

const isVideo = (f) => (f.mime || '').startsWith('video/') || /\.(mp4|m4v|mov|webm)$/i.test(f.name || '');
const fmtDuration = (ms) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

/**
 * A video in a message: its first frame (when the service has one) with a play button, its
 * length and name. Nothing is downloaded until it is played; it then plays right there.
 */
function videoCardHtml(f, a) {
  const path = filePath(f, a);
  const ratio = f.width && f.height ? `${f.width} / ${f.height}` : '16 / 9';
  const meta = [f.duration_ms ? fmtDuration(f.duration_ms) : '', fmtSize(f.size)].filter(Boolean).join(' · ');
  return `<div class="video-card" data-vid="${esc(`${a} ${path}`)}" data-src="${esc(`${MEDIA_ORIGIN}/${a}/~video${path}`)}" style="aspect-ratio:${ratio}">
    ${f.thumb_url ? `<img class="poster" src="${esc(f.thumb_url)}" alt="" loading="lazy">` : ''}
    <button class="play" data-act="play-video" title="Play ${esc(f.name)}">${icon('play')}</button>
    <span class="video-meta"><span class="file-name">${esc(f.name)}</span>${meta ? `<span>${esc(meta)}</span>` : ''}</span></div>`;
}

/** Plays a video card in place: the file is downloaded once, then streamed from the disk. */
function playVideo(card) {
  if (card.classList.contains('playing')) return;
  card.classList.add('playing', 'loading');
  const v = document.createElement('video');
  v.controls = true;
  v.autoplay = true;
  v.preload = 'auto';
  v.src = card.dataset.src;
  v.addEventListener('canplay', () => card.classList.remove('loading'), { once: true });
  v.addEventListener('error', () => {
    card.classList.remove('loading', 'playing');
    card.classList.add('failed');
    v.remove();
    toast('This video could not be played here: open it with the file button.', 4000);
  }, { once: true });
  card.querySelector('.play')?.remove();
  card.appendChild(v);
}

/** Playing videos survive a redraw of the list around them (new messages, reactions...). */
function keepPlaying(box) {
  const live = new Map();
  box.querySelectorAll('.video-card.playing').forEach((el) => live.set(el.dataset.vid, el));
  return live;
}
function restorePlaying(box, live) {
  if (!live.size) return;
  box.querySelectorAll('.video-card').forEach((el) => {
    const old = live.get(el.dataset.vid);
    if (old) { el.replaceWith(old); live.delete(el.dataset.vid); }
  });
}

/** A profile picture on its own over the app (no zoom): click or Esc closes it. */
function quickView(src) {
  if (!src) return;
  const v = document.createElement('div');
  v.className = 'quick-view';
  v.innerHTML = `<img src="${esc(src)}" alt="">`;
  const close = () => { v.remove(); document.removeEventListener('keydown', key, true); };
  const key = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  v.addEventListener('click', close);
  document.addEventListener('keydown', key, true);
  document.body.appendChild(v);
}

/** An animated picture: a .gif file, or one from a GIF site. */
const GIF_RE = /\.gif($|[?#])/i;
const isGif = (f) => f.mime === 'image/gif' || GIF_RE.test(f.name || '') || GIF_RE.test(f.url || '');

/**
 * The service path to download a file through Agora. Messages archived before 0.3.0 have none:
 * it comes from the saved link (Mattermost, Rocket.Chat) or the file id (Slack).
 */
function filePath(f, a) {
  if (f.path) return f.path;
  const mm = /\/api\/v4\/files\/([\w]+)/.exec(f.url || '');
  if (mm) return `/files/${mm[1]}`;
  const rc = /(\/file-upload\/[^?#]+)/.exec(f.url || '');
  if (rc) return decodeURI(rc[1]);
  if (account(a)?.kind === 'slack' && /^F\w+$/.test(f.id || '')) return `/file/${f.id}`;
  return '';
}

/** PDFs open inside Agora. */
const viewsPdf = (name, mime) => (mime === 'application/pdf' || /\.pdf$/i.test(name || ''));

/** A PDF over the app, drawn by Agora (ui/js/pdfview.js, loaded on first use). */
async function openPdfViewer(a, path, name) {
  (await import('./pdfview.js')).openPdf(a, path, name);
}

// PDFs without a preview from the service: the first page, drawn when the card is on screen,
// kept as a small picture (the list is redrawn often). Large files are left alone.
const PDF_THUMB_MAX = 15e6;
const pdfThumbs = new Map(); // "account path" -> data URL, the most recent last
function pdfThumbHtml(f, a) {
  const path = filePath(f, a);
  if (!path || !viewsPdf(f.name, f.mime) || (f.size && f.size > PDF_THUMB_MAX)) return '';
  const known = pdfThumbs.get(`${a} ${path}`);
  return known ? `<img class="file-thumb" src="${known}" alt="">`
    : `<div class="file-thumb pdf-pending" data-a="${esc(a)}" data-path="${esc(path)}"></div>`;
}
let thumbWatch = null;
/** Starts drawing the previews of PDF cards that are (nearly) on screen. */
function watchPdfThumbs(root) {
  thumbWatch ??= new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      thumbWatch.unobserve(e.target);
      drawPdfThumb(e.target.dataset.a, e.target.dataset.path);
    }
  }, { rootMargin: '300px' });
  root.querySelectorAll('.pdf-pending:not([data-watched])').forEach((el) => { el.dataset.watched = '1'; thumbWatch.observe(el); });
}
const thumbsDrawing = new Set();
async function drawPdfThumb(a, path) {
  const k = `${a} ${path}`;
  if (pdfThumbs.has(k) || thumbsDrawing.has(k)) return;
  thumbsDrawing.add(k);
  try {
    const url = await (await import('./pdfview.js')).firstPage(a, path, 300);
    pdfThumbs.set(k, url);
    if (pdfThumbs.size > 60) pdfThumbs.delete(pdfThumbs.keys().next().value);
    for (const el of document.querySelectorAll('.pdf-pending')) {
      if (el.dataset.a === a && el.dataset.path === path) el.outerHTML = `<img class="file-thumb" src="${url}" alt="">`;
    }
  } catch {
    // No preview: the card still opens the file.
    for (const el of document.querySelectorAll('.pdf-pending')) if (el.dataset.path === path) el.remove();
  } finally {
    thumbsDrawing.delete(k);
  }
}

/** Downloads a file signed in and opens it; without a download path, the browser link. */
async function openFile(a, el) {
  const { file, name, href } = el.dataset;
  if (file && viewsPdf(name, el.dataset.mime)) { openPdfViewer(a, file, name); return; }
  if (!file) { invoke('open_url', { url: href }).catch((x) => toast(String(x))); return; }
  if (el.classList.contains('busy')) return;
  el.classList.add('busy');
  // Said only when it takes a moment: a file downloaded before opens at once.
  const slow = setTimeout(() => toast(`Downloading ${name}...`, 600000), 400);
  try {
    const r = await invoke('open_attachment', { account_id: a, path: file, name });
    clearTimeout(slow);
    toast(r.downloaded
      ? `Downloaded ${name} (${fmtBytes(r.bytes)}). Kept 7 days: Settings, Privacy & storage.`
      : `Opened ${name} from Agora's downloads`, 5000);
  } catch (e) {
    clearTimeout(slow);
    toast(`${name}: ${e}`);
  } finally {
    el.classList.remove('busy');
  }
}

// Link previews hidden in Agora only (someone else's message, or a service that cannot remove them).
const hiddenPreviews = new Set(load('hidden-previews') || []);
const previewKey = (m, l) => `${m.account_id}|${m.channel_id}|${m.id}|${l.url}`;

function linksHtml(m) {
  if (!S.settings?.link_previews || !m.links?.length) return '';
  return m.links.map((l, i) => {
    if (hiddenPreviews.has(previewKey(m, l))) return '';
    const everyone = m.is_self && l.id && account(m.account_id)?.kind === 'slack';
    return `<div class="link-card"><button class="link-x" data-act="remove-preview" data-li="${i}" title="${everyone ? 'Remove preview' : 'Hide preview'}">${icon('close')}</button>
      <a class="t" href="${esc(l.url)}" data-url="${esc(l.url)}">${esc(l.title || l.url)}</a>
      ${l.description ? `<div class="d">${esc(l.description)}</div>` : ''}${l.image_url ? `<img src="${esc(l.image_url)}" data-full="${esc(l.image_url)}" loading="lazy" alt="">` : ''}</div>`;
  }).join('');
}

/** The × of a link preview: removes it for everyone (your own Slack message) or hides it here. */
async function removePreview(m, i) {
  const l = m.links?.[i];
  if (!l) return;
  const hideHere = () => { hiddenPreviews.add(previewKey(m, l)); save('hidden-previews', [...hiddenPreviews].slice(-2000)); schedule('messages', 'panel'); };
  if (m.is_self && l.id && account(m.account_id)?.kind === 'slack') {
    try {
      await invoke('remove_link_preview', { account_id: m.account_id, channel_id: m.channel_id, message_id: m.id, preview_id: l.id });
      m.links = m.links.filter((x) => x !== l);
      schedule('messages', 'panel');
    } catch (e) {
      hideHere();
      toast(`Slack did not remove it (${e}); hidden here instead.`, 5000);
    }
  } else hideHere();
}

function toolsHtml(m, inThread) {
  if (m.deleted) return '';
  const marked = S.bookmarks.has(bkey(m));
  return `<div class="msg-tools">
    ${topEmoji(4).map((n) => `<button class="icon-btn quick" data-act="quick-react" data-emoji="${esc(n)}" title=":${esc(n)}:">${EMOJI[n]}</button>`).join('')}
    <button class="icon-btn" data-act="react" title="Add reaction">${icon('smile')}</button>
    <button class="icon-btn ${marked ? 'on' : ''}" data-act="bookmark" title="${marked ? 'Remove bookmark' : 'Bookmark'}">${icon('bookmark')}</button>
    <button class="icon-btn ${todoOf(m) ? 'on' : ''}" data-act="todo" title="${todoOf(m) ? 'In your to-do list: open it' : 'Add to to-do list'}">${icon('todo')}</button>
    ${inThread ? '' : `<button class="icon-btn" data-act="thread" title="Reply in thread">${icon('reply')}</button>`}
    <button class="icon-btn" data-act="msg-more" title="More: copy link, mark unread">${icon('more')}</button>
    ${m.is_self ? `<button class="icon-btn" data-act="edit" title="Edit">${icon('edit')}</button>
      <button class="icon-btn" data-act="delete" title="Delete (click twice)">${icon('trash')}</button>` : ''}</div>`;
}

/** The author's picture (lazy, falls back to initials when it cannot load). */
function messageAvatar(m, size = '') {
  const fallback = initials(m.author_name);
  const who = personAttrs(m);
  return m.author_avatar
    ? `<span class="av ${size}"${who}><img src="${esc(m.author_avatar)}" alt="" loading="lazy" data-fallback="${fallback}"></span>`
    : `<span class="av ${size}"${who}>${fallback}</span>`;
}

/** Makes an author's picture or name open their profile. */
const personAttrs = (m) => (m.author_id ? ` data-person="${esc(m.author_id)}" data-pa="${esc(m.account_id)}" title="View profile"` : '');

/** `#C06D36MQYVA` left by older Slack messages: shown as the conversation's name when known. */
function namedChannelRefs(html, acc) {
  return html.replace(/<span class="chan-ref" data-chan="([CG][A-Z0-9]{6,})">#\1<\/span>/g, (all, id) => {
    const c = S.channels.get(key(acc, id));
    return c ? `<span class="chan-ref" data-chan="${esc(c.name)}">#${esc(c.display_name)}</span>` : all;
  });
}

/**
 * `quoted`: the message this reply answers is already shown just above. `replies`: the loaded
 * replies of the thread this message starts (main view), for its summary line.
 */
function messageHtml(m, grouped, inThread, quoted = false, replies = null) {
  // Rendered once per message object: an edit or reaction arrives as a new object.
  let body = m.deleted ? '<span class="deleted">Message deleted</span>' : (m._html ??= namedChannelRefs(renderMarkdown(m.text, m.account_id), m.account_id));
  let edited = m.edited_at && !m.deleted ? '<span class="edited">(edited)</span>' : '';
  // Keep the label on the last line of text instead of a line of its own.
  if (edited && body.endsWith('</p>')) { body = `${body.slice(0, -4)}${edited}</p>`; edited = ''; }
  const summary = inThread ? '' : threadSummaryHtml(m, replies || []);
  const reply = !inThread && m.thread_root;
  const ctx = reply && !quoted ? replyContextHtml(m) : '';
  return `<div class="msg ${reply ? 'reply' : ''} ${grouped ? 'cont' : ''} ${S.editing?.id === m.id ? 'editing' : ''} ${S.bookmarks.has(bkey(m)) ? 'bookmarked' : ''} ${S.flash === m.id ? 'flash' : ''} ${S.openCode.has(m.id) ? 'code-open' : ''}" data-id="${esc(m.id)}">
    ${grouped ? `<span class="gutter-time">${fmtTime(m.ts)}</span>` : messageAvatar(m)}
    <div class="msg-main">
      ${grouped ? '' : `<div class="msg-head"><b class="author"${personAttrs(m)}>${esc(m.author_name)}</b><time title="${esc(new Date(m.ts).toLocaleString())}">${fmtTime(m.ts)}</time></div>`}
      ${ctx}<div class="msg-body">${body}${edited}</div>
      ${attachmentsHtml(m)}${linksHtml(m)}${reactionsHtml(m)}${summary}
    </div>${toolsHtml(m, inThread)}</div>`;
}

/** "↳ Grace: how it starts", the message a reply answers; a click goes up to it. */
function replyContextHtml(m) {
  const r = m.reply_to;
  const what = !r ? 'a message further up' : r.deleted ? 'a deleted message' : `<b>${esc(r.author_name)}</b> ${esc(r.text)}`;
  return `<button class="reply-ctx" data-act="goto-root" data-root="${esc(m.thread_root)}" title="Go to the message and its thread">${icon('reply')}<span>${what}</span></button>`;
}

/** The message mentions you. */
const forMe = (m) => !!m.mentions?.includes(account(m.account_id)?.self_user_id);

/**
 * A thread reply you have not seen: newer than your last visit to the conversation (replies
 * do not make it unread) and than your last look at its thread during this visit.
 */
function replyIsNew(m) {
  if (m.is_self || S.threadSince === null || S.seenBars.has(m.id)) return false;
  return m.ts > Math.max(S.threadSince, S.seenThreads.get(m.thread_root) ?? 0);
}

/**
 * Whether a reply is a row of the conversation: only when it was also sent there on purpose
 * (Slack, Rocket.Chat). Mattermost marks every reply so, which would flood the conversation.
 */
const replyInChat = (m) => m.in_channel && account(m.account_id)?.kind !== 'mattermost';

/** Loaded thread replies, by thread, oldest first. */
function repliesByThread(list) {
  const map = new Map();
  for (const m of list) {
    if (!m.thread_root) continue;
    if (!map.has(m.thread_root)) map.set(m.thread_root, []);
    map.get(m.thread_root).push(m);
  }
  return map;
}

/** The key of a thread line's unread marker: it changes, and the marker returns, with each new reply. */
const sumKey = (root, fresh) => `t:${root}:${fresh[fresh.length - 1].ts}`;

let unreadObservers = new Map(); // container -> IntersectionObserver
/**
 * Unread markers fade once seen: on screen for a moment while Agora is in front. Called after
 * each redraw of the conversation or the thread panel.
 */
function watchUnread(box) {
  unreadObservers.get(box)?.disconnect();
  const marks = box.querySelectorAll('[data-uk]');
  if (!marks.length) { unreadObservers.delete(box); return; }
  const obs = new IntersectionObserver((entries) => {
    for (const e of entries) {
      clearTimeout(e.target._fade);
      if (e.isIntersecting) e.target._fade = setTimeout(() => fadeUnread(e.target, obs), 1500);
    }
  }, { threshold: 0.4 });
  marks.forEach((el) => obs.observe(el));
  unreadObservers.set(box, obs);
}

function fadeUnread(el, obs) {
  if (!el.isConnected) return;
  if (document.hidden || !document.hasFocus()) { el._fade = setTimeout(() => fadeUnread(el, obs), 1500); return; }
  S.seenBars.add(el.dataset.uk);
  obs.unobserve(el);
  el.classList.add('read-now');
  // Replies read in a thread's box count as read: once the bar has faded, the count drops and
  // the next new replies show.
  if (el.dataset.seen) {
    el.dataset.seen.split(' ').forEach((id) => S.seenBars.add(id));
    setTimeout(() => schedule('messages'), 1200);
  }
  updateChatToast();
}

/**
 * The one line a thread has in the conversation, under its first message: how many replies,
 * how many new, and the latest reply in full (the two latest when both are new).
 */
function threadSummaryHtml(m, replies) {
  // The service's count, unless more replies are loaded than it says (deleted ones not counted).
  const count = Math.max(m.reply_count || 0, replies.filter((r) => !r.deleted).length);
  if (!count) return '';
  const fresh = replies.filter(replyIsNew);
  const me = fresh.some(forMe);
  const last = replies[replies.length - 1];
  // A reading queue: the oldest new replies, in order. Once seen they count as read and the
  // next ones take their place; with nothing new, the latest reply.
  const shown = fresh.length ? fresh.slice(0, 3) : last ? [last] : [];
  const lines = shown.map((r) => `<div class="ts-reply"><b>${esc(r.author_name)}</b><span>${esc(stripPreview(r.text) || (r.attachments?.length ? 'sent a file' : ''))}</span></div>`).join('');
  const more = fresh.length - (fresh.length ? shown.length : 0);
  const uk = fresh.length ? `t:${m.id}:${shown.map((r) => r.id).join(',')}` : '';
  const bar = uk && !S.seenBars.has(uk);
  const seen = bar ? ` data-uk="${esc(uk)}" data-seen="${esc(shown.map((r) => r.id).join(' '))}"` : '';
  return `<div class="thread-sum ${bar ? 'unread' : ''} ${me && bar ? 'me' : ''}"${seen} data-act="thread" role="button" tabindex="0" title="Open the thread">
    <div class="ts-top">${icon('reply')}<b>${count} ${count === 1 ? 'reply' : 'replies'}</b>
      ${fresh.length ? `<span class="ts-new">${fresh.length} new</span>` : ''}${me ? '<span class="ts-me">@you</span>' : ''}
      ${last ? `<time>${fmtTime(last.ts)}</time>` : ''}</div>
    ${lines}${more > 0 ? `<div class="ts-more">${more} more new: they show here as you read</div>` : ''}</div>`;
}

/** First line of Markdown as plain text, for one-line previews. */
function stripPreview(text) {
  return String(text || '').replace(/```[\s\S]*?(```|$)/g, ' [code] ').replace(/[*_~`>#]/g, '').replace(/\s+/g, ' ').trim().slice(0, 160);
}

/**
 * `newSince`: messages from others after this time are new (in a thread, its replies). New
 * messages look the same everywhere: a "New" line above the first, a bar on the left of each.
 */
function messagesHtml(list, inThread, newSince = null) {
  const threads = inThread ? null : repliesByThread(list);
  let out = '';
  let prev = null;
  let day = '';
  let dividerShown = false;
  for (const m of list) {
    // A reply that stays in its thread is summed up under the thread's first message.
    if (!inThread && m.thread_root && !replyInChat(m)) continue;
    const d = new Date(m.ts).toDateString();
    if (d !== day) {
      // Each day is a group, so its date line stays pinned at the top only while that day is
      // on screen. Today's line scrolls normally.
      if (!inThread) {
        const today = d === new Date().toDateString();
        out += `${day ? '</section>' : ''}<section class="day-group"><div class="day ${today ? 'today' : ''}"><span>${fmtDay(m.ts)}</span></div>`;
      }
      day = d;
      prev = null;
    }
    const fresh = newSince !== null && m.ts > newSince && !m.is_self;
    const bar = fresh && !S.seenBars.has(m.id);
    if (fresh && !dividerShown) {
      out += '<div class="new-divider"><span>New</span></div>';
      dividerShown = true;
      prev = null;
    }
    const reply = m.thread_root && !inThread;
    const sameThread = reply && prev && (prev.thread_root === m.thread_root || prev.id === m.thread_root);
    // A message whose thread line is shown closes the group: the next one starts with its name.
    const grouped = prev && prev.author_id === m.author_id && m.ts - prev.ts < 5 * 60e3 && !prev.deleted && !m.deleted
      && (!reply || prev.thread_root === m.thread_root) && !(prev.thread_root && !inThread && !reply)
      && !(!inThread && (prev.reply_count || threads.has(prev.id)));
    const html = messageHtml(m, grouped, inThread, sameThread, threads?.get(m.id));
    out += bar ? html.replace('class="msg ', `data-uk="${esc(m.id)}" class="msg unread ${forMe(m) ? 'me ' : ''}`) : html;
    prev = m;
  }
  return !inThread && day ? `${out}</section>` : out;
}

/** Threads of the open conversation with replies you have not seen, latest first. */
function threadsWithNews() {
  const out = [];
  for (const [root, replies] of repliesByThread(S.messages)) {
    const fresh = replies.filter(replyIsNew);
    if (fresh.length) out.push({ root, key: sumKey(root, fresh), me: fresh.some(forMe), last: fresh[fresh.length - 1].ts });
  }
  return out.sort((x, y) => (Number(y.me) - Number(x.me)) || (y.last - x.last));
}

/** Threads with replies you have not read (in their box or their panel). */
const threadsToSee = () => (S.open ? threadsWithNews() : []);

/**
 * A floating note at the top of the conversation for news out of sight: new messages further
 * up, and threads with new replies (their line is under their first message, maybe far up).
 */
function updateChatToast() {
  const el = $('#chat-toast');
  const box = $('#messages');
  if (!el) return;
  const parts = [];
  const div = S.open && box.querySelector('.new-divider');
  if (div && div.getBoundingClientRect().bottom < box.getBoundingClientRect().top) parts.push('<button data-t="new">↑ New messages</button>');
  const threads = threadsToSee();
  if (threads.length) {
    parts.push(`<button data-t="threads" class="${threads.some((t) => t.me) ? 'me' : ''}">${icon('reply')}New replies in ${threads.length} ${threads.length === 1 ? 'thread' : 'threads'}</button>`);
  }
  el.hidden = !parts.length;
  el.innerHTML = parts.join('');
  el.style.top = `${box.offsetTop + 8}px`;
}

function onChatToastClick(e) {
  const b = e.target.closest('[data-t]');
  if (!b || !S.open) return;
  const box = $('#messages');
  if (b.dataset.t === 'new') {
    const div = box.querySelector('.new-divider');
    if (div) box.scrollTo({ top: box.scrollTop + div.getBoundingClientRect().top - box.getBoundingClientRect().top - 40, behavior: 'smooth' });
    return;
  }
  const t = threadsToSee()[0];
  if (!t) return;
  const root = S.messages.find((x) => x.id === t.root);
  // Its first message is shown with the thread's line; when it is too far back, the thread opens.
  if (root) jumpTo(S.open.a, S.open.c, root.id, root);
  else { S.seenBars.add(t.key); openThread(t.root); }
}

/**
 * `mode`: 'open' places the view at the first new message (or the bottom); true forces the
 * bottom; false keeps the position, following the bottom when the reader is there.
 */
function renderMessages(mode = false) {
  const box = $('#messages');
  if (!S.open) { box.innerHTML = ''; updateChatToast(); return; }
  const live = keepPlaying(box);
  box.innerHTML = (S.opening && !S.messages.length ? '<div class="loading-older">Loading messages...</div>' : '')
    + (S.hasOlder && S.messages.length ? '<div class="loading-older">Scroll up for older messages</div>' : '') + messagesHtml(S.messages, false, S.newSince) + outboxHtml();
  restorePlaying(box, live);
  if (mode === 'open') {
    const divider = box.querySelector('.new-divider');
    if (divider && divider.offsetTop > box.clientHeight / 2) {
      box.scrollTop = Math.max(0, divider.offsetTop - 48);
      S.stick = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    } else S.stick = true;
  }
  if (mode === true) S.stick = true;
  if (S.stick) box.scrollTop = box.scrollHeight;
  watchPdfThumbs(box);
  watchUnread(box);
  updateChatToast();
}

/** Keeps the view at the bottom while late content (pictures, previews) grows the list. */
function followBottom() {
  if (S.stick) $('#messages').scrollTop = $('#messages').scrollHeight;
}
RENDER.messages = () => renderMessages(false);

async function loadOlder() {
  const box = $('#messages');
  if (box.scrollTop > 80 || !S.open || !S.hasOlder || S.loadingOlder || !S.messages.length) return;
  S.loadingOlder = true;
  const { a, c } = S.open;
  try {
    const older = await invoke('get_messages', { account_id: a, channel_id: c, before: S.messages[0].ts, limit: PAGE });
    if (!isOpen(a, c)) return;
    S.hasOlder = older.length >= PAGE;
    const height = box.scrollHeight;
    S.messages = older.concat(S.messages);
    renderMessages();
    box.scrollTop += box.scrollHeight - height;
  } catch (e) {
    toast(String(e));
  } finally {
    S.loadingOlder = false;
  }
}

RENDER.typing = function renderTyping() {
  const el = $('#typing');
  const names = [];
  const now = Date.now();
  if (S.open) {
    for (const [name, until] of S.typing.get(key(S.open.a, S.open.c)) || []) if (until > now) names.push(name);
  }
  // Expired names everywhere, so the map does not keep every conversation ever typed in.
  for (const [k, who] of S.typing) {
    for (const [name, until] of who) if (until <= now) who.delete(name);
    if (!who.size) S.typing.delete(k);
  }
  el.textContent = !names.length ? '' : names.length === 1 ? `${names[0]} is typing...`
    : names.length === 2 ? `${names[0]} and ${names[1]} are typing...` : 'Several people are typing...';
};

// ------------------------------------------------------------ composer

function autosize(el) {
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.4)}px`;
}
function showInfo(html) { const el = $('#compose-info'); el.innerHTML = html; el.hidden = false; }
function hideInfo() { const el = $('#compose-info'); el.hidden = true; el.innerHTML = ''; S.previewOn = false; }

function startEdit(m) {
  S.editing = { a: m.account_id, c: m.channel_id, id: m.id };
  const input = $('#input');
  input.value = m.text;
  autosize(input);
  input.focus();
  showInfo('Editing message - <kbd>Enter</kbd> to save, <kbd>Esc</kbd> to cancel');
  schedule('messages');
}

function cancelEdit() {
  if (!S.editing) return;
  S.editing = null;
  $('#input').value = '';
  autosize($('#input'));
  hideInfo();
  schedule('messages');
}

// ------------------------------------------------------------ messages waiting for a connection

const isQueued = (e) => String(e).startsWith('queued:');
const queuedText = (e) => String(e).slice('queued:'.length).trim();
async function loadOutbox() {
  try { S.outbox = await invoke('outbox'); } catch { S.outbox = []; }
  schedule('messages');
}
/** This conversation's waiting messages, greyed at its end, each with Cancel. */
function outboxHtml() {
  const mine = (S.outbox || []).filter((q) => q.account_id === S.open?.a && q.channel_id === S.open?.c);
  return mine.map((q) => `<div class="msg queued" data-queued="${esc(q.id)}">
      <span class="av">${icon('clock')}</span>
      <div class="msg-main"><div class="msg-head"><b>Waiting to send</b><time>${fmtTime(q.created)}${q.thread_root ? ' · thread reply' : ''}</time></div>
        <div class="msg-body">${esc(q.text).replace(/\n/g, '<br>')}</div>
        <div class="queued-note">Sent when this workspace is connected again. <button class="link" data-act="cancel-queued">Cancel</button></div></div></div>`).join('');
}

async function submit() {
  const input = $('#input');
  const text = input.value.trim();
  const editing = S.editing;
  if ((!text && (editing || !pending.length)) || !S.open) return;
  const { a, c } = S.open;
  const files = editing ? [] : pending.splice(0);
  input.value = '';
  if (!editing) { delete S.drafts[key(a, c)]; save('drafts', S.drafts); }
  autosize(input);
  S.editing = null;
  hideInfo();
  renderTray();
  try {
    if (editing) await invoke('edit_message', { account_id: editing.a, channel_id: editing.c, message_id: editing.id, text });
    else if (text) await invoke('send_message', { account_id: a, channel_id: c, text, thread_root: null });
  } catch (e) {
    // No connection: the message waits in the outbox (shown at the end of the conversation).
    if (isQueued(e)) toast(queuedText(e));
    else {
      toast(String(e));
      input.value = text;
      autosize(input);
      saveDraft();
    }
  }
  await uploadFiles(a, c, files);
}

// ------------------------------------------------------------ composer: formatting, autocomplete, attachments

const FORMATS = [
  ['bold', 'Bold (Ctrl+B)', '<b>B</b>'],
  ['italic', 'Italic (Ctrl+I)', '<i>I</i>'],
  ['strike', 'Strikethrough (Ctrl+Shift+X)', '<s>S</s>'],
  null,
  ['code', 'Code (Ctrl+E)', icon('code')],
  ['codeblock', 'Code block (Ctrl+Shift+E)', icon('codeblock')],
  ['link', 'Link (Ctrl+Alt+K)', icon('link')],
  null,
  ['ul', 'Bulleted list', icon('list')],
  ['ol', 'Numbered list', icon('olist')],
  ['quote', 'Quote', icon('quote')],
];

const formatButtons = () => FORMATS.map((f) => (f ? `<button data-fmt="${f[0]}" title="${f[1]}" tabindex="-1">${f[2]}</button>` : '<span class="sep"></span>')).join('');

function renderFormatBar() {
  $('#fmt-bar').innerHTML = formatButtons()
    + `<span class="grow"></span>
      <button data-act="emoji" title="Emoji (type : for suggestions)" tabindex="-1">${icon('smile')}</button>
      <button data-act="attach" title="Attach files (or paste / drop an image)" tabindex="-1">${icon('clip')}</button>
      <button id="preview-btn" class="ghost" title="Preview as others see it (Ctrl+Shift+P)" tabindex="-1">Preview</button>
      ${MOBILE ? `<button data-act="send" class="send" title="Send" tabindex="-1">${icon('send')}</button>` : ''}`;
}

/** Wraps the selection in Markdown markers (or removes them when already there). */
function wrapSelection(input, before, after = before, placeholder = '') {
  const { selectionStart: s, selectionEnd: e, value: v } = input;
  if (v.slice(s - before.length, s) === before && v.slice(e, e + after.length) === after) {
    input.setRangeText(v.slice(s, e), s - before.length, e + after.length, 'select');
  } else {
    const sel = v.slice(s, e) || placeholder;
    input.setRangeText(before + sel + after, s, e, 'end');
    input.setSelectionRange(s + before.length, s + before.length + sel.length);
  }
  input.focus();
  input.dispatchEvent(new Event('input'));
}

/** Puts a list or quote marker in front of every selected line. */
function prefixLines(input, kind) {
  const v = input.value;
  const s = v.lastIndexOf('\n', input.selectionStart - 1) + 1;
  let e = v.indexOf('\n', input.selectionEnd);
  if (e < 0) e = v.length;
  const lines = v.slice(s, e).split('\n').map((l, i) => `${kind === 'ul' ? '- ' : kind === 'ol' ? `${i + 1}. ` : '> '}${l}`);
  input.setRangeText(lines.join('\n'), s, e, 'end');
  input.focus();
  input.dispatchEvent(new Event('input'));
}

function applyFormat(input, f) {
  switch (f) {
    case 'bold': return wrapSelection(input, '**', '**', 'bold');
    case 'italic': return wrapSelection(input, '_', '_', 'italic');
    case 'strike': return wrapSelection(input, '~~', '~~', 'text');
    case 'code': return wrapSelection(input, '`', '`', 'code');
    case 'codeblock': return wrapSelection(input, '```\n', '\n```', '');
    case 'link': {
      const { selectionStart: s, selectionEnd: e, value: v } = input;
      const label = v.slice(s, e) || 'text';
      input.setRangeText(`[${label}](https://)`, s, e, 'end');
      const urlStart = s + label.length + 3;
      input.setSelectionRange(urlStart, urlStart + 8);
      input.focus();
      return input.dispatchEvent(new Event('input'));
    }
    default: return prefixLines(input, f);
  }
}

/** Formatting shortcuts shared by the composer and the thread reply box. */
function formatShortcut(e, input) {
  if (!e.ctrlKey) return false;
  const k = e.key.toLowerCase();
  const f = !e.shiftKey && !e.altKey && k === 'b' ? 'bold'
    : !e.shiftKey && !e.altKey && k === 'i' ? 'italic'
    : e.shiftKey && k === 'x' ? 'strike'
    : !e.shiftKey && k === 'e' ? 'code'
    : e.shiftKey && k === 'e' ? 'codeblock'
    : e.altKey && k === 'k' ? 'link' : null;
  if (!f) return false;
  e.preventDefault();
  applyFormat(input, f);
  return true;
}

// @mention and :emoji: completion, for any textarea.
const AC = { input: null, items: [], sel: 0, start: 0, end: 0 };

function closeAutocomplete() {
  AC.input = null;
  AC.items = [];
  $('#ac-pop').hidden = true;
}

async function updateAutocomplete(input, accountId) {
  const pos = input.selectionStart;
  const before = input.value.slice(0, pos);
  const m = /(^|[\s(])([@:])([\w.\-+]*)$/.exec(before);
  if (!m || (m[2] === ':' && m[3].length < 2)) { closeAutocomplete(); return; }
  const q = m[3].toLowerCase();
  let items;
  if (m[2] === '@') {
    const users = accountId ? await invoke('find_users', { account_id: accountId, query: q }).catch(() => []) : [];
    items = users.map((u) => ({
      html: `${avatarHtml(u, u.display_name || u.name, undefined, 'xs')}<b>${esc(u.display_name || u.name)}</b><span class="muted">@${esc(u.name)}</span>`,
      // A no-break space keeps a multi-word name one mention ("@Ada Lovelace").
      insert: `@${u.name.replace(/ /g, ' ')} `,
    }));
    items.push(...['here', 'channel', 'all'].filter((w) => w.startsWith(q) && q.length > 0)
      .map((w) => ({ html: `<b>@${w}</b><span class="muted">notify ${w === 'here' ? 'everyone online' : 'everyone'}</span>`, insert: `@${w} ` })));
  } else {
    items = Object.keys(EMOJI).filter((n) => n.includes(q))
      .sort((x, y) => Number(!x.startsWith(q)) - Number(!y.startsWith(q)) || x.length - y.length).slice(0, 8)
      .map((n) => ({ html: `<span class="em">${EMOJI[n]}</span><span>:${esc(n)}:</span>`, insert: `:${n}: ` }));
  }
  // The text may have changed while people were looked up.
  if (input.value.slice(0, input.selectionStart) !== before) return;
  if (!items.length) { closeAutocomplete(); return; }
  Object.assign(AC, { input, items, sel: 0, start: pos - m[3].length - 1, end: pos });
  drawAutocomplete();
}

function drawAutocomplete() {
  const pop = $('#ac-pop');
  pop.innerHTML = AC.items.map((it, i) => `<button data-i="${i}" class="${i === AC.sel ? 'sel' : ''}">${it.html}</button>`).join('')
    + '<div class="ac-hint"><kbd>Tab</kbd> or <kbd>Enter</kbd> to insert</div>';
  pop.hidden = false;
  const r = AC.input.getBoundingClientRect();
  pop.style.left = `${r.left}px`;
  pop.style.width = `${Math.min(360, r.width)}px`;
  pop.style.top = `${Math.max(8, r.top - pop.offsetHeight - 6)}px`;
}

function acceptAutocomplete(i = AC.sel) {
  const it = AC.items[i];
  const input = AC.input;
  if (!it || !input) return;
  input.setRangeText(it.insert, AC.start, AC.end, 'end');
  closeAutocomplete();
  input.focus();
  autosize(input);
}

/** Handles keys while suggestions are shown; true when the key was used. */
function autocompleteKey(e) {
  if (!AC.items.length || e.target !== AC.input) return false;
  const n = AC.items.length;
  if (e.key === 'ArrowDown') AC.sel = (AC.sel + 1) % n;
  else if (e.key === 'ArrowUp') AC.sel = (AC.sel - 1 + n) % n;
  else if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) { e.preventDefault(); acceptAutocomplete(); return true; }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeAutocomplete(); return true; }
  else return false;
  e.preventDefault();
  drawAutocomplete();
  return true;
}

/**
 * Every standard emoji: a first tab of everyday ones (`first`), a tab per category and a search.
 * Only the open tab's buttons are in the page.
 */
const EMOJI_TAB_ICONS = ['clock', 'smile', 'person', 'leaf', 'cup', 'car', 'ball', 'bulb', 'heart', 'flag'];

/** How often each emoji was picked here (a per-viewer convenience, so localStorage). */
let emojiUse;
let topCache = null;
function useEmoji(name) {
  topEmoji(0);
  topCache = null;
  emojiUse[name] = (emojiUse[name] || 0) + 1;
  save('emojiUse', emojiUse);
}
/** The `n` most used emojis, topped up from the quick reactions. */
function topEmoji(n, base = QUICK_REACTIONS) {
  emojiUse ??= load('emojiUse') || {};
  // The message bar asks for the top 4 on every message: sorted once until the next pick.
  if (n === 4 && base === QUICK_REACTIONS && topCache) return topCache;
  const used = Object.keys(emojiUse).filter((k) => EMOJI[k]).sort((a, b) => emojiUse[b] - emojiUse[a]);
  const top = [...new Set([...used, ...base])].slice(0, n);
  if (n === 4 && base === QUICK_REACTIONS) topCache = top;
  return top;
}

function showFullEmojiPicker(anchor, first, onPick) {
  // The open workspace's own emoji get a last tab, when it has any.
  const custom = S.customEmoji[S.open?.a] || {};
  const customNames = Object.keys(custom).sort();
  const tabs = [['Frequently used', topEmoji(Infinity, first)], ...EMOJI_GROUPS.map(([name, list]) => [name, list.split(' ')]),
    ...(customNames.length ? [['Workspace emoji', customNames]] : [])];
  let tab = 0;
  const buttons = (names) => names.filter((n) => EMOJI[n] || custom[n])
    .map((n) => `<button data-emoji="${esc(n)}" title=":${esc(n)}:">${EMOJI[n] || `<img class="cemoji" src="${esc(custom[n])}" alt="" loading="lazy">`}</button>`).join('');
  showPopover(anchor, `<div class="emoji-picker">
      <input type="text" class="emoji-search" placeholder="Search emoji" spellcheck="false">
      <div class="emoji-tabs">${tabs.map(([name, list], i) =>
        `<button data-tab="${i}" class="${i ? '' : 'on'}" title="${esc(name)}">${icon(EMOJI_TAB_ICONS[i] || 'star')}</button>`).join('')}</div>
      <div class="emoji-grid wide"></div></div>`, (pop) => {
    const grid = pop.querySelector('.emoji-grid');
    const search = pop.querySelector('.emoji-search');
    const draw = () => {
      const q = search.value.trim().toLowerCase().replace(/:/g, '');
      if (!q) { grid.innerHTML = buttons(tabs[tab][1]); return; }
      // Names that start with the query first; one button per emoji even when it has aliases.
      const seen = new Set();
      const hits = Object.keys(EMOJI).filter((n) => n.includes(q))
        .sort((x, y) => Number(!x.startsWith(q)) - Number(!y.startsWith(q)) || x.length - y.length)
        .filter((n) => !seen.has(EMOJI[n]) && seen.add(EMOJI[n]));
      hits.unshift(...customNames.filter((n) => n.includes(q)).slice(0, 60));
      grid.innerHTML = buttons(hits.slice(0, 200)) || '<p class="muted">No emoji found</p>';
    };
    draw();
    // On a phone the keyboard would cover the emoji: the search field opens it on a tap.
    if (!MOBILE) search.focus();
    search.addEventListener('input', draw);
    pop.addEventListener('click', (e) => {
      const t = e.target.closest('[data-tab]');
      if (t) {
        tab = Number(t.dataset.tab);
        search.value = '';
        pop.querySelectorAll('[data-tab]').forEach((x) => x.classList.toggle('on', x === t));
        draw();
        grid.scrollTop = 0;
        return;
      }
      const b = e.target.closest('[data-emoji]');
      if (!b) return;
      closePopover();
      useEmoji(b.dataset.emoji);
      onPick(b.dataset.emoji);
    });
  });
}

function showEmojiPicker(anchor, input) {
  showFullEmojiPicker(anchor, COMMON_EMOJI, (name) => {
    const s = input.selectionStart;
    const pad = s > 0 && !/\s/.test(input.value[s - 1]) ? ' ' : '';
    input.setRangeText(`${pad}:${name}: `, s, input.selectionEnd, 'end');
    input.focus();
    autosize(input);
  });
}

// Files waiting to be sent with the next message (pasted, dropped or attached).
// Only references to the browser's own Blob objects; nothing is copied until sending.
const pending = [];
const MAX_FILE = 25 * 1024 * 1024;
const MAX_PENDING = 10;
let pendingSeq = 0;

function addFiles(list) {
  for (const f of list) {
    if (pending.length >= MAX_PENDING) { toast(`At most ${MAX_PENDING} files per message`); break; }
    if (f.size > MAX_FILE) { toast(`${f.name || 'File'} is larger than 25 MB`); continue; }
    const image = (f.type || '').startsWith('image/');
    const gif = f.type === 'image/gif';
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const name = f.name && f.name !== 'image.png' ? f.name : `screenshot-${stamp}.png`;
    pending.push({ id: ++pendingSeq, name, blob: f, image, gif, url: image ? URL.createObjectURL(f) : null });
  }
  renderTray();
}

/**
 * A GIF copied from a web page reaches the clipboard as a still PNG plus the page's HTML: its
 * link is pasted instead (services and Agora show the moving picture from it). True if done.
 */
function pasteGifLink(e, box) {
  const html = e.clipboardData?.getData('text/html') || '';
  const src = /<img[^>]+src="(https:[^"]+)"/i.exec(html)?.[1]?.replace(/&amp;/g, '&');
  if (!src || !(GIF_RE.test(src) || /^https:\/\/([\w-]+\.)*(giphy\.com|tenor\.com)\//i.test(src))) return false;
  e.preventDefault();
  box.focus();
  box.setRangeText(src, box.selectionStart, box.selectionEnd, 'end');
  box.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}

function renderTray() {
  const tray = $('#attach-tray');
  tray.hidden = !pending.length;
  tray.innerHTML = pending.map((p) => `<div class="att" data-id="${p.id}">
      ${p.image ? `<img src="${esc(p.url)}" alt="" title="${p.gif ? 'GIF' : 'Double-click to edit'}">` : `<span class="file-ico">${icon('clip')}</span>`}
      <span class="nm" title="${esc(p.name)}">${esc(p.name)}</span>
      ${p.image && !p.gif ? `<button data-att="edit" title="Draw, highlight, add text, crop">${icon('edit')}</button>` : ''}
      <button data-att="remove" title="Remove">${icon('close')}</button></div>`).join('');
}

function clearPending() {
  pending.splice(0).forEach((p) => p.url && URL.revokeObjectURL(p.url));
  renderTray();
}

async function editPending(id) {
  const p = pending.find((x) => x.id === id);
  if (!p?.image || p.gif) return;
  // Always edit the original with the previous annotations, which stay movable and editable.
  p.original ||= p.blob;
  const out = await editImage(p.original, p.edits);
  if (!out) return;
  if (p.url) URL.revokeObjectURL(p.url);
  Object.assign(p, { blob: out.blob, edits: out.state, url: URL.createObjectURL(out.blob), name: p.name.replace(/\.[^.]+$/, '') + '.png' });
  renderTray();
}

/** Sends files one by one as raw bytes (headers carry account, conversation and name). */
async function uploadFiles(a, c, files, threadRoot = null) {
  for (const p of files) {
    try {
      const bytes = new Uint8Array(await p.blob.arrayBuffer());
      const headers = { 'x-account': encodeURIComponent(a), 'x-channel': encodeURIComponent(c), 'x-name': encodeURIComponent(p.name) };
      if (threadRoot) headers['x-thread'] = encodeURIComponent(threadRoot);
      await invoke('upload_file', bytes, { headers });
    } catch (e) {
      toast(`${p.name}: ${e}`, 6000);
    } finally {
      if (p.url) URL.revokeObjectURL(p.url);
    }
  }
}

async function updatePreview() {
  if (!S.previewOn || !S.open) return;
  const text = $('#input').value;
  const remote = await invoke('preview_remote', { account_id: S.open.a, text });
  const kind = kindName(account(S.open.a)?.kind);
  const note = remote === text ? `${kind} receives your Markdown as-is` : `${kind} receives`;
  showInfo(`${esc(note)}:<pre>${esc(remote || ' ')}</pre>`);
  S.previewOn = true;
}

function togglePreview() {
  if (S.previewOn) { hideInfo(); return; }
  S.previewOn = true;
  updatePreview();
}

// ------------------------------------------------------------ right panel

/** `back` is the panel to return to (search results). */
/**
 * The conversation above or below in the sidebar (`step` -1 or 1); with `unreadOnly`, the
 * nearest one with news, wrapping around.
 */
function moveConversation(step, unreadOnly) {
  const rows = [...document.querySelectorAll('#channel-list .row[data-a][data-c]')];
  if (!rows.length) return;
  const at = rows.findIndex((r) => r.classList.contains('active'));
  for (let i = 1; i <= rows.length; i++) {
    const j = at < 0 ? (step > 0 ? i - 1 : rows.length - i) : at + step * i;
    if (!unreadOnly && (j < 0 || j >= rows.length)) return;
    const r = rows[((j % rows.length) + rows.length) % rows.length];
    if (unreadOnly && !r.classList.contains('unread')) continue;
    openChannel(r.dataset.a, r.dataset.c);
    r.scrollIntoView({ block: 'nearest' });
    return;
  }
}

/**
 * What changed since version `since` (every listed version when null), as a short card:
 * one line per change, newest version first.
 */
export function showWhatsNew(since = null) {
  const list = CHANGES.filter((c) => !since || compareVersions(c.version, since) > 0);
  if (!list.length) return;
  document.querySelector('.whats-new')?.remove();
  const box = document.createElement('div');
  box.className = 'whats-new';
  box.innerHTML = `<div class="wn-card" role="dialog" aria-label="What's new">
      <div class="wn-head"><div><div class="wn-kicker">What's new</div><h2>Agora ${esc(list[0].version)}</h2></div>
        <button class="icon-btn" data-wn="close" title="Close (Esc)">${icon('close')}</button></div>
      <div class="wn-body">${list.map((c, i) => `${i ? `<div class="wn-version">In ${esc(c.version)}</div>` : ''}
        <ul>${c.items.map(([t, d]) => `<li><b>${esc(t)}</b><span>${esc(d)}</span></li>`).join('')}</ul>`).join('')}</div>
      <div class="wn-foot"><button class="btn primary" data-wn="close">Got it</button></div></div>`;
  const close = () => { box.remove(); document.removeEventListener('keydown', onKey, true); };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  box.addEventListener('click', (e) => { if (e.target === box || e.target.closest('[data-wn="close"]')) close(); });
  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(box);
  box.querySelector('.wn-foot .btn').focus();
}

/** Copy link, mark unread, copy text: what a message offers beyond the bar. */
function showMessageMenu(anchor, m) {
  showPopover(anchor, `<div class="menu">
      <button data-m="link">${icon('link')}Copy link</button>
      <button data-m="unread">${icon('bell')}Mark unread from here</button>
      <button data-m="text">${icon('copy')}Copy text</button></div>`, (pop) => {
    pop.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-m]');
      if (!b) return;
      closePopover();
      const ids = { account_id: m.account_id, channel_id: m.channel_id, message_id: m.id };
      try {
        if (b.dataset.m === 'link') { await navigator.clipboard.writeText(await invoke('message_link', ids)); toast('Link copied'); }
        if (b.dataset.m === 'unread') { await invoke('mark_unread', ids); toast('Marked unread: it stays unread until you leave this conversation'); }
        if (b.dataset.m === 'text') { await navigator.clipboard.writeText(m.text); toast('Text copied'); }
      } catch (x) { toast(String(x)); }
    });
  });
}

/** The workspace's own emoji, once per session; messages are drawn again with them. */
async function loadCustomEmoji(a) {
  S.customEmoji[a] = {};
  try {
    S.customEmoji[a] = await invoke('custom_emoji', { account_id: a });
  } catch { return; }
  if (!Object.keys(S.customEmoji[a]).length) return;
  for (const m of [...S.messages, ...(S.panel?.messages || [])]) if (m.account_id === a) delete m._html;
  schedule('messages', 'panel');
}

/**
 * Opens a conversation at one message: a thread reply opens its thread with the reply
 * highlighted, other messages are scrolled to (popups, Home).
 */
async function openTarget(a, c, id = null, root = null) {
  await openChannel(a, c);
  if (!id) return;
  S.flash = id;
  if (root) {
    await openThread(root);
    const el = $('#thread-body')?.querySelector(`.msg[data-id="${CSS.escape(id)}"]`);
    el?.scrollIntoView({ block: 'center' });
    setTimeout(() => { if (S.flash === id) { S.flash = null; schedule('panel', 'messages'); } }, 2200);
    return;
  }
  const m = S.messages.find((x) => x.id === id);
  if (m) jumpTo(a, c, id, m);
  else S.flash = null;
}

async function openThread(rootId, back = null) {
  if (!S.open) return;
  const { a, c } = S.open;
  invoke('thread_opened', { account_id: a, channel_id: c, root_id: rootId }).catch(() => {});
  // Replies after `since` are marked new in the panel; from now on the thread counts as seen.
  const since = S.threadSince === null ? null : Math.max(S.threadSince, S.seenThreads.get(rootId) ?? 0);
  const seen = (list) => S.seenThreads.set(rootId,
    list.reduce((t, m) => (m.thread_root === rootId ? Math.max(t, m.ts) : t), S.seenThreads.get(rootId) ?? 0));
  seen(S.messages);
  S.panel = { type: 'thread', a, c, root: rootId, messages: S.messages.filter((m) => m.id === rootId), back, since };
  renderPanel(true);
  schedule('messages', 'header');
  try {
    const msgs = await invoke('get_thread', { account_id: a, channel_id: c, root_id: rootId });
    if (S.panel?.root !== rootId) return;
    seen(msgs);
    S.panel.messages = msgs;
    renderPanel();
    schedule('messages', 'header');
  } catch (e) {
    toast(String(e));
  }
}

function renderPanel(rebuild = false) {
  const el = $('#panel');
  const p = S.panel;
  el.hidden = !p;
  document.querySelector('.resizer[data-target="panel"]').hidden = !p;
  if (!p) { el.innerHTML = ''; el.dataset.view = ''; return; }
  if (p.type === 'thread') {
    const view = `thread:${p.root}`;
    if (rebuild || el.dataset.view !== view) {
      el.dataset.view = view;
      el.innerHTML = `<div class="panel-head">${p.back ? `<button class="icon-btn" data-act="panel-back" title="Back to search results">${icon('back')}</button>` : ''}<span>Thread</span><button class="icon-btn" data-act="close-panel" title="Close">${icon('close')}</button></div>
        <div class="panel-body" id="thread-body"></div>
        <div class="composer thread-composer"><div class="compose-row"><textarea id="thread-input" rows="1" placeholder="Reply..."></textarea></div>
          <div class="fmt-bar thread-fmt">${formatButtons()}<span class="grow"></span>
            ${['slack', 'rocketchat'].includes(account(p.a)?.kind) ? `<label class="also-send" title="The reply also appears in the conversation"><input type="checkbox" id="thread-broadcast">
              Also send to ${esc(S.channels.get(key(p.a, p.c))?.display_name || 'the conversation')}</label>` : ''}
            <button data-act="t-emoji" title="Emoji" tabindex="-1">${icon('smile')}</button>
            <button data-act="t-attach" title="Attach files (or paste them)" tabindex="-1">${icon('clip')}</button>
            ${MOBILE ? `<button data-act="t-send" class="send" title="Send" tabindex="-1">${icon('send')}</button>` : ''}</div></div>`;
      const ti = $('#thread-input');
      ti.value = S.drafts[threadDraftKey(p)] || '';
      autosize(ti);
    }
    const [root, ...replies] = p.messages;
    const body = $('#thread-body');
    const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 60;
    const live = keepPlaying(body);
    const shown = replies.filter((r) => !r.deleted).length;
    body.innerHTML = (root ? messagesHtml([root], true) : '')
      + (shown ? `<div class="thread-sep">${shown} ${shown === 1 ? 'reply' : 'replies'}</div>` : '')
      + messagesHtml(replies, true, p.since);
    restorePlaying(body, live);
    if (atBottom || rebuild) body.scrollTop = body.scrollHeight;
    watchPdfThumbs(body);
    watchUnread(body);
  } else if (p.type === 'search') {
    renderSearch(el, rebuild);
  } else if (p.type === 'account' || p.type === 'notify') {
    const a = account(p.a);
    const body = !a ? '' : p.type === 'account' ? accountPanelHtml(a) : notifyPanelHtml(p);
    if (!body) { S.panel = null; renderPanel(); return; }
    // The notification form is rebuilt only when it is first shown, so a select being used is not reset.
    const view = `${p.type}:${p.a}:${p.c || ''}`;
    if (p.type === 'account' || rebuild || el.dataset.view !== view) {
      el.dataset.view = view;
      el.innerHTML = `<div class="panel-head"><span>${p.type === 'account' ? 'You' : 'Notifications'}</span>
          <button class="icon-btn" data-act="close-panel" title="Close (Esc)">${icon('close')}</button></div>
        <div class="panel-body side-panel">${body}</div>`;
    }
  } else if (p.type === 'person') {
    el.dataset.view = `person:${p.a}:${p.u}`;
    const back = p.back ? `<button class="icon-btn" data-act="panel-back" title="Back">${icon('back')}</button>` : '';
    const body = p.profile ? personHtml(p.profile)
      : p.error ? `<p class="muted">${esc(p.error)}</p>` : '<p class="muted">Loading...</p>';
    el.innerHTML = `<div class="panel-head">${back}<span>Profile</span>
        <button class="icon-btn" data-act="close-panel" title="Close (Esc)">${icon('close')}</button></div>
      <div class="panel-body side-panel">${body}</div>`;
  } else if (p.type === 'members') {
    // The filter box is built once, so typing in it is not interrupted; the list is redrawn.
    const view = `members:${p.a}:${p.c}`;
    if (rebuild || el.dataset.view !== view) {
      el.dataset.view = view;
      el.innerHTML = `<div class="panel-head">${p.back ? `<button class="icon-btn" data-act="panel-back" title="Back">${icon('back')}</button>` : ''}<span>Members <span class="muted" id="member-total"></span></span>
          <button class="icon-btn" data-act="close-panel" title="Close (Esc)">${icon('close')}</button></div>
        <div class="member-filter"><input type="text" id="member-filter" placeholder="Filter by name" value="${esc(p.filter)}"></div>
        <div class="panel-body" id="member-list"></div>`;
    }
    drawMembers(p);
  } else if (p.type === 'media') {
    renderShared(el, p);
  } else {
    el.dataset.view = 'gallery';
    const c = S.open && S.channels.get(key(S.open.a, S.open.c));
    const d = p.details;
    const about = [
      c?.topic ? `<div class="about-row"><span class="muted">Topic</span><div>${inlineMarkdown(c.topic)}</div></div>` : '',
      d?.purpose ? `<div class="about-row"><span class="muted">Description</span><div>${inlineMarkdown(d.purpose)}</div></div>` : '',
      d?.created ? `<div class="about-row"><span class="muted">Created</span><div>${esc(new Date(d.created).toLocaleDateString([], { year: 'numeric', month: 'long', day: 'numeric' }))}${d.creator ? ` by ${esc(d.creator)}` : ''}</div></div>` : '',
    ].join('');
    const bookmarks = (d?.bookmarks || []).map((b) => `<div class="bm-link">${icon('link')}<a href="${esc(b.url)}" data-url="${esc(b.url)}" title="${esc(b.url)}">${esc(b.title)}</a></div>`).join('');
    const pins = d?.pins || [];
    const canvases = (d?.canvases || []).map((cv) => `<button class="canvas-link" data-canvas="${esc(cv.id)}">${icon('page')}<span>${esc(cv.title)}</span></button>`).join('');
    const mem = p.members;
    const me = account(p.a)?.self_user_id;
    const members = !mem ? '' : `<div class="section gallery-head"><span>Members${mem.total != null ? ` · ${mem.total}` : ''}</span>
        <button class="link-btn" data-act="all-members" title="Every member, with a filter">${icon('people')}All members</button></div>
      <div class="member-peek">${mem.list.slice(0, DETAIL_MEMBERS).map((m) => `<button class="member" data-u="${esc(m.id)}">
          ${avatarHtml(m, m.display_name || m.name, m.presence, 'md mem')}<span class="nm">${esc(m.display_name || m.name)}${m.id === me ? ' <span class="muted">(you)</span>' : ''}</span></button>`).join('')}
        ${mem.error ? `<p class="muted pad">${esc(mem.error)}</p>` : !mem.list.length ? '<p class="muted pad">Loading...</p>' : ''}</div>`;
    el.innerHTML = `<div class="panel-head"><span>Details</span><button class="icon-btn" data-act="close-panel" title="Close">${icon('close')}</button></div>
      <div class="panel-body details">
        ${about ? `<div class="section">About</div><div class="about">${about}</div>` : ''}
        ${members}
        ${canvases ? `<div class="section">Canvases</div><div class="canvas-list">${canvases}</div>` : ''}
        ${bookmarks ? `<div class="section">Bookmarks</div><div class="link-list">${bookmarks}</div>` : ''}
        ${pins.length ? `<div class="section">Pinned · ${pins.length}</div><div class="pins">${pins.map((m) => `<div class="hit" data-a="${esc(m.account_id)}" data-c="${esc(m.channel_id)}" data-id="${esc(m.id)}" title="Go to the message">${messagesHtml([m], true)}</div>`).join('')}</div>` : ''}
        ${p.loading ? '<div class="section muted">Loading details...</div>' : ''}${p.error ? `<div class="section muted">${esc(p.error)}</div>` : ''}
      </div>`;
  }
}
RENDER.panel = () => renderPanel(false);

// ------------------------------------------------------------ canvases

const CANVAS_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'UL', 'OL', 'LI', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'DEL',
  'A', 'CODE', 'PRE', 'BLOCKQUOTE', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'BR', 'HR', 'SPAN', 'DIV', 'INPUT']);
const CANVAS_DROP = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'FORM', 'BUTTON', 'TEXTAREA', 'SELECT', 'SVG', 'MATH',
  'HEAD', 'TITLE', 'META', 'LINK', 'NOSCRIPT', 'TEMPLATE', 'IMG', 'VIDEO', 'AUDIO']);

/** A canvas's HTML with only text formatting, lists, tables, checkboxes and web links left. */
function cleanCanvas(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const walk = (el) => {
    for (const child of [...el.children]) {
      if (CANVAS_DROP.has(child.tagName)) { child.remove(); continue; }
      walk(child);
      if (!CANVAS_TAGS.has(child.tagName) || (child.tagName === 'INPUT' && child.type !== 'checkbox')) {
        child.replaceWith(...child.childNodes);
        continue;
      }
      const href = child.tagName === 'A' ? child.getAttribute('href') : null;
      const checked = child.tagName === 'INPUT' && child.checked;
      for (const a of [...child.attributes]) child.removeAttribute(a.name);
      if (href && /^https?:\/\//i.test(href)) { child.setAttribute('href', href); child.dataset.url = href; }
      // Written as attributes: the cleaned page is kept as HTML text.
      if (child.tagName === 'INPUT') { child.setAttribute('type', 'checkbox'); child.setAttribute('disabled', ''); if (checked) child.setAttribute('checked', ''); }
    }
  };
  walk(doc.body);
  return doc.body.innerHTML;
}

/** A Slack canvas link (…slack.com/docs/T…/F…): the canvas's file id. */
const canvasId = (url) => /^https:\/\/[\w.-]*slack\.com\/docs\/T\w+\/(F\w+)/.exec(url)?.[1] || null;

/**
 * Opens a canvas over the conversation. `list` is the conversation's canvases (from Details),
 * shown as a compact bar to move from one to another.
 */
async function openCanvas(a, id, list = []) {
  let view = $('#canvas-view');
  if (!view) {
    view = document.createElement('div');
    view.id = 'canvas-view';
    $('#main').appendChild(view);
    view.addEventListener('click', (e) => {
      if (e.target.closest('[data-act="canvas-close"]')) { view.remove(); return; }
      const tab = e.target.closest('[data-canvas]');
      if (tab) { openCanvas(view.dataset.a, tab.dataset.canvas, view.list); return; }
      const link = e.target.closest('a[data-url]');
      if (link) {
        e.preventDefault();
        const other = canvasId(link.dataset.url);
        if (other) openCanvas(view.dataset.a, other, view.list);
        else invoke('open_url', { url: link.dataset.url }).catch((x) => toast(String(x)));
      }
    });
  }
  if (!list.some((c) => c.id === id)) list = [...list, { id, title: 'Canvas' }];
  view.dataset.a = a;
  view.dataset.id = id;
  view.list = list;
  const bar = (title, url) => `<div class="canvas-bar">
      <div class="canvas-tabs">${list.map((c) => `<button data-canvas="${esc(c.id)}" class="${c.id === id ? 'on' : ''}">${icon('page')}<span>${esc(c.id === id && title ? title : c.title)}</span></button>`).join('')}</div>
      ${url ? `<a href="${esc(url)}" data-url="${esc(url)}" title="Open in Slack">${icon('external')}</a>` : ''}
      <button class="icon-btn" data-act="canvas-close" title="Close (Esc)">${icon('close')}</button></div>`;
  view.innerHTML = `${bar('', '')}<div class="canvas-body"><p class="muted">Loading the canvas...</p></div>`;
  try {
    const cv = await invoke('get_canvas', { account_id: a, id });
    if (view.dataset.id !== id || !view.isConnected) return;
    const entry = list.find((c) => c.id === id);
    if (entry && cv.title) entry.title = cv.title;
    const body = cleanCanvas(cv.html);
    view.innerHTML = `${bar(cv.title, cv.url)}<div class="canvas-body"><h1 class="canvas-title">${esc(cv.title)}</h1>
      ${body.trim() ? body : '<p class="muted">This canvas is empty, or Slack did not send its content.</p>'}</div>`;
  } catch (e) {
    if (view.dataset.id !== id || !view.isConnected) return;
    view.querySelector('.canvas-body').innerHTML = `<p class="muted">Could not open the canvas: ${esc(String(e))}</p>`;
  }
}

/** Images shown in the Files panel before "Open gallery"; members shown in Details. */
const DETAIL_IMAGES = 11;
const DETAIL_MEMBERS = 8;
/** Links and files shown in the panel before "All links" / "All files" open their full list. */
const SHARED_ROWS = 5;

/** The Files panel: what a conversation shared, from the whole archive. */
async function openShared() {
  if (!S.open) return;
  const { a, c } = S.open;
  // The loaded messages at once; the archive replaces them when it answers.
  const p = { type: 'media', a, c, images: null, hits: [], list: null };
  fillShared(p, S.messages.filter((m) => !m.deleted).slice().reverse());
  p.loading = true;
  S.panel = p;
  schedule('panel', 'header');
  try { fillShared(p, await invoke('channel_shared', { account_id: a, channel_id: c })); } catch (e) { p.error = String(e); }
  p.loading = false;
  if (S.panel === p) schedule('panel');
}

/** Images, links (one row per address, newest first) and other files of `msgs` (newest first). */
function fillShared(p, msgs) {
  p.hits = msgs;
  p.images = galleryItems(msgs);
  const seen = new Set();
  p.links = [];
  p.files = [];
  for (const m of msgs) {
    for (const l of m.links || []) if (!seen.has(l.url)) { seen.add(l.url); p.links.push({ url: l.url, title: l.title, m }); }
    for (const u of extractUrls(m.text)) if (!seen.has(u)) { seen.add(u); p.links.push({ url: u, title: '', m }); }
    for (const f of m.attachments || []) if (!(f.mime || '').startsWith('image/')) p.files.push({ f, m });
  }
}

function renderShared(el, p) {
  el.dataset.view = 'media';
  const images = p.images || [];
  const when = (m) => esc([m.author_name, itemDate(m.ts)].filter(Boolean).join(' · '));
  const goto = (m) => `<button class="icon-btn goto" data-act="goto-msg" data-a="${esc(m.account_id)}" data-c="${esc(m.channel_id)}" data-id="${esc(m.id)}" title="Show in the conversation">${icon('chats')}</button>`;
  // "All links" / "All files": the whole list in the panel, with Back.
  const rows = (k, list) => (p.list === k ? list : list.slice(0, SHARED_ROWS));
  const allBtn = (k, label, list) => (list.length > SHARED_ROWS ? `<button class="link-btn" data-act="shared-all" data-k="${k}" title="${label}, newest first">${icon(k === 'links' ? 'link' : 'page')}${label}</button>` : '');
  const links = rows('links', p.links).map(({ url, title, m }) => `<div class="shared-row">${icon('link')}<span class="shared-main"><a href="${esc(url)}" data-url="${esc(url)}" title="${esc(url)}">${esc(title || url.replace(/^https?:\/\//, ''))}</a><span class="muted">${when(m)}</span></span>${goto(m)}</div>`).join('');
  const files = rows('files', p.files).map(({ f, m }) => `<div class="shared-row"><span class="file-kind">${esc(fileKind(f.name))}</span>
      <span class="shared-main"><button class="file-row" data-file="${esc(filePath(f, m.account_id))}" data-mime="${esc(f.mime || '')}" data-name="${esc(f.name)}" data-href="${esc(f.url)}" title="Open ${esc(f.name)}">${esc(f.name)}</button>
      <span class="muted">${[esc(fmtSize(f.size)), when(m)].filter(Boolean).join(' · ')}</span></span>${goto(m)}</div>`).join('');
  const none = (what) => `<div class="section muted">${p.loading ? 'Loading...' : `No ${what} in this conversation yet.`}</div>`;
  if (p.list) {
    const k = p.list;
    el.innerHTML = `<div class="panel-head"><button class="icon-btn" data-act="shared-back" title="Back">${icon('back')}</button><span>${k === 'links' ? 'Links' : 'Files'} · ${p[k].length}</span>
        <button class="icon-btn" data-act="close-panel" title="Close">${icon('close')}</button></div>
      <div class="panel-body details"><div class="shared-list">${k === 'links' ? links : files}</div></div>`;
    return;
  }
  el.innerHTML = `<div class="panel-head"><span>Images, links and files</span><button class="icon-btn" data-act="close-panel" title="Close">${icon('close')}</button></div>
    <div class="panel-body details">
      ${p.error ? `<div class="section muted">${esc(p.error)}</div>` : ''}
      <div class="section gallery-head"><span>Images${images.length ? ` · ${images.length}` : ''}</span>
        ${images.length ? `<button class="link-btn" data-act="open-gallery" title="All the images, larger, by month">${icon('grid')}Open gallery</button>` : ''}</div>
      ${images.length ? `<div class="gallery">${images.slice(0, DETAIL_IMAGES).map((it, i) => `<img src="${esc(it.src)}" data-gi="${i}" alt="${esc(it.name)}" title="${esc([it.author, itemDate(it.ts)].filter(Boolean).join(' · '))}" loading="lazy">`).join('')}${images.length > DETAIL_IMAGES ? `<button class="gallery-more" data-act="open-gallery" title="Open gallery">+${images.length - DETAIL_IMAGES}</button>` : ''}</div>` : none('images')}
      <div class="section gallery-head"><span>Links${p.links.length ? ` · ${p.links.length}` : ''}</span>${allBtn('links', 'All links', p.links)}</div>
      ${links ? `<div class="shared-list">${links}</div>` : none('links')}
      <div class="section gallery-head"><span>Files${p.files.length ? ` · ${p.files.length}` : ''}</span>${allBtn('files', 'All files', p.files)}</div>
      ${files ? `<div class="shared-list">${files}</div>` : none('files')}
    </div>`;
}

/** The Details images: every archived one once loaded, until then those of the loaded messages. */
function detailImages(p) {
  return p.images || galleryItems(S.messages);
}

/** The image viewer, stepping through `items` from `index`; an open gallery follows along. */
function viewImages(items, index) {
  openViewer(items[index].full, {
    items,
    index,
    onStep: (i) => $('#gallery-view')?.reveal(i),
    onGoto: (it) => {
      $('#gallery-view')?.close();
      const m = it.message;
      jumpTo(m.account_id, m.channel_id, m.id, m);
    },
  });
}

function openImageGallery(p) {
  const c = S.channels.get(key(p.a, p.c));
  const title = c ? (isDirect(c) ? c.display_name : `#${c.display_name}`) : 'Images';
  openGallery({ items: detailImages(p), title, open: viewImages, left: $('#main').getBoundingClientRect().left });
}

/** The Details panel: the service's description, bookmarks and pins, then images and links. */
async function openDetails() {
  if (!S.open) return;
  const { a, c } = S.open;
  const p = { type: 'gallery', a, c, details: null, loading: true, error: null, members: null };
  S.panel = p;
  schedule('panel', 'header');
  // The first members (the rest in the Members panel); a direct message has its person instead.
  const ch = S.channels.get(key(a, c));
  if (ch && ch.kind !== 'dm') {
    p.members = { list: [], total: null, error: null };
    invoke('channel_members', { account_id: a, channel_id: c, cursor: null })
      .then((r) => { p.members.list = r.members; p.members.total = r.total ?? (r.next ? null : r.members.length); p.members.first = r; })
      .catch((e) => { p.members.error = String(e); })
      .finally(() => { if (S.panel === p) schedule('panel'); });
  }
  try {
    p.details = await invoke('channel_details', { account_id: a, channel_id: c });
    // Pins act like search results: a click goes to the message (see `jumpTo`).
    p.hits = p.messages = p.details.pins;
  } catch (e) { p.error = String(e); }
  p.loading = false;
  if (S.panel === p) schedule('panel');
}

// ------------------------------------------------------------ people

/** A person's profile in the side panel. `back` is the panel to return to (members, a thread). */
async function openPerson(a, u, back = null) {
  const p = { type: 'person', a, u, back, profile: null, error: null };
  S.panel = p;
  schedule('panel', 'header');
  try { p.profile = await invoke('get_profile', { account_id: a, user_id: u }); } catch (e) { p.error = String(e); }
  if (S.panel === p) schedule('panel');
}

/** Their time now, from a zone name or a UTC offset. */
function localTime(p) {
  const now = new Date();
  if (p.timezone) {
    try {
      return `${now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', timeZone: p.timezone })} · ${p.timezone.replace(/_/g, ' ')}`;
    } catch { /* a zone name the browser does not know: use the offset */ }
  }
  if (p.utc_offset_min == null) return '';
  const there = new Date(now.getTime() + (p.utc_offset_min + now.getTimezoneOffset()) * 60000);
  const h = p.utc_offset_min / 60;
  return `${fmtTime(there)} · UTC${h >= 0 ? '+' : '−'}${Math.abs(h)}`;
}

const copyable = (v) => (v ? `<span class="fact-v">${esc(v)}</span><button class="icon-btn" data-copy="${esc(v)}" title="Copy">${icon('copy')}</button>` : '');

/** Status line and the facts the service shares (title, contact, time, custom fields). */
function profileFactsHtml(p) {
  const rows = [
    ['Title', esc(p.title)],
    ['Role', esc(p.roles.join(', '))],
    ['Local time', esc(localTime(p))],
    ['Email', copyable(p.email)],
    ['Phone', copyable(p.phone)],
    ...p.extra.map(([k, v]) => [esc(k), esc(v)]),
  ].filter(([, v]) => v);
  const status = p.status_text || p.status_emoji
    ? `<div class="custom-status">${p.status_emoji ? emoji(p.status_emoji) : ''}<span>${esc(p.status_text)}</span></div>` : '';
  return status + (rows.length ? `<dl class="facts">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>` : '');
}

function personHtml(p) {
  const name = p.display_name || p.name;
  const dm = !p.is_self && [...S.channels.values()].find((c) => c.account_id === p.account_id && c.kind === 'dm' && c.peers[0]?.id === p.id);
  const tags = [p.is_self && 'You', p.is_bot && 'Bot', p.inactive && 'Deactivated'].filter(Boolean)
    .map((t) => `<span class="tag">${t}</span>`).join('');
  const facts = profileFactsHtml(p);
  const big = p.avatar_full || p.avatar_url;
  return `<div class="side-head">${big ? `<button class="av-view" data-act="avatar-view" data-src="${esc(big)}" title="Show the picture">` : ''}${avatarHtml({ avatar_url: p.avatar_url }, name, p.presence, 'lg')}${big ? '</button>' : ''}
      <div class="who"><b>${esc(name)}</b>${tags}
        <div class="muted">@${esc(p.name)}</div>
        ${p.presence !== 'unknown' ? `<div class="muted">${presenceLabel(p.presence)}</div>` : ''}</div></div>
    ${p.is_self ? '' : `<div class="person-actions">
      <button class="btn" data-act="person-dm" data-c="${esc(dm?.id || '')}">${icon('reply')}Message</button>
      <button class="btn" data-act="person-mention">@ Mention</button></div>`}
    ${facts || '<p class="muted">The service shares nothing more about this person.</p>'}`;
}

/** Opens the direct conversation with someone; the service makes one when there is none yet. */
function startDm(a, u) {
  const known = [...S.channels.values()].find((c) => c.account_id === a && c.kind === 'dm' && c.peers[0]?.id === u);
  if (known) { openChannel(a, known.id); return; }
  invoke('open_dm', { account_id: a, user_id: u }).then(async (c) => {
    // The new conversation reaches the sidebar as an event: wait for it (at most 3 s).
    for (let i = 0; i < 30 && !S.channels.has(key(a, c)); i++) await new Promise((r) => setTimeout(r, 100));
    openChannel(a, c);
  }).catch((x) => toast(String(x)));
}

/** Inserts @handle in the composer of the open conversation (same workspace only). */
function mentionPerson(p) {
  const input = $('#input');
  if (!S.open || S.open.a !== p.account_id || $('#composer').hidden) { toast('Open a conversation of this workspace first'); return; }
  const at = input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, at);
  const ins = `${before && !/\s$/.test(before) ? ' ' : ''}@${p.name.replace(/ /g, ' ')} `;
  input.value = before + ins + input.value.slice(at);
  input.focus();
  input.selectionStart = input.selectionEnd = at + ins.length;
  input.dispatchEvent(new Event('input'));
}

async function openMembers(a, c, back = null) {
  const p = { type: 'members', a, c, back, list: [], next: null, total: null, loading: false, error: null, filter: '' };
  S.panel = p;
  schedule('panel', 'header');
  await loadMembers(p);
}

/** The next page of members (the first when the list is empty). */
async function loadMembers(p) {
  if (p.loading) return;
  p.loading = true;
  if (S.panel === p) drawMembers(p);
  try {
    const r = await invoke('channel_members', { account_id: p.a, channel_id: p.c, cursor: p.next });
    p.list.push(...r.members);
    p.next = r.next;
    if (r.total != null) p.total = r.total;
  } catch (e) {
    p.error = String(e);
  }
  p.loading = false;
  if (S.panel === p) drawMembers(p);
}

function drawMembers(p) {
  const list = $('#member-list');
  if (!list) return;
  const total = $('#member-total');
  if (total) total.textContent = p.total != null ? String(p.total) : p.list.length ? String(p.list.length) : '';
  const q = p.filter.trim().toLowerCase();
  const shown = q ? p.list.filter((m) => `${m.display_name} ${m.name}`.toLowerCase().includes(q)) : p.list;
  const me = account(p.a)?.self_user_id;
  list.innerHTML = shown.map((m) => `<button class="member" data-u="${esc(m.id)}">
      ${avatarHtml(m, m.display_name || m.name, m.presence, 'md mem')}
      <span class="nm">${esc(m.display_name || m.name)}${m.id === me ? ' <span class="muted">(you)</span>' : ''}</span>
      <span class="muted handle">@${esc(m.name)}</span>${m.is_bot ? '<span class="tag">Bot</span>' : ''}</button>`).join('')
    + (p.loading ? '<p class="muted pad">Loading...</p>' : '')
    + (p.error ? `<p class="muted pad">${esc(p.error)}</p>` : '')
    + (!p.loading && p.next ? `<button class="btn more" data-act="members-more">Show more${q ? ' (filter covers loaded members)' : ''}</button>` : '')
    + (!p.loading && !p.error && !shown.length ? `<p class="muted pad">${q ? 'Nobody loaded matches.' : 'No members.'}</p>` : '');
}

// ------------------------------------------------------------ search

const SEARCH_KEYS = ['from:', 'in:', 'on:', 'before:', 'after:'];
const today = () => new Date().toLocaleDateString('sv'); // YYYY-MM-DD in local time
const SEARCH_HINTS = [
  ['from:', 'from:', 'a person'],
  ['in:', 'in:', 'a conversation'],
  ['on:', () => `on:${today()}`, 'a day, YYYY-MM-DD'],
  ['before:', 'before:', 'a day'],
  ['after:', 'after:', 'a day'],
  ['"', '""', 'exact phrase'],
];
const quoteIfSpaced = (s) => (/\s/.test(s) ? `"${s}"` : s);

/** Plain words and phrases of a query, for highlighting. */
function searchTerms(q) {
  const out = [];
  for (const [, phrase, word] of q.matchAll(/"([^"]+)"|(\S+)/g)) {
    if (phrase) out.push(phrase);
    else if (!SEARCH_KEYS.some((k) => word.toLowerCase().startsWith(k))) out.push(word.replace(/\*$/, ''));
  }
  return out.filter((t) => t.length > 1);
}

function highlight(html, terms) {
  if (!terms.length) return html;
  const re = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return html.split(/(<[^>]+>)/).map((part) => (part.startsWith('<') ? part : part.replace(re, '<mark>$1</mark>'))).join('');
}

/** Suggestions for the word being typed: modifiers, then conversations after in:, people after from:. */
function searchSuggestions(value) {
  const token = value.slice(value.lastIndexOf(' ') + 1);
  const low = token.toLowerCase();
  const visible = visibleChannels();
  if (low.startsWith('in:')) {
    const q = low.slice(3).replace(/^["#~]/, '');
    return visible.filter((c) => c.display_name.toLowerCase().includes(q)).slice(0, 8)
      .map((c) => ({ html: `${glyph(c)}<span>${esc(c.display_name)}</span>`, insert: `in:${quoteIfSpaced(c.display_name)} ` }));
  }
  if (low.startsWith('from:')) {
    const q = low.slice(5).replace(/^["@]/, '');
    const people = new Map();
    for (const c of visible) for (const p of c.peers) people.set(p.name, p);
    return [...people.values()].filter((p) => p.name.toLowerCase().includes(q)).slice(0, 8)
      .map((p) => ({ html: `<span class="av sm">${initials(p.name)}</span><span>${esc(p.name)}</span>`, insert: `from:${quoteIfSpaced(p.name)} ` }));
  }
  return SEARCH_HINTS.filter(([k]) => !low || k.startsWith(low))
    .map(([k, ins, label]) => ({ html: `<b>${esc(k)}</b><span class="muted">${esc(label)}</span>`, insert: typeof ins === 'function' ? ins() : ins }));
}

const searchUi = { items: [], sel: -1 };

function drawSuggestions() {
  const input = $('#search');
  const pop = $('#search-pop');
  searchUi.items = document.activeElement === input ? searchSuggestions(input.value) : [];
  searchUi.sel = Math.min(searchUi.sel, searchUi.items.length - 1);
  pop.hidden = !searchUi.items.length;
  pop.innerHTML = searchUi.items.map((s, i) => `<button data-i="${i}" class="${i === searchUi.sel ? 'sel' : ''}">${s.html}</button>`).join('')
    + '<div class="search-hint"><kbd>Enter</kbd> search · <kbd>Tab</kbd> complete</div>';
}

function applySuggestion(i) {
  const input = $('#search');
  const s = searchUi.items[i];
  if (!s) return;
  const v = input.value;
  input.value = v.slice(0, v.lastIndexOf(' ') + 1) + s.insert;
  $('#search-go').hidden = !input.value.trim();
  // Leave the caret inside the quotes of an empty phrase.
  const caret = s.insert === '""' ? input.value.length - 1 : input.value.length;
  input.setSelectionRange(caret, caret);
  input.focus();
  searchUi.sel = -1;
  drawSuggestions();
}

// Date filter of the search panel: written into the query as on:/after:/before:, which both the
// archive and the servers understand. `after:` and `before:` exclude the day they name.
const DATE_TOKEN = /(^|\s)(on|after|before):\S+/gi;
const DATE_PRESETS = [['any', 'Any time'], ['today', 'Today'], ['week', 'Last 7 days'], ['month', 'Last 30 days'], ['custom', 'Dates...']];
const isoDay = (d) => d.toLocaleDateString('sv');
const shiftDay = (iso, n) => { const d = new Date(`${iso}T12:00`); d.setDate(d.getDate() + n); return isoDay(d); };
const withoutDates = (q) => q.replace(DATE_TOKEN, ' ').replace(/\s+/g, ' ').trim();

function dateTokens(range) {
  const t = isoDay(new Date());
  switch (range.kind) {
    case 'today': return `on:${t}`;
    case 'week': return `after:${shiftDay(t, -7)}`;
    case 'month': return `after:${shiftDay(t, -31)}`;
    case 'custom': return [range.from && `after:${shiftDay(range.from, -1)}`, range.to && `before:${shiftDay(range.to, 1)}`].filter(Boolean).join(' ');
    default: return '';
  }
}

/** Reruns the open search with another date range. */
function setSearchDates(range) {
  const p = S.panel;
  if (p?.type !== 'search') return;
  const words = withoutDates(p.q);
  const q = `${words} ${dateTokens(range)}`.trim();
  if (!q) { p.range = range; renderPanel(true); return; }
  runSearch(q, p.scope, range, p.online && { kinds: p.online.kinds });
}

/**
 * Where a search looks: everything, one workspace, or one conversation. `a`/`c` empty = wider.
 * By default the open conversation; without one, the workspace in the rail; otherwise all.
 */
function defaultScope() {
  if (S.open) return { a: S.open.a, c: S.open.c };
  if (railAccount()) return { a: S.rail, c: null };
  return { a: null, c: null };
}

async function runSearch(q, scope = defaultScope(), range = null, online = null) {
  q = q.trim();
  if (!q) return;
  // Dates typed by hand (on:, after:...) count as a custom range.
  range ||= /(^|\s)(on|after|before):\S+/i.test(q) ? { kind: 'typed' } : { kind: 'any' };
  // Online stays on (with its chosen kinds) when the scope or the dates change.
  const p = { type: 'search', q, scope, range, hits: [], loading: true, online: online ? { ...online, people: [], channels: [], served: 0, loading: false } : null };
  S.panel = p;
  renderPanel(true);
  try {
    p.hits = await invoke('search_messages', { query: q, account_id: scope.a, channel_id: scope.c, remote: false });
  } catch (e) {
    toast(String(e));
  }
  p.loading = false;
  if (S.panel !== p) return;
  renderPanel(true);
  if (p.online) searchOnline(p);
}

/** Accounts in scope that can ask their server (not the offline demo). */
const remoteTargets = (p) => (p.scope.a ? [account(p.scope.a)] : enabledAccounts())
  .filter((a) => a && a.kind !== 'demo' && S.conn[a.id]?.state === 'online');

const ONLINE_KINDS = [['messages', 'Messages'], ['people', 'People'], ['channels', 'Channels']];

/**
 * Asks the servers: older messages Agora has not archived, and (with plain words) anyone and
 * any channel in the workspace directories, so a conversation can start with someone new.
 */
async function searchOnline(p) {
  const o = p.online;
  o.loading = true;
  o.served = 0;
  o.people = [];
  o.channels = [];
  o.errors = [];
  renderPanel(true);
  const words = searchTerms(p.q).join(' ');
  const jobs = [];
  if (o.kinds.messages) {
    jobs.push(invoke('search_messages', { query: p.q, account_id: p.scope.a, channel_id: p.scope.c, remote: true }).then((more) => {
      const seen = new Set(p.hits.map((h) => key(h.account_id, h.id)));
      const added = more.filter((h) => !seen.has(key(h.account_id, h.id)));
      added.forEach((h) => { h.from_server = true; });
      p.hits = p.hits.concat(added).sort((x, y) => y.ts - x.ts);
      o.served = added.length;
    }).catch((e) => o.errors.push(String(e))));
  }
  if (words && (o.kinds.people || o.kinds.channels)) {
    jobs.push(invoke('find_online', { query: words, account_id: p.scope.a, people: !!o.kinds.people, channels: !!o.kinds.channels }).then((found) => {
      for (const f of found) {
        o.people.push(...f.people);
        o.channels.push(...f.channels.map((c) => ({ ...c, account_id: f.account_id })));
        if (f.error) o.errors.push(`${account(f.account_id)?.name || 'Workspace'}: ${f.error}`);
      }
    }).catch((e) => o.errors.push(String(e))));
  }
  await Promise.all(jobs);
  o.loading = false;
  o.done = true;
  if (S.panel === p) renderPanel(true);
}

/** Clicks of the online part of the search panel; true when handled. */
function onSearchPanelClick(e, p) {
  if (e.target.closest('[data-act="search-online"]')) {
    p.online = { kinds: { ...(S.searchKinds || { messages: true, people: true, channels: true }) }, people: [], channels: [] };
    searchOnline(p);
    return true;
  }
  const chip = e.target.closest('[data-online-kind]');
  if (chip) {
    const kinds = { ...(p.online?.kinds || S.searchKinds || { messages: true, people: true, channels: true }) };
    kinds[chip.dataset.onlineKind] = !kinds[chip.dataset.onlineKind];
    if (!Object.values(kinds).some(Boolean)) return true; // at least one
    S.searchKinds = kinds;
    // Before the online search the chips only choose what it will look for.
    if (!p.online) { schedule('panel'); return true; }
    p.online = { ...p.online, kinds };
    searchOnline(p);
    return true;
  }
  const person = e.target.closest('[data-act="dir-person"]');
  if (person) { startDm(person.dataset.a, person.dataset.u); return true; }
  const row = e.target.closest('.dir-chan');
  const act = e.target.closest('[data-act^="dir-"]')?.dataset.act;
  if (row && act) {
    const { a, c } = row.dataset;
    if (act === 'dir-open') { openChannel(a, c); return true; }
    if (act === 'dir-join') {
      invoke('join_channel', { account_id: a, channel_id: c }).then(async (id) => {
        for (let i = 0; i < 30 && !S.channels.has(key(a, id)); i++) await new Promise((r) => setTimeout(r, 100));
        const found = p.online?.channels.find((x) => x.account_id === a && x.id === c);
        if (found) found.joined = true;
        openChannel(a, id);
      }).catch((x) => toast(String(x), 5000));
      return true;
    }
    if (act === 'dir-preview') {
      const k = `${a} ${c}`;
      if (p.online.preview?.k === k) { p.online.preview = null; renderPanel(true); return true; }
      const pv = { k, loading: true, msgs: [] };
      p.online.preview = pv;
      renderPanel(true);
      invoke('preview_channel', { account_id: a, channel_id: c })
        .then((msgs) => { pv.msgs = msgs.slice(-15); })
        .catch((x) => { pv.error = `No preview: ${x}`; })
        .finally(() => { pv.loading = false; if (S.panel === p) renderPanel(true); });
      return true;
    }
  }
  // Inside a preview: links still open, nothing else jumps anywhere.
  if (e.target.closest('.dir-preview') && !e.target.closest('a[data-url], img[data-full]')) return true;
  return false;
}

function scopePillHtml(p) {
  const s = p.scope;
  const open = S.open && S.channels.get(key(S.open.a, S.open.c));
  // The workspace and conversation offered: those of the search, else the open ones.
  const wsId = s.a || S.open?.a || railAccount()?.id || null;
  const chat = s.c ? S.channels.get(key(s.a, s.c)) : open;
  const opts = [{ k: 'all', label: 'All', on: !s.a }];
  if (wsId && account(wsId)) opts.push({ k: 'ws', label: account(wsId).name, on: !!s.a && !s.c, a: wsId });
  if (chat) opts.push({ k: 'chat', label: `${isDirect(chat) ? '' : '#'}${chat.display_name}`, on: !!s.c, a: chat.account_id, c: chat.id });
  return `<div class="date-filter search-scope">${opts.map((o) => `<button class="${o.on ? 'on' : ''}" data-scope-a="${esc(o.a || '')}" data-scope-c="${esc(o.c || '')}" title="${o.k === 'all' ? 'Every workspace' : `${esc(o.label)} · ${o.k === 'ws' ? 'this workspace' : 'this conversation only'}`}">${esc(o.label)}</button>`).join('')}</div>`;
}

function personHitHtml(u) {
  const acc = account(u.account_id);
  const name = u.display_name || u.name;
  return `<button class="dir-row" data-act="dir-person" data-a="${esc(u.account_id)}" data-u="${esc(u.id)}" title="Message ${esc(name)}">
    ${serviceMark(acc)}${avatarHtml(u, name, undefined, 'sm')}<span class="dir-main"><b>${esc(name)}</b><span class="muted">@${esc(u.name)}${u.is_bot ? ' · bot' : ''}</span></span>
    <span class="dir-go">Message</span></button>`;
}

function channelHitHtml(c, p) {
  const acc = account(c.account_id);
  const about = c.purpose || c.topic;
  const k = `${c.account_id} ${c.id}`;
  const pv = p.online.preview?.k === k ? p.online.preview : null;
  const preview = !pv ? '' : pv.loading ? '<div class="dir-preview muted">Loading the latest messages...</div>'
    : pv.error ? `<div class="dir-preview muted">${esc(pv.error)}</div>`
    : `<div class="dir-preview">${pv.msgs.length ? messagesHtml(pv.msgs, true) : '<div class="muted">No messages yet.</div>'}</div>`;
  return `<div class="dir-chan" data-a="${esc(c.account_id)}" data-c="${esc(c.id)}">
    <div class="dir-row static">${serviceMark(acc)}<span class="glyph">${c.private ? icon('lock') : '#'}</span>
      <span class="dir-main"><b>${esc(c.name)}</b><span class="muted">${[c.members != null ? `${c.members} members` : '', c.group].filter(Boolean).map(esc).join(' · ')}</span></span>
      ${c.joined ? '<button class="btn" data-act="dir-open">Open</button>'
        : `<button class="btn" data-act="dir-preview">${pv ? 'Hide' : 'Preview'}</button><button class="btn primary" data-act="dir-join">Join</button>`}</div>
    ${about ? `<div class="dir-about">${esc(about)}</div>` : ''}${preview}</div>`;
}

function renderSearch(el) {
  const p = S.panel;
  el.dataset.view = 'search';
  S.lastSearch = p;
  const terms = searchTerms(p.q);
  let hits = '';
  let day = '';
  for (const m of p.loading ? [] : p.hits) {
    const d = new Date(m.ts).toDateString();
    if (d !== day) { hits += `<div class="day">${fmtDay(m.ts)}</div>`; day = d; }
    const ch = S.channels.get(key(m.account_id, m.channel_id));
    const acc = account(m.account_id);
    hits += `<div class="hit" data-a="${esc(m.account_id)}" data-c="${esc(m.channel_id)}" data-id="${esc(m.id)}">
      <div class="hit-where">${serviceMark(acc)}${ch ? glyph(ch) : ''}<span class="ch">${esc(ch?.display_name || 'Conversation you are not in')}</span>
        ${ch?.group ? `<span class="muted">${esc(ch.group)}</span>` : ''}${m.thread_root ? '<span class="muted">in a thread</span>' : ''}${m.from_server ? '<span class="muted">from the server</span>' : ''}
        <span class="jump">Jump</span></div>
      ${highlight(messageHtml(m, false, true), terms)}</div>`;
  }
  const o = p.online;
  const where = p.scope.c ? 'this conversation' : p.scope.a ? 'this workspace' : 'all workspaces';
  const kinds = o?.kinds || S.searchKinds || { messages: true, people: true, channels: true };
  const people = o?.done && kinds.people ? o.people : [];
  const chans = o?.done && kinds.channels ? o.channels : [];
  const msgs = kinds.messages ? p.hits : [];
  const sections = [people.length, chans.length, msgs.length].filter(Boolean).length > 1;
  let body = '';
  if (p.loading) body = '<div class="search-empty">Searching...</div>';
  else {
    if (people.length) body += (sections ? '<div class="section">People</div>' : '') + people.map(personHitHtml).join('');
    if (chans.length) body += (sections ? '<div class="section">Channels</div>' : '') + chans.map((c) => channelHitHtml(c, p)).join('');
    if (msgs.length) body += (sections ? '<div class="section">Messages</div>' : '') + hits;
    if (!body) body = `<div class="search-empty">Nothing found in ${where}${o?.done ? '' : ' in the archive'}.</div>`;
    if (o?.done && o.errors?.length) body += `<div class="search-empty small">${o.errors.map(esc).join(' · ')}</div>`;
  }
  const targets = remoteTargets(p);
  const chips = ONLINE_KINDS.map(([k, l]) => `<button class="chip ${kinds[k] ? 'on' : ''}" data-online-kind="${k}" title="${kinds[k] ? 'Leave out' : 'Include'} ${l.toLowerCase()}">${l}</button>`).join('');
  const online = !targets.length ? '<div class="online-row muted">No workspace in scope is connected: only the archive is searched.</div>'
    : !o ? `<div class="online-row center"><button class="btn primary" data-act="search-online">${icon('search')}Search online</button></div>` : '';
  const rowIc = (name, label) => `<span class="row-ic" role="img" aria-label="${label}" title="${label}">${icon(name)}</span>`;
  const what = targets.length ? `<div class="search-row">${rowIc('list', 'What')}<div class="chips">${chips}</div></div>` : '';
  const r = p.range || { kind: 'any' };
  const kind = r.kind === 'typed' ? '' : r.kind;
  const dates = `<div class="search-row">${rowIc('clock', 'When')}<div class="date-filter">${DATE_PRESETS.map(([k, l]) => `<button class="${kind === k ? 'on' : ''}" data-range="${k}">${l}</button>`).join('')}</div></div>
    ${r.kind === 'custom' ? `<div class="date-range"><label>From <input type="date" data-edge="from" value="${esc(r.from || '')}" max="${isoDay(new Date())}"></label>
      <label>To <input type="date" data-edge="to" value="${esc(r.to || '')}" max="${isoDay(new Date())}"></label></div>` : ''}`;
  const shown = r.kind === 'typed' ? p.q : withoutDates(p.q);
  // The one summary of what was found.
  const n = (k, one, many) => `${k}${k >= 100 ? '+' : ''} ${k === 1 ? one : many}`;
  const count = p.loading ? '' : o?.loading ? 'Asking the server...'
    : [kinds.messages || !o ? n(msgs.length, 'message', 'messages') : '', people.length ? n(people.length, 'person', 'people') : '', chans.length ? n(chans.length, 'channel', 'channels') : ''].filter(Boolean).join(' · ');
  el.innerHTML = `<div class="panel-head"><span>Search results</span><button class="icon-btn" data-act="close-panel" title="Close">${icon('close')}</button></div>
    <div class="search-meta">
      <div class="q">${icon('search')}<span>${esc(shown || 'Any message')}</span><span class="muted count">${count}</span></div>
      <div class="search-row">${rowIc('grid', 'Where')}${scopePillHtml(p)}</div>${dates}${what}</div>
    <div class="panel-body" id="search-body">${p.loading ? body : body + online}</div>`;
}

/** Opens the conversation at a message (a search hit, or `found`: a bookmark): loads history back
 *  to it, or opens its thread. */
/** Scrolls up to a thread's first message when it is loaded, and opens the thread. */
function gotoRoot(root) {
  if (!S.open) return;
  const m = S.messages.find((x) => x.id === root);
  openThread(root);
  if (m) jumpTo(S.open.a, S.open.c, root, m);
}

async function jumpTo(a, c, id, found = null) {
  const p = found ? null : S.panel;
  const m = found || p?.hits?.find((h) => h.account_id === a && h.id === id);
  if (!m) return;
  if (!S.channels.has(key(a, c))) { toast('This conversation is not in your sidebar any more.'); return; }
  if (!isOpen(a, c)) await openChannel(a, c);
  if (m.thread_root) { openThread(m.thread_root, p); return; }
  for (let i = 0; i < 20 && isOpen(a, c) && S.hasOlder && S.messages.length && S.messages[0].ts > m.ts; i++) {
    const older = await invoke('get_messages', { account_id: a, channel_id: c, before: S.messages[0].ts, limit: 100 });
    if (!isOpen(a, c)) return;
    S.hasOlder = older.length >= 100;
    S.messages = older.concat(S.messages);
  }
  // The highlight is part of the message's state, so a redraw (opening queues one) keeps it, and
  // the list stops following the bottom so it stays at the message.
  S.flash = id;
  renderMessages();
  const el = $('#messages').querySelector(`.msg[data-id="${CSS.escape(id)}"]`);
  if (!el) { S.flash = null; toast('That message is too far back to show here.'); return; }
  el.scrollIntoView({ block: 'center' });
  S.stick = false;
  setTimeout(() => {
    if (S.flash !== id) return;
    S.flash = null;
    $('#messages').querySelector('.msg.flash')?.classList.remove('flash');
  }, 2200);
}

// ------------------------------------------------------------ favorites and Agora groups

async function setStarred(c, starred) {
  try {
    await invoke('set_starred', { account_id: c.account_id, channel_id: c.id, starred });
  } catch (e) {
    toast(String(e), 5000);
  }
}

/** Focus mode: no popups and no sounds from anyone until turned off; "zzz" on the taskbar and tray. */
async function toggleFocus() {
  const n = S.settings.notifications;
  n.focus = !n.focus;
  schedule('rail');
  toast(n.focus ? 'Focus mode on: no notifications until you turn it off' : 'Focus mode off: notifications are back');
  try { await invoke('save_settings', { settings: S.settings }); } catch (e) { toast(String(e)); }
}

async function saveGroups(groups) {
  S.settings.groups = groups;
  schedule('sidebar');
  try { await invoke('save_settings', { settings: S.settings }); } catch (e) { toast(String(e)); }
}

async function moveToGroup(c, group) {
  try {
    await invoke('set_local_group', { account_id: c.account_id, channel_id: c.id, group });
    if (group && c.starred) toast('It stays under Favorites while it is a favorite.', 3500);
  } catch (e) {
    toast(String(e));
  }
}

const newGroupField = (label) => `<div class="menu-new"><input placeholder="New group name" maxlength="40"><button class="btn" data-act="new-group">${label}</button></div>`;

/** Reads the "new group" field; returns the created group or null. */
function createGroup(pop) {
  const name = pop.querySelector('.menu-new input').value.trim();
  if (!name) return null;
  const g = { id: `g${Date.now().toString(36)}`, name };
  saveGroups([...(S.settings.groups || []), g]);
  return g;
}

/** Off = level Silent. On = back to the default, or Alert when the default itself is Silent. */
async function toggleMute(c) {
  try {
    const p = await invoke('get_channel_prefs', { account_id: c.account_id, channel_id: c.id });
    p.level = !c.muted ? 'silent' : defaultLevel(c) === 'silent' ? 'alert' : null;
    await invoke('set_channel_prefs', { account_id: c.account_id, channel_id: c.id, prefs: p });
  } catch (e) {
    toast(String(e));
  }
}

function showRowMenu(anchor, c) {
  const groups = S.settings.groups || [];
  showPopover(anchor, `<div class="menu">
      <button data-act="star">${icon('star')}${c.starred ? 'Remove from favorites' : 'Add to favorites'}</button>
      ${MOBILE ? '' : `<button data-act="mute">${icon(c.muted ? 'bell' : 'bellOff')}${c.muted ? 'Turn notifications on' : 'Turn notifications off'}</button>
      <button data-act="prefs">${icon('bell')}Notification settings...</button>`}
      <hr><div class="menu-label">Agora group (only in this app)</div>
      ${groups.map((g) => `<button data-group="${esc(g.id)}" class="${c.local_group === g.id ? 'on' : ''}">${icon('folder')}${esc(g.name)}</button>`).join('')}
      ${c.local_group ? `<button data-group="">${icon('close')}Remove from group</button>` : ''}
      ${newGroupField('Create and move')}</div>`, (pop) => {
    const create = () => { const g = createGroup(pop); if (g) { closePopover(); moveToGroup(c, g.id); } };
    pop.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.act === 'new-group') { create(); return; }
      if (b.dataset.act === 'prefs') { showPrefs(c.account_id, c.id); return; }
      closePopover();
      if (b.dataset.act === 'mute') toggleMute(c);
      else if (b.dataset.act === 'star') setStarred(c, !c.starred);
      else if (b.dataset.group !== undefined) moveToGroup(c, b.dataset.group || null);
    });
    pop.querySelector('.menu-new input').addEventListener('keydown', (e) => { if (e.key === 'Enter') create(); });
  });
}

function showSectionMenu(anchor, sectionId) {
  const groups = S.settings.groups || [];
  const gid = sectionId.startsWith('g:') ? sectionId.slice(2) : null;
  const g = groups.find((x) => x.id === gid);
  const html = g ? `<div class="menu">
      <div class="menu-new"><input value="${esc(g.name)}" maxlength="40"><button class="btn" data-act="rename">Rename</button></div>
      <button data-act="up">Move up</button><button data-act="down">Move down</button><hr>
      <button data-act="delete" class="danger">${icon('trash')}Delete group</button>
      <div class="menu-label">Its conversations go back to their usual section.</div></div>`
    : `<div class="menu"><div class="menu-label">Agora groups collect conversations from any account.</div>${newGroupField('Create')}</div>`;
  showPopover(anchor, html, (pop) => {
    const input = pop.querySelector('.menu-new input');
    const rename = () => {
      const name = input.value.trim();
      if (name) saveGroups(groups.map((x) => (x.id === gid ? { ...x, name } : x)));
      closePopover();
    };
    const create = () => { if (createGroup(pop)) closePopover(); };
    pop.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const i = groups.indexOf(g);
      const list = [...groups];
      switch (b.dataset.act) {
        case 'rename': rename(); return;
        case 'new-group': create(); return;
        case 'up': if (i > 0) { [list[i - 1], list[i]] = [list[i], list[i - 1]]; saveGroups(list); } break;
        case 'down': if (i < list.length - 1) { [list[i + 1], list[i]] = [list[i], list[i + 1]]; saveGroups(list); } break;
        case 'delete': saveGroups(groups.filter((x) => x.id !== gid)); break;
        default: return;
      }
      closePopover();
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') (g ? rename : create)(); });
    input.focus();
  });
}

const threadDraftKey = (p) => `${key(p.a, p.c)}\u0001t:${p.root}`;

/** Keeps what is typed under a thread as that thread's draft. */
function saveThreadDraft() {
  const p = S.panel;
  const input = $('#thread-input');
  if (p?.type !== 'thread' || !input) return;
  const k = threadDraftKey(p);
  if (input.value.trim()) S.drafts[k] = input.value; else delete S.drafts[k];
  save('drafts', S.drafts);
}

async function sendThreadReply() {
  const input = $('#thread-input');
  const p = S.panel;
  const text = input?.value.trim();
  if (!text || p?.type !== 'thread') return;
  const also = $('#thread-broadcast');
  const broadcast = !!also?.checked;
  input.value = '';
  autosize(input);
  saveThreadDraft();
  if (also) also.checked = false;
  try {
    await invoke('send_message', { account_id: p.a, channel_id: p.c, text, thread_root: p.root, broadcast });
  } catch (e) {
    if (isQueued(e)) { toast(queuedText(e)); return; }
    toast(String(e));
    input.value = text;
    saveThreadDraft();
  }
}

/** Files for a thread go straight up, as replies in it. */
function sendThreadFiles(files) {
  const p = S.panel;
  if (p?.type !== 'thread' || !files.length) return;
  toast(`Sending ${files.length === 1 ? files[0].name : `${files.length} files`}...`);
  uploadFiles(p.a, p.c, files.map((f) => ({ blob: f, name: f.name || 'pasted.png' })), p.root);
}

// ------------------------------------------------------------ popovers

let popoverCleanup = null;
function showPopover(anchor, html, setup) {
  closePopover();
  // A fresh element each time: listeners added by an earlier popover must not fire in this one.
  const old = $('#popover');
  const pop = old.cloneNode(false);
  old.replaceWith(pop);
  pop.innerHTML = html;
  pop.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth;
  const h = pop.offsetHeight;
  pop.style.left = `${Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8))}px`;
  pop.style.top = `${r.bottom + 4 + h > window.innerHeight ? Math.max(8, r.top - h - 4) : r.bottom + 4}px`;
  setup?.(pop);
  const outside = (e) => { if (!pop.contains(e.target) && e.target !== anchor) closePopover(); };
  setTimeout(() => document.addEventListener('mousedown', outside), 0);
  popoverCleanup = () => document.removeEventListener('mousedown', outside);
}

function closePopover() {
  popoverCleanup?.();
  popoverCleanup = null;
  const pop = $('#popover');
  pop.hidden = true;
  pop.innerHTML = '';
}

function showReactionPicker(anchor, m) {
  showFullEmojiPicker(anchor, QUICK_REACTIONS, (name) => toggleReaction(m, name, true));
}

async function toggleReaction(m, name, forceAdd = false) {
  const me = account(m.account_id)?.self_user_id;
  const mine = m.reactions?.find((r) => r.emoji === name)?.users.includes(me);
  if (forceAdd && mine) return;
  try {
    await invoke('react', { account_id: m.account_id, channel_id: m.channel_id, message_id: m.id, emoji: name, add: !mine });
  } catch (e) {
    toast(String(e));
  }
}

/** The level a conversation gets without one of its own: workspace override, else global. */
function defaultLevel(ch) {
  const n = S.settings.notifications;
  const k = isDirect(ch) ? 'dm_level' : 'channel_level';
  return n.accounts?.[ch.account_id]?.[k] || n[k];
}

/** Notification settings of one conversation (header bell, or right-click), docked on the right. */
async function showPrefs(a = S.open?.a, c = S.open?.c) {
  if (!S.channels.has(key(a, c))) return;
  if (S.panel?.type === 'notify' && S.panel.a === a && S.panel.c === c) { S.panel = null; schedule('panel', 'header'); return; }
  closePopover();
  const prefs = await invoke('get_channel_prefs', { account_id: a, channel_id: c });
  S.panel = { type: 'notify', a, c, prefs };
  renderPanel(true);
  schedule('header');
}

function notifyPanelHtml(p) {
  const ch = S.channels.get(key(p.a, p.c));
  if (!ch) return '';
  const NAMES = { alert: 'Alert', dot: 'Dot', silent: 'Silent' };
  const sel = (k, value, opts) => `<select data-k="${k}">${opts.map(([v, l]) => `<option value="${v}" ${String(value ?? '') === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  const pr = p.prefs;
  return `<div class="side-head">${glyph(ch)}<div><b>${esc(ch.display_name)}</b><div class="muted">${esc(account(p.a)?.name || '')}</div></div></div>
    <div class="side-label">Level</div>
    <div class="seg big lv" data-k="level">${[['', `Default (${NAMES[defaultLevel(ch)]})`], ['alert', 'Alert'], ['dot', 'Dot'], ['silent', 'Off']]
      .map(([v, l]) => `<button data-v="${v}" class="${(pr.level || '') === v ? 'on' : ''}">${l}</button>`).join('')}</div>
    <p class="side-note">Alert: popup, sound and dot. Dot: tray and taskbar dot only. Off: nothing; the conversation is dimmed in the sidebar and left out of Home.</p>
    <div class="side-label">Fine-tune</div>
    <div class="form-row"><label>Tray and taskbar dot</label>${sel('tray', pr.tray, [['', 'From level'], ['true', 'On'], ['false', 'Off']])}</div>
    <div class="form-row"><label>Popup</label>${sel('popup', pr.popup, [['', 'From level'], ['true', 'On'], ['false', 'Off']])}</div>
    <div class="form-row"><label>Sound</label>${sel('sound', pr.sound, [['', 'Default'], ['default', 'Gravitational wave'], ['beep', 'Beep'], ['none', 'None']])}</div>
    <div class="form-row"><label>Popup color</label><span><input type="checkbox" data-k="color-on" ${pr.color ? 'checked' : ''}>
      <input type="color" data-k="color" value="${esc(pr.color || account(p.a)?.color || '#888888')}"></span></div>`;
}

/** Reads the notification panel back into prefs and saves them. */
async function saveNotifyPanel() {
  const p = S.panel;
  if (p?.type !== 'notify') return;
  const el = $('#panel');
  const v = (k) => el.querySelector(`[data-k="${k}"]`).value;
  const bool = (s) => (s === '' ? null : s === 'true');
  p.prefs = {
    level: el.querySelector('.seg[data-k="level"] .on')?.dataset.v || null,
    tray: bool(v('tray')),
    popup: bool(v('popup')),
    sound: v('sound') || null,
    color: el.querySelector('[data-k="color-on"]').checked ? v('color') : null,
  };
  try { await invoke('set_channel_prefs', { account_id: p.a, channel_id: p.c, prefs: p.prefs }); } catch (e) { toast(String(e)); }
}

// ------------------------------------------------------------ quick switcher, image viewer

function openSwitcher() {
  const ov = $('#overlay');
  ov.className = '';
  ov.hidden = false;
  ov.innerHTML = '<div class="switcher"><input placeholder="Jump to a conversation..." spellcheck="false"><div class="results"></div></div>';
  const input = ov.querySelector('input');
  const results = ov.querySelector('.results');
  let items = [];
  let sel = 0;
  const draw = () => {
    const q = input.value.trim().toLowerCase();
    items = [...S.channels.values()]
      .filter((c) => account(c.account_id)?.enabled && (!q || c.display_name.toLowerCase().includes(q)))
      .sort((x, y) => y.last_activity - x.last_activity)
      .slice(0, 30);
    sel = Math.min(sel, Math.max(0, items.length - 1));
    results.innerHTML = items.map((c, i) => rowHtml(c, true).replace('class="row', `class="row ${i === sel ? 'sel' : ''}`)).join('');
  };
  input.addEventListener('input', () => { sel = 0; draw(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { sel = Math.min(sel + 1, items.length - 1); draw(); e.preventDefault(); }
    if (e.key === 'ArrowUp') { sel = Math.max(sel - 1, 0); draw(); e.preventDefault(); }
    if (e.key === 'Enter' && items[sel]) { closeOverlay(); openChannel(items[sel].account_id, items[sel].id); }
  });
  results.addEventListener('click', (e) => {
    const r = e.target.closest('.row');
    if (r) { closeOverlay(); openChannel(r.dataset.a, r.dataset.c); }
  });
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) closeOverlay(); }, { once: true });
  draw();
  input.focus();
}

function closeOverlay() {
  const ov = $('#overlay');
  ov.hidden = true;
  ov.innerHTML = '';
  ov.className = '';
}

/**
 * Full-screen image: wheel zooms around the pointer, drag pans, double-click switches between
 * fitted and actual size, + - 0 on the keyboard. A click outside the image closes it. When
 * zoomed, a small map on the right shows the whole image and the part on screen.
 * With `set` (gallery items and the one shown), arrows and ← → step through the set.
 */
function openViewer(src, set = null) {
  const v = document.createElement('div');
  v.className = 'viewer';
  const nav = set && set.items.length > 1;
  v.innerHTML = `<img src="${esc(src)}" alt="" draggable="false">
    <div class="viewer-map" title="Click or drag to move"><img src="${esc(src)}" alt="" draggable="false"><i class="vm-box"></i></div>
    ${nav ? `<button class="viewer-nav prev" data-z="prev" title="Newer (←)">${icon('chevron')}</button>
      <button class="viewer-nav next" data-z="next" title="Older (→)">${icon('chevron')}</button>` : ''}
    ${set ? `<div class="viewer-cap"><span class="vc-text"></span><button data-z="goto">Go to message</button></div>` : ''}
    <div class="viewer-bar">
      <button data-z="out" title="Zoom out (-)">−</button><span class="viewer-pct">100%</span><button data-z="in" title="Zoom in (+)">+</button>
      <button data-z="fit" title="Fit to screen (0)">Fit</button><button data-z="close" title="Close (Esc)">${icon('close')}</button>
    </div>`;
  const img = v.querySelector(':scope > img');
  const pct = v.querySelector('.viewer-pct');
  const map = v.querySelector('.viewer-map');
  const box = map.querySelector('.vm-box');
  // `scale` is relative to the fitted size; x/y move the image's centre from the screen's centre.
  let scale = 1, x = 0, y = 0;
  const natural = () => (img.naturalWidth && img.width ? img.naturalWidth / img.width : 1);
  const max = () => Math.max(8, natural() * 4);
  // A click on the fitted image: actual size for a large image, twice as big for a small one.
  const closer = () => (natural() > 1.1 ? natural() : 2);
  const draw = () => {
    img.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    pct.textContent = `${Math.round(scale / natural() * 100)}%`;
    v.classList.toggle('zoomed', scale > 1.001);
    drawMap();
  };
  // The part on screen, as fractions of the image: the image's centre is the screen's centre
  // moved by (x, y), and it is `scale` times its fitted size.
  const drawMap = () => {
    if (scale <= 1.001 || !img.width) return;
    const w = img.width * scale, h = img.height * scale;
    const left = innerWidth / 2 + x - w / 2, top = innerHeight / 2 + y - h / 2;
    const clamp = (f) => Math.min(1, Math.max(0, f));
    const fx = clamp(-left / w), fy = clamp(-top / h);
    const fw = clamp((innerWidth - left) / w) - fx, fh = clamp((innerHeight - top) / h) - fy;
    Object.assign(box.style, { left: `${fx * 100}%`, top: `${fy * 100}%`, width: `${fw * 100}%`, height: `${fh * 100}%` });
  };
  // A point of the map comes to the middle of the screen.
  const moveTo = (e) => {
    const r = map.getBoundingClientRect();
    const fx = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const fy = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
    x = img.width * scale * (0.5 - fx);
    y = img.height * scale * (0.5 - fy);
    draw();
  };
  map.addEventListener('pointerdown', (e) => { e.stopPropagation(); map.setPointerCapture(e.pointerId); moveTo(e); });
  map.addEventListener('pointermove', (e) => { if (map.hasPointerCapture(e.pointerId)) moveTo(e); });
  // Zooms to `next`, keeping the point under (cx, cy) where it is.
  const zoomTo = (next, cx = innerWidth / 2, cy = innerHeight / 2) => {
    next = Math.min(max(), Math.max(1, next));
    const ox = cx - innerWidth / 2 - x, oy = cy - innerHeight / 2 - y;
    x += ox - ox * (next / scale);
    y += oy - oy * (next / scale);
    scale = next;
    if (scale === 1) x = y = 0;
    draw();
  };
  v.zoom = (how) => {
    if (how === 'in') zoomTo(scale * 1.25);
    else if (how === 'out') zoomTo(scale / 1.25);
    else if (how === 'fit') zoomTo(1);
  };
  img.addEventListener('load', draw);
  // Another image of the set, fitted.
  const caption = () => {
    if (!set) return;
    const it = set.items[set.index];
    v.querySelector('.vc-text').textContent = [nav ? `${set.index + 1} / ${set.items.length}` : '', it.author, itemDate(it.ts), it.name].filter(Boolean).join('  ·  ');
    v.querySelector('.prev')?.toggleAttribute('disabled', set.index === 0);
    v.querySelector('.next')?.toggleAttribute('disabled', set.index === set.items.length - 1);
  };
  v.step = (d) => {
    if (!nav) return;
    const i = Math.min(set.items.length - 1, Math.max(0, set.index + d));
    if (i === set.index) return;
    set.index = i;
    scale = 1; x = y = 0;
    const full = set.items[i].full;
    img.src = full;
    map.querySelector('img').src = full;
    caption();
    draw();
    set.onStep?.(i);
  };
  caption();
  v.addEventListener('wheel', (e) => { e.preventDefault(); zoomTo(scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX, e.clientY); }, { passive: false });
  img.addEventListener('dblclick', (e) => zoomTo(scale > 1.001 ? 1 : closer(), e.clientX, e.clientY));
  let drag = null;
  let moved = false;
  img.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    drag = { sx: e.clientX, sy: e.clientY, x, y };
    moved = false;
    img.setPointerCapture(e.pointerId);
  });
  img.addEventListener('pointermove', (e) => {
    if (!drag || scale <= 1.001) return;
    if (Math.abs(e.clientX - drag.sx) + Math.abs(e.clientY - drag.sy) > 3) moved = true;
    x = drag.x + e.clientX - drag.sx;
    y = drag.y + e.clientY - drag.sy;
    draw();
  });
  img.addEventListener('pointerup', () => { drag = null; });
  v.addEventListener('click', (e) => {
    const b = e.target.closest('[data-z]');
    if (b) {
      const z = b.dataset.z;
      if (z === 'close') v.remove();
      else if (z === 'prev' || z === 'next') v.step(z === 'prev' ? -1 : 1);
      else if (z === 'goto') { v.remove(); set.onGoto?.(set.items[set.index]); }
      else v.zoom(z);
      return;
    }
    if (e.target === img) { if (!moved && scale <= 1.001) zoomTo(closer(), e.clientX, e.clientY); return; }
    if (!e.target.closest('.viewer-bar, .viewer-map, .viewer-nav, .viewer-cap')) v.remove();
  });
  document.body.appendChild(v);
}

// ------------------------------------------------------------ sound

let audio = null;
// The default sound: a binary black-hole merger chirp (0.6 s, about 54 KB), loaded on first use.
let chirp = null;

/** `name`: 'default' (gravitational-wave chirp), 'beep' or 'none'. Volume from Settings. */
export function playSound(name) {
  if (!name || name === 'none') return;
  const volume = Math.max(0, Math.min(100, S.settings?.notifications?.volume ?? 70)) / 100;
  if (!volume) return;
  try {
    if (name !== 'beep') {
      chirp ||= new Audio('sounds/gw-chirp.wav');
      chirp.volume = volume;
      chirp.currentTime = 0;
      chirp.play().catch(() => {});
      return;
    }
    audio = audio || new AudioContext();
    audio.resume();
    const t = audio.currentTime;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.frequency.setValueAtTime(880, t);
    osc.frequency.exponentialRampToValueAtTime(660, t + 0.12);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.2 * volume, t + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
    osc.connect(gain).connect(audio.destination);
    osc.start(t);
    osc.stop(t + 0.3);
  } catch { /* no audio device */ }
}

// ------------------------------------------------------------ layout

function restoreLayout() {
  const l = load('layout') || {};
  if (l.sb) document.documentElement.style.setProperty('--sb-w', l.sb);
  if (l.panel) document.documentElement.style.setProperty('--panel-w', l.panel);
}

function initResizers() {
  document.querySelectorAll('.resizer').forEach((r) => r.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const isSidebar = r.dataset.target === 'sidebar';
    const target = isSidebar ? $('#sidebar') : $('#panel');
    const prop = isSidebar ? '--sb-w' : '--panel-w';
    const [min, max] = isSidebar ? [170, 480] : [260, 760];
    const startX = e.clientX;
    const startW = target.getBoundingClientRect().width;
    r.classList.add('dragging');
    const move = (ev) => {
      const w = isSidebar ? startW + ev.clientX - startX : startW - (ev.clientX - startX);
      document.documentElement.style.setProperty(prop, `${Math.max(min, Math.min(max, w))}px`);
    };
    const up = () => {
      r.classList.remove('dragging');
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      const st = document.documentElement.style;
      save('layout', { sb: st.getPropertyValue('--sb-w'), panel: st.getPropertyValue('--panel-w') });
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  }));
}

// ------------------------------------------------------------ wiring

function findMessage(id, inPanel) {
  const list = inPanel ? S.panel?.messages || S.panel?.hits || [] : S.messages;
  return list.find((m) => m.id === id);
}

/** `#name` in a message: that conversation, in the message's workspace first. */
function openChannelRef(acc, name) {
  const low = name.toLowerCase();
  const all = [...S.channels.values()].filter((c) => !isDirect(c)
    && [c.name, c.display_name, c.id].some((n) => (n || '').toLowerCase() === low));
  const c = all.find((x) => x.account_id === acc) || all[0];
  if (c) openChannel(c.account_id, c.id);
  else toast(`#${name} is not one of your conversations`);
}

/** `@handle` in a message: that person's profile. The message's mention list settles who it is. */
async function openMention(acc, handle, ids = [], back = null) {
  const people = (ids || []).filter((id) => id !== '!all');
  if (people.length === 1) { openPerson(acc, people[0], back); return; }
  const low = handle.toLowerCase();
  const found = await invoke('find_users', { account_id: acc, query: handle }).catch(() => []);
  const u = found.find((x) => people.includes(x.id)) || found.find((x) => x.name.toLowerCase() === low)
    || found.find((x) => (x.display_name || '').toLowerCase().startsWith(low));
  if (u) openPerson(acc, u.id, back);
  else toast(`No one called @${handle} found in this workspace`);
}

function onMessageAreaClick(e, inPanel) {
  const link = e.target.closest('a[data-url]');
  if (link) {
    e.preventDefault();
    const cv = canvasId(link.dataset.url);
    const a = inPanel ? S.panel?.a : S.open?.a;
    if (cv && a && account(a)?.kind === 'slack') { openCanvas(a, cv, S.panel?.details?.canvases || []); return; }
    invoke('open_url', { url: link.dataset.url }).catch((x) => toast(String(x)));
    return;
  }
  const vc = e.target.closest('.video-card');
  if (vc) { if (!vc.classList.contains('playing')) playVideo(vc); return; }
  const card = e.target.closest('.file-card');
  if (card) { openFile(findMessage(e.target.closest('.msg')?.dataset.id, inPanel)?.account_id || (inPanel ? S.panel?.a : S.open?.a), card); return; }
  const img = e.target.closest('img[data-full]');
  if (img) { openViewer(img.dataset.full); return; }
  const who = e.target.closest('[data-person]');
  if (who) { openPerson(who.dataset.pa, who.dataset.person, inPanel ? S.panel : null); return; }
  const ref = e.target.closest('.chan-ref, .mention[data-handle]');
  const refMsg = ref && findMessage(e.target.closest('.msg')?.dataset.id, inPanel);
  if (ref && refMsg) {
    if (ref.dataset.chan) openChannelRef(refMsg.account_id, ref.dataset.chan);
    else openMention(refMsg.account_id, ref.dataset.handle, refMsg.mentions, inPanel ? S.panel : null);
    return;
  }
  const up = e.target.closest('[data-act="goto-root"]');
  if (up && !inPanel) { gotoRoot(up.dataset.root); return; }
  const btn = e.target.closest('[data-act]');
  const row = e.target.closest('.msg');
  if (!btn || !row) return;
  const m = findMessage(row.dataset.id, inPanel);
  if (!m) return;
  switch (btn.dataset.act) {
    case 'react': showReactionPicker(btn, m); break;
    case 'bookmark': toggleBookmark(m); break;
    case 'todo': addTodo(m); break;
    case 'toggle-reaction': toggleReaction(m, btn.dataset.emoji); break;
    case 'remove-preview': removePreview(m, Number(btn.dataset.li)); break;
    case 'quick-react': useEmoji(btn.dataset.emoji); toggleReaction(m, btn.dataset.emoji); break;
    case 'code-more':
      if (S.openCode.has(m.id)) S.openCode.delete(m.id); else S.openCode.add(m.id);
      row.classList.toggle('code-open', S.openCode.has(m.id));
      break;
    case 'thread': openThread(m.thread_root || m.id); break;
    case 'msg-more': showMessageMenu(btn, m); break;
    case 'edit': startEdit(m); break;
    case 'delete':
      if (btn.dataset.armed) {
        invoke('delete_message', { account_id: m.account_id, channel_id: m.channel_id, message_id: m.id }).catch((x) => toast(String(x)));
      } else {
        btn.dataset.armed = '1';
        btn.style.color = 'var(--danger)';
        btn.title = 'Click again to delete';
        setTimeout(() => { delete btn.dataset.armed; btn.style.color = ''; }, 3000);
      }
      break;
  }
}

function bindUi() {
  initResizers();

  const rail = $('#rail');
  rail.addEventListener('click', (e) => {
    if (e.target.closest('[data-act="settings"]')) return toggleSettings();
    if (e.target.closest('[data-act="focus"]')) return toggleFocus();
    const item = e.target.closest('.rail-item');
    if (item) selectRail(item.dataset.id);
  });
  rail.addEventListener('contextmenu', (e) => {
    const a = account(e.target.closest('.rail-item')?.dataset.id);
    if (!a) return;
    e.preventDefault();
    showWorkspaceMenu(e.target.closest('.rail-item'), a);
  });
  // Workspaces reorder by dragging (Home and All stay on top).
  const workspaceAt = (e) => e.target.closest('.rail-item:not(.all):not(.home):not(.gear)');
  let dragged = null;
  rail.addEventListener('dragstart', (e) => {
    dragged = workspaceAt(e)?.dataset.id || null;
    if (!dragged) { e.preventDefault(); return; }
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', dragged);
  });
  rail.addEventListener('dragover', (e) => {
    const item = workspaceAt(e);
    if (!item || !dragged) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    rail.querySelectorAll('.drag-over').forEach((x) => x.classList.remove('drag-over'));
    item.classList.add('drag-over');
  });
  rail.addEventListener('drop', (e) => {
    e.preventDefault();
    const target = workspaceAt(e)?.dataset.id;
    const ids = enabledAccounts().map((a) => a.id);
    if (!dragged || !target || dragged === target) return;
    // Dropping onto an icon takes its slot: before it when moving up, after it when moving down.
    const to = ids.indexOf(target);
    ids.splice(ids.indexOf(dragged), 1);
    ids.splice(to, 0, dragged);
    const disabled = S.accounts.filter((a) => !a.enabled).map((a) => a.id);
    invoke('reorder_accounts', { ids: ids.concat(disabled) }).catch((x) => toast(String(x)));
  });
  rail.addEventListener('dragend', () => { dragged = null; rail.querySelectorAll('.drag-over').forEach((x) => x.classList.remove('drag-over')); });

  const list = $('#channel-list');
  list.addEventListener('click', (e) => {
    if (e.target.closest('[data-act="settings"]')) { e.preventDefault(); return toggleSettings(); }
    const sec = e.target.closest('.section[data-sec]');
    if (sec) { toggleSection(sec.dataset.sec); return; }
    const r = e.target.closest('.row');
    if (r) openChannel(r.dataset.a, r.dataset.c);
  });
  list.addEventListener('contextmenu', (e) => {
    const r = e.target.closest('.row');
    const sec = e.target.closest('.section[data-sec]');
    if (!r && !sec) return;
    e.preventDefault();
    if (r) {
      const c = S.channels.get(key(r.dataset.a, r.dataset.c));
      if (c) showRowMenu(r, c);
    } else {
      showSectionMenu(sec, sec.dataset.sec);
    }
  });

  // Drag a conversation onto Favorites, an Agora group, or any other section (which takes it
  // out of its group / favorites). Rows inside a section count as that section.
  const sectionAt = (el) => {
    for (let n = el?.closest('.section[data-sec], .row, .empty-group'); n; n = n.previousElementSibling) {
      if (n.matches?.('.section[data-sec]')) return n;
    }
    return null;
  };
  let draggedRow = null;
  list.addEventListener('dragstart', (e) => {
    const r = e.target.closest('.row');
    if (!r) return;
    draggedRow = { a: r.dataset.a, c: r.dataset.c, from: sectionAt(r)?.dataset.sec };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', r.querySelector('.name')?.textContent || '');
    r.classList.add('dragging');
  });
  list.addEventListener('dragover', (e) => {
    const sec = draggedRow && sectionAt(e.target);
    if (!sec) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    list.querySelectorAll('.drop-target').forEach((x) => x !== sec && x.classList.remove('drop-target'));
    sec.classList.add('drop-target');
  });
  list.addEventListener('drop', (e) => {
    const sec = draggedRow && sectionAt(e.target);
    if (!sec) return;
    e.preventDefault();
    const c = S.channels.get(key(draggedRow.a, draggedRow.c));
    const to = sec.dataset.sec;
    if (!c || to === draggedRow.from) return;
    if (to === 'fav') { if (!c.starred) setStarred(c, true); return; }
    // Leaving Favorites by dragging means un-starring (synced with the service).
    if (draggedRow.from === 'fav' && c.starred) setStarred(c, false);
    const now = { ...c, starred: draggedRow.from === 'fav' ? false : c.starred };
    if (to.startsWith('g:')) moveToGroup(now, to.slice(2));
    else if (c.local_group) moveToGroup(now, null);
  });
  list.addEventListener('dragend', () => {
    draggedRow = null;
    list.querySelectorAll('.drop-target, .dragging').forEach((x) => x.classList.remove('drop-target', 'dragging'));
  });

  $('#home').addEventListener('change', (e) => { if (S.rail === 'todo') onTodoChange(e); });
  $('#home').addEventListener('submit', (e) => {
    if (!e.target.matches('.todo-new')) return;
    e.preventDefault();
    addOwnTodo(e.target.querySelector('input'));
  });
  $('#home').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.matches('.todo-item input[type="text"]')) e.target.blur();
  });
  $('#home').addEventListener('click', (e) => {
    if (S.rail === 'todo' && onTodoClick(e)) return;
    if (S.rail === 'home' && onCatchClick(e)) return;
    const bm = e.target.closest('.bm-item');
    if (bm) {
      const m = S.bookmarkList.find((x) => x.account_id === bm.dataset.a && x.channel_id === bm.dataset.c && x.id === bm.dataset.id);
      if (!m) return;
      if (e.target.closest('[data-act="bm-remove"]')) { toggleBookmark(m); return; }
      if (e.target.closest('[data-act="bm-open"]')) { jumpTo(m.account_id, m.channel_id, m.id, m); return; }
      const link = e.target.closest('a[data-url]');
      if (link) { e.preventDefault(); invoke('open_url', { url: link.dataset.url }).catch((x) => toast(String(x))); }
      return;
    }
    const item = e.target.closest('.home-item');
    if (item) { openTarget(item.dataset.a, item.dataset.c, item.dataset.id || null, item.dataset.root || null); return; }
    const head = e.target.closest('[data-rail]');
    if (head) selectRail(head.dataset.rail);
  });

  // Workspace numbers in the bar show only while Ctrl is held (Ctrl+0..9 jump there).
  const ctrl = (on) => document.body.classList.toggle('ctrl-held', on);
  document.addEventListener('keydown', (e) => { if (e.key === 'Control') ctrl(true); });
  document.addEventListener('keyup', (e) => { if (e.key === 'Control') ctrl(false); });
  window.addEventListener('blur', () => ctrl(false));

  $('#me-bar').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act="me-menu"]');
    if (b) showMeMenu();
  });

  // Broken avatar (offline, removed user): show the initials instead.
  document.addEventListener('error', (e) => {
    const img = e.target;
    if (img.tagName === 'IMG' && img.dataset.fallback !== undefined) img.replaceWith(document.createTextNode(img.dataset.fallback));
  }, true);

  const search = $('#search');
  search.addEventListener('focus', () => {
    const s = S.panel?.type === 'search' ? S.panel.scope : defaultScope();
    const ch = s.c && S.channels.get(key(s.a, s.c));
    search.placeholder = ch ? `Search in ${isDirect(ch) ? '' : '#'}${ch.display_name}` : s.a ? `Search ${account(s.a)?.name || 'this workspace'}` : 'Search messages';
    drawSuggestions();
  });
  search.addEventListener('blur', () => { search.placeholder = 'Search messages'; });
  search.addEventListener('blur', () => setTimeout(() => { $('#search-pop').hidden = true; }, 150));
  // The Search button: shown once something is typed; reopens the last results (closed when a
  // message was opened) or runs the search.
  const go = $('#search-go');
  const showGo = () => { go.hidden = !search.value.trim(); };
  const goSearch = () => {
    $('#search-pop').hidden = true;
    const last = S.lastSearch;
    if (last && S.panel !== last && last.q === search.value) { S.panel = last; schedule('panel'); return; }
    // A new query keeps the open search's scope and online choice; otherwise this conversation.
    const open = S.panel?.type === 'search' ? S.panel : null;
    runSearch(search.value, open ? open.scope : defaultScope(), null, open?.online && { kinds: open.online.kinds });
  };
  go.addEventListener('mousedown', (e) => e.preventDefault());
  go.addEventListener('click', goSearch);
  search.addEventListener('input', () => { searchUi.sel = -1; showGo(); drawSuggestions(); });
  search.addEventListener('keydown', (e) => {
    const n = searchUi.items.length;
    if (e.key === 'ArrowDown' && n) { searchUi.sel = (searchUi.sel + 1) % n; drawSuggestions(); e.preventDefault(); }
    else if (e.key === 'ArrowUp' && n) { searchUi.sel = (searchUi.sel - 1 + n) % n; drawSuggestions(); e.preventDefault(); }
    else if (e.key === 'Tab' && n) { applySuggestion(Math.max(0, searchUi.sel)); e.preventDefault(); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      if (searchUi.sel >= 0) { applySuggestion(searchUi.sel); return; }
      goSearch();
    } else if (e.key === 'Escape') { e.stopPropagation(); search.blur(); }
  });
  $('#search-pop').addEventListener('mousedown', (e) => {
    const b = e.target.closest('button[data-i]');
    if (!b) return;
    e.preventDefault(); // keep focus in the input
    applySuggestion(Number(b.dataset.i));
  });

  $('#status-line').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (b?.dataset.act === 'reconnect') invoke('reconnect');
    if (b?.dataset.act === 'relogin') relogin(b.dataset.id);
  });

  $('#ch-header').addEventListener('click', (e) => {
    const link = e.target.closest('a[data-url]');
    if (link) { e.preventDefault(); invoke('open_url', { url: link.dataset.url }).catch((x) => toast(String(x))); return; }
    const b = e.target.closest('[data-act]');
    if (!b || !S.open) return;
    const c = S.channels.get(key(S.open.a, S.open.c));
    if (b.dataset.act === 'm-back') { mobileBack(); return; }
    if (b.dataset.act === 'star') setStarred(c, !c.starred);
    if (b.dataset.act === 'prefs') showPrefs();
    if (b.dataset.act === 'gallery') { if (S.panel?.type === 'gallery') { S.panel = null; schedule('panel', 'header'); } else openDetails(); }
    if (b.dataset.act === 'media') { if (S.panel?.type === 'media') { S.panel = null; schedule('panel', 'header'); } else openShared(); }
    if (b.dataset.act === 'peer') {
      const u = c.peers[0]?.id;
      if (S.panel?.type === 'person' && S.panel.u === u) { S.panel = null; schedule('panel', 'header'); } else if (u) openPerson(c.account_id, u);
    }
  });

  const box = $('#messages');
  box.addEventListener('click', async (e) => {
    const cancel = e.target.closest('[data-act="cancel-queued"]');
    if (!cancel) return onMessageAreaClick(e, false);
    // Back into the box to edit or send later, unless something else is being written there.
    const text = await invoke('cancel_queued', { id: cancel.closest('[data-queued]').dataset.queued }).catch(() => null);
    const input = $('#input');
    if (text && !input.value.trim()) { input.value = text; autosize(input); saveDraft(); }
  });
  // Right-click on a reaction lists who reacted; on both the conversation and the side panel.
  const reactorsMenu = (inPanel) => (e) => {
    const r = e.target.closest('[data-act="toggle-reaction"]');
    const m = r && findMessage(e.target.closest('.msg')?.dataset.id, inPanel);
    if (!m) return;
    e.preventDefault();
    showReactors(r, m, r.dataset.emoji, inPanel);
  };
  box.addEventListener('contextmenu', reactorsMenu(false));
  $('#panel').addEventListener('contextmenu', reactorsMenu(true));
  // Phone: no hover, so a long press on a message shows its tools (react, thread, to-do...)
  // under it; a tap anywhere else, or using one of them, hides them again.
  if (MOBILE) {
    const showTools = (e) => {
      const row = e.target.closest('.msg');
      if (!row || e.defaultPrevented || e.target.closest('a, img, video, [data-act="toggle-reaction"]')) return;
      e.preventDefault();
      const on = !row.classList.contains('touch-on');
      document.querySelectorAll('.msg.touch-on').forEach((r) => r.classList.remove('touch-on'));
      row.classList.toggle('touch-on', on);
      if (on) row.querySelector('.msg-tools')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    };
    box.addEventListener('contextmenu', showTools);
    $('#panel').addEventListener('contextmenu', showTools);
    document.addEventListener('click', (e) => {
      const keep = e.target.closest('.msg.touch-on') && !e.target.closest('.msg-tools button');
      if (!keep) setTimeout(() => document.querySelectorAll('.msg.touch-on').forEach((r) => r.classList.remove('touch-on')));
    });
  }
  box.addEventListener('scroll', loadOlder, { passive: true });
  let toastFrame = 0;
  box.addEventListener('scroll', () => { toastFrame ||= requestAnimationFrame(() => { toastFrame = 0; updateChatToast(); }); }, { passive: true });
  $('#chat-toast').addEventListener('click', onChatToastClick);
  // Following the bottom stops when the reader scrolls up, and resumes at the bottom.
  box.addEventListener('scroll', () => { S.stick = box.scrollHeight - box.scrollTop - box.clientHeight < 60; }, { passive: true });
  box.addEventListener('load', followBottom, true);

  const panel = $('#panel');
  panel.addEventListener('click', (e) => {
    if (e.target.closest('[data-act="close-panel"]')) { S.panel = null; schedule('panel', 'header'); return; }
    if (e.target.closest('[data-act="panel-back"]') && S.panel?.back) { S.panel = S.panel.back; renderPanel(true); schedule('header'); return; }
    // People
    const copy = e.target.closest('[data-copy]');
    if (copy) { navigator.clipboard.writeText(copy.dataset.copy).then(() => toast('Copied'), () => toast('Could not copy')); return; }
    const member = e.target.closest('.member[data-u]');
    if (member && (S.panel?.type === 'members' || S.panel?.type === 'gallery')) { openPerson(S.panel.a, member.dataset.u, S.panel); return; }
    if (e.target.closest('[data-act="all-members"]') && S.panel?.type === 'gallery') { openMembers(S.panel.a, S.panel.c, S.panel); return; }
    // Files panel
    const go = e.target.closest('[data-act="goto-msg"]');
    if (go && S.panel?.type === 'media') { jumpTo(go.dataset.a, go.dataset.c, go.dataset.id); return; }
    const fr = e.target.closest('.file-row');
    if (fr && S.panel?.type === 'media') { openFile(S.panel.a, fr); return; }
    const all = e.target.closest('[data-act="shared-all"]');
    if (all && S.panel?.type === 'media') { S.panel.list = all.dataset.k; schedule('panel'); return; }
    if (e.target.closest('[data-act="shared-back"]') && S.panel?.type === 'media') { S.panel.list = null; schedule('panel'); return; }
    if (e.target.closest('[data-act="members-more"]') && S.panel?.type === 'members') { loadMembers(S.panel); return; }
    const av = e.target.closest('[data-act="avatar-view"]');
    if (av) { quickView(av.dataset.src); return; }
    const dm = e.target.closest('[data-act="person-dm"]');
    if (dm && S.panel?.type === 'person') {
      const { a, u } = S.panel;
      if (dm.dataset.c) { openChannel(a, dm.dataset.c); return; }
      startDm(a, u);
      return;
    }
    if (e.target.closest('[data-act="person-mention"]') && S.panel?.profile) { mentionPerson(S.panel.profile); return; }
    // Account panel
    const presence = e.target.closest('[data-presence]');
    if (presence && S.panel?.type === 'account') {
      invoke('set_presence', { account_id: S.panel.a, presence: presence.dataset.presence }).catch((x) => toast(String(x)));
      return;
    }
    if (e.target.closest('[data-act="open-web"]') && S.panel?.type === 'account') {
      invoke('open_url', { url: account(S.panel.a)?.server_url }).catch((x) => toast(String(x)));
      return;
    }
    if (e.target.closest('[data-act="acc-settings"]')) { S.panel = null; schedule('panel'); toggleSettings('accounts'); return; }
    // Notification panel: the level buttons
    const lv = e.target.closest('.seg[data-k="level"] button');
    if (lv && S.panel?.type === 'notify') {
      lv.parentElement.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === lv));
      saveNotifyPanel();
      return;
    }
    const scope = e.target.closest('[data-scope-a]');
    if (scope && S.panel?.type === 'search') {
      const p = S.panel;
      runSearch(p.q, { a: scope.dataset.scopeA || null, c: scope.dataset.scopeC || null }, p.range, p.online && { kinds: p.online.kinds });
      return;
    }
    if (S.panel?.type === 'search' && onSearchPanelClick(e, S.panel)) return;
    const preset = e.target.closest('[data-range]');
    if (preset && S.panel?.type === 'search') {
      const kind = preset.dataset.range;
      // "Dates..." only opens the two fields; the search reruns once a date is picked.
      if (kind === 'custom') { S.panel.range = { kind: 'custom', ...(S.panel.range?.kind === 'custom' ? S.panel.range : {}) }; renderPanel(true); return; }
      setSearchDates({ kind });
      return;
    }
    const cv = e.target.closest('[data-canvas]');
    if (cv && S.panel?.type === 'gallery') { openCanvas(S.panel.a, cv.dataset.canvas, S.panel.details?.canvases || []); return; }
    const hit = e.target.closest('.hit');
    if (hit && !e.target.closest('a[data-url], img[data-full], .file-card, [data-act="toggle-reaction"], [data-person]')) {
      jumpTo(hit.dataset.a, hit.dataset.c, hit.dataset.id);
      return;
    }
    const link = e.target.closest('a[data-url]');
    if (link && !e.target.closest('.msg')) { e.preventDefault(); invoke('open_url', { url: link.dataset.url }); return; }
    const gi = e.target.closest('img[data-gi]');
    if (gi && S.panel?.type === 'media') { viewImages(detailImages(S.panel), Number(gi.dataset.gi)); return; }
    if (e.target.closest('[data-act="open-gallery"]') && S.panel?.type === 'media') { openImageGallery(S.panel); return; }
    const img = e.target.closest('img[data-full]');
    if (img && !e.target.closest('.msg')) { openViewer(img.dataset.full); return; }
    onMessageAreaClick(e, true);
  });
  panel.addEventListener('change', (e) => {
    if (S.panel?.type === 'notify' && e.target.closest('[data-k]')) saveNotifyPanel();
    if (S.panel?.type === 'search' && e.target.dataset.edge) {
      const r = { ...S.panel.range, kind: 'custom', [e.target.dataset.edge]: e.target.value };
      setSearchDates(r);
    }
  });
  panel.addEventListener('input', (e) => {
    if (e.target.id === 'member-filter' && S.panel?.type === 'members') { S.panel.filter = e.target.value; drawMembers(S.panel); }
  });
  panel.addEventListener('keydown', (e) => {
    if (e.target.id !== 'thread-input') return;
    if (autocompleteKey(e) || formatShortcut(e, e.target)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !MOBILE) { e.preventDefault(); sendThreadReply(); }
  });
  let threadDraftTimer = 0;
  panel.addEventListener('input', (e) => {
    if (e.target.id !== 'thread-input') return;
    autosize(e.target);
    updateAutocomplete(e.target, S.panel?.a);
    clearTimeout(threadDraftTimer);
    threadDraftTimer = setTimeout(saveThreadDraft, 400);
  });
  panel.addEventListener('paste', (e) => {
    if (e.target.id !== 'thread-input') return;
    if (pasteGifLink(e, e.target)) return;
    const files = [...(e.clipboardData?.files || [])];
    if (!files.length || e.clipboardData.getData('text/plain')) return;
    e.preventDefault();
    sendThreadFiles(files);
  });
  // The thread's tools: keep the selection in the box while clicking them.
  panel.addEventListener('mousedown', (e) => { if (e.target.closest('.thread-fmt button')) e.preventDefault(); });
  panel.addEventListener('click', (e) => {
    const b = e.target.closest('.thread-fmt button');
    const ti = $('#thread-input');
    if (!b || !ti) return;
    if (b.dataset.fmt) applyFormat(ti, b.dataset.fmt);
    else if (b.dataset.act === 't-send') sendThreadReply();
    else if (b.dataset.act === 't-emoji') showEmojiPicker(b, ti);
    else if (b.dataset.act === 't-attach') {
      const pick = document.createElement('input');
      pick.type = 'file';
      pick.multiple = true;
      pick.addEventListener('change', () => sendThreadFiles([...pick.files]));
      pick.click();
    }
  });

  const input = $('#input');
  renderFormatBar();
  let previewTimer = 0;
  let draftTimer = 0;
  input.addEventListener('input', () => {
    autosize(input);
    clearTimeout(draftTimer);
    draftTimer = setTimeout(saveDraft, 400);
    updateAutocomplete(input, S.open?.a);
    if (S.previewOn) { clearTimeout(previewTimer); previewTimer = setTimeout(updatePreview, 250); }
  });
  input.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== AC.input) closeAutocomplete(); }, 150));
  input.addEventListener('keydown', (e) => {
    if (autocompleteKey(e) || formatShortcut(e, input)) return;
    // On a phone Enter makes a new line, as in other chat apps; the Send button sends.
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !MOBILE) { e.preventDefault(); submit(); return; }
    if (e.key === 'Escape') {
      // Cancelling an edit or closing the preview uses up Esc; otherwise it closes the thread panel.
      if (S.editing || S.previewOn) { e.preventDefault(); if (S.editing) cancelEdit(); else hideInfo(); }
      return;
    }
    if (e.key === 'ArrowUp' && !input.value) {
      const mine = [...S.messages].reverse().find((m) => m.is_self && !m.deleted);
      if (mine) { e.preventDefault(); startEdit(mine); }
    }
  });
  // Ctrl+V of a screenshot (or copied files): attach instead of pasting nothing.
  input.addEventListener('paste', (e) => {
    if (pasteGifLink(e, input)) return;
    const files = [...(e.clipboardData?.files || [])];
    if (!files.length || e.clipboardData.getData('text/plain')) return;
    e.preventDefault();
    addFiles(files);
  });
  $('#fmt-bar').addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); }); // keep the selection
  $('#fmt-bar').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.fmt) applyFormat(input, b.dataset.fmt);
    else if (b.dataset.act === 'send') { submit(); input.focus(); }
    else if (b.dataset.act === 'emoji') showEmojiPicker(b, input);
    else if (b.dataset.act === 'attach') {
      const pick = document.createElement('input');
      pick.type = 'file';
      pick.multiple = true;
      pick.addEventListener('change', () => addFiles([...pick.files]));
      pick.click();
    } else if (b.id === 'preview-btn') togglePreview();
  });
  $('#attach-tray').addEventListener('click', (e) => {
    const att = e.target.closest('.att');
    const b = e.target.closest('[data-att]');
    if (!att || !b) return;
    const id = Number(att.dataset.id);
    if (b.dataset.att === 'edit') editPending(id);
    else {
      const i = pending.findIndex((p) => p.id === id);
      if (i >= 0) { const [p] = pending.splice(i, 1); if (p.url) URL.revokeObjectURL(p.url); renderTray(); }
    }
  });
  $('#attach-tray').addEventListener('dblclick', (e) => {
    const att = e.target.closest('.att');
    if (att) editPending(Number(att.dataset.id));
  });
  $('#ac-pop').addEventListener('mousedown', (e) => {
    const b = e.target.closest('button[data-i]');
    if (!b) return;
    e.preventDefault();
    acceptAutocomplete(Number(b.dataset.i));
  });

  // Drag and drop files onto the conversation to attach them. Elsewhere a dropped file
  // must not make the window navigate to it.
  const main = $('#main');
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  let dragDepth = 0;
  main.addEventListener('dragenter', (e) => { if (hasFiles(e) && S.open) { dragDepth++; $('#drop-hint').hidden = false; } });
  main.addEventListener('dragleave', (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; $('#drop-hint').hidden = true; } });
  main.addEventListener('dragover', (e) => { if (hasFiles(e) && S.open) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  main.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    $('#drop-hint').hidden = true;
    if (S.open) { addFiles([...e.dataTransfer.files]); input.focus(); }
  });
  document.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  document.addEventListener('drop', (e) => { if (hasFiles(e)) e.preventDefault(); });

  document.addEventListener('keydown', (e) => {
    if (e.altKey && !e.ctrlKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      moveConversation(e.key === 'ArrowUp' ? -1 : 1, e.shiftKey);
      return;
    }
    if (e.ctrlKey && !e.shiftKey && !e.altKey && /^[0-9]$/.test(e.key)) {
      e.preventDefault();
      const n = Number(e.key);
      if (n === 0) selectRail('home');
      else if (enabledAccounts()[n - 1]) selectRail(enabledAccounts()[n - 1].id);
      return;
    }
    if (e.ctrlKey && e.key.toLowerCase() === 'k') { e.preventDefault(); openSwitcher(); return; }
    if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      // Home has no sidebar (where the search box is): go to All first.
      if (S.rail === 'home') { selectRail('all'); document.body.classList.remove('home-mode'); }
      $('#search').focus();
      $('#search').select();
      return;
    }
    if (e.ctrlKey && e.key === ',') { e.preventDefault(); toggleSettings(); return; }
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'p') { e.preventDefault(); togglePreview(); return; }
    const open = document.querySelector('.viewer');
    const zoomKey = { '+': 'in', '=': 'in', '-': 'out', 0: 'fit' }[e.key];
    if (open?.zoom && zoomKey && !e.ctrlKey) { e.preventDefault(); open.zoom(zoomKey); return; }
    if (open?.step && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { e.preventDefault(); open.step(e.key === 'ArrowLeft' ? -1 : 1); return; }
    if (e.key === 'Escape') {
      const viewer = document.querySelector('.viewer');
      if (viewer) { viewer.remove(); return; }
      const gallery = $('#gallery-view');
      if (gallery && $('#popover').hidden) { gallery.close(); return; }
      const canvas = $('#canvas-view');
      if (canvas && $('#popover').hidden) { canvas.remove(); return; }
      if (!$('#popover').hidden) closePopover();
      else if (settingsOpen()) { closeSettings(); schedule('rail'); }
      else if (!$('#overlay').hidden) closeOverlay();
      else if (S.panel && !e.defaultPrevented && !document.querySelector('.img-editor')) { S.panel = null; schedule('panel', 'header'); }
    }
  });
}

init().catch((e) => {
  document.body.innerHTML = `<pre style="padding:20px;white-space:pre-wrap">Agora failed to start:\n${esc(e)}</pre>`;
});
