// scripts/registry.js
// Central registry + hook contract for MST subsystem modules.
// Core should treat subsystem hooks as optional extensions and never assume
// a hook exists or that it returned a valid value. This file enforces that contract.

const _subsystems = new Map();
const _tabPanels = new Map();

export const SUBSYSTEM_HOOKS = Object.freeze([
  "ensureDefaults",
  "normalizeForPrepare",
  "prepareContext",
  "bindCoreListeners",
  "activateListeners",
  "onRender",
]);

const SUBSYSTEM_DEF_KEYS = new Set([
  "id",
  "label",
  "template",
  ...SUBSYSTEM_HOOKS,
  // Legacy alias retained for older subsystem builds.
  "activate",
]);

function clonePlainObject(value) {
  return (value && typeof value === "object" && !Array.isArray(value)) ? { ...value } : {};
}

function normalizeHook(id, hookName, fn) {
  if (fn === undefined || fn === null) return undefined;
  if (typeof fn !== "function") {
    console.warn(`[MST] Ignoring invalid subsystem hook '${hookName}' on '${id}'. Expected function, got ${typeof fn}.`);
    return undefined;
  }
  return fn;
}

function normalizeSubsystemDefinition(def) {
  const raw = clonePlainObject(def);
  const id = (raw.id ?? "").toString().trim();
  if (!id) throw new Error("[MST] Subsystem id required");

  const template = (raw.template ?? "").toString().trim();
  if (!template) throw new Error(`[MST] Subsystem '${id}' template required`);

  const normalized = {
    id,
    label: (raw.label ?? id).toString(),
    template,
  };

  const legacyActivate = normalizeHook(id, "activate", raw.activate);
  for (const hookName of SUBSYSTEM_HOOKS) {
    let hook = normalizeHook(id, hookName, raw[hookName]);
    if (!hook && hookName === "activateListeners") hook = legacyActivate;
    if (hook) normalized[hookName] = hook;
  }

  const unknownKeys = Object.keys(raw).filter((key) => !SUBSYSTEM_DEF_KEYS.has(key));
  if (unknownKeys.length) {
    console.warn(`[MST] Subsystem '${id}' registered unknown keys: ${unknownKeys.join(", ")}`);
  }

  return Object.freeze(normalized);
}

export function registerSubsystem(def) {
  const normalized = normalizeSubsystemDefinition(def);
  const replacing = _subsystems.has(normalized.id);
  if (replacing) console.warn(`[MST] Re-registering subsystem: ${normalized.id}`);
  _subsystems.set(normalized.id, normalized);
  console.log(`[MST] Registered subsystem: ${normalized.id}`);
  return normalized;
}

export function getSubsystem(id) {
  return _subsystems.get(id);
}

export function listSubsystems() {
  return Array.from(_subsystems.values());
}

export function getSubsystemHook(idOrDef, hookName) {
  if (!SUBSYSTEM_HOOKS.includes(hookName)) return null;
  const def = typeof idOrDef === "string" ? getSubsystem(idOrDef) : idOrDef;
  const hook = def?.[hookName];
  return (typeof hook === "function") ? hook : null;
}

