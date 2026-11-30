// scripts/init.js - MST Core v14.2.2
// Fixes applied:
//   - Unified getState/setState: game.mst API now delegates to the shared
//     implementations in tracker-app.js, eliminating divergent cache/write-guard.
//   - Migration guard now uses isPrimaryActiveGM() to prevent multi-client races.
//   - remoteOpenRequest TTL: payloads older than 60 s are silently ignored,
//     preventing auto-open on late-joining clients from a prior session.
//   - Shared PF2e level-based default DCs with difficulty adjustments.

import { registerSubsystem, getSubsystem, listSubsystems, describeSubsystemContract, registerTabPanel, listTabPanels } from "./registry.js";
import { MST } from "./constants.js";
import { MuertesSubsystemTrackerApp, secretSkillRoll, updateUserUITab } from "./tracker-app.js";
import { initializeStateSocket } from "./state-store.js";
import { migrateState } from "./schema.js";
// Shared state helpers - the single authoritative implementation used by both
// the app internally and the public game.mst API.
import { getState as _getState, setState as _setState, updateState as _updateState, updateTabState as _updateTabState } from "./tracker-app.js";

// ---------------------------------------------------------------------------
// Public API wrappers (game.mst)
// ---------------------------------------------------------------------------

async function mstGetState(options) {
  return _getState(options);
}

async function mstSetState(next) {
  return _setState(next);
}

async function mstUpdateState(updater) {
  if (typeof updater !== "function") return { changed: false, state: await _getState() };
  return _updateState(updater);
}

async function mstUpdateTab(tabId, updater, options) {
  if (!tabId || typeof updater !== "function") return false;
  return _updateTabState(tabId, updater, options);
}

const PF2E_LEVEL_DCS = Object.freeze([14, 15, 16, 18, 19, 20, 22, 23, 24, 26, 27, 28, 30, 31, 32, 34, 35, 36, 38, 39, 40, 42, 44, 46, 48, 50]);
const PF2E_DC_ADJUSTMENTS = Object.freeze({ incrediblyEasy: -10, veryEasy: -5, easy: -2, normal: 0, hard: 2, veryHard: 5, incrediblyHard: 10 });

function actorLevel(actor) {
  const value = Number(actor?.level ?? actor?.system?.details?.level?.value ?? actor?.system?.details?.level);
  return Number.isFinite(value) ? value : null;
}

function mstGetDefaultDC() {
  if ((game.system?.id ?? "") !== "pf2e") return null;
  const mode = String(game.settings.get(MST.ID, "defaultDcMode") ?? "manual");
  if (mode === "manual") return null;
  let level = Number(game.settings.get(MST.ID, "defaultDcLevel") ?? 1);
  if (mode === "party") {
    const assigned = (game.users?.contents ?? [])
      .filter((user) => user?.active && !user?.isGM && user?.character)
      .map((user) => actorLevel(user.character))
      .filter(Number.isFinite);
    const party = assigned.length
      ? assigned
      : (game.actors?.contents ?? []).filter((actor) => actor?.type === "party").flatMap((actor) =>
          (actor?.members ?? actor?.system?.details?.members ?? []).map((member) => actorLevel(member?.actor ?? member)).filter(Number.isFinite));
    if (party.length) level = Math.round(party.reduce((sum, value) => sum + value, 0) / party.length);
  }
  level = Math.max(0, Math.min(25, Math.round(Number.isFinite(level) ? level : 1)));
  const difficulty = String(game.settings.get(MST.ID, "defaultDcDifficulty") ?? "normal");
  return PF2E_LEVEL_DCS[level] + (PF2E_DC_ADJUSTMENTS[difficulty] ?? 0);
}

function mstRerenderAll() {
  try {
    if (_mstApp?.rendered) {
      if (typeof _mstApp._rerenderKeepScroll === "function") _mstApp._rerenderKeepScroll();
      else {
        try { _mstApp.render({ force: true, focus: false }); }
        catch (_) { _mstApp.render(true, { focus: false }); }
      }
    }
    for (const w of Object.values(ui?.windows ?? {})) {
      if (w && w !== _mstApp && w?.constructor?.name === "MuertesSubsystemTrackerApp") {
        if (typeof w._rerenderKeepScroll === "function") w._rerenderKeepScroll();
        else w.render(false);
      }
    }
  } catch (_) {}
}

