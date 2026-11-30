import { MST } from "./constants.js";
import { migrateState } from "./schema.js";

let writeQueue = Promise.resolve();
const pendingWrites = new Map();
const channel = `module.${MST.ID}`;
// Object spreads retain this baseline, while JSON/Foundry persistence omit symbols.
// Legacy callers that read, await, then setState({...state, tabs}) still merge
// against the state they actually edited rather than a newer cache snapshot.
const STATE_BASE = Symbol("MST state baseline");

function clone(value) { return foundry.utils.deepClone(value); }
function equal(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function enqueue(operation) {
  const result = writeQueue.then(operation);
  writeQueue = result.catch(error => { ui.notifications?.error?.(error.message); });
  return result;
}
function primaryGM() {
  return (game.users?.contents ?? []).filter(u => u.active && u.isGM)
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))[0];
}
function liveState() {
  return migrateState(game.settings.get(MST.ID, "state") ?? { tabs: [] }).state;
}
function cache(state) {
  globalThis.__MST_STATE_CACHE__ = { state: clone(state), key: JSON.stringify(state) };
}
export function invalidateStateCache() {
  delete globalThis.__MST_STATE_CACHE__;
}

// Apply only the changes between base and proposed. Unrelated remote edits survive;
// conflicting edits to the same value are rejected instead of silently losing data.
export function mergeStateChanges(base, proposed, current, location = "state") {
  if (equal(base, proposed)) return clone(current);
  if (equal(base, current) || equal(proposed, current)) return clone(proposed);
  const object = v => v != null && typeof v === "object" && !Array.isArray(v);
  const identified = v => Array.isArray(v) && v.every(x => object(x) && typeof x.id === "string") && new Set(v.map(x => x.id)).size === v.length;
  if (identified(base) && identified(proposed) && identified(current)) {
    const b = new Map(base.map(x => [x.id, x]));
    const p = new Map(proposed.map(x => [x.id, x]));
    const c = new Map(current.map(x => [x.id, x]));
    const baseOrder = base.map(x => x.id);
    const localOrder = proposed.filter(x => b.has(x.id)).map(x => x.id);
    const retainedBase = baseOrder.filter(id => p.has(id));
    const reordered = !equal(localOrder, retainedBase);
    if (reordered && !equal(current.filter(x => b.has(x.id)).map(x => x.id), baseOrder.filter(id => c.has(id)))) {
      throw new Error(`MST: concurrent reorder at ${location}. Please retry.`);
    }
    const order = reordered ? [...p.keys(), ...c.keys()] : [...c.keys(), ...p.keys()];
    return [...new Set(order)].map(id => mergeStateChanges(b.get(id), p.get(id), c.get(id), `${location}.${id}`)).filter(x => x !== undefined);
  }
  if (object(base) && object(proposed) && object(current)) {
    const result = {};
    for (const key of new Set([...Object.keys(base), ...Object.keys(proposed), ...Object.keys(current)])) {
      if (["__proto__", "prototype", "constructor"].includes(key)) continue;
      const value = mergeStateChanges(base[key], proposed[key], current[key], `${location}.${key}`);
      if (value !== undefined) result[key] = value;
    }
    return result;
  }
  throw new Error(`MST: another GM changed ${location}. Please retry your edit.`);
}

async function persist(base, proposed) {
  const current = liveState();
  const next = mergeStateChanges(base, proposed, current);
  if (equal(current, next)) { cache(current); return false; }
  globalThis.__MST_LAST_STATE_WRITE__ = { userId: game.user?.id, key: JSON.stringify(next) };
  try {
    await game.settings.set(MST.ID, "state", next);
    cache(next);
    return true;
  } catch (error) {
    invalidateStateCache();
    throw error;
  } finally {
    delete globalThis.__MST_LAST_STATE_WRITE__;
  }
}

