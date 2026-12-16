import { memoryRows, fileRows } from "./memory-bars.js";
import { exactDuplicateGroups, clusterDuplicatePairs } from "./dupes.js";
import { buildScopeEntries, groupScopeEntries, friendlyScopeLabel, homeShort } from "./scope.js";

const PLATFORM_STORAGE = "amem.selectedPlatforms";
const WELCOME_STORAGE = "amem.welcome.dismissed";
const BRAIN_SCOPE_STORAGE = "amem.brain.scope";
const MEMORY_VIZ_STORAGE = "amem.memory.viz";
const TABS = ["dashboard", "activity", "memory", "skills", "tasks", "team", "insights", "settings"];
/** Old tab names from bookmarks and earlier versions → the one current name per page. */
const TAB_ALIASES = { brain: "memory", setup: "settings", analytics: "insights", stats: "insights", home: "dashboard" };

function canonicalTab(tab) {
  const t = TAB_ALIASES[tab] || tab;
  return TABS.includes(t) || t === "welcome" ? t : null;
}
const VIZ_MODES = ["map", "bars", "blocks"];
const FALLBACK_CLIENTS = [
  { id: "cursor", label: "Cursor", hint: "Rules, skills, hooks", group: "ide", popular: true },
  { id: "claude", label: "Claude Code", hint: "Skills and settings hooks", group: "cli", popular: true },
  { id: "claude-desktop", label: "Claude Desktop", hint: "MCP config installer", group: "desktop", popular: true },
  { id: "copilot", label: "GitHub Copilot", hint: "VS Code / CLI, MCP", group: "ide", popular: true },
  { id: "codex", label: "OpenAI Codex", hint: "MCP / HTTP API", group: "cli", popular: true },
  { id: "gemini", label: "Gemini CLI", hint: "MCP / HTTP API", group: "cli", popular: true },
  { id: "windsurf", label: "Windsurf", hint: "MCP config installer", group: "ide", popular: true },
  { id: "continue", label: "Continue", hint: "MCP config installer", group: "ide", popular: true },
  { id: "aider", label: "Aider", hint: "CLI hint file in repo", group: "cli", popular: true },
  { id: "zed", label: "Zed", hint: "context_servers MCP", group: "ide", popular: true },
  { id: "grok", label: "Grok", hint: "MCP / HTTP API", group: "cli", popular: true },
];

const CLIENT_GROUPS = [
  { id: "cli", label: "Command-line agents" },
  { id: "ide", label: "Editors & IDE extensions" },
  { id: "desktop", label: "Desktop apps" },
  { id: "cloud", label: "Cloud agents" },
];

function parsePlatformList(raw) {
  if (Array.isArray(raw)) return raw.filter((p) => typeof p === "string" && p.trim());
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((p) => typeof p === "string" && p.trim()) : [];
  } catch {
    return [];
  }
}

function loadStoredPlatforms() {
  try {
    return parsePlatformList(localStorage.getItem(PLATFORM_STORAGE));
  } catch {
    return [];
  }
}

function persistPlatforms() {
  try {
    localStorage.setItem(PLATFORM_STORAGE, JSON.stringify([...state.selected]));
  } catch {
    /* ignore quota / private mode */
  }
}

function hydratePlatforms(status) {
  const stored = loadStoredPlatforms();
  const fromSetup = parsePlatformList(status?.setup?.platforms);
  if (stored.length) {
    state.selected = new Set(stored);
    return;
  }
  if (fromSetup.length) {
    state.selected = new Set(fromSetup);
    persistPlatforms();
  }
}

function knownClients() {
  const fromStatus = state.status?.clients;
  const list = Array.isArray(fromStatus) && fromStatus.length ? fromStatus : FALLBACK_CLIENTS;
  return list.filter((c) => c && !c.hidden);
}

const initialUrl = new URLSearchParams(location.search);
const storedPlatforms = loadStoredPlatforms();

function welcomeDismissed() {
  try {
    return localStorage.getItem(WELCOME_STORAGE) === "1";
  } catch {
    return false;
  }
}

function dismissWelcome() {
  try {
    localStorage.setItem(WELCOME_STORAGE, "1");
  } catch {
    /* ignore */
  }
}

function initialTab() {
  return canonicalTab(initialUrl.get("tab")) || "dashboard";
}

/** All features are free and unlocked. */
function isPaidLicenseCached() {
  return true;
}

function persistLicenseTier(tier) {
  try {
    if (tier) localStorage.setItem("amem.license.tier", String(tier).toLowerCase());
  } catch {
    /* ignore */
  }
}

function loadBrainAll() {
  const fromUrl = initialUrl.get("scope");
  const hasTrackedRepo = Boolean(initialUrl.get("repo"));
  if (fromUrl === "all" || !hasTrackedRepo) return true;
  if (fromUrl === "current") return false;
  try {
    return localStorage.getItem(BRAIN_SCOPE_STORAGE) !== "current";
  } catch {
    return true;
  }
}

function persistBrainAll(all) {
  try {
    localStorage.setItem(BRAIN_SCOPE_STORAGE, all ? "all" : "current");
  } catch {
    /* ignore */
  }
}

function loadMemoryViz() {
  try {
    const v = localStorage.getItem(MEMORY_VIZ_STORAGE);
    // Orbit (and the older neural view) were replaced by the bar overview.
    if (v === "neural" || v === "orbit") return "bars";
    if (VIZ_MODES.includes(v)) return v;
  } catch {
    /* ignore */
  }
  return "map";
}

function persistMemoryViz(mode) {
  try {
    localStorage.setItem(MEMORY_VIZ_STORAGE, VIZ_MODES.includes(mode) ? mode : "map");
  } catch {
    /* ignore */
  }
}

/** Kept as the single hook pages call when leaving Memory (no animated views remain). */
function stopAllViz() {}

function setMemoryViz(mode) {
  const next = VIZ_MODES.includes(mode) ? mode : "map";
  state.memoryViz = next;
  persistMemoryViz(next);
  state.barsMemory = null;
  if (next !== "map" && (state.brainFilter === "drafts" || state.brainFilter === "review")) {
    state.brainFilter = "files";
    state.selectedNode = null;
  }
}

function vizToggleHtml() {
  const mode = state.memoryViz || "map";
  return `<div class="viz-toggle" role="group" aria-label="Memory visualization">
    <button type="button" data-viz="map" class="${mode === "map" ? "active" : ""}" title="Plain list of facts by file">Files</button>
    <button type="button" data-viz="bars" class="${mode === "bars" ? "active" : ""}" title="Each memory as a bar sized by facts; click one to see its files">Overview</button>
    <button type="button" data-viz="blocks" class="${mode === "blocks" ? "active" : ""}" title="Treemap: each block is a file, sized by facts">Blocks</button>
  </div>`;
}

function bindVizToggle(root = document) {
  root.querySelectorAll(".viz-toggle [data-viz]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const mode = btn.dataset.viz;
      if (!VIZ_MODES.includes(mode)) return;
      setMemoryViz(mode);
      renderBrain();
    });
  });
}

const state = {
  tab: initialTab(),
  repoId: initialUrl.get("repo") || null,
  path: initialUrl.get("path") || null,
  status: null,
  repos: [],
  graph: null,
  usage: null,
  selected: new Set(storedPlatforms.length ? storedPlatforms : ["cursor"]),
  picked: new Set(),
  scan: null,
  scanFilter: "",
  scanLoading: false,
  service: null,
  selectedNode: null,
  activeEventId: null,
  brainFilter: "files",
  skills: [],
  skillDrafts: [],
  skillsDir: "",
  draftSelected: {},
  selectedFile: null,
  brainSearch: "",
  memoryViz: loadMemoryViz(),
  anim: 0,
  graphTick: 0,
  vault: null,
  vaultError: null,
  recipe: null,
  license: null,
  shop: null,
  embed: null,
  prefs: null,
  brainAll: loadBrainAll(),
  brainError: null,
  setupStep: 1,
  setupEdit: false,
  showAllClients: false,
  statsDays: 30,
  showdown: null,
  showdownQuery: "",
  showdownOpen: false,
};

function scopedPath(path, repoId = state.repoId) {
  const url = new URL(path, location.origin);
  if (repoId) url.searchParams.set("repo", repoId);
  else if (state.path && !state.brainAll) url.searchParams.set("path", state.path);
  return `${url.pathname}?${url.searchParams.toString()}`;
}

async function api(path, options = {}) {
  const { repoId, ...rest } = options;
  const res = await fetch(scopedPath(path, repoId), {
    headers: { "Content-Type": "application/json", ...(rest.headers || {}) },
    ...rest,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

async function apiUnscoped(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}


/**
 * In-page notice. window.alert/confirm are swallowed by desktop shells (the Claude and
 * Cursor webviews), which made buttons look dead, so every message goes through here.
 */
function notify(message, kind) {
  const text = String(message ?? "");
  const tone = kind || (/error|fail|invalid|denied|not found|required|cannot|unable/i.test(text) ? "error" : "info");
  let host = document.getElementById("toastHost");
  if (!host) {
    host = document.createElement("div");
    host.id = "toastHost";
    host.className = "toast-host";
    host.setAttribute("role", "status");
    host.setAttribute("aria-live", "polite");
    document.body.appendChild(host);
  }
  const el = document.createElement("div");
  el.className = `toast ${tone}`;
  el.textContent = text;
  const close = document.createElement("button");
  close.type = "button";
  close.className = "toast-x";
  close.setAttribute("aria-label", "Dismiss");
  close.textContent = "×";
  close.addEventListener("click", () => el.remove());
  el.appendChild(close);
  host.appendChild(el);
  setTimeout(() => el.remove(), tone === "error" ? 9000 : 5000);
}

/** In-page confirm dialog; resolves true when the user confirms. */
function askConfirm(message, { confirmLabel = "Confirm", danger = true } = {}) {
  return new Promise((resolve) => {
    const wrap = document.createElement("div");
    wrap.className = "confirm-scrim";
    wrap.innerHTML = `<div class="confirm-box" role="alertdialog" aria-modal="true" aria-labelledby="confirmText">
      <p id="confirmText"></p>
      <div class="confirm-actions">
        <button type="button" class="btn secondary" data-no>Cancel</button>
        <button type="button" class="btn ${danger ? "danger-solid" : ""}" data-yes></button>
      </div></div>`;
    wrap.querySelector("#confirmText").textContent = String(message);
    wrap.querySelector("[data-yes]").textContent = confirmLabel;
    const done = (v) => {
      wrap.remove();
      document.removeEventListener("keydown", onKey);
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === "Escape") done(false);
      if (e.key === "Enter") done(true);
    };
    wrap.querySelector("[data-no]").addEventListener("click", () => done(false));
    wrap.querySelector("[data-yes]").addEventListener("click", () => done(true));
    wrap.addEventListener("click", (e) => {
      if (e.target === wrap) done(false);
    });
    document.addEventListener("keydown", onKey);
    document.body.appendChild(wrap);
    wrap.querySelector("[data-yes]").focus();
  });
}

/** "users-spherepay-github-slaven-docklio" → "docklio": workspaces named after a path. */
function prettyRepoName(name) {
  const n = String(name || "");
  if (/^users-[^-]+-/.test(n)) return n.split("-").filter(Boolean).pop() || n;
  if (n === "Personal prefs" || n === "personal") return "Personal";
  return n;
}

/** One readable line from stored text: drops pasted system/XML plumbing and long tails. */
function cleanLine(text, max = 110) {
  let t = String(text || "");
  if (/<scheduled-task\b/i.test(t)) return "Scheduled task run";
  t = t.replace(/<[^>]{1,80}>/g, " ").replace(/\s+/g, " ").trim();
  if (!t) return "(empty)";
  const first = t.split(/(?<=[.!?])\s/)[0] || t;
  const line = first.length >= 24 ? first : t;
  return line.length > max ? `${line.slice(0, max).replace(/\s+\S*$/, "")}…` : line;
}

function $(sel) {
  return document.querySelector(sel);
}

function samePath(a, b) {
  if (!a || !b) return false;
  const norm = (p) => String(p).replace(/[/\\]+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

function listedRepos() {
  const fromList = Array.isArray(state.repos) ? state.repos : [];
  const fromStatus = Array.isArray(state.status?.repos) ? state.status.repos : [];
  const byId = new Map();
  for (const r of [...fromStatus, ...fromList]) {
    if (r?.id) byId.set(r.id, r);
  }
  if (state.status?.repo?.id) byId.set(state.status.repo.id, { ...state.status.repo, ...byId.get(state.status.repo.id) });
  return [...byId.values()];
}

function matchBoundRepo() {
  const repos = listedRepos();
  if (state.repoId) {
    const byId = repos.find((r) => r.id === state.repoId);
    if (byId) return byId;
  }
  if (state.status?.repo?.id) {
    const byStatus = repos.find((r) => r.id === state.status.repo.id);
    if (byStatus) return byStatus;
    return state.status.repo;
  }
  const path = state.status?.identity?.rootPath || state.path;
  if (path) {
    const byPath = repos.find((r) => samePath(r.root_path, path));
    if (byPath) return byPath;
  }
  return null;
}

function writeUrlState() {
  const q = new URLSearchParams();
  q.set("tab", state.tab);
  q.set("scope", state.brainAll ? "all" : "current");
  if (state.repoId && !state.brainAll) q.set("repo", state.repoId);
  if (state.path && !state.brainAll) q.set("path", state.path);
  history.replaceState(null, "", `?${q.toString()}`);
}

function setTab(tab) {
  tab = canonicalTab(tab) || "dashboard";
  // Paid licenses: Plans is a sell page — don't open it; Setup still has Apply license.
  if (tab === "welcome" && isPaidLicense()) tab = "dashboard";
  if (tab === "memory") {
    state.brainAll = true;
    persistBrainAll(true);
    state.brainError = null;
    resetBrainView();
  } else if (tab === "tasks") {
    // Agents file tasks against whatever repo they were working in, which is rarely the
    // folder the UI was launched from. Default to every memory or the board looks empty.
    state.brainAll = true;
    persistBrainAll(true);
    stopAllViz();
  } else {
    stopAllViz();
  }
  if (tab !== "settings") {
    mountVaultIn(null);
    state.settingsSection = null;
  }
  const changed = state.tab !== tab;
  state.tab = tab;
  document.querySelectorAll("button[data-tab]").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
  });
  writeUrlState();
  if (changed) clearPageForTab(tab);
  render();
}

const TAB_TITLES = {
  dashboard: "Home",
  memory: "Memory",
  tasks: "Tasks",
  team: "Team",
  skills: "Skills",
  insights: "Insights",
  activity: "Activity",
  settings: "Settings",
  welcome: "amem",
};

function tabTitle(tab = state.tab) {
  return TAB_TITLES[tab] || "amem";
}

/** Scroll every container that can hold the page back to the top. */
function resetScroll() {
  for (const el of [$("#main"), $(".workspace"), $(".app-main"), $("#rightPanel"), document.scrollingElement]) {
    if (el) el.scrollTop = 0;
  }
}

/**
 * A tab change must never leave the previous page on screen while the next one loads:
 * swap in an empty page with the new title right away and reset scroll.
 */
function clearPageForTab(tab) {
  const main = $("#main");
  if (!main) return;
  mountVaultIn(null);
  setMainMode("page");
  renderPageInsight();
  main.innerHTML = `<section class="page page-pending" aria-busy="true"><h1>${esc(tabTitle(tab))}</h1></section>`;
  document.title = `${tabTitle(tab)} · amem`;
  resetScroll();
}

// Memory is scoped by a sticky file/search/selection. Carrying those across a tab
// switch makes Memory look like it only loaded part of the store.
function resetBrainView() {
  state.barsMemory = null;
  state.selectedFile = null;
  state.selectedNode = null;
  state.activeEventId = null;
  state.draftSelected = {};
  state.brainSearch = "";
  const search = $("#brainSearch");
  if (search) search.value = "";
}

function syncFocusFromStatus() {
  const identity = state.status?.identity;
  const repo = state.status?.repo || matchBoundRepo();
  if (repo) {
    state.repoId = repo.id;
    state.path = repo.root_path;
  } else if (identity?.rootPath) {
    state.path = identity.rootPath;
    state.repoId = null;
  }
  writeUrlState();
}

async function refreshRepos() {
  try {
    const data = await apiUnscoped("/api/repos");
    state.repos = Array.isArray(data.repos) ? data.repos : [];
  } catch {
    if (Array.isArray(state.status?.repos)) state.repos = state.status.repos;
  }
}

async function refreshStatus() {
  state.status = await api("/api/status");
  await refreshRepos();
  const match = matchBoundRepo();
  if (!state.status?.repo && match && state.repoId !== match.id) {
    state.repoId = match.id;
    state.path = match.root_path;
    state.status = await api("/api/status");
  }
  syncFocusFromStatus();
  hydratePlatforms(state.status);
  state.prefs = state.status?.prefs || state.prefs;
  await refreshVault();
}

async function refreshVault() {
  try {
    state.vault = await apiUnscoped("/api/vault");
    state.vaultError = null;
  } catch (e) {
    state.vault = state.status?.vault || null;
    state.vaultError = e?.message || String(e);
  }
  if (!state.recipe) {
    try {
      state.recipe = await apiUnscoped("/api/recipe");
    } catch {
      state.recipe = null;
    }
  }
  try {
    state.license = await apiUnscoped("/api/license");
  } catch {
    state.license = state.status?.license || null;
  }
  paintPlansNavVisibility(isPaidLicense());
  try {
    state.embed = await apiUnscoped("/api/embed");
  } catch {
    state.embed = state.status?.embed || null;
  }
  paintEmbedIndexBanner();
  try {
    state.shop = await apiUnscoped("/api/shop");
  } catch {
    state.shop = { url: "https://getamem.com", enabled: true, proUrl: "https://getamem.com/buy/pro", itUrl: "https://getamem.com/buy/it" };
  }
  paintVault();
}

function vaultSummaryText() {
  if (state.vaultError && /unknown route/i.test(state.vaultError)) {
    return "This amem UI is outdated — stop the process on port 7843 and run amem ui again";
  }
  const v = state.vault;
  if (!v) return "Vault…";
  const lock = v.encryptedAtRest ? "Locked" : v.encCopyPresent ? "Unlocked" : "Plaintext";
  const backup = v.backup?.last
    ? `Backup ${String(v.backup.last.mtime).slice(0, 10)}`
    : v.backup?.scheduled
      ? "Backup scheduled"
      : "Backup off";
  const bits = [lock, backup];
  if (state.license?.tier) bits.push(`License ${state.license.tier}`);
  if (state.embed?.backend) bits.push(`Embed ${state.embed.backend}`);
  bits.push("Local only");
  return bits.join(" · ");
}

function formatBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
  if (v >= 1024) return `${Math.round(v / 1024)} KB`;
  return `${v} B`;
}

function formatDateTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso || "");
  return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function hourLabel(h) {
  return `${String(h).padStart(2, "0")}:15`;
}

/** Lock state in plain words: what the user has, and the one action that fits. */
function vaultLockState(v) {
  if (v?.encryptedAtRest && !v?.unlocked) return "locked";
  if (v?.encCopyPresent || v?.encryptedAtRest) return "unlocked";
  return "plain";
}

function setVaultBusy(button, busyText) {
  if (!button) return () => {};
  const label = button.textContent;
  button.disabled = true;
  button.textContent = busyText;
  return () => {
    button.disabled = false;
    button.textContent = label;
  };
}

function vaultMessage(text, kind = "ok") {
  const el = $("#vaultStatusMsg");
  if (!el) return;
  el.textContent = text;
  el.dataset.kind = kind;
  clearTimeout(vaultMessage.timer);
  if (kind === "ok") vaultMessage.timer = setTimeout(() => (el.textContent = ""), 6000);
}

function paintVault() {
  const chips = $("#vaultChips");
  if (chips) chips.textContent = vaultSummaryText();
  const v = state.vault;
  if (!v) return;
  const backup = v.backup || {};
  const statusLine = $("#settingsStatusLine");
  if (statusLine) statusLine.textContent = vaultStatusLine(v);

  // Backups card
  const last = backup.last;
  const lastLine = $("#vaultLastBackup");
  if (lastLine) {
    lastLine.textContent = last
      ? `Last backup ${formatDateTime(last.mtime)} · ${formatBytes(last.bytes)} · ${last.encrypted ? "encrypted" : "not encrypted"}`
      : "No backups yet.";
    lastLine.title = last ? last.path : "";
  }
  const scheduled = Boolean(backup.scheduled);
  const hour = Number.isInteger(backup.scheduledHour) ? backup.scheduledHour : null;
  const badge = $("#vaultBackupBadge");
  if (badge) {
    badge.textContent = scheduled ? (hour === null ? "Daily" : `Daily ${hourLabel(hour)}`) : "Manual only";
    badge.dataset.tone = scheduled ? "ok" : "muted";
  }
  const select = $("#vaultHour");
  if (select && select.options.length === 0) {
    for (let h = 0; h < 24; h += 1) select.add(new Option(hourLabel(h), String(h)));
  }
  if (select && !select.dataset.touched) select.value = String(hour ?? 3);
  const scheduleBtn = $("#vaultScheduleBtn");
  const unscheduleBtn = $("#vaultUnscheduleBtn");
  if (scheduleBtn) {
    // "Back up now" is this card's primary action; scheduling stays secondary.
    scheduleBtn.classList.add("secondary");
    scheduleBtn.textContent = scheduled ? "Change time" : "Turn on";
    scheduleBtn.disabled = scheduled && hour !== null && select?.value === String(hour);
  }
  unscheduleBtn?.classList.toggle("hidden", !scheduled);
  const scheduleNote = $("#vaultScheduleNote");
  if (scheduleNote) {
    const dir = String(backup.dir || "~/.amem/backups").replace(/^\/(?:Users|home)\/[^/]+/, "~");
    const keep = backup.retention
      ? ` Keeps the newest per day for ${backup.retention.keepDays} days and one per month for ${backup.retention.keepMonths} months.`
      : "";
    scheduleNote.textContent = `${backup.count ?? 0} backup${backup.count === 1 ? "" : "s"} · ${formatBytes(backup.totalBytes)} in ${dir}.${keep}`;
    scheduleNote.title = backup.dir || "";
  }

  // Encryption card
  const lock = vaultLockState(v);
  const lockBadge = $("#vaultLockBadge");
  if (lockBadge) {
    lockBadge.textContent = { locked: "Locked", unlocked: "Unlocked", plain: "Not encrypted" }[lock];
    lockBadge.dataset.tone = lock === "plain" ? "warn" : "ok";
  }
  const lockLine = $("#vaultLockLine");
  if (lockLine) {
    lockLine.textContent = {
      locked: "Memory is encrypted and locked. Enter your passphrase to use it again.",
      unlocked: "Memory is unlocked for use. An encrypted copy exists; lock it again when you step away.",
      plain: "Memory is stored as a plain file on this machine. Choose a passphrase to encrypt it.",
    }[lock];
  }
  const pass = $("#vaultPass");
  if (pass) pass.placeholder = lock === "plain" ? "Choose a passphrase" : "Passphrase";
  $("#vaultPassConfirmRow")?.classList.toggle("hidden", lock !== "plain");
  const lockBtn = $("#vaultLockBtn");
  const unlockBtn = $("#vaultUnlockBtn");
  lockBtn?.classList.toggle("hidden", lock === "locked");
  unlockBtn?.classList.toggle("hidden", lock !== "locked");
  if (lockBtn) {
    lockBtn.textContent = lock === "plain" ? "Encrypt and lock" : "Lock now";
    // Encrypting is the card's main action; re-locking an unlocked store is secondary.
    lockBtn.classList.toggle("secondary", lock !== "plain");
  }
  paintVaultPassButtons();

  // Restore card
  const pick = $("#vaultRestorePick");
  if (pick) {
    const keep = pick.value;
    pick.innerHTML = "";
    for (const b of backup.recent || []) {
      pick.add(new Option(`${formatDateTime(b.mtime)} · ${formatBytes(b.bytes)}${b.encrypted ? " · encrypted" : ""}`, b.path));
    }
    pick.add(new Option("Other file…", "__other__"));
    if (keep && [...pick.options].some((o) => o.value === keep)) pick.value = keep;
    $("#vaultRestorePath")?.classList.toggle("hidden", pick.value !== "__other__");
  }
}

/** Lock/Unlock stay disabled until the passphrase (and its confirmation) are filled in. */
function paintVaultPassButtons() {
  const lock = vaultLockState(state.vault);
  const pass = vaultPassphrase();
  const confirm = $("#vaultPassConfirm")?.value || "";
  const lockBtn = $("#vaultLockBtn");
  const unlockBtn = $("#vaultUnlockBtn");
  if (lockBtn) lockBtn.disabled = !pass || (lock === "plain" && pass !== confirm);
  if (unlockBtn) unlockBtn.disabled = !pass;
}

async function focusPersonal() {
  const existing = listedRepos().find(isPersonal);
  if (existing) {
    await focusRepo({ repoId: existing.id, tab: state.tab === "settings" ? "settings" : state.tab });
    return;
  }
  try {
    const created = await apiUnscoped("/api/workspaces/personal", { method: "POST", body: "{}" });
    state.repos = (await apiUnscoped("/api/repos")).repos || [];
    await focusRepo({ repoId: created.repo?.id, tab: "memory" });
  } catch (e) {
    notify(e.message);
  }
}

function vaultPassphrase() {
  return $("#vaultPass")?.value || "";
}

function clearVaultPass() {
  for (const id of ["#vaultPass", "#vaultPassConfirm"]) {
    const input = $(id);
    if (input) {
      input.value = "";
      input.type = "password";
    }
  }
  const toggle = $("#vaultPassToggle");
  if (toggle) {
    toggle.setAttribute("aria-pressed", "false");
    toggle.setAttribute("aria-label", "Show passphrase");
    toggle.title = "Show passphrase";
  }
  paintVaultPassButtons();
}

/**
 * Run one vault action with visible progress and an inline result. Errors stay in the
 * panel instead of window.alert, which desktop shells can swallow silently.
 */
async function vaultAction(path, extra = {}, ui = {}) {
  const passphrase = vaultPassphrase();
  const done = setVaultBusy(ui.button, ui.busy || "Working…");
  try {
    const body = { ...extra };
    if (passphrase && ui.sendPassphrase !== false) body.passphrase = passphrase;
    const result = await apiUnscoped(path, { method: "POST", body: JSON.stringify(body) });
    state.vault = result.vault || (result.backup && result.dbPath ? result : state.vault);
    if (!result.vault && !result.backup) state.vault = await apiUnscoped("/api/vault").catch(() => state.vault);
    if (ui.clearPassphrase !== false) clearVaultPass();
    if (path.includes("/lock") || path.includes("/unlock") || path.includes("/restore")) {
      await refreshStatus().catch(() => {});
      await render();
    }
    done();
    paintVault();
    vaultMessage(typeof ui.success === "function" ? ui.success(result) : ui.success || "Done.", "ok");
    return result;
  } catch (e) {
    done();
    paintVault();
    const raw = e?.message || String(e);
    vaultMessage(/unable to authenticate data|bad decrypt|wrong passphrase/i.test(raw) ? "Wrong passphrase." : raw, "error");
    return null;
  }
}

function emptyGraph(scope = "all") {
  return {
    claims: [],
    components: [],
    flows: [],
    edges: [],
    drafts: [],
    pendingDraftTotal: 0,
    recentClaimIds: [],
    recentEvents: [],
    activity: null,
    scope,
  };
}

async function refreshGraph() {
  state.brainError = null;
  try {
    if (state.brainAll) {
      state.graph = await apiUnscoped("/api/graph?scope=all&days=30");
      return;
    }
    if (!state.status?.repo) {
      state.graph = emptyGraph("current");
      return;
    }
    state.graph = await api("/api/graph?days=30");
  } catch (e) {
    const message = e?.message || String(e);
    if (state.brainAll && state.status?.repo) {
      try {
        state.graph = await api("/api/graph?days=30");
        return;
      } catch {
        /* keep the original error */
      }
    }
    state.brainError = message;
    state.graph = emptyGraph(state.brainAll ? "all" : "current");
  }
}

function statsScope() {
  return state.brainAll ? "all" : "current";
}

function statsFocusLabel() {
  if (state.brainAll) return "All memory";
  const repo = state.status?.repo || matchBoundRepo();
  if (!repo) return "this folder (not tracking yet)";
  if (isPersonal(repo)) return "Personal";
  if (isWorkspace(repo)) return `${repo.repo_name} (workspace)`;
  return repo.repo_name;
}

async function refreshUsage(scope = statsScope(), days = state.statsDays || 30) {
  state.statsDays = days;
  if (scope === "all") {
    state.usage = await apiUnscoped(`/api/usage?scope=all&days=${days}`);
    return;
  }
  if (!state.status?.repo) {
    state.usage = null;
    return;
  }
  state.usage = await api(`/api/usage?days=${days}`);
}