// Expose API as early as possible (module evaluation order-safe).
try {
  const api = {
    registerSubsystem,
    getSubsystem,
    listSubsystems,
    describeSubsystemContract,
    registerTabPanel,
    listTabPanels,
    getState: mstGetState,
    setState: mstSetState,
    updateState: mstUpdateState,
    updateTab: mstUpdateTab,
    updateTabState: mstUpdateTab,
    rollCheck: secretSkillRoll,
    updateUserUITab,
    getDefaultDC: mstGetDefaultDC,
    dcByLevel: (level, difficulty = "normal") => {
      const safeLevel = Math.max(0, Math.min(25, Math.round(Number(level) || 0)));
      return PF2E_LEVEL_DCS[safeLevel] + (PF2E_DC_ADJUSTMENTS[difficulty] ?? 0);
    },
    rerenderAll: mstRerenderAll,
  };
  globalThis.__MST_API__ = api;
  if (typeof game !== "undefined") game.mst = api;
} catch (err) {
  console.error("[MST] Failed to expose core API", err);
}

// ---------------------------------------------------------------------------
// App singleton
// ---------------------------------------------------------------------------

let _mstApp = null;
let _mstLastRemoteOpenRequest = null;

function getTrackerApp() {
  const renderStates = foundry?.applications?.api?.ApplicationV2?.RENDER_STATES;
  const root = _mstApp?.element instanceof HTMLElement ? _mstApp.element : _mstApp?.element?.[0];
  const isClosed = renderStates && _mstApp && (_mstApp._state === renderStates.CLOSED || _mstApp._state === renderStates.CLOSING);
  const isDestroyed = _mstApp && (_mstApp._destroyed === true || _mstApp.destroyed === true);
  const isDetached = Boolean(root && !document.body.contains(root));
  const isDead = _mstApp && (!root || isDestroyed || isClosed || isDetached);
  if (!_mstApp || isDead) _mstApp = new MuertesSubsystemTrackerApp();
  return _mstApp;
}

// ---------------------------------------------------------------------------
// Remote open request
// ---------------------------------------------------------------------------

// Ignore world-setting payloads older than this many milliseconds so players
// who join a session do not have the tracker forced open from a prior session.
const REMOTE_OPEN_TTL_MS = 60_000;

async function handleRemoteOpenRequest(payload) {
  try {
    if (!payload || typeof payload !== "object") return;
    const senderId = String(payload.senderId ?? "");
    const requestId = String(payload.requestId ?? "");
    if (!senderId || !requestId) return;

    const sender = game.users?.get(senderId);
    if (!sender?.isGM) return;
    if (senderId === game.user?.id) return;

    // TTL guard: ignore stale payloads from previous sessions.
    const openedAt = Number(payload.openedAt ?? 0);
    if (openedAt && (Date.now() - openedAt) > REMOTE_OPEN_TTL_MS) return;

    const key = `${senderId}:${requestId}`;
    if (_mstLastRemoteOpenRequest === key) return;
    _mstLastRemoteOpenRequest = key;

    const tabKey = (typeof payload.tabKey === "string" && payload.tabKey) ? payload.tabKey : null;

    if (game.settings.get(MST.ID, "debug")) {
      ui.notifications?.info?.("MST: Received Open for Players request.");
    }

    await openTrackerApp({ force: true, tabKey });
  } catch (err) {
    console.error("[MST] Failed to handle remote open request", err, payload);
    if (game.settings.get(MST.ID, "debug")) {
      ui.notifications?.error?.("MST: Open for Players failed on this client. See console.");
    }
  }
}

// ---------------------------------------------------------------------------
// Hooks: init
// ---------------------------------------------------------------------------

