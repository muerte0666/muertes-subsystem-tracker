import { MST } from "./constants.js";

/**
 * State schema
 * - Stored in: game.settings.get(MST.ID, "state")
 * - Shape: { schemaVersion: number, tabs: Array<SubsystemTab> }
 */

function safeID() {
  try {
    return foundry?.utils?.randomID?.() ?? crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
  } catch (_) {
    return Math.random().toString(36).slice(2);
  }
}

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * Migration 0 -> 1
 * Ensures: root schemaVersion, tabs array, and minimal tab identity fields.
 * Detailed per-subsystem defaults are applied later by ensure*Defaults() in tracker-app.
 */
function migrate0to1(state) {
  const next = isPlainObject(state) ? { ...state } : {};
  const tabsIn = Array.isArray(next.tabs) ? next.tabs : [];

  next.tabs = tabsIn
    .filter((t) => isPlainObject(t))
    .map((t) => {
      const tab = { ...t };
      if (!tab.id) tab.id = safeID();
      if (typeof tab.type !== "string") tab.type = "";
      if (typeof tab.label !== "string") tab.label = (tab.type || "Subsystem");
      if (tab.visible === undefined) tab.visible = true;
      return tab;
    });

  next.schemaVersion = 1;
  return next;
}

/**
 * Migrate state to the current schema version.
 * Returns { state, changed }.
 */
export function migrateState(input) {
  const current = MST.SCHEMA_VERSION;
  const raw = isPlainObject(input) ? input : {};
  const from = Number.isFinite(raw.schemaVersion) ? Number(raw.schemaVersion) : 0;

  let changed = false;
  let state = raw;

  if (from < 1) {
    state = migrate0to1(state);
    changed = true;
  }

  // Future migrations go here:
  // if (state.schemaVersion < 2) { state = migrate1to2(state); changed = true; }

  // Ensure schemaVersion is always stamped
  if (!Number.isFinite(state.schemaVersion) || state.schemaVersion !== current) {
    state = { ...state, schemaVersion: current };
    changed = true;
  }

  // Final shape safety
  if (!Array.isArray(state.tabs)) {
    state = { ...state, tabs: [] };
    changed = true;
  }

  return { state, changed };
}