async function commit(base, proposed) {
  if (!game.user?.isGM && !game.settings.get(MST.ID, "playersCanEdit")) throw new Error("MST: tracker editing is restricted to GMs.");
  const primary = primaryGM();
  if (!primary && !game.user?.isGM) throw new Error("MST: a GM must be connected to save tracker edits.");
  if (!primary || primary.id === game.user.id) return persist(base, proposed);
  const requestId = foundry.utils.randomID();
  // Socket payloads do not authenticate their claimed sender. Publish the actual
  // proposal on the requesting User document, whose updates the server authorizes.
  // The socket only announces that proposal; it cannot supply replacement data.
  if (game.user.getFlag(MST.ID, "stateWriteRequest")) await game.user.unsetFlag(MST.ID, "stateWriteRequest");
  await game.user.setFlag(MST.ID, "stateWriteRequest", { requestId, targetId: primary.id, base, proposed });
  try {
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingWrites.delete(requestId);
        reject(new Error("MST: the active GM did not acknowledge this save. Please retry."));
      }, 15000);
      pendingWrites.set(requestId, { resolve, reject, timer, primaryId: primary.id });
      game.socket.emit(channel, { action: "mst-state-write", requestId, senderId: game.user.id, targetId: primary.id });
    });
    // A later settings update may already have arrived before this acknowledgement.
    invalidateStateCache();
    return result.changed;
  } finally {
    try { await game.user.unsetFlag(MST.ID, "stateWriteRequest"); }
    catch (error) { console.warn("[MST] Could not clear completed save proposal", error); }
  }
}

export async function getState({ fresh = false } = {}) {
  const saved = !fresh && globalThis.__MST_STATE_CACHE__?.state;
  const state = saved || liveState();
  if (!saved) cache(state);
  const result = clone(state);
  result[STATE_BASE] = clone(state);
  return result;
}

export function setState(state) {
  const proposed = clone(migrateState(state).state);
  const base = clone(state?.[STATE_BASE] ?? globalThis.__MST_STATE_CACHE__?.state ?? liveState());
  return enqueue(() => commit(base, proposed));
}

export function updateState(updater) {
  return enqueue(async () => {
    const current = await getState({ fresh: true });
    const next = await updater?.(clone(current));
    if (!next || equal(next, current)) return { changed: false, state: current };
    const changed = await commit(current, migrateState(next).state);
    return { changed, state: await getState() };
  });
}

export function initializeStateSocket() {
  game.socket?.on?.(channel, async payload => {
    if (!payload || payload.targetId !== game.user?.id) return;
    const sender = game.users?.get(payload.senderId);
    if (!sender?.active) return;
    if (payload.action === "mst-state-write-result") {
      const pending = pendingWrites.get(payload.requestId);
      if (!sender.isGM || !pending || pending.primaryId !== sender.id) return;
      clearTimeout(pending.timer);
      pendingWrites.delete(payload.requestId);
      if (payload.error) pending.reject(new Error(payload.error));
      else pending.resolve(payload);
      return;
    }
    if (payload.action !== "mst-state-write" || primaryGM()?.id !== game.user.id) return;
    const reply = { action: "mst-state-write-result", requestId: payload.requestId, senderId: game.user.id, targetId: sender.id };
    try {
      if (!sender.isGM && !game.settings.get(MST.ID, "playersCanEdit")) throw new Error("MST: tracker editing is restricted to GMs.");
      const proposal = clone(sender.getFlag(MST.ID, "stateWriteRequest"));
      if (proposal?.requestId !== payload.requestId || proposal?.targetId !== game.user.id) throw new Error("MST: save proposal could not be verified. Please retry.");
      if (!Array.isArray(proposal.base?.tabs) || !Array.isArray(proposal.proposed?.tabs)) throw new Error("MST: invalid state proposal.");
      const result = await enqueue(async () => ({ changed: await persist(proposal.base, proposal.proposed) }));
      game.socket.emit(channel, { ...reply, ...result });
      if (result.changed) game.mst?.rerenderAll?.();
    } catch (error) {
      game.socket.emit(channel, { ...reply, error: error.message });
      ui.notifications?.warn?.(error.message);
    }
  });
}
