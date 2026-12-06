// 同步合并规则：按 id + updatedAt 取新，删除以墓碑为准
export function mergeSyncPayload(remote, local) {
  const list = (a, b, tombs) => {
    const map = new Map();
    for (const r of a || []) if (r && r.id) map.set(r.id, r);
    for (const r of b || []) {
      if (!r || !r.id) continue;
      const cur = map.get(r.id);
      if (!cur || (Number(r.updatedAt) || 0) >= (Number(cur.updatedAt) || 0)) map.set(r.id, r);
    }
    for (const [id, ts] of Object.entries(tombs || {})) {
      const cur = map.get(id);
      if (cur && (Number(cur.updatedAt) || 0) <= Number(ts)) map.delete(id);
    }
    return [...map.values()];
  };

  const tombstones = { ...(remote && remote.tombstones ? remote.tombstones : {}) };
  for (const [id, ts] of Object.entries((local && local.tombstones) || {})) {
    tombstones[id] = Math.max(Number(ts) || 0, Number(tombstones[id]) || 0);
  }

  return {
    articles: list(remote && remote.articles, local && local.articles, tombstones),
    words: list(remote && remote.words, local && local.words, tombstones),
    collections: list(remote && remote.collections, local && local.collections, tombstones),
    tombstones,
    at: Date.now(),
  };
}
