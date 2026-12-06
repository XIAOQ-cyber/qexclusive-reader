// 免费词典（不需要 Key）：补音标和英英释义，网络不通时静默失败
const cache = new Map();

export async function freeDict(word) {
  const key = word.toLowerCase();
  if (cache.has(key)) return cache.get(key);
  const empty = { phonetic: '', definitions: [], examples: [] };
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3500);
    const resp = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(key)}`, {
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) throw new Error('not found');
    const data = await resp.json();
    const entry = Array.isArray(data) ? data[0] : null;
    if (!entry) throw new Error('empty');

    let phonetic = entry.phonetic || '';
    const definitions = [];
    const examples = [];
    for (const p of entry.phonetics || []) {
      if (!phonetic && p.text) phonetic = p.text;
    }
    for (const m of entry.meanings || []) {
      for (const d of m.definitions || []) {
        if (d.definition && definitions.length < 3) {
          definitions.push({ pos: m.partOfSpeech || '', text: d.definition });
        }
        if (d.example && examples.length < 2) examples.push({ en: d.example, zh: '' });
      }
    }
    const out = { phonetic, definitions, examples };
    cache.set(key, out);
    return out;
  } catch {
    cache.set(key, empty);
    return empty;
  }
}
