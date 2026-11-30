/**
 * Muerte's PF2e SubSystem Tracker
 * Version: 14.2.1
 * Branch: release
 * Base: 0.1.3 FINAL (locked)
 */

import { MST, SUBSYSTEM_TYPES } from "./constants.js";
import { getSubsystem, listSubsystems, listTabPanels, invokeSubsystemHook, invokeSubsystemHookAsync, invokeTabPanelHook, invokeTabPanelHookAsync } from "./registry.js";
import { getState, setState, updateState } from "./state-store.js";
export { getState, setState, updateState };

// Some Foundry builds don't have foundry.utils.deepEqual; state is JSON so stringify compare is OK.
function isDeepEqual(a, b) {
  try {
    if (typeof foundry?.utils?.deepEqual === "function") return foundry.utils.deepEqual(a, b);
  } catch (_) {}
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch (_) {
    return a === b;
  }
}

// Numeric helper used across subsystems. Keep local to avoid cross-file regressions.
// Accepts strings (including empty), numbers, null/undefined; returns fallback when NaN.
function toNum(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function canOpenTracker() {
  return game.user.isGM || game.settings.get(MST.ID, "playersCanOpen");
}

function canEditTracker() {
  return game.user.isGM || game.settings.get(MST.ID, "playersCanEdit");
}

function applySubsystemDefaults(tab) {
  const def = getSubsystem(tab?.type);
  return invokeSubsystemHook(def, "ensureDefaults", [tab], { fallback: tab, expectObject: true });
}

function applyBuiltInDefaults(tab) {
  // Core-owned defaults only. Add-on-owned defaults come from the subsystem registry.
  try {
    const t = tab?.type;
    if (t === "influence" && typeof ensureInfluenceDefaults === "function") return ensureInfluenceDefaults(tab);
  } catch (err) {
    console.error("[MST] Built-in ensureDefaults failed", err);
  }
  return tab;
}

function normalizeTabByType(tab) {
  let fixed = applyBuiltInDefaults(tab);
  fixed = applySubsystemDefaults(fixed);
  return fixed;
}

function knownSubsystemTypeSet() {
  const types = new Set((SUBSYSTEM_TYPES ?? []).map((item) => item?.type).filter((item) => typeof item === "string" && item));
  const regs = (typeof listSubsystems === "function") ? listSubsystems() : (game.mst?.listSubsystems?.() ?? []);
  for (const reg of regs) {
    const id = (reg?.id ?? "").toString().trim();
    if (id) types.add(id);
  }
  return types;
}

async function applySubsystemPrepareContext(tab, mstCtx) {
  // Optional async decorator provided by add-ons (or future built-ins)
  const def = getSubsystem(tab?.type);
  return await invokeSubsystemHookAsync(def, "prepareContext", [tab, mstCtx], { fallback: tab, expectObject: true });
}
async function renderSubsystemTabHtml(tab, mstCtx) {
  try {
    const sub = getSubsystem(tab?.type);
    if (!sub?.template) return renderMissingSubsystemPanel(tab?.type ?? "unknown", mstCtx);
    return await foundry.applications.handlebars.renderTemplate(sub.template, { tab, mst: mstCtx });
  } catch (err) {
    console.error("[MST] Failed to render subsystem template", err);
    return `<div class="mst-missing-subsystem-panel"><h3>Subsystem Render Error</h3><p>Failed to render this subsystem.</p></div>`;
  }
}

async function renderChaseTabHtml(tab, mstCtx) {
  // Back-compat shim
  return await renderSubsystemTabHtml({ ...tab, type: "chase" }, mstCtx);
}

function mstAvailableTypes() {
  const pref = ["influence", "research", "infiltration", "chase", "victory-points", "reputation"];
  const regs = (typeof listSubsystems === "function") ? listSubsystems() : (game.mst?.listSubsystems?.() ?? []);
  const items = regs
    .filter((d) => d && typeof d.id === "string")
    .map((d) => ({ type: d.id, label: (d.label ?? d.id).toString() }));

  items.sort((a, b) => {
    const ia = pref.indexOf(a.type);
    const ib = pref.indexOf(b.type);
    if (ia === -1 && ib === -1) return a.label.localeCompare(b.label);
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });

  return items;
}

function renderMissingSubsystemPanel(type, mstCtx) {
  const isGM = !!mstCtx?.isGM;
  const msg = isGM
    ? `The '${type}' subsystem is not available. Enable the required add-on module to use this tab.`
    : `This subsystem is not available. Ask your GM to enable the required add-on.`;
  return `
    <div class="mst-missing-subsystem-panel">
      <h3>Subsystem Not Available</h3>
      <p>${msg}</p>
      <p class="mst-missing-subsystem-hint"><strong>Type:</strong> ${type}</p>
    </div>
  `;
}

// ------------------------------
// Import / Export (Phase 1)
// ------------------------------

function deepClone(obj) {
  try {
    if (typeof foundry?.utils?.deepClone === "function") return foundry.utils.deepClone(obj);
    if (typeof foundry?.utils?.duplicate === "function") return foundry.utils.duplicate(obj);
  } catch (_) {}
  return JSON.parse(JSON.stringify(obj));
}

function stripActorLinksFromInfluenceTab(tab) {
  const fixed = ensureInfluenceDefaults(tab);
  const subjects = (fixed.data?.subjects ?? []).map((s) => {
    const subj = ensureSubjectDefaults(s);
    return { ...subj, actorUuid: "" };
  });
  return { ...fixed, data: { ...(fixed.data ?? {}), subjects } };
}

function buildExportPayload(tabs, { includeActorUuids = false } = {}) {
  const cleanedTabs = (tabs ?? []).map((t) => {
    const base = deepClone(t);
    // Ensure defaults for stability
    let fixed = normalizeTabByType(base);

    if (fixed.type === "influence" && !includeActorUuids) return stripActorLinksFromInfluenceTab(fixed);
    return fixed;
  });

  return {
    exportVersion: MST.EXPORT_VERSION,
    schemaVersion: MST.SCHEMA_VERSION,
    // mstBuildVersion removed during the 14.x release line (was never read during import)
    moduleId: MST.ID,
    moduleVersion: (game.modules.get(MST.ID)?.version ?? "").toString(),
    createdAt: new Date().toISOString(),
    options: { includeActorUuids: !!includeActorUuids },
    tabs: cleanedTabs,
  };
}

function remapId(obj, map, field = "id") {
  if (!obj || typeof obj !== "object") return;
  if (obj[field] && typeof obj[field] === "string") {
    const old = obj[field];
    const nu = safeID();
    map.set(old, nu);
    obj[field] = nu;
  }
}

function regenerateTabIds(tab) {
  const next = deepClone(tab);
  const ids = new Map();
  const walk = (value, visit) => {
    const seen = new WeakSet();
    const traverse = value => {
      if (!value || typeof value !== "object" || seen.has(value)) return;
      seen.add(value);
      if (!Array.isArray(value)) visit(value);
      for (const child of Object.values(value)) traverse(child);
    };
    traverse(value);
  };
  walk(next, object => {
    if (typeof object.id !== "string" || !object.id) return;
    const original = object.id;
    if (!ids.has(original)) ids.set(original, safeID());
    object.id = ids.get(original);
  });
  // Actor/document UUIDs and reserved group/misc source IDs remain unchanged.
  const referenceFields = new Set(["fromId", "activeEntryId", "entryId", "ownerEntryId", "sourceId", "playerId", "npcId", "subjectId", "obstacleId", "checkId", "thresholdId", "tabId"]);
  walk(next, object => {
    for (const key of referenceFields) {
      if (ids.has(object[key])) object[key] = ids.get(object[key]);
    }
  });
  return normalizeTabByType(next);
}

async function resolveActorUuidsForImportedInfluenceTab(tab) {
  const fixed = ensureInfluenceDefaults(tab);
  const subjects = (fixed.data.subjects ?? []).map((s) => {
    const subj = ensureSubjectDefaults(s);
    return subj;
  });

  // If UUID doesn't resolve in this world, clear it so the profile remains usable.
  for (const subj of subjects) {
    if (!subj.actorUuid) continue;
    const actor = await fromUuid(subj.actorUuid).catch(() => null);
    if (!actor) subj.actorUuid = "";
  }

  return { ...fixed, data: { ...(fixed.data ?? {}), subjects } };
}

function arrayMove(arr, from, to) {
  const copy = [...arr];
  const [item] = copy.splice(from, 1);
  copy.splice(to, 0, item);
  return copy;
}

function nearestDraggableIndex(container, y) {
  const items = [...container.querySelectorAll("[draggable='true']")];
  let closest = { idx: items.length, offset: Number.NEGATIVE_INFINITY };
  for (let i = 0; i < items.length; i++) {
    const box = items[i].getBoundingClientRect();
    const offset = y - (box.top + box.height / 2);
    if (offset < 0 && offset > closest.offset) closest = { idx: i, offset };
  }
  return closest.idx;
}

function safeID() {
  return foundry.utils.randomID();
}

export async function updateTabState(tabId, updater, { normalize = true } = {}) {
  if (!tabId || typeof updater !== "function") return false;
  const result = await updateState((state) => {
    const tabs = Array.isArray(state?.tabs) ? state.tabs : [];
    let changed = false;
    const nextTabs = tabs.map((tab) => {
      if (tab?.id !== tabId) return tab;
      const base = normalize ? normalizeTabByType(tab) : tab;
      const nextTab = updater(base, state);
      if (!nextTab || nextTab === tab || isDeepEqual(nextTab, tab)) return tab;
      changed = true;
      return nextTab;
    });
    if (!changed) return state;
    return { ...state, tabs: nextTabs };
  });
  return !!result.changed;
}

// =========================================================
// Per-user UI state (stored on the User document)
// Used for non-destructive UI preferences (pane selection, collapse state)
// so players don't need permission to write world settings.
// =========================================================
async function getUserUIState() {
  try {
    return (await game.user?.getFlag(MST.ID, "uiState")) ?? {};
  } catch (_) {
    return {};
  }
}

async function setUserUIState(next) {
  try {
    return await game.user?.setFlag(MST.ID, "uiState", next ?? {});
  } catch (err) {
    console.warn("[MST] Failed to persist per-user UI state", err);
    return null;
  }
}

export async function updateUserUITab(tabId, updater) {
  if (!tabId) return;
  const uiState = await getUserUIState();
  const tabs = { ...(uiState.tabs ?? {}) };
  const current = { ...(tabs[tabId] ?? {}) };
  const next = updater?.(current) ?? current;
  tabs[tabId] = next;
  await setUserUIState({ ...uiState, tabs });
}

function moduleVersion() {
  return game.modules?.get(MST.ID)?.version ?? "0.0.0";
}

async function confirmDanger({ title, body, yes = "Delete", no = "Cancel" }) {
  // Use DialogV2 (V14+). Falls back to legacy Dialog on V13.
  if (typeof foundry?.applications?.api?.DialogV2?.confirm === "function") {
    return foundry.applications.api.DialogV2.confirm({
      window: { title },
      content: `<p>${body}</p>`,
      yes: { icon: "fa-solid fa-trash", label: yes, default: false },
      no: { icon: "fa-solid fa-xmark", label: no, default: true },
    });
  }
  // V13 fallback
  return new Promise((resolve) => {
    new Dialog({
      title,
      content: `<p>${body}</p>`,
      buttons: {
        yes: { icon: '<i class="fa-solid fa-trash"></i>', label: yes, callback: () => resolve(true) },
        no: { icon: '<i class="fa-solid fa-xmark"></i>', label: no, callback: () => resolve(false) },
      },
      default: "no",
      close: () => resolve(false),
    }).render(true);
  });
}

async function chooseAllImportMode({ currentCount = 0, importCount = 0 } = {}) {
  const content = `
    <div class="mst-dialog">
      <p>Import ${importCount} build(s) into a tracker that currently has ${currentCount} tab(s).</p>
      <p class="mst-muted">Add keeps your current tabs and creates new imported tabs. Build over replaces the current tabs with this import.</p>
    </div>
  `;

  if (typeof foundry?.applications?.api?.DialogV2?.wait === "function") {
    return foundry.applications.api.DialogV2.wait({
      window: { title: "Import All Builds" },
      content,
      buttons: [
        { action: "append", icon: "fa-solid fa-plus", label: "Add to Current Tabs", default: true },
        { action: "replace", icon: "fa-solid fa-layer-group", label: "Build Over" },
        { action: "cancel", icon: "fa-solid fa-xmark", label: "Cancel" },
      ],
      rejectClose: false,
    });
  }

  return new Promise((resolve) => {
    new Dialog({
      title: "Import All Builds",
      content,
      buttons: {
        append: { icon: '<i class="fa-solid fa-plus"></i>', label: "Add to Current Tabs", callback: () => resolve("append") },
        replace: { icon: '<i class="fa-solid fa-layer-group"></i>', label: "Build Over", callback: () => resolve("replace") },
        cancel: { icon: '<i class="fa-solid fa-xmark"></i>', label: "Cancel", callback: () => resolve("cancel") },
      },
      default: "append",
      close: () => resolve("cancel"),
    }).render(true);
  });
}

function localizeMaybe(keyOrText) {
  if (typeof keyOrText !== "string") return "";
  if (keyOrText.includes(".") && game.i18n?.has?.(keyOrText)) return game.i18n.localize(keyOrText);
  return keyOrText;
}

function coerceSkillLabel(value, fallback) {
  if (typeof value === "string") return localizeMaybe(value);
  if (value && typeof value === "object") {
    if (typeof value.label === "string") return localizeMaybe(value.label);
    if (value.label && typeof value.label === "object") {
      if (typeof value.label.value === "string") return localizeMaybe(value.label.value);
      if (typeof value.label.text === "string") return localizeMaybe(value.label.text);
    }
    if (typeof value.name === "string") return localizeMaybe(value.name);
    if (typeof value.slug === "string") return localizeMaybe(value.slug);
  }
  return localizeMaybe(fallback);
}

function skillsList() {
  const entries = [];
  const perceptionLabel = game.i18n?.localize?.("PF2E.PerceptionLabel") ?? "Perception";
  entries.push({ slug: "perception", label: perceptionLabel });

  const systemId = (game.system?.id ?? "").toString();
  const configKey = systemId.toUpperCase();
  const cfg = CONFIG?.[configKey]?.skills ?? CONFIG?.PF2E?.skills ?? game?.[systemId]?.config?.skills ?? game?.pf2e?.config?.skills;
  if (cfg && typeof cfg === "object") {
    for (const [slug, val] of Object.entries(cfg)) {
      entries.push({ slug, label: coerceSkillLabel(val, slug) });
    }

    const includeStarfinderSkills = systemId === "sf2e" || (() => {
      if (systemId !== "pf2e") return false;
      try { return !!game.settings.get(MST.ID, "enableStarfinderSkills"); }
      catch (_) { return false; }
    })();
    if (includeStarfinderSkills) {
      if (!entries.some((e) => e.slug === "computers")) entries.push({ slug: "computers", label: "Computers" });
      if (!entries.some((e) => e.slug === "piloting")) entries.push({ slug: "piloting", label: "Piloting" });
    }

    // Pseudo-skill: Lore (requires a specific lore name, stored as "lore:<name>")
    if (!entries.some((e) => e.slug === "lore")) entries.push({ slug: "lore", label: "Lore" });

    return entries.sort((a, b) => a.label.localeCompare(b.label));
  }

  if (systemId === "sf2e") {
    entries.push({ slug: "computers", label: "Computers" });
    entries.push({ slug: "piloting", label: "Piloting" });
  }

  return entries;
}

function ensureCustomFieldDefaults(f) {
  const obj = f && typeof f === "object" ? f : {};
  return {
    id: obj.id ?? safeID(),
    title: (obj.title ?? "").toString(),
    text: (obj.text ?? "").toString(),
    gmNotes: (obj.gmNotes ?? "").toString(),
    falseInfo: !!obj.falseInfo,
    visible: (obj.visible === undefined) ? true : !!obj.visible,
  };
}

function ensureCheckDefaults(c) {
  const obj = c && typeof c === "object" ? c : {};
  return {
    id: obj.id ?? safeID(),
    skill: (obj.skill ?? "perception").toString(),
    dc: Number.isFinite(obj.dc) ? obj.dc : Number(obj.dc) || 0,
    dcAdjust: Number.isFinite(obj.dcAdjust) ? obj.dcAdjust : (Number(obj.dcAdjust) || 0),
    visible: !!obj.visible, // OK GM preset view/hide
    description: (obj.description ?? "").toString(),
    gmNotes: (obj.gmNotes ?? "").toString(),
    falseInfo: !!obj.falseInfo,
  };
}

function tabPanelPosition(panel, tab, mstCtx) {
  const dynamic = invokeTabPanelHook(panel, "getPosition", [tab, mstCtx], { fallback: null });
  const pos = (dynamic ?? panel?.position ?? "left").toString();
  return pos === "right" ? "right" : "left";
}

function tabPanelEnabled(panel, tab, mstCtx) {
  return invokeTabPanelHook(panel, "isEnabled", [tab, mstCtx], { fallback: true }) !== false;
}

async function renderTabPanelHtml(panel, tab, mstCtx) {
  return await invokeTabPanelHookAsync(panel, "renderPanel", [tab, mstCtx], { fallback: "" });
}

function ensureThresholdDefaults(th) {
  const obj = th && typeof th === "object" ? th : {};
  return {
    id: obj.id ?? safeID(),
    value: Number.isFinite(obj.value) ? obj.value : Number(obj.value) || 0,
    text: (obj.text ?? "").toString(),
    gmNotes: (obj.gmNotes ?? "").toString(),
    visible: !!obj.visible,
  };
}

// Research thresholds support GM-only notes + GM-only collapse state.
// ------------------------------------------------------------
// Chat helpers
// ------------------------------------------------------------
async function mstPostChat(content, { whisperGM = false } = {}) {
  const data = {
    user: game.user.id,
    speaker: ChatMessage.getSpeaker(),
    content,
  };

  if (whisperGM) {
    const gmIds = (game.users?.contents ?? []).filter((u) => u.isGM).map((u) => u.id);
    data.whisper = gmIds;
  }

  return ChatMessage.create(data);
}

function mstGMUserIds() {
  return (game.users?.contents ?? []).filter((u) => u.isGM).map((u) => u.id);
}

async function mstWithGMOnlyRollMessages(rollMode, operation) {
  const mode = (rollMode ?? "").toString();
  if (mode !== "blindroll" && mode !== "gmroll") return operation();

  const gmIds = mstGMUserIds();
  const forceGMOnly = (message, _data, _options, userId) => {
    if (userId !== game.user?.id) return;
    message.updateSource({ whisper: gmIds, blind: true });
  };

  Hooks.on("preCreateChatMessage", forceGMOnly);
  try {
    return await operation();
  } finally {
    Hooks.off("preCreateChatMessage", forceGMOnly);
  }
}

function mstChatCheckRow({ skill, dc, skillLabel, description, rollMode, tabId = "" }) {
  const payload = encodeURIComponent(JSON.stringify({ skill, dc, skillLabel, rollMode, tabId }));
  const desc = (description ?? '').toString();
  const descHtml = desc ? `<div class="mst-chat-checkDesc">${Handlebars.escapeExpression(desc)}</div>` : '';
  return `<div class="mst-chat-checkRow">` +
    `<button type="button" class="mst-mini mst-skillBtn mst-chat-roll" data-mst-payload="${payload}">` +
    `${Handlebars.escapeExpression(skillLabel || 'Check')}</button>` +
    `${descHtml}</div>`;
}

function ensureInfluenceDefaults(tab) {
  const d = tab.data ?? {};
  const legacyDiscoveryDcAdjust = Number.isFinite(d.discoveryDcAdjust) ? d.discoveryDcAdjust : (Number(d.discoveryDcAdjust) || 0);
  const subjects = (Array.isArray(d.subjects) ? d.subjects : []).map((s) => {
    if (Object.prototype.hasOwnProperty.call(s ?? {}, "discoveryDcAdjust")) return s;
    if (!legacyDiscoveryDcAdjust) return s;
    return { ...(s ?? {}), discoveryDcAdjust: legacyDiscoveryDcAdjust };
  });
  const vis = d.visibility && typeof d.visibility === "object" ? d.visibility : {};
  return {
    ...tab,
    // Tab-level visibility (GM can pre-build hidden encounters)
    visible: (tab.visible === undefined) ? true : !!tab.visible,
    data: {
      ...d,
      title: (d.title ?? tab.label ?? "Influence").toString(),
      description: (d.description ?? "").toString(),
      gmPreview: !!d.gmPreview,
      gmInfoCollapsed: (d.gmInfoCollapsed === undefined) ? true : !!d.gmInfoCollapsed,
      gmInfoText: (d.gmInfoText ?? "").toString(),
      influencePoints: Number.isFinite(d.influencePoints) ? d.influencePoints : 0,
      dcAdjust: Number.isFinite(d.dcAdjust) ? d.dcAdjust : (Number(d.dcAdjust) || 0),
      // Legacy (0.4.21.16 and earlier): Discovery section DC adjust lived at the tab level.
      // On normalize, copy that legacy value onto profiles that do not already have their own section adjust,
      // so all current DC resolution can use one subject-level flow.
      discoveryDcAdjust: legacyDiscoveryDcAdjust,
      visibility: {
        influencePoints: !!vis.influencePoints,
      },
      subjects,
    },
  };
}

function ensureSubjectDefaults(s) {
  const visibility = s.visibility && typeof s.visibility === "object" ? s.visibility : {};
  // Back-compat: earlier builds stored a single text field as `gmTraits`.
  const legacyTraitNotes = (s.gmTraitNotes ?? s.gmTraits ?? "").toString();
  return {
    id: s.id ?? safeID(),
    actorUuid: s.actorUuid ?? "",
    visible: (s.visible === undefined) ? true : !!s.visible,
    thresholds: (Array.isArray(s.thresholds) ? s.thresholds : []).map(ensureThresholdDefaults),
    collapsed: !!s.collapsed,
    activePane: (s.activePane ?? "checks").toString(),

    influencePoints: Number.isFinite(s.influencePoints) ? s.influencePoints : 0,
    influenceTarget: Number.isFinite(s.influenceTarget) ? s.influenceTarget : 0,

    // Derived (not persisted): convenience flag for UI lockout
    isComplete: ((Number.isFinite(s.influenceTarget) ? s.influenceTarget : (Number(s.influenceTarget) || 0)) > 0) && ((Number.isFinite(s.influencePoints) ? s.influencePoints : (Number(s.influencePoints) || 0)) >= (Number.isFinite(s.influenceTarget) ? s.influenceTarget : (Number(s.influenceTarget) || 0))),

    gmTraitNotes: legacyTraitNotes,
    // Keep legacy key around so existing worlds don't lose data if other code references it.
    gmTraits: (s.gmTraits ?? legacyTraitNotes).toString(),
    gmPerception: Number.isFinite(s.gmPerception) ? s.gmPerception : 0,
    gmWill: Number.isFinite(s.gmWill) ? s.gmWill : 0,

    // Section-level DC adjusts (GM-only). These stack with the tab-level DC Adjust,
    // and with per-row DC Adjust on each check.
    discoveryDcAdjust: Number.isFinite(s.discoveryDcAdjust) ? s.discoveryDcAdjust : (Number(s.discoveryDcAdjust) || 0),
    influenceDcAdjust: Number.isFinite(s.influenceDcAdjust) ? s.influenceDcAdjust : (Number(s.influenceDcAdjust) || 0),

    discoverChecks: (Array.isArray(s.discoverChecks) ? s.discoverChecks : []).map(ensureCheckDefaults),
    influenceChecks: (Array.isArray(s.influenceChecks) ? s.influenceChecks : []).map(ensureCheckDefaults),

    customFields: (Array.isArray(s.customFields) ? s.customFields : []).map(ensureCustomFieldDefaults),

    visibility: {
      influencePoints: !!visibility.influencePoints,
      influenceTarget: !!visibility.influenceTarget,
    },
  };
}

function buildActorOptions() {
  return (game.actors?.contents ?? [])
    .map((a) => ({ uuid: a.uuid, name: a.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function promptPickActor() {
  const options = buildActorOptions();
  if (!options.length) {
    ui.notifications.warn("No actors found to add.");
    return null;
  }

  // Build a <select> so the user picks from a proper dropdown (no browser prompt).
  const selectOptions = options
    .map((o, idx) => `<option value="${idx}">${Handlebars.escapeExpression(o.name)}</option>`)
    .join("");
  const content = `
    <div class="form-group">
      <label>Actor</label>
      <select id="mst-actor-pick">${selectOptions}</select>
    </div>`;

  // V14: DialogV2
  if (typeof foundry?.applications?.api?.DialogV2?.prompt === "function") {
    const result = await foundry.applications.api.DialogV2.prompt({
      window: { title: "Add Actor" },
      content,
      ok: {
        label: "Add",
        callback: (event, button, dialog) => {
          const root = dialog.element instanceof HTMLElement ? dialog.element : dialog.element?.[0];
          const sel = root?.querySelector("#mst-actor-pick");
          return sel ? Number(sel.value ?? -1) : -1;
        },
      },
    });
    if (result == null || result === false || result < 0 || result >= options.length) return null;
    return options[result].uuid ?? null;
  }

  // V13 fallback: legacy Dialog
  return new Promise((resolve) => {
    new Dialog({
      title: "Add Actor",
      content,
      buttons: {
        add: {
          label: "Add",
          callback: (html) => {
            const el = html?.[0] ?? html;
            const val = el?.querySelector?.("#mst-actor-pick")?.value
              ?? html?.find?.("#mst-actor-pick")?.val?.()
              ?? -1;
            const idx = Number(val ?? -1);
            resolve(idx >= 0 && idx < options.length ? (options[idx].uuid ?? null) : null);
          },
        },
        cancel: { label: "Cancel", callback: () => resolve(null) },
      },
      default: "add",
      close: () => resolve(null),
    }).render(true);
  });
}

function normalizeLoreName(value) {
  return (value ?? "")
    .toString()
    .trim()
    .replace(/\s+lore$/i, "")
    .trim()
    .toLowerCase();
}

function labelForSkill(slug, skills) {
  const key = (slug ?? "").toString();

  if (key === "attack") return "Attack";

  // Lore checks are stored as "lore:<name>".
  if (key.startsWith("lore:")) {
    const rawName = key.slice("lore:".length).trim();
    const cleanName = rawName.replace(/\s+lore$/i, "").trim();
    return cleanName ? `${cleanName} Lore` : "Lore";
  }

  // Save checks are stored as "save:<fortitude|reflex|will>".
  if (key.startsWith("save:")) {
    const save = key.slice("save:".length).trim();
    const proper = save ? (save[0].toUpperCase() + save.slice(1)) : "Save";
    return `${proper} Save`;
  }

  const map = new Map(skills.map((s) => [s.slug, s.label]));
  return map.get(key) ?? key;
}

function availableStrikeActions(actor) {
  return (actor?.system?.actions ?? [])
    .filter((action) => action?.type === "strike" && action?.visible !== false && Array.isArray(action?.variants) && action.variants.length)
    .map((action, index) => ({
      id: String(action.item?.id ?? action.slug ?? index),
      label: String(action.label ?? action.item?.name ?? `Strike ${index + 1}`),
      action,
    }));
}

async function promptForStrike(actor, strikes) {
  if (strikes.length === 1) return strikes[0];

  const content = `
    <form class="mst-strikePrompt">
      <div class="form-group">
        <label for="mst-strike-select">Strike</label>
        <select id="mst-strike-select" name="mst-strike">
          ${strikes.map((strike, index) => `<option value="${index}">${Handlebars.escapeExpression(strike.label)}</option>`).join("")}
        </select>
      </div>
    </form>
  `;

  // V14: DialogV2.prompt
  if (typeof foundry?.applications?.api?.DialogV2?.prompt === "function") {
    const selectedIndex = await foundry.applications.api.DialogV2.prompt({
      window: { title: `${actor.name}: Choose Strike` },
      content,
      ok: {
        label: "Roll Strike",
        callback: (event, button, dialog) => {
          const root = dialog.element instanceof HTMLElement ? dialog.element : dialog.element?.[0];
          return Number(root?.querySelector('[name="mst-strike"]')?.value ?? -1);
        },
      },
    });
    if (selectedIndex == null || selectedIndex === false) return null;
    return strikes[Number(selectedIndex)] ?? null;
  }

  // V13 fallback: legacy Dialog
  return new Promise((resolve) => {
    new Dialog({
      title: `${actor.name}: Choose Strike`,
      content,
      buttons: {
        cancel: { label: "Cancel", callback: () => resolve(null) },
        confirm: {
          label: "Roll Strike",
          callback: (html) => {
            // html may be jQuery (V13) or plain HTMLElement depending on Dialog shim.
            const el = html?.[0] ?? html;
            const val = el?.querySelector?.('[name="mst-strike"]')?.value
              ?? html?.find?.('[name="mst-strike"]')?.val?.()
              ?? -1;
            resolve(strikes[Number(val)] ?? null);
          },
        },
      },
      default: "confirm",
      close: () => resolve(null),
    }).render(true);
  });
}

export async function secretSkillRoll(skillSlug, dcValue, { kindLabel = "Subsystem", targetName = "", skillLabel = "Check", rollMode, falseInfo = false, tabId = globalThis.__MST_ACTIVE_TAB_ID__ ?? null } = {}) {
  const actor = canvas.tokens?.controlled?.[0]?.actor ?? game.user.character;
  if (!actor) {
    ui.notifications.warn("Select a token (or set a Character) to roll from.");
    return;
  }

  const key = (skillSlug ?? "").toString();

  let check;
  if (key === "attack") {
    const strikes = availableStrikeActions(actor);
    if (!strikes.length) {
      ui.notifications.warn(`${actor.name} has no available strikes to roll.`);
      return;
    }
    const selected = await promptForStrike(actor, strikes);
    if (!selected) return;
    const variant = selected.action?.variants?.[0];
    if (typeof variant?.roll !== "function") {
      ui.notifications.warn("This strike cannot be rolled.");
      return;
    }
    const roll = await mstWithGMOnlyRollMessages(rollMode, () => variant.roll({ event: null, rollMode, dc: Number(dcValue) ? { value: Number(dcValue), visible: false } : undefined }));
    if (!roll) return;
    try {
      Hooks.callAll("mstSubsystemRoll", {
        actor,
        actorUuid: actor.uuid,
        source: "subsystem",
        tabId,
        skill: key,
        label: selected.label,
      });
    } catch (_) {}
    return;
  } else if (key.startsWith("save:")) {
    const save = key.slice("save:".length).trim();
    check = actor.saves?.[save]?.check;
  } else if (key.startsWith("lore:")) {
    const loreName = normalizeLoreName(key.slice("lore:".length));
    const skillsObj = actor.skills ?? actor.system?.skills;
    const loreEntry = skillsObj
      ? Object.values(skillsObj).find((s) => {
          const labelName = normalizeLoreName(s?.label ?? "");
          const slugName = normalizeLoreName(s?.slug ?? "");
          return !!s?.lore && (!loreName || labelName === loreName || slugName === loreName);
        })
      : null;
    check = loreEntry?.check;
  } else if (key === "perception") {
    check = actor.perception?.check;
  } else {
    check = (actor.skills?.[key] ?? actor.system?.skills?.[key])?.check;
  }

  if (!check?.roll) {
    ui.notifications.warn(`This actor cannot roll ${key}.`);
    return;
  }

  const dcNum = Number(dcValue) || 0;
  const label = `${kindLabel} Check on ${targetName}`;

  if (falseInfo) {
    const roll = await mstWithGMOnlyRollMessages(rollMode, () => check.roll({
      rollMode,
      label,
      title: label,
    }));
    if (!roll) return;

    const gmIds = mstGMUserIds();
    const failureData = {
      user: game.user.id,
      speaker: ChatMessage.getSpeaker(),
      content: `<div class="mst-chatCard"><div class="mst-chat-body"><strong>Outcome:</strong> Failure.</div></div>`,
    };
    if (rollMode === "blindroll" || rollMode === "gmroll") failureData.whisper = gmIds;
    if (rollMode === "selfroll") failureData.whisper = [game.user.id];
    await ChatMessage.create(failureData);
    try {
      Hooks.callAll("mstSubsystemRoll", {
        actor,
        actorUuid: actor.uuid,
        source: "subsystem",
        tabId,
        skill: key,
        dc: dcNum,
        label,
      });
    } catch (_) {}
    return;
  }

  const roll = await mstWithGMOnlyRollMessages(rollMode, () => check.roll({
    dc: { value: dcNum, label: `${skillLabel} DC`, visible: false },
    rollMode,
    label,
    title: label,
  }));
  if (!roll) return;
  try {
    Hooks.callAll("mstSubsystemRoll", {
      actor,
      actorUuid: actor.uuid,
      source: "subsystem",
      tabId,
      skill: key,
      dc: dcNum,
      label,
    });
  } catch (_) {}
}

async function actorUuidFromDrop(ev) {
  try {
    const raw = ev.dataTransfer?.getData("text/plain");
    if (!raw) return null;

    const data = JSON.parse(raw);
    const uuid = data.uuid || data.documentUuid;
    if (!uuid) return null;

    const doc = await fromUuid(uuid).catch(() => null);
    if (!doc || doc.documentName !== "Actor") return null;

    return doc.uuid;
  } catch {
    return null;
  }
}

// Feature-detect the ApplicationV2 render signature once at module load so
// _rerenderKeepScroll never swallows genuine template/context errors by catching
// blindly on every call.  V14 ApplicationV2.render() takes an options object;
// V13 legacy Application.render() takes (force, options).
const _MST_RENDER_V2 = (() => {
  try {
    // ApplicationV2 prototype .render is defined with length 0 (no positional args)
    return foundry?.applications?.api?.ApplicationV2?.prototype?.render?.length === 0;
  } catch (_) {
    return false;
  }
})();

export class MuertesSubsystemTrackerApp extends foundry.applications.api.HandlebarsApplicationMixin(
  foundry.applications.api.ApplicationV2
) {
  static DEFAULT_OPTIONS = {
    id: "muertes-subsystem-tracker-app",
    window: { title: "Muerte's SubSystem Tracker", resizable: true },
    position: { width: 860, height: 640 },
    tag: "form",
    form: { handler: null, submitOnChange: false, closeOnSubmit: false },
  };

  static PARTS = {
    main: { template: "modules/muertes-subsystem-tracker/templates/tracker-app.hbs" },
  };

  constructor(options = {}) {
    super(options);
    this.activeTab = "home";
    // Keep window title stable (version is shown inside Home badges instead)
    this.options.window.title = "Muerte's SubSystem Tracker";

    // scroll anchor data:
    this._scrollAnchor = null; // { tabId, subjectId }

    // keep-scroll between renders
    this._pendingScrollTop = null;
    this._pendingFocus = null; // { selector }
  }

  _isDebug() {
    try { return !!game.settings.get(MST.ID, "debug"); }
    catch (_) { return false; }
  }
  _dbg(...args) {
    if (!this._isDebug()) return;
    try { console.log("[MST][DBG]", ...args); }
    catch (_) {}
  }
  _err(label, err, extra = {}) {
    try { console.error(`[MST] ${label}`, err, extra); } catch (_) {}
    if (this._isDebug()) {
      try { ui.notifications?.error?.(`MST: ${label} (see console)`); } catch (_) {}
    }
  }

  _attachPartListeners(partId, html, options) {
    super._attachPartListeners(partId, html, options);
    if (partId !== "main") return;
    // Ensure listeners bind to the actual rendered PART root.
    this._onRender(null, { fromAttachPart: true, html });
  }

  _setScrollAnchor(tabId, subjectId) {
    this._scrollAnchor = { tabId, subjectId };
  }

  _applyScrollAnchor() {
    if (!this._scrollAnchor) return;

    const { tabId, subjectId } = this._scrollAnchor;
    this._scrollAnchor = null;

    const root = this.element?.[0] ?? this.element;
    if (!root) return;

    // Debug click tracing (capture phase) to help diagnose "jumping/bouncing" and dead buttons.
    try {
      if (!this._dbgClickBound) {
        this._dbgClickBound = true;
        root.addEventListener("click", (ev) => {
          try {
            const t = ev.target?.closest?.("[data-action],a,button,input,textarea,select") ?? ev.target;
            const action = t?.dataset?.action;
            const href = t?.getAttribute?.("href") ?? null;
            const tag = t?.tagName ?? null;
            const cls = t?.className ?? null;
            const scroller = this._getScrollContainer(root);
            const scrollTop = Number.isFinite(scroller?.scrollTop) ? scroller.scrollTop : null;
            this._dbg("click", { action, href, tag, class: cls, scrollTop });
          } catch (_) {}
        }, true);
      }
    } catch (_) {}
    const profile = root?.querySelector(`[data-mst-profile][data-tab-id="${tabId}"][data-subject-id="${subjectId}"]`);
    if (!profile) return;

    profile.scrollIntoView({ block: "nearest" });
  }

  _getScrollContainer(root) {
    // Deterministic scroll container selection.
    // The previous heuristic ("first element that appears scrollable") was unstable and could
    // occasionally pick Foundry header buttons or other controls, which made scroll restoration
    // jump to the top on any click/collapse.
    if (!root) return null;

    // In Foundry v13 (ApplicationV2), `this.element` can sometimes be a nested header control
    // (especially during certain click handlers). Normalize to the actual application root.
    const appId = this.appId ?? this.id;
    const byAppId = (appId !== undefined && appId !== null)
      ? (document?.querySelector?.(`.app[data-appid="${CSS.escape(String(appId))}"]`) ??
         document?.querySelector?.(`.application[data-appid="${CSS.escape(String(appId))}"]`))
      : null;

    const normalize = (el) => {
      if (!el) return null;
      try {
        // Closest application wrapper in the DOM tree
        return el.closest?.('.app') ?? el.closest?.('.application') ?? el;
      } catch (_) {
        return el;
      }
    };

    const roots = [normalize(root), normalize(this.element?.[0] ?? this.element), normalize(byAppId)].filter(Boolean);

    // 1) Always prefer MST's internal body when present.
    for (const r of roots) {
      try {
        const body = r?.querySelector?.(".mst-body");
        if (body) return body;
      } catch (_) {}
    }

    // 2) Fallback: Foundry window content containers
    for (const r of roots) {
      try {
        const wc = r?.querySelector?.(".window-content");
        if (wc) return wc;
        const ac = r?.querySelector?.(".application-content");
        if (ac) return ac;
      } catch (_) {}
    }

    // 3) Last resort
    return roots[0] ?? null;
  }

  _captureScroll() {
    const root = this.element?.[0] ?? this.element;
    const scroller = this._getScrollContainer(root);
    this._pendingScrollTop = Number.isFinite(scroller?.scrollTop) ? scroller.scrollTop : null;

    this._dbg("captureScroll", {
      activeTab: this.activeTab,
      scrollTop: this._pendingScrollTop,
      scrollerClass: scroller?.className ?? null,
      appId: this.appId ?? null,
    });

    // Remember the currently focused field so editing feels continuous after rerender.
    // IMPORTANT: do NOT fall back to [name="..."] because many fields share names (e.g. gmNotes),
    // which causes focus to jump to the *first* matching field at the top and yanks scroll.
    try {
      const active = document.activeElement;
      if (active && root?.contains?.(active)) {
        const id = active.getAttribute?.("id");
        const dataKey = active.getAttribute?.("data-mst-keepfocus");
        let selector = null;
        if (dataKey) selector = `[data-mst-keepfocus="${CSS.escape(dataKey)}"]`;
        else if (id) selector = `#${CSS.escape(id)}`;
        this._pendingFocus = selector ? { selector } : null;
      } else {
        this._pendingFocus = null;
      }
    } catch (_) {
      this._pendingFocus = null;
    }
  }

  _restoreScroll() {
    const root = this.element?.[0] ?? this.element;
    const scroller = this._getScrollContainer(root);
    const top = this._pendingScrollTop;
    const focusSel = this._pendingFocus?.selector;

    this._pendingScrollTop = null;
    this._pendingFocus = null;

    if (!scroller || !Number.isFinite(top)) return;

    // Restore after layout is ready (double-rAF is more reliable on hosted worlds).
    requestAnimationFrame(() => requestAnimationFrame(() => {
      try { scroller.scrollTop = top; } catch (_) {}
      this._dbg("restoreScroll", {
        activeTab: this.activeTab,
        scrollTop: top,
        scrollerClass: scroller?.className ?? null,
      });

      // Restore focus (best effort) without scrolling.
      try {
        if (focusSel && root?.querySelector) {
          const el = root.querySelector(focusSel);
          if (el?.focus) el.focus({ preventScroll: true });
        }
      } catch (_) {}
    }));
  }

  _rerenderKeepScroll() {
    this._captureScroll();
    // Use the feature-detected render signature so genuine render errors
    // (bad template, missing context key) are never silently swallowed.
    if (_MST_RENDER_V2) {
      return super.render({ force: true, focus: false });
    }
    return super.render(true, { focus: false });
  }

  _externalPanelKey() {
    return (this.appId ?? this.id ?? "muertes-subsystem-tracker-app").toString();
  }

  _getWindowFrame(root) {
    return root?.closest?.(".application") ?? root?.closest?.(".window-app") ?? root;
  }

  _clearExternalPanels(root) {
    const key = this._externalPanelKey();
    document.querySelectorAll("[data-mst-external-panels]").forEach((el) => {
      if (el.dataset.mstExternalPanels === key) el.remove();
    });
    const frame = this._getWindowFrame(root);
    frame?.classList?.remove?.("mst-has-external-panels");
  }

  _renderExternalPanels(root, context, deps) {
    this._clearExternalPanels(root);
    const activeTab = (context?.mst?.activeTab ?? "").toString();
    const tabId = activeTab.startsWith("tab-") ? activeTab.slice(4) : "";
    if (!tabId) return;

    const panels = context?.mst?.tabPanelHtmlById?.[tabId];
    if (!panels?.hasPanels) return;

    const frame = this._getWindowFrame(root);
    if (!frame?.appendChild) return;
    frame.classList.add("mst-has-external-panels");
    try {
      if (getComputedStyle(frame).position === "static") frame.style.position = "relative";
    } catch (_) {}

    const key = this._externalPanelKey();
    const addHost = (side, items) => {
      if (!items?.length) return;
      const host = document.createElement("aside");
      host.className = `mst-externalTabPanelHost mst-externalTabPanelHost-${side}`;
      host.dataset.mstExternalPanels = key;
      host.dataset.mstExternalSide = side;
      host.innerHTML = items.map((panel) => panel.html ?? "").join("");
      frame.appendChild(host);
      for (const panel of (typeof listTabPanels === "function" ? listTabPanels() : [])) {
        invokeTabPanelHook(panel, "bindListeners", [host, this, deps]);
      }
    };

    addHost("left", panels.left);
    addHost("right", panels.right);
  }

  async _prepareContext() {

    const state = await getState();
    const skills = skillsList();

    // Per-user UI preferences (pane + collapse + add-on display). Avoid world-setting writes.
    const userUI = await getUserUIState();

    // Normalize tab data (no async here)
    const allowedTypes = knownSubsystemTypeSet();

    const tabs = (state.tabs ?? []).filter((t) => allowedTypes.has(t?.type)).map((t) => {
      const applySharedUI = (tab) => {
        const uiTab = userUI?.tabs?.[tab.id] ?? {};
        return { ...tab, contentCollapsed: !!uiTab.contentCollapsed };
      };

      if (t.type === "influence") {
        const fixed = ensureInfluenceDefaults(t);
        fixed.data.subjects = (fixed.data.subjects ?? []).map(ensureSubjectDefaults);
        // Keep tab keys consistent everywhere: "tab-<id>"
        fixed.tabKey = `tab-${fixed.id}`;
        fixed.safeLabel = (fixed.label ?? fixed.data?.title ?? fixed.data?.name ?? "Untitled").toString().trim() || "Untitled";
        return applySharedUI(fixed);
      }
      if (allowedTypes.has(t.type)) {
        const def = getSubsystem(t.type);
        const fallback = normalizeTabByType(t);
        const fixed = invokeSubsystemHook(def, "normalizeForPrepare", [t], { fallback, expectObject: true });
        fixed.tabKey = `tab-${fixed.id}`;
        fixed.safeLabel = (fixed.label ?? fixed.data?.title ?? fixed.data?.name ?? "Untitled").toString().trim() || "Untitled";
        return applySharedUI(fixed);
      }
      const safeLabel = (t.label ?? t.data?.title ?? t.data?.name ?? "Untitled").toString().trim() || "Untitled";
      return applySharedUI({ ...t, tabKey: `tab-${t.id}`, safeLabel });
    });

    // Respect tab visibility for players (GMs always see everything)
    const visibleTabs = game.user.isGM ? tabs : tabs.filter((t) => (t.visible === undefined ? true : !!t.visible));

    // If the current active tab is hidden for this user, fall back to Home
    const validKeys = new Set(["home", ...visibleTabs.map((t) => t.tabKey)]);
    if (!validKeys.has(this.activeTab)) this.activeTab = "home";
    try {
      globalThis.__MST_ACTIVE_TAB_ID__ = this.activeTab?.startsWith("tab-") ? this.activeTab.slice(4) : null;
    } catch (_) {}

    // Preload actors referenced by Influence subjects
    const actorCache = new Map();
    for (const t of visibleTabs) {
      if (t.type !== "influence") continue;
      for (const s of t.data?.subjects ?? []) {
        if (!s.actorUuid || actorCache.has(s.actorUuid)) continue;
        const doc = await fromUuid(s.actorUuid).catch(() => null);
        actorCache.set(s.actorUuid, doc);
      }
    }

    const subsystemPrepareCtx = {
      skills,
      userUI,
      labelForSkill,
      actorCache,
      ensureInfluenceDefaults,
      ensureSubjectDefaults,
    };

    const tabsWithActors = await Promise.all(visibleTabs.map(async (t) => {
      if (t.type !== "chase" && getSubsystem(t.type)?.prepareContext) {
        const prepared = await applySubsystemPrepareContext(t, subsystemPrepareCtx);
        return prepared ?? t;
      }

      if (t.type === "chase") {
        // Chase is rendered by an add-on template, but core must compute
        // isGMView correctly so GM Preview affects the whole tab.
        const fixed = applySubsystemDefaults(t);
        const isGMView = game.user.isGM && !fixed.data.gmPreview;
        const chaseTab = { ...fixed, isGMView };

        // Per-user UI state (players): obstacle collapse is personal (no world writes)
        const uiTab = (!game.user.isGM ? (userUI?.tabs?.[fixed.id] ?? {}) : {});
        const uiObstacleCollapsed = (!game.user.isGM && uiTab.obstacleCollapsed && typeof uiTab.obstacleCollapsed === "object")
          ? uiTab.obstacleCollapsed
          : {};
        if (!game.user.isGM && Array.isArray(chaseTab.data?.obstacles)) {
          chaseTab.data.obstacles = chaseTab.data.obstacles.map((o) => {
            if (!o?.id) return o;
            return (o.id in uiObstacleCollapsed) ? { ...o, collapsed: !!uiObstacleCollapsed[o.id] } : o;
          });
        }

        if (getSubsystem(t.type)?.prepareContext) {
          const prepared = await applySubsystemPrepareContext(chaseTab, subsystemPrepareCtx);
          return prepared ?? chaseTab;
        }

        // Convenience field used by the Chase header to show MaxCP.
        if (Array.isArray(chaseTab.data?.obstacles)) {
          chaseTab.data.obstacles = chaseTab.data.obstacles.map((o) => {
            const checks = Array.isArray(o?.checks) ? o.checks.map((c) => ({
              ...c,
              skillLabel: labelForSkill(c?.skill, skills),
            })) : [];
            return { ...o, checks };
          });
        }

        const stage = Number(chaseTab.data.stage) || 1;
        const obstacles = Array.isArray(chaseTab.data.obstacles) ? chaseTab.data.obstacles : [];
        const active = obstacles.find((o) => (Number(o?.stage) || 0) === stage)
          ?? obstacles[Math.max(0, stage - 1)]
          ?? null;
        const activeMaxCp = active ? (Number(active.maxCp) || 0) : 0;

        return { ...chaseTab, data: { ...(chaseTab.data ?? {}), activeMaxCp } };
      }

      // Fallback: normalize any other registered subsystem and honor gmPreview.
      const fixed = normalizeTabByType(t);
      const isGMView = game.user.isGM && !fixed.data?.gmPreview;
      return { ...fixed, isGMView };
    }));

    // Build MST context for subsystem templates / add-ons
    const coreMod = game.modules?.get(MST.ID);
    const addonVersions = Object.entries(MST.LOCK_GUARD?.MIN_ADDONS ?? {}).map(([id, min]) => {
      const mod = game.modules?.get(id);
      // Keep subsystem display names uniform even if an add-on's manifest title differs.
      const rawLabel = (mod?.title ?? id).toString();
      const label = (id === "muertes-subsystem-infiltration")
        ? "MST - Infiltration"
        : rawLabel;
      return {
        id,
        label,
        version: (mod?.version ?? "").toString(),
        enabled: !!mod?.active,
        min: (min ?? "").toString(),
      };
    });

    const lastWrite = globalThis.__MST_LAST_STATE_WRITE__ ?? null;
    const lastWriteAgeMs = lastWrite?.t != null ? Math.max(0, (globalThis.performance?.now?.() ?? Date.now()) - Number(lastWrite.t)) : null;
    const lockIssues = Array.isArray(globalThis.__MST_LOCK_BLOCK__) ? globalThis.__MST_LOCK_BLOCK__.slice() : [];
    const playersCanOpen = !!game.settings.get(MST.ID, "playersCanOpen");
    const playersCanEdit = !!game.settings.get(MST.ID, "playersCanEdit");
    const debugEnabled = !!game.settings.get(MST.ID, "debug");
    const totalTabs = Array.isArray(state.tabs) ? state.tabs.length : 0;
    const hiddenTabs = game.user.isGM
      ? tabs.filter((t) => !(t.visible === undefined ? true : !!t.visible)).length
      : Math.max(0, totalTabs - tabsWithActors.length);
    const allStatusRows = [{
      id: MST.ID,
      label: (coreMod?.title ?? "Core").toString(),
      version: (coreMod?.version ?? "0.0.0").toString(),
      enabled: !!coreMod?.active,
      min: (MST.LOCK_GUARD?.MIN_CORE ?? "").toString(),
      isCore: true,
    }, ...addonVersions.map((a) => ({ ...a, isCore: false }))];

      const tabPanels = (typeof listTabPanels === "function" ? listTabPanels() : []);
      const activeTabId = this.activeTab?.startsWith("tab-") ? this.activeTab.slice(4) : "";
      const activeTab = activeTabId ? tabsWithActors.find((tab) => tab.id === activeTabId) : null;
      const tabPanelsVisible = !!activeTab && tabPanels.some((panel) => tabPanelEnabled(panel, activeTab, {
        isGM: game.user.isGM,
        canEdit: canEditTracker(),
        activeTab: this.activeTab,
      }));

    const navTabs = game.user.isGM
      ? tabsWithActors.filter((t) => (t.visible === undefined ? true : !!t.visible))
      : tabsWithActors;
    const hiddenNavTabs = game.user.isGM
      ? tabsWithActors.filter((t) => !(t.visible === undefined ? true : !!t.visible))
      : [];
    const hasHiddenNavTabs = hiddenNavTabs.length > 0;
    const activeHiddenTab = hiddenNavTabs.some((t) => t.tabKey === this.activeTab);
    const navWidth = Math.min(320, Math.max(96, Number(userUI?.navWidth) || 112));

    const mstCtx = {
      version: moduleVersion(),
      isGM: game.user.isGM,
      canEdit: canEditTracker(),
      hasTabPanels: tabPanels.length > 0,
      tabPanelsVisible,
      navTabs,
      hiddenNavTabs,
      hasHiddenNavTabs,
      activeHiddenTab,
      navWidth,
      versions: {
        core: {
          id: MST.ID,
          version: (coreMod?.version ?? "0.0.0").toString(),
          title: (coreMod?.title ?? "Core").toString(),
        },
        addons: addonVersions,
        lock: {
          minCore: (MST.LOCK_GUARD?.MIN_CORE ?? "").toString(),
        },
        hasVisibleTabs: tabsWithActors.length > 0,
      },
      diagnostics: {
        playersCanOpen,
        playersCanEdit,
        debugEnabled,
        totalTabs,
        visibleTabs: tabsWithActors.length,
        hiddenTabs,
        activeTab: this.activeTab,
        lockIssues,
        hasLockIssues: lockIssues.length > 0,
        lastWriteUserId: (lastWrite?.userId ?? "").toString(),
        lastWriteAgeMs: Number.isFinite(lastWriteAgeMs) ? Math.round(lastWriteAgeMs) : null,
        rerenderSuppressMs: 1500,
        statusRows: allStatusRows,
      },
      skills,
      types: (typeof mstAvailableTypes === "function" ? mstAvailableTypes() : (typeof SUBSYSTEM_TYPES !== "undefined" ? SUBSYSTEM_TYPES : [])),
      tabs: tabsWithActors,
      activeTab: this.activeTab,
    };

    const subsystemHtmlById = {};
    const tabPanelHtmlById = {};
    const addonRenderedTypes = knownSubsystemTypeSet();
    for (const t of tabsWithActors) {
      if (!addonRenderedTypes.has(t.type)) continue;
      subsystemHtmlById[t.id] = await renderSubsystemTabHtml(t, mstCtx);
      const left = [];
      const right = [];
        for (const panel of tabPanels) {
          if (tabPanelEnabled(panel, t, mstCtx)) {
            const html = await renderTabPanelHtml(panel, t, mstCtx);
            if (!html) continue;
            const side = tabPanelPosition(panel, t, mstCtx) === "right" ? right : left;
            side.push({ id: panel.id, label: panel.label, html });
          }
      }
      tabPanelHtmlById[t.id] = {
        left,
        right,
        hasLeft: left.length > 0,
        hasRight: right.length > 0,
        hasPanels: left.length > 0 || right.length > 0,
      };
    }

    return { mst: { ...mstCtx, subsystemHtmlById, tabPanelHtmlById } };
  }

  _onRender(context, options) {
    // When binding from _attachPartListeners, the DOM is already in `options.html`.
    if (!options?.fromAttachPart) super._onRender(context, options);

    // Foundry parts may be jQuery-like; normalize to an actual HTMLElement.
    const root = options?.html?.[0] ?? options?.html ?? this.element?.[0] ?? this.element;
    if (!root) return;

    // Apply scroll anchor after the DOM exists
    // Restore scroll position after rerender
    this._restoreScroll();

    // Apply scroll anchor after the DOM exists
    this._applyScrollAnchor();

    // Resizable subsystem bookmark rail. The preference is personal to each user
    // and is committed only when dragging ends, avoiding repeated flag writes.
    const navMain = root.querySelector(".mst-main");
    const navResize = root.querySelector(".mst-navResize");
    if (navMain && navResize) {
      const minWidth = 96;
      const maxWidth = 320;
      const clampWidth = (value) => Math.min(maxWidth, Math.max(minWidth, Math.round(Number(value) || 112)));
      const applyWidth = (value) => {
        const width = clampWidth(value);
        navMain.style.setProperty("--mst-nav-width", `${width}px`);
        navResize.setAttribute("aria-valuenow", String(width));
        return width;
      };
      const saveWidth = async (width) => {
        const uiState = await getUserUIState();
        await setUserUIState({ ...uiState, navWidth: clampWidth(width) });
      };

      navResize.addEventListener("pointerdown", (ev) => {
        if (ev.button !== 0) return;
        ev.preventDefault();
        const startX = ev.clientX;
        const startWidth = navMain.querySelector(".mst-tabs")?.getBoundingClientRect?.().width ?? 112;
        navMain.classList.add("mst-resizingNav");
        navResize.setPointerCapture?.(ev.pointerId);

        const onMove = (moveEvent) => applyWidth(startWidth + moveEvent.clientX - startX);
        const onEnd = async (endEvent) => {
          navResize.removeEventListener("pointermove", onMove);
          navResize.removeEventListener("pointerup", onEnd);
          navResize.removeEventListener("pointercancel", onEnd);
          navResize.releasePointerCapture?.(endEvent.pointerId);
          navMain.classList.remove("mst-resizingNav");
          await saveWidth(navResize.getAttribute("aria-valuenow"));
        };

        navResize.addEventListener("pointermove", onMove);
        navResize.addEventListener("pointerup", onEnd);
        navResize.addEventListener("pointercancel", onEnd);
      });

      navResize.addEventListener("keydown", async (ev) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(ev.key)) return;
        ev.preventDefault();
        const current = Number(navResize.getAttribute("aria-valuenow")) || 112;
        const next = ev.key === "Home"
          ? minWidth
          : ev.key === "End"
            ? maxWidth
            : current + (ev.key === "ArrowRight" ? 12 : -12);
        await saveWidth(applyWidth(next));
      });
    }
    // =========================
    // Shared Check Builder UI: Skill/Save + Lore toggle
    // Keeps Save dropdown hidden unless "Save" selected,
    // and Lore name hidden unless Skill == "Lore".
    // =========================
    const syncCheckBuilder = (builder) => {
      if (!builder) return;
      const typeSel = builder.querySelector('[data-role="mst-type"]');
      const saveSel = builder.querySelector('[data-role="mst-save"]');
	      // IMPORTANT: scope to this builder only. Do not depend on outer vars (tabId/obstacleId)
	      // or we break rendering with ReferenceError and cross-wire builders across subsystems.
	      const skillSel = builder.querySelector('select[data-role="mst-skill"], [data-role="mst-skill"]');
      const loreInput = builder.querySelector('[data-role="mst-lore"]');
      const attackHint = builder.querySelector('[data-role="mst-attack-hint"]');

      const mode = (typeSel?.value ?? "skill").toString();
      const isSave = mode === "save";
      const isAttack = mode === "attack";

      builder.classList.toggle("is-save", isSave);
      builder.classList.toggle("is-skill", !isSave && !isAttack);
      builder.classList.toggle("is-attack", isAttack);

      // Defensive inline display in case CSS is overridden elsewhere
      if (saveSel) saveSel.style.display = isSave ? "" : "none";
      if (skillSel) skillSel.style.display = (!isSave && !isAttack) ? "" : "none";
      if (loreInput) loreInput.style.display = "none";
      if (attackHint) attackHint.style.display = isAttack ? "" : "none";

      const chosen = (skillSel?.value ?? "").toString();
      const isLore = !isSave && !isAttack && chosen === "lore";
      builder.classList.toggle("is-lore", isLore);
      if (loreInput) loreInput.style.display = isLore ? "" : "none";
    };

    // Init + bind change handlers for every builder in the sheet
    root.querySelectorAll("[data-mst-check-builder]").forEach((builder) => {
      const typeSel = builder.querySelector('[data-role="mst-type"]');
	      // IMPORTANT: scope to this builder only. Do not depend on outer vars (tabId/obstacleId)
	      // or we break non-infiltration builders and trigger ReferenceError on render.
	      const skillSel = builder.querySelector('[data-role="mst-skill"]');
      typeSel?.addEventListener("change", () => syncCheckBuilder(builder));
      skillSel?.addEventListener("change", () => syncCheckBuilder(builder));
      syncCheckBuilder(builder);
    });

    // GM Edit / Player View toggle (gmPreview) - used by Research/Influence/Chase
    root.querySelectorAll("[data-action='mst-toggle-gm-preview']").forEach((btn) => {
      btn.addEventListener("click", async (ev) => {
        ev.preventDefault();
        const tabId = btn.dataset.tabId;
        if (!tabId) return;

        const changed = await updateTabState(tabId, (t) => {
          if (!knownSubsystemTypeSet().has(t.type)) return t;
          const fixed = normalizeTabByType(t);
          return { ...fixed, data: { ...(fixed.data ?? {}), gmPreview: !fixed.data.gmPreview } };
        });

        if (changed) this._rerenderKeepScroll();
      });
    });

    // Tab-level View/Hidden toggle
    if (game.user.isGM) {
      root.querySelectorAll("[data-action='mst-toggle-tab-visible']").forEach((btn) => {
        btn.addEventListener("click", async (ev) => {
          ev.preventDefault();
          const tabId = btn.dataset.tabId;
          if (!tabId) return;

          const changed = await updateTabState(tabId, (t) => {
            const current = (t.visible === undefined) ? true : !!t.visible;
            return { ...t, visible: !current };
          }, { normalize: false });

          if (changed) this._rerenderKeepScroll();
        });
      });
    }

    const subsystemListenerDeps = {
      getState,
      setState,
      updateState,
      updateTabState,
      updateUserUITab,
      toNum,
      skillsList,
      labelForSkill,
      secretSkillRoll,
      mstPostChat,
      mstChatCheckRow,
      safeID,
      confirmDanger,
      actorUuidFromDrop,
      ensureInfluenceDefaults,
      ensureSubjectDefaults,
      ensureCheckDefaults,
      ensureThresholdDefaults,
      promptPickActor,
    };
    for (const def of listSubsystems()) {
      invokeSubsystemHook(def, "bindCoreListeners", [root, this, subsystemListenerDeps]);
    }
    for (const panel of (typeof listTabPanels === "function" ? listTabPanels() : [])) {
      invokeTabPanelHook(panel, "bindListeners", [root, this, subsystemListenerDeps]);
    }
    this._renderExternalPanels(root, context, subsystemListenerDeps);

    root.querySelectorAll("[data-action='mst-toggle-tab-panels']").forEach((btn) => {
      btn.addEventListener("click", async (ev) => {
        ev.preventDefault();
        if (!game.user?.isGM) return;
        const tabId = this.activeTab?.startsWith("tab-") ? this.activeTab.slice(4) : "";
        if (!tabId) return;
        const panels = (typeof listTabPanels === "function" ? listTabPanels() : [])
          .filter((panel) => typeof panel?.setEnabled === "function");
        if (!panels.length) return;
        const state = await getState({ fresh: true });
        const tab = (state.tabs ?? []).find((item) => item?.id === tabId);
        if (!tab) return;
        const enabled = panels.some((panel) => tabPanelEnabled(panel, tab, { isGM: true, activeTab: this.activeTab }));
        for (const panel of panels) {
          await invokeTabPanelHookAsync(panel, "setEnabled", [tab, !enabled, {
            updateTabState,
            getState,
          }, { app: this }], { fallback: false });
        }
        this._rerenderKeepScroll();
      });
    });

    // Home diagnostics helpers
    root.querySelectorAll("[data-action='mst-copy-diagnostics']").forEach((btn) => {
      btn.addEventListener("click", async (ev) => {
        ev.preventDefault();
        try {
          const state = await getState();
          const tabs = Array.isArray(state?.tabs) ? state.tabs : [];
          const coreMod = game.modules?.get(MST.ID);
          const lines = [];
          lines.push(`[MST] Diagnostic Report`);
          lines.push(`Core: ${(coreMod?.version ?? "0.0.0").toString()}`);
          lines.push(`User: ${(game.user?.name ?? "Unknown")} (${(game.user?.id ?? "").toString()}) GM=${!!game.user?.isGM}`);
          lines.push(`Foundry: ${(game.release?.generation ?? game.version ?? "Unknown")}`);
          lines.push(`Permissions: open=${!!game.settings.get(MST.ID, "playersCanOpen")} edit=${!!game.settings.get(MST.ID, "playersCanEdit")} debug=${!!game.settings.get(MST.ID, "debug")}`);
          lines.push(`Tabs: total=${tabs.length} active=${this.activeTab ?? "home"}`);
          const lastWrite = globalThis.__MST_LAST_STATE_WRITE__ ?? null;
          const lastWriteAgeMs = lastWrite?.t != null ? Math.max(0, (globalThis.performance?.now?.() ?? Date.now()) - Number(lastWrite.t)) : null;
          lines.push(`LastWrite: user=${(lastWrite?.userId ?? "none").toString()} ageMs=${Number.isFinite(lastWriteAgeMs) ? Math.round(lastWriteAgeMs) : "n/a"}`);
          const issues = Array.isArray(globalThis.__MST_LOCK_BLOCK__) ? globalThis.__MST_LOCK_BLOCK__ : [];
          lines.push(`LockIssues: ${issues.length}`);
          for (const issue of issues) lines.push(` - ${issue}`);
          const statusRows = [{ id: MST.ID, label: (coreMod?.title ?? "Core").toString(), version: (coreMod?.version ?? "0.0.0").toString(), enabled: !!coreMod?.active, min: (MST.LOCK_GUARD?.MIN_CORE ?? "").toString() }, ...(Object.entries(MST.LOCK_GUARD?.MIN_ADDONS ?? {}).map(([id, min]) => {
            const mod = game.modules?.get(id);
            return {
              id,
              label: (mod?.title ?? id).toString(),
              version: (mod?.version ?? "").toString(),
              enabled: !!mod?.active,
              min: (min ?? "").toString(),
            };
          }))];
          lines.push(`Modules:`);
          for (const row of statusRows) {
            lines.push(` - ${row.label} | ${row.id} | v${row.version || "-"} | ${row.enabled ? "enabled" : "disabled/missing"} | min ${row.min || "-"}`);
          }
          const hookRows = listSubsystems().map((sub) => {
            const names = ["ensureDefaults", "normalizeForPrepare", "prepareContext", "bindCoreListeners", "activateListeners", "onRender"]
              .filter((name) => typeof sub?.[name] === "function");
            return ` - ${sub?.id ?? "unknown"}: ${names.join(", ") || "no optional hooks"}`;
          });
          lines.push(`SubsystemHooks:`);
          for (const row of hookRows) lines.push(row);
          const report = lines.join("\n");
          await navigator.clipboard.writeText(report);
          ui.notifications?.info?.(`${MST.ABBR}: Diagnostic report copied.`);
        } catch (err) {
          console.error("[MST] Failed to copy diagnostics", err);
          ui.notifications?.error?.(`${MST.ABBR}: Failed to copy diagnostics. See console.`);
        }
      });
    });

    root.querySelectorAll("[data-action='mst-clear-local-write']").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        try {
          delete globalThis.__MST_LAST_STATE_WRITE__;
          ui.notifications?.info?.(`${MST.ABBR}: Cleared local write marker.`);
          this._rerenderKeepScroll();
        } catch (err) {
          console.error("[MST] Failed to clear local write marker", err);
          ui.notifications?.error?.(`${MST.ABBR}: Failed to clear local write marker. See console.`);
        }
      });
    });

    // Tabs
    root.querySelectorAll("[data-mst-tab]").forEach((el) => {
      el.addEventListener("click", (ev) => {
        ev.preventDefault();
        this.activeTab = el.dataset.mstTab;
        this._rerenderKeepScroll();
      });
    });

    
    // GM: Show the tracker to players (force-open on their screens)
    root.querySelectorAll("[data-action='mst-show-to-players']").forEach((btn) => {
      btn.addEventListener("click", async (ev) => {
        ev.preventDefault();

        if (!game.user.isGM) {
          ui.notifications.warn(`${MST.ABBR}: Only a GM can show the tracker to players.`);
          return;
        }

        const tabKey = this.activeTab ?? "home";
        const payload = {
          action: "mst-open-tracker",
          senderId: game.user.id,
          tabKey,
          requestId: foundry.utils.randomID(),
          openedAt: Date.now(),
        };
        try {
          game.socket?.emit?.(`module.${MST.ID}`, payload);
          await game.settings.set(MST.ID, "remoteOpenRequest", payload);
          ui.notifications?.info?.(`${MST.ABBR}: Sent "Open for Players".`);
        } catch (err) {
          console.error("[MST] Failed to emit Open for Players request", err);
          ui.notifications?.error?.(`${MST.ABBR}: Failed to open for players. See console.`);
        }
      });
    });

// Import/Export builds (Simple Knowledge-style single dialog)
    root.querySelectorAll("[data-action='mst-io-tools']").forEach((btn) => {
      btn.addEventListener("click", async (ev) => {
        ev.preventDefault();

        if (!game.user.isGM) {
          ui.notifications.warn(`${MST.ABBR}: Only a GM can import/export builds.`);
          return;
        }

        const state = await getState();
        const tabs = Array.isArray(state.tabs) ? state.tabs : [];
        const tabKey = this.activeTab;
        const activeId = tabKey?.startsWith("tab-") ? tabKey.slice(4) : null;
        const activeTab = activeId ? tabs.find((t) => String(t.id) === String(activeId)) : (tabs[0] ?? null);
        const tabName = activeTab?.label ?? "Build";

        const exportTab = () => JSON.stringify(activeTab ?? {}, null, 2);
        const exportAll = () => JSON.stringify({ schemaVersion: state.schemaVersion ?? MST.SCHEMA_VERSION, tabs }, null, 2);

        const content = `
          <div class="mst-json-tools">
            <div class="mst-json-top">
              <div class="mst-json-col">
                <div class="mst-json-title">Export</div>
                <div class="mst-json-grid mst-json-grid-3">
                  <button type="button" data-action="exp-tab" class="mst-json-btn mst-json-btn-export">Selected Build</button>
                  <button type="button" data-action="exp-all" class="mst-json-btn mst-json-btn-export">All Builds</button>
                  <button type="button" data-action="dl-json" class="mst-json-btn mst-json-btn-export">Download</button>
                </div>
              </div>

              <div class="mst-json-col">
                <div class="mst-json-title">Import <span class="mst-muted">(GM only)</span></div>
                <button type="button" data-action="upload-json" class="mst-json-btn mst-json-btn-import mst-json-upload-btn">Upload JSON File</button>
                <div class="mst-json-grid mst-json-grid-2">
                  <button type="button" data-action="imp-tab" class="mst-json-btn mst-json-btn-import">Into ${foundry.utils.escapeHTML(tabName)}</button>
                  <button type="button" data-action="imp-all" class="mst-json-btn mst-json-btn-import">All Builds</button>
                </div>
                <input type="file" name="mstImportFile" accept=".json,application/json" hidden />
                <div class="mst-json-file" data-role="mst-import-filename">No file selected</div>
              </div>
            </div>

            <textarea name="json" rows="16" class="mst-json-text" spellcheck="false" placeholder="Click Export to generate JSON, or paste JSON here to import."></textarea>
            <div class="mst-json-help">Upload or paste JSON above. Importing all builds can add tabs or build over the current tabs.</div>
          </div>
        `;

        const dlg = new foundry.applications.api.DialogV2({
          window: { title: `${MST.ABBR}: Import/Export Builds`, resizable: true },
          content,
          buttons: [{ action: "close", label: "Close", default: true }]
        }, { position: { width: 620 } });

        await dlg.render({ force: true });

        const dlgRoot = (dlg.element instanceof HTMLElement)
          ? dlg.element
          : (dlg.element?.[0] instanceof HTMLElement)
            ? dlg.element[0]
            : null;
        if (!dlgRoot) return;
        dlgRoot.classList.add("mst-json-dialog");

        const ta = dlgRoot.querySelector('textarea[name="json"]');
        const fileInput = dlgRoot.querySelector('input[name="mstImportFile"]');
        const fileLabel = dlgRoot.querySelector('[data-role="mst-import-filename"]');
        const getText = () => (ta?.value ?? "").trim();
        const setText = (v) => { if (ta) ta.value = v ?? ""; };

        fileInput?.addEventListener("change", async () => {
          const file = fileInput.files?.[0];
          if (!file) return;
          if (fileLabel) fileLabel.textContent = file.name;
          try {
            setText(await file.text());
          } catch (err) {
            console.error(err);
            ui.notifications.error(`${MST.ABBR}: Failed to read JSON file.`);
          }
        });

        let lastExportMode = "tab"; // "tab" | "all"

        const _mstSanitize = (s) => String(s ?? "build")
          .trim()
          .toLowerCase()
          .replace(/\s+/g, "-")
          .replace(/[^a-z0-9\-_.]/g, "")
          .replace(/-+/g, "-")
          .replace(/^[-_.]+|[-_.]+$/g, "") || "build";

        const _mstTimestamp = () => {
          const d = new Date();
          const pad = (n) => String(n).padStart(2, "0");
          return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
        };

        const _mstDownloadName = () => {
          const ts = _mstTimestamp();
          if (lastExportMode === "all") return `mst-all-builds-${ts}.json`;
          return `mst-build-${_mstSanitize(tabName)}-${ts}.json`;
        };

        // Auto-generate Selected Build on open
        setText(exportTab());
        lastExportMode = "tab";

        const normalizeTab = async (t) => {
          if (!t || typeof t !== "object") return null;
          if (!knownSubsystemTypeSet().has(t.type)) return null;
          const base = deepClone(t);
          let fixed = normalizeTabByType(base);
          if (fixed.type === "influence") fixed = await resolveActorUuidsForImportedInfluenceTab(fixed);
          return fixed;
        };

        dlgRoot.addEventListener("click", async (e) => {
          const b = e.target?.closest?.("button[data-action]");
          if (!b) return;
          e.preventDefault();

          const action = b.dataset.action;

          if (action === "exp-tab") { setText(exportTab()); lastExportMode = "tab"; return; }
          if (action === "exp-all") { setText(exportAll()); lastExportMode = "all"; return; }
          if (action === "upload-json") {
            if (fileInput) {
              fileInput.value = "";
              fileInput.click();
            }
            return;
          }

          if (action === "dl-json") {
            const data = getText() || exportTab();
            const filename = _mstDownloadName();
            if (globalThis.saveDataToFile) {
              globalThis.saveDataToFile(data, "application/json", filename);
              return;
            }
            const blob = new Blob([data], { type: "application/json" });
            const a = document.createElement("a");
            a.href = URL.createObjectURL(blob);
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(a.href), 1000);
            return;
          }

          // Import actions are GM-only
          if (!canEditTracker()) {
            ui.notifications.warn("You don't have permission to import builds (view-only mode)." );
            return;
          }

          let parsed;
          try {
            parsed = JSON.parse(getText());
          } catch (err) {
            ui.notifications.error(`${MST.ABBR}: Invalid JSON.`);
            console.error(err);
            return;
          }

          if (action === "imp-tab") {
            if (!activeTab?.id) {
              ui.notifications.error(`${MST.ABBR}: No build selected.`);
              return;
            }

            const incoming = Array.isArray(parsed?.tabs)
              ? (parsed.tabs.find(t => String(t?.id) === String(activeTab.id)) ?? parsed.tabs[0] ?? null)
              : parsed;

            if (!incoming) {
              ui.notifications.error(`${MST.ABBR}: JSON is not a build export.`);
              return;
            }

            if (incoming?.type && incoming.type !== activeTab.type) {
              ui.notifications.error(`${MST.ABBR}: Build type mismatch. Expected "${activeTab.type}".`);
              return;
            }

            const normalized = await normalizeTab({ ...incoming, id: activeTab.id, type: activeTab.type, label: activeTab.label });
            if (!normalized) {
              ui.notifications.error(`${MST.ABBR}: JSON is not a valid build.`);
              return;
            }

            await updateTabState(activeTab.id, () => normalized, { normalize: false });
            this._rerenderKeepScroll();
            ui.notifications.info(`${MST.ABBR}: Build updated.`);
            return;
          }

          if (action === "imp-all") {
            const incomingTabs = Array.isArray(parsed?.tabs) ? parsed.tabs : [parsed];
            const normalized = [];
            for (const t of incomingTabs) {
              const n = await normalizeTab(t);
              if (n) normalized.push(n);
            }

            if (!normalized.length) {
              ui.notifications.error(`${MST.ABBR}: No valid builds found in JSON.`);
              return;
            }

            const regenerated = normalized.map(regenerateTabIds);
            const currentState = await getState();
            const currentTabs = Array.isArray(currentState?.tabs) ? currentState.tabs : [];
            const importMode = await chooseAllImportMode({
              currentCount: currentTabs.length,
              importCount: regenerated.length,
            });
            if (!importMode || importMode === "cancel") return;

            await updateState((state) => {
              const tabs = importMode === "append"
                ? [...(Array.isArray(state?.tabs) ? state.tabs : []), ...regenerated]
                : regenerated;
              return { ...state, tabs };
            });
            this.activeTab = regenerated[0] ? `tab-${regenerated[0].id}` : "home";
            this._rerenderKeepScroll();
            ui.notifications.info(`${MST.ABBR}: ${importMode === "append" ? "Added" : "Imported"} ${regenerated.length} build(s).`);
          }
        });
      });
    });

    // Import builds (edit only)
    root.querySelectorAll("[data-action='mst-import-build']").forEach((btn) => {
      btn.addEventListener("click", async (ev) => {
        ev.preventDefault();

        if (!canEditTracker()) {
          return ui.notifications.warn("You don't have permission to import builds (view-only mode)." );
        }

        const dialogHtml = `
          <div class="mst-dialog">
            <p class="mst-muted">Import an exported JSON file, or paste JSON below. Import will add new subsystem tabs.</p>

            <div style="display:flex; gap:8px; align-items:center; margin:8px 0 10px;">
              <button type="button" class="mst-mini" data-action="mst-import-browse"><i class="fas fa-folder-open"></i> Browse...</button>
              <span class="mst-muted" data-role="mst-import-filename">No file selected</span>
              <input type="file" name="mstImportFile" accept=".json,application/json" style="display:none;" />
            </div>

            <textarea name="mstImportJson" rows="16" style="width:100%;" placeholder="{ ... }"></textarea>
            <label style="display:flex; gap:8px; align-items:center; margin-top:8px;">
              <input type="checkbox" name="mstImportIncludeActors" checked /> Attempt to keep actor UUID links (will clear if missing)
            </label>
          </div>
        `;
        // Build and open the dialog using DialogV2 (V14) with a plain-DOM render hook,
        // falling back to legacy Dialog (V13) when DialogV2 is unavailable.
        // All DOM queries use querySelector - no jQuery.
        const attachImportListeners = (root) => {
          const fileInput = root.querySelector("[name='mstImportFile']");
          const browseBtn = root.querySelector("[data-action='mst-import-browse']");
          const fileLabel = root.querySelector("[data-role='mst-import-filename']");
          const textarea = root.querySelector("[name='mstImportJson']");

          if (browseBtn && fileInput) {
            browseBtn.addEventListener("click", (e) => {
              e.preventDefault();
              fileInput.value = "";
              fileInput.click();
            });

            fileInput.addEventListener("change", async () => {
              const file = fileInput.files?.[0];
              if (!file) return;
              if (fileLabel) fileLabel.textContent = file.name;
              try {
                const text = await file.text();
                if (textarea) textarea.value = text;
              } catch (err) {
                console.error(err);
                ui.notifications.error("Failed to read file.");
              }
            });
          }
        };

        const doImport = async (dialogRoot) => {
          const raw = (dialogRoot.querySelector("[name='mstImportJson']")?.value ?? "").toString();
          if (!raw.trim()) { ui.notifications.warn("Paste JSON to import."); return false; }

          let parsed;
          try { parsed = JSON.parse(raw); }
          catch (_) { ui.notifications.error("Invalid JSON."); return false; }

          const importTabs = Array.isArray(parsed?.tabs) ? parsed.tabs : [];
          if (!importTabs.length) { ui.notifications.warn("No tabs found in this export."); return false; }

          const allowActors = !!dialogRoot.querySelector("[name='mstImportIncludeActors']")?.checked;

          const normalized = [];
          for (const t of importTabs) {
            if (!t || typeof t !== "object") continue;
            if (!knownSubsystemTypeSet().has(t.type)) continue;

            const base = deepClone(t);
            let fixed = normalizeTabByType(base);

            if (fixed.type === "influence" && !allowActors) {
              fixed = stripActorLinksFromInfluenceTab(fixed);
            }

            fixed = regenerateTabIds(fixed);

            if (fixed.type === "influence" && allowActors) {
              fixed = await resolveActorUuidsForImportedInfluenceTab(fixed);
            }

            normalized.push(fixed);
          }

          if (!normalized.length) { ui.notifications.warn("Nothing valid to import."); return false; }

          await updateState((state) => {
            const tabs = Array.isArray(state?.tabs) ? [...state.tabs, ...normalized] : [...normalized];
            return { ...state, tabs };
          });
          this.activeTab = `tab-${normalized[0].id}`;
          this._rerenderKeepScroll();
          ui.notifications.info(`Imported ${normalized.length} tab(s).`);
          return true;
        };

        if (typeof foundry?.applications?.api?.DialogV2 !== "undefined") {
          // V14 path: DialogV2
          const dlg = new foundry.applications.api.DialogV2({
            window: { title: "Import Subsystem Builds" },
            content: dialogHtml,
            buttons: [
              {
                action: "import",
                label: "Import as New Tabs",
                callback: async (event, button, dialog) => {
                  const dialogRoot = dialog.element instanceof HTMLElement ? dialog.element : dialog.element?.[0];
                  await doImport(dialogRoot);
                  // Return false to keep dialog open on validation failure; close on success
                  return false;
                },
              },
              { action: "cancel", label: "Cancel", default: true },
            ],
          }, { position: { width: 540 } });

          await dlg.render({ force: true });

          const dlgRoot = dlg.element instanceof HTMLElement ? dlg.element : dlg.element?.[0];
          if (dlgRoot) attachImportListeners(dlgRoot);
        } else {
          // V13 fallback: legacy Dialog with querySelector (no jQuery)
          new Dialog({
            title: "Import Subsystem Builds",
            content: dialogHtml,
            render: (html) => {
              const r = html?.[0] ?? html;
              if (r) attachImportListeners(r);
            },
            buttons: {
              import: {
                label: "Import as New Tabs",
                callback: async (html) => {
                  const r = html?.[0] ?? html;
                  if (r) await doImport(r);
                },
              },
              cancel: { label: "Cancel" },
            },
            default: "import",
          }).render(true);
        }
      });
    });

    // Add subsystem tab
    root.querySelector("[data-action='mst-add-tab']")?.addEventListener("click", async (ev) => {
      ev.preventDefault();

      const type = root.querySelector("[name='mstNewType']")?.value;
      const label = (root.querySelector("[name='mstNewLabel']")?.value ?? "").toString().trim();

      if (!type) return ui.notifications.warn("Choose a subsystem type.");
      if (!label) return ui.notifications.warn("Enter a title for the new subsystem tab.");

      const newTab = { id: safeID(), type, label, data: {} };
      const seeded = normalizeTabByType(newTab);

      await updateState((state) => {
        const tabs = Array.isArray(state?.tabs) ? [...state.tabs, seeded] : [seeded];
        return { ...state, tabs };
      });
      this.activeTab = `tab-${newTab.id}`;
      this._rerenderKeepScroll();
    });

    // Remove tab (confirm)
    root.querySelectorAll("[data-action='mst-remove-tab']").forEach((btn) => {
      btn.addEventListener("click", async (ev) => {
        ev.preventDefault();
        const tabId = btn.dataset.tabId;
        if (!tabId) return;

        const ok = await confirmDanger({
          title: "Remove Subsystem Tab",
          body: "Remove this subsystem tab? This cannot be undone.",
          yes: "Remove",
          no: "Cancel",
        });
        if (!ok) return;

        await updateState((state) => ({
          ...state,
          tabs: (state?.tabs ?? []).filter((t) => t.id !== tabId),
        }));

        this.activeTab = "home";
        this._rerenderKeepScroll();
      });
    });

    // Tab Title (rename Label -> Title)
    root.querySelectorAll("[data-action='mst-save-title']").forEach((input) => {
      input.addEventListener("change", async () => {
        const tabId = input.dataset.tabId;
        if (!tabId) return;

        const value = (input.value ?? "").toString().trim();

        await updateTabState(tabId, (t) => ({ ...t, label: value || "Unnamed" }), { normalize: false });

        this._rerenderKeepScroll();
      });
    });

    root.querySelectorAll("[data-action='mst-toggle-tab-content-collapse']").forEach((btn) => {
      btn.addEventListener("click", async (ev) => {
        ev.preventDefault();
        const tabId = btn.dataset.tabId;
        if (!tabId) return;

        const currentCollapsed = btn.dataset.collapsed === "true";
        await updateUserUITab(tabId, (uiTab) => ({
          ...uiTab,
          contentCollapsed: !currentCollapsed,
        }));
        this._rerenderKeepScroll();
      });
    });

    // Open Foundry Settings (Simple Knowledge-style Home button)
    root.querySelectorAll("[data-action='mst-open-settings']").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        try {
          game.settings?.sheet?.render(true);
        } catch (_) {}
      });
    });

    // GM Information toggle (GM only)
    if (game.user.isGM) {
      root.querySelectorAll("[data-action='mst-toggle-gm-info']").forEach((btn) => {
        btn.addEventListener("click", async (ev) => {
          ev.preventDefault();
          const tabId = btn.dataset.tabId;
          if (!tabId) return;

          await updateTabState(tabId, (t) => {
            const base = { ...(t ?? {}) };
            base.data = { ...(base.data ?? {}) };
            base.data.gmInfoCollapsed = !base.data.gmInfoCollapsed;
            return normalizeTabByType(base);
          });
          this._rerenderKeepScroll();
        });
      });

      root.querySelectorAll("[data-action='mst-set-gm-info']").forEach((ta) => {
        ta.addEventListener("change", async (ev) => {
          ev.preventDefault();
          const tabId = ta.dataset.tabId;
          if (!tabId) return;

          const nextText = (ta.value ?? "").toString();
          await updateTabState(tabId, (t) => {
            const base = { ...(t ?? {}) };
            base.data = { ...(base.data ?? {}) };
            base.data.gmInfoText = nextText;
            return normalizeTabByType(base);
          });
          this._rerenderKeepScroll();
        });
      });
    }