function isTrackingPath(path) {
  return listedRepos().some((r) => samePath(r.root_path, path));
}

async function loadScan({ force = false } = {}) {
  if (state.scan && !force) return;
  state.scanLoading = true;
  if (state.tab === "settings") renderSetup();
  try {
    const [scan, service] = await Promise.all([
      apiUnscoped("/api/scan"),
      apiUnscoped("/api/service"),
    ]);
    state.scan = scan;
    state.service = service;
    if (state.picked.size === 0) {
      for (const r of scan.repos || []) {
        if (r.tracking || samePath(r.path, state.path)) state.picked.add(r.path);
      }
    }
  } catch (e) {
    state.scan = { repos: [], truncated: false, scannedRoots: [] };
    throw e;
  } finally {
    state.scanLoading = false;
  }
}

function isWorkspace(r) {
  if (!r) return false;
  return r.kind === "workspace" || Boolean(r.slug) || String(r.remote_url || "").startsWith("amem://workspace/");
}

function isPersonal(r) {
  if (!r) return false;
  return Boolean(r.personal) || r.slug === "personal" || String(r.remote_url || "").includes("amem://workspace/personal");
}

function shortPath(p) {
  if (!p) return "";
  const home = String(p).replace(/^\/Users\/[^/]+/, "~");
  const parts = home.split(/[/\\]/).filter(Boolean);
  if (parts.length <= 3) return home;
  return `…/${parts.slice(-3).join("/")}`;
}

function memoryLabel(repoId) {
  const r = listedRepos().find((x) => x.id === repoId);
  if (!r) return "unknown";
  if (isPersonal(r)) return "Personal";
  return prettyRepoName(r.repo_name);
}

const PINNED_SCOPES_STORAGE = "amem.scope.pinned";
const TEMP_OPEN_STORAGE = "amem.scope.tempOpen";

function loadPinnedScopes() {
  try {
    const v = JSON.parse(localStorage.getItem(PINNED_SCOPES_STORAGE) || "[]");
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

function togglePinnedScope(id) {
  const pins = new Set(loadPinnedScopes());
  if (pins.has(id)) pins.delete(id);
  else pins.add(id);
  try {
    localStorage.setItem(PINNED_SCOPES_STORAGE, JSON.stringify([...pins]));
  } catch {
    /* storage blocked */
  }
}

function tempSectionOpen() {
  try {
    return localStorage.getItem(TEMP_OPEN_STORAGE) === "1";
  } catch {
    return false;
  }
}

/** The repo the scope picker currently shows (null for All memory). */
function currentScopeRepo() {
  if (state.brainAll) return null;
  const repos = listedRepos();
  const bound = matchBoundRepo();
  const currentId = bound?.id || state.status?.repo?.id || state.repoId;
  const currentPath = state.status?.identity?.rootPath || state.path;
  return repos.find((r) => r.id === currentId) || repos.find((r) => samePath(r.root_path, currentPath)) || null;
}

/** Paint the scope button (label + path) and, when open, the searchable list. */
function fillRepoSelect() {
  const label = $("#scopeBtnLabel");
  const sub = $("#scopeBtnSub");
  const btn = $("#scopeBtn");
  if (!label) return;
  const current = currentScopeRepo();
  const currentPath = state.status?.identity?.rootPath || state.path;
  if (state.brainAll) {
    label.textContent = "All memory";
    sub.textContent = `${listedRepos().length} projects and workspaces`;
    btn.title = "Everything amem remembers";
  } else if (current) {
    label.textContent = friendlyScopeLabel(current);
    sub.textContent = homeShort(current.root_path);
    btn.title = current.root_path || "";
  } else if (currentPath) {
    label.textContent = state.status?.identity?.repoName || currentPath.split("/").pop();
    sub.textContent = "not set up yet";
    btn.title = currentPath;
  }
  const renameBtn = $("#renameWsBtn");
  if (renameBtn) renameBtn.classList.toggle("hidden", !isWorkspace(current || matchBoundRepo() || state.status?.repo));
  if (!$("#scopePop")?.classList.contains("hidden")) paintScopeList();
}

function scopeRowHtml(e, currentId) {
  const active = e.id === currentId;
  return `<div class="scope-row${active ? " active" : ""}" role="option" aria-selected="${active}" tabindex="-1" data-scope="${esc(e.value)}" title="${esc(e.path)}">
    <span class="scope-row-main"><span class="scope-row-label">${esc(e.label)}${e.hint ? ` <em>${esc(e.hint)}</em>` : ""}</span><span class="scope-row-path">${esc(e.pathShort)}</span></span>
    <span class="scope-row-count" title="${fullNumber(e.facts)} facts">${formatTokens(e.facts)}</span>
    ${e.section === "personal" ? "" : `<button type="button" class="scope-pin${e.pinned ? " on" : ""}" data-pin="${esc(e.id)}" aria-label="${e.pinned ? "Unpin" : "Pin"} ${esc(e.label)}" title="${e.pinned ? "Unpin" : "Pin to top"}">★</button>`}
  </div>`;
}

function paintScopeList() {
  const list = $("#scopeList");
  if (!list) return;
  const query = $("#scopeSearch")?.value || "";
  const repos = listedRepos();
  const entries = buildScopeEntries(repos, { pinned: loadPinnedScopes() });
  const groups = groupScopeEntries(entries, query);
  const current = currentScopeRepo();
  const currentId = current?.id || null;
  const tempOpen = Boolean(query.trim()) || tempSectionOpen();
  const allMatches = !query.trim() || "all memory".includes(query.trim().toLowerCase());
  let html = allMatches
    ? `<div class="scope-row${state.brainAll ? " active" : ""}" role="option" aria-selected="${state.brainAll}" tabindex="-1" data-scope="__all__"><span class="scope-row-main"><span class="scope-row-label">All memory</span><span class="scope-row-path">Everything amem remembers</span></span></div>`
    : "";
  const personal = groups.find((g) => g.key === "personal");
  if (!personal.items.length && (!query.trim() || "personal".includes(query.trim().toLowerCase()))) {
    html += `<div class="scope-section-title">Personal</div><div class="scope-row" role="option" aria-selected="false" tabindex="-1" data-scope="__personal__"><span class="scope-row-main"><span class="scope-row-label">Personal</span><span class="scope-row-path">Preferences that follow you everywhere</span></span></div>`;
  }
  for (const g of groups) {
    if (!g.items.length) continue;
    if (g.collapsible) {
      html += `<button type="button" class="scope-section-title scope-section-toggle" data-toggle-temp aria-expanded="${tempOpen}">${tempOpen ? "▾" : "▸"} ${esc(g.title)} <span class="scope-section-count">${g.items.length}</span></button>`;
      if (!tempOpen) continue;
    } else {
      html += `<div class="scope-section-title">${esc(g.title)}</div>`;
    }
    html += g.items.map((e) => scopeRowHtml(e, currentId)).join("");
  }
  const currentPath = state.status?.identity?.rootPath || state.path;
  if (currentPath && !repos.some((r) => samePath(r.root_path, currentPath)) && !query.trim()) {
    html += `<div class="scope-section-title">This folder</div><div class="scope-row" role="option" tabindex="-1" data-scope="path:${esc(currentPath)}"><span class="scope-row-main"><span class="scope-row-label">${esc(state.status?.identity?.repoName || currentPath.split("/").pop())}</span><span class="scope-row-path">not set up yet</span></span></div>`;
  }
  if (!html) html = `<p class="scope-empty">No project matches “${esc(query)}”. <button type="button" class="linkish small" data-scope="__add__">Add a project</button></p>`;
  list.innerHTML = html;
}

function setScopeOpen(open) {
  const pop = $("#scopePop");
  const btn = $("#scopeBtn");
  if (!pop || !btn) return;
  pop.classList.toggle("hidden", !open);
  btn.setAttribute("aria-expanded", String(open));
  if (open) {
    const search = $("#scopeSearch");
    if (search) search.value = "";
    paintScopeList();
    search?.focus();
  }
}

async function chooseScope(value) {
  setScopeOpen(false);
  if (value === "__add__") {
    setAddPanel(true);
    return;
  }
  if (value === "__personal__") {
    state.brainAll = false;
    persistBrainAll(false);
    await focusPersonal();
    return;
  }
  if (value === "__all__") {
    state.brainAll = true;
    persistBrainAll(true);
    writeUrlState();
    fillRepoSelect();
    await render();
    return;
  }
  if (value.startsWith("repo:")) {
    state.brainAll = false;
    persistBrainAll(false);
    await focusRepo({ repoId: value.slice(5), tab: state.tab });
    return;
  }
  if (value.startsWith("path:")) {
    state.brainAll = false;
    persistBrainAll(false);
    await focusRepo({ path: value.slice(5), tab: "settings" });
  }
}

async function renameWorkspaceUi(repo) {
  if (!repo?.id || !isWorkspace(repo)) return;
  const slug = repo.slug || "";
  const next = prompt(
    slug
      ? `Display name for this workspace.\nMCP still uses workspace=${slug} — memory is unchanged.`
      : "Display name for this workspace",
    repo.repo_name || "",
  );
  if (next == null) return;
  const name = next.trim();
  if (!name || name === repo.repo_name) return;
  try {
    await apiUnscoped("/api/workspaces/rename", {
      method: "POST",
      body: JSON.stringify({ repoId: repo.id, name }),
    });
    state.repos = (await apiUnscoped("/api/repos")).repos || [];
    await refreshStatus();
    await render();
  } catch (e) {
    notify(e.message);
  }
}

function setAddPanel(open) {
  $("#addRepoPanel")?.classList.toggle("hidden", !open);
  if (open) {
    const input = $("#addRepoPath");
    if (input) {
      input.value = "";
      input.focus();
    }
  }
}

async function focusRepo({ repoId = null, path = null, tab = "settings" } = {}) {
  state.repoId = repoId;
  state.path = path;
  state.tab = tab;
  state.graph = null;
  state.usage = null;
  state.activeEventId = null;
  state.tab = canonicalTab(tab) || "dashboard";
  document.querySelectorAll("button[data-tab]").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === state.tab);
  });
  writeUrlState();
  await refreshStatus();
  await render();
}

async function openAddedPath() {
  const path = $("#addRepoPath")?.value.trim();
  if (!path) return;
  try {
    await focusRepo({ path, tab: "settings" });
    setAddPanel(false);
  } catch (e) {
    notify(e.message);
  }
}

function defaultProposal() {
  const name = state.status?.identity?.repoName || "app";
  return JSON.stringify(
    {
      components: [
        {
          id: `component.${name.replace(/[^a-z0-9]+/gi, "_").toLowerCase()}`,
          name: `${name} root`,
          code_anchor: "README.md",
        },
      ],
      flows: [{ id: "flow.local_dev", name: "Local development loop" }],
      claims: [
        {
          id: "claim.readme_entry",
          kind: "structure",
          text: "Repository entry documentation lives in README.md.",
          code_anchors: ["README.md"],
        },
      ],
      edges: [
        {
          from_id: "claim.readme_entry",
          from_type: "claim",
          to_id: "flow.local_dev",
          to_type: "flow",
          kind: "about",
        },
      ],
    },
    null,
    2,
  );
}

function renderWelcome() {
  dismissWelcome();
  setTab("dashboard");
}

const SETUP_STEPS = [
  { id: 1, title: "Clients", hint: "Which apps use local memory" },
  { id: 2, title: "Git repos", hint: "Folders amem should watch" },
  { id: 3, title: "Workspaces", hint: "Optional named spaces" },
  { id: 4, title: "Connect", hint: "Paste the recipe into any host" },
];

function setupIsComplete() {
  return listedRepos().length > 0 || Boolean(state.status?.setup?.setup_completed_at);
}

function selectedClientLabels() {
  return knownClients()
    .filter((c) => state.selected.has(c.id))
    .map((c) => c.label);
}

function setupContext() {
  const s = state.status;
  const bound = matchBoundRepo();
  const repos = listedRepos();
  const gitBound = repos.filter((r) => !isWorkspace(r));
  const workspaces = repos.filter(isWorkspace);
  const scanned = state.scan?.repos || [];
  const filter = state.scanFilter.trim().toLowerCase();
  const visible = scanned.filter((r) => {
    if (!filter) return true;
    return `${r.name} ${r.path} ${r.remote || ""}`.toLowerCase().includes(filter);
  });
  return {
    s,
    bound,
    repos,
    gitBound,
    workspaces,
    scanned,
    visible,
    pickedCount: [...state.picked].length,
    serviceOn: Boolean(state.service?.installed),
    focused: bound || s?.repo,
    issues: (s?.doctor || []).filter((i) => !(bound && i === "Repo not initialized")),
  };
}

function clientChipHtml(p) {
  return `<button class="chip ${state.selected.has(p.id) ? "selected" : ""}" data-platform="${esc(p.id)}" type="button">
      <strong>${esc(p.label)}</strong>
      <span>${esc(p.hint)}</span>
    </button>`;
}

function clientsBlockHtml() {
  const all = knownClients();
  const showAll = Boolean(state.showAllClients);
  const shortlist = all.filter((p) => p.popular || state.selected.has(p.id));
  const hiddenCount = all.length - shortlist.length;
  const body = showAll
    ? CLIENT_GROUPS.map((g) => {
        const rows = all.filter((p) => (p.group || "ide") === g.id);
        if (!rows.length) return "";
        return `<div class="platform-group">
      <div class="platform-group-label">${esc(g.label)}</div>
      <div class="platform-row">${rows.map(clientChipHtml).join("")}</div>
    </div>`;
      }).join("")
    : `<div class="platform-row">${(shortlist.length ? shortlist : all).map(clientChipHtml).join("")}</div>`;
  const toggle =
    hiddenCount > 0 || showAll
      ? `<button class="btn secondary small" id="toggleClients" type="button">${
          showAll ? "Show popular only" : `Show all ${all.length} clients`
        }</button>`
      : "";
  return `${body}${toggle ? `<div class="platform-toggle">${toggle}</div>` : ""}`;
}

function autostartBlockHtml() {
  const serviceOn = Boolean(state.service?.installed);
  if (state.service?.supported === false) {
    return `<p class="note">Login auto-start is not supported on this OS.</p>`;
  }
  const extra =
    state.service?.servicePlatform === "linux"
      ? " (systemd user unit)"
      : state.service?.servicePlatform === "win32"
        ? " (Startup folder)"
        : "";
  return `<label class="autostart"><input type="checkbox" id="autostart" ${serviceOn ? "checked" : ""}/> Start amem ui when this computer logs in${extra}</label>`;
}

function gitScanBlockHtml(ctx) {
  const { scanned, visible, gitBound, pickedCount } = ctx;
  return `
    <div class="scan-head">
      <div>
        <strong>Git repos on this Mac</strong>
        <div class="note" style="margin:0.25rem 0 0">${
          state.scanLoading
            ? "Scanning your home folder…"
            : `${scanned.length} found · ${gitBound.length} git repo${gitBound.length === 1 ? "" : "s"} tracking${state.scan?.truncated ? " · scan capped" : ""}`
        }</div>
      </div>
      <div class="scan-actions">
        <input id="scanFilter" type="search" placeholder="Filter repos" value="${state.scanFilter.replaceAll('"', "&quot;")}" />
        <button class="btn secondary small" id="rescanBtn" type="button">Rescan</button>
      </div>
    </div>
    <div class="repo-list" id="repoList">
      ${
        state.scanLoading && scanned.length === 0
          ? `<div class="note">Scanning…</div>`
          : visible.length === 0
            ? `<div class="note">No git repos found in your home folder.</div>`
            : visible
                .map((r) => {
                  const tracking = r.tracking || isTrackingPath(r.path);
                  const checked = state.picked.has(r.path);
                  return `<label class="repo-row ${tracking ? "tracking" : ""}">
                    <input type="checkbox" data-path="${r.path.replaceAll('"', "&quot;")}" ${checked ? "checked" : ""} />
                    <span>
                      <b>${r.name}</b>
                      ${tracking ? `<em>tracking</em>` : ""}
                      <small>${r.path}</small>
                    </span>
                  </label>`;
                })
                .join("")
      }
    </div>
    <div class="actions">
      <button class="btn" id="trackBtn">Start tracking selected (${pickedCount || visible.filter((r) => r.tracking).length})</button>
    </div>`;
}

function workspaceBlockHtml(ctx) {
  const { workspaces, focused } = ctx;
  return `
    <div class="scan-head">
      <div>
        <strong>Named workspaces</strong>
        <div class="note" style="margin:0.25rem 0 0">Not git checkouts. Rename the label anytime — the MCP id and memory stay put.</div>
      </div>
    </div>
    <div class="repo-list" id="workspaceList">
      ${
        workspaces.length === 0
          ? `<div class="note">None yet. Create one below for Luna or any MCP host.</div>`
          : workspaces
              .map((w) => {
                const slug = w.slug || "";
                const n = w.counts?.claims ?? 0;
                const active = focused?.id === w.id;
                return `<div class="repo-row workspace-row ${active ? "tracking" : ""}" data-focus-ws="${esc(w.id)}">
                  <span>
                    <b>${esc(w.repo_name)}</b>
                    <em>workspace</em>
                    <small>MCP id ${esc(slug)} · ${n} fact${n === 1 ? "" : "s"}</small>
                  </span>
                  <button class="btn secondary small" type="button" data-rename-ws="${esc(w.id)}">Rename</button>
                </div>`;
              })
              .join("")
      }
    </div>
    <div class="workspace-add">
      <label class="note">Create a workspace (no git repo required)</label>
      <div class="add-repo-row">
        <input id="wsName" type="text" placeholder="Luna Client" />
        <button class="btn secondary" id="wsBtn" type="button">Create workspace</button>
      </div>
      <p class="note">Any MCP host: keep this UI running, then connect to <code>http://127.0.0.1:7843/mcp?workspace=SLUG</code> (not a bare <code>amem</code> command — GUI apps often cannot see Homebrew on PATH).</p>
    </div>`;
}

function isPaidLicense() {
  return true;
}

/** Paid users don't need the Plans sell tab in the sidebar (Setup still has Apply license). */
function paintPlansNavVisibility(paid) {
  const btn = document.querySelector('#tabs button[data-tab="welcome"]');
  if (!btn) return;
  btn.classList.add("hidden");
}

function licenseApplyHtml(idPrefix = "lic") {
  return `
    <div class="license-apply" id="${idPrefix}ApplyBox">
      <h2>Apply license</h2>
      <p class="note">After checkout, paste <code>amem-license.json</code> or choose the downloaded file. Memory never uploads.</p>
      <textarea id="${idPrefix}LicenseText" rows="5" placeholder='{"kind":"signed","payload":{…},"signature":"…"}'></textarea>
      <div class="license-apply-actions">
        <label class="btn secondary small license-file-label">Choose file
          <input type="file" id="${idPrefix}LicenseFile" accept="application/json,.json" hidden />
        </label>
        <button class="btn" type="button" id="${idPrefix}LicenseApply">Apply license</button>
      </div>
      <p class="note" id="${idPrefix}LicenseMsg"></p>
    </div>`;
}

function proOnboardHtml(idPrefix = "onboard") {
  if (!isPaidLicense()) return "";
  const backend = state.embed?.backend || "hash";
  const ngramOn = backend === "ngram" || backend === "external";
  const done = loadProOnboardDone();
  const hygieneDone = Boolean(done.hygiene) || Boolean(state.hygieneSchedule?.installed);
  const rulesDone = Boolean(done.rules);
  const steps = [
    { id: "embed", done: ngramOn || Boolean(done.embed), label: "Pro retrieval (n-gram)" },
    { id: "reindex", done: ngramOn || Boolean(done.reindex), label: "Reindex embeddings" },
    { id: "hygiene", done: hygieneDone, label: "Weekly hygiene schedule" },
    { id: "rules", done: rulesDone, label: "Sync pinned → Cursor rules" },
  ];
  const allDone = steps.every((s) => s.done);
  return `
    <div class="pro-onboard" id="${idPrefix}Onboard">
      <h2>${allDone ? "Pro is on" : "Turn on Pro"}</h2>
      <p class="note">${
        allDone
          ? "Checklist complete on this machine. Open Memory anytime for Compare retrieval or Cleanup."
          : "Paying should change defaults immediately — enable richer retrieval, then clean and sync."
      }</p>
      <ol class="pro-onboard-steps">
        ${steps
          .map(
            (s) =>
              `<li class="${s.done ? "done" : ""}"><span class="setup-check" aria-hidden="true">${s.done ? "✓" : "·"}</span> ${esc(s.label)}</li>`,
          )
          .join("")}
      </ol>
      ${
        allDone
          ? ""
          : `<label class="autostart brain-auto" style="margin:0.5rem 0 0.75rem;display:flex">
        <input type="checkbox" id="${idPrefix}HygieneSched" checked /> Also schedule weekly hygiene (Sunday)
      </label>
      <div class="actions">
        <button class="btn" type="button" id="${idPrefix}EnablePro">Turn on Pro retrieval</button>
        <button class="btn secondary" type="button" id="${idPrefix}OpenReview">Open Cleanup</button>
        ${
          state.license?.features?.includes("rules_sync") && !state.brainAll
            ? `<button class="btn secondary" type="button" id="${idPrefix}RulesSync">Sync pinned rules</button>`
            : ""
        }
      </div>`
      }
      <p class="note" id="${idPrefix}OnboardMsg"></p>
    </div>`;
}

const PRO_ONBOARD_STORAGE = "amem.proOnboard.done";

function loadProOnboardDone() {
  try {
    return JSON.parse(localStorage.getItem(PRO_ONBOARD_STORAGE) || "{}") || {};
  } catch {
    return {};
  }
}

function markProOnboardDone(keys) {
  const cur = loadProOnboardDone();
  for (const k of keys) cur[k] = true;
  try {
    localStorage.setItem(PRO_ONBOARD_STORAGE, JSON.stringify(cur));
  } catch {
    /* ignore */
  }
}

async function applyLicenseFromUi(text, msgEl) {
  const raw = String(text || "").trim();
  if (!raw) {
    if (msgEl) msgEl.textContent = "Paste license JSON or choose a file first.";
    return false;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    if (msgEl) msgEl.textContent = "That is not valid JSON.";
    return false;
  }
  try {
    const status = await apiUnscoped("/api/license/apply", {
      method: "POST",
      body: JSON.stringify({ json: parsed }),
    });
    state.license = status;
    try {
      state.embed = await apiUnscoped("/api/embed");
    } catch {
      /* keep */
    }
    if (msgEl) msgEl.textContent = `Applied ${status.tier} license.`;
    return true;
  } catch (e) {
    if (msgEl) msgEl.textContent = e?.message || String(e);
    return false;
  }
}

function wireLicenseApply(idPrefix, onApplied) {
  const msg = $(`#${idPrefix}LicenseMsg`);
  const area = $(`#${idPrefix}LicenseText`);
  $(`#${idPrefix}LicenseFile`)?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    if (area) area.value = text;
  });
  $(`#${idPrefix}LicenseApply`)?.addEventListener("click", async () => {
    const ok = await applyLicenseFromUi(area?.value || "", msg);
    if (ok && onApplied) await onApplied();
  });
}

function wireProOnboard(idPrefix) {
  const msg = $(`#${idPrefix}OnboardMsg`);
  $(`#${idPrefix}EnablePro`)?.addEventListener("click", async () => {
    try {
      if (msg) msg.textContent = "Enabling n-gram…";
      state.embed = await apiUnscoped("/api/embed", {
        method: "POST",
        body: JSON.stringify({ backend: "ngram" }),
      });
      if (msg) msg.textContent = "Reindexing…";
      await apiUnscoped("/api/embed/reindex", { method: "POST", body: "{}" });
      markProOnboardDone(["embed", "reindex"]);
      const schedOn = Boolean($(`#${idPrefix}HygieneSched`)?.checked);
      if (schedOn) {
        if (msg) msg.textContent = "Scheduling weekly hygiene…";
        try {
          await apiUnscoped("/api/hygiene/schedule", {
            method: "POST",
            body: JSON.stringify({ hour: 4 }),
          });
          markProOnboardDone(["hygiene"]);
        } catch (schedErr) {
          if (msg) msg.textContent = `Pro retrieval is on. Hygiene schedule failed: ${schedErr?.message || schedErr}`;
          if (state.tab === "welcome") renderWelcome();
          else if (state.tab === "settings") renderSetup();
          return;
        }
      }
      if (msg) {
        msg.textContent = schedOn
          ? "Pro retrieval is on and weekly hygiene is scheduled. Run a showdown in Memory anytime."
          : "Pro retrieval is on. Run a showdown in Memory anytime.";
      }
      if (state.tab === "welcome") renderWelcome();
      else if (state.tab === "settings") renderSetup();
    } catch (e) {
      if (msg) msg.textContent = e?.message || String(e);
    }
  });
  $(`#${idPrefix}OpenReview`)?.addEventListener("click", () => {
    state.brainFilter = "review";
    setTab("memory");
  });
  $(`#${idPrefix}RulesSync`)?.addEventListener("click", async () => {
    try {
      const result = await api("/api/rules/sync", { method: "POST", body: "{}" });
      markProOnboardDone(["rules"]);
      if (msg) msg.textContent = result?.path ? `Wrote ${result.path}` : "Rules synced.";
      if (state.tab === "settings") renderSetup();
    } catch (e) {
      if (msg) msg.textContent = e?.message || String(e);
    }
  });
}

function shopBuyCardHtml() {
  return `
    <div class="setup-shop">
      <div class="setup-shop-head">
        <div>
          <h2>All Features Unlocked</h2>
          <p class="note">amem is 100% free and private. Pro retrieval (n-gram semantic search), memory hygiene, rules sync, security attest, and tasks are all active on this machine.</p>
        </div>
      </div>
      ${proOnboardHtml("setup")}
      ${itPackCardHtml()}
    </div>`;
}

function itPackCardHtml() {
  return `
    <div class="it-pack-card" id="itPackCard">
      <h2>Security & Ops pack (local)</h2>
      <p class="note">Writes policy, MDM plist, SBOM, and offboard script under <code>~/.amem/it-pack</code>. Full <code>amem doctor --attest</code> packet is included.</p>
      <div class="actions">
        <button class="btn secondary" type="button" id="genItPack">Generate security pack</button>
        <button class="btn secondary" type="button" id="runAttest">Show attest summary</button>
      </div>
      <pre class="it-pack-out hidden" id="itPackOut"></pre>
    </div>`;
}

function recipeBlockHtml() {
  return `
    <div class="recipe-card">
      <div class="scan-head">
        <div>
          <strong>Remember contract (any MCP host)</strong>
          <div class="note" style="margin:0.25rem 0 0">Read first, then write. Same tools for every client — not a per-app fork.</div>
        </div>
        <button class="btn secondary small" id="copyRecipe" type="button">Copy recipe</button>
      </div>
      <pre id="recipePaste">${esc(state.recipe?.paste || "amem recipe")}</pre>
    </div>`;
}

function connectExtrasHtml(ctx) {
  const { s, focused, issues } = ctx;
  const focusedWs = isWorkspace(focused);
  const focusedSlug = focused?.slug || "";
  return `
    ${
      focused
        ? `<div class="status-grid" style="margin-top:1.5rem">
      <div class="stat-line"><span>Focused ${focusedWs ? "workspace" : "git repo"}</span><b>${esc(focused?.repo_name || s?.identity?.repoName || "—")}</b></div>
      ${focusedWs && focusedSlug && focusedSlug !== focused?.repo_name ? `<div class="stat-line"><span>MCP id</span><b>${esc(focusedSlug)}</b></div>` : ""}
      <div class="stat-line"><span>Claims</span><b>${s?.counts?.claims ?? 0}</b></div>
      <div class="stat-line"><span>License</span><b>${esc(s?.license?.tier || state.license?.tier || "free")}</b></div>
    </div>`
        : ""
    }
    ${issues.length ? `<div class="issues">${issues.map((i) => `• ${i}`).join("<br/>")}</div>` : ""}
    ${
      focused
        ? `<div class="bootstrap">
      <label class="note">Bootstrap proposal (applied only to the focused ${focusedWs ? "workspace" : "repo"})</label>
      <textarea id="proposal">${defaultProposal()}</textarea>
      <div class="actions">
        <button class="btn" id="applyBootstrap">Apply bootstrap</button>
      </div>
    </div>`
        : `<p class="note">Track a git repo or create a workspace first if you want to apply a bootstrap proposal.</p>`
    }`;
}

