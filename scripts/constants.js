export const MST = {
  ID: "muertes-subsystem-tracker",
  ABBR: "MST",
  // Data schema version for world-saved tracker state (game.settings).
  // Bump this (monotonically) whenever you change the persisted data shape.
  SCHEMA_VERSION: 1,
  // Export bundle format version (separate from SCHEMA_VERSION).
  EXPORT_VERSION: 1,
  FLAGS: {
    TRACKER: "isTracker",
    TABS: "tabs",
  },

  /**
   * Version lock guard.
   * Used to warn loudly if the running modules are older than the known-stable lock.
   * This does NOT prevent loading; it only logs warnings to help avoid accidental downgrades.
   */
  LOCK_GUARD: {
    MIN_CORE: "14.2.1",
    MIN_ADDONS: {
      "muertes-subsystem-chase": "14.2.1",
      "muertes-subsystem-research": "14.2.0",
      "muertes-subsystem-influence": "14.2.1",
      "muertes-subsystem-infiltration": "14.2.1",
      "muertes-subsystem-victory-points": "14.2.1",
      "muertes-subsystem-reputation": "14.2.1",
      "muertes-subsystem-queue": "14.2.0"
    },
  },

};

/**
 * Single source of truth for supported subsystem types.
 * Import this wherever you need to display or validate subsystem types.
 */
export const SUBSYSTEM_TYPES = Object.freeze([
  { type: "chase", label: "Chase" },
  { type: "influence", label: "Influence" },
  { type: "research", label: "Research" },
  { type: "infiltration", label: "Infiltration" },
  { type: "victory-points", label: "Victory Points" },
  { type: "reputation", label: "Reputation" },
]);