Hooks.once("init", () => {
  game.mst = (globalThis.__MST_API__ ?? game.mst);

  game.settings.register(MST.ID, "debug", {
    name: "Debug Logging",
    hint: "Enable verbose MST console logs (useful for diagnosing UI jumping or dead buttons).",
    scope: "client",
    config: true,
    type: Boolean,
    default: false,
  });

  game.settings.register(MST.ID, "state", {
    name: "Subsystem Tracker State",
    hint: "Internal storage for Muerte's SubSystem Tracker.",
    scope: "world",
    config: false,
    type: Object,
    default: { schemaVersion: MST.SCHEMA_VERSION, tabs: [] },
    onChange: (value) => {
      try {
        // Always invalidate, including remote writes arriving near a local save.
        try { delete globalThis.__MST_STATE_CACHE__; } catch (_) { globalThis.__MST_STATE_CACHE__ = null; }
        const m = globalThis.__MST_LAST_STATE_WRITE__;
        if (m?.userId === game.user?.id && m.key === JSON.stringify(value)) return;

        if (_mstApp?.rendered) {
          if (typeof _mstApp._rerenderKeepScroll === "function") _mstApp._rerenderKeepScroll();
          else {
            try { _mstApp.render({ force: true, focus: false }); }
            catch (_) { _mstApp.render(true, { focus: false }); }
          }
        }
      } catch (_) {}
    },
  });

  game.settings.register(MST.ID, "playersCanOpen", {
    name: "Allow Players to Open SubSystem Tracker",
    hint: "If enabled, non-GM players can open the tracker (view-only unless editing is enabled).",
    scope: "world",
    config: true,
    type: Boolean,
    default: false,
  });

  game.settings.register(MST.ID, "playersCanEdit", {
    name: "Allow Players to Edit SubSystem Tracker",
    hint: "If enabled, players can change tracker data. Usually leave this OFF.",
    scope: "world",
    config: true,
    type: Boolean,
    default: false,
  });

  if ((game.system?.id ?? "").toString() === "pf2e") {
    game.settings.register(MST.ID, "defaultDcMode", {
      name: "Default DC Source",
      hint: "Manual keeps DC fields required. Party Level uses the rounded average level of active players' assigned characters (falling back to a Party actor). Fixed Level uses the level below. A typed DC always overrides this default.",
      scope: "world", config: true, type: String, default: "manual",
      choices: { manual: "Manual DCs only", party: "Active party level", fixed: "Fixed level" },
    });
    game.settings.register(MST.ID, "defaultDcLevel", {
      name: "Default DC Fixed Level",
      hint: "Level used when Default DC Source is Fixed Level (0Ã¢â‚¬â€œ25).",
      scope: "world", config: true, type: Number, default: 1, range: { min: 0, max: 25, step: 1 },
    });
    game.settings.register(MST.ID, "defaultDcDifficulty", {
      name: "Default DC Difficulty",
      hint: "Applies the GM Core difficulty adjustment to the level-based default DC.",
      scope: "world", config: true, type: String, default: "normal",
      choices: { incrediblyEasy: "Incredibly easy (-10)", veryEasy: "Very easy (-5)", easy: "Easy (-2)", normal: "Normal (+0)", hard: "Hard (+2)", veryHard: "Very hard (+5)", incrediblyHard: "Incredibly hard (+10)" },
    });
    game.settings.register(MST.ID, "enableStarfinderSkills", {
      name: "Enable Starfinder Skills in PF2e",
      hint: "Adds Computers and Piloting to MST skill pickers in Pathfinder 2e worlds. Starfinder 2e worlds always include these skills.",
      scope: "world",
      config: true,
      type: Boolean,
      default: false,
    });
  }

  game.settings.register(MST.ID, "remoteOpenRequest", {
    name: "Remote Open Request",
    hint: "Internal relay for opening the tracker on player clients.",
    scope: "world",
    config: false,
    type: Object,
    default: {},
    onChange: (value) => {
      handleRemoteOpenRequest(value);
    },
  });

  foundry.applications.handlebars.loadTemplates([
    `modules/${MST.ID}/templates/tracker-app.hbs`,
    `modules/${MST.ID}/templates/partials/home.hbs`,
    `modules/${MST.ID}/templates/partials/export-import-dialog.hbs`,
  ]);
});

// ---------------------------------------------------------------------------
// Hooks: ready - migration (primary GM only), socket, journal button
// ---------------------------------------------------------------------------