function setupStepperHtml(current) {
  return `<ol class="setup-steps">
    ${SETUP_STEPS.map((step) => {
      const cls = ["setup-step", step.id === current ? "active" : "", step.id < current ? "done" : ""]
        .filter(Boolean)
        .join(" ");
      return `<li>
        <button type="button" class="${cls}" data-setup-step="${step.id}">
          <span class="setup-num">${step.id < current ? "✓" : step.id}</span>
          <span>
            <strong>${esc(step.title)}</strong>
            <em>${esc(step.hint)}</em>
          </span>
        </button>
      </li>`;
    }).join("")}
  </ol>`;
}

const SETTINGS_SECTIONS = [
  { id: "apps", label: "Connected apps" },
  { id: "backup", label: "Backup & restore" },
  { id: "encryption", label: "Encryption" },
  { id: "projects", label: "Projects & workspaces" },
  { id: "check", label: "Check memory" },
  { id: "plan", label: "Plan & license" },
];

/** One plain line for backup + encryption status. */
function vaultStatusLine(v) {
  if (!v) return "";
  const lock = vaultLockState(v);
  const scheduled = Boolean(v.backup?.scheduled);
  const backups = scheduled ? "Daily backups are on" : "Daily backups are off";
  if (lock === "plain") return `${backups}. Backups are not encrypted. Set a passphrase under Encryption to encrypt future backups.`;
  if (lock === "locked") return `${backups}. Memory is encrypted and locked.`;
  return `${backups}. Memory is encrypted; backups made with your passphrase are encrypted too.`;
}

function setupDoneHtml(ctx) {
  const { gitBound, workspaces, serviceOn, focused } = ctx;
  const mcpHint = focused?.slug
    ? `http://127.0.0.1:7843/mcp?workspace=${focused.slug}`
    : "http://127.0.0.1:7843/mcp?workspace=personal";
  const projects = gitBound.filter((r) => !/^scratch-|^tmp$/i.test(String(r.repo_name)));
  const hiddenScratch = gitBound.length - projects.length;
  return `
    <section class="page settings-page">
      <header class="page-head">
        <div>
          <h1>Settings</h1>
          <p class="sub">Everything stays in <code>~/.amem</code> on this machine. Nothing is uploaded.</p>
        </div>
        <button class="btn secondary" type="button" id="runWizardBtn">Run guided setup</button>
      </header>

      <nav class="settings-subnav" id="settingsSubnav" aria-label="Settings sections">
        ${[...(window.amemDesktop ? [{ id: "desktop", label: "amem app" }] : []), ...SETTINGS_SECTIONS].map((sec) => `<a href="#set-${sec.id}" data-section="${sec.id}">${esc(sec.label)}</a>`).join("")}
      </nav>
      <p class="settings-status" id="settingsStatusLine" role="status"></p>

      <div class="settings-grid">
        <article class="card card-wide" id="set-apps">
          <header class="card-head"><h2>Connected apps</h2><span class="pill muted" id="connectionsBadge">Checking…</span></header>
          <p class="note">Which amem each app runs. They should all use the same, newest install. Connecting another app? Follow the <a href="https://github.com/sslugic/amem/blob/main/docs/CLIENTS.md" target="_blank" rel="noopener">setup guide for every app</a>.</p>
          <ul class="conn-list" id="connectionsList"><li class="note">Checking…</li></ul>
          <div id="connectionsAdvice"></div>
        </article>

        ${
          window.amemDesktop
            ? `<article class="card card-wide" id="set-desktop">
          <header class="card-head"><h2>amem app</h2></header>
          <div id="settingsDesktopSlot"></div>
        </article>`
            : ""
        }

        <article class="card card-wide" id="set-backup">
          <header class="card-head"><h2>Backup &amp; restore</h2></header>
          <div id="settingsVaultSlot"></div>
        </article>

        <article class="card card-wide" id="set-encryption">
          <header class="card-head"><h2>Encryption</h2></header>
          <div id="settingsEncryptionSlot"></div>
        </article>

        <article class="card" id="set-projects">
          <header class="card-head"><h2>Projects &amp; workspaces</h2></header>
          <dl class="kv">
            <dt>Projects</dt>
            <dd>${projects.length ? esc(projects.slice(0, 6).map((r) => r.repo_name).join(", ")) + (projects.length > 6 ? ` and ${projects.length - 6} more` : "") : "None yet"}${hiddenScratch ? ` <span class="note">(+${hiddenScratch} temporary folders)</span>` : ""}</dd>
            <dt>Workspaces</dt>
            <dd>${workspaces.length ? esc(workspaces.map((w) => prettyRepoName(w.repo_name)).join(", ")) : "None"}</dd>
            <dt>Starts at login</dt>
            <dd>${serviceOn ? "Yes" : "No"}</dd>
          </dl>
          <div class="card-actions">
            <button class="btn secondary small" id="editSetup" type="button">Change setup</button>
          </div>
        </article>

        <article class="card" id="setupVerify">
          <span class="anchor" id="set-check"></span>
          <header class="card-head"><h2>Check memory</h2></header>
          <p class="note">Asks amem a sample question, the same way an agent does. Green means agents get answers from this machine.</p>
          <div class="card-actions">
            <button class="btn small" type="button" id="probeContext">Run check</button>
          </div>
          <p class="note" id="probeContextMsg">Not checked yet.</p>
          <details class="more"><summary>Address agents connect to</summary><code class="mcp-url-chip">${esc(mcpHint)}</code></details>
        </article>

        <article class="card card-wide" id="set-plan">
          <header class="card-head"><h2>Plan &amp; license</h2></header>
          ${recipeBlockHtml()}
          ${shopBuyCardHtml()}
        </article>
      </div>
    </section>`;
}

function setupWizardHtml(ctx) {
  const step = Math.min(4, Math.max(1, state.setupStep || 1));
  const titles = {
    1: { h: "Which apps?", p: "Pick every agent that should read and write local memory. You can change this later." },
    2: { h: "Which git repos?", p: "Select folders to track. Chats in those folders will use this machine's memory." },
    3: { h: "Named workspaces?", p: "Optional. Use these when there is no git checkout — Luna, a GUI host, or a personal space." },
    4: { h: "Connect a host", p: "Keep this UI running. Paste the recipe into any MCP client. Then open Memory to see what's stored." },
  };
  const copy = titles[step];
  const body =
    step === 1
      ? `${clientsBlockHtml()}${autostartBlockHtml()}`
      : step === 2
        ? gitScanBlockHtml(ctx)
        : step === 3
          ? workspaceBlockHtml(ctx)
          : `${recipeBlockHtml()}${connectExtrasHtml(ctx)}`;
  const back = step > 1 ? `<button class="btn secondary" id="setupBack" type="button">Back</button>` : "";
  const next =
    step === 4
      ? `<button class="btn" id="openBrain" type="button">Open memory</button>`
      : `<button class="btn${step === 1 ? "" : " secondary"}" id="setupNext" type="button">${step === 1 ? "Continue" : "Skip for now"}</button>`;
  return `
    <section class="hero">
      <div class="hero-inner setup-wide">
        <h1>Setup</h1>
        <p>Four short steps. Memory stays in ~/.amem and never leaves localhost.</p>
        ${setupStepperHtml(step)}
        <div class="setup-panel">
          <h2>${esc(copy.h)}</h2>
          <p class="note setup-lead">${esc(copy.p)}</p>
          ${body}
        </div>
        <div class="actions setup-nav">
          ${back}
          ${next}
          ${setupIsComplete() ? `<button class="btn secondary" id="setupFinish" type="button">Done</button>` : ""}
        </div>
      </div>
    </section>`;
}

function renderSetup() {
  // #main is about to be replaced; keep the vault panel out of it.
  mountVaultIn(null);
  const ctx = setupContext();
  const main = $("#main");
  setMainMode("page");
  renderPageInsight();
  const showDone = setupIsComplete() && !state.setupEdit;
  main.innerHTML = showDone ? setupDoneHtml(ctx) : setupWizardHtml(ctx);
  bindSetupEvents(main, ctx);
  $("#runWizardBtn")?.addEventListener("click", () => window.amemSetupWizard?.open());
  window.amemDesktopUi?.mountCard($("#settingsDesktopSlot"));
  if (showDone) {
    mountVaultIn($("#settingsVaultSlot"));
    paintConnections();
    const nav = $("#settingsSubnav");
    nav?.querySelectorAll("a[data-section]").forEach((a) => {
      a.addEventListener("click", (e) => {
        e.preventDefault();
        openSettingsSection(a.dataset.section);
      });
    });
    // Kept until Settings is left: Settings may draw twice while it loads.
    if (!state.settingsSection && initialUrl.get("section") && !state.usedUrlSection) {
      state.settingsSection = initialUrl.get("section");
      state.usedUrlSection = true;
    }
    const wanted = state.settingsSection;
    if (wanted) openSettingsSection(wanted, false);
  }
}

/** The Lock & backup panel lives in Settings; this moves it in (and back out on leave). */
function mountVaultIn(slot) {
  const panel = $("#vaultPanel");
  if (!panel) return;
  const encCard = $("#vaultLockTitle")?.closest(".vault-card");
  if (slot) {
    slot.appendChild(panel);
    panel.classList.remove("hidden");
    panel.classList.add("in-settings");
    // Settings shows Encryption as its own section.
    const encSlot = $("#settingsEncryptionSlot");
    if (encSlot && encCard) encSlot.appendChild(encCard);
  } else if (panel.classList.contains("in-settings")) {
    // Put Encryption back first: #main is about to be replaced and would take it along.
    const grid = panel.querySelector(".vault-grid");
    const restore = $("#vaultRestoreTitle")?.closest(".vault-card");
    if (grid && encCard && encCard.parentElement !== grid) grid.insertBefore(encCard, restore || null);
    panel.classList.remove("in-settings");
    panel.classList.add("hidden");
    document.querySelector(".app-main")?.insertBefore(panel, $("#embedIndexBanner"));
  }
  paintVault();
}

async function paintConnections() {
  const list = $("#connectionsList");
  const badge = $("#connectionsBadge");
  const advice = $("#connectionsAdvice");
  if (!list) return;
  try {
    const data = await apiUnscoped("/api/installs");
    const newest = data.current?.version || "";
    const hosts = data.hosts || [];
    list.innerHTML = hosts.length
      ? hosts
          .map((h) => {
            const v = h.install?.version || "?";
            const fromCheckout = /\/GitHub|\/src\//.test(h.install?.root || "") && !/node_modules/.test(h.install?.root || "");
            const ok = h.install && v === newest && !fromCheckout;
            return `<li class="conn ${ok ? "ok" : "warn"}">
              <span class="dot" aria-hidden="true"></span>
              <span class="conn-name">${esc(h.host.replace(/^Claude Code (\w+) hook$/, "Claude Code ($1)"))}</span>
              <span class="conn-ver">${h.install ? `amem ${esc(v)}` : "not found"}${fromCheckout ? " · from a git checkout" : ""}</span>
            </li>`;
          })
          .join("")
      : `<li class="note">No apps are set up to use amem yet. Run <code>amem install</code> for your editor.</li>`;
    const issues = data.issues || [];
    if (badge) {
      badge.textContent = issues.length ? `${issues.length} to fix` : "All up to date";
      badge.className = `pill ${issues.length ? "warn" : "ok"}`;
    }
    const dup = issues.some((i) => /More than one amem install/.test(i));
    if (advice) {
      advice.innerHTML = issues.length
        ? `<ul class="advice">${issues.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>${
            dup
              ? `<div class="card-actions"><button class="btn small" type="button" id="fixInstallsBtn">Keep one install</button><span class="note">Points every app at one install and removes the others. amem also does this on its own when the dashboard restarts.</span></div>`
              : ""
          }`
        : "";
      $("#fixInstallsBtn")?.addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = "Fixing…";
        try {
          const r = await apiUnscoped("/api/installs/fix", { method: "POST", body: "{}" });
          notify(r.errors?.length ? `Partly fixed: ${r.errors.join("; ")}` : `Kept ${r.keep?.root || "one install"}; removed ${r.removed?.length || 0}.`, r.errors?.length ? "error" : undefined);
        } catch (err) {
          notify(err.message || err);
        }
        paintConnections();
      });
    }
  } catch (e) {
    list.innerHTML = `<li class="note">Could not check: ${esc(e.message || e)}</li>`;
  }
}

/** Scroll Settings to a sub-section and mark it in the sub-nav. */
function openSettingsSection(id, smooth = true) {
  const target = $(`#set-${id}`);
  if (!target) return;
  target.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
  $("#settingsSubnav")?.querySelectorAll("a[data-section]").forEach((a) => {
    a.classList.toggle("active", a.dataset.section === id);
    if (a.dataset.section === id) a.setAttribute("aria-current", "true");
    else a.removeAttribute("aria-current");
  });
}

function goSetupStep(step) {
  state.setupStep = Math.min(4, Math.max(1, step));
  renderSetup();
}

function bindSetupEvents(main, ctx) {
  const { workspaces, focused } = ctx;
  main.querySelectorAll("[data-setup-step]").forEach((el) => {
    el.addEventListener("click", () => {
      const next = Number(el.dataset.setupStep);
      if (!Number.isFinite(next)) return;
      if (next > (state.setupStep || 1) && !setupIsComplete()) return;
      goSetupStep(next);
    });
  });
  $("#setupNext")?.addEventListener("click", () => {
    if (state.setupStep === 1) persistPlatforms();
    goSetupStep((state.setupStep || 1) + 1);
  });
  $("#setupBack")?.addEventListener("click", () => goSetupStep((state.setupStep || 1) - 1));
  $("#editSetup")?.addEventListener("click", () => {
    state.setupEdit = true;
    state.setupStep = 1;
    renderSetup();
  });
  $("#setupFinish")?.addEventListener("click", () => {
    state.setupEdit = false;
    renderSetup();
  });
  $("#toggleClients")?.addEventListener("click", () => {
    state.showAllClients = !state.showAllClients;
    renderSetup();
  });
  main.querySelectorAll("[data-platform]").forEach((el) => {
    el.addEventListener("click", () => {
      const p = el.dataset.platform;
      if (!p) return;
      if (state.selected.has(p)) {
        if (state.selected.size === 1) return;
        state.selected.delete(p);
      } else {
        state.selected.add(p);
      }
      persistPlatforms();
      renderSetup();
    });
  });
  $("#autostart")?.addEventListener("change", async (e) => {
    try {
      const enabled = e.target.checked;
      const result = await apiUnscoped("/api/service", {
        method: "POST",
        body: JSON.stringify({ enabled }),
      });
      state.service = { ...(state.service || {}), ...result };
    } catch (err) {
      notify(err.message);
      e.target.checked = !e.target.checked;
    }
  });
  $("#scanFilter")?.addEventListener("input", (e) => {
    state.scanFilter = e.target.value;
    renderSetup();
    const input = $("#scanFilter");
    if (input) {
      input.focus();
      const len = input.value.length;
      input.setSelectionRange(len, len);
    }
  });
  $("#rescanBtn")?.addEventListener("click", async () => {
    try {
      await loadScan({ force: true });
      renderSetup();
    } catch (err) {
      notify(err.message);
      renderSetup();
    }
  });
  main.querySelectorAll("input[data-path]").forEach((el) => {
    el.addEventListener("change", () => {
      const path = el.dataset.path;
      if (el.checked) state.picked.add(path);
      else state.picked.delete(path);
      const btn = $("#trackBtn");
      if (btn) btn.textContent = `Start tracking selected (${state.picked.size})`;
    });
  });
  $("#trackBtn")?.addEventListener("click", async () => {
    const platforms = [...state.selected];
    if (!platforms.length) return notify("Pick at least one platform");
    const paths = [...state.picked];
    if (!paths.length) return notify("Select at least one git repo");
    const btn = $("#trackBtn");
    btn.disabled = true;
    btn.textContent = "Tracking…";
    try {
      const tracked = await apiUnscoped("/api/track", {
        method: "POST",
        body: JSON.stringify({ paths, platforms }),
      });
      persistPlatforms();
      state.repos = tracked.repos || [];
      if (tracked.tracked?.[0]?.id) {
        state.repoId = tracked.tracked[0].id;
        state.path = tracked.tracked[0].root_path;
      }
      await refreshStatus();
      await loadScan({ force: true });
      notify(`Tracking ${tracked.tracked?.length ?? paths.length} repo(s).`);
      state.setupStep = 3;
      state.setupEdit = true;
      render();
    } catch (err) {
      notify(err.message);
      btn.disabled = false;
      btn.textContent = "Start tracking selected";
    }
  });
  $("#wsBtn")?.addEventListener("click", async () => {
    const name = $("#wsName")?.value?.trim();
    if (!name) return notify("Name a workspace, e.g. luna");
    try {
      const created = await apiUnscoped("/api/workspaces", {
        method: "POST",
        body: JSON.stringify({ name, platform: "app" }),
      });
      state.repos = (await apiUnscoped("/api/repos")).repos || [];
      if (created.repo?.id) {
        state.repoId = created.repo.id;
        state.path = created.repo.root_path;
      }
      await refreshStatus();
      const checks = (created.ready?.checks || []).join("\n");
      const label = created.name || created.workspace;
      const mcpUrl = created.mcp?.url || `http://127.0.0.1:7843/mcp?workspace=${created.workspace}`;
      const slugNote =
        created.workspace && created.workspace !== label ? `\nMCP id stays: ${created.workspace}` : "";
      notify(
        `Workspace "${label}" is ready.${checks ? `\n${checks}` : ""}${slugNote}\n\nMCP URL:\n${mcpUrl}`,
      );
      state.setupStep = 4;
      state.setupEdit = true;
      render();
    } catch (err) {
      notify(err.message);
    }
  });
  $("#applyBootstrap")?.addEventListener("click", async () => {
    try {
      const proposal = JSON.parse($("#proposal").value);
      await api("/api/bootstrap", {
        method: "POST",
        body: JSON.stringify({ proposal }),
      });
      await refreshStatus();
      await refreshGraph();
      notify("Baseline memory applied locally.");
      render();
    } catch (e) {
      notify(e.message);
    }
  });
  $("#openBrain")?.addEventListener("click", () => setTab("memory"));
  $("#seePlans")?.addEventListener("click", () => setTab("welcome"));
  wireLicenseApply("setup", async () => {
    await refreshVault();
    renderSetup();
  });
  wireProOnboard("setup");
  wireItPackCard();
  $("#probeContext")?.addEventListener("click", () => probeSetupContext());
  $("#copyRecipe")?.addEventListener("click", async () => {
    const text = state.recipe?.paste || $("#recipePaste")?.textContent || "";
    try {
      await navigator.clipboard.writeText(text);
      const btn = $("#copyRecipe");
      if (btn) btn.textContent = "Copied";
    } catch {
      notify(text);
    }
  });
  main.querySelectorAll("[data-rename-ws]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = el.dataset.renameWs;
      const repo = workspaces.find((w) => w.id === id);
      if (repo) renameWorkspaceUi(repo);
    });
  });
  main.querySelectorAll("[data-focus-ws]").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.dataset.focusWs;
      if (id && id !== focused?.id) focusRepo({ repoId: id, tab: "settings" });
    });
  });
}

async function probeSetupContext() {
  const msg = $("#probeContextMsg");
  const box = $("#setupVerify");
  if (msg) msg.textContent = "Calling /api/context…";
  try {
    const packet = await api("/api/context", {
      method: "POST",
      body: JSON.stringify({ query: "what should I know about this project" }),
    });
    const n = Array.isArray(packet?.claims) ? packet.claims.length : 0;
    if (n > 0) {
      if (box) box.classList.add("ok");
      if (msg) {
        msg.textContent = `OK — ${n} claim${n === 1 ? "" : "s"} returned. Paste the MCP URL into your host and call amem_context the same way.`;
      }
      noteContextHit();
    } else {
      if (box) box.classList.remove("ok");
      if (msg) {
        msg.textContent =
          "Reachable, but no claims yet. Add a fact in Memory or run bootstrap, then retry.";
      }
    }
  } catch (e) {
    if (box) box.classList.remove("ok");
    if (msg) msg.textContent = e?.message || String(e);
  }
}

function wireItPackCard() {
  $("#genItPack")?.addEventListener("click", async () => {
    const out = $("#itPackOut");
    try {
      const result = await apiUnscoped("/api/it-pack", {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (out) {
        out.classList.remove("hidden");
        out.textContent = `Wrote ${result.files?.length || 0} files → ${result.dir}\n\nChecklist:\n1. Deploy policy.toml as /etc/amem/policy.toml\n2. Attach sbom.json + amem doctor --attest --json\n3. Offboard with mdm-offboard.sh when needed`;
      }
    } catch (e) {
      if (out) {
        out.classList.remove("hidden");
        out.textContent = e?.message || String(e);
      }
    }
  });
  $("#runAttest")?.addEventListener("click", async () => {
    const out = $("#itPackOut");
    try {
      const report = await apiUnscoped("/api/attest");
      if (out) {
        out.classList.remove("hidden");
        const sku = report.sku ? JSON.stringify(report.sku, null, 2) : "(no IT sku — Pro/Free)";
        out.textContent = `license: ${report.license?.tier || "?"}\nissues: ${(report.issues || []).length}\n\nsku:\n${sku}`;
      }
    } catch (e) {
      if (out) {
        out.classList.remove("hidden");
        out.textContent = e?.message || String(e);
      }
    }
  });
}

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function claimAnchors(claim) {
  try {
    const parsed = JSON.parse(claim.code_anchors || "[]");
    return Array.isArray(parsed) ? parsed.filter(Boolean) : [];
  } catch {
    return [];
  }
}

function claimPreview(claim, max = 140) {
  const text = String(claim.text || claim.id || "").replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max).trim()}…`;
}

function isSessionClaim(claim) {
  return claim.kind === "session" || String(claim.id || "").startsWith("claim.session_");
}

function formatWhen(iso) {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  const s = (Date.now() - t) / 1000;
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)}d ago`;
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function eventKindOf(ev) {
  if (ev.kind === "local_hit" || ev.kind === "server_trip") return ev.kind;
  return Number(ev.claims_count) > 0 ? "local_hit" : "server_trip";
}

function eventClaimIds(ev) {
  try {
    const ids = JSON.parse(ev.claim_ids || "[]");
    return Array.isArray(ids) ? ids : [];
  } catch {
    return [];
  }
}

function eventQueryLabel(ev) {
  const q = String(ev.query || "").trim();
  if (!q || q === "(session start)") return "Session start";
  return prettyQuery(q);
}

/** Turn agent plumbing markup into a readable line: `<cross-session-message from-name="X">hi` → "Message from X: hi". */
function prettyQuery(raw) {
  let t = String(raw || "").trim();
  if (/^<~?scheduled-task\b/i.test(t)) return "Scheduled task run";
  if (/^<~?task-notification\b/i.test(t)) return "Background task finished";
  const xs = t.match(/^<~?cross-session-message\b([^>]*)>/i);
  if (xs) {
    const name = xs[1].match(/from-name="([^"]*)"/i)?.[1];
    const body = t.slice(xs[0].length).replace(/<\/?~?[a-z][\w-]*\b[^>]*>/gi, " ").replace(/\s+/g, " ").trim();
    return `Message from ${name || "another session"}${body ? `: ${body}` : ""}`;
  }
  t = t.replace(/<\/?~?[a-z][\w-]*\b[^>]*>/gi, " ").replace(/\s+/g, " ").trim();
  return t || "Session start";
}

function relatedForClaim(claimId) {
  const g = state.graph || {};
  const flows = [];
  const components = [];
  for (const e of g.edges || []) {
    const other =
      e.from_id === claimId ? { id: e.to_id, type: e.to_type } : e.to_id === claimId ? { id: e.from_id, type: e.from_type } : null;
    if (!other) continue;
    if (other.type === "flow") {
      const f = (g.flows || []).find((x) => x.id === other.id);
      if (f && !flows.some((x) => x.id === f.id)) flows.push(f);
    }
    if (other.type === "component") {
      const c = (g.components || []).find((x) => x.id === other.id);
      if (c && !components.some((x) => x.id === c.id)) components.push(c);
    }
  }
  return { flows, components };
}

