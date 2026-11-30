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

module.exports = { parseVerboseModels, isFree, rankFreeModels, pickFreeModel };