function isPrimaryActiveGM() {
  const activeGMs = (game.users?.contents ?? [])
    .filter((u) => u?.active && u?.isGM)
    .sort((a, b) => String(a.id ?? "").localeCompare(String(b.id ?? "")));
  return activeGMs.length > 0 && activeGMs[0].id === game.user?.id;
}

Hooks.once("ready", async () => {
  try {
    mstRunLockGuard();

    // Only the primary active GM migrates world state. This prevents concurrent
    // clients from racing to write the same migrated value.
    if (!isPrimaryActiveGM()) return;

    const current = game.settings.get(MST.ID, "state");
    const { state: migrated, changed } = migrateState(current);
    if (changed) await game.settings.set(MST.ID, "state", migrated);
  } catch (err) {
    console.error("[MST] State migration failed", err);
  }
});

Hooks.once("ready", () => {
  initializeStateSocket();
  try {
    game.socket?.on?.(`module.${MST.ID}`, async (payload) => {
      if (!payload || payload.action !== "mst-open-tracker") return;

      const senderId = payload.senderId;
      const sender = senderId ? game.users?.get(senderId) : null;
      if (!sender?.isGM) return;

      const tabKey = (payload.tabKey ?? null);

      try {
        await handleRemoteOpenRequest({ ...payload, tabKey, requestId: String(payload.requestId ?? ""), senderId });
      } catch (err) {
        console.error("[MST] Failed to open tracker from GM socket request", err, payload);
        if (game.settings.get(MST.ID, "debug")) {
          ui.notifications?.error?.("MST: Open for Players failed on this client. See console.");
        }
      }
    });

    handleRemoteOpenRequest(game.settings.get(MST.ID, "remoteOpenRequest"));
  } catch (err) {
    console.error("[MST] Socket listener init failed", err);
  }
});

// ---------------------------------------------------------------------------
// Lock guard
// ---------------------------------------------------------------------------

function mstRunLockGuard() {
  try {
    const guard = MST?.LOCK_GUARD;
    if (!guard) return;

    const coreId = MST.ID;
    const minCore = guard.MIN_CORE;
    const minAddons = guard.MIN_ADDONS ?? {};
    const issues = [];
    const rows = [];

    function check(id, min) {
      const mod = game.modules?.get(id);
      const cur = mod?.version ?? null;
      const title = mod?.title ?? id;
      const isCore = id === coreId;
      let status = "ok";

      if (!mod) {
        status = isCore ? "missing" : "not-installed";
        if (isCore) issues.push(`[MST][LOCK] Missing module: ${id}`);
      } else if (!mod.active) {
        status = "inactive";
      } else if (min && foundry?.utils?.isNewerVersion?.(min, cur ?? "0.0.0")) {
        status = "outdated";
        issues.push(`[MST][LOCK] Outdated ${id}: running ${cur} (min ${min})`);
      }

      rows.push({ id, title, cur, min: min ?? "-", active: !!mod?.active, status });
    }

    check(coreId, minCore);
    for (const [id, min] of Object.entries(minAddons)) check(id, min);

    console.groupCollapsed?.("[MST][LOCK] Version guard");
    console.table?.(rows);
    for (const msg of issues) console.warn(msg);
    console.groupEnd?.();

    if (issues.length && game.user?.isGM) {
      ui?.notifications?.warn?.("MST version guard: one or more modules are missing/outdated. Check console for details.");
      try { globalThis.__MST_LOCK_BLOCK__ = issues.slice(); } catch (_) {}
    } else {
      try { delete globalThis.__MST_LOCK_BLOCK__; } catch (_) {}
    }
  } catch (err) {
    console.error("[MST][LOCK] Guard failed", err);
  }
}

// ---------------------------------------------------------------------------
// Open tracker
// ---------------------------------------------------------------------------