function visibleClaims() {
  const g = state.graph || {};
  const claims = g.claims || [];
  const hot = new Set(g.recentClaimIds || []);
  const filter = state.brainFilter || "files";
  const q = (state.brainSearch || "").trim().toLowerCase();
  return claims.filter((c) => {
    if (q) {
      const hay = `${c.id} ${c.kind || ""} ${c.text || ""} ${claimAnchors(c).join(" ")} ${memoryLabel(c.repo_id)}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (filter === "durable") return !isSessionClaim(c);
    if (filter === "files") return true;
    if (filter === "chats") return isSessionClaim(c);
    if (filter === "used") return hot.has(c.id);
    if (filter === "pinned") return Number(c.pinned || 0) > 0;
    if (filter === "drafts") return false; // drafts render separately
    return true;
  });
}

// Across all memories the same path exists in several repos, so the group key
// carries the memory. Anything that selects a file must build the key this way.
function fileGroupKey(claim, file) {
  return state.brainAll ? `${memoryLabel(claim.repo_id)} · ${file}` : file;
}

function fileGroups(claims) {
  const groups = new Map();
  for (const c of claims) {
    const anchors = claimAnchors(c);
    const keys = (anchors.length ? anchors : ["(no file yet)"]).map((file) => fileGroupKey(c, file));
    for (const key of keys) {
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    }
  }
  const hot = new Set(state.graph?.recentClaimIds || []);
  return [...groups.entries()]
    .map(([file, items]) => ({
      file,
      items,
      used: items.some((c) => hot.has(c.id)),
    }))
    .sort((a, b) => Number(b.used) - Number(a.used) || b.items.length - a.items.length || a.file.localeCompare(b.file));
}

function setMainMode(mode) {
  const main = $("#main");
  if (!main) return;
  main.classList.toggle("tab-brain", mode === "brain");
  // Search bar and the detail panel belong to Memory; other pages use the full width.
  $("#app")?.classList.toggle("mode-memory", mode === "brain");
  syncShellChrome(mode);
}

function syncShellChrome(mode) {
  const isBrain = mode === "brain";
  $("#topSearchWrap")?.classList.toggle("hidden", !isBrain);
  document.querySelectorAll(".top-mem-only").forEach((el) => {
    el.classList.toggle("hidden", !isBrain);
  });
  if (!isBrain) $("#topMore")?.removeAttribute("open");
  const rules = $("#rulesSyncBtn");
  if (rules) {
    const show = isBrain && state.license?.features?.includes("rules_sync") && !state.brainAll;
    rules.classList.toggle("hidden", !show);
  }
  const search = $("#brainSearch");
  if (search) {
    if (isBrain) search.value = state.brainSearch || "";
    else search.value = "";
  }
  const auto = $("#autoApplyAll");
  if (auto && isBrain) auto.checked = Boolean(state.prefs?.autoApplyAll);
  const sd = $("#showdownToggle");
  if (sd && isBrain) sd.textContent = state.showdownOpen ? "Hide comparison" : "Compare search modes";
}

function renderPageInsight() {
  // The right panel is Memory's detail view; other pages show their own content full width.
  const el = $("#rightPanel");
  if (el) el.innerHTML = "";
}

function renderBrainRight() {
  const el = $("#rightPanel");
  if (!el) return;
  const g = state.graph || emptyGraph(state.brainAll ? "all" : "current");
  const events = g.recentEvents || [];
  const hits = events.filter((e) => eventKindOf(e) === "local_hit").length;
  const files = new Set((g.claims || []).flatMap(claimAnchors)).size;
  const drafts = (g.drafts || []).filter((d) => d.status === "pending");
  const pendingTotal = Number(g.pendingDraftTotal ?? drafts.length);
  const pinned = (g.claims || []).filter((c) => Number(c.pinned || 0) > 0).length;
  const drawerOpen = Boolean(state.selectedNode);
  el.innerHTML = `
    <h2>What amem knows</h2>
    <div class="fact-kpis">
      <div class="fact-kpi"><b>${g.claims?.length ?? 0}</b><span>Facts</span></div>
      <div class="fact-kpi"><b>${pendingTotal}</b><span>Waiting</span></div>
      <div class="fact-kpi"><b>${pinned}</b><span>Pinned</span></div>
      <div class="fact-kpi"><b>${hits}</b><span>Hits</span></div>
    </div>
    <p class="note brain-guide"><b>Pin:</b> Memory → <b>Files</b> → click <em>☆ Pin</em> on a fact row (or in this panel after clicking a file). Pinned facts rank higher.</p>
    ${state.brainError ? `<p class="note">${esc(brainErrorNote())}</p>` : ""}
    <div class="right-section">
      <aside class="brain-feed" id="brainFeed"></aside>
    </div>
    <div class="right-section">
      <aside class="drawer ${drawerOpen ? "" : ""}" id="drawer"></aside>
    </div>`;
}

function brainErrorNote() {
  const m = String(state.brainError || "");
  if (!m) return "";
  if (/unknown route|outdated/i.test(m)) {
    return "This amem UI process is outdated. Stop the process on port 7843 and run amem ui again.";
  }
  if (/not initialized/i.test(m)) {
    return "All-memory needs a current amem ui. Track a repo in Setup, or restart the UI on port 7843.";
  }
  return m;
}

function showdownColumnHtml(title, claims) {
  if (!claims?.length) {
    return `<div class="showdown-col"><h3>${esc(title)}</h3><p class="note">No ranked hits.</p></div>`;
  }
  return `<div class="showdown-col">
    <h3>${esc(title)}</h3>
    <ol class="showdown-list">
      ${claims
        .map(
          (c) =>
            `<li><strong>${esc(c.id)}</strong> <span class="note">${esc(String(c.score))}</span>
            <div>${esc((c.text || "").slice(0, 160))}${(c.text || "").length > 160 ? "…" : ""}</div>
            ${c.reasons?.length ? `<div class="note">Why: ${esc(c.reasons.slice(0, 3).join(", "))}</div>` : ""}
            </li>`,
        )
        .join("")}
    </ol>
  </div>`;
}

function paintShowdownResult(data) {
  const el = $("#showdownResult");
  if (!el) return;
  if (!data) {
    el.innerHTML = "";
    return;
  }
  const proOnly = data.proOnlyIds?.length || 0;
  el.innerHTML = `
    <div class="showdown-result-bar">
      <p class="note">Semantic (n-gram) unique hits in top results: <b>${proOnly}</b></p>
      <button class="btn secondary small" type="button" id="showdownClear">Clear</button>
    </div>
    <div class="showdown-grid">
      ${showdownColumnHtml("Hash (128-dim)", data.free)}
      ${showdownColumnHtml("Pro n-gram (256-dim)", data.pro)}
    </div>`;
  $("#showdownClear")?.addEventListener("click", () => clearRetrievalShowdown());
}

function clearRetrievalShowdown() {
  state.showdown = null;
  state.showdownQuery = "";
  const input = $("#showdownQuery");
  if (input) input.value = "";
  paintShowdownResult(null);
}

async function runRetrievalShowdown() {
  const input = $("#showdownQuery");
  const q = String(input?.value || state.showdownQuery || "").trim();
  state.showdownQuery = q;
  const el = $("#showdownResult");
  if (!q) {
    clearRetrievalShowdown();
    return;
  }
  if (el) el.innerHTML = `<p class="note">Running…</p>`;
  try {
    const data = await api("/api/retrieval/showdown", {
      method: "POST",
      body: JSON.stringify({ query: q, limit: 6 }),
    });
    state.showdown = data;
    paintShowdownResult(data);
  } catch (e) {
    if (el) el.innerHTML = `<p class="note">${esc(e?.message || String(e))}</p>`;
  }
}

function maybeNudgeShowdown() {
  if (isPaidLicense() || state.showdownOpen) return;
  try {
    if (sessionStorage.getItem("amem.showdown.nudged") === "1") return;
    const hits = Number(sessionStorage.getItem("amem.context.hits") || "0");
    if (hits < 3) return;
    sessionStorage.setItem("amem.showdown.nudged", "1");
    state.showdownOpen = true;
  } catch {
    /* ignore */
  }
}

function noteContextHit() {
  try {
    const n = Number(sessionStorage.getItem("amem.context.hits") || "0") + 1;
    sessionStorage.setItem("amem.context.hits", String(n));
    if (n === 3 || n === 10) maybeNudgeShowdown();
  } catch {
    /* ignore */
  }
}

function paintEmbedIndexBanner() {
  const el = $("#embedIndexBanner");
  if (!el) return;
  const health = state.embed?.index;
  const stale = Number(health?.stale || 0);
  if (!health || stale <= 0) {
    el.classList.add("hidden");
    el.innerHTML = "";
    return;
  }
  const from = (health.strandedBy || [])
    .map((s) => `${s.backend}/${s.dim}`)
    .join(", ");
  el.classList.remove("hidden");
  el.innerHTML = `
    <div class="embed-index-banner-inner">
      <div>
        <strong>Embeddings need a reindex</strong>
        <p class="note" style="margin:0.25rem 0 0">${stale} of ${health.total} facts are indexed as ${esc(from || "another backend")} but active retrieval is <b>${esc(health.active)}/${health.dim}</b>. Semantic search skips them until you reindex.</p>
      </div>
      <div class="embed-index-banner-actions">
        <button class="btn small" type="button" id="embedIndexReindex">Reindex now</button>
      </div>
    </div>`;
  $("#embedIndexReindex")?.addEventListener("click", async () => {
    const btn = $("#embedIndexReindex");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Reindexing…";
    }
    try {
      await apiUnscoped("/api/embed/reindex", { method: "POST", body: "{}" });
      state.embed = await apiUnscoped("/api/embed");
      paintEmbedIndexBanner();
    } catch (e) {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Reindex now";
      }
      el.querySelector(".note") &&
        (el.querySelector(".note").textContent = e?.message || String(e));
    }
  });
}

function renderBrain() {
  const main = $("#main");
  state.graphTick += 1;
  setMainMode("brain");
  const drafts = (state.graph?.drafts || []).filter((d) => d.status === "pending");
  const pendingTotal = Number(state.graph?.pendingDraftTotal ?? drafts.length);
  const totalClaims = (state.graph?.claims || []).length;
  const showdownOpen = Boolean(state.showdownOpen);
  const dupeGroups = exactDuplicateGroups(state.graph?.claims || []).length;
  const filterHelp = {
    files: "Everything your agents can be told, grouped by project. Click a fact to edit, pin, retire or delete it.",
    drafts: "Notes captured from chats, waiting for you. Keep the good ones, dismiss the rest.",
    chats: "Takeaways saved from chats.",
    used: "Facts an agent was actually given recently.",
    pinned: "Pinned facts are shown to agents first. Pin the ones that matter most.",
    review: "Duplicate facts (grouped, with a count) and facts nobody has used in a while. Merge or retire them here.",
  }[state.brainFilter] || "";

  main.innerHTML = `
    <div class="brain-v2">
      <div class="brain-chrome">
        <div class="brain-filters" id="brainFilters" role="tablist" aria-label="Memory views">
          <button type="button" data-filter="files" class="${state.brainFilter === "files" ? "active" : ""}" title="Every stored fact">All facts${totalClaims ? ` <span class="count">${totalClaims}</span>` : ""}</button>
          <button type="button" data-filter="drafts" class="${state.brainFilter === "drafts" ? "active" : ""}" title="Captured notes waiting for you">To review${pendingTotal ? ` <span class="count warn">${pendingTotal}</span>` : ""}</button>
          <button type="button" data-filter="chats" class="${state.brainFilter === "chats" ? "active" : ""}" title="Takeaways saved from chats">From chats</button>
          <button type="button" data-filter="used" class="${state.brainFilter === "used" ? "active" : ""}" title="Facts agents were given recently">Recently used</button>
          <button type="button" data-filter="pinned" class="${state.brainFilter === "pinned" ? "active" : ""}" title="Facts shown to agents first">Pinned</button>
          <button type="button" data-filter="review" class="${state.brainFilter === "review" ? "active" : ""}" title="Unused facts and duplicates">Tidy up${dupeGroups ? ` <span class="count warn" title="${dupeGroups} groups of duplicate facts">${dupeGroups}</span>` : ""}</button>
        </div>
        ${vizToggleHtml()}
      </div>
      <p class="brain-filter-help">${esc(filterHelp)}</p>
      <div class="showdown-panel ${showdownOpen ? "open" : "closed"}" id="showdownPanel">
        <div class="showdown-run">
          <input id="showdownQuery" type="search" placeholder="Same query · free hash vs Pro n-gram…" value="${esc(state.showdownQuery || "")}" />
          <button class="btn secondary small" type="button" id="showdownBtn">Run</button>
          <button class="btn secondary small ${state.showdown ? "" : "hidden"}" type="button" id="showdownClearTop">Clear</button>
        </div>
        <div id="showdownResult" class="showdown-result"></div>
      </div>
      <div class="brain-body">
        <section class="brain-map" id="brainMap"></section>
      </div>
    </div>`;

  renderBrainRight();

  $("#showdownBtn")?.addEventListener("click", () => runRetrievalShowdown());
  $("#showdownClearTop")?.addEventListener("click", () => clearRetrievalShowdown());
  $("#showdownQuery")?.addEventListener("input", (e) => {
    if (!String(e.target.value || "").trim() && state.showdown) clearRetrievalShowdown();
  });
  $("#showdownQuery")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") runRetrievalShowdown();
    if (e.key === "Escape") clearRetrievalShowdown();
  });
  if (state.showdown) paintShowdownResult(state.showdown);
  $("#brainFilters")?.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.brainFilter = btn.dataset.filter;
      state.selectedNode = null;
      state.selectedFile = null;
      if (state.brainFilter !== "drafts") state.draftSelected = {};
      renderBrain();
    });
  });
  bindVizToggle(main);
  try {
    paintBrain();
  } catch (e) {
    const map = $("#brainMap");
    if (map) map.innerHTML = `<p class="note">${esc(e.message || e)}</p>`;
  }
}
function paintBrain() {
  renderBrainFeed();
  renderBrainMap();
  bindCoverageResize();
  if (state.selectedNode) showBrainDetail(state.selectedNode);
  else showBrainOverview();
}

function renderBrainFeed() {
  const el = $("#brainFeed");
  if (!el) return;
  const drafts = (state.graph?.drafts || []).filter((d) => d.status === "pending").slice(0, 12);
  const events = (state.graph?.recentEvents || []).slice(0, 16);
  const draftBlock =
    drafts.length === 0
      ? ""
      : `<h2>Waiting for approval</h2>${drafts
          .map((d) => {
            const active = state.selectedNode?.type === "draft" && state.selectedNode.id === d.id;
            return `<button type="button" class="feed-item draft ${active ? "active" : ""}" data-draft="${esc(d.id)}">
              <div class="feed-top"><span>${esc(d.platform || "agent")} · ${esc(formatWhen(d.created_at))}</span><span class="pill ${d.quality?.label === "high" ? "" : "warn"}">${esc(d.quality?.label || "approve?")}${d.conflicts?.length ? " · conflict" : ""}</span></div>
              <div class="feed-q">${esc(d.title || d.id)}</div>
              <div class="feed-meta">${state.brainAll ? `${esc(memoryLabel(d.repo_id))} · ` : ""}${d.quality ? `Confidence ${d.quality.score}` : "Session capture"} — open Approve tab for bulk actions</div>
            </button>`;
          })
          .join("")}`;

  if (!events.length && !drafts.length) {
    el.innerHTML = `<h2>Recent uses</h2><p class="note" style="margin:0">No <code>amem context</code> hits yet. Ask Cursor something in this repo — local hits show up here. Session-end drafts for approval also land here.</p>`;
    return;
  }
  el.innerHTML = `${draftBlock}<h2>Recent uses</h2>${
    events.length
      ? events
          .map((e) => {
            const kind = eventKindOf(e);
            const ids = eventClaimIds(e);
            const active = state.activeEventId === e.id;
            return `<button type="button" class="feed-item ${kind} ${active ? "active" : ""}" data-event="${esc(e.id)}">
        <div class="feed-top"><span>${esc(e.platform || "agent")} · ${esc(formatWhen(e.created_at))}</span><span class="pill ${kind === "local_hit" ? "ok" : "warn"}">${kind === "local_hit" ? "local hit" : "had to explore"}</span></div>
        <div class="feed-q">${esc(eventQueryLabel(e))}</div>
        <div class="feed-meta">${kind === "local_hit" ? `${ids.length} fact${ids.length === 1 ? "" : "s"} · ~${formatTokens(e.estimated_tokens_saved)} tok` : "amem had nothing useful"}</div>
      </button>`;
          })
          .join("")
      : `<p class="note" style="margin:0">No context hits yet.</p>`
  }`;
  el.querySelectorAll("[data-draft]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const draft = (state.graph.drafts || []).find((x) => x.id === btn.dataset.draft);
      if (!draft) return;
      state.activeEventId = null;
      state.selectedNode = { type: "draft", id: draft.id, detail: draft };
      paintBrain();
    });
  });
  el.querySelectorAll("[data-event]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const ev = (state.graph.recentEvents || []).find((x) => x.id === btn.dataset.event);
      if (!ev) return;
      state.activeEventId = ev.id;
      try {
        state.graph.recentClaimIds = eventClaimIds(ev);
      } catch {
        state.graph.recentClaimIds = [];
      }
      state.selectedNode = { type: "event", id: ev.id, detail: ev };
      const files = [...eventFiles(ev)];
      state.selectedFile = files[0] || null;
      paintBrain();
    });
  });
}

/** "Personal · sphere-e2e-testing" style keys, with path-like workspace names shortened. */
function friendlyGroupLabel(key) {
  return String(key || "")
    .split(" · ")
    .map((part) => prettyRepoName(part))
    .join(" · ");
}

function fileLabel(path) {
  const parts = String(path || "").split(/[/\\]/).filter(Boolean);
  if (parts.length <= 2) return path;
  return parts.slice(-2).join("/");
}

function coverageGroups() {
  return fileGroups(state.graph?.claims || []);
}

function matchingFiles() {
  return new Set(fileGroups(visibleClaims()).map((g) => g.file));
}

function eventFiles(ev) {
  const ids = eventClaimIds(ev);
  const files = new Set();
  for (const id of ids) {
    const claim = (state.graph?.claims || []).find((c) => c.id === id);
    if (!claim) continue;
    for (const a of claimAnchors(claim)) files.add(a);
  }
  return files;
}

function layoutTreemap(items, x, y, w, h) {
  if (!items.length) return [];
  if (items.length === 1) return [{ ...items[0], x, y, w, h }];
  const total = items.reduce((s, i) => s + i.weight, 0) || 1;
  let acc = 0;
  let split = 1;
  for (let i = 0; i < items.length; i++) {
    acc += items[i].weight;
    split = i + 1;
    if (acc >= total / 2) break;
  }
  const left = items.slice(0, split);
  const right = items.slice(split);
  if (!right.length) return [{ ...left[0], x, y, w, h }];
  const leftW = left.reduce((s, i) => s + i.weight, 0);
  const frac = Math.min(0.85, Math.max(0.15, leftW / total));
  if (w >= h) {
    const lw = w * frac;
    return [...layoutTreemap(left, x, y, lw, h), ...layoutTreemap(right, x + lw, y, w - lw, h)];
  }
  const lh = h * frac;
  return [...layoutTreemap(left, x, y, w, lh), ...layoutTreemap(right, x, y + lh, w, h - lh)];
}

let coverageRo = null;
function bindCoverageResize() {
  const host = $("#coverageHost");
  if (coverageRo) {
    coverageRo.disconnect();
    coverageRo = null;
  }
  if (!host || typeof ResizeObserver === "undefined") return;
  coverageRo = new ResizeObserver(() => renderCoverageMap());
  coverageRo.observe(host);
}

function renderCoverageMap() {
  const host = $("#coverageHost");
  if (!host) return;
  const legendH = 28;
  const pad = 2;
  // Clamp: an unbounded host makes the treemap taller than the viewport, so only
  // the single largest tile is ever on screen.
  const w = Math.min(2400, Math.max(160, Math.floor(host.clientWidth)));
  const h = Math.min(1400, Math.max(140, Math.floor(host.clientHeight - legendH)));
  const groups = coverageGroups();
  const matching = matchingFiles();
  const hot = new Set(state.graph?.recentClaimIds || []);
  const selectedFile = state.selectedFile;
  const eventHotFiles =
    state.selectedNode?.type === "event" ? eventFiles(state.selectedNode.detail) : new Set();

  if (!groups.length) {
    host.innerHTML = `
      <div class="coverage-legend">No files in memory yet — bootstrap on Setup or keep working in this repo.</div>
      <svg class="coverage-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="Empty coverage map">
        <rect x="8" y="8" width="${w - 16}" height="${h - 16}" rx="10" fill="none" stroke="rgba(232,238,242,0.14)" stroke-dasharray="6 6"/>
        <text x="${w / 2}" y="${h / 2}" text-anchor="middle" fill="#8fa3b0" font-size="13">amem has no file coverage here</text>
      </svg>`;
    return;
  }

  const items = groups.map((g) => ({
    file: g.file,
    weight: Math.max(1, g.items.length),
    count: g.items.length,
    used: g.used,
    session: g.items.every(isSessionClaim),
  }));
  const gap = 3;
  const rects = layoutTreemap(items, pad, pad, w - pad * 2, h - pad * 2).map((r) => ({
    ...r,
    x: r.x + gap / 2,
    y: r.y + gap / 2,
    w: Math.max(2, r.w - gap),
    h: Math.max(2, r.h - gap),
  }));

  const tiles = rects
    .map((r, i) => {
      const match = matching.has(r.file);
      const selected = selectedFile === r.file;
      const fromEvent = eventHotFiles.has(r.file);
      const classes = [
        "cov-tile",
        r.used || fromEvent ? "used" : "",
        r.session ? "session" : "",
        match ? "" : "dim",
        selected ? "selected" : "",
      ]
        .filter(Boolean)
        .join(" ");
      const showLabel = r.w > 72 && r.h > 32;
      const showCount = r.w > 72 && r.h > 48;
      const label = fileLabel(r.file);
      const clipId = `cov-clip-${i}`;
      return `<g class="${classes}" data-file="${esc(r.file)}" role="button" tabindex="0">
        <title>${esc(r.file)} · ${r.count} fact${r.count === 1 ? "" : "s"}${r.used ? " · used recently" : ""}</title>
        <clipPath id="${clipId}"><rect x="${r.x.toFixed(1)}" y="${r.y.toFixed(1)}" width="${r.w.toFixed(1)}" height="${r.h.toFixed(1)}" rx="7"/></clipPath>
        <rect x="${r.x.toFixed(1)}" y="${r.y.toFixed(1)}" width="${r.w.toFixed(1)}" height="${r.h.toFixed(1)}" rx="7"/>
        <g clip-path="url(#${clipId})">
        ${
          showLabel
            ? `<text class="cov-name" x="${(r.x + 8).toFixed(1)}" y="${(r.y + 18).toFixed(1)}">${esc(label)}</text>`
            : ""
        }
        ${
          showCount
            ? `<text class="cov-count" x="${(r.x + 8).toFixed(1)}" y="${(r.y + 34).toFixed(1)}">${r.count} fact${r.count === 1 ? "" : "s"}</text>`
            : ""
        }
        </g>
      </g>`;
    })
    .join("");

  host.innerHTML = `
    <div class="coverage-legend">
      <span class="swatch used"></span> used recently
      <span class="swatch file"></span> known file
      <span class="swatch dim"></span> hidden by this tab
      <span class="legend-note">tile size = facts</span>
    </div>
    <svg class="coverage-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="File coverage map">${tiles}</svg>`;

  host.querySelectorAll("[data-file]").forEach((node) => {
    const pick = () => {
      const file = node.getAttribute("data-file");
      const group = coverageGroups().find((g) => g.file === file);
      if (!group) return;
      state.selectedFile = file;
      state.selectedNode = { type: "file", id: file, detail: group };
      paintBrain();
    };
    node.addEventListener("click", pick);
    node.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        pick();
      }
    });
  });
}

function renderBrainMap() {
  const el = $("#brainMap");
  if (!el) return;

  if (state.brainFilter === "review" || state.brainFilter === "drafts") {
    stopAllViz();
  }

  if (state.brainFilter === "review") {
    el.innerHTML = `<div class="brain-empty">Loading cleanup inbox…</div>`;
    // Unused-fact and near-duplicate checks are per memory; exact duplicates are found
    // across whatever is loaded, so All memory still gets them.
    api("/api/hygiene")
      .catch((err) => ({ stale: [], duplicates: [], scopeNote: err.message }))
      .then((h) => {
        const stale = h.stale || [];
        const dups = h.duplicates || [];
        const claimsById = new Map((state.graph?.claims || []).map((c) => [c.id, c]));
        const exact = exactDuplicateGroups(state.graph?.claims || []);
        const near = clusterDuplicatePairs(dups);
        const factText = (id, max = 180) => esc(cleanLine(claimsById.get(id)?.text || id, max));
        if (!stale.length && !dups.length && !exact.length) {
          el.innerHTML = `<div class="brain-empty">Nothing to clean up. Unused facts (90 days) and near-duplicates show up here.${
            h.schedule?.installed ? " Weekly hygiene is scheduled." : ""
          }</div>`;
          return;
        }
        el.innerHTML = `
          <div class="draft-toolbar">
            <button class="btn small" type="button" id="acceptSafe">Accept safe cleanups</button>
            <button class="btn secondary small" type="button" id="decayStale">Decay ${stale.length} unused</button>
            ${
              h.schedule?.installed
                ? `<button class="btn secondary small" type="button" id="hygieneUnsched">Unschedule weekly</button>`
                : `<button class="btn secondary small" type="button" id="hygieneSched">Schedule weekly</button>`
            }
          </div>
          ${
            exact.length
              ? `<h2>Duplicates <span class="count">${exact.length}</span></h2><p class="note">The same fact saved more than once. Merging keeps the newest (or pinned) copy and retires the rest.</p>${exact
                  .slice(0, 30)
                  .map(
                    (g, i) => `<div class="draft-card dupe-card">
                      <div class="dupe-head"><span class="dupe-count" title="${g.count} copies">×${g.count}</span><strong>${esc(cleanLine(g.keep.text, 180))}</strong></div>
                      <span class="meta">${state.brainAll ? `${esc(memoryLabel(g.keep.repo_id))} · ` : ""}kept: <code>${esc(g.keep.id)}</code> · ${g.drop.length} extra cop${g.drop.length === 1 ? "y" : "ies"}</span>
                      <div class="drawer-actions"><button class="btn secondary small" type="button" data-merge-exact="${i}">Merge ${g.count} into one</button></div>
                    </div>`,
                  )
                  .join("")}`
              : ""
          }
          ${
            near.length
              ? `<h2>Near-duplicates <span class="count">${near.length}</span></h2>${near
                  .map(
                    (c, i) => `<div class="draft-card dupe-card">
                      <div class="dupe-head"><span class="dupe-count" title="${c.count} similar facts">×${c.count}</span><strong>${factText(c.keepId)}</strong></div>
                      <details class="dupe-more"><summary>${c.dropIds.length} similar · up to ${Math.round((c.similarity || 0) * 100)}% alike</summary><ul>${c.dropIds
                        .map((id) => `<li>${factText(id, 160)} <code>${esc(id)}</code></li>`)
                        .join("")}</ul></details>
                      <div class="drawer-actions"><button class="btn secondary small" type="button" data-merge-near="${i}">Merge into the first</button></div>
                    </div>`,
                  )
                  .join("")}`
              : ""
          }
          ${
            stale.length
              ? `<h2>Unused ${stale.length}</h2>${stale
                  .slice(0, 24)
                  .map((c) => `<div class="draft-card"><strong>${esc(c.id)}</strong><span class="meta">${esc((c.text || "").slice(0, 160))}</span></div>`)
                  .join("")}`
              : ""
          }`;
        $("#acceptSafe")?.addEventListener("click", async () => {
          try {
            const result = await api("/api/hygiene/accept-safe", { method: "POST", body: "{}" });
            await refreshGraph();
            renderBrain();
            notify(
              `Decayed ${result.decayed?.length || 0}; merged ${result.merged?.length || 0}.`,
            );
          } catch (err) {
            notify(err.message);
          }
        });
        $("#decayStale")?.addEventListener("click", async () => {
          try {
            const result = await api("/api/hygiene/decay", { method: "POST", body: "{}" });
            await refreshGraph();
            renderBrain();
            notify(`Decayed ${result.decayed?.length || 0} facts.`);
          } catch (err) {
            notify(err.message);
          }
        });
        $("#hygieneSched")?.addEventListener("click", async () => {
          try {
            await apiUnscoped("/api/hygiene/schedule", {
              method: "POST",
              body: JSON.stringify({ hour: 4 }),
            });
            renderBrain();
          } catch (err) {
            notify(err.message);
          }
        });
        $("#hygieneUnsched")?.addEventListener("click", async () => {
          try {
            await apiUnscoped("/api/hygiene/unschedule", { method: "POST", body: "{}" });
            renderBrain();
          } catch (err) {
            notify(err.message);
          }
        });
        const mergeAll = async (btn, keepId, dropIds, repoId) => {
          btn.disabled = true;
          btn.textContent = "Merging…";
          let merged = 0;
          for (const dropId of dropIds) {
            try {
              await api("/api/hygiene/merge", { method: "POST", repoId, body: JSON.stringify({ keepId, dropId }) });
              merged += 1;
            } catch (err) {
              notify(err.message);
              break;
            }
          }
          await refreshGraph();
          renderBrain();
          if (merged) notify(`Merged ${merged} duplicate${merged === 1 ? "" : "s"}.`);
        };
        el.querySelectorAll("[data-merge-exact]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const g = exact[Number(btn.dataset.mergeExact)];
            if (g) mergeAll(btn, g.keep.id, g.drop.map((c) => c.id), g.keep.repo_id || undefined);
          });
        });
        el.querySelectorAll("[data-merge-near]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const c = near[Number(btn.dataset.mergeNear)];
            if (c) mergeAll(btn, c.keepId, c.dropIds, claimsById.get(c.keepId)?.repo_id || undefined);
          });
        });
        el.querySelectorAll("[data-merge-keep]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            try {
              await api("/api/hygiene/merge", {
                method: "POST",
                body: JSON.stringify({ keepId: btn.dataset.mergeKeep, dropId: btn.dataset.mergeDrop }),
              });
              await refreshGraph();
              renderBrain();
            } catch (err) {
              notify(err.message);
            }
          });
        });
      })
      .catch((err) => {
        el.innerHTML = `<div class="brain-empty">${esc(err.message)}</div>`;
      });
    return;
  }

  if (state.brainFilter === "drafts") {
    const drafts = (state.graph?.drafts || []).filter((d) => d.status === "pending");
    const pendingTotal = Number(state.graph?.pendingDraftTotal ?? drafts.length);
    const selectedId = state.selectedNode?.type === "draft" ? state.selectedNode.id : null;
    const selectedIds = Object.keys(state.draftSelected || {}).filter((id) => state.draftSelected[id]);
    const counts = { high: 0, medium: 0, low: 0, reject: 0 };
    for (const d of drafts) {
      const label = d.quality?.label || "medium";
      if (counts[label] != null) counts[label] += 1;
    }
    const highN = counts.high;
    const junkN = counts.low + counts.reject;

    if (drafts.length === 0) {
      el.innerHTML = `<div class="brain-empty">
        <strong>Nothing waiting</strong>
        <p>When a Cursor session ends, amem queues a short capture here. Approve to store it as a fact, or dismiss.</p>
        <p class="note">Tip: turn on <b>Save new captures automatically</b> under <b>More</b> in the top bar if you trust most captures.</p>
      </div>`;
      return;
    }

    el.innerHTML = `
      <div class="draft-inbox">
        <div class="draft-inbox-head">
          <div>
            <h2>Approve captures <span>${pendingTotal} waiting${pendingTotal > drafts.length ? ` · showing ${drafts.length}` : ""}</span></h2>
            <p class="note">These are proposed facts from sessions — not stored until you approve. Use bulk actions so you don’t open 400 one-by-one.</p>
          </div>
          <div class="draft-quality-pills">
            <span class="pill ok">${highN} high</span>
            <span class="pill">${counts.medium} medium</span>
            <span class="pill warn">${junkN} low/junk</span>
          </div>
        </div>
        <div class="draft-toolbar">
          <button class="btn small" type="button" id="approveHigh" ${highN ? "" : "disabled"}>Approve all high (${highN})</button>
          <button class="btn secondary small" type="button" id="dismissJunk" ${junkN ? "" : "disabled"}>Dismiss junk (${junkN})</button>
          <button class="btn secondary small" type="button" id="dismissAllDrafts">Dismiss all ${pendingTotal}</button>
          <span class="draft-sel-meta">${selectedIds.length ? `${selectedIds.length} selected` : "or select rows"}</span>
          <button class="btn secondary small" type="button" id="applySelected" ${selectedIds.length ? "" : "disabled"}>Approve selected</button>
          <button class="btn secondary small" type="button" id="dismissSelected" ${selectedIds.length ? "" : "disabled"}>Dismiss selected</button>
          <button class="btn secondary small" type="button" id="selectAllDrafts">Select all shown</button>
          <button class="btn secondary small" type="button" id="clearDraftSel" ${selectedIds.length ? "" : "disabled"}>Clear</button>
        </div>
        <div class="draft-grid">${drafts
          .map((d) => {
            const checked = Boolean(state.draftSelected?.[d.id]);
            const q = d.quality?.label || "unscored";
            return `<div class="draft-card ${selectedId === d.id ? "selected" : ""}" data-draft-map="${esc(d.id)}">
              <label class="draft-check" title="Select for bulk">
                <input type="checkbox" data-draft-check="${esc(d.id)}" ${checked ? "checked" : ""} />
              </label>
              <button type="button" class="draft-card-main" data-draft-open="${esc(d.id)}">
                <strong>${esc(d.title || d.id)}</strong>
                <span class="meta">${esc(d.platform || "agent")} · ${esc(formatWhen(d.created_at))} · <em class="q-${esc(q)}">${esc(q)}${d.quality ? ` ${d.quality.score}` : ""}</em>${d.conflicts?.length ? " · conflict" : ""}</span>
              </button>
            </div>`;
          })
          .join("")}</div>
      </div>`;

    const runBulk = async (action, extra = {}) => {
      try {
        const result = await api("/api/drafts/bulk", {
          method: "POST",
          body: JSON.stringify({
            action,
            scope: state.brainAll ? "all" : undefined,
            ...extra,
          }),
        });
        state.draftSelected = {};
        state.selectedNode = null;
        await refreshGraph();
        renderBrain();
        const parts = [];
        if (result.appliedCount) parts.push(`approved ${result.appliedCount}`);
        if (result.dismissedCount) parts.push(`dismissed ${result.dismissedCount}`);
        if (result.skipped?.length) parts.push(`skipped ${result.skipped.length}`);
        if (parts.length) notify(parts.join(" · "));
      } catch (err) {
        notify(err.message);
      }
    };

    $("#approveHigh")?.addEventListener("click", () => runBulk("approve_high"));
    $("#dismissJunk")?.addEventListener("click", () => runBulk("dismiss_junk"));
    $("#dismissAllDrafts")?.addEventListener("click", async () => {
      if (!(await askConfirm(`Dismiss all ${pendingTotal} waiting captures? This cannot be undone.`, { confirmLabel: "Dismiss all" }))) return;
      runBulk("dismiss_all", { confirm: true });
    });
    $("#applySelected")?.addEventListener("click", () => {
      const ids = Object.keys(state.draftSelected || {}).filter((id) => state.draftSelected[id]);
      if (!ids.length) return;
      runBulk("apply_ids", { ids, resolve: "keep" });
    });
    $("#dismissSelected")?.addEventListener("click", () => {
      const ids = Object.keys(state.draftSelected || {}).filter((id) => state.draftSelected[id]);
      if (!ids.length) return;
      runBulk("dismiss_ids", { ids });
    });
    $("#selectAllDrafts")?.addEventListener("click", () => {
      state.draftSelected = Object.fromEntries(drafts.map((d) => [d.id, true]));
      renderBrain();
    });
    $("#clearDraftSel")?.addEventListener("click", () => {
      state.draftSelected = {};
      renderBrain();
    });
    el.querySelectorAll("[data-draft-check]").forEach((box) => {
      box.addEventListener("click", (e) => e.stopPropagation());
      box.addEventListener("change", () => {
        const id = box.dataset.draftCheck;
        state.draftSelected = { ...(state.draftSelected || {}), [id]: box.checked };
        renderBrain();
      });
    });
    el.querySelectorAll("[data-draft-open]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const draft = (state.graph.drafts || []).find((x) => x.id === btn.dataset.draftOpen);
        if (!draft) return;
        state.selectedNode = { type: "draft", id: draft.id, detail: draft };
        paintBrain();
      });
    });
    return;
  }

  const mode = state.memoryViz || "map";
  const drillMemory = mode === "bars" && state.brainAll ? state.barsMemory : null;
  const claims = drillMemory ? visibleClaims().filter((c) => c.repo_id === drillMemory) : visibleClaims();
  const groups = fileGroups(claims);
  const selectedFile = state.selectedFile;
  const shown = selectedFile
    ? coverageGroups().filter((g) => g.file === selectedFile)
    : groups;
  const hot = new Set(state.graph?.recentClaimIds || []);
  const selectedId = state.selectedNode?.type === "claim" ? state.selectedNode.id : null;
  const filterHint =
    state.brainFilter === "used"
      ? "Only facts injected in a recent query."
      : state.brainFilter === "chats"
        ? "Chat takeaways."
        : state.brainFilter === "pinned"
          ? "Pinned facts only."
          : "";

  const list =
    shown.length === 0
      ? `<div class="brain-empty">${
          state.brainFilter === "used"
            ? "Nothing in this repo has been injected yet — the map still shows what is stored."
            : state.brainFilter === "chats"
              ? "No session takeaways yet. Approve a capture or keep chatting."
              : state.brainFilter === "pinned"
                ? "No pinned facts yet. On any fact row, click <b>Pin</b> — pinned facts rank higher and fill this view."
                : state.brainSearch
                  ? "No facts match that filter. Clear the search box to see everything again."
                  : state.selectedFile
                    ? "Nothing in this group. <button type=\"button\" class=\"linkish\" id=\"clearFileFilter\">Show all facts</button>"
                    : "No facts yet. They appear here as your agents save what they learn."
        }</div>`
      : shown
          .map((group) => {
            const usedClass = group.used ? "used" : "";
            return `<article class="file-card ${usedClass}">
        <header>
          <span class="group-name">${esc(friendlyGroupLabel(group.file))}</span>
          <span>${group.items.length} fact${group.items.length === 1 ? "" : "s"}${group.used ? " · used recently" : ""}</span>
        </header>
        <ul>
          ${group.items
            .map((c) => {
              const rel = relatedForClaim(c.id);
              const isPinned = Number(c.pinned || 0) > 0;
              const tags = [
                isPinned ? "pinned" : null,
                c.kind,
                ...rel.flows.map((f) => f.name),
                ...rel.components.map((x) => x.name),
              ]
                .filter(Boolean)
                .slice(0, 4);
              return `<li class="claim-li">
                <button type="button" class="claim-row ${hot.has(c.id) ? "hot" : ""} ${selectedId === c.id ? "selected" : ""}" data-claim="${esc(c.id)}">
                  <span class="claim-text">${esc(claimPreview(c))}</span>
                  <span class="claim-tags">${tags.map((t) => `<em>${esc(t)}</em>`).join("")}</span>
                </button>
                ${rowActionsHtml(c)}
              </li>`;
            })
            .join("")}
        </ul>
      </article>`;
          })
          .join("");

  const scopeLabel = state.brainAll
    ? "All memory"
    : state.status?.repo?.repo_name || "Memory";

  const vizBlock =
    mode === "bars"
      ? `<section class="viz-host bars-host" id="barsHost" aria-label="Memory overview"></section>`
      : mode === "blocks"
        ? `<div class="coverage-host viz-host" id="coverageHost"></div>`
        : "";

  // Files is the plain list; Overview and Blocks put their visual on top of it.
  el.innerHTML =
    mode === "map"
      ? `<div class="brain-facts">
      <div class="pin-howto">
        <strong>Pin a fact</strong>
        <span>Click <em>☆ Pin</em> on any row below — pinned facts rank higher in retrieval and fill the Pinned tab.</span>
      </div>
      <h2>${selectedFile ? esc(fileLabel(selectedFile)) : "Facts"} <span>${esc(filterHint)}</span></h2>
      ${list}
    </div>`
      : `${vizBlock}
    <div class="brain-facts">
      <h2>${selectedFile ? esc(fileLabel(selectedFile)) : "Facts"} <span>${esc(filterHint)}</span></h2>
      ${list}
    </div>`;

  stopAllViz();
  if (mode === "bars") {
    renderMemoryBars(scopeLabel);
  } else if (mode === "blocks") {
    renderCoverageMap();
  }
  bindClaimClicks(el);
  bindPinButtons(el);
  bindRowActions(el);
  el.querySelector("#clearFileFilter")?.addEventListener("click", () => {
    state.selectedFile = null;
    paintBrain();
  });
  bindVizToggle(el);
}