// DC Adjust (GM only) - stored per-tab (no bleed) and applied everywhere on that tab
if (game.user.isGM) {
  root.querySelectorAll("[data-action='mst-set-dc-adjust']").forEach((input) => {
    const commit = async () => {
      const tabId = input.dataset.tabId;
      if (!tabId) return;
      const raw = (input.value ?? '').toString().trim();
      const dcAdjust = raw === '' ? 0 : (Number(raw) || 0);

      await updateTabState(tabId, (t) => {
        const base = { ...(t ?? {}) };
        base.data = { ...(base.data ?? {}) };
        base.data.dcAdjust = dcAdjust;
        return normalizeTabByType(base);
      });
      this._rerenderKeepScroll();
    };

    input.addEventListener('change', (ev) => { ev.preventDefault(); commit(); });
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); input.blur(); }
    });
  });
}

// Drag Reorder (GM only) - Profiles, Checks, Traits
// Clean, container-scoped HTML5 drag/drop (no layout changes)
// ======================
if (game.user.isGM) {
  const rootEl = root;

  // ---- Helpers ----
  const parsePayload = (ev) => {
    try {
      const raw = ev.dataTransfer?.getData("text/plain");
      if (!raw) return null;
      return JSON.parse(raw);
    } catch {
      return null;
    }
  };

  const setPayload = (ev, payload) => {
    try {
      ev.dataTransfer?.setData("text/plain", JSON.stringify(payload));
      ev.dataTransfer.effectAllowed = "move";
    } catch (_) {}
  };

  const clamp = (n, min, max) => Math.max(min, Math.min(max, n));

  const moveInArrayByIndex = (arr, fromIdx, toIdx) => {
    const copy = [...arr];
    const [item] = copy.splice(fromIdx, 1);
    copy.splice(toIdx, 0, item);
    return copy;
  };

  const nearestChildIndex = (container, y, childSelector) => {
    const items = [...container.querySelectorAll(childSelector)];
    if (!items.length) return 0;

    let closest = { idx: items.length, offset: Number.NEGATIVE_INFINITY };
    for (let i = 0; i < items.length; i++) {
      const box = items[i].getBoundingClientRect();
      const offset = y - (box.top + box.height / 2);
      if (offset < 0 && offset > closest.offset) closest = { idx: i, offset };
    }
    return closest.idx;
  };

  // ---- Visual state (no CSS required; class exists for your debugging if needed) ----
  const clearDraggingClasses = () => {
    rootEl.querySelectorAll(".mst-dragging").forEach((el) => el.classList.remove("mst-dragging"));
  };

  // ======================
  // 0) Top tab reorder
  // ======================
  rootEl.querySelectorAll("[data-mst-tab-id][draggable='true']").forEach((tabBtn) => {
    tabBtn.addEventListener("dragstart", (ev) => {
      const tabId = tabBtn.dataset.mstTabId;
      if (!tabId) return;

      clearDraggingClasses();
      tabBtn.classList.add("mst-dragging");

      setPayload(ev, { type: "mst-top-tab", tabId });
      ev.dataTransfer.dropEffect = "move";
    });

    tabBtn.addEventListener("dragend", () => {
      clearDraggingClasses();
    });
  });

  rootEl.querySelectorAll(".mst-tabs").forEach((tabList) => {
    tabList.addEventListener("dragover", (ev) => {
      const payload = parsePayload(ev);
      if (!payload || payload.type !== "mst-top-tab") return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "move";
    });

    tabList.addEventListener("drop", async (ev) => {
      const payload = parsePayload(ev);
      if (!payload || payload.type !== "mst-top-tab") return;

      ev.preventDefault();

      const fromTabId = String(payload.tabId ?? "");
      const targetIndex = nearestChildIndex(tabList, ev.clientY, "[data-mst-tab-id]");

      await updateState((state) => {
        const tabs = Array.isArray(state?.tabs) ? [...state.tabs] : [];
        const fromIndex = tabs.findIndex((t) => String(t?.id ?? "") === fromTabId);
        if (fromIndex === -1 || tabs.length < 2) return state;

        const orderedIds = [...tabList.querySelectorAll("[data-mst-tab-id]")]
          .map((el) => String(el.dataset.mstTabId ?? ""))
          .filter(Boolean);
        if (!orderedIds.length) return state;

        const targetTabId = orderedIds[Math.min(targetIndex, orderedIds.length - 1)] ?? orderedIds[orderedIds.length - 1];
        const toIndex = tabs.findIndex((t) => String(t?.id ?? "") === targetTabId);
        if (toIndex === -1 || fromIndex === toIndex) return state;

        return { ...state, tabs: moveInArrayByIndex(tabs, fromIndex, toIndex) };
      });

      clearDraggingClasses();
      this._rerenderKeepScroll();
    });
  });

  // ======================
  // 1) Profile reorder (Subjects)
  // ======================
  rootEl.querySelectorAll("[data-action='mst-inf-drag-handle']").forEach((handle) => {
    // Make sure only the handle drags (not the whole profile)
    handle.setAttribute("draggable", "true");

    handle.addEventListener("dragstart", (ev) => {
      const tabId = handle.dataset.tabId;
      const subjectId = handle.dataset.subjectId;
      if (!tabId || !subjectId) return;

      clearDraggingClasses();
      handle.classList.add("mst-dragging");

      setPayload(ev, { type: "mst-profile", tabId, subjectId });
      ev.dataTransfer.dropEffect = "move";
    });

    handle.addEventListener("dragend", () => {
      clearDraggingClasses();
    });
  });

  // Container = list of profiles
  rootEl.querySelectorAll(".mst-inf-list").forEach((list) => {
    list.addEventListener("dragover", (ev) => {
      const payload = parsePayload(ev);
      if (!payload || payload.type !== "mst-profile") return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "move";
    });

    list.addEventListener("drop", async (ev) => {
      const payload = parsePayload(ev);
      if (!payload || payload.type !== "mst-profile") return;

      ev.preventDefault();

      const { tabId, subjectId } = payload;

      // Compute target index based on Y position over profile frames
      const targetIndex = nearestChildIndex(list, ev.clientY, "[data-mst-profile]");
      await updateTabState(tabId, (t) => {
        const fixed = ensureInfluenceDefaults(t);

        const subjects = (fixed.data.subjects ?? []).map(ensureSubjectDefaults);
        const fromIndex = subjects.findIndex((s) => s.id === subjectId);
        if (fromIndex === -1) return fixed;

        const toIndex = clamp(targetIndex, 0, subjects.length - 1);
        if (fromIndex === toIndex) return fixed;

        const moved = moveInArrayByIndex(subjects, fromIndex, toIndex);
        return { ...fixed, data: { ...(fixed.data ?? {}), subjects: moved } };
      });
      clearDraggingClasses();
      this._rerenderKeepScroll();
    });
  });

  // ======================
  // 2) Checks reorder (within same kind list only)
  // ======================
  rootEl.querySelectorAll(".mst-inf-checkList").forEach((checkList) => {
    // dragover allows drop
    checkList.addEventListener("dragover", (ev) => {
      const payload = parsePayload(ev);
      if (!payload || payload.type !== "mst-check") return;

      // Only allow drop within the same list-kind, same tab/subject
      const listKind = checkList.closest("[data-check-kind]")?.dataset.checkKind;
      if (!listKind || payload.kind !== listKind) return;

      ev.preventDefault();
      ev.dataTransfer.dropEffect = "move";
    });

    checkList.addEventListener("drop", async (ev) => {
      const payload = parsePayload(ev);
      if (!payload || payload.type !== "mst-check") return;

      const listKind = checkList.closest("[data-check-kind]")?.dataset.checkKind;
      if (!listKind || payload.kind !== listKind) return;

      ev.preventDefault();

      const { tabId, subjectId, kind, checkId } = payload;

      // Find drop index based on Y position over check rows
      const dropIndex = nearestChildIndex(checkList, ev.clientY, "[data-mst-check]");
      await updateTabState(tabId, (t) => {
        const fixed = ensureInfluenceDefaults(t);

        const subjects = (fixed.data.subjects ?? []).map((s) => {
          if (s.id !== subjectId) return ensureSubjectDefaults(s);
          const subj = ensureSubjectDefaults(s);

          const listName = kind === "discover" ? "discoverChecks" : "influenceChecks";
          const list = (subj[listName] ?? []).map(ensureCheckDefaults);

          const fromIndex = list.findIndex((c) => c.id === checkId);
          if (fromIndex === -1) return subj;

          const toIndex = clamp(dropIndex, 0, list.length - 1);
          if (fromIndex === toIndex) return subj;

          subj[listName] = moveInArrayByIndex(list, fromIndex, toIndex);
          return subj;
        });

        return { ...fixed, data: { ...(fixed.data ?? {}), subjects } };
      });
      clearDraggingClasses();
      this._rerenderKeepScroll();
    });
  });

// Bind dragstart for threshold cards
rootEl.querySelectorAll("[data-mst-threshold][draggable='true']").forEach((card) => {
  card.addEventListener("dragstart", (ev) => {
    const thresholdId = card.dataset.thresholdId;
    const wrap = card.closest("[data-mst-threshold-list]");
    const tabId = wrap?.dataset.tabId;
    const subjectId = wrap?.dataset.subjectId;

    if (!tabId || !subjectId || !thresholdId) return;

    clearDraggingClasses();
    card.classList.add("mst-dragging");

    setPayload(ev, { type: "mst-threshold", tabId, subjectId, thresholdId });
    ev.dataTransfer.dropEffect = "move";
  });

  card.addEventListener("dragend", () => clearDraggingClasses());
});

rootEl.querySelectorAll(".mst-thresholdList").forEach((list) => {
  list.addEventListener("dragover", (ev) => {
    const payload = parsePayload(ev);
    if (!payload || payload.type !== "mst-threshold") return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = "move";
  });

  list.addEventListener("drop", async (ev) => {
    const payload = parsePayload(ev);
    if (!payload || payload.type !== "mst-threshold") return;
    ev.preventDefault();

    const { tabId, subjectId, thresholdId } = payload;
    const dropIndex = nearestChildIndex(list, ev.clientY, "[data-mst-threshold]");

    await updateTabState(tabId, (t) => {
      const fixed = ensureInfluenceDefaults(t);

      const subjects = (fixed.data.subjects ?? []).map((s) => {
        if (s.id !== subjectId) return ensureSubjectDefaults(s);
        const subj = ensureSubjectDefaults(s);

        const arr = (subj.thresholds ?? []).map(ensureThresholdDefaults);
        const fromIndex = arr.findIndex((th) => th.id === thresholdId);
        if (fromIndex === -1) return subj;

        const toIndex = clamp(dropIndex, 0, arr.length - 1);
        if (fromIndex === toIndex) return subj;

        subj.thresholds = moveInArrayByIndex(arr, fromIndex, toIndex);
        return subj;
      });

      return { ...fixed, data: { ...(fixed.data ?? {}), subjects } };
    });
    clearDraggingClasses();
    this._rerenderKeepScroll();
  });
});

  // Bind dragstart for check rows (GM only rows are draggable in template)
  rootEl.querySelectorAll("[data-mst-check][draggable='true']").forEach((row) => {
    row.addEventListener("dragstart", (ev) => {
      const kind = row.dataset.kind;
      const checkId = row.dataset.checkId;
      const wrap = row.closest("[data-mst-check-list]");
      const tabId = wrap?.dataset.tabId;
      const subjectId = wrap?.dataset.subjectId;

      if (!tabId || !subjectId || !kind || !checkId) return;

      clearDraggingClasses();
      row.classList.add("mst-dragging");

      setPayload(ev, { type: "mst-check", tabId, subjectId, kind, checkId });
      ev.dataTransfer.dropEffect = "move";
    });

    row.addEventListener("dragend", () => {
      clearDraggingClasses();
    });
  });

  // ======================
  // 3) Traits reorder (Custom Fields)
  // ======================
  rootEl.querySelectorAll(".mst-customList").forEach((list) => {
    list.addEventListener("dragover", (ev) => {
      const payload = parsePayload(ev);
      if (!payload || payload.type !== "mst-trait") return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "move";
    });

    list.addEventListener("drop", async (ev) => {
      const payload = parsePayload(ev);
      if (!payload || payload.type !== "mst-trait") return;
      ev.preventDefault();

      const { tabId, subjectId, fieldId } = payload;
      const dropIndex = nearestChildIndex(list, ev.clientY, "[data-mst-custom]");

      await updateTabState(tabId, (t) => {
        const fixed = ensureInfluenceDefaults(t);

        const subjects = (fixed.data.subjects ?? []).map((s) => {
          if (s.id !== subjectId) return ensureSubjectDefaults(s);
          const subj = ensureSubjectDefaults(s);

          const fields = [...(subj.customFields ?? [])];
          const fromIndex = fields.findIndex((f) => f.id === fieldId);
          if (fromIndex === -1) return subj;

          const toIndex = clamp(dropIndex, 0, fields.length - 1);
          if (fromIndex === toIndex) return subj;

          subj.customFields = moveInArrayByIndex(fields, fromIndex, toIndex);
          return subj;
        });

        return { ...fixed, data: { ...(fixed.data ?? {}), subjects } };
      });
      clearDraggingClasses();
      this._rerenderKeepScroll();
    });
  });

  // Bind dragstart for trait cards
  rootEl.querySelectorAll("[data-mst-custom][draggable='true']").forEach((card) => {
    card.addEventListener("dragstart", (ev) => {
      const fieldId = card.dataset.fieldId;
      const wrap = card.closest("[data-mst-custom-list]");
      const tabId = wrap?.dataset.tabId;
      const subjectId = wrap?.dataset.subjectId;

      if (!tabId || !subjectId || !fieldId) return;

      clearDraggingClasses();
      card.classList.add("mst-dragging");

      setPayload(ev, { type: "mst-trait", tabId, subjectId, fieldId });
      ev.dataTransfer.dropEffect = "move";
    });

    card.addEventListener("dragend", () => {
      clearDraggingClasses();
    });
  });
}

    // ---------------------------------------------------------
    // Subsystem hook point (add-ons):
    // Give registered subsystems a chance to bind their own listeners
    // after the core sheet renders. This is especially important for
    // add-on-provided buttons (e.g. chase obstacle toggles) whose
    // handlers live outside core.
    // ---------------------------------------------------------
    try {
      for (const sub of (typeof listSubsystems === "function" ? listSubsystems() : [])) {
        invokeSubsystemHook(sub, "activateListeners", [root, this]);
        invokeSubsystemHook(sub, "onRender", [{ app: this, root }]);
      }
    } catch (err) {
      console.error("[MST] Subsystem listener hook failed", err);
    }

    // Safety normalize is now run once on ready (see init.js) rather than on
    // every render, to avoid async state writes causing unnecessary rerenders.
  }
}