function isObjectLike(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function warnBadHookResult(id, hookName, result, expected) {
  const actual = Array.isArray(result) ? "array" : typeof result;
  console.warn(`[MST] Subsystem '${id}' hook '${hookName}' returned ${actual}; expected ${expected}. Falling back safely.`);
}

export function invokeSubsystemHook(idOrDef, hookName, args = [], options = {}) {
  const def = typeof idOrDef === "string" ? getSubsystem(idOrDef) : idOrDef;
  const fallback = Object.prototype.hasOwnProperty.call(options, "fallback") ? options.fallback : undefined;
  const expectObject = !!options.expectObject;
  const hook = getSubsystemHook(def, hookName);
  if (!hook) return fallback;

  try {
    const result = hook(...args);
    if (expectObject && result != null && !isObjectLike(result)) {
      warnBadHookResult(def?.id ?? "unknown", hookName, result, "object");
      return fallback;
    }
    return (result === undefined) ? fallback : result;
  } catch (err) {
    console.error(`[MST] Subsystem '${def?.id ?? "unknown"}' hook '${hookName}' failed`, err);
    return fallback;
  }
}

export async function invokeSubsystemHookAsync(idOrDef, hookName, args = [], options = {}) {
  const def = typeof idOrDef === "string" ? getSubsystem(idOrDef) : idOrDef;
  const fallback = Object.prototype.hasOwnProperty.call(options, "fallback") ? options.fallback : undefined;
  const expectObject = !!options.expectObject;
  const hook = getSubsystemHook(def, hookName);
  if (!hook) return fallback;

  try {
    const result = await hook(...args);
    if (expectObject && result != null && !isObjectLike(result)) {
      warnBadHookResult(def?.id ?? "unknown", hookName, result, "object");
      return fallback;
    }
    return (result === undefined) ? fallback : result;
  } catch (err) {
    console.error(`[MST] Subsystem '${def?.id ?? "unknown"}' hook '${hookName}' failed`, err);
    return fallback;
  }
}

export function describeSubsystemContract(def) {
  const sub = typeof def === "string" ? getSubsystem(def) : def;
  if (!sub) return null;
  return {
    id: sub.id,
    label: sub.label,
    template: sub.template,
    hooks: Object.fromEntries(SUBSYSTEM_HOOKS.map((name) => [name, typeof sub[name] === "function"])),
  };
}

const TAB_PANEL_HOOKS = Object.freeze([
  "getPosition",
  "isEnabled",
  "setEnabled",
  "renderPanel",
  "bindListeners",
]);

const TAB_PANEL_DEF_KEYS = new Set([
  "id",
  "label",
  "position",
  ...TAB_PANEL_HOOKS,
]);

function normalizeTabPanelDefinition(def) {
  const raw = clonePlainObject(def);
  const id = (raw.id ?? "").toString().trim();
  if (!id) throw new Error("[MST] Tab panel id required");

  const normalized = {
    id,
    label: (raw.label ?? id).toString(),
    position: (raw.position === "right") ? "right" : "left",
  };

  for (const hookName of TAB_PANEL_HOOKS) {
    const hook = normalizeHook(id, hookName, raw[hookName]);
    if (hook) normalized[hookName] = hook;
  }

  const unknownKeys = Object.keys(raw).filter((key) => !TAB_PANEL_DEF_KEYS.has(key));
  if (unknownKeys.length) {
    console.warn(`[MST] Tab panel '${id}' registered unknown keys: ${unknownKeys.join(", ")}`);
  }

  return Object.freeze(normalized);
}

export function registerTabPanel(def) {
  const normalized = normalizeTabPanelDefinition(def);
  const replacing = _tabPanels.has(normalized.id);
  if (replacing) console.warn(`[MST] Re-registering tab panel: ${normalized.id}`);
  _tabPanels.set(normalized.id, normalized);
  console.log(`[MST] Registered tab panel: ${normalized.id}`);
  return normalized;
}

export function listTabPanels() {
  return Array.from(_tabPanels.values());
}

export function invokeTabPanelHook(panel, hookName, args = [], options = {}) {
  if (!TAB_PANEL_HOOKS.includes(hookName)) return options?.fallback;
  const fallback = Object.prototype.hasOwnProperty.call(options, "fallback") ? options.fallback : undefined;
  const hook = panel?.[hookName];
  if (typeof hook !== "function") return fallback;

  try {
    const result = hook(...args);
    return (result === undefined) ? fallback : result;
  } catch (err) {
    console.error(`[MST] Tab panel '${panel?.id ?? "unknown"}' hook '${hookName}' failed`, err);
    return fallback;
  }
}

export async function invokeTabPanelHookAsync(panel, hookName, args = [], options = {}) {
  if (!TAB_PANEL_HOOKS.includes(hookName)) return options?.fallback;
  const fallback = Object.prototype.hasOwnProperty.call(options, "fallback") ? options.fallback : undefined;
  const hook = panel?.[hookName];
  if (typeof hook !== "function") return fallback;

  try {
    const result = await hook(...args);
    return (result === undefined) ? fallback : result;
  } catch (err) {
    console.error(`[MST] Tab panel '${panel?.id ?? "unknown"}' hook '${hookName}' failed`, err);
    return fallback;
  }
}