/**
 * Overview: level 1 lists memories (All memory scope), level 2 the files inside one
 * memory. Bars are sized by facts; badges show recent use, pins, stale facts and age.
 * Clicking a memory drills in; clicking a file filters the facts list below.
 */
function renderMemoryBars(scopeLabel) {
  const host = $("#barsHost");
  if (!host) return;
  const sort = state.barsSort === "recent" ? "recent" : "facts";
  const hotIds = state.graph?.recentClaimIds || [];
  const claims = visibleClaims();
  const atMemories = state.brainAll && !state.barsMemory;
  const memLabel = (id) => (isPersonal(listedRepos().find((r) => r.id === id)) ? "Personal" : prettyRepoName(memoryLabel(id)));
  const badges = (r) =>
    [
      r.used ? `<span class="bar-badge used" title="An agent was given one of these facts recently">used recently</span>` : "",
      r.pinned ? `<span class="bar-badge pinned" title="${r.pinned} pinned fact${r.pinned === 1 ? "" : "s"}">${r.pinned} pinned</span>` : "",
      r.stale ? `<span class="bar-badge stale" title="Not updated in 90 days and not used recently. Review them in Tidy up.">${r.stale} stale</span>` : "",
      r.lastUpdated ? `<span class="bar-badge when" title="Last updated ${esc(formatDateTime(r.lastUpdated))}">${esc(formatWhen(r.lastUpdated))}</span>` : "",
    ].join("");
  const row = (r, max, attrs, active = false) => `
    <li><button type="button" class="bar-row${active ? " active" : ""}" ${attrs} title="${esc(r.path || r.label)}">
      <span class="bar-name"><span class="bar-label">${esc(r.label)}</span>${r.pathShort ? `<span class="bar-path">${esc(r.pathShort)}</span>` : ""}</span>
      <span class="bar-track" aria-hidden="true"><i style="width:${Math.max(2, (100 * r.facts) / max).toFixed(1)}%"></i></span>
      <span class="bar-count" title="${fullNumber(r.facts)} facts">${esc(formatTokens(r.facts))}</span>
      <span class="bar-badges">${badges(r)}</span>
    </button></li>`;

  const memoryId = state.brainAll ? state.barsMemory : null;
  const crumbs = atMemories
    ? `<span class="crumb current">${esc(scopeLabel)}</span>`
    : state.brainAll
      ? `<button type="button" class="crumb" data-crumb="all">All memory</button><span class="crumb-sep">›</span><span class="crumb current">${esc(memLabel(memoryId))}</span>`
      : `<span class="crumb current">${esc(scopeLabel)}</span>`;
  const head = `<header class="bars-head">
      <nav class="bars-crumbs" aria-label="Overview level">${crumbs}${state.selectedFile ? `<span class="crumb-sep">›</span><span class="crumb current">${esc(fileLabel(state.selectedFile.split(" · ").pop()))}</span>` : ""}</nav>
      <div class="bars-sort" role="group" aria-label="Sort by">
        <button type="button" data-sort="facts" class="${sort === "facts" ? "active" : ""}">Most facts</button>
        <button type="button" data-sort="recent" class="${sort === "recent" ? "active" : ""}">Recent</button>
      </div>
    </header>
    <p class="bars-hint">${atMemories ? "Each row is a memory, sized by how many facts it holds. Click one to see its files." : "Each row is a file or topic the facts point at. Click one to show only its facts below; Backspace goes back."}</p>`;

  let body = "";
  if (atMemories) {
    const model = memoryRows(claims, listedRepos(), { hotIds, sort });
    const tempOpen = Boolean(state.barsTempOpen) || Boolean((state.brainSearch || "").trim());
    body = model.sections.length
      ? model.sections
          .map((sec) => {
            const title = sec.collapsible
              ? `<button type="button" class="bars-section-title bars-section-toggle" data-toggle-temp aria-expanded="${tempOpen}">${tempOpen ? "▾" : "▸"} ${esc(sec.title)} <span class="count-badge">${sec.rows.length}</span></button>`
              : `<h3 class="bars-section-title">${esc(sec.title)} <span class="count-badge">${sec.rows.length}</span></h3>`;
            if (sec.collapsible && !tempOpen) return title;
            return `${title}<ul class="bars-list">${sec.rows.map((r) => row(r, model.max, `data-memory="${esc(r.id)}"`)).join("")}</ul>`;
          })
          .join("")
      : `<p class="brain-empty">${state.brainSearch ? "No memory has facts matching that search." : "No facts yet. They appear here as your agents save what they learn."}</p>`;
  } else {
    const scoped = memoryId ? claims.filter((c) => c.repo_id === memoryId) : claims;
    const model = fileRows(scoped, { hotIds, sort });
    const keyOf = (file) => (state.brainAll ? `${memoryLabel(memoryId)} · ${file}` : file);
    body = model.rows.length
      ? `<ul class="bars-list">${model.rows
          .map((r) => row(r, model.max, `data-file="${esc(keyOf(r.id))}"`, state.selectedFile === keyOf(r.id)))
          .join("")}</ul>`
      : `<p class="brain-empty">${state.brainSearch ? "No file here has facts matching that search." : "This memory has no facts yet."}</p>`;
  }
  host.innerHTML = head + `<div class="bars-body" id="barsBody">${body}</div>`;

  host.querySelectorAll("[data-sort]").forEach((b) =>
    b.addEventListener("click", () => {
      state.barsSort = b.dataset.sort;
      renderMemoryBars(scopeLabel);
    }),
  );
  host.querySelector("[data-crumb]")?.addEventListener("click", () => {
    state.barsMemory = null;
    state.selectedFile = null;
    state.selectedNode = null;
    paintBrain();
  });
  host.querySelector("[data-toggle-temp]")?.addEventListener("click", () => {
    state.barsTempOpen = !state.barsTempOpen;
    renderMemoryBars(scopeLabel);
  });
  host.querySelectorAll("[data-memory]").forEach((b) =>
    b.addEventListener("click", () => {
      state.barsMemory = b.dataset.memory;
      state.selectedFile = null;
      state.selectedNode = null;
      paintBrain();
      $("#barsBody .bar-row")?.focus();
    }),
  );
  host.querySelectorAll("[data-file]").forEach((b) =>
    b.addEventListener("click", () => {
      const file = b.dataset.file;
      state.selectedFile = state.selectedFile === file ? null : file;
      state.selectedNode = null;
      paintBrain();
      [...document.querySelectorAll("#barsBody [data-file]")].find((x) => x.dataset.file === file)?.focus();
    }),
  );
  // Arrow keys move between rows like the facts list; Enter/Space open (native buttons).
  host.querySelector("#barsBody")?.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Backspace") return;
    if (e.key === "Backspace") {
      if (state.barsMemory) host.querySelector("[data-crumb]")?.click();
      return;
    }
    const rows = [...host.querySelectorAll(".bar-row")];
    const i = rows.indexOf(document.activeElement);
    e.preventDefault();
    rows[e.key === "ArrowDown" ? Math.min(rows.length - 1, i + 1) : Math.max(0, i - 1)]?.focus();
  });
}

function bindClaimClicks(root) {
  root.querySelectorAll("[data-claim]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const claim = (state.graph.claims || []).find((c) => c.id === btn.dataset.claim);
      if (!claim) return;
      // Keep the current list; selecting a fact opens it in the detail panel. (Jumping to a
      // group named after its first anchor showed an empty "No facts yet" page.)
      state.selectedNode = { type: "claim", id: claim.id, detail: claim };
      renderBrain();
    });
  });
}

async function toggleClaimPin(id, repoId) {
  const claim = (state.graph.claims || []).find((c) => c.id === id);
  if (!claim) return;
  const pinned = !(Number(claim.pinned || 0) > 0);
  await api("/api/claims/pin", {
    method: "POST",
    repoId: claim.repo_id || repoId,
    body: JSON.stringify({ id, pinned }),
  });
  await refreshGraph();
  if (state.selectedNode?.type === "claim" && state.selectedNode.id === id) {
    const updated = (state.graph.claims || []).find((c) => c.id === id);
    if (updated) state.selectedNode = { type: "claim", id, detail: updated };
  }
  paintBrain();
}

function bindPinButtons(root = document) {
  root.querySelectorAll("[data-pin]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      try {
        await toggleClaimPin(btn.dataset.pin, btn.dataset.repo);
      } catch (err) {
        notify(err.message);
      }
    });
  });
}

function rowActionsHtml(c) {
  return `<span class="row-actions">
    ${pinButtonHtml(c)}
    <button type="button" class="row-act" data-retire="${esc(c.id)}" data-repo="${esc(c.repo_id || "")}" title="Retire: stop showing this fact to agents (kept for history)">Retire</button>
    <button type="button" class="row-act danger" data-delete="${esc(c.id)}" data-repo="${esc(c.repo_id || "")}" title="Delete this fact">Delete</button>
  </span>`;
}

/** Retire = supersede: hidden from agents, kept in history, undoable from the notice. */
async function retireClaim(id, repoId) {
  await api("/api/supersede", { method: "POST", repoId, body: JSON.stringify({ ids: [id] }) });
  if (state.selectedNode?.id === id) state.selectedNode = null;
  await refreshGraph();
  paintBrain();
  notifyUndo("Fact retired. Agents will no longer see it.", async () => {
    await api("/api/claims/restore", { method: "POST", repoId, body: JSON.stringify({ id }) });
    await refreshGraph();
    paintBrain();
    notify("Fact restored.");
  });
}

async function deleteClaim(id, repoId) {
  if (!(await askConfirm("Delete this fact from memory? This cannot be undone. Retire keeps it for history instead.", { confirmLabel: "Delete" }))) return;
  await api(`/api/claims?id=${encodeURIComponent(id)}`, { method: "DELETE", repoId });
  if (state.selectedNode?.id === id) state.selectedNode = null;
  await refreshGraph();
  paintBrain();
  notify("Fact deleted.");
}

function notifyUndo(message, undo) {
  notify(message);
  const host = document.getElementById("toastHost");
  const last = host?.lastElementChild;
  if (!last) return;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "toast-undo";
  btn.textContent = "Undo";
  btn.addEventListener("click", async () => {
    last.remove();
    try {
      await undo();
    } catch (err) {
      notify(err.message || err, "error");
    }
  });
  last.insertBefore(btn, last.querySelector(".toast-x"));
}

function bindRowActions(root = document) {
  root.querySelectorAll("[data-retire]").forEach((btn) =>
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      try {
        await retireClaim(btn.dataset.retire, btn.dataset.repo);
      } catch (err) {
        notify(err.message || err, "error");
      }
    }),
  );
  root.querySelectorAll("[data-delete]").forEach((btn) =>
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      try {
        await deleteClaim(btn.dataset.delete, btn.dataset.repo);
      } catch (err) {
        notify(err.message || err, "error");
      }
    }),
  );
}

function pinButtonHtml(c) {
  const isPinned = Number(c.pinned || 0) > 0;
  return `<button type="button" class="claim-pin ${isPinned ? "on" : ""}" data-pin="${esc(c.id)}" data-repo="${esc(c.repo_id || "")}" title="${isPinned ? "Unpin — stop boosting this fact" : "Pin — boost this fact in retrieval"}" aria-label="${isPinned ? "Unpin fact" : "Pin fact"}">${isPinned ? "★ Pinned" : "☆ Pin"}</button>`;
}

function showBrainOverview() {
  const drawer = $("#drawer");
  if (!drawer) return;
  const g = state.graph || {};
  const durable = (g.claims || []).filter((c) => !isSessionClaim(c)).length;
  const chats = (g.claims || []).filter(isSessionClaim).length;
  const title = state.brainAll
    ? "All memory"
    : state.status?.repo?.repo_name || "Memory";
  drawer.innerHTML = `
    <h2>${esc(title)}</h2>
    <div class="meta">Local memory map</div>
    <p><b>To pin:</b> stay on <b>Files</b>, find a fact in the list (top of the main panel), click <b>☆ Pin</b> on the right of that row.</p>
    <p>The map below shows files amem can inject. Bigger tiles have more facts. Teal = used in a recent query.</p>
    <div class="meta">${durable} durable facts · ${chats} chat takeaways · ${g.flows?.length ?? 0} flows · ${g.components?.length ?? 0} components</div>`;
}

function showPinRulesCta(claim) {
  const drawer = $("#drawer");
  if (!drawer || drawer.querySelector("#pinRulesCta")) return;
  const preview = String(claim?.text || "").slice(0, 160);
  const box = document.createElement("div");
  box.id = "pinRulesCta";
  box.className = "pin-rules-cta";
  box.innerHTML = `
    <strong>Sync pinned → Cursor rules</strong>
    <p class="note" style="margin:0.35rem 0">Would write a line like: <code>${esc(preview)}${preview.length >= 160 ? "…" : ""}</code> into <code>.cursor/rules/amem-pinned.mdc</code></p>
    <button class="btn small" type="button" id="pinRulesSyncNow">Sync pinned rules</button>`;
  drawer.appendChild(box);
  $("#pinRulesSyncNow")?.addEventListener("click", async () => {
    try {
      const result = await api("/api/rules/sync", { method: "POST", body: "{}" });
      markProOnboardDone(["rules"]);
      box.innerHTML = `<p class="note">Wrote ${esc(result.path || "rules")} (${result.pinned || 0} pinned).</p>`;
    } catch (e) {
      box.innerHTML = `<p class="note">${esc(e?.message || String(e))}</p>`;
    }
  });
}

function showBrainDetail(node) {
  const drawer = $("#drawer");
  if (!drawer) return;
  const d = node.detail || {};
  if (node.type === "event") {
    const kind = eventKindOf(d);
    const ids = eventClaimIds(d);
    const claims = ids
      .map((id) => (state.graph.claims || []).find((c) => c.id === id))
      .filter(Boolean);
    drawer.innerHTML = `
      <h2>${kind === "local_hit" ? "Local hit" : "Had to explore"}</h2>
      <div class="meta">${esc(d.platform || "agent")} · ${esc(formatWhen(d.created_at))}</div>
      <p>${esc(eventQueryLabel(d))}</p>
      <div class="meta">${kind === "local_hit" ? `Injected ${claims.length} fact(s) · ~${formatTokens(d.estimated_tokens_saved)} tokens estimated avoided` : "amem returned nothing useful, so Cursor likely grepped or read files."}</div>
      ${
        claims.length
          ? `<ul class="detail-list detail-list-pin">${claims
              .map(
                (c) =>
                  `<li><div class="detail-pin-row"><strong>${esc(claimPreview(c, 90))}</strong>${pinButtonHtml(c)}</div><div class="meta">${claimAnchors(c).map((a) => `<code>${esc(a)}</code>`).join(" ") || ""}</div></li>`,
              )
              .join("")}</ul>`
          : ""
      }`;
    bindPinButtons(drawer);
    return;
  }
  if (node.type === "file") {
    const group = node.detail || coverageGroups().find((g) => g.file === node.id);
    const items = group?.items || [];
    drawer.innerHTML = `
      <h2>${esc(fileLabel(node.id))}</h2>
      <div class="meta"><code>${esc(node.id)}</code> · ${items.length} fact${items.length === 1 ? "" : "s"}</div>
      <p>Pin any fact here to boost it in retrieval. Teal on the map means a recent query already used one of them.</p>
      ${
        items.length
          ? `<ul class="detail-list detail-list-pin">${items
              .map(
                (c) =>
                  `<li><div class="detail-pin-row"><strong>${esc(claimPreview(c, 90))}</strong>${pinButtonHtml(c)}</div><div class="meta">${esc(c.kind || "fact")}</div></li>`,
              )
              .join("")}</ul>`
          : ""
      }`;
    bindPinButtons(drawer);
    return;
  }
  if (node.type === "draft") {
    let proposal = {};
    try {
      proposal = JSON.parse(d.proposal_json || "{}");
    } catch {
      proposal = {};
    }
    const claims = Array.isArray(proposal.claims) ? proposal.claims : [];
    const conflicts = Array.isArray(d.conflicts) ? d.conflicts : [];
    const quality = d.quality;
    drawer.innerHTML = `
      <h2>Pending draft</h2>
      <div class="meta">${esc(memoryLabel(d.repo_id))} · ${esc(d.platform || "agent")} · ${esc(formatWhen(d.created_at))} · ${esc(d.source || "session-end")}${quality ? ` · ${esc(quality.label)} ${quality.score}` : ""}</div>
      <p>${esc(d.title || d.id)}</p>
      ${quality?.reasons?.length ? `<p class="note">${quality.reasons.map((r) => esc(r)).join(" · ")}</p>` : ""}
      ${
        claims.length
          ? `<ul class="detail-list">${claims
              .map(
                (c) =>
                  `<li><strong>${esc((c.text || "").slice(0, 160))}</strong><div class="meta">${esc(c.kind || "fact")} · ${(c.code_anchors || []).map((a) => `<code>${esc(a)}</code>`).join(" ")}</div></li>`,
              )
              .join("")}</ul>`
          : `<p class="note">Empty proposal</p>`
      }
      ${
        conflicts.length
          ? `<div class="conflict-box"><strong>May replace older facts</strong>${conflicts
              .map(
                (c) =>
                  `<p class="note"><code>${esc(c.otherId)}</code> (${Math.round((c.similarity || 0) * 100)}% similar)${c.otherText ? ` — ${esc(c.otherText.slice(0, 120))}` : ""}</p>`,
              )
              .join("")}</div>`
          : ""
      }
      <div class="drawer-actions">
        ${conflicts.length ? `<button class="btn" type="button" id="draftSupersede">Apply and replace older</button>` : ""}
        <button class="btn ${conflicts.length ? "secondary" : ""}" type="button" id="draftApply">Apply ${conflicts.length ? "anyway" : "to memory"}</button>
        <button class="btn secondary" type="button" id="draftDismiss">Dismiss</button>
      </div>`;
    const applyDraft = async (resolve) => {
      try {
        await api("/api/drafts/apply", {
          method: "POST",
          repoId: d.repo_id,
          body: JSON.stringify({ id: d.id, resolve, scope: state.brainAll ? "all" : undefined }),
        });
        state.selectedNode = null;
        await refreshGraph();
        renderBrain();
      } catch (err) {
        notify(err.message);
      }
    };
    $("#draftApply")?.addEventListener("click", () => applyDraft(conflicts.length ? "keep" : undefined));
    $("#draftSupersede")?.addEventListener("click", () => applyDraft("supersede"));
    $("#draftDismiss")?.addEventListener("click", async () => {
      try {
        await api("/api/drafts/dismiss", {
          method: "POST",
          repoId: d.repo_id,
          body: JSON.stringify({ id: d.id, scope: state.brainAll ? "all" : undefined }),
        });
        state.selectedNode = null;
        await refreshGraph();
        renderBrain();
      } catch (err) {
        notify(err.message);
      }
    });
    return;
  }
  if (node.type === "claim") {
    const anchors = claimAnchors(d);
    const rel = relatedForClaim(d.id);
    const pinned = Number(d.pinned || 0) > 0;
    drawer.innerHTML = `
      <h2>${esc(d.kind || "fact")}${pinned ? " · pinned" : ""}</h2>
      <div class="meta">${esc(memoryLabel(d.repo_id))} · ${esc(d.id)}</div>
      <label class="drawer-label">Text</label>
      <textarea id="claimText" rows="6">${esc(d.text || "")}</textarea>
      <label class="drawer-label">Kind</label>
      <input id="claimKind" type="text" value="${esc(d.kind || "")}" />
      <label class="drawer-label">Tags / files (comma-separated)</label>
      <input id="claimAnchors" type="text" value="${esc(anchors.join(", "))}" />
      <div class="drawer-actions">
        <button class="btn" type="button" id="claimSave">Save</button>
        <button class="btn secondary" type="button" id="claimPin">${pinned ? "Unpin ★" : "Pin ★"}</button>
        ${
          String(d.id).startsWith("team.")
            ? ""
            : state.team?.joined
              ? `<button class="btn secondary" type="button" id="claimShareTeam" title="Send this fact to your team; it reaches everyone's agents once approved">Share with team</button>`
              : ""
        }
        <button class="btn secondary" type="button" id="claimRetire" title="Stop showing this fact to agents; keep it for history">Retire</button>
        <button class="btn secondary danger" type="button" id="claimDelete">Delete</button>
        <button class="btn secondary" type="button" id="claimClose">Close</button>
      </div>
      ${rel.flows.length ? `<div class="meta">Flows: ${rel.flows.map((f) => esc(f.name)).join(", ")}</div>` : ""}
      ${rel.components.length ? `<div class="meta">Components: ${rel.components.map((c) => esc(c.name)).join(", ")}</div>` : ""}
      ${String(d.id).startsWith("team.") ? `<p class="note team-origin">Shared by your team (${esc(String(d.source_ref || "").replace(/^team:\S+\s*/, "") || "a teammate")}). Changes here stay on this machine.</p>` : ""}
      <p class="note" style="margin:0"><b>Pin</b> shows this fact to agents first. <b>Retire</b> hides an outdated fact but keeps it for history. <b>Delete</b> removes it for good.</p>`;
    $("#claimShareTeam")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const r = await apiUnscoped("/api/team/share", { method: "POST", body: JSON.stringify({ repoId: d.repo_id, claimIds: [d.id] }) });
        if (r.shared) notify(r.approved ? "Shared. Your team's agents get it on their next sync." : "Sent to your team. It reaches everyone once an admin approves it.");
        else notify(`Not shared: ${(r.refused || []).map((x) => x.reason).join(", ") || "unknown reason"}`, "error");
      } catch (err) {
        notify(err.message || err, "error");
      }
      btn.disabled = false;
    });
    $("#claimRetire")?.addEventListener("click", async () => {
      try {
        await retireClaim(d.id, d.repo_id);
      } catch (err) {
        notify(err.message || err, "error");
      }
    });
    $("#claimSave")?.addEventListener("click", async () => {
      try {
        const text = $("#claimText")?.value ?? "";
        const kind = $("#claimKind")?.value ?? "";
        const anchorsRaw = $("#claimAnchors")?.value ?? "";
        const code_anchors = anchorsRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const result = await api("/api/claims", {
          method: "PATCH",
          repoId: d.repo_id,
          body: JSON.stringify({ id: d.id, text, kind, code_anchors }),
        });
        state.selectedNode = { type: "claim", id: d.id, detail: result.claim };
        await refreshGraph();
        paintBrain();
      } catch (err) {
        notify(err.message);
      }
    });
    $("#claimPin")?.addEventListener("click", async () => {
      try {
        const nextPinned = !pinned;
        const result = await api("/api/claims/pin", {
          method: "POST",
          repoId: d.repo_id,
          body: JSON.stringify({ id: d.id, pinned: nextPinned }),
        });
        state.selectedNode = { type: "claim", id: d.id, detail: result.claim };
        await refreshGraph();
        paintBrain();
        if (nextPinned && state.license?.features?.includes("rules_sync") && !state.brainAll) {
          showPinRulesCta(result.claim);
        }
      } catch (err) {
        notify(err.message);
      }
    });
    $("#claimClose")?.addEventListener("click", () => {
      state.selectedNode = null;
      renderBrain();
    });
    $("#claimDelete")?.addEventListener("click", async () => {
      if (!(await askConfirm("Delete this fact from memory? This cannot be undone. Retire keeps it for history instead.", { confirmLabel: "Delete" }))) return;
      try {
        await api(`/api/claims?id=${encodeURIComponent(d.id)}`, { method: "DELETE", repoId: d.repo_id });
        state.selectedNode = null;
        await refreshGraph();
        renderBrain();
      } catch (err) {
        notify(err.message);
      }
    });
    return;
  }
  showBrainOverview();
}