async function openTrackerApp({ force = false, tabKey = null } = {}) {
  const canOpen = force || game.user.isGM || game.settings.get(MST.ID, "playersCanOpen");

  if (globalThis.__MST_LOCK_BLOCK__?.length) {
    ui.notifications.warn("MST version guard: one or more modules are missing/outdated. Tracker opening allowed for cleanup/testing. See console for details.");
  }

  if (!canOpen) {
    ui.notifications.warn("Only a GM can open the SubSystem Tracker (or enable player access in Module Settings).");
    return;
  }

  const app = getTrackerApp();
  if (tabKey) app.activeTab = tabKey;
  try {
    await app.render({ force: true, focus: true });
  } catch (_) {
    await app.render(true, { focus: true });
  }
  try { app.bringToFront?.(); } catch (_) {}
  return app;
}

// ---------------------------------------------------------------------------
// Journal sidebar button
// ---------------------------------------------------------------------------

function getRoot(html, app) {
  if (html instanceof HTMLElement) return html;
  if (Array.isArray(html) && html[0] instanceof HTMLElement) return html[0];
  if (html?.[0] instanceof HTMLElement) return html[0];
  if (app?.element instanceof HTMLElement) return app.element;
  if (Array.isArray(app?.element) && app.element[0] instanceof HTMLElement) return app.element[0];
  return null;
}

function findBottomMount(root) {
  const footer = root.querySelector(".directory-footer");
  if (footer) return footer;

  const list = root.querySelector(".directory-list");
  if (list?.parentElement) {
    let mount = root.querySelector(".mst-journal-bottom");
    if (!mount) {
      mount = document.createElement("div");
      mount.className = "mst-journal-bottom";
      list.parentElement.appendChild(mount);
    }
    return mount;
  }

  return root;
}

function injectBottomButton(root) {
  if (!root) return;
  if (root.querySelector("button.mst-open-tracker")) return;

  const mount = findBottomMount(root);
  if (!mount) return;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "mst-open-tracker";
  btn.innerHTML = `<i class="fa-solid fa-diagram-project"></i> Muerte's Subsystem Tracker`;

  btn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    openTrackerApp();
  });

  mount.appendChild(btn);
}

function isJournalDirectoryApp(app) {
  const id = (app?.options?.id ?? app?.id ?? "").toString().toLowerCase();
  const tabName = (app?.tabName ?? "").toString().toLowerCase();
  const name = (app?.constructor?.name ?? "").toString().toLowerCase();
  if (id === "journal" || tabName === "journal") return true;
  return name === "journaldirectory" || name.endsWith("journaldirectory");
}

Hooks.on("renderSidebarTab", (app, html) => {
  if (!isJournalDirectoryApp(app)) return;
  injectBottomButton(getRoot(html, app));
});

Hooks.on("renderJournalDirectory", (app, html) => {
  if (!isJournalDirectoryApp(app)) return;
  injectBottomButton(getRoot(html, app));
});

Hooks.once("ready", () => {
  const root =
    document.querySelector("#sidebar .sidebar-tab[data-tab='journal']") ||
    document.querySelector("#sidebar [data-tab='journal']") ||
    document.querySelector("#sidebar #journal");
  if (root) injectBottomButton(root);
});

// ---------------------------------------------------------------------------
// Settings config header
// ---------------------------------------------------------------------------

function moduleVersion() {
  return game.modules?.get(MST.ID)?.version ?? "0.0.0";
}

Hooks.on("renderSettingsConfig", (_app, html) => {
  const root = html?.[0] ?? html;
  if (!root?.querySelector) return;

  const moduleTab =
    root.querySelector(`.tab[data-tab="${MST.ID}"]`) ||
    root.querySelector(`[data-tab="${MST.ID}"]`) ||
    null;
  if (!moduleTab) return;
  if (moduleTab.querySelector(".mst-settings-header")) return;

  const header = document.createElement("div");
  header.className = "mst-settings-header";
  header.style.margin = "0 0 0.75rem 0";
  header.innerHTML = `
    <h2 style="margin:0;">
      Muerte's Subsystem Tracker
      <small style="opacity:0.7;font-weight:normal;">v${moduleVersion()}</small>
    </h2>
    <hr style="margin:0.5rem 0; opacity:0.4;">
  `;
  moduleTab.prepend(header);
});

// ---------------------------------------------------------------------------
// Chat card roll buttons
// ---------------------------------------------------------------------------

