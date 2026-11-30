'use strict';
// Pure helpers for "Auto (free models)": parse `opencode models --verbose` and pick the best free model.
// Kept free of Electron/IO so it can be unit-tested with node --test.

const ANSI = /\x1b\[[0-9;]*m/g;

// `opencode models --verbose` prints, for every model, a header line "provider/model"
// followed by a pretty-printed JSON object that ends with a line containing only "}".
function parseVerboseModels(text) {
  const lines = String(text || '').replace(ANSI, '').replace(/\r/g, '').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^[^\s{}]+\/\S+$/.test(lines[i]) || lines[i + 1] !== '{') continue;
    let end = i + 2;
    while (end < lines.length && lines[end] !== '}') end += 1;
    if (end >= lines.length) break;
    try {
      const j = JSON.parse(lines.slice(i + 1, end + 1).join('\n'));
      out.push({
        id: lines[i],
        cost: j.cost || null,
        context: j.limit && Number(j.limit.context) || 0,
        toolcall: Boolean(j.capabilities && j.capabilities.toolcall),
        status: typeof j.status === 'string' ? j.status : 'active',
        released: typeof j.release_date === 'string' ? j.release_date : '',
      });
    } catch { /* skip an entry we cannot read */ }
    i = end;
  }
  return out;
}

function isFree(m) {
  return Boolean(m.cost) && m.cost.input === 0 && m.cost.output === 0;
}

// Free, active, tool-capable models with enough context, best first.
// Ranking: stable names before "alpha"/"preview"/"beta" ones, then newest release, then largest context.
// `blocked` maps a model id to a timestamp (ms) until which it must be skipped.
function rankFreeModels(models, { blocked = {}, now = Date.now(), minContext = 32000 } = {}) {
  const unstable = (id) => /(alpha|beta|preview|exp)/i.test(id);
  return (models || [])
    .filter((m) => isFree(m) && m.toolcall && m.status === 'active' && m.context >= minContext && !(blocked[m.id] > now))
    .sort((a, b) =>
      (unstable(a.id) - unstable(b.id))
      || String(b.released).localeCompare(String(a.released))
      || (b.context - a.context)
      || a.id.localeCompare(b.id));
}

function pickFreeModel(models, opts) {
  const ranked = rankFreeModels(models, opts);
  return ranked.length ? ranked[0].id : null;
}

// Decides whether the model of a running session is failing, from the assistant messages opencode stored
// (newest first, each { role, modelID, providerID, error?, time, _parts }):
//  - a request that got no response at all (no completion, no output parts, zero tokens) for `stallMs` is a
//    stall - this is how a throttled free model looks in practice, it raises no error;
//  - otherwise `need` consecutive errors mean it is failing.
// User aborts are ignored, a healthy or still-running answer ends the streak, other models are skipped.
function assessModelHealth(messages, modelId, { need = 2, stallMs = 60000, now = Date.now() } = {}) {
  const [provider, ...rest] = String(modelId || '').split('/');
  const name = rest.join('/');
  let errors = 0;
  let reason = '';
  let parentID = null;
  for (const m of messages || []) {
    if (!m || m.role !== 'assistant' || m.providerID !== provider || m.modelID !== name) continue;
    if (m.error && m.error.name === 'MessageAbortedError') continue;
    const created = m.time && m.time.created;
    if (!m.error && created && !m.time.completed && m._parts === 0 && now - created >= stallMs) {
      return { failing: true, stalled: true, reason: `no response for ${Math.round((now - created) / 1000)}s`, parentID: m.parentID || null };
    }
    if (!m.error) break;
    errors += 1;
    if (!reason) { reason = [m.error.name, m.error.data && m.error.data.message].filter(Boolean).join(': '); parentID = m.parentID || null; }
    if (errors >= need) break;
  }
  return { failing: errors >= need, stalled: false, reason, parentID };
}

// The free tier is throttled as a whole, so hopping through every free model one by one only wastes minutes.
// True when `max` or more switches already happened within `windowMs` (log = timestamps in ms).
function tooManySwitches(log, now = Date.now(), max = 1, windowMs = 15 * 60 * 1000) {
  return (log || []).filter((t) => now - t < windowMs).length >= max;
}

module.exports = { parseVerboseModels, isFree, rankFreeModels, pickFreeModel, assessModelHealth, tooManySwitches };