/**
 * Token and count totals reach the billions on a busy machine. Full digits overflowed
 * the stat cards, so a million and up is shown compact (1.81B, 744.8M); the exact figure
 * goes in a title tooltip via fullNumber().
 */
/** Compact counts everywhere: 9,876 · 23.5K · 198K · 23.5M · 745M · 1.8B. Exact value goes in a tooltip. */
function formatTokens(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v)) return "0";
  const abs = Math.abs(v);
  if (abs < 10_000) return Math.round(v).toLocaleString();
  const units = [
    [1e12, "T"],
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "K"],
  ];
  for (const [size, suffix] of units) {
    if (abs >= size) {
      const scaled = v / size;
      const digits = Math.abs(scaled) < 100 ? 1 : 0;
      return `${Number(scaled.toFixed(digits)).toLocaleString(undefined, { maximumFractionDigits: digits })}${suffix}`;
    }
  }
  return v.toLocaleString();
}

/** Money, compact so cards never wrap: ~$42.10 · ~$2,236 · ~$12.4K. */
function formatUsdCompact(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v === 0) return "$0";
  const sign = v < 0 ? "-" : "~";
  const abs = Math.abs(v);
  if (abs < 100) return formatUsd(v);
  if (abs < 10_000) return `${sign}$${Math.round(abs).toLocaleString()}`;
  return `${sign}$${formatTokens(abs)}`;
}

function fullNumber(n) {
  return Number(n || 0).toLocaleString();
}

function formatDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
  if (n < 3600000) return `${(n / 60000).toFixed(1)}m`;
  return `${(n / 3600000).toFixed(1)}h`;
}

function formatPct(n) {
  if (!Number.isFinite(Number(n))) return "—";
  return `${Math.round(Number(n) * 100)}%`;
}

function formatUsd(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v === 0) return "$0";
  // Savings can be negative now (a packet that returned little still cost
  // input tokens). Rendering that as "$0" would hide exactly the case worth
  // seeing, so show the sign.
  const sign = v < 0 ? "-" : "~";
  const abs = Math.abs(v);
  if (abs < 0.01) return `${sign}$${abs.toFixed(3)}`;
  return `${sign}$${abs.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * How much to trust the savings figures. Until a real reported saving exists
 * these are model output, and the UI should say so rather than implying the
 * number was measured.
 */
function savingsCaveat(agg) {
  const p = agg?.pricing;
  if (!p?.calibrated) {
    const n = p?.attestedEvents ?? 0;
    const need = p?.calibrationMinEvents ?? 30;
    const progress = n > 0 ? `${n} of ${need} attestations needed to calibrate` : "nothing attested yet";
    return `modelled · counts only real files, at their size on disk · ${progress}`;
  }
  const n = p.attestedEvents ?? 0;
  const share = p.attestedShare ?? 0;
  const ratio = p.calibrationRatio;
  const parts = [`calibrated on ${n} attested ${n === 1 ? "event" : "events"}`];
  if (share > 0 && share < 1) parts.push(`${Math.round(share * 100)}% of queries attested`);
  // A ratio under 1 means agents opened the files anyway — the model was
  // over-crediting. Worth showing plainly rather than burying.
  if (typeof ratio === "number" && Number.isFinite(ratio)) {
    parts.push(`model runs ${ratio >= 1 ? "under" : "over"} by ${formatRatioGap(ratio)}`);
  }
  return parts.join(" · ");
}

function formatRatioGap(ratio) {
  const pct = Math.abs(1 - ratio) * 100;
  return pct >= 10 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
}

function formatChartDay(iso) {
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function renderStats() {
  return renderAnalytics();
}

const TASK_COLS = [
  { id: "backlog", label: "Backlog", empty: "Nothing parked. Add a task above, or let an agent file one." },
  { id: "next", label: "Next", empty: "Drag a task here to line it up next." },
  { id: "doing", label: "Doing", empty: "Drag a task here to start." },
  { id: "blocked", label: "Blocked", empty: "Nothing blocked. Drag a task here when it is waiting on someone." },
  { id: "done", label: "Done", empty: "Finished tasks land here." },
];

async function refreshTasks() {
  const scopeQuery = state.brainAll ? "?scope=all&include_done=1" : "?include_done=1";
  const data = state.brainAll
    ? await apiUnscoped(`/api/tasks${scopeQuery}`)
    : await api(`/api/tasks${scopeQuery}`);
  state.tasks = data.tasks || [];
  state.taskCounts = data.counts || {};
  return data;
}

/** Skills are a global library, so this never uses the repo-scoped api() helper. */
async function refreshSkills() {
  const [list, drafts] = await Promise.all([
    apiUnscoped("/api/skills"),
    apiUnscoped("/api/skills/drafts"),
  ]);
  state.skills = list.skills || [];
  state.skillsDir = list.dir || "";
  state.skillDrafts = drafts.drafts || [];
  return list;
}

function skillCardHtml(s) {
  const desc = s.description
    ? `<p class="skill-card-desc">${esc(String(s.description).slice(0, 200))}</p>`
    : `<p class="skill-card-desc muted">No description — agents rank on this, so add one.</p>`;
  const tags = (s.tags || [])
    .slice(0, 4)
    .map((t) => `<span class="skill-tag">${esc(t)}</span>`)
    .join("");
  const uses = s.uses > 0 ? `<span class="skill-uses">used ${s.uses}×</span>` : "";
  return `
    <article class="skill-card" data-name="${esc(s.name)}">
      <header class="skill-card-head">
        <h3>${esc(s.name)}</h3>
        ${uses}
      </header>
      ${desc}
      <div class="skill-card-tags">${tags}</div>
      <div class="skill-card-actions">
        <button type="button" class="btn secondary small skill-view">View</button>
        <button type="button" class="btn secondary small skill-del" title="Delete">✕</button>
      </div>
    </article>`;
}

/** Pending skill drafts grouped by the skill they are about, biggest group first. */
function skillDraftGroups(drafts) {
  const groups = new Map();
  for (const d of drafts || []) {
    const key = d.kind === "revision" && d.target_skill ? `revise:${d.target_skill}` : `new:${d.name || d.title || d.id}`;
    if (!groups.has(key)) groups.set(key, { key, kind: d.kind, skill: d.target_skill || d.name || "", title: d.title || d.name || "Suggested skill", drafts: [] });
    groups.get(key).drafts.push(d);
  }
  return [...groups.values()]
    .map((g) => ({ ...g, drafts: g.drafts.sort((x, y) => String(y.created_at).localeCompare(String(x.created_at))) }))
    .sort((x, y) => y.drafts.length - x.drafts.length || x.title.localeCompare(y.title));
}

/** The prompt to hand an agent so it writes (or revises) the skill. */
function skillWriteUpPrompt(g) {
  const reasons = [...new Set(g.drafts.flatMap((d) => d.reasons || []))];
  const verb = g.kind === "revision" ? `Revise the amem skill "${g.skill}"` : `Write an amem skill for "${g.title}"`;
  return `${verb}. amem flagged it ${g.drafts.length} time${g.drafts.length === 1 ? "" : "s"}${reasons.length ? `: ${reasons.join("; ")}` : ""}. Load it with amem_skill_view, fix the missing steps or pitfalls, and save it with amem_skill_save.`;
}

function skillDraftGroupHtml(g, i) {
  const withContent = g.drafts.filter((d) => d.has_content);
  const label = g.kind === "revision" ? `Revise <strong>${esc(g.skill)}</strong>` : esc(g.title);
  const reasons = [...new Set(g.drafts.flatMap((d) => d.reasons || []))];
  return `
    <article class="skill-group" data-group="${i}">
      <header class="skill-group-head">
        <button type="button" class="skill-group-toggle" aria-expanded="false" aria-controls="skillGroupBody${i}">
          <span class="skill-group-caret" aria-hidden="true">▸</span>
          <span class="skill-group-title">${label}</span>
          <span class="count-badge" title="${g.drafts.length} pending">${g.drafts.length}</span>
        </button>
        <div class="skill-draft-actions">
          ${
            withContent.length
              ? `<button type="button" class="btn small skill-group-approve">Approve${withContent.length > 1 ? ` latest` : ""}</button>`
              : `<button type="button" class="btn small skill-group-write" title="Copy a prompt that asks your agent to write this up">Write it up</button>`
          }
          <button type="button" class="btn secondary small skill-group-dismiss" title="Dismiss every pending note for this skill">Dismiss all</button>
        </div>
      </header>
      ${reasons.length ? `<p class="skill-draft-why">${esc(reasons.slice(0, 4).join(" · "))}</p>` : ""}
      <ul class="skill-group-body" id="skillGroupBody${i}" hidden>
        ${g.drafts
          .map(
            (d) => `<li class="skill-draft" data-id="${esc(d.id)}">
              <span class="skill-draft-meta">${esc(formatWhen(d.created_at))}${d.repo_name ? ` · ${esc(d.repo_name)}` : ""}</span>
              <span class="skill-draft-text">${esc(d.summary || (d.reasons || []).join(" · ") || d.title || "")}</span>
              <span class="skill-draft-actions">
                ${d.has_content ? `<button type="button" class="btn secondary small skill-draft-apply">Approve</button>` : ""}
                <button type="button" class="btn secondary small skill-draft-dismiss">Dismiss</button>
              </span>
            </li>`,
          )
          .join("")}
      </ul>
    </article>`;
}

function renderSkills() {
  const main = $("#main");
  setMainMode("page");
  stopAllViz();

  const skills = state.skills || [];
  const drafts = state.skillDrafts || [];
  const groups = skillDraftGroups(drafts);
  const draftsHtml = `<section class="skill-drafts">
         <h2>Pending <span class="count-badge">${drafts.length}</span></h2>
         ${
           groups.length
             ? `<p class="note">Skills amem thinks need writing or fixing, grouped by skill. Open a group to see each note.</p>
                <div class="skill-group-list">${groups.map(skillDraftGroupHtml).join("")}</div>`
             : `<p class="empty">Nothing pending. When an agent struggles with a skill or repeats a procedure, a suggestion shows up here.</p>`
         }
       </section>`;

  const listHtml = skills.length
    ? `<div class="skill-grid">${skills.map(skillCardHtml).join("")}</div>`
    : `<div class="skill-empty">
         <h2>No skills yet</h2>
         <p>Skills are procedures agents load only when relevant — longer than a memory fact, and kept out of every prompt until needed.</p>
         <p class="note">Create one with <code>amem skills new &lt;name&gt;</code>, or let an agent save one with <code>amem_skill_save</code> after it solves something worth repeating.</p>
       </div>`;

  main.innerHTML = `
    <section class="dash-page">
      <header class="dash-head">
        <div>
          <h1>Skills</h1>
          <p class="sub">Procedural memory — ${skills.length} skill(s) agents can load on demand. Facts live in Memory.</p>
        </div>
      </header>
      <p class="note">Stored in <code>${esc(state.skillsDir || "~/.amem/skills")}</code> · agents see names and descriptions only until they load one</p>
      <h2 class="section-title">Installed <span class="count-badge">${skills.length}</span></h2>
      ${listHtml}
      <div class="skill-detail" id="skillDetail" hidden></div>
      ${draftsHtml}
    </section>`;

  renderPageInsight();

  main.querySelectorAll("[data-go]").forEach((b) => {
    b.addEventListener("click", () => {
      const tab = b.getAttribute("data-go");
      if (tab) setTab(tab);
    });
  });

  main.querySelectorAll(".skill-view").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const name = btn.closest(".skill-card")?.getAttribute("data-name");
      if (!name) return;
      try {
        const data = await apiUnscoped(`/api/skills/view?name=${encodeURIComponent(name)}`);
        const host = $("#skillDetail");
        host.hidden = false;
        host.innerHTML = `
          <header class="skill-detail-head">
            <h2>${esc(data.name)}</h2>
            <button type="button" class="btn secondary small" id="skillDetailClose">Close</button>
          </header>
          <pre class="skill-detail-body">${esc(data.content || "")}</pre>`;
        $("#skillDetailClose")?.addEventListener("click", () => {
          host.hidden = true;
          host.innerHTML = "";
        });
        host.scrollIntoView({ behavior: "smooth", block: "nearest" });
      } catch (e) {
        notify(e.message || e);
      }
    });
  });

  main.querySelectorAll(".skill-del").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const name = btn.closest(".skill-card")?.getAttribute("data-name");
      if (!name || !(await askConfirm(`Delete the skill "${name}"? This removes its file from disk.`, { confirmLabel: "Delete skill" }))) return;
      try {
        await apiUnscoped(`/api/skills?name=${encodeURIComponent(name)}`, { method: "DELETE" });
        await refreshSkills();
        renderSkills();
      } catch (e) {
        notify(e.message || e);
      }
    });
  });

  if (state.openSkill) {
    const name = state.openSkill;
    state.openSkill = null;
    [...main.querySelectorAll(".skill-card")].find((c) => c.dataset.name === name)?.querySelector(".skill-view")?.click();
  }

  const draftAction = async (btn, path) => {
    const id = btn.closest(".skill-draft")?.getAttribute("data-id");
    if (!id) return;
    try {
      await apiUnscoped(path, { method: "POST", body: JSON.stringify({ id }) });
      await refreshSkills();
      renderSkills();
    } catch (e) {
      notify(e.message || e);
    }
  };
  const groupOf = (btn) => groups[Number(btn.closest(".skill-group")?.dataset.group)];
  main.querySelectorAll(".skill-group-toggle").forEach((btn) => {
    btn.addEventListener("click", () => {
      const body = $(`#${btn.getAttribute("aria-controls")}`);
      const open = btn.getAttribute("aria-expanded") !== "true";
      btn.setAttribute("aria-expanded", String(open));
      btn.querySelector(".skill-group-caret").textContent = open ? "▾" : "▸";
      if (body) body.hidden = !open;
    });
  });
  main.querySelectorAll(".skill-group-dismiss").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const g = groupOf(btn);
      if (!g) return;
      if (g.drafts.length > 1 && !(await askConfirm(`Dismiss all ${g.drafts.length} pending notes for "${g.skill || g.title}"?`, { confirmLabel: "Dismiss all", danger: false }))) return;
      btn.disabled = true;
      try {
        for (const d of g.drafts) await apiUnscoped("/api/skills/drafts/dismiss", { method: "POST", body: JSON.stringify({ id: d.id }) });
        notify(`Dismissed ${g.drafts.length} note${g.drafts.length === 1 ? "" : "s"}.`);
      } catch (e) {
        notify(e.message || e);
      }
      await refreshSkills();
      renderSkills();
    });
  });
  main.querySelectorAll(".skill-group-approve").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const d = groupOf(btn)?.drafts.find((x) => x.has_content);
      if (!d) return;
      try {
        await apiUnscoped("/api/skills/drafts/apply", { method: "POST", body: JSON.stringify({ id: d.id }) });
        notify("Skill saved.");
      } catch (e) {
        notify(e.message || e);
      }
      await refreshSkills();
      renderSkills();
    });
  });
  main.querySelectorAll(".skill-group-write").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const g = groupOf(btn);
      if (!g) return;
      const text = skillWriteUpPrompt(g);
      try {
        await navigator.clipboard.writeText(text);
        notify("Copied a prompt for your agent. Paste it into your next chat to write this up.");
      } catch {
        notify(text);
      }
    });
  });
  main.querySelectorAll(".skill-draft-apply").forEach((btn) => {
    btn.addEventListener("click", () => draftAction(btn, "/api/skills/drafts/apply"));
  });
  main.querySelectorAll(".skill-draft-dismiss").forEach((btn) => {
    btn.addEventListener("click", () => draftAction(btn, "/api/skills/drafts/dismiss"));
  });
}

/** Where a task created from this board will be filed. */
function currentRepoLabel() {
  const repo = state.status?.repo || matchBoundRepo();
  return repo?.repo_name || "this folder";
}

function taskCardHtml(t) {
  const bodyText = String(t.body || "");
  const body = bodyText
    ? `<details class="tasks-card-notes"><summary>Notes</summary><p class="tasks-card-body">${esc(bodyText)}</p></details>`
    : "";
  const opts = TASK_COLS.map(
    (c) => `<option value="${c.id}" ${c.id === t.status ? "selected" : ""}>${esc(c.label)}</option>`,
  ).join("");
  // Across memories a bare title is ambiguous — say which memory the task came from.
  const owner =
    state.brainAll && t.repo_name
      ? `<span class="tasks-card-repo" title="${esc(t.repo_name)}">${esc(prettyRepoName(t.repo_name))}</span>`
      : "";
  return `
    <article class="tasks-card" data-id="${esc(t.id)}" draggable="true">
      ${owner}
      <h3 class="tasks-card-title" title="${esc(t.title)}">${esc(t.title)}</h3>
      ${body}
      <div class="tasks-card-actions">
        <select class="tasks-status" aria-label="Move status">${opts}</select>
        <button type="button" class="btn secondary small tasks-del" title="Delete">✕</button>
      </div>
    </article>`;
}

document.addEventListener("click", (e) => {
  const title = e.target instanceof Element ? e.target.closest(".tasks-card-title") : null;
  if (title) title.classList.toggle("expanded");
});

function renderTasks() {
  const main = $("#main");
  setMainMode("page");
  stopAllViz();
  renderPageInsight();
  const allTasks = Array.isArray(state.tasks) ? state.tasks : [];
  const focus = statsFocusLabel();
  // Filter by project (the memory each task was filed in).
  const projectCounts = new Map();
  for (const t of allTasks) {
    const key = t.repo_name || "";
    if (key) projectCounts.set(key, (projectCounts.get(key) || 0) + 1);
  }
  if (state.taskProject && !projectCounts.has(state.taskProject)) state.taskProject = "";
  const tasks = state.taskProject ? allTasks.filter((t) => t.repo_name === state.taskProject) : allTasks;
  const openCount = state.taskProject
    ? tasks.filter((t) => t.status !== "done").length
    : Number(state.taskCounts?.open ?? tasks.filter((t) => t.status !== "done").length);
  const byStatus = Object.fromEntries(TASK_COLS.map((c) => [c.id, []]));
  for (const t of tasks) {
    if (byStatus[t.status]) byStatus[t.status].push(t);
    else byStatus.backlog.push(t);
  }
  const doneTotal = byStatus.done.length;
  // Done: collapsed by default; when open, show the latest 20.
  byStatus.done = byStatus.done.slice(0, 20);
  const doneOpen = Boolean(state.tasksDoneOpen);
  const projectFilter =
    state.brainAll && projectCounts.size > 1
      ? `<label class="tasks-filter">Project
          <select id="tasksProject" aria-label="Filter tasks by project">
            <option value="">All projects (${allTasks.length})</option>
            ${[...projectCounts.entries()]
              .sort((a, b) => b[1] - a[1])
              .map(([name, n]) => `<option value="${esc(name)}" ${name === state.taskProject ? "selected" : ""}>${esc(prettyRepoName(name))} (${n})</option>`)
              .join("")}
          </select>
        </label>`
      : "";

  main.innerHTML = `
    <section class="dash-page">
      <header class="dash-head">
        <div>
          <h1>Tasks</h1>
          <p class="sub">Deferred work for <strong>${esc(focus)}</strong> — agents park items here so they do not die in chat. Facts still live in Memory.</p>
        </div>
        <div class="dash-actions">
          ${projectFilter}
          <button class="btn secondary small" type="button" id="tasksScope">${
            state.brainAll ? "Show this folder only" : "Show all memory"
          }</button>
        </div>
      </header>
      <p class="note">${openCount} open · agents add tasks as they work, or add one below${
        state.brainAll ? ` · new tasks land in <strong>${esc(currentRepoLabel())}</strong>` : ""
      }</p>
      <form class="tasks-add" id="tasksAddForm">
        <input id="tasksTitle" type="text" placeholder="New task title" maxlength="200" required autocomplete="off"/>
        <input id="tasksBody" type="text" placeholder="Why / notes (optional)" maxlength="400" autocomplete="off"/>
        <button class="btn" type="submit">Add to backlog</button>
      </form>
      <div class="tasks-board" id="tasksBoard">
        ${TASK_COLS.map((col) => {
          const list = byStatus[col.id] || [];
          if (col.id === "done") {
            return `
            <section class="tasks-col tasks-col-done${doneOpen ? "" : " collapsed"}" data-status="done">
              <header><button type="button" class="tasks-done-toggle" id="tasksDoneToggle" aria-expanded="${doneOpen}"><span aria-hidden="true">${doneOpen ? "▾" : "▸"}</span> <h2>Done</h2></button><span>${doneTotal}</span></header>
              <div class="tasks-col-body">${
                doneOpen
                  ? list.map(taskCardHtml).join("") || `<p class="tasks-empty">${esc(col.empty)}</p>`
                  : `<p class="tasks-empty">${doneTotal ? `${doneTotal} finished. Drop a task here to finish it.` : esc(col.empty)}</p>`
              }</div>
            </section>`;
          }
          return `
            <section class="tasks-col" data-status="${col.id}">
              <header><h2>${esc(col.label)}</h2><span>${list.length}</span></header>
              <div class="tasks-col-body">${list.map(taskCardHtml).join("") || `<p class="tasks-empty">${esc(col.empty)}</p>`}</div>
            </section>`;
        }).join("")}
      </div>
    </section>`;

  main.querySelectorAll("[data-go]").forEach((b) => {
    b.addEventListener("click", () => {
      const tab = b.getAttribute("data-go");
      if (tab) setTab(tab);
    });
  });

  if (state.focusTaskId) {
    const card = [...main.querySelectorAll(".tasks-card")].find((c) => c.dataset.id === state.focusTaskId);
    state.focusTaskId = null;
    if (card) {
      card.classList.add("flash");
      card.scrollIntoView({ block: "center" });
    }
  }
  $("#tasksProject")?.addEventListener("change", (e) => {
    state.taskProject = e.target.value;
    renderTasks();
  });
  $("#tasksDoneToggle")?.addEventListener("click", () => {
    state.tasksDoneOpen = !state.tasksDoneOpen;
    renderTasks();
  });

  $("#tasksScope")?.addEventListener("click", async () => {
    state.brainAll = !state.brainAll;
    persistBrainAll(state.brainAll);
    writeUrlState();
    try {
      await refreshTasks();
    } catch (err) {
      notify(err.message || err);
    }
    renderTasks();
  });

  $("#tasksAddForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = $("#tasksTitle")?.value?.trim();
    if (!title) return;
    const body = $("#tasksBody")?.value?.trim() || "";
    try {
      const bound = state.status?.repo || matchBoundRepo();
      const repoId = bound?.id || state.repoId || undefined;
      await api("/api/tasks", {
        method: "POST",
        repoId,
        body: JSON.stringify({ title, body, status: "backlog", source: "ui" }),
      });
      const titleInput = $("#tasksTitle");
      const bodyInput = $("#tasksBody");
      if (titleInput) titleInput.value = "";
      if (bodyInput) bodyInput.value = "";
      await refreshTasks();
      renderTasks();
    } catch (err) {
      notify(err.message || err);
    }
  });

  main.querySelectorAll(".tasks-card").forEach((card) => {
    const id = card.getAttribute("data-id");
    card.querySelector(".tasks-status")?.addEventListener("change", async (ev) => {
      const status = ev.target.value;
      try {
        const url = state.brainAll ? "/api/tasks?scope=all" : "/api/tasks";
        await (state.brainAll ? apiUnscoped : api)(url, {
          method: "PATCH",
          body: JSON.stringify({ id, status, scope: state.brainAll ? "all" : undefined }),
        });
        await refreshTasks();
        renderTasks();
      } catch (err) {
        notify(err.message || err);
      }
    });
    card.querySelector(".tasks-del")?.addEventListener("click", async () => {
      if (!(await askConfirm("Delete this task?", { confirmLabel: "Delete task" }))) return;
      try {
        const url = state.brainAll
          ? `/api/tasks?scope=all&id=${encodeURIComponent(id)}`
          : `/api/tasks?id=${encodeURIComponent(id)}`;
        await (state.brainAll ? apiUnscoped : api)(url, { method: "DELETE" });
        await refreshTasks();
        renderTasks();
      } catch (err) {
        notify(err.message || err);
      }
    });
    card.addEventListener("dragstart", (ev) => {
      ev.dataTransfer.setData("text/task-id", id);
      ev.dataTransfer.effectAllowed = "move";
      card.classList.add("dragging");
    });
    card.addEventListener("dragend", () => card.classList.remove("dragging"));
  });

  main.querySelectorAll(".tasks-col").forEach((col) => {
    const status = col.getAttribute("data-status");
    col.addEventListener("dragover", (ev) => {
      ev.preventDefault();
      col.classList.add("drag-over");
    });
    col.addEventListener("dragleave", () => col.classList.remove("drag-over"));
    col.addEventListener("drop", async (ev) => {
      ev.preventDefault();
      col.classList.remove("drag-over");
      const id = ev.dataTransfer.getData("text/task-id");
      if (!id || !status) return;
      try {
        const url = state.brainAll ? "/api/tasks?scope=all" : "/api/tasks";
        await (state.brainAll ? apiUnscoped : api)(url, {
          method: "PATCH",
          body: JSON.stringify({ id, status, scope: state.brainAll ? "all" : undefined }),
        });
        await refreshTasks();
        renderTasks();
      } catch (err) {
        notify(err.message || err);
      }
    });
  });
}

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