// Stamp the creating Core version into new cards, preserving it across upgrades.
// Both card classes are in use by independently versioned subsystem add-ons.
function mstBrandChatContent(content) {
  if (typeof content !== "string" || content.includes('class="mst-chat-version-pill"')) return content;
  const version = Handlebars.escapeExpression(String(moduleVersion()));
  const pill = `<div class="mst-chat-brand"><span class="mst-chat-version-pill">Muerte's Subsystem Tracker · v${version}</span></div>`;
  return content.replace(/<div\b[^>]*\bclass=(['"])([^'"]*)\1[^>]*>/gi, (tag, _quote, classes) => {
    return classes.split(/\s+/).some(c => c === "mst-chatCard" || c === "mst-chat-card") ? tag + pill : tag;
  });
}

Hooks.on("preCreateChatMessage", (message, data) => {
  const content = mstBrandChatContent(data.content);
  if (content !== data.content) message.updateSource({ content });
});

Hooks.on("renderChatMessageHTML", (_message, html) => {
  const root = html?.[0] ?? html;
  if (!root?.querySelectorAll) return;

  root.querySelectorAll("[data-mst-gmonly='1']").forEach((el) => {
    if (!game.user?.isGM) {
      el.remove();
      return;
    }
    el.classList.add("mst-chat-gmOnlyReady");
  });

  root.querySelectorAll("button.mst-chat-roll, button.mst-infil-chat-roll").forEach((btn) => {
    if (btn.dataset.mstBound === "1") return;
    btn.dataset.mstBound = "1";

    try {
      if (game.user?.isGM && btn.dataset.mstDcShown !== "1") {
        const raw = btn.dataset.mstPayload ? decodeURIComponent(btn.dataset.mstPayload) : "{}";
        const payload = JSON.parse(raw);
        const dc = Math.max(0, Number(payload.dc ?? 0) || 0);
        const label = String(payload.skillLabel ?? btn.textContent ?? "Check");
        btn.dataset.mstDcShown = "1";
        btn.textContent = `${label} (DC ${dc})`;
      }
    } catch (_) {}

    btn.addEventListener("click", async (ev) => {
      ev.preventDefault();
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        const raw = btn.dataset.mstPayload ? decodeURIComponent(btn.dataset.mstPayload) : "{}";
        const payload = JSON.parse(raw);
        const skill = String(payload.skill ?? "perception");
        const dc = Math.max(0, Number(payload.dc ?? 0) || 0);
        const label = String(payload.skillLabel ?? "Check");
        const falseInfo = !!payload.falseInfo;
        const tabId = (payload.tabId ?? globalThis.__MST_ACTIVE_TAB_ID__ ?? null);

        await secretSkillRoll(skill, dc, {
          kindLabel: "Subsystem", targetName: payload.targetName ?? "", skillLabel: label,
          rollMode: payload.rollMode || undefined, falseInfo, tabId,
        });
      } catch (err) {
        console.error("[MST] Chat roll failed", err);
        ui.notifications?.error?.("MST: Chat roll failed. See console.");
      } finally {
        btn.disabled = false;
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Safety normalize (runs once on ready, not on every render)
// Ensures influence subject defaults are stamped into persisted state without
// firing on every sheet render, which previously caused unnecessary rerenders
// and scroll-position resets while typing.
// ---------------------------------------------------------------------------

Hooks.once("ready", async () => {
  // Only the primary GM performs the write; others will pick it up via onChange.
  if (!isPrimaryActiveGM()) return;
  try {
    await _updateState((state) => {
      let changed = false;
      const tabs = (state?.tabs ?? []).map((t) => {
        if (t.type !== "influence") return t;

        // Import ensureInfluenceDefaults and ensureSubjectDefaults from tracker-app
        // is not possible here without a circular reference. Use game.mst.getState
        // round-trip instead - the normalize already happens inside getState/prepareContext.
        // So this hook only needs to detect and skip if already clean.
        // If the tracker-app exports these helpers in the future, this can be
        // extended; for now the schema.migrateState covers structural issues.
        return t;
      });
      if (!changed) return state;
      return { ...state, tabs };
    });
  } catch (_) {}
});