function renderDashboard() {
  const main = $("#main");
  setMainMode("page");
  stopAllViz();
  renderPageInsight();
  const g = state.graph || emptyGraph(state.brainAll ? "all" : "current");
  const agg = state.usage?.aggregate;
  const totals = agg?.totals || {};
  const claims = g.claims || [];
  const drafts = (g.drafts || []).filter((d) => d.status === "pending");
  const pendingTotal = Number(g.pendingDraftTotal ?? drafts.length);
  const events = g.recentEvents || [];
  const focus = statsFocusLabel();
  const since = Date.now() - 7 * 86_400_000;
  const usedThisWeek = events.filter((e) => Date.parse(e.created_at) >= since).length;

  const recentWork = claims
    .filter((c) => /worklog|project|decision/i.test(c.kind || ""))
    .slice()
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
    .slice(0, 6);
  const openTasks = (state.tasks || [])
    .filter((t) => t.status !== "done")
    .sort((a, b) => ({ doing: 0, next: 1, blocked: 2, backlog: 3 })[a.status] - ({ doing: 0, next: 1, blocked: 2, backlog: 3 })[b.status])
    .slice(0, 5);
  const questions = events
    .filter((e) => String(e.query || "").trim() && e.query !== "(session start)")
    .filter((e) => !/<~?(scheduled-task|task-notification|system-reminder)/i.test(String(e.query || "")))
    .slice(0, 6);
  // Trends: this week vs the 7 days before, where the data has dates.
  const prevSince = since - 7 * 86_400_000;
  const factsThisWeek = claims.filter((c) => Date.parse(c.created_at) >= since).length;
  const byDay = agg?.byDay || [];
  const sumDays = (from, to, key) =>
    byDay.filter((d) => { const t = Date.parse(d.day); return t >= from && t < to; }).reduce((n, d) => n + (Number(d[key]) || 0), 0);
  const now = Date.now() + 86_400_000;
  const queriesThisWeek = byDay.length ? sumDays(since, now, "queries") : usedThisWeek;
  const queriesPrevWeek = sumDays(prevSince, since, "queries");
  const msThisWeek = sumDays(since, now, "estimatedMsSaved");
  const trend = (text, kind = "") => `<span class="stat-trend ${kind}">${esc(text)}</span>`;
  const deltaTrend = (cur, prev) => {
    if (!prev) return cur ? trend(`${formatTokens(cur)} this week`) : "";
    const pct = Math.round(((cur - prev) / prev) * 100);
    return trend(`${pct >= 0 ? "+" : ""}${pct}% vs last week`, pct >= 0 ? "up" : "down");
  };
  const workStatus = (c) => {
    const m = String(c.text || "").match(/\bworklog \((done|in progress|next|blocked)\)/i);
    return m ? m[1].toLowerCase() : c.kind;
  };
  const stripPrefix = (t) => String(t || "").replace(/^\s*\d{4}-\d{2}-\d{2}(?:\s+worklog\s*\([^)]*\))?\s*:?\s*/i, "");

  main.innerHTML = `
    <section class="page home-page">
      <header class="page-head">
        <div>
          <h1>${greeting()}</h1>
          <p class="sub">Here is what your agents remember${focus && focus !== "All memory" ? ` in <strong>${esc(prettyRepoName(focus))}</strong>` : ""}. It all stays on this machine.</p>
        </div>
      </header>

      <div class="stat-row">
        <button type="button" class="stat" data-go="memory" data-filter="files" title="${fullNumber(claims.length)} facts">
          <span class="stat-label">Facts remembered</span>
          <span class="stat-num">${formatTokens(claims.length)}</span>
          ${factsThisWeek ? trend(`+${formatTokens(factsThisWeek)} this week`, "up") : trend("none new this week")}
        </button>
        <button type="button" class="stat ${pendingTotal ? "attention" : ""}" data-go="memory" data-filter="drafts">
          <span class="stat-label">Notes to review</span>
          <span class="stat-num">${formatTokens(pendingTotal)}</span>
          ${trend(pendingTotal ? "captured from chats, waiting for you" : "all caught up")}
        </button>
        <button type="button" class="stat" data-go="insights" title="${fullNumber(queriesThisWeek)} lookups in the last 7 days">
          <span class="stat-label">Memory lookups this week</span>
          <span class="stat-num">${formatTokens(queriesThisWeek)}</span>
          ${deltaTrend(queriesThisWeek, queriesPrevWeek)}
        </button>
        <button type="button" class="stat" data-go="insights" title="Estimated from avoided tool round-trips, not model latency">
          <span class="stat-label">Time saved · ${state.usage?.days ?? 30} days</span>
          <span class="stat-num">~${esc(formatDuration(totals.estimatedMsSaved))}</span>
          ${msThisWeek ? trend(`~${formatDuration(msThisWeek)} this week`, "up") : ""}
        </button>
      </div>

      <div class="home-grid">
        <article class="card card-tall">
          <header class="card-head"><h2>Recent work</h2><button type="button" class="linkish small" data-go="memory" data-filter="files">All facts</button></header>
          ${
            recentWork.length
              ? `<ul class="line-list">${recentWork
                  .map(
                    (c) => `<li><button type="button" class="line" data-open-claim="${esc(c.id)}">
                      <span class="tag tag-${esc(String(workStatus(c)).replace(/\s+/g, "-"))}">${esc(workStatus(c))}</span>
                      <span class="line-text">${esc(cleanLine(stripPrefix(c.text), 120))}</span>
                      <span class="line-meta">${esc(formatWhen(c.updated_at))}</span>
                    </button></li>`,
                  )
                  .join("")}</ul>`
              : `<p class="empty">Nothing yet. When an agent saves progress or a decision, it shows up here. <button type="button" class="linkish" data-go="memory" data-filter="files">Browse all facts</button></p>`
          }
        </article>

        <article class="card">
          <header class="card-head"><h2>Needs your review</h2>${pendingTotal ? `<button type="button" class="linkish small" data-go="memory" data-filter="drafts">Review all</button>` : ""}</header>
          ${
            pendingTotal
              ? `<ul class="line-list">${drafts
                  .slice(0, 4)
                  .map(
                    (d) => `<li><button type="button" class="line" data-go="memory" data-filter="drafts">
                      <span class="line-text">${esc(cleanLine(d.summary || d.title || d.proposal?.claims?.[0]?.text || "Captured note", 100))}</span>
                    </button></li>`,
                  )
                  .join("")}</ul>`
              : `<p class="empty">You're all caught up. New notes captured from chats show up here for a quick yes or no.</p>`
          }
        </article>

        <article class="card">
          <header class="card-head"><h2>Open tasks</h2><button type="button" class="linkish small" data-go="tasks">Board</button></header>
          ${
            openTasks.length
              ? `<ul class="line-list">${openTasks
                  .map(
                    (t) => `<li><button type="button" class="line" data-go="tasks">
                      <span class="tag tag-${esc(t.status)}">${esc(t.status)}</span>
                      <span class="line-text">${esc(cleanLine(t.title, 90))}</span>
                    </button></li>`,
                  )
                  .join("")}</ul>`
              : `<p class="empty">No open tasks. Agents park follow-ups here as they work, or <button type="button" class="linkish" data-go="tasks">add one on the board</button>.</p>`
          }
        </article>

        <article class="card">
          <header class="card-head"><h2>Your agents asked</h2><button type="button" class="linkish small" data-go="insights">Insights</button></header>
          ${
            questions.length
              ? `<ul class="line-list">${questions
                  .map((e) => {
                    const hit = eventKindOf(e) === "local_hit";
                    return `<li><div class="line static">
                      <span class="tag ${hit ? "tag-done" : "tag-miss"}" title="${hit ? "Memory had an answer" : "Memory had nothing useful"}">${hit ? "answered" : "no answer"}</span>
                      <span class="line-text">${esc(cleanLine(eventQueryLabel(e), 100))}</span>
                      <span class="line-meta">${esc(formatWhen(e.created_at))}</span>
                    </div></li>`;
                  })
                  .join("")}</ul>`
              : `<p class="empty">Questions appear here once an agent asks amem for context. <button type="button" class="linkish" data-go="settings">Check your connected apps</button></p>`
          }
        </article>
      </div>
    </section>`;

  main.querySelectorAll("[data-go]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.filter) state.brainFilter = btn.dataset.filter;
      if (btn.dataset.viz) setMemoryViz(btn.dataset.viz);
      setTab(btn.dataset.go);
    });
  });
  main.querySelectorAll("[data-open-claim]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const claim = claims.find((c) => c.id === btn.dataset.openClaim);
      state.brainFilter = "files";
      setTab("memory");
      if (claim) {
        state.selectedNode = { type: "claim", id: claim.id, detail: claim };
      }
    });
  });
}

function renderAnalytics() {
  const main = $("#main");
  setMainMode("page");
  stopAllViz();
  renderPageInsight();
  if (!state.brainAll && !state.status?.repo) {
    main.innerHTML = `<section class="hero"><div class="hero-inner"><h1>Insights</h1><p>Pick <strong>All memory</strong> in the header, or a tracked repo, to see insights.</p></div></section>`;
    return;
  }
  const agg = state.usage?.aggregate;
  const totals = agg?.totals || {};
  const currentDays = String(state.usage?.days ?? state.statsDays ?? 30);
  const focus = statsFocusLabel();
  const byDay = agg?.byDay || [];
  const g = state.graph || {};
  const claimUse = new Map();
  if (Array.isArray(state.usage?.topClaims)) {
    for (const { id, n } of state.usage.topClaims) claimUse.set(id, n);
  } else {
    for (const e of state.usage?.events || g.recentEvents || []) {
      for (const id of eventClaimIds(e)) {
        claimUse.set(id, (claimUse.get(id) || 0) + 1);
      }
    }
  }
  const topClaims = [...claimUse.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([id, n]) => {
      const c = (g.claims || []).find((x) => x.id === id);
      return { id, n, text: c ? claimPreview(c, 100) : id };
    });

  const usdRate = agg?.pricing?.usdPerMillionInputTokens ?? 3;
  const monthly = agg?.monthly || {};
  const trend = monthly.trendDays || 0;
  const platforms = (agg?.byPlatform || []).filter((p) => p.queries || p.estimatedTokensSaved);
  const maxQueries = Math.max(1, ...platforms.map((p) => p.queries || 0));
  const maxSaved = Math.max(1, ...platforms.map((p) => p.estimatedTokensSaved || 0));
  const info = (text) =>
    `<span class="info-tip" tabindex="0" role="img" aria-label="${esc(text)}" data-tip="${esc(text)}">i</span>`;
  const metric = ({ label, value, exact, meta, tip, accent = false }) => `
    <div class="metric-card${accent ? " accented" : ""}">
      <div class="metric-label">${esc(label)}${tip ? info(tip) : ""}</div>
      <div class="metric-value"${exact ? ` title="${esc(exact)}"` : ""}>${value}</div>
      ${meta ? `<div class="metric-meta">${meta}</div>` : ""}
    </div>`;

  main.innerHTML = `
    <section class="stats-page analytics-page">
      <h1>Insights</h1>
      <p class="sub">How much amem helped your agents in <strong>${esc(focus)}</strong>. Time and money are estimates.</p>
      <div class="filters">
        <select id="days" aria-label="Insights time range">
          <option value="7" ${currentDays === "7" ? "selected" : ""}>7 days</option>
          <option value="30" ${currentDays === "30" ? "selected" : ""}>30 days</option>
          <option value="90" ${currentDays === "90" ? "selected" : ""}>90 days</option>
        </select>
        <button class="btn secondary small" type="button" data-export="json">Export JSON</button>
        <button class="btn secondary small" type="button" data-export="md">Export markdown</button>
        <button class="btn secondary small" type="button" data-export="pdf">Export PDF</button>
      </div>

      <div class="metric-row">
        ${metric({ label: "Time saved", value: `~${esc(formatDuration(totals.estimatedMsSaved))}`, meta: `last ${esc(currentDays)} days`, tip: "Estimated from tool round-trips your agents did not need: each avoided file read ≈ 1.2s, each fact ≈ 80ms. Not model latency." })}
        ${metric({ label: "Money saved", value: esc(formatUsdCompact(totals.estimatedUsdSaved)), exact: formatUsd(totals.estimatedUsdSaved), meta: `at $${usdRate}/1M input tokens`, tip: `Estimated tokens saved × $${usdRate} per million input tokens. ${savingsCaveat(agg)}.` })}
        ${metric({ label: "Hit rate", value: esc(formatPct(totals.hitRate)), meta: `${esc(formatTokens(totals.localHits ?? 0))} hits · ${esc(formatTokens(totals.serverTrips ?? 0))} misses`, tip: "Share of memory lookups where amem had something useful. Misses are empty amem lookups, not model API calls." })}
        ${metric({ label: "File reads avoided", value: esc(formatTokens(totals.anchorsAvoided ?? 0)), exact: `${fullNumber(totals.anchorsAvoided ?? 0)} files`, meta: "files agents did not have to open", tip: "Real files that context packets pointed to, each one the agent could skip reading. Tags are not counted." })}
      </div>

      <div class="analytics-split">
        <div class="chart-wrap">
          <h2>Hits vs misses by day</h2>
          <p class="chart-legend"><span><i class="hit"></i>Hits</span><span><i class="miss"></i>Misses</span></p>
          <div class="chart-stage">
            <canvas id="hitMissChart"></canvas>
            <div class="chart-tooltip hidden" id="hitMissTooltip"></div>
          </div>
        </div>
        <div class="chart-wrap">
          <h2>Estimated tokens saved by day</h2>
          <div class="chart-stage">
            <canvas id="savingsChart"></canvas>
            <div class="chart-tooltip hidden" id="chartTooltip"></div>
          </div>
        </div>
      </div>

      <div class="analytics-split">
        <article class="dash-panel">
          <h2>By platform</h2>
          ${
            platforms.length
              ? `<p class="chart-legend"><span><i class="hit"></i>Queries</span><span><i class="saved"></i>Tokens saved</span></p>
                <ul class="hbar-list">${platforms
                  .map(
                    (p) => `<li>
                      <div class="hbar-head"><strong>${esc(p.platform)}</strong><span title="${fullNumber(p.queries)} queries · ${fullNumber(p.estimatedTokensSaved)} tokens · ${esc(formatUsd(p.estimatedUsdSaved))}">${esc(formatTokens(p.queries))} queries · ~${esc(formatTokens(p.estimatedTokensSaved))} tokens · ${esc(formatUsdCompact(p.estimatedUsdSaved))}</span></div>
                      <div class="hbar"><i class="q" style="width:${((100 * (p.queries || 0)) / maxQueries).toFixed(1)}%"></i></div>
                      <div class="hbar"><i class="s" style="width:${((100 * Math.max(0, p.estimatedTokensSaved || 0)) / maxSaved).toFixed(1)}%"></i></div>
                    </li>`,
                  )
                  .join("")}</ul>`
              : `<p class="empty">No platform has asked amem for context in this window yet. Use amem from Claude Code, Cursor or the CLI and it shows up here.</p>`
          }
        </article>
        <article class="dash-panel">
          <h2>Top injected facts</h2>
          ${
            topClaims.length
              ? `<ul class="dash-list">${topClaims
                  .map(
                    (c) =>
                      `<li><strong>${esc(c.text)}</strong><span class="meta">${c.n}× · <code>${esc(c.id)}</code></span></li>`,
                  )
                  .join("")}</ul>`
              : `<p class="empty">No facts were injected in this window. Facts appear here once agents start asking amem for context.</p>`
          }
        </article>
      </div>

      <details class="insights-details">
        <summary>Details: monthly projection and totals</summary>
        <div class="metric-row">
          ${metric({ label: "Tokens / month", value: `~${esc(formatTokens(monthly.estimatedTokensSaved ?? 0))}`, exact: fullNumber(monthly.estimatedTokensSaved ?? 0), meta: trend ? `from ${esc(formatTokens(monthly.sampleQueries ?? 0))} calls over ${trend} day${trend === 1 ? "" : "s"}` : "no usage yet", tip: "Current daily pace × 30. A projection, not a bill.", accent: true })}
          ${metric({ label: "Money / month", value: esc(formatUsdCompact(monthly.estimatedUsdSaved)), exact: formatUsd(monthly.estimatedUsdSaved), meta: `at $${usdRate}/1M input tokens`, tip: `Same token estimate at $${usdRate} per million input tokens.`, accent: true })}
          ${metric({ label: "Time / month", value: `~${esc(formatDuration(monthly.estimatedMsSaved))}`, meta: "at the current pace", tip: "Avoided tool round-trips at the current daily pace × 30.", accent: true })}
          ${metric({ label: "Calls / month", value: esc(formatTokens(monthly.queries ?? 0)), exact: fullNumber(monthly.queries ?? 0), meta: "context lookups", accent: true })}
          ${metric({ label: "File reads / month", value: esc(formatTokens(monthly.anchorsAvoided ?? 0)), exact: fullNumber(monthly.anchorsAvoided ?? 0), meta: "files that would be skipped", accent: true })}
        </div>
        <div class="metric-row">
          ${metric({ label: "Tokens saved", value: `~${esc(formatTokens(totals.estimatedTokensSaved ?? 0))}`, exact: fullNumber(totals.estimatedTokensSaved ?? 0), meta: `${esc(formatTokens(totals.queries ?? 0))} context queries`, tip: "Estimated, not billed savings." })}
          ${metric({ label: "Local lookup", value: totals.avgLocalMs != null ? esc(formatDuration(totals.avgLocalMs)) : "—", meta: "average, measured", tip: "Measured time for amem to answer from local SQLite." })}
          ${
            totals.reportedTokensSaved
              ? metric({ label: "Reported by agents", value: `~${esc(formatTokens(totals.reportedTokensSaved))}`, exact: fullNumber(totals.reportedTokensSaved), meta: "tokens, self-reported", tip: "Tokens agents reported as saved via amem attest." })
              : ""
          }
        </div>
      </details>

      <details class="insights-details">
        <summary>How these are calculated</summary>
        <ul class="method-list">
          <li><b>Tokens saved</b> = size of the files a packet pointed to + facts × 200 − packet tokens. Tags and tickets count as 0. It assumes agents would have read those files, so it can be negative when a packet cost more than it spared.</li>
          <li><b>Time saved</b> = files × 1.2s + facts × 80ms. A proxy for avoided tool round-trips, not model latency.</li>
          <li><b>Money saved</b> = tokens saved × $${usdRate} per million input tokens. ${esc(savingsCaveat(agg))}.</li>
          <li><b>Hit rate</b> = lookups where memory returned something ÷ all lookups. A miss is an empty amem lookup, not a model API call.</li>
          <li><b>Monthly projection</b> = the daily pace over the last ${trend || "few"} day${trend === 1 ? "" : "s"} × 30.</li>
        </ul>
      </details>
    </section>`;

  drawChart(byDay);
  drawHitMissChart(byDay);

  $("#days").addEventListener("change", async (e) => {
    await refreshUsage(statsScope(), Number(e.target.value));
    renderAnalytics();
  });
  main.querySelectorAll("[data-export]").forEach((btn) => {
    btn.addEventListener("click", () => downloadSavings(btn.dataset.export));
  });
}

const HIT_COLOR = "#2ec4b6";
const MISS_COLOR = "#e88c5a";

/** Hits and misses side by side per day; a non-zero day always gets a visible bar. */
function drawHitMissChart(days) {
  const canvas = $("#hitMissChart");
  const tooltip = $("#hitMissTooltip");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const dpr = devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.font = "12px 'IBM Plex Sans', system-ui, sans-serif";
  if (!days.length) {
    ctx.fillStyle = "#a9b8c3";
    ctx.fillText("No usage yet.", 16, 32);
    return;
  }
  const max = Math.max(...days.map((d) => Math.max(d.localHits || 0, d.serverTrips || 0)), 1);
  const padX = 12;
  const padTop = 16;
  const padBottom = 24;
  const plotH = h - padTop - padBottom;
  const colW = (w - padX * 2) / days.length;
  const gap = Math.min(4, colW * 0.15);
  const barW = Math.max((colW - gap * 2) / 2, 1);
  const heightOf = (n) => (n ? Math.max((plotH * n) / max, 3) : 0);
  const paint = (hover = -1) => {
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = "rgba(232,238,242,0.12)";
    ctx.beginPath();
    ctx.moveTo(padX, h - padBottom + 0.5);
    ctx.lineTo(w - padX, h - padBottom + 0.5);
    ctx.stroke();
    days.forEach((d, i) => {
      const x = padX + i * colW + gap;
      const hitH = heightOf(d.localHits || 0);
      const missH = heightOf(d.serverTrips || 0);
      ctx.globalAlpha = hover === -1 || hover === i ? 1 : 0.55;
      ctx.fillStyle = HIT_COLOR;
      ctx.fillRect(x, h - padBottom - hitH, barW, hitH);
      ctx.fillStyle = MISS_COLOR;
      ctx.fillRect(x + barW, h - padBottom - missH, barW, missH);
    });
    ctx.globalAlpha = 1;
    ctx.fillStyle = "#a9b8c3";
    ctx.textAlign = "left";
    ctx.fillText(formatChartDay(days[0].day), padX, h - 6);
    ctx.textAlign = "right";
    ctx.fillText(formatChartDay(days[days.length - 1].day), w - padX, h - 6);
    ctx.textAlign = "left";
  };
  paint();
  canvas.onmousemove = (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const i = Math.floor((x - padX) / colW);
    if (i < 0 || i >= days.length) {
      tooltip?.classList.add("hidden");
      paint();
      return;
    }
    const d = days[i];
    paint(i);
    if (!tooltip) return;
    tooltip.classList.remove("hidden");
    tooltip.innerHTML = `<strong>${formatChartDay(d.day)}</strong><span>${fullNumber(d.localHits || 0)} hits</span><span>${fullNumber(d.serverTrips || 0)} misses</span>`;
    const tipW = tooltip.offsetWidth || 120;
    tooltip.style.left = `${Math.min(Math.max(8, x + 12), rect.width - tipW - 8)}px`;
    tooltip.style.top = `${Math.max(8, e.clientY - rect.top - (tooltip.offsetHeight || 56) - 10)}px`;
  };
  canvas.onmouseleave = () => {
    tooltip?.classList.add("hidden");
    paint();
  };
}

async function downloadSavings(format) {
  const scope = statsScope();
  const days = $("#days")?.value || "30";
  try {
    const data = await api(`/api/usage/export?format=${encodeURIComponent(format)}&scope=${encodeURIComponent(scope)}&days=${encodeURIComponent(days)}`);
    let blob;
    if (data.contentBase64) {
      const raw = atob(data.contentBase64);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      blob = new Blob([bytes], { type: data.mime || "application/pdf" });
    } else if (data.markdown) {
      blob = new Blob([data.markdown], { type: "text/markdown;charset=utf-8" });
    } else {
      blob = new Blob([JSON.stringify(data.report ?? data, null, 2)], {
        type: "application/json;charset=utf-8",
      });
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = data.filename || `amem-savings.${format}`;
    a.click();
    URL.revokeObjectURL(a.href);
  } catch (e) {
    notify(e.message);
  }
}

function drawChart(days) {
  const canvas = $("#savingsChart");
  const tooltip = $("#chartTooltip");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const dpr = devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  if (!days.length) {
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#8fa3b0";
    ctx.fillText("No usage yet — run amem context from an agent.", 16, 32);
    canvas.onmousemove = null;
    canvas.onmouseleave = null;
    tooltip?.classList.add("hidden");
    return;
  }

  // Days can be net losses, so the zero line sits wherever the lowest bar needs it.
  const max = Math.max(...days.map((d) => d.estimatedTokensSaved), 1);
  const min = Math.min(...days.map((d) => d.estimatedTokensSaved), 0);
  const pad = 36;
  const unit = (h - pad * 2) / (max - min);
  const zeroY = pad + max * unit;
  const bw = (w - pad * 2) / days.length;
  const bars = days.map((d, i) => {
    const barW = Math.max(bw - 8, 2);
    const bh = Math.abs(d.estimatedTokensSaved) * unit;
    return {
      ...d,
      x: pad + i * bw + 4,
      y: d.estimatedTokensSaved < 0 ? zeroY : zeroY - bh,
      w: barW,
      h: bh,
      colX: pad + i * bw,
      colW: bw,
    };
  });

  function paint(hoverIndex = -1) {
    ctx.clearRect(0, 0, w, h);
    ctx.strokeStyle = "rgba(232,238,242,0.12)";
    ctx.beginPath();
    ctx.moveTo(pad, pad);
    ctx.lineTo(pad, h - pad);
    ctx.moveTo(pad, zeroY);
    ctx.lineTo(w - pad, zeroY);
    ctx.stroke();
    bars.forEach((b, i) => {
      const loss = b.estimatedTokensSaved < 0;
      ctx.fillStyle = loss ? (i === hoverIndex ? "#f0a58f" : "#e07a5f") : i === hoverIndex ? "#5ee0d4" : "#2ec4b6";
      ctx.fillRect(b.x, b.y, b.w, Math.max(b.h, 1));
      if (i === hoverIndex) {
        ctx.fillStyle = "#e8eef2";
        ctx.font = "600 12px 'IBM Plex Sans', system-ui, sans-serif";
        ctx.textAlign = "center";
        const label = `~${formatTokens(b.estimatedTokensSaved)}`;
        ctx.fillText(label, b.x + b.w / 2, Math.max(14, b.y - 8));
      }
    });
  }

  paint();

  canvas.onmousemove = (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const i = bars.findIndex((b) => x >= b.colX && x < b.colX + b.colW);
    if (i < 0) {
      tooltip?.classList.add("hidden");
      paint(-1);
      canvas.style.cursor = "default";
      return;
    }
    const b = bars[i];
    paint(i);
    canvas.style.cursor = "pointer";
    if (!tooltip) return;
    tooltip.classList.remove("hidden");
    tooltip.innerHTML = `<strong>${formatChartDay(b.day)}</strong><span>~${formatTokens(b.estimatedTokensSaved)} tokens</span><span>${formatUsd(b.estimatedUsdSaved)}</span><span>~${formatDuration(b.estimatedMsSaved)} estimated time</span><span>${b.queries} ${b.queries === 1 ? "query" : "queries"} · ${b.localHits ?? 0} hits · ${b.serverTrips ?? 0} misses</span>`;
    const tipW = tooltip.offsetWidth || 160;
    const left = Math.min(Math.max(8, x + 12), rect.width - tipW - 8);
    const top = Math.max(8, e.clientY - rect.top - (tooltip.offsetHeight || 56) - 10);
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  };
  canvas.onmouseleave = () => {
    tooltip?.classList.add("hidden");
    paint(-1);
    canvas.style.cursor = "default";
  };
}

let renderSeq = 0;

/* ---- Team: shared memory on a server the team runs itself ---- */
const TEAM_DOCS = "https://github.com/sslugic/amem/blob/main/docs/team.md";

async function refreshTeam() {
  try {
    state.team = await apiUnscoped("/api/team/status");
  } catch {
    state.team = { joined: false };
  }
  return state.team;
}

function teamCmd(text) {
  return `<div class="team-cmd"><code>${esc(text)}</code><button type="button" class="btn secondary small" data-copy="${esc(text)}">Copy</button></div>`;
}

function renderTeam() {
  const main = $("#main");
  setMainMode("page");
  renderPageInsight();
  const t = state.team || { joined: false };
  if (!t.joined) {
    main.innerHTML = `
      <section class="page team-page">
        <header class="page-head"><div>
          <h1>Team</h1>
          <p class="sub">Share memory with your teammates so everyone's agents know what one of you learned. It runs on a server your team controls. Nothing goes to the cloud.</p>
        </div></header>
        <div class="settings-grid">
          <article class="card">
            <header class="card-head"><h2>Join your team</h2></header>
            <p class="note">Ask a team admin for the server address and an invite.</p>
            <form class="team-join" id="teamJoinForm">
              <label>Server address<input id="teamUrl" type="url" placeholder="https://amem.your-team.internal" required autocomplete="off" /></label>
              <label>Invite<input id="teamInvite" type="text" placeholder="amemtinv_…" required autocomplete="off" spellcheck="false" /></label>
              <label>Your name<input id="teamName" type="text" placeholder="How teammates see you" maxlength="80" autocomplete="off" /></label>
              <button class="btn" type="submit">Join team</button>
            </form>
          </article>
          <article class="card">
            <header class="card-head"><h2>Start a team</h2></header>
            <ol class="team-steps">
              <li>On a machine your team can reach, start the server:${teamCmd("amem team serve --data /srv/amem-team --host 0.0.0.0")}</li>
              <li>Put it behind HTTPS (your reverse proxy, or <code>--tls-cert</code> and <code>--tls-key</code>).</li>
              <li>Join with the admin invite it prints, here or with <code>amem team join</code>.</li>
              <li>Invite teammates from this page.</li>
            </ol>
            <p class="note"><a href="${TEAM_DOCS}" target="_blank" rel="noopener">Setup guide</a> · Docker, TLS and backups.</p>
          </article>
          <article class="card card-wide">
            <header class="card-head"><h2>How it works</h2></header>
            <ul class="team-how">
              <li><b>You choose what to share.</b> Open a fact in Memory and click <b>Share with team</b>. Personal memory never leaves your machine.</li>
              <li><b>An admin approves it.</b> Admins' own shares go straight through.</li>
              <li><b>Everyone's agents get it.</b> amem pulls approved facts every few minutes into the matching project's memory.</li>
              <li><b>Secrets are blocked</b> before they leave your machine and again on the server.</li>
            </ul>
          </article>
        </div>
      </section>`;
    bindCopyButtons(main);
    $("#teamJoinForm")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = e.currentTarget.querySelector("button[type=submit]");
      btn.disabled = true;
      btn.textContent = "Joining…";
      try {
        const r = await apiUnscoped("/api/team/join", {
          method: "POST",
          body: JSON.stringify({ url: $("#teamUrl").value, invite: $("#teamInvite").value, name: $("#teamName").value }),
        });
        notify(`Joined ${r.team}. Pulled ${r.sync?.pulled ?? 0} team fact${r.sync?.pulled === 1 ? "" : "s"}.`);
        await refreshTeam();
        renderTeam();
      } catch (err) {
        notify(err.message || err, "error");
        btn.disabled = false;
        btn.textContent = "Join team";
      }
    });
    return;
  }

  const admin = t.member?.role === "admin";
  const spaces = t.spaces || [];
  main.innerHTML = `
    <section class="page team-page">
      <header class="page-head"><div>
        <h1>${esc(t.team || "Team")}</h1>
        <p class="sub">${esc(t.member?.name || "You")} · ${admin ? "admin" : "member"} · <span title="${esc(t.url)}">${esc(t.url)}</span> · last sync ${t.lastSync ? esc(formatWhen(t.lastSync)) : "never"}</p>
      </div>
      <div class="page-actions">
        <button class="btn secondary small" type="button" id="teamSync">Sync now</button>
        <button class="btn secondary small" type="button" id="teamLeave">Leave</button>
      </div></header>
      ${
        t.reachable === false
          ? `<div class="card team-warn"><strong>Can't reach the team server.</strong> <span class="note">${esc(t.error || "")}</span> Your memory still works; sharing and syncing resume when it's back.</div>`
          : ""
      }
      <div class="settings-grid">
        <article class="card">
          <header class="card-head"><h2>Shared memory</h2>${(() => { const n = spaces.reduce((acc, s) => acc + (s.facts || 0), 0); return `<span class="pill muted">${n} fact${n === 1 ? "" : "s"}</span>`; })()}</header>
          ${
            spaces.length
              ? `<ul class="line-list">${spaces
                  .map((s) => `<li><div class="line static"><span class="line-text" title="${esc(s.key)}">${esc(s.name)}</span><span class="line-meta">${s.facts} fact${s.facts === 1 ? "" : "s"}</span></div></li>`)
                  .join("")}</ul>`
              : `<p class="empty">Nothing shared yet. Open a fact in Memory and click <b>Share with team</b>. <button type="button" class="linkish" data-go="memory">Browse your facts</button></p>`
          }
          <p class="note">Facts arrive in the memory for the same repo or workspace on each teammate's machine.</p>
        </article>
        ${
          admin
            ? `<article class="card">
                <header class="card-head"><h2>Waiting for approval</h2>${t.review ? `<span class="pill warn">${t.review}</span>` : ""}</header>
                <div id="teamReview"><p class="note">Loading…</p></div>
              </article>
              <article class="card card-wide">
                <header class="card-head"><h2>Members</h2></header>
                <div class="card-actions">
                  <button class="btn small" type="button" id="teamInviteBtn">Invite a teammate</button>
                  <label class="note"><input type="checkbox" id="teamInviteAdmin" /> as admin</label>
                </div>
                <div id="teamInviteOut"></div>
                <div id="teamMembers"><p class="note">Loading…</p></div>
              </article>`
            : `<article class="card"><header class="card-head"><h2>Sharing</h2></header>
                <p class="note">Facts you share wait for an admin${t.autoApprove ? ", unless this team approves everything automatically" : ""}. Open a fact in Memory and click <b>Share with team</b>.</p></article>`
        }
      </div>
    </section>`;

  main.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.go)));
  $("#teamSync")?.addEventListener("click", async (e) => {
    e.currentTarget.disabled = true;
    try {
      const r = await apiUnscoped("/api/team/sync", { method: "POST", body: "{}" });
      notify(`Pulled ${r.pulled}, removed ${r.removed}.${r.unmatchedSpaces?.length ? ` No local memory yet for: ${r.unmatchedSpaces.join(", ")}.` : ""}`);
    } catch (err) {
      notify(err.message || err, "error");
    }
    await refreshTeam();
    renderTeam();
  });
  $("#teamLeave")?.addEventListener("click", async () => {
    if (!(await askConfirm("Leave this team on this machine? Facts already pulled stay in your memory; nothing new arrives.", { confirmLabel: "Leave team" }))) return;
    await apiUnscoped("/api/team/leave", { method: "POST", body: "{}" });
    await refreshTeam();
    renderTeam();
  });
  if (!admin) return;

  const paintReview = async () => {
    const host = $("#teamReview");
    if (!host) return;
    try {
      const { facts } = await apiUnscoped("/api/team/review");
      host.innerHTML = facts.length
        ? `<ul class="team-review">${facts
            .map(
              (f) => `<li data-id="${esc(f.id)}"><p>${esc(cleanLine(f.text, 220))}</p><span class="note">${esc(f.author_name)} · ${esc(f.space_name)} · ${esc(formatWhen(f.created_at))}</span>
                <div class="card-actions"><button class="btn small" type="button" data-review="approve">Approve</button><button class="btn secondary small" type="button" data-review="reject">Reject</button></div></li>`,
            )
            .join("")}</ul>`
        : `<p class="empty">Nothing waiting. Teammates' shares show up here for a quick yes or no.</p>`;
      host.querySelectorAll("[data-review]").forEach((b) =>
        b.addEventListener("click", async () => {
          const id = b.closest("li").dataset.id;
          b.disabled = true;
          try {
            await apiUnscoped("/api/team/review", { method: "POST", body: JSON.stringify({ id, action: b.dataset.review }) });
          } catch (err) {
            notify(err.message || err, "error");
          }
          paintReview();
        }),
      );
    } catch (err) {
      host.innerHTML = `<p class="note">${esc(err.message || err)}</p>`;
    }
  };
  const paintMembers = async () => {
    const host = $("#teamMembers");
    if (!host) return;
    try {
      const { members } = await apiUnscoped("/api/team/members");
      const active = members.filter((m) => !m.revoked_at);
      host.innerHTML = `<ul class="line-list">${active
        .map(
          (m) => `<li><div class="line static"><span class="line-text">${esc(m.name)}${m.id === t.member?.id ? " (you)" : ""}</span><span class="tag">${esc(m.role)}</span>${
            m.id === t.member?.id ? "" : `<button type="button" class="linkish small" data-remove="${esc(m.id)}" data-name="${esc(m.name)}">Remove</button>`
          }</div></li>`,
        )
        .join("")}</ul>`;
      host.querySelectorAll("[data-remove]").forEach((b) =>
        b.addEventListener("click", async () => {
          if (!(await askConfirm(`Remove ${b.dataset.name} from the team? Their access stops right away.`, { confirmLabel: "Remove" }))) return;
          try {
            await apiUnscoped("/api/team/members/remove", { method: "POST", body: JSON.stringify({ id: b.dataset.remove }) });
          } catch (err) {
            notify(err.message || err, "error");
          }
          paintMembers();
        }),
      );
    } catch (err) {
      host.innerHTML = `<p class="note">${esc(err.message || err)}</p>`;
    }
  };
  $("#teamInviteBtn")?.addEventListener("click", async () => {
    try {
      const r = await apiUnscoped("/api/team/invite", { method: "POST", body: JSON.stringify({ role: $("#teamInviteAdmin")?.checked ? "admin" : "member" }) });
      $("#teamInviteOut").innerHTML = `<p class="note">Send this to your teammate. It works once and expires ${esc(formatDateTime(r.expires_at))}. They can also paste the address and invite into the Team page.</p>${teamCmd(`amem team join ${r.url} ${r.code}`)}`;
      bindCopyButtons($("#teamInviteOut"));
    } catch (err) {
      notify(err.message || err, "error");
    }
  });
  paintReview();
  paintMembers();
}

function bindCopyButtons(root) {
  root.querySelectorAll("[data-copy]").forEach((b) =>
    b.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(b.dataset.copy);
        b.textContent = "Copied";
      } catch {
        notify(b.dataset.copy);
      }
    }),
  );
}

/* ---- Command palette (Cmd/Ctrl+K): jump to a page, scope, fact, task or skill ---- */
const palette = { open: false, items: [], index: 0, loading: false };

function paletteStaticItems() {
  const pages = TABS.map((t) => ({ type: "Page", label: tabTitle(t), run: () => setTab(t) }));
  const sections = SETTINGS_SECTIONS.map((sec) => ({
    type: "Settings",
    label: sec.label,
    run: () => {
      if (state.tab === "settings" && $("#settingsSubnav")) openSettingsSection(sec.id);
      else {
        state.settingsSection = sec.id;
        setTab("settings");
      }
    },
  }));
  return [...pages, ...sections];
}

function paletteResults(query) {
  const q = String(query || "").trim().toLowerCase();
  const has = (text) => String(text || "").toLowerCase().includes(q);
  const out = paletteStaticItems().filter((i) => !q || has(i.label));
  const entries = buildScopeEntries(listedRepos(), { pinned: loadPinnedScopes() });
  const scopes = [
    { type: "Scope", label: "All memory", sub: "Everything amem remembers", run: () => chooseScope("__all__") },
    ...entries
      .filter((e) => (q ? has(e.label) || has(e.path) : e.section !== "temporary"))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.facts - a.facts)
      .map((e) => ({ type: "Scope", label: e.label, sub: e.pathShort, run: () => chooseScope(e.value) })),
  ].filter((i) => !q || has(i.label) || has(i.sub));
  out.push(...scopes.slice(0, q ? 8 : 5));
  if (q.length >= 2) {
    out.push(
      ...(state.skills || [])
        .filter((sk) => has(sk.name) || has(sk.description))
        .slice(0, 6)
        .map((sk) => ({
          type: "Skill",
          label: sk.name,
          sub: cleanLine(sk.description || "", 80),
          run: () => {
            state.openSkill = sk.name;
            setTab("skills");
          },
        })),
    );
    out.push(
      ...(state.tasks || [])
        .filter((t) => has(t.title) || has(t.body))
        .slice(0, 6)
        .map((t) => ({
          type: "Task",
          label: cleanLine(t.title, 90),
          sub: `${t.status}${t.repo_name ? ` · ${prettyRepoName(t.repo_name)}` : ""}`,
          run: () => {
            state.taskProject = "";
            state.focusTaskId = t.id;
            if (t.status === "done") state.tasksDoneOpen = true;
            setTab("tasks");
          },
        })),
    );
    const facts = (state.graph?.claims || []).filter((c) => has(c.text)).slice(0, 8);
    out.push(
      ...facts.map((c) => ({
        type: "Fact",
        label: cleanLine(c.text, 90),
        sub: state.brainAll ? memoryLabel(c.repo_id) : c.kind,
        run: () => {
          state.brainFilter = "files";
          state.selectedNode = { type: "claim", id: c.id, detail: c };
          setTab("memory");
        },
      })),
    );
  }
  return out.slice(0, 40);
}

/** Facts, tasks and skills are loaded once in the background the first time the palette opens. */
async function paletteLoadData() {
  if (palette.loading) return;
  palette.loading = true;
  const jobs = [];
  if (!state.graph) jobs.push(refreshGraph().catch(() => {}));
  if (!state.tasks) jobs.push(apiUnscoped("/api/tasks?scope=all&include_done=1").then((d) => { state.tasks = state.tasks || d.tasks || []; }).catch(() => {}));
  if (!state.skills?.length) jobs.push(refreshSkills().catch(() => {}));
  await Promise.all(jobs);
  palette.loading = false;
  if (palette.open) paintPalette();
}

function paintPalette() {
  const list = $("#cmdkList");
  if (!list) return;
  palette.items = paletteResults($("#cmdkInput")?.value || "");
  palette.index = Math.min(palette.index, Math.max(0, palette.items.length - 1));
  list.innerHTML = palette.items.length
    ? palette.items
        .map(
          (item, i) => `<div class="cmdk-item${i === palette.index ? " active" : ""}" role="option" id="cmdk-${i}" aria-selected="${i === palette.index}" data-i="${i}">
            <span class="cmdk-type">${esc(item.type)}</span>
            <span class="cmdk-label">${esc(item.label)}</span>
            ${item.sub ? `<span class="cmdk-sub">${esc(item.sub)}</span>` : ""}
          </div>`,
        )
        .join("")
    : `<p class="cmdk-empty">${palette.loading ? "Loading facts, tasks and skills…" : "No matches. Try a page name, a project, or words from a fact."}</p>`;
  $("#cmdkInput")?.setAttribute("aria-activedescendant", palette.items.length ? `cmdk-${palette.index}` : "");
  list.querySelector(".cmdk-item.active")?.scrollIntoView({ block: "nearest" });
}

function setPaletteOpen(open) {
  const root = $("#cmdk");
  if (!root) return;
  palette.open = open;
  root.classList.toggle("hidden", !open);
  if (open) {
    palette.index = 0;
    const input = $("#cmdkInput");
    if (input) input.value = "";
    paintPalette();
    input?.focus();
    paletteLoadData();
  }
}

function runPaletteItem(i) {
  const item = palette.items[i];
  if (!item) return;
  setPaletteOpen(false);
  item.run();
}

document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
    e.preventDefault();
    setPaletteOpen(!palette.open);
  } else if (palette.open && e.key === "Escape") {
    e.preventDefault();
    setPaletteOpen(false);
  }
});
$("#cmdkInput")?.addEventListener("input", () => {
  palette.index = 0;
  paintPalette();
});
$("#cmdkInput")?.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const n = palette.items.length;
    if (!n) return;
    palette.index = (palette.index + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
    paintPalette();
  } else if (e.key === "Enter") {
    e.preventDefault();
    runPaletteItem(palette.index);
  }
});
$("#cmdkList")?.addEventListener("click", (e) => {
  const row = e.target.closest("[data-i]");
  if (row) runPaletteItem(Number(row.dataset.i));
});
$("#cmdk")?.addEventListener("mousedown", (e) => {
  if (e.target.id === "cmdk") setPaletteOpen(false);
});
$("#cmdkOpenBtn")?.addEventListener("click", () => setPaletteOpen(true));

/** Activity is its own live page; it runs inside the normal shell so the sidebar stays. */
function renderActivity() {
  const main = $("#main");
  setMainMode("page");
  renderPageInsight();
  if (main.querySelector("#activityFrame")) return;
  main.innerHTML = `<section class="activity-page"><iframe id="activityFrame" class="activity-frame" src="/activity?embed=1" title="Live activity"></iframe></section>`;
}

async function render() {
  const seq = renderSeq + 1;
  document.title = `${tabTitle()} · amem`;
  try {
    await renderTab();
  } catch (e) {
    // Never leave the previous page on screen when the new one fails to draw.
    if (seq !== renderSeq) return;
    setMainMode("page");
    renderPageInsight();
    $("#main").innerHTML = `<section class="hero"><div class="hero-inner"><h1>${esc(tabTitle())}</h1><p>${esc(e?.message || e)}</p><button class="btn" id="retryRender" type="button">Try again</button></div></section>`;
    $("#retryRender")?.addEventListener("click", () => render());
  }
}

async function renderTab() {
  mountVaultIn(null);
  const seq = ++renderSeq;
  const stale = () => seq !== renderSeq;
  fillRepoSelect();
  paintVault();
  try {
    await refreshStatus();
  } catch (e) {
    if (stale()) return;
    await refreshVault();
    if (/encrypted|unlock|Passphrase/i.test(String(e.message))) {
      setMainMode("page");
      $("#main").innerHTML = `<section class="page"><div class="hero-inner"><h1>Locked</h1><p>Enter your passphrase below to unlock. Memory never left this machine.</p></div><div id="lockedVaultSlot"></div></section>`;
      renderPageInsight();
      mountVaultIn($("#lockedVaultSlot"));
      return;
    }
    throw e;
  }
  if (stale()) return;
  fillRepoSelect();
  if (state.tab === "welcome") {
    renderWelcome();
  } else if (state.tab === "settings") {
    try {
      await loadScan();
    } catch (e) {
      if (!stale()) notify(e.message);
    }
    if (stale()) return;
    fillRepoSelect();
    renderSetup();
  } else if (state.tab === "memory") {
    await refreshGraph();
    if (stale()) return;
    try {
      renderBrain();
    } catch (e) {
      setMainMode("page");
      $("#main").innerHTML = `<section class="hero"><div class="hero-inner"><h1>Memory</h1><p>${esc(e.message || e)}</p><button class="btn" id="retryBrain" type="button">Try again</button></div></section>`;
      $("#retryBrain")?.addEventListener("click", () => setTab("memory"));
    }
  } else if (state.tab === "dashboard") {
    stopAllViz();
    await Promise.all([
      refreshGraph().catch(() => {
        state.graph = emptyGraph(state.brainAll ? "all" : "current");
      }),
      refreshUsage(statsScope(), state.statsDays || 30).catch(() => {
        state.usage = null;
      }),
      refreshTasks().catch(() => {
        state.tasks = state.tasks || [];
      }),
    ]);
    if (stale()) return;
    renderDashboard();
  } else if (state.tab === "tasks") {
    stopAllViz();
    try {
      await refreshTasks();
    } catch (e) {
      if (!stale()) {
        setMainMode("page");
        $("#main").innerHTML = `<section class="hero"><div class="hero-inner"><h1>Tasks</h1><p>${esc(e.message || e)}</p></div></section>`;
        renderPageInsight();
      }
      return;
    }
    if (stale()) return;
    renderTasks();
  } else if (state.tab === "team") {
    stopAllViz();
    await refreshTeam();
    if (stale()) return;
    renderTeam();
  } else if (state.tab === "activity") {
    stopAllViz();
    renderActivity();
  } else if (state.tab === "skills") {
    stopAllViz();
    try {
      await refreshSkills();
    } catch (e) {
      if (!stale()) {
        setMainMode("page");
        $("#main").innerHTML = `<section class="hero"><div class="hero-inner"><h1>Skills</h1><p>${esc(e.message || e)}</p></div></section>`;
        renderPageInsight();
      }
      return;
    }
    if (stale()) return;
    renderSkills();
  } else {
    stopAllViz();
    try {
      await refreshUsage(statsScope(), state.statsDays || 30);
    } catch {
      state.usage = null;
    }
    try {
      await refreshGraph();
    } catch {
      /* analytics can still show usage without graph */
    }
    if (stale()) return;
    renderAnalytics();
  }
}

document.querySelectorAll("button[data-tab]").forEach((b) => {
  b.addEventListener("click", () => setTab(b.dataset.tab));
});
$("#brandBtn")?.addEventListener("click", () => setTab(isPaidLicense() ? "dashboard" : "welcome"));

$("#brainSearch")?.addEventListener("input", (e) => {
  if (state.tab !== "memory") return;
  state.brainSearch = e.target.value;
  paintBrain();
});
$("#tryRetrievalBtn")?.addEventListener("click", async () => {
  if (state.tab !== "memory") return;
  const q = String($("#brainSearch")?.value || state.brainSearch || "").trim();
  if (!q) {
    notify("Type a query in the search box first.");
    return;
  }
  state.brainSearch = q;
  state.showdownOpen = true;
  state.showdownQuery = q;
  renderBrain();
  const input = $("#showdownQuery");
  if (input) input.value = q;
  await runRetrievalShowdown();
  try {
    const packet = await api("/api/context", {
      method: "POST",
      body: JSON.stringify({ query: q }),
    });
    const n = Array.isArray(packet?.claims) ? packet.claims.length : 0;
    noteContextHit();
    const el = $("#showdownResult");
    if (el && n >= 0) {
      const note = document.createElement("p");
      note.className = "note";
      note.textContent = `Live amem_context would return ${n} claim${n === 1 ? "" : "s"} for this query (same path MCP uses).`;
      el.prepend(note);
    }
  } catch {
    /* showdown result is enough */
  }
});
document.querySelectorAll("#topMore .menu-item").forEach((el) => {
  if (el.tagName === "BUTTON") el.addEventListener("click", () => $("#topMore")?.removeAttribute("open"));
});
document.addEventListener("click", (e) => {
  if (!e.target.closest("#topMore")) $("#topMore")?.removeAttribute("open");
});
$("#showdownToggle")?.addEventListener("click", () => {
  if (state.tab !== "memory") return;
  state.showdownOpen = !state.showdownOpen;
  if (!state.showdownOpen) clearRetrievalShowdown();
  renderBrain();
});
$("#autoApplyAll")?.addEventListener("change", async (e) => {
  if (state.tab !== "memory") return;
  const on = Boolean(e.target.checked);
  try {
    const result = await apiUnscoped("/api/prefs", {
      method: "POST",
      body: JSON.stringify({ autoApplyAll: on }),
    });
    state.prefs = { autoApplyAll: result.autoApplyAll };
    await refreshGraph();
    renderBrain();
  } catch (err) {
    e.target.checked = !on;
    notify(err.message);
  }
});
$("#rulesSyncBtn")?.addEventListener("click", async () => {
  if (state.tab !== "memory") return;
  try {
    const result = await api("/api/rules/sync", { method: "POST", body: "{}" });
    notify(`Wrote ${result.pinned} pinned facts to ${result.path}`);
  } catch (err) {
    notify(err.message);
  }
});

$("#scopeBtn")?.addEventListener("click", () => setScopeOpen($("#scopePop")?.classList.contains("hidden")));
$("#scopeSearch")?.addEventListener("input", paintScopeList);
$("#scopeSearch")?.addEventListener("keydown", (e) => {
  const rows = [...document.querySelectorAll("#scopeList .scope-row")];
  if (e.key === "Escape") {
    setScopeOpen(false);
    $("#scopeBtn")?.focus();
  } else if (e.key === "Enter" && rows[0]) {
    e.preventDefault();
    chooseScope(rows[0].dataset.scope);
  } else if (e.key === "ArrowDown" && rows[0]) {
    e.preventDefault();
    rows[0].focus();
  }
});
$("#scopeList")?.addEventListener("keydown", (e) => {
  const rows = [...document.querySelectorAll("#scopeList .scope-row")];
  const i = rows.indexOf(document.activeElement);
  if (e.key === "ArrowDown") {
    e.preventDefault();
    rows[Math.min(rows.length - 1, i + 1)]?.focus();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    if (i <= 0) $("#scopeSearch")?.focus();
    else rows[i - 1]?.focus();
  } else if (e.key === "Enter" && i >= 0) {
    e.preventDefault();
    chooseScope(rows[i].dataset.scope);
  } else if (e.key === "Escape") {
    setScopeOpen(false);
    $("#scopeBtn")?.focus();
  }
});
$("#scopeList")?.addEventListener("click", (e) => {
  const pin = e.target.closest("[data-pin]");
  if (pin) {
    e.stopPropagation();
    togglePinnedScope(pin.dataset.pin);
    paintScopeList();
    return;
  }
  const toggle = e.target.closest("[data-toggle-temp]");
  if (toggle) {
    try {
      localStorage.setItem(TEMP_OPEN_STORAGE, tempSectionOpen() ? "0" : "1");
    } catch {
      /* storage blocked */
    }
    paintScopeList();
    return;
  }
  const row = e.target.closest("[data-scope]");
  if (row) chooseScope(row.dataset.scope);
});
document.addEventListener("click", (e) => {
  if (!e.target.closest("#scopePicker")) setScopeOpen(false);
});

$("#addRepoBtn")?.addEventListener("click", () => setAddPanel(true));
$("#vaultCloseBtn")?.addEventListener("click", () => {
  if ($("#vaultPanel")?.classList.contains("in-settings")) return;
  $("#vaultPanel")?.classList.add("hidden");
});
$("#vaultPass")?.addEventListener("input", paintVaultPassButtons);
$("#vaultPassToggle")?.addEventListener("click", (e) => {
  const show = $("#vaultPass")?.type === "password";
  for (const id of ["#vaultPass", "#vaultPassConfirm"]) {
    const input = $(id);
    if (input) input.type = show ? "text" : "password";
  }
  const btn = e.currentTarget;
  btn.setAttribute("aria-pressed", String(show));
  btn.setAttribute("aria-label", show ? "Hide passphrase" : "Show passphrase");
  btn.title = btn.getAttribute("aria-label");
});
$("#vaultPassConfirm")?.addEventListener("input", paintVaultPassButtons);
$("#vaultBackupBtn")?.addEventListener("click", (e) =>
  vaultAction("/api/vault/backup", {}, {
    button: e.currentTarget,
    busy: "Backing up…",
    clearPassphrase: false,
    success: (r) =>
      `Backed up${r.encrypted ? " (encrypted)" : ""}: ${String(r.path || r.file || "").split("/").pop() || "done"}.` +
      (r.pruned ? ` Removed ${r.pruned} old backup${r.pruned === 1 ? "" : "s"} (${formatBytes(r.bytesFreed)}).` : ""),
  }),
);
$("#vaultLockBtn")?.addEventListener("click", (e) =>
  vaultAction("/api/vault/lock", {}, { button: e.currentTarget, busy: "Locking…", success: "Memory is encrypted and locked." }),
);
$("#vaultUnlockBtn")?.addEventListener("click", (e) =>
  vaultAction("/api/vault/unlock", {}, { button: e.currentTarget, busy: "Unlocking…", success: "Unlocked." }),
);
$("#vaultHour")?.addEventListener("change", (e) => {
  e.currentTarget.dataset.touched = "1";
  paintVault();
});
$("#vaultScheduleBtn")?.addEventListener("click", async (e) => {
  const hour = Number($("#vaultHour")?.value);
  const h = Number.isFinite(hour) ? hour : 3;
  const res = await vaultAction("/api/vault/backup/schedule", { hour: h }, {
    button: e.currentTarget,
    busy: "Saving…",
    sendPassphrase: false,
    clearPassphrase: false,
    success: `Daily backup at ${hourLabel(h)}.`,
  });
  if (res) delete $("#vaultHour").dataset.touched;
  paintVault();
});
$("#vaultUnscheduleBtn")?.addEventListener("click", async (e) => {
  const button = e.currentTarget;
  if (!(await askConfirm("Turn off daily backups? Existing backups are kept, but no new ones are made until you turn this back on.", { confirmLabel: "Turn off backups" }))) return;
  await vaultAction("/api/vault/backup/unschedule", {}, {
    button,
    busy: "Turning off…",
    sendPassphrase: false,
    clearPassphrase: false,
    success: "Daily backup turned off.",
  });
});
$("#vaultRestorePick")?.addEventListener("change", (e) => {
  $("#vaultRestorePath")?.classList.toggle("hidden", e.currentTarget.value !== "__other__");
});
function vaultRestoreTarget() {
  const pick = $("#vaultRestorePick")?.value;
  return pick === "__other__" ? $("#vaultRestorePath")?.value?.trim() || "" : pick || "";
}
$("#vaultRestoreBtn")?.addEventListener("click", async (e) => {
  const file = vaultRestoreTarget();
  if (!file) {
    vaultMessage("Choose a backup, or enter the path to a backup file.", "error");
    return;
  }
  const encrypted = file.endsWith(".enc");
  if (encrypted && !vaultPassphrase()) {
    vaultMessage("This backup is encrypted: enter its passphrase under Encryption first.", "error");
    return;
  }
  const ok = await askConfirm(
    `Replace your current memory with ${file.split("/").pop()}? A safety copy of the current memory is saved to the backups folder first.`,
    { confirmLabel: "Replace memory" },
  );
  if (!ok) return;
  await vaultAction("/api/vault/restore", { file }, {
    button: e.currentTarget,
    busy: "Restoring…",
    success: (r) => `Restored ${file.split("/").pop()}${r.safetyCopy ? `. Previous memory saved as ${String(r.safetyCopy).split("/").pop()}` : ""}.`,
  });
});
$("#renameWsBtn")?.addEventListener("click", () => {
  renameWorkspaceUi(matchBoundRepo() || state.status?.repo);
});
$("#addRepoCancel")?.addEventListener("click", () => setAddPanel(false));
$("#addRepoGo")?.addEventListener("click", () => openAddedPath());
$("#addRepoPath")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") openAddedPath();
});

document.querySelectorAll("button[data-tab]").forEach((b) => {
  b.classList.toggle("active", b.dataset.tab === state.tab);
});

refreshTeam();
refreshStatus()
  .then(render)
  .catch((e) => {
    $("#main").innerHTML = `<section class="hero"><div class="hero-inner"><h1>amem</h1><p>${e.message}</p></div></section>`;
  });

setInterval(async () => {
  const before = listedRepos()
    .map((r) => r.id)
    .sort()
    .join(",");
  try {
    await refreshRepos();
  } catch {
    return;
  }
  const after = listedRepos()
    .map((r) => r.id)
    .sort()
    .join(",");
  if (after !== before) fillRepoSelect();
}, 3000);

