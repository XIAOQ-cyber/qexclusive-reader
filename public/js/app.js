// JingChuan Reading — 前端主逻辑
import { openDB, dbAll, dbGet, dbPut, dbPutRaw, dbDel, metaGet, metaSet, uid } from './db.js';
import { parseCloze } from './cloze.js';
import { mergeSyncPayload } from './sync.js';
import { newSrs, gradeWord, isDue, humanInterval, INTERVAL_BUCKETS } from './srs.js';
import { setAIConfig, hasKey, chat, lookupWord, analyzeSentence, extractQuiz, analyzeQuiz, translateWithAI, generateQuiz, composeEssay, tidyArticle } from './ai.js';
import { freeDict } from './dict.js';
import { speak, primeVoices, canSpeak, stopSpeak, setSpeechOptions } from './speech.js';

const DEFAULT_SETTINGS = {
  apiKey: '',
  apiBase: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  dailyNew: 10,
  dailyReview: 20,
  fontSize: 17.5,
  readMode: 'plain',
  vocabGroup: 'none',
  accent: 'us',
  speechRate: 0.95,
  autoSpeakReview: true,
  ttsProvider: 'local',
  githubToken: '',
  gistId: '',
  elevenKey: '',
  elevenVoice: 'ErXwobaYiN019PkySvjV',
};

const state = {
  articles: [],
  words: [],
  settings: { ...DEFAULT_SETTINGS },
  index: new Map(),
  lookup: new Map(),
  sentences: new Map(),
  review: null,
  importMode: 'text',
  currentArticle: null,
  picks: {},
  quizStart: {},
  collections: [],
  tombstones: {},
  syncInfo: { at: 0, error: '' },
  cart: [],
  writing: { level: 'B1', source: 'vocab', articleId: '', words: [], essay: null, busy: false, error: '' },
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ---------------- 启动 ---------------- */

async function boot() {
  await openDB();
  const saved = (await metaGet('settings', {})) || {};
  state.settings = { ...DEFAULT_SETTINGS, ...saved };
  state.articles = (await dbAll('articles')).sort((a, b) => b.createdAt - a.createdAt);
  state.collections = (await dbAll('collections')).sort((a, b) => a.createdAt - b.createdAt);
  state.words = await dbAll('words');
  await loadCart();
  state.tombstones = (await metaGet('tombstones', {})) || {};
  rebuildIndex();
  applySettings();
  setAIConfig(state.settings);
  primeVoices();
  bindEvents();
  await adoptServerTts();
  pushTtsConfig();
  route();
  setTimeout(() => syncNow(), 1200);
}

function applySettings() {
  document.documentElement.style.setProperty('--reader-size', `${state.settings.fontSize}px`);
  setSpeechOptions({ accent: state.settings.accent, rate: state.settings.speechRate });
}

function rebuildIndex() {
  state.index = new Map();
  for (const w of state.words) state.index.set(String(w.id).toLowerCase(), w);
}

async function persistSettings() {
  await metaSet('settings', state.settings);
  setAIConfig(state.settings);
  applySettings();
}

/* ---------------- 路由 ---------------- */

function go(hash) {
  if (location.hash === hash) return;
  location.hash = hash;
}

function parseRoute() {
  const raw = location.hash.replace(/^#/, '') || '/read';
  const parts = raw.split('/').filter(Boolean);
  return { name: parts[0] || 'read', arg: parts.slice(1).join('/') };
}

function route() {
  const { name, arg } = parseRoute();
  closeSheet();
  stopSpeak();
  window.scrollTo({ top: 0 });
  if (name === 'article' && arg) return renderArticle(arg);
  if (name === 'collection' && arg) return renderCollection(arg);
  if (name === 'vocab') return renderVocab();
  if (name === 'review') return renderReview();
  if (name === 'stats') return renderStats();
  if (name === 'settings') return renderSettings();
  if (name === 'result' && arg) return renderResult(arg);
  if (name === 'writing') return renderWriting();
  return renderRead();
}

function setTop(title) {
  $('#topbarTitle').textContent = title;
  // 设置页自己就是入口，不重复显示齿轮
  $('#gearBtn').classList.toggle('hidden', location.hash.startsWith('#/settings'));
}

function setTab(tab) {
  $$('#dock .dock-i').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
}

function refreshBadge() {
  const now = Date.now();
  const n = state.words.filter((w) => w.status !== 'known' && isDue(w.srs, now)).length;
  const badge = $('#dockBadge');
  if (n > 0) {
    badge.textContent = n > 99 ? '99+' : String(n);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

/* ---------------- 阅读列表 ---------------- */

function renderRead() {
  setTop('阅读');
  setTab('read');
  $('#backBtn').classList.add('hidden');
  $('#modeBtn').classList.add('hidden');
  $('#moreBtn').classList.add('hidden');
  refreshBadge();

  const folders = state.collections;
  const unfiled = state.articles.filter((a) => !a.collectionId);

  const folderRow = folders.length
    ? `<div class="folder-row">
        ${folders.map((c) => {
          const n = state.articles.filter((a) => a.collectionId === c.id).length;
          return `<button class="folder-card" data-act="open-collection" data-id="${esc(c.id)}">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"/></svg>
            <span class="fname">${esc(c.name)}</span>
            <span class="fcount">${n}</span>
          </button>`;
        }).join('')}
        <button class="folder-add" data-act="new-collection">＋ 新建</button>
      </div>`
    : `<div class="folder-row" style="margin-bottom:6px">
        <button class="folder-add" data-act="new-collection">＋ 新建文件夹</button>
      </div>`;

  const list = unfiled;
  const body = list.length
    ? `<div class="card-grid">${list.map(articleCard).join('')}</div>`
    : `<div class="empty" style="padding:34px 20px">
         <h3>书桌是空的</h3>
         <p>${folders.length ? '文章都在上面的文件夹里，或者点右下角导入新的。' : '粘贴一段英文，或者贴一个网址，我来把正文抓干净、排好版。'}</p>
       </div>`;

  $('#view').innerHTML = `
    <div class="label">文件夹</div>
    ${folderRow}
    <div class="label">书桌${unfiled.length ? ` · ${unfiled.length}` : ''}</div>
    ${body}
    <button class="fab" data-act="open-import">
      <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
      导入
    </button>`;
}

function renderCollection(id) {
  const c = state.collections.find((x) => x.id === id);
  if (!c) return go('#/read');
  setTop(c.name);
  setTab('read');
  $('#backBtn').classList.remove('hidden');
  $('#modeBtn').classList.add('hidden');
  $('#moreBtn').classList.remove('hidden');
  $('#moreBtn').dataset.col = id;

  const list = state.articles.filter((a) => a.collectionId === id);
  $('#view').innerHTML = `
    <div class="label">${esc(c.name)} · ${list.length} 篇</div>
    ${list.length
      ? `<div class="card-grid">${list.map(articleCard).join('')}</div>`
      : `<div class="empty" style="padding:34px 20px"><h3>这个文件夹还空着</h3><p>在文章卡片上点「⋯」→「移动到文件夹」。</p></div>`}`;
}

function articleCard(a) {
  const words = countSaved(a.id);
  const pct = Math.round((a.progress || 0) * 100);
  return `<div class="swipe" data-id="${esc(a.id)}">
    <div class="swipe-bg"><span>删除</span>
      <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg>
    </div>
    <div class="card article-card" data-act="open-article" data-id="${esc(a.id)}">
    <div class="meta">
      <h3>${esc(a.title)}</h3>
      <div class="sub">${esc(a.site || '本机')} · ${a.wordCount || 0} 词${words ? ` · ${words} 个生词` : ''}</div>
      <div class="bar"><i style="width:${Math.max(pct, 2)}%"></i></div>
    </div>
      <button class="card-more" data-act="article-menu" data-id="${esc(a.id)}" aria-label="更多">
        <svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>
      </button>
    </div>
  </div>`;
}

function countSaved(articleId) {
  return state.words.filter((w) => w.articleId === articleId).length;
}

/* ---------------- 阅读器 ---------------- */

function renderArticle(id) {
  const a = state.articles.find((x) => x.id === id);
  if (!a) return go('/read');
  state.currentArticle = a;
  setTop(a.title);
  setTab('read');
  $('#backBtn').classList.remove('hidden');
  $('#modeBtn').classList.remove('hidden');
  $('#moreBtn').classList.add('hidden');

  const mode = state.settings.readMode || 'plain';
  const paras = Array.isArray(a.paragraphs) && a.paragraphs.length ? a.paragraphs : splitParagraphs(a.text || '');
  const jobs = [];
  let body = '';

  for (const p of paras) {
    const sents = splitSentences(p);
    if (mode === 'sentence') {
      body += '<div class="sblock">';
      for (const s of sents) {
        const i = jobs.push(s) - 1;
        body += `<div class="sline"><div class="sent">${renderWords(s)}</div><div class="tr" data-t="${i}"></div></div>`;
      }
      body += '</div>';
    } else {
      body += `<p>${sents.map((s) => `<span class="sent">${renderWords(s)}</span>`).join(' ')}</p>`;
      if (mode === 'para') {
        const i = jobs.push(p) - 1;
        body += `<div class="ptr" data-t="${i}"></div>`;
      }
    }
  }

  $('#view').innerHTML = `
    <article class="reader">
      <h1>${esc(a.title)}</h1>
      <div class="doc-meta">${esc(a.site || '本机')} · ${a.wordCount || 0} words</div>
      <div class="tr-status" id="trStatus"></div>
      ${body}
      <div class="reader-end">
        <button class="btn" data-act="mark-done" data-id="${esc(a.id)}">标记为读完</button>
      </div>
      ${quizSection(a)}
    </article>`;

  if (jobs.length) runTranslations(jobs);
}

let translateToken = 0;

function hashKey(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i += 1) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return `t${Math.abs(h).toString(36)}_${str.length}`;
}

async function translateTexts(texts) {
  const keys = texts.map(hashKey);
  const cached = await Promise.all(keys.map((k) => dbGet('trans', k)));
  const miss = [];
  cached.forEach((c, i) => { if (!c || !c.zh) miss.push(i); });

  if (miss.length) {
    const headers = { 'content-type': 'application/json' };
    if (state.settings.apiKey) {
      headers['x-api-key'] = state.settings.apiKey;
      headers['x-api-base'] = state.settings.apiBase;
      headers['x-api-model'] = state.settings.model;
    }
    try {
      let data;
      try {
        const resp = await fetch('/api/translate', {
          method: 'POST',
          headers,
          body: JSON.stringify({ texts: miss.map((i) => texts[i]) }),
        });
        data = await resp.json();
        if (!resp.ok) throw new Error(data.error || '翻译失败');
      } catch (netErr) {
        // 本机服务不可用：有 Key 就直连模型翻
        if (!hasKey()) throw netErr;
        const zh = await translateWithAI(miss.map((i) => texts[i]));
        data = { zh };
      }
      const toSave = [];
      (data.zh || []).forEach((zh, j) => {
        const idx = miss[j];
        if (zh) {
          cached[idx] = { k: keys[idx], zh };
          toSave.push(cached[idx]);
        }
      });
      await Promise.all(toSave.map((row) => dbPut('trans', row)));
      state.transNote = data.warning || '';
    } catch (e) {
      state.transError = e.message || '翻译失败';
    }
  }
  return cached.map((c) => (c && c.zh) || '');
}

async function runTranslations(jobs) {
  const token = (translateToken += 1);
  const status = $('#trStatus');
  const nodes = $$('#view [data-t]');
  nodes.forEach((n) => { n.innerHTML = '<span class="spin"></span>'; });
  if (status) status.textContent = '翻译中…';

  state.transError = '';
  const zh = await translateTexts(jobs);
  if (token !== translateToken) return;

  nodes.forEach((n) => {
    const i = Number(n.dataset.t);
    const t = zh[i];
    n.innerHTML = t ? esc(t) : `<span class="tr-fail">${esc(state.transError || '这段没翻出来')}</span>`;
  });

  const okCount = zh.filter(Boolean).length;
  if (status) {
    status.textContent = state.transError
      ? `有部分没翻出来：${state.transError}`
      : (okCount < jobs.length ? `已翻译 ${okCount}/${jobs.length}` : '');
  }
}

const WA = /([A-Za-z][A-Za-z'’\-]*)/;

function renderWords(sentence) {
  return sentence
    .split(WA)
    .map((part, i) => {
      if (i % 2 === 0) return esc(part);
      const key = part.toLowerCase();
      const w = state.index.get(key);
      const cls = w ? (w.status === 'known' ? 'w known' : 'w saved') : 'w';
      return `<span class="${cls}" data-w="${esc(key)}">${esc(part)}</span>`;
    })
    .join('');
}

// 判断这份文本是不是"一行一条"的列表式排版
function detectLineMode(text) {
  const t = String(text || '').replace(/\r/g, '');
  if (/\n\s*\n/.test(t)) return false;            // 有空行 → 正常段落
  const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length < 3) return false;
  const shortLines = lines.filter((l) => l.length <= 70).length;
  return shortLines >= lines.length * 0.6;
}

function splitParagraphs(text, lineMode) {
  const raw = String(text || '').replace(/\r/g, '');
  if (lineMode) {
    return raw.split('\n').map((l) => l.trim()).filter(Boolean);
  }
  const lines = raw.split('\n');
  const out = [];
  let cur = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    if (!cur) cur = line;
    else if (/[.!?…:;"'”’)]$/.test(cur)) { out.push(cur); cur = line; }
    else cur += ' ' + line;
  }
  if (cur) out.push(cur);
  return out;
}

function splitSentences(par) {
  const tokens = par.split(/(\s+)/);
  const out = [];
  let buf = '';
  for (const t of tokens) {
    buf += t;
    if (t && /[.!?…]["'”’)\]]?$/.test(t)) {
      out.push(buf);
      buf = '';
    }
  }
  if (buf.trim()) out.push(buf);
  return out;
}

function countWords(text) {
  return (String(text).match(/[A-Za-z][A-Za-z'’\-]*/g) || []).length;
}

/* ---------------- 查词面板 ---------------- */

let lookupToken = 0;

async function onWordTap(span) {
  const word = span.dataset.w;
  const sentEl = span.closest('.sent');
  const sentence = sentEl ? sentEl.textContent.trim() : '';
  state.currentSentence = sentence;

  $$('#view .w.active').forEach((el) => el.classList.remove('active'));
  span.classList.add('active');

  const token = (lookupToken += 1);
  const alive = () => token === lookupToken;

  // 已在词汇库里：直接用本地数据，秒开
  const saved = state.index.get(word);
  if (saved && saved.meaning) {
    const data = {
      word: saved.display, phonetic: saved.phonetic, pos: saved.pos,
      meaning: saved.meaning, meaning_en: saved.meaning_en,
      examples: saved.examples || [], culture: saved.culture, note: saved.note,
      definitions: [],
    };
    state.lastWordData = { ...data, word, context: sentence };
    openSheet(wordSkeleton(word, sentence));
    fillWordSheet(data, word, sentence);
    return;
  }

  const data = {
    word,
    phonetic: '',
    pos: '',
    meaning: '',
    dict_meaning: '',
    meaning_en: '',
    examples: [],
    culture: '',
    note: '',
    definitions: [],
    loading: true,
  };

  const render = () => {
    if (!alive()) return;
    fillWordSheet(data, word, sentence);
  };

  openSheet(wordSkeleton(word, sentence));
  render();

  // 词典：最快，先回来先显示
  dictZh(word)
    .then((d) => {
      if (d.phonetic && !data.phonetic) data.phonetic = d.phonetic;
      if (d.meaning) {
        if (data.meaning) data.dict_meaning = d.meaning;
        else data.meaning = d.meaning;
      }
      if (d.examples?.length && !data.examples.length) data.examples = d.examples;
      data.loading = false;
      render();
    })
    .catch(() => {
      data.loading = false;
      render();
    });

  // 英英释义：慢、可能连不通，回来再补
  freeDict(word)
    .then((b) => {
      if (!alive()) return;
      if (b.phonetic && !data.phonetic) data.phonetic = b.phonetic;
      if (b.definitions?.length) data.definitions = b.definitions;
      if (b.examples?.length && !data.examples.length) data.examples = b.examples;
      render();
    })
    .catch(() => {});

  // AI：有 Key 才发，用于语境义 / 讲解
  if (hasKey()) {
    lookupWord(word, sentence)
      .then((a) => {
        if (!alive()) return;
        if (a.word) data.word = a.word;
        if (a.phonetic && !data.phonetic) data.phonetic = a.phonetic;
        if (a.pos) data.pos = a.pos;
        if (a.meaning) {
          data.meaning = a.meaning;
          data.dict_meaning = data.dict_meaning || '';
        }
        if (a.meaning_en) data.meaning_en = a.meaning_en;
        if (a.examples?.length) data.examples = a.examples;
        data.culture = a.culture || '';
        data.note = a.note || '';
        data.aiDone = true;
        data.loading = false;
        render();
      })
      .catch((e) => {
        if (!alive()) return;
        data.aiError = e.code === 'NO_KEY' ? '' : (e.message || '');
        data.loading = false;
        render();
      });
  } else {
    data.aiDone = true;
  }
}

function trimMeaning(s, max = 150) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const parts = t.split('；');
  let out = '';
  for (const p of parts) {
    if ((out + p).length > max) break;
    out += (out ? '；' : '') + p;
  }
  return `${out || t.slice(0, max)}…`;
}

async function dictZh(word) {
  const resp = await fetch('/api/dict', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ word }),
  });
  if (!resp.ok) throw new Error('dict');
  return resp.json();
}

function wordSkeleton(word, sentence) {
  const saved = state.index.get(word);
  return `
    ${wordHeader(word, '', saved)}
    <div class="ctx">${esc(sentence)}</div>`;
}

function wordHeader(word, phonetic, saved) {
  return `<div class="word-head">
    <span class="hw">${esc(word)}</span>
    ${phonetic ? `<span class="ph">${esc(phonetic)}</span>` : ''}
    ${canSpeak() ? `<button class="say" data-act="say" data-say="${esc(word)}">🔊 朗读</button>` : ''}
  </div>
  ${saved ? '<div class="pos-tag" style="margin-top:6px;display:inline-block">已在词汇库</div>' : ''}`;
}

function fillWordSheet(data, word, sentence) {
  const key = word.toLowerCase();
  const saved = state.index.get(key);

  const defs = [];
  if (data.meaning_en) defs.push(`<div class="tx en">${esc(data.meaning_en)}</div>`);

  const freeDefs = (data.definitions || [])
    .filter((d) => d.text)
    .map((d) => `<div class="tx en">${d.pos ? `<i>${esc(d.pos)}.</i> ` : ''}${esc(d.text)}</div>`)
    .join('');

  const examples = (data.examples || [])
    .filter((e) => e.en)
    .map((e) => `<div class="ex">${esc(e.en)}${e.zh ? `<br/><i>${esc(e.zh)}</i>` : ''}</div>`)
    .join('');

  const errText = !hasKey()
    ? `中文释义来自词典；AI 讲解和拆句需要 API Key。<a href="#/settings" data-act="open-settings">去设置</a>`
    : data.aiError ? `AI 暂时没答上来：${esc(data.aiError)}` : '';

  $('#sheetBody').innerHTML = `
    ${wordHeader(word, data.phonetic, saved)}
    ${sentence ? `<div class="ctx">${esc(sentence)}</div>` : ''}

    ${data.meaning ? `<div class="def">
      ${data.pos ? `<span class="pos-tag">${esc(data.pos)}</span>` : ''}
      <div class="tx" style="margin-top:${data.pos ? '8px' : '0'}">${esc(trimMeaning(data.meaning))}</div>
    </div>` : ''}
    ${defs.length ? `<div class="def">${defs.join('')}</div>` : ''}
    ${data.dict_meaning ? `<div class="def"><div class="lb">词典释义</div><div class="tx">${esc(data.dict_meaning)}</div></div>` : ''}
    ${freeDefs ? `<div class="def"><div class="lb">English</div>${freeDefs}</div>` : ''}
    ${examples ? `<div class="def"><div class="lb">例句</div>${examples}</div>` : ''}
    ${data.culture ? `<div class="def"><div class="lb">文化 / 搭配</div><div class="tx">${esc(data.culture)}</div></div>` : ''}
    ${data.note ? `<div class="def"><div class="lb">学习提示</div><div class="tx">${esc(data.note)}</div></div>` : ''}
    ${data.loading ? `<div class="loading"><span class="spin"></span>查词中…</div>` : ''}
    ${!data.loading && errText ? `<div class="loading" style="color:#8a6a2f">${errText}</div>` : ''}

    <div class="sheet-actions">
      ${saved
        ? `<button class="btn danger" data-act="remove-word" data-w="${esc(key)}">移出词汇库</button>`
        : `<button class="btn primary" data-act="add-word" data-w="${esc(key)}" ${data.meaning || data.meaning_en ? '' : 'disabled'}>加入词汇库</button>`}
      ${sentence ? `<button class="btn" data-act="analyze-sent" data-w="${esc(key)}">拆解这句</button>` : ''}
    </div>`;

  state.lastWordData = { ...data, word: key, context: sentence };
}

async function addWord(key) {
  const d = state.lastWordData;
  if (!d || (!d.meaning && !d.meaning_en)) return toast('还缺少释义，暂时不能收藏');
  const now = Date.now();
  const rec = {
    id: key,
    display: d.word || key,
    phonetic: d.phonetic || '',
    pos: d.pos || '',
    meaning: d.meaning || d.meaning_en || '',
    meaning_en: d.meaning_en || '',
    examples: d.examples || [],
    culture: d.culture || '',
    note: d.note || '',
    context: d.context || '',
    articleId: state.currentArticle?.id || '',
    articleTitle: state.currentArticle?.title || '',
    status: 'new',
    createdAt: now,
    srs: newSrs(),
    history: [],
  };
  await dbPut('words', rec);
  state.words = state.words.filter((w) => w.id !== key).concat(rec);
  rebuildIndex();
  markWordSpans(key);
  refreshBadge();
  toast('已加入词汇库');
  closeSheet();
}

async function removeWord(key) {
  tombstone(key);
  await dbDel('words', key);
  state.words = state.words.filter((w) => w.id !== key);
  rebuildIndex();
  $$(`#view .w[data-w="${key}"]`).forEach((el) => el.className = 'w');
  refreshBadge();
  state.lookup.delete(key);
  toast('已移出词汇库');
  closeSheet();
}

function markWordSpans(key) {
  $$(`#view .w[data-w="${key}"]`).forEach((el) => {
    if (el.classList.contains('active')) return;
    el.classList.add('saved');
  });
}

/* ---------------- 拆句 ---------------- */

async function openSentenceAnalysis(sentence) {
  const cached = state.sentences.get(sentence);
  openSheet(`
    <div class="def"><div class="lb">原句</div><div class="tx">${esc(sentence)}</div></div>
    ${cached ? sentenceBody(cached) : `<div class="loading"><span class="spin"></span>AI 正在拆解这句…</div>`}`);
  if (cached) return;

  if (!hasKey()) {
    $('#sheetBody').innerHTML = `
      <div class="def"><div class="lb">原句</div><div class="tx">${esc(sentence)}</div></div>
      <div class="loading" style="color:#8a6a2f">拆句需要 API Key，<a href="#/settings" data-act="open-settings">去设置</a>里填一个就能用。</div>`;
    return;
  }

  try {
    const result = await analyzeSentence(sentence);
    state.sentences.set(sentence, result);
    $('#sheetBody').innerHTML = `
      <div class="def"><div class="lb">原句</div><div class="tx">${esc(sentence)}</div></div>
      ${sentenceBody(result)}`;
  } catch (e) {
    $('#sheetBody').innerHTML = `
      <div class="def"><div class="lb">原句</div><div class="tx">${esc(sentence)}</div></div>
      <div class="loading" style="color:#b25252">${esc(e.message || 'AI 没能完成')}</div>
      <div class="sheet-actions"><button class="btn" data-act="analyze-sent" data-retry="1">再试一次</button></div>`;
  }
}

function sentenceBody(r) {
  return `
    ${r.structure ? `<div class="def"><div class="lb">句子结构</div><div class="tx">${esc(r.structure)}</div></div>` : ''}
    ${r.grammar?.length ? `<div class="def"><div class="lb">语法分析</div>${r.grammar.map((g) => `<div class="tx">· ${esc(g)}</div>`).join('')}</div>` : ''}
    ${r.translation ? `<div class="def"><div class="lb">中文理解</div><div class="tx">${esc(r.translation)}</div></div>` : ''}
    ${r.notes?.length ? `<div class="def"><div class="lb">值得记的</div>${r.notes.map((n) => `<div class="tx en">· ${esc(n)}</div>`).join('')}</div>` : ''}`;
}

/* ---------------- 词汇库 ---------------- */

let vocabFilter = 'all';
let vocabQuery = '';

function renderVocab() {
  setTop('词汇');
  setTab('vocab');
  $('#backBtn').classList.add('hidden');
  $('#modeBtn').classList.add('hidden');
  $('#moreBtn').classList.add('hidden');
  refreshBadge();

  const total = state.words.length;
  const known = state.words.filter((w) => w.status === 'known').length;
  const g = state.settings.vocabGroup || 'none';

  $('#view').innerHTML = `
    <div class="label-row" style="margin-top:2px">
      <span class="label" style="margin:0">词汇库 · ${total}</span>
      <button class="pill ${g.startsWith('pos:') ? 'accent' : ''}" data-act="vocab-group-sheet">
        ${g === 'letter' ? '按字母' : g === 'pos' ? '按词性' : g.startsWith('pos:') ? esc(g.slice(4)) : '全部词性'}
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 9l6 6 6-6"/></svg>
      </button>
    </div>
    <button class="pill hidden" id="cartPill" data-act="open-cart" style="margin-bottom:12px">购物车 · ${state.cart.length}</button>
    <button class="pill accent" data-act="open-writing" style="margin-bottom:12px">
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L20 8l-4-4L4 16z"/></svg>
      以词生文
    </button>
    <div class="search-row">
      <input class="search" id="vocabSearch" placeholder="搜索单词或释义" value="${esc(vocabQuery)}" />
      <button class="pill accent" id="vocabLookup">查词</button>
    </div>
    <div class="chips" id="vocabChips">
      ${chip('all', '全部')}
      ${chip('new', '未复习')}
      ${chip('learning', '在学')}
      ${chip('known', '已掌握')}
    </div>

    <div id="vocabList"></div>
    <button id="cartBtn" class="cart-fab hidden" data-act="open-cart" aria-label="购物车">
      <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h2l2.2 10.4a1.6 1.6 0 001.6 1.3h7.6a1.6 1.6 0 001.6-1.3L20.5 8H7"/><circle cx="10" cy="20" r="1.4"/><circle cx="17.5" cy="20" r="1.4"/></svg>
      <em class="cart-count">0</em>
    </button>`;

  $('#vocabList').addEventListener('click', (e) => {
    if (suppressClick) return;
    const row = e.target.closest('[data-act="word-detail"]');
    if (row) openWordDetail(row.dataset.w);
  });
  $('#vocabLookup').addEventListener('click', () => lookupFromSearch());
  $('#vocabSearch').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); lookupFromSearch(); }
  });
  $('#vocabSearch').addEventListener('input', (e) => {
    vocabQuery = e.target.value;
    paintVocab();
  });
  $('#vocabChips').addEventListener('click', (e) => {
    const c = e.target.closest('.chip');
    if (!c) return;
    vocabFilter = c.dataset.f;
    $$('#vocabChips .chip').forEach((x) => x.classList.toggle('on', x.dataset.f === vocabFilter));
    paintVocab();
  });

  paintVocab();
  refreshCartBtn();
}

function renderCartState() {
  refreshCartBtn();
}

const POS_ORDER = ['名词', '动词', '形容词', '副词', '介词', '连词', '代词', '数词', '缩写', '短语', '其他'];

function posOf(w) {
  const m = String(w.meaning || '').match(/^\s*(n|v|vt|vi|adj|adv|prep|conj|pron|num|art|interj|abbr|aux)\./i);
  if (!m) return w.display.includes(' ') ? '短语' : '其他';
  const k = m[1].toLowerCase();
  if (k === 'n') return '名词';
  if (k === 'v' || k === 'vt' || k === 'vi' || k === 'aux') return '动词';
  if (k === 'adj') return '形容词';
  if (k === 'adv') return '副词';
  if (k === 'prep') return '介词';
  if (k === 'conj') return '连词';
  if (k === 'pron') return '代词';
  if (k === 'num') return '数词';
  if (k === 'abbr') return '缩写';
  if (k === 'art') return '冠词';
  if (k === 'interj') return '感叹词';
  return '其他';
}

function letterOf(w) {
  const c = String(w.display || '').trim().charAt(0).toUpperCase();
  return /[A-Z]/.test(c) ? c : '#';
}

function groupWords(list) {
  const map = new Map();
  for (const w of list) {
    const g = state.settings.vocabGroup;
    const key = g === 'letter' ? letterOf(w) : g === 'pos' ? posOf(w) : '';
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(w);
  }
  const keys = [...map.keys()];
  if (state.settings.vocabGroup === 'letter') {
    keys.sort((x, y) => (x === '#' ? 1 : y === '#' ? -1 : x.localeCompare(y)));
  } else if (state.settings.vocabGroup === 'pos') {
    keys.sort((x, y) => POS_ORDER.indexOf(x) - POS_ORDER.indexOf(y));
  }
  return keys.map((k) => {
    const arr = map.get(k);
    if (state.settings.vocabGroup === 'letter') {
      arr.sort((x, y) => String(x.display).localeCompare(String(y.display)));
    }
    return [k, arr];
  });
}

function openVocabGroupSheet() {
  const cur = state.settings.vocabGroup || 'none';
  const counts = {};
  for (const w of state.words) {
    const p = posOf(w);
    counts[p] = (counts[p] || 0) + 1;
  }
  const posList = POS_ORDER.filter((p) => counts[p]).map((p) => [p, counts[p]]);

  openSheet(`
    <div class="sheet-title">词库视图</div>

    <div class="sheet-sec">分组</div>
    <div class="mode-list">
      <button class="mode-item ${cur === 'none' ? 'on' : ''}" data-act="vocab-group" data-g="none">
        <span class="mi-text"><b>不分组</b><i>全部 ${state.words.length} 个词，按添加时间</i></span>
        <span class="mi-check">${cur === 'none' ? '✓' : ''}</span>
      </button>
      <button class="mode-item ${cur === 'letter' ? 'on' : ''}" data-act="vocab-group" data-g="letter">
        <span class="mi-text"><b>按字母</b><i>A–Z 分段，标题吸顶</i></span>
        <span class="mi-check">${cur === 'letter' ? '✓' : ''}</span>
      </button>
      <button class="mode-item ${cur === 'pos' ? 'on' : ''}" data-act="vocab-group" data-g="pos">
        <span class="mi-text"><b>按词性分组</b><i>名词、动词…各成一节</i></span>
        <span class="mi-check">${cur === 'pos' ? '✓' : ''}</span>
      </button>
    </div>

    <div class="sheet-sec">只看某一类</div>
    <div class="mode-list">
      ${posList.map(([p, n]) => `
        <button class="mode-item ${cur === `pos:${p}` ? 'on' : ''}" data-act="vocab-group" data-g="pos:${esc(p)}">
          <span class="mi-text"><b>${esc(p)}</b><i>${n} 个词</i></span>
          <span class="mi-check">${cur === `pos:${p}` ? '✓' : ''}</span>
        </button>`).join('')}
    </div>`);
}

function chip(f, label) {
  return `<button class="chip ${vocabFilter === f ? 'on' : ''}" data-f="${f}">${label}</button>`;
}

function paintVocab() {
  const box = $('#vocabList');
  if (!box) return;
  const q = vocabQuery.trim().toLowerCase();
  const g = state.settings.vocabGroup || 'none';
  let list = state.words.slice().sort((a, b) => b.createdAt - a.createdAt);
  if (g.startsWith('pos:')) {
    const target = g.slice(4);
    list = list.filter((w) => posOf(w) === target);
  }
  if (vocabFilter === 'known') list = list.filter((w) => w.status === 'known');
  if (vocabFilter === 'new') list = list.filter((w) => w.status !== 'known' && (!w.srs || w.srs.reps === 0));
  if (vocabFilter === 'learning') list = list.filter((w) => w.status === 'learning');
  if (q) list = list.filter((w) => w.display.includes(q) || String(w.meaning).includes(q));

  if (!list.length) {
    box.innerHTML = `<div class="empty"><h3>这里还空着</h3><p>${state.words.length ? '换个筛选条件看看' : '阅读时点一下生词，就能收进来。'}</p></div>`;
    return;
  }
  const grouped = g === 'letter' || g === 'pos';
  const groups = grouped ? groupWords(list) : [['', list]];
  const rowsFor = (arr) => arr.map((w) => `
    <div class="wswipe ${state.cart.includes(w.display.toLowerCase()) ? 'incart' : ''}" data-w="${esc(w.id)}">
      <div class="wswipe-bg"><span>加入</span>
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
      </div>
      <div class="word-row" data-act="word-detail" data-w="${esc(w.id)}">
        <div class="w-main">
          <div><span class="w-word">${esc(w.display)}</span>${w.phonetic ? `<span class="w-phon">${esc(w.phonetic)}</span>` : ''}</div>
          <div class="w-mean">${esc(w.meaning || '—')}</div>
        </div>
        <span class="dot ${w.status === 'known' ? 'known' : w.status === 'new' ? 'new' : ''}"></span>
      </div>
    </div>`).join('');

  box.innerHTML = groups.map(([key, arr]) => `
    ${grouped ? `<div class="group-head">${esc(key)}<span>${arr.length}</span></div>` : ''}
    <div class="card" style="padding:0">${rowsFor(arr)}</div>`).join('');
}

async function openWordDetail(key) {
  const w = state.index.get(key);
  if (!w) return;
  const data = {
    word: w.display, phonetic: w.phonetic, pos: w.pos, meaning: w.meaning,
    meaning_en: w.meaning_en, examples: w.examples || [], culture: w.culture, note: w.note,
  };
  state.lastWordData = { ...data, word: key, context: w.context || '' };
  openSheet(`
    ${wordHeader(w.display, w.phonetic, true)}
    <div class="ctx">${esc(w.context || '（没有上下文）')}</div>
    ${w.meaning ? `<div class="def"><div class="tx">${esc(w.meaning)}</div>${w.meaning_en ? `<div class="tx en">${esc(w.meaning_en)}</div>` : ''}</div>` : ''}
    ${(w.examples || []).length ? `<div class="def"><div class="lb">例句</div>${w.examples.map((e) => `<div class="ex">${esc(e.en)}${e.zh ? `<br/><i>${esc(e.zh)}</i>` : ''}</div>`).join('')}</div>` : ''}
    ${w.culture ? `<div class="def"><div class="lb">文化 / 搭配</div><div class="tx">${esc(w.culture)}</div></div>` : ''}
    ${w.note ? `<div class="def"><div class="lb">学习提示</div><div class="tx">${esc(w.note)}</div></div>` : ''}
    <div class="def">
      <div class="lb">复习状态</div>
      <div class="kv"><span>状态</span><b>${w.status === 'known' ? '已掌握' : w.srs?.reps ? '在学' : '未复习'}</b></div>
      <div class="kv"><span>下次复习</span><b>${nextDueText(w)}</b></div>
      <div class="kv"><span>当前间隔</span><b>${w.status === 'known' ? '—' : humanInterval(w.srs)}</b></div>
      <div class="kv"><span>复习次数</span><b>${w.srs?.reps || 0}</b></div>
      <div class="kv"><span>忘记次数</span><b>${w.srs?.lapses || 0}</b></div>
    </div>
    <div class="sheet-actions">
      <button class="btn" data-act="toggle-known" data-w="${esc(key)}">${w.status === 'known' ? '取消已掌握' : '标记为已掌握'}</button>
      <button class="btn danger" data-act="remove-word" data-w="${esc(key)}">移出</button>
    </div>`);
}

function nextDueText(w) {
  if (w.status === 'known') return '不再安排';
  const due = w.srs?.due || 0;
  const diff = due - Date.now();
  if (diff <= 0) return '现在';
  const days = diff / 86400000;
  if (days < 1) return `${Math.max(1, Math.round(days * 24 * 60))} 分钟后`;
  return `${Math.round(days)} 天后`;
}

async function toggleKnown(key) {
  const w = state.index.get(key);
  if (!w) return;
  w.status = w.status === 'known' ? 'learning' : 'known';
  await dbPut('words', w);
  refreshBadge();
  toast(w.status === 'known' ? '标记为已掌握' : '已取消掌握');
  closeSheet();
  paintVocab();
}

/* ---------------- 复习 ---------------- */

function buildQueue() {
  const now = Date.now();
  const active = state.words.filter((w) => w.status !== 'known');
  const learning = active.filter((w) => (w.srs?.reps || 0) > 0 && isDue(w.srs, now))
    .sort((a, b) => (a.srs?.due || 0) - (b.srs?.due || 0));
  const fresh = active.filter((w) => !w.srs || (w.srs.reps || 0) === 0)
    .sort((a, b) => a.createdAt - b.createdAt);

  const today = dayKey(now);
  const newToday = state.words.filter((w) => w.createdAt && dayKey(w.createdAt) === today && (w.srs?.reps || 0) === 0).length;
  const newLimit = Math.max(0, state.settings.dailyNew - newToday);

  return [
    ...learning.slice(0, state.settings.dailyReview).map((w) => w.id),
    ...fresh.slice(0, newLimit).map((w) => w.id),
  ];
}

function renderReview() {
  setTop('复习');
  setTab('review');
  $('#backBtn').classList.add('hidden');
  $('#modeBtn').classList.add('hidden');
  $('#moreBtn').classList.add('hidden');
  refreshBadge();

  const queue = buildQueue();
  state.review = { queue, idx: 0, revealed: false, graded: 0 };

  if (!queue.length) {
    $('#view').innerHTML = `<div class="empty">
      <div class="mark">
        <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>
      </div>
      <h3>今天清空了</h3>
      <p>没有到期要复习的词。<br/>去读点新东西，生词会自动排进来。</p>
    </div>`;
    return;
  }
  paintReviewCard();
}

function paintReviewCard() {
  const r = state.review;
  if (!r) return;
  if (r.idx >= r.queue.length) return paintReviewDone();

  const w = state.index.get(r.queue[r.idx]);
  if (!w) { r.idx += 1; return paintReviewCard(); }

  const pct = Math.round((r.idx / r.queue.length) * 100);
  const isNew = (w.srs?.reps || 0) === 0;

  $('#view').innerHTML = `
    <div class="review-top">
      <div class="track"><i style="width:${pct}%"></i></div>
      <div class="count">${r.idx + 1} / ${r.queue.length}</div>
    </div>
    <div class="curve-hint">间隔随表现伸缩 · 忘了重来 · 简单跳更远</div>
    <div class="flash">
      <div class="fw">${esc(w.display)}</div>
      ${w.phonetic ? `<div class="fphon">${esc(w.phonetic)}</div>` : ''}
      ${canSpeak() ? `<div style="margin-top:6px"><button class="say" style="margin:0 auto" data-act="say" data-say="${esc(w.display)}">🔊 听一遍</button></div>` : ''}
      ${r.revealed ? `
        <div class="answer">
          ${w.pos ? `<div class="pos-tag" style="display:inline-block;margin-bottom:6px">${esc(w.pos)}</div>` : ''}
          <div class="mean">${esc(w.meaning || '—')}</div>
          ${w.context ? `<div class="ctx" style="margin-top:0">${highlight(w.context, w.display)}</div>` : ''}
          ${(w.examples || []).length ? `<div class="ctx" style="margin-top:10px;border-left-color:rgba(42,107,176,.35)">${esc(w.examples[0].en)}</div>` : ''}
        </div>` : `
        <div class="answer" style="border-top:none;text-align:center">
          <button class="btn primary block" data-act="reveal">${isNew ? '这个词我不认识，看看' : '回想一下，看答案'}</button>
        </div>`}
    </div>
    ${r.revealed ? `
      <div class="grades">
        <button class="grade g0" data-act="grade" data-g="0">忘了<small>10 分钟后</small></button>
        <button class="grade g1" data-act="grade" data-g="1">模糊<small>稍短些</small></button>
        <button class="grade g2" data-act="grade" data-g="2">记得<small>正常拉长</small></button>
        <button class="grade g3" data-act="grade" data-g="3">简单<small>拉得更长</small></button>
      </div>` : ''}`;

  if (state.settings.autoSpeakReview !== false) {
    const key = String(w.display).toLowerCase();
    const now = Date.now();
    // 防止同一次渲染重复触发
    if (state.lastSpoken !== key || now - (state.lastSpokenAt || 0) > 1500) {
      state.lastSpoken = key;
      state.lastSpokenAt = now;
      setTimeout(() => speak(w.display), 160);
    }
  }
}

function highlight(text, word) {
  const safe = esc(text);
  const w = esc(word);
  const re = new RegExp(`\\b(${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})\\b`, 'i');
  return safe.replace(re, '<em>$1</em>');
}

function paintReviewDone() {
  const r = state.review;
  const n = r ? r.graded : 0;
  setTop('复习');
  $('#view').innerHTML = `<div class="empty">
    <div class="mark">
      <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>
    </div>
    <h3>这一组结束了</h3>
    <p>今天复习了 ${n} 个词。<br/>按记忆曲线，明天会挑该见的再给你。</p>
    <div style="margin-top:20px"><button class="btn primary" data-act="goto-vocab">去词汇库看看</button></div>
  </div>`;
  refreshBadge();
}

async function gradeCurrent(grade) {
  const r = state.review;
  if (!r || !r.revealed) return;
  const w = state.index.get(r.queue[r.idx]);
  if (!w) return;

  w.srs = gradeWord(w.srs, grade);
  w.status = w.status === 'new' ? 'learning' : w.status;
  w.history = Array.isArray(w.history) ? w.history : [];
  w.history.push({ at: Date.now(), g: grade });
  await dbPut('words', w);

  r.graded += 1;

  if (grade === 0) {
    r.relearn = r.relearn || {};
    const n = r.relearn[w.id] || 0;
    if (n < 2) {
      r.relearn[w.id] = n + 1;
      r.queue.push(w.id);
    }
  }

  r.idx += 1;
  r.revealed = false;
  paintReviewCard();
}

/* ---------------- 数据 ---------------- */

function renderStats() {
  setTop('数据');
  setTab('stats');
  $('#backBtn').classList.add('hidden');

  const words = state.words;
  const total = words.length;
  const known = words.filter((w) => w.status === 'known').length;
  const today = dayKey(Date.now());
  const addedToday = words.filter((w) => dayKey(w.createdAt) === today).length;
  const reviewedToday = words.reduce((n, w) => n + (w.history || []).filter((h) => dayKey(h.at) === today).length, 0);
  const streak = calcStreak();

  const days = [];
  for (let i = 13; i >= 0; i -= 1) {
    const ts = Date.now() - i * 86400000;
    const k = dayKey(ts);
    days.push({
      label: `${new Date(ts).getDate()}`,
      added: words.filter((w) => dayKey(w.createdAt) === k).length,
      reviewed: words.reduce((n, w) => n + (w.history || []).filter((h) => dayKey(h.at) === k).length, 0),
    });
  }
  const max = Math.max(1, ...days.map((d) => d.added + d.reviewed));
  const buckets = INTERVAL_BUCKETS.map((b) => ({ label: b.label, n: words.filter((w) => w.status !== 'known' && b.test(w)).length }));
  const bucketMax = Math.max(1, ...buckets.map((b) => b.n));

  $('#view').innerHTML = `
    <div class="label">概览</div>
    <div class="metrics">
      <div class="metric"><div class="v">${total}</div><div class="k">词汇总数</div></div>
      <div class="metric"><div class="v">${known}</div><div class="k">已掌握</div></div>
      <div class="metric"><div class="v">${addedToday}</div><div class="k">今天新增</div></div>
      <div class="metric"><div class="v">${streak}</div><div class="k">连续天数</div></div>
    </div>

    <div class="label">复习间隔分布</div>
    <div class="card">
      <div class="bars">
        ${buckets.map((b) => `<div class="b"><i style="height:${Math.max(2, Math.round((b.n / bucketMax) * 84))}px"></i><u>${b.label}</u></div>`).join('')}
      </div>
      <div class="stage-note">柱高＝处于该间隔区间的词数，间隔越大说明记得越牢</div>
    </div>

    <div class="label">最近 14 天</div>
    <div class="card">
      <div class="bars">
        ${days.map((d) => `<div class="b" title="${d.added} 新增 / ${d.reviewed} 复习">
          <i style="height:${Math.max(2, Math.round(((d.added + d.reviewed) / max) * 84))}px"></i>
          <u>${d.label}</u>
        </div>`).join('')}
      </div>
      <div class="kv"><span>今天复习</span><b>${reviewedToday} 次</b></div>
      <div class="kv"><span>累计复习</span><b>${words.reduce((n, w) => n + (w.history || []).length, 0)} 次</b></div>
    </div>

    <div class="label">阅读</div>
    <div class="card">
      <div class="kv"><span>导入文章</span><b>${state.articles.length} 篇</b></div>
      <div class="kv"><span>累计词数</span><b>${state.articles.reduce((n, a) => n + (a.wordCount || 0), 0)} words</b></div>
      <div class="kv"><span>参考水平</span><b>${levelText(total)}</b></div>
    </div>`;
}

function levelText(n) {
  if (n < 50) return '刚开始，别急';
  if (n < 300) return '四级边缘';
  if (n < 800) return '四级稳 / 六级起步';
  if (n < 2000) return '六级中段';
  if (n < 4000) return '考研 / 雅思 6.5 区间';
  return '雅思 7+ 区间';
}

function dayKey(ts) {
  const d = new Date(ts || 0);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function calcStreak() {
  const set = new Set();
  for (const w of state.words) {
    if (w.createdAt) set.add(dayKey(w.createdAt));
    for (const h of w.history || []) set.add(dayKey(h.at));
  }
  for (const a of state.articles) if (a.createdAt) set.add(dayKey(a.createdAt));
  let n = 0;
  for (let i = 0; i < 400; i += 1) {
    const k = dayKey(Date.now() - i * 86400000);
    if (set.has(k)) n += 1;
    else if (i > 0) break;
  }
  return n;
}

/* ---------------- 设置 ---------------- */

function renderSettings() {
  setTop('设置');
  $('#backBtn').classList.remove('hidden');
  const s = state.settings;

  $('#view').innerHTML = `
    <div class="label">AI 接口</div>
    <div class="card">
      <div class="field">
        <label>API Key</label>
        <input id="setKey" type="password" value="${esc(s.apiKey)}" placeholder="sk-..." autocomplete="off" />
        <div class="hint">存在这台手机的本地数据库里，只发给下面这个接口。</div>
      </div>
      <div class="field">
        <label>接口地址</label>
        <input id="setBase" value="${esc(s.apiBase)}" />
        <div class="hint">DeepSeek 填 <code>https://api.deepseek.com</code></div>
      </div>
      <div class="field">
        <label>模型</label>
        <input id="setModel" value="${esc(s.model)}" />
        <div class="hint">deepseek-chat 就够用，也最便宜。</div>
      </div>
      <button class="btn block" data-act="test-ai">测试连接</button>
    </div>

    <div class="label">每日节奏</div>
    <div class="card">
      <div class="field">
        <label>每天新词上限</label>
        <input id="setNew" type="number" min="0" max="100" value="${s.dailyNew}" />
      </div>
      <div class="field">
        <label>每天复习上限</label>
        <input id="setReview" type="number" min="0" max="200" value="${s.dailyReview}" />
      </div>
      <div class="field">
        <label>正文大小</label>
        <input id="setFont" type="range" min="15" max="22" step="0.5" value="${s.fontSize}" />
        <div class="hint">${s.fontSize}px</div>
      </div>
    </div>

    <div class="label">发音</div>
    <div class="card">
      <div class="field">
        <label>口音</label>
        <div class="chips" id="accentChips" style="padding-bottom:0">
          <button class="chip ${s.accent === 'us' ? 'on' : ''}" data-act="set-accent" data-accent="us">美音</button>
          <button class="chip ${s.accent === 'uk' ? 'on' : ''}" data-act="set-accent" data-accent="uk">英音</button>
        </div>
        <div class="hint">单词朗读用在线真人音，换口音即时生效。</div>
      </div>
      <div class="field">
        <label>语速</label>
        <input id="setRate" type="range" min="0.6" max="1.3" step="0.05" value="${s.speechRate}" />
        <div class="hint" id="rateHint">${Number(s.speechRate).toFixed(2)}×</div>
      </div>
      <div class="field">
        <label>长句音源</label>
        <div class="chips" id="ttsChips" style="padding-bottom:0">
          <button class="chip ${s.ttsProvider !== 'elevenlabs' ? 'on' : ''}" data-act="set-tts" data-p="local">本地神经语音</button>
          <button class="chip ${s.ttsProvider === 'elevenlabs' ? 'on' : ''}" data-act="set-tts" data-p="elevenlabs">ElevenLabs</button>
        </div>
        <div class="hint">单词朗读始终用有道真人音，不受这里影响。</div>
      </div>

      <div class="field" ${s.ttsProvider === 'elevenlabs' ? '' : 'style="display:none"'}>
        <label>ElevenLabs Key</label>
        <input id="setEleven" type="password" value="${esc(s.elevenKey)}" placeholder="sk_..." autocomplete="off" />
        <div class="hint">在 elevenlabs.io 的 Profile → API Keys 里创建。免费额度每月 1 万字符。</div>
      </div>

      <div class="field" ${s.ttsProvider === 'elevenlabs' ? '' : 'style="display:none"'}>
        <label>音色 ID</label>
        <input id="setVoice" value="${esc(s.elevenVoice)}" placeholder="ErXwobaYiN019PkySvjV" />
        <div class="hint">默认 Antoni（温和男声）。免费账号只能用部分音色，Rachel / Josh 需要付费。</div>
      </div>

      <div class="field">
        <label>复习自动朗读</label>
        <div class="chips" style="padding-bottom:0">
          <button class="chip ${s.autoSpeakReview !== false ? 'on' : ''}" data-act="set-autospeak" data-on="1">开</button>
          <button class="chip ${s.autoSpeakReview === false ? 'on' : ''}" data-act="set-autospeak" data-on="0">关</button>
        </div>
        <div class="hint">复习时每翻到下一个词，自动读一遍。</div>
      </div>
      <button class="btn block" data-act="test-voice">试听一句</button>
    </div>

    <div class="label">同步</div>
    <div class="card">
      <div class="kv"><span>上次同步</span><b>${state.syncInfo.at ? new Date(state.syncInfo.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '还没同步'}</b></div>
      <div class="kv"><span>通道</span><b>${state.settings.githubToken ? 'GitHub Gist' : '本机服务'}</b></div>
      ${state.settings.gistId ? `<div class="kv"><span>Gist</span><b style="font-size:12px;font-family:var(--sys)">${esc(state.settings.gistId.slice(0, 10))}…</b></div>` : ''}
      ${state.syncInfo.error ? `<div class="hint" style="color:#b25252">${esc(state.syncInfo.error)}</div>` : ''}
      <button class="btn block" data-act="sync-now" style="margin-top:12px">立即同步</button>

      <div class="field" style="margin-top:14px">
        <label>GitHub Token（可选）</label>
        <input id="setGithub" type="password" value="${esc(state.settings.githubToken)}" placeholder="ghp_... 或 github_pat_..." autocomplete="off" />
        <div class="hint">填了就用 Gist 同步，不再依赖本机服务。在 GitHub → Settings → Developer settings → Personal access tokens 创建，勾选 <b>gist</b> 权限。</div>
      </div>
      <button class="btn block" data-act="clean-contexts" style="margin-top:9px">清理异常的原句</button>
      <div class="hint">导入词表时容易把"单词 编号 单词 编号"存成原句，点这里清掉（词条保留）。</div>
      <div class="hint">手机和平板连同一个服务时，改动会自动合并（以最后修改的为准）。</div>
    </div>

    <div class="label">数据</div>
    <div class="card">
      <div class="kv"><span>文章</span><b>${state.articles.length} 篇</b></div>
      <div class="kv"><span>词汇</span><b>${state.words.length} 个</b></div>
      <button class="btn danger block" data-act="clear-vocab" style="margin-bottom:10px">清空词库（${state.words.length} 个词）</button>
      <div style="display:flex;gap:9px;margin-top:14px">
        <button class="btn" style="flex:1" data-act="export">导出备份</button>
        <button class="btn" style="flex:1" data-act="import-backup">导入备份</button>
      </div>
      <input id="backupFile" type="file" accept="application/json,.json" class="hidden" />
      <div class="hint" style="margin-top:10px">所有数据只在这台手机里，换机或清缓存前记得导出。</div>
    </div>

    <button class="btn primary block" data-act="save-settings" style="margin-top:6px">保存</button>
    <div class="hint" style="text-align:center;margin:16px 0 8px;color:var(--tx3);font-size:11px;letter-spacing:.1em">
      Q'S EXCLUSIVE · 本地版
    </div>`;
}

async function adoptServerTts() {
  try {
    const r = await fetch('/api/tts-config', { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return;
    const d = await r.json();
    if (d.hasKey && d.provider === 'elevenlabs') {
      state.settings.ttsProvider = 'elevenlabs';
      if (d.voice) state.settings.elevenVoice = d.voice;
      await metaSet('settings', state.settings);
    }
  } catch {}
}

function pushTtsConfig() {
  const s = state.settings;
  fetch('/api/tts-config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      provider: s.ttsProvider,
      key: s.elevenKey,
      voice: s.elevenVoice,
    }),
  }).catch(() => {});
}

function setTtsProvider(p) {
  state.settings.ttsProvider = p === 'elevenlabs' ? 'elevenlabs' : 'local';
  persistSettings();
  pushTtsConfig();
  renderSettings();
}

function setAutoSpeak(on) {
  state.settings.autoSpeakReview = Boolean(on);
  $$('[data-act="set-autospeak"]').forEach((b) => {
    b.classList.toggle('on', (b.dataset.on === '1') === state.settings.autoSpeakReview);
  });
  if (on) speak('ready');
}

function setAccent(accent) {
  state.settings.accent = accent === 'uk' ? 'uk' : 'us';
  applySettings();
  $$('#accentChips .chip').forEach((c) => c.classList.toggle('on', c.dataset.accent === state.settings.accent));
  speak(state.settings.accent === 'uk' ? 'schedule' : 'schedule');
}

async function saveSettings() {
  const s = state.settings;
  s.apiKey = $('#setKey').value.trim();
  s.apiBase = $('#setBase').value.trim() || DEFAULT_SETTINGS.apiBase;
  s.model = $('#setModel').value.trim() || DEFAULT_SETTINGS.model;
  s.dailyNew = Math.max(0, Number($('#setNew').value) || 0);
  s.dailyReview = Math.max(0, Number($('#setReview').value) || 0);
  s.fontSize = Number($('#setFont').value) || 17.5;
  s.accent = state.settings.accent || 'us';
  s.speechRate = Number($('#setRate')?.value) || 0.95;
  s.autoSpeakReview = state.settings.autoSpeakReview !== false;
  s.githubToken = ($('#setGithub')?.value || s.githubToken || '').trim();
  s.elevenKey = ($('#setEleven')?.value || s.elevenKey || '').trim();
  s.elevenVoice = ($('#setVoice')?.value || s.elevenVoice || '').trim();
  await persistSettings();
  pushTtsConfig();
  toast('已保存');
  route();
}

async function testAI() {
  const key = $('#setKey').value.trim();
  if (!key) return toast('先填 API Key');
  setAIConfig({ apiKey: key, apiBase: $('#setBase').value.trim(), model: $('#setModel').value.trim() });
  toast('正在测试…');
  try {
    const text = await chat({ user: '只回复两个字：可以', json: false, maxTokens: 20 });
    toast(`连接正常：${text.slice(0, 20)}`);
  } catch (e) {
    toast(e.message || '连接失败');
  } finally {
    setAIConfig(state.settings);
  }
}

/* ---------------- 导入 ---------------- */

function openImportModal() {
  state.importMode = 'text';
  openModal('导入文章', `
    <div class="seg" id="impSeg">
      <button class="on" data-act="imp-tab" data-mode="text">粘贴文本</button>
      <button data-act="imp-tab" data-mode="url">网页链接</button>
      <button data-act="imp-tab" data-mode="file">文件</button>
    </div>
    <div id="impPane"></div>
    <div class="sheet-actions">
      <button class="btn" data-close>取消</button>
      <button class="btn primary" data-act="imp-go" id="impGo">导入</button>
    </div>`);
  renderImportPane();
}

function renderImportPane() {
  const pane = $('#impPane');
  if (state.importMode === 'text') {
    pane.innerHTML = `
      <div class="field">
        <label>标题</label>
        <input id="impTitle" placeholder="可以不填，自动取第一句" />
      </div>
      <div class="field">
        <label>正文</label>
        <textarea class="paste" id="impText" placeholder="把英文文章粘贴到这里…"></textarea>
      </div>`;
  } else if (state.importMode === 'url') {
    pane.innerHTML = `
      <div class="field">
        <label>文章网址</label>
        <input id="impUrl" type="url" placeholder="https://..." />
        <div class="hint">我会抓取正文、去掉广告和导航。需要登录的页面抓不到。</div>
      </div>`;
  } else {
    pane.innerHTML = `
      <div class="field">
        <label>选择文件</label>
        <label class="file-drop" for="impFile">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3v5h5"/><path d="M19 8v11a2 2 0 01-2 2H7a2 2 0 01-2-2V5a2 2 0 012-2h7z"/></svg>
          <span id="impFileName">点这里选文件</span>
        </label>
        <input id="impFile" type="file" accept=".txt,.md,.docx,.pdf" style="display:none" />
        <div class="hint">支持 TXT / DOCX / PDF。扫描版 PDF 读不出文字，需要 OCR（还没做）。</div>
      </div>`;
  }
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => {
      const s = String(fr.result || '');
      resolve(s.slice(s.indexOf(',') + 1));
    };
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(file);
  });
}

async function doImport() {
  if (state.importMode === 'file') {
    const input = $('#impFile');
    const file = input?.files?.[0];
    if (!file) return toast('先选一个文件');
    const btn = $('#impGo');
    btn.disabled = true;
    btn.textContent = '解析中…';
    try {
      const data = await fileToBase64(file);
      const resp = await fetch('/api/extract', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: file.name, data }),
      });
      const d = await resp.json();
      if (!resp.ok) throw new Error(d.error || '解析失败');
      const title = file.name.replace(/\.[^.]+$/, '');
      const article = makeArticle({ title, text: d.text, site: file.name.split('.').pop().toUpperCase() });
      await saveArticle(article);
      closeModal();
      toast(`已导入 ${article.wordCount} 词`);
      go(`#/article/${article.id}`);
    } catch (e) {
      toast(e.message || '解析失败');
      btn.disabled = false;
      btn.textContent = '导入';
    }
    return;
  }

  if (state.importMode === 'text') {
    const text = $('#impText').value.trim();
    if (!text) return toast('先粘贴点内容');
    let title = $('#impTitle').value.trim();
    if (!title) title = text.split(/[.!?\n]/)[0].slice(0, 60) || '未命名文章';
    const article = makeArticle({ title, text, site: '粘贴' });
    await saveArticle(article);
    closeModal();
    toast('已导入');
    go(`#/article/${article.id}`);
    return;
  }

  const url = $('#impUrl').value.trim();
  if (!url) return toast('先填网址');
  const btn = $('#impGo');
  btn.disabled = true;
  btn.textContent = '抓取中…';
  try {
    const resp = await fetch('/api/fetch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || '抓取失败');
    const article = makeArticle({ title: data.title, text: data.text, site: data.site, url });
    await saveArticle(article);
    closeModal();
    toast(`已导入 ${article.wordCount} 词`);
    go(`#/article/${article.id}`);
  } catch (e) {
    toast(e.message || '抓取失败');
    btn.disabled = false;
    btn.textContent = '导入';
  }
}

function makeArticle({ title, text, site, url }) {
  const lineMode = detectLineMode(text);
  const paragraphs = splitParagraphs(text, lineMode);
  return {
    id: uid(),
    title: title || '未命名文章',
    text,
    lineMode,
    paragraphs,
    site: site || '',
    url: url || '',
    wordCount: countWords(text),
    progress: 0,
    createdAt: Date.now(),
  };
}

async function saveArticle(article) {
  await dbPut('articles', article);
  state.articles = [article, ...state.articles];
}

/* ---------------- 备份 ---------------- */

async function exportBackup() {
  const payload = {
    app: 'jingchuan-reading',
    version: 1,
    exportedAt: new Date().toISOString(),
    articles: state.articles,
    words: state.words,
    settings: { ...state.settings, apiKey: '' },
  };
  const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `jingchuan-reading-${dayKey(Date.now())}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  toast('已导出（不含 API Key）');
}

async function importBackup(file) {
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    if (!data || data.app !== 'jingchuan-reading') throw new Error('这不是本 App 的备份');
    const existingA = new Set(state.articles.map((a) => a.id));
    const existingW = new Set(state.words.map((w) => w.id));
    let na = 0; let nw = 0;
    for (const a of data.articles || []) {
      if (existingA.has(a.id)) continue;
      await dbPut('articles', a);
      state.articles.push(a);
      na += 1;
    }
    for (const w of data.words || []) {
      if (existingW.has(w.id)) continue;
      await dbPut('words', w);
      state.words.push(w);
      nw += 1;
    }
    state.articles.sort((a, b) => b.createdAt - a.createdAt);
    rebuildIndex();
    refreshBadge();
    toast(`导入 ${na} 篇、${nw} 个词`);
    route();
  } catch (e) {
    toast(e.message || '导入失败');
  }
}

/* ---------------- 阅读练习 ---------------- */

function quizBar(a) {
  const n = a.quiz?.questions?.length || 0;
  if (n) {
    return `<div class="reader-actions">
      <button class="pill accent" data-act="jump-quiz">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3 8-8"/><path d="M20 12v7a1 1 0 01-1 1H5a1 1 0 01-1-1V5a1 1 0 011-1h9"/></svg>
        练习 · ${n} 题
      </button>
      <button class="pill" data-act="extract-quiz" data-id="${esc(a.id)}">重新识别</button>
    </div>`;
  }
  return `<div class="reader-actions">
    <button class="pill accent" data-act="extract-quiz" data-id="${esc(a.id)}" ${hasKey() ? '' : 'disabled'}>
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.2 5.4L20 10l-5.8 1.6L12 17l-2.2-5.4L4 10l5.8-1.6z"/></svg>
      识别题目
    </button>
    <span class="reader-actions-hint">${hasKey() ? '材料里带题时点这里' : '需要 API Key'}</span>
  </div>`;
}

function quizSection(a) {
  const picks = state.picks[a.id] || {};
  if (!a.quiz || !a.quiz.questions?.length) return '';

  const qs = a.quiz.questions;
  const answered = Object.keys(picks).length;
  if (!state.quizStart[a.id]) state.quizStart[a.id] = Date.now();
  const isCloze = a.quiz.kind === 'cloze';

  if (isCloze) {
    return `<div class="quiz-divider"><span class="tag">完形填空 · ${qs.length} 空</span><span class="line"></span></div>
      <div class="card cloze-card">
        ${qs.map((q, i) => `<div class="cloze-row ${picks[i] !== undefined ? 'picked' : ''}" data-q="${i}">
          <span class="cloze-no">${esc(String(q.no ?? i + 1))}</span>
          <div class="cloze-opts">
            ${q.options.map((o, oi) => `<button class="cloze-opt ${picks[i] === oi ? 'on' : ''}" data-act="pick" data-q="${i}" data-o="${oi}">
              <b>${'ABCD'[oi]}</b><span>${esc(o)}</span>
            </button>`).join('')}
          </div>
        </div>`).join('')}
      </div>
      <div class="card submit-block">
        <div class="submit-head">
          <span class="submit-count" id="submitCount">已答 ${answered} / ${qs.length}</span>
          <span class="submit-time">AI 参考答案</span>
        </div>
        <div class="track"><i id="submitTrack" style="width:${Math.round((answered / qs.length) * 100)}%"></i></div>
        <button class="btn primary block" style="margin-top:14px" data-act="submit-quiz" data-id="${esc(a.id)}">交卷，看结果</button>
        <div class="submit-hint" id="submitHint">${answered < qs.length ? `还有 ${qs.length - answered} 空没填` : '都填完了'}</div>
      </div>`;
  }

  return `<div class="quiz-divider"><span class="tag">练习 · ${qs.length} 题</span><span class="line"></span></div>
    ${qs.map((q, i) => questionCard(q, i, picks[i])).join('')}
    <div class="card submit-block">
      <div class="submit-head">
        <span class="submit-count" id="submitCount">已答 ${answered} / ${qs.length}</span>
        <span class="submit-time">AI 参考答案</span>
      </div>
      <div class="track"><i id="submitTrack" style="width:${Math.round((answered / qs.length) * 100)}%"></i></div>
      <button class="btn primary block" style="margin-top:14px" data-act="submit-quiz" data-id="${esc(a.id)}">交卷，看结果</button>
      <div class="submit-hint" id="submitHint">${answered < qs.length ? `还有 ${qs.length - answered} 题没答` : '都答完了'}</div>
    </div>`;
}

function questionCard(q, i, picked) {
  return `<div class="card q-card" data-q="${i}">
    <div class="q-head"><span class="q-no">${String(i + 1).padStart(2, '0')}</span><span class="q-type">${esc(q.type)}</span></div>
    <div class="q-stem">${esc(q.stem)}</div>
    ${q.options.map((o, oi) => `<div class="opt ${picked === oi ? 'on' : ''}" data-act="pick" data-q="${i}" data-o="${oi}">
      <span class="k">${'ABCD'[oi] || oi + 1}</span><span>${esc(o)}</span>
    </div>`).join('')}
  </div>`;
}

function pickOption(el) {
  const a = state.currentArticle;
  if (!a || !a.quiz) return;
  const q = Number(el.dataset.q);
  const o = Number(el.dataset.o);
  const picks = (state.picks[a.id] = state.picks[a.id] || {});
  picks[q] = o;

  const card = el.closest('.q-card') || el.closest('.cloze-row');
  if (card) {
    card.querySelectorAll('.opt, .cloze-opt').forEach((opt) => opt.classList.toggle('on', Number(opt.dataset.o) === o));
    if (card.classList.contains('cloze-row')) card.classList.add('picked');
  }
  refreshSubmitBar(a);
}

function refreshSubmitBar(a) {
  const picks = state.picks[a.id] || {};
  const total = a.quiz.questions.length;
  const answered = Object.keys(picks).length;
  const c = $('#submitCount');
  const t = $('#submitTrack');
  const h = $('#submitHint');
  if (c) c.textContent = `已答 ${answered} / ${total}`;
  if (t) t.style.width = `${Math.round((answered / total) * 100)}%`;
  if (h) h.textContent = answered < total ? `还有 ${total - answered} 题没答` : '都答完了';
}

async function extractQuizFlow(id) {
  const a = state.articles.find((x) => x.id === id);
  if (!a) return;
  // 1) 先试本地解析（完形填空格式固定，不需要 AI）
  const local = parseCloze(a.text);
  if (local) {
    closeSheet();
    closeModal();
    a.quiz = { questions: local.questions, kind: 'cloze', answersKnown: false, createdAt: Date.now() };
    a.text = local.passage;
    a.lineMode = detectLineMode(local.passage);
    a.paragraphs = splitParagraphs(local.passage, a.lineMode);
    a.wordCount = countWords(local.passage);
    state.picks[id] = {};
    state.quizStart[id] = Date.now();
    await dbPut('articles', a);
    toast(`拆出 ${local.questions.length} 个空（无标准答案）`);
    renderArticle(id);
    setTimeout(() => {
      const el = $('.quiz-divider');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 150);
    return;
  }

  if (!hasKey()) return toast('这篇不是标准完形填空，AI 拆题需要 API Key');

  toast('AI 正在拆题，十几秒…');
  try {
    const res = await extractQuiz(a.text);
    if (!res.hasQuiz) return toast('这段材料里没找到选择题');
    a.quiz = { questions: res.questions, kind: res.kind || 'reading', answersKnown: true, createdAt: Date.now() };
    if (res.passage && res.passage.length > Math.max(200, a.text.length * 0.2)) {
      a.text = res.passage;
      a.paragraphs = splitParagraphs(res.passage);
      a.wordCount = countWords(res.passage);
    }
    state.picks[id] = {};
    state.quizStart[id] = Date.now();
    await dbPut('articles', a);
    toast(`拆出 ${res.questions.length} 道题`);
    renderArticle(id);
    setTimeout(() => {
      const el = $('.quiz-divider');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 120);
  } catch (e) {
    toast(e.message || '拆题失败');
  }
}

function openEditArticle(id) {
  const a = state.articles.find((x) => x.id === id);
  if (!a) return;
  closeSheet();
  openModal('编辑正文', `
    <div class="field"><label>标题</label><input id="editTitle" value="${esc(a.title)}" /></div>
    <div class="field">
      <label>正文</label>
      <textarea id="editText" rows="12" style="font-family:Georgia,serif;font-size:15px;line-height:1.7">${esc(a.text)}</textarea>
      <label style="display:flex;align-items:center;gap:8px;margin-top:10px;font-size:13.5px;color:var(--tx2)">
        <input type="checkbox" id="editLineMode" ${a.lineMode ? 'checked' : ''} style="width:16px;height:16px" />
        每行一段（适合单词表、笔记）
      </label>
      <div class="hint">不打勾时，段落之间空一行；打勾时每个换行都算新段落。</div>
    </div>
    <div class="sheet-actions">
      <button class="btn" data-close>取消</button>
      <button class="btn primary" data-act="save-edit-article" data-id="${esc(a.id)}">保存</button>
    </div>`);
}

async function saveEditedArticle(id) {
  const a = state.articles.find((x) => x.id === id);
  if (!a) return;
  const title = ($('#editTitle')?.value || '').trim();
  const text = ($('#editText')?.value || '').replace(/\r/g, '').trim();
  if (!text) return toast('正文不能为空');
  a.title = title || a.title;
  a.text = text;
  const box = $('#editLineMode');
  a.lineMode = box ? box.checked : detectLineMode(text);
  a.paragraphs = splitParagraphs(text, a.lineMode);
  a.wordCount = countWords(text);
  a.quiz = null;
  a.attempt = null;
  delete state.picks[id];
  await dbPut('articles', a);
  closeModal();
  toast('已保存');
  renderArticle(id);
  route();
}

async function tidyArticleFlow(id) {
  const a = state.articles.find((x) => x.id === id);
  if (!a) return;
  if (!hasKey()) return toast('AI 整理需要 API Key');
  closeSheet();
  closeModal();
  toast('AI 正在整理正文，十几秒…');
  try {
    const cleaned = await tidyArticle(a.text);
    if (cleaned.length < 40) return toast('整理结果太短，已放弃');
    a.text = cleaned;
    a.lineMode = detectLineMode(cleaned);
    a.paragraphs = splitParagraphs(cleaned, a.lineMode);
    a.wordCount = countWords(cleaned);
    await dbPut('articles', a);
    toast('已整理');
    if (location.hash.startsWith('#/article/')) renderArticle(id);
    else route();
  } catch (e) {
    toast(e.message || '整理失败');
  }
}

async function generateQuizFlow(id) {
  const a = state.articles.find((x) => x.id === id);
  if (!a) return;
  if (!hasKey()) return toast('智能出题需要 API Key');
  if (a.quiz?.questions?.length) {
    const ok = window.confirm('这篇已经有一套题了，重新生成会覆盖它，继续？');
    if (!ok) return;
  }
  closeSheet();
  toast('AI 正在出题，十几秒…');
  try {
    const res = await generateQuiz(a.text);
    if (!res.hasQuiz) return toast('没生成出题目，再试一次');
    a.quiz = { questions: res.questions, createdAt: Date.now(), generated: true };
    a.attempt = null;
    a.analysis = null;
    state.picks[id] = {};
    state.quizStart[id] = Date.now();
    await dbPut('articles', a);
    toast(`出了 ${res.questions.length} 道题`);
    renderArticle(id);
    setTimeout(() => {
      const el = $('.quiz-divider');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 150);
  } catch (e) {
    toast(e.message || '出题失败');
  }
}

async function submitQuiz(id) {
  const a = state.articles.find((x) => x.id === id);
  if (!a?.quiz) return;
  const picks = state.picks[id] || {};
  const qs = a.quiz.questions;
  const answers = qs.map((_, i) => (picks[i] ?? null));
  const known = a.quiz.answersKnown !== false;
  const score = known ? qs.reduce((n, q, i) => n + (answers[i] === q.answer ? 1 : 0), 0) : 0;
  const started = state.quizStart[id] || Date.now();
  a.attempt = {
    answers,
    score,
    total: qs.length,
    selfCheck: !known,
    at: Date.now(),
    seconds: Math.max(1, Math.round((Date.now() - started) / 1000)),
  };
  a.analysis = null;
  await dbPut('articles', a);
  go(`#/result/${id}`);
}

function renderResult(id) {
  const a = state.articles.find((x) => x.id === id);
  if (!a || !a.attempt || !a.quiz) return go('#/read');
  setTop('练习结果');
  setTab('read');
  $('#backBtn').classList.remove('hidden');

  const { score, total, seconds } = a.attempt;
  const selfCheck = a.attempt.selfCheck === true;
  const pct = Math.round((score / total) * 100);
  const an = a.analysis;

  const analysisHtml = a.analysisLoading
    ? `<div class="card ai-card"><div class="ai-h">AI 阅卷分析</div><div class="loading"><span class="spin"></span>正在看你哪几题错了…</div></div>`
    : an
      ? `<div class="card ai-card">
          <div class="ai-h">AI 阅卷分析</div>
          ${an.overall ? `<div class="ai-p">${esc(an.overall)}</div>` : ''}
          ${(an.issues || []).map((t) => `<div class="ai-item"><b>错因</b><span>${esc(t)}</span></div>`).join('')}
          ${an.weakness ? `<div class="ai-item"><b>薄弱点</b><span>${esc(an.weakness)}</span></div>` : ''}
          ${(an.actions || []).map((t) => `<div class="ai-item"><b>建议</b><span>${esc(t)}</span></div>`).join('')}
          ${(an.vocab || []).length ? `<div class="ai-item"><b>值得记</b><span>${an.vocab.map((v) => esc(v)).join(' · ')}</span></div>` : ''}
        </div>`
      : `<div class="card ai-card">
          <div class="ai-h">AI 阅卷分析</div>
          <div class="ai-p">${a.analysisError ? esc(a.analysisError) : '让 AI 看看你这套卷子：错在哪、为什么错、下一步怎么练。'}</div>
          <button class="btn primary block" data-act="quiz-reanalyze" data-id="${esc(a.id)}" ${hasKey() ? '' : 'disabled'}>让 AI 分析</button>
          ${hasKey() ? '' : '<div class="submit-hint">需要先在设置里填 API Key</div>'}
        </div>`;

  const review = a.quiz.questions.map((q, i) => {
    const mine = a.attempt.answers[i];
    const ok = q.answer >= 0 && mine === q.answer;
    const mineText = mine == null ? '未作答' : `${'ABCD'[mine]}. ${q.options[mine] || ''}`;
    return `<div class="card rev-card">
      <div class="rev-head">
        <span class="rev-mark ${ok ? 'ok' : 'no'}">${ok ? '✓' : '×'}</span>
        <span class="rev-title">${a.quiz.kind === 'cloze' ? `第 ${esc(String(q.no ?? i + 1))} 空` : `${String(i + 1).padStart(2, '0')} · ${esc(q.type)}`} · 你选 ${mine == null ? '—' : 'ABCD'[mine]}</span>
      </div>
      <div class="rev-exp">
        ${q.stem && a.quiz.kind !== 'cloze' ? `<div style="margin-bottom:6px">${esc(q.stem)}</div>` : ''}
        ${ok ? '' : `<div style="margin-bottom:6px">正确：<b>${'ABCD'[q.answer]}. ${esc(q.options[q.answer] || '')}</b></div>`}
        ${ok ? '' : `<div style="margin-bottom:6px">你选：${esc(mineText)}</div>`}
        ${q.explanation ? `<div>${esc(q.explanation)}</div>` : ''}
      </div>
    </div>`;
  }).join('');

  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;

  $('#view').innerHTML = `
    <div class="card score-card">
      ${selfCheck
        ? `<div class="ring" style="background:rgba(42,107,176,0.12)"><i>${total}</i></div>`
        : `<div class="ring" style="background:conic-gradient(var(--acc) 0 ${pct}%, rgba(42,107,176,0.13) ${pct}% 100%)"><i>${score}/${total}</i></div>`}
      <div class="score-meta">
        <div class="big">${selfCheck ? '已答完，对照原文核对' : pct >= 80 ? '读得不错' : pct >= 60 ? '还过得去' : '这篇有点吃力'}</div>
        <div class="small">用时 ${mins ? `${mins} 分 ` : ''}${secs} 秒${selfCheck ? ' · 这套没有标准答案' : ` · 正确率 ${pct}%`}<br/>${esc(a.title)}</div>
      </div>
    </div>
    <div class="label">AI 分析</div>
    ${analysisHtml}
    <div class="label">逐题回顾</div>
    ${review}
    <div style="display:flex;gap:9px;margin-top:16px">
      <button class="btn" style="flex:1" data-act="quiz-retry" data-id="${esc(a.id)}">再做一遍</button>
      <button class="btn primary" style="flex:1" onclick="location.hash='#/article/${esc(a.id)}'">回到文章</button>
    </div>`;

  if (!an && !a.analysisLoading && hasKey()) {
    quizAnalyze(a.id, false);
  }
}

async function quizAnalyze(id, force) {
  const a = state.articles.find((x) => x.id === id);
  if (!a?.quiz || !a.attempt) return;
  if (!hasKey()) return toast('AI 分析需要 API Key');
  if (a.analysisLoading) return;
  a.analysisLoading = true;
  a.analysisError = '';
  renderResult(id);
  try {
    const res = await analyzeQuiz({ passage: a.text, questions: a.quiz.questions, answers: a.attempt.answers });
    a.analysis = res;
    await dbPut('articles', a);
  } catch (e) {
    a.analysisError = e.message || 'AI 分析失败';
  }
  a.analysisLoading = false;
  renderResult(id);
}

async function quizRetry(id) {
  const a = state.articles.find((x) => x.id === id);
  if (!a) return;
  a.attempt = null;
  a.analysis = null;
  a.analysisError = '';
  await dbPut('articles', a);
  state.picks[id] = {};
  state.quizStart[id] = Date.now();
  go(`#/article/${id}`);
}

/* ---------------- 词库搜索查词 ---------------- */

async function lookupFromSearch() {
  const el = $('#vocabSearch');
  const raw = (el?.value || '').trim();
  if (!raw) return toast('先输入一个单词');
  const word = raw.toLowerCase().replace(/[^a-z' -]/g, '').trim();
  if (!word) return toast('只支持英文单词');

  const saved = state.index.get(word);
  if (saved) return openWordDetail(word);

  if (!/^[a-z' -]+$/.test(word) || word.length > 40) return toast('输入一个英文单词试试');

  state.currentSentence = '';
  const data = {
    word, phonetic: '', pos: '', meaning: '', dict_meaning: '',
    meaning_en: '', examples: [], culture: '', note: '', definitions: [], loading: true,
  };
  openSheet(wordSkeleton(word, ''));
  fillWordSheet(data, word, '');

  const render = () => fillWordSheet(data, word, '');

  dictZh(word).then((d) => {
    if (d.phonetic && !data.phonetic) data.phonetic = d.phonetic;
    if (d.meaning) data.meaning = d.meaning;
    if (d.examples?.length) data.examples = d.examples;
    data.loading = false;
    render();
  }).catch(() => { data.loading = false; render(); });

  freeDict(word).then((b) => {
    if (b.phonetic && !data.phonetic) data.phonetic = b.phonetic;
    if (b.definitions?.length) data.definitions = b.definitions;
    if (b.examples?.length && !data.examples.length) data.examples = b.examples;
    render();
  }).catch(() => {});

  if (hasKey()) {
    lookupWord(word, '').then((a) => {
      if (a.phonetic && !data.phonetic) data.phonetic = a.phonetic;
      if (a.pos) data.pos = a.pos;
      if (a.meaning) { data.meaning = a.meaning; }
      if (a.meaning_en) data.meaning_en = a.meaning_en;
      if (a.examples?.length) data.examples = a.examples;
      data.culture = a.culture || '';
      data.note = a.note || '';
      data.loading = false;
      render();
    }).catch((e) => { data.aiError = e.code === 'NO_KEY' ? '' : (e.message || ''); data.loading = false; render(); });
  } else {
    data.loading = false;
  }
}

/* ---------------- 划词翻译 ---------------- */

let selText = '';

function currentSelectionText() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return '';
  const node = sel.anchorNode;
  if (!node) return '';
  const el = node.nodeType === 3 ? node.parentNode : node;
  if (!$('#view').contains(el)) return '';
  return sel.toString().replace(/\s+/g, ' ').trim();
}

function refreshSelBar() {
  const text = currentSelectionText();
  const bar = $('#selBar');
  if (!bar) return;
  if (!text || text.length < 2 || text.length > 400) {
    bar.classList.add('hidden');
    selText = '';
    return;
  }
  selText = text;
  $('#selText').textContent = text.length > 26 ? `${text.slice(0, 26)}…` : text;
  bar.classList.remove('hidden');
}

function clearSelection() {
  const sel = window.getSelection();
  if (sel) sel.removeAllRanges();
  $('#selBar').classList.add('hidden');
  selText = '';
}

async function translatePhrase(text) {
  if (!text) return;
  openSheet(`<div class="def"><div class="lb">原文</div><div class="tx">${esc(text)}</div></div>
    <div class="loading"><span class="spin"></span>翻译中…</div>`);
  let zh = '';
  try {
    const arr = await translateTexts([text]);
    zh = arr[0] || '';
  } catch {
    zh = '';
  }
  state.lastPhrase = { text, zh };
  openSheet(`
    <div class="word-head">
      <span class="hw" style="font-size:24px">${esc(text.length > 24 ? `${text.slice(0, 24)}…` : text)}</span>
      ${canSpeak() ? `<button class="say" data-act="say" data-say="${esc(text)}">🔊 朗读</button>` : ''}
    </div>
    <div class="ctx">${esc(text)}</div>
    <div class="def">
      <div class="lb">译文</div>
      <div class="tx">${zh ? esc(zh) : `<span class="tr-fail">${esc(state.transError || '没翻出来')}</span>`}</div>
    </div>
    <div class="sheet-actions">
      ${zh ? `<button class="btn primary" data-act="sel-save" data-text="${esc(text)}">整条存入</button>` : ''}
      <button class="btn" data-act="sel-split" data-text="${esc(text)}">拆词入库</button>
      <button class="btn" data-act="analyze-sent" data-text="${esc(text)}">拆解这句</button>
    </div>
    <div class="submit-hint">「整条存入」把这段当成一个短语；「拆词入库」把里面的单词逐个加进词库。</div>`);
}

function extractWords(text) {
  const seen = new Set();
  const out = [];
  for (const m of String(text).matchAll(/[A-Za-z][A-Za-z'-]{1,}/g)) {
    const w = m[0].toLowerCase().replace(/^['-]+|['-]+$/g, '');
    if (w.length < 2 || STOP.has(w)) continue;
    if (seen.has(w)) continue;
    seen.add(w);
    out.push(w);
  }
  return out;
}

async function splitWordsToVocab(text) {
  const all = extractWords(text);
  const fresh = all.filter((w) => !state.index.get(w));
  if (!fresh.length) return toast(all.length ? '这些词都已经在词库里了' : '这段里没有可收的单词');
  const list = fresh.slice(0, 24);
  const skipped = fresh.length - list.length;
  closeSheet();
  toast(`正在加入 ${list.length} 个词…`);

  let added = 0;
  let cursor = 0;
  const article = state.currentArticle;
  const ctx = String(text).slice(0, 240);

  async function worker() {
    while (cursor < list.length) {
      const w = list[cursor++];
      if (state.index.get(w)) continue;
      let phonetic = '';
      let pos = '';
      let meaning = '';
      let examples = [];
      let meaningEn = '';
      try {
        const d = await dictZh(w);
        phonetic = d.phonetic || '';
        meaning = d.meaning || '';
        examples = d.examples || [];
      } catch {}
      if (!meaning && hasKey()) {
        try {
          const ai = await lookupWord(w, '');
          meaning = ai.meaning || '';
          meaningEn = ai.meaning_en || '';
          pos = ai.pos || '';
          phonetic = phonetic || ai.phonetic || '';
          if (ai.examples?.length) examples = ai.examples;
        } catch {}
      }
      const rec = {
        id: w,
        display: w,
        phonetic,
        pos,
        meaning,
        meaning_en: meaningEn,
        examples,
        culture: '',
        note: '',
        context: ctx,
        articleId: article?.id || '',
        articleTitle: article?.title || '',
        status: 'new',
        createdAt: Date.now(),
        srs: newSrs(),
        history: [],
      };
      try {
        await dbPut('words', rec);
        state.words.push(rec);
        state.index.set(w, rec);
        added += 1;
      } catch {}
    }
  }

  await Promise.all([worker(), worker(), worker()]);
  rebuildIndex();
  refreshBadge();
  clearSelection();
  toast(`已加入 ${added} 个词${skipped ? `，另有 ${skipped} 个未处理` : ''}`);
}

async function savePhrase(text, zh) {
  const key = text.toLowerCase().replace(/[^a-z0-9' -]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!key) return toast('这段存不了');
  if (state.index.get(key)) return toast('已经存过了');
  const rec = {
    id: key,
    display: text.length > 60 ? `${text.slice(0, 60)}…` : text,
    phonetic: '',
    pos: '短语',
    meaning: zh || '',
    meaning_en: '',
    examples: [],
    culture: '',
    note: '',
    context: state.currentSentence || '',
    articleId: state.currentArticle?.id || '',
    articleTitle: state.currentArticle?.title || '',
    status: 'new',
    createdAt: Date.now(),
    srs: newSrs(),
    history: [],
  };
  await dbPut('words', rec);
  state.words = state.words.filter((w) => w.id !== key).concat(rec);
  rebuildIndex();
  refreshBadge();
  toast('已存入词汇库');
  clearSelection();
  closeSheet();
}

/* ---------------- 滑动删除 ---------------- */

let swipe = null;
let suppressClick = false;
let lpTimer = null;
let lpFired = false;

function velocityOf(samples) {
  if (samples.length < 2) return 0;
  const first = samples[0];
  const last = samples[samples.length - 1];
  const dt = last.t - first.t;
  if (dt <= 0) return 0;
  return (last.x - first.x) / dt; // px/ms，负数是向左
}

function swipeStart(e) {
  const row = e.target.closest('.swipe');
  if (!row || e.target.closest('button')) return;
  const card = row.querySelector('.article-card');
  if (!card) return;
  swipe = {
    row,
    card,
    bg: row.querySelector('.swipe-bg'),
    startX: e.clientX,
    startY: e.clientY,
    samples: [{ t: performance.now(), x: e.clientX }],
    active: false,
    dx: 0,
    v: 0,
    w: row.clientWidth || 320,
  };
}

function swipeMove(e) {
  const s = swipe;
  if (!s) return;
  const dx = e.clientX - s.startX;
  const dy = e.clientY - s.startY;

  if (!s.active) {
    if (Math.abs(dx) < 8) return;
    if (Math.abs(dy) > Math.abs(dx)) { swipe = null; return; }
    s.active = true;
    s.row.classList.add('dragging');
  }

  const now = performance.now();
  s.samples.push({ t: now, x: e.clientX });
  if (s.samples.length > 6) s.samples.shift();
  s.v = velocityOf(s.samples);

  // 只允许向左，超过 42% 宽度后加阻尼
  let d = Math.min(0, dx);
  const limit = s.w * 0.38;
  if (d < -limit) d = -limit + (d + limit) * 0.34;
  s.dx = d;

  const blur = Math.min(7, Math.abs(s.v) * 1.7);
  const t = Math.min(1, Math.abs(d) / (s.w * 0.4));
  s.card.style.transform = `translateX(${d}px) scale(${(1 - 0.025 * t).toFixed(3)})`;
  s.card.style.filter = blur > 0.15 ? `blur(${blur.toFixed(2)}px)` : 'none';
  // 毛玻璃随速度加深：卡片背后的景物也被模糊，越糊越"磨砂"
  const frost = 12 + blur * 4.5;
  s.card.style.backdropFilter = `blur(${frost.toFixed(1)}px) saturate(1.55)`;
  s.card.style.webkitBackdropFilter = `blur(${frost.toFixed(1)}px) saturate(1.55)`;
  s.card.style.opacity = String((1 - 0.35 * t).toFixed(3));
  if (s.bg) s.bg.style.opacity = String(Math.min(1, Math.abs(d) / 70));
}

function swipeEnd() {
  const s = swipe;
  swipe = null;
  if (!s || !s.active) return;

  suppressClick = true;
  setTimeout(() => { suppressClick = false; }, 60);

  const v = s.v;
  const pass = s.dx < -s.w * 0.28 || v < -0.55;

  if (!pass) {
    // 回弹：带一点点过冲，速度越快回得越快
    const dur = Math.max(220, 420 - Math.abs(v) * 120);
    s.card.animate(
      [
        { transform: `translateX(${s.dx}px) scale(${(1 - 0.025 * Math.min(1, Math.abs(s.dx) / (s.w * 0.4))).toFixed(3)})`, filter: `blur(${Math.min(7, Math.abs(v) * 1.7)}px)`, opacity: s.card.style.opacity || 1 },
        { transform: 'translateX(0px) scale(1)', filter: 'blur(0px)', opacity: 1 },
      ],
      { duration: dur, easing: 'cubic-bezier(0.22, 1.18, 0.36, 1)', fill: 'forwards' },
    ).onfinish = () => {
      s.card.style.transform = '';
      s.card.style.filter = '';
      s.card.style.opacity = '';
      s.card.style.backdropFilter = '';
      s.card.style.webkitBackdropFilter = '';
      s.row.classList.remove('dragging');
      if (s.bg) s.bg.style.opacity = '0';
    };
    return;
  }

  flingOut(s);
}

function flingOut(s) {
  const speed = Math.abs(s.v);
  // 变速：甩得越快，动画越短
  const dur = Math.max(160, 320 - speed * 110);
  const startBlur = Math.min(7, speed * 1.7);

  s.card.animate(
    [
      { transform: `translateX(${s.dx}px)`, filter: `blur(${startBlur}px)`, opacity: s.card.style.opacity || 1 },
      { transform: 'translateX(-118%) scale(0.96)', filter: 'blur(12px)', opacity: 0 },
    ],
    { duration: dur, easing: 'cubic-bezier(0.3, 0, 0.9, 0.35)', fill: 'forwards' },
  );

  const h = s.row.offsetHeight;
  setTimeout(() => {
    s.row.style.overflow = 'hidden';
    s.row.animate(
      [
        { height: `${h}px`, marginBottom: '12px' },
        { height: '0px', marginBottom: '0px' },
      ],
      { duration: 200, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', fill: 'forwards' },
    ).onfinish = () => {
      const id = s.row.dataset.id;
      s.row.remove();
      removeArticle(id);
    };
  }, Math.max(0, dur - 70));
}

async function removeArticle(id, { silent = false } = {}) {
  const idx = state.articles.findIndex((a) => a.id === id);
  if (idx < 0) return null;
  const [article] = state.articles.splice(idx, 1);
  tombstone(id);
  try {
    await dbDel('articles', id);
  } catch {
    state.articles.splice(idx, 0, article);
    return null;
  }
  if (!silent) {
    toast('已删除', {
      action: {
        label: '撤销',
        run: async () => {
          delete state.tombstones[id];
          metaSet('tombstones', state.tombstones).catch(() => {});
          state.articles.splice(idx, 0, article);
          state.articles.sort((a, b) => b.createdAt - a.createdAt);
          await dbPut('articles', article);
          if (location.hash.startsWith('#/read') || !location.hash) renderRead();
        },
      },
    });
  }
  return article;
}

/* ---------------- 购物车：右滑加购 ---------------- */

const CART_KEY = 'cart';

async function loadCart() {
  const saved = await metaGet(CART_KEY, []);
  state.cart = Array.isArray(saved) ? saved : [];
}

async function persistCart() {
  await metaSet(CART_KEY, state.cart);
}

let cartSwipe = null;

function cartSwipeStart(e) {
  const row = e.target.closest('.wswipe');
  if (!row || e.target.closest('button')) return;
  cartSwipe = {
    row,
    inner: row.querySelector('.word-row'),
    bg: row.querySelector('.wswipe-bg'),
    startX: e.clientX,
    startY: e.clientY,
    dx: 0,
    v: 0,
    samples: [{ t: performance.now(), x: e.clientX }],
    active: false,
    decided: false,
    w: row.clientWidth || 320,
  };
}

function cartSwipeMove(e) {
  const s = cartSwipe;
  if (!s) return;
  const dx = e.clientX - s.startX;
  const dy = e.clientY - s.startY;

  // 方向判定：先松一点（5px），再按主次方向锁定
  if (!s.decided) {
    if (Math.abs(dx) < 5 && Math.abs(dy) < 5) return;
    if (Math.abs(dx) > Math.abs(dy) * 1.1) {
      s.decided = true;
      s.active = true;
      s.inner.style.transition = 'none';
    } else if (Math.abs(dy) > Math.abs(dx) * 1.2) {
      cartSwipe = null;   // 判定为竖滑，交给页面滚动
      return;
    } else {
      return;             // 方向还不明，再等等
    }
  }

  const now = performance.now();
  s.samples.push({ t: now, x: e.clientX });
  if (s.samples.length > 6) s.samples.shift();
  s.v = velocityOf(s.samples);

  let d = Math.max(0, dx);
  const limit = s.w * 0.55;
  if (d > limit) d = limit + (d - limit) * 0.28;
  s.dx = d;

  const blur = Math.min(3, Math.abs(s.v) * 0.9);
  s.inner.style.transform = `translateX(${d}px)`;
  s.inner.style.filter = blur > 0.2 ? `blur(${blur.toFixed(2)}px)` : 'none';
  if (s.bg) s.bg.style.opacity = String(Math.min(1, d / 46));
}

function cartSwipeEnd() {
  const s = cartSwipe;
  cartSwipe = null;
  if (!s) return;
  if (!s.active) return;

  suppressClick = true;
  setTimeout(() => { suppressClick = false; }, 60);

  const pass = s.dx > Math.min(72, s.w * 0.17) || s.v > 0.32;
  if (!pass) {
    s.inner.animate(
      [
        { transform: `translateX(${s.dx}px)`, filter: `blur(${Math.min(3, Math.abs(s.v) * 0.9)}px)` },
        { transform: 'translateX(0)', filter: 'blur(0)' },
      ],
      { duration: 320, easing: 'cubic-bezier(0.22, 1.18, 0.36, 1)', fill: 'forwards' },
    ).onfinish = () => {
      s.inner.style.transform = '';
      s.inner.style.filter = '';
      if (s.bg) s.bg.style.opacity = '0';
    };
    return;
  }

  addBySwipe(s, s.row.dataset.w);
}

async function addBySwipe(s, word) {
  const key = String(word).toLowerCase();
  const row = s.row;
  const inner = s.inner;

  // 行复位：带回弹地滑回去
  inner.style.transform = '';
  inner.style.filter = '';
  if (s.bg) s.bg.style.opacity = '0';
  inner.animate(
    [{ transform: `translateX(${s.dx}px)` }, { transform: 'translateX(0)' }],
    { duration: 300, easing: 'cubic-bezier(0.22, 1.2, 0.36, 1)' },
  );

  if (state.cart.includes(key)) {
    toast('已经在购物车里了');
    return;
  }

  state.cart.push(key);
  await persistCart();
  refreshCartBtn(false);
  row.classList.add('incart');

  // 购物车按钮：弹一下 + 一圈扩散
  const btn = $('#cartBtn');
  if (btn) {
    btn.animate(
      [{ transform: 'scale(1)' }, { transform: 'scale(1.22)' }, { transform: 'scale(1)' }],
      { duration: 420, easing: 'cubic-bezier(0.34, 1.5, 0.5, 1)' },
    );
    const ring = document.createElement('span');
    ring.className = 'cart-ring';
    btn.appendChild(ring);
    setTimeout(() => ring.remove(), 620);
  }
}

function refreshCartBtn(pop = false) {
  const pill = $('#cartPill');
  if (pill) {
    pill.classList.toggle('hidden', state.cart.length === 0);
    pill.textContent = `购物车 · ${state.cart.length}`;
  }
  const btn = $('#cartBtn');
  if (!btn) { return; }
  const n = state.cart.length;
  btn.classList.toggle('hidden', n === 0);
  const badge = btn.querySelector('.cart-count');
  if (badge) badge.textContent = String(n);
  if (pop && n) {
    btn.classList.add('pop');
    setTimeout(() => btn.classList.remove('pop'), 640);
  }
}

function openCart() {
  const items = state.cart;
  openSheet(`
    <div class="sheet-title">购物车 · ${items.length}</div>
    ${items.length
      ? `<div class="cart-list">
          ${items.map((w) => `<div class="cart-item">
            <span>${esc(w)}</span>
            <button data-act="cart-remove" data-w="${esc(w)}">×</button>
          </div>`).join('')}
         </div>`
      : '<div class="quiz-empty-s">右滑词库里的单词，就能加进来。</div>'}
    <div class="sheet-actions">
      <button class="btn" data-act="cart-clear">清空</button>
      <button class="btn primary" data-act="cart-checkout" ${items.length >= 2 ? '' : 'disabled'}>结算 · 用它出题</button>
    </div>
    ${items.length >= 2 ? '' : '<div class="submit-hint">至少选 2 个词</div>'}`);
}

async function removeFromCart(w) {
  state.cart = state.cart.filter((x) => x !== w);
  await persistCart();
  const row = $(`.wswipe[data-w="${CSS.escape(w)}"]`);
  if (row) row.classList.remove('incart');
  refreshCartBtn();
  openCart();
}

async function clearCart() {
  state.cart = [];
  await persistCart();
  $$('.wswipe').forEach((r) => r.classList.remove('incart'));
  refreshCartBtn();
  closeSheet();
}

function checkoutCart() {
  if (state.cart.length < 2) return;
  const w = state.writing;
  w.source = 'cart';
  w.words = state.cart.slice();
  w.task = null;
  w.feedback = null;
  w.error = '';
  closeSheet();
  go('#/writing');
}

/* ---------------- 用词写作 ---------------- */

const CEFR = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
const LEVEL_NAME = {
  A1: '入门', A2: '基础', B1: '中级', B2: '中高级', C1: '高级', C2: '精通',
};
const LEVEL_DESC = {
  A1: '短句 + 高频词，先写顺',
  A2: '能描述日常，句子简单',
  B1: '能叙述与说明，有连接词',
  B2: '能论证观点，句式有变化',
  C1: '表达准确灵活，用词讲究',
  C2: '接近母语者，语域自如',
};
const STOP = new Set('the a an and or but if so of to in on at for with from by as is are was were be been being this that these those it its i you he she we they my your his her our their not no do does did have has had will would can could should may might must there here what which who whom when where why how than then them him us one two also more most some any all very just about into over after before under again'.split(' '));

function sample(arr, n) {
  const pool = arr.slice();
  const out = [];
  while (pool.length && out.length < n) out.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
  return out;
}

function wordsFromVocab(n = 6) {
  const pool = state.words.filter((w) => w.status !== 'known' && w.display && !String(w.display).includes(' '));
  const list = pool.length ? pool : state.words.filter((w) => w.display && !String(w.display).includes(' '));
  return sample(list.map((w) => String(w.display).toLowerCase()), n);
}

function wordsFromArticle(article, n = 6) {
  if (!article) return [];
  const seen = new Set();
  for (const m of String(article.text || '').matchAll(/[A-Za-z][A-Za-z'-]{3,}/g)) {
    const w = m[0].toLowerCase().replace(/^['-]+|['-]+$/g, '');
    if (w.length >= 4 && !STOP.has(w)) seen.add(w);
  }
  // 优先挑长一点的词，更像"生词"
  const sorted = [...seen].sort((x, y) => y.length - x.length).slice(0, 40);
  return sample(sorted, n);
}

function writingWordList() {
  const w = state.writing;
  if (w.source === 'cart') return state.cart.slice();
  if (w.source === 'article' && w.articleId) {
    const a = state.articles.find((x) => x.id === w.articleId);
    return wordsFromArticle(a, 6);
  }
  return wordsFromVocab(6);
}

function ensureWritingWords(force = false) {
  const w = state.writing;
  if (force || !w.words.length) w.words = writingWordList();
  if (!w.words.length) w.words = ['interesting', 'improve', 'decide', 'difficult', 'however', 'experience'];
}

function openLevelSheet() {
  const cur = state.writing.level;
  openSheet(`
    <div class="sheet-title">写作难度</div>
    <div class="mode-list">
      ${CEFR.map((lv) => `
        <button class="mode-item ${lv === cur ? 'on' : ''}" data-act="w-level" data-level="${lv}">
          <span class="mi-text"><b>${lv} · ${LEVEL_NAME[lv]}</b><i>${LEVEL_DESC[lv]}</i></span>
          <span class="mi-check">${lv === cur ? '✓' : ''}</span>
        </button>`).join('')}
    </div>`);
}

function setWritingLevel(level) {
  if (!CEFR.includes(level)) return;
  state.writing.level = level;
  state.writing.task = null;
  state.writing.feedback = null;
  closeSheet();
  renderWriting();
}

function setWritingSource(src) {
  const w = state.writing;
  if (src === 'cart') {
    w.source = 'cart';
    w.words = state.cart.slice();
    w.task = null;
    w.feedback = null;
    renderWriting();
    return;
  }
  w.source = src === 'article' ? 'article' : 'vocab';
  if (w.source === 'article' && !w.articleId && state.articles[0]) w.articleId = state.articles[0].id;
  w.task = null;
  w.feedback = null;
  ensureWritingWords(true);
  renderWriting();
}

function setWritingArticle(id) {
  state.writing.articleId = id;
  state.writing.task = null;
  state.writing.feedback = null;
  ensureWritingWords(true);
  renderWriting();
}

function shuffleWritingWords() {
  state.writing.words = writingWordList();
  state.writing.task = null;
  state.writing.feedback = null;
  renderWriting();
}

function resetWriting() {
  const w = state.writing;
  w.essay = null;
  w.error = '';
  w.busy = false;
  w.noRestore = true;          // 别再自动把上一篇加载回来
  if (!hasKey()) toast('要生成新的范文，得先在设置里填 API Key');
  renderWriting();
}

function openWriting(source, articleId) {
  const w = state.writing;
  w.noRestore = false;
  w.source = source === 'article' ? 'article' : 'vocab';
  if (articleId) w.articleId = articleId;
  else if (w.source === 'article' && !w.articleId && state.articles[0]) w.articleId = state.articles[0].id;
  w.words = [];
  w.task = null;
  w.feedback = null;
  w.error = '';
  ensureWritingWords(true);
  closeSheet();
  go('#/writing');
}

function sourceLabel() {
  const w = state.writing;
  if (w.source === 'cart') return `购物车 · ${state.cart.length}`;
  if (w.source === 'article' && w.articleId) {
    const a = state.articles.find((x) => x.id === w.articleId);
    return a ? (a.title.length > 12 ? `${a.title.slice(0, 12)}…` : a.title) : '阅读文章';
  }
  return '我的词库';
}

function openSourceSheet() {
  const w = state.writing;
  const items = [
    { key: 'vocab', title: '我的词库', desc: `${state.words.length} 个词，随机抽 6 个`, on: w.source === 'vocab' },
    ...state.articles.slice(0, 6).map((a) => ({
      key: `article:${a.id}`,
      title: a.title,
      desc: '从这篇文章里抽词',
      on: w.source === 'article' && w.articleId === a.id,
    })),
  ];
  if (state.cart.length) {
    items.push({ key: 'cart', title: `购物车 · ${state.cart.length}`, desc: '用右滑加进来的词', on: w.source === 'cart' });
  }

  openSheet(`
    <div class="sheet-title">词从哪来</div>
    <div class="mode-list">
      ${items.map((it) => `
        <button class="mode-item ${it.on ? 'on' : ''}" data-act="w-pick-source" data-key="${esc(it.key)}">
          <span class="mi-text"><b>${esc(it.title)}</b><i>${esc(it.desc)}</i></span>
          <span class="mi-check">${it.on ? '✓' : ''}</span>
        </button>`).join('')}
    </div>`);
}

function pickWritingSource(key) {
  const w = state.writing;
  if (key === 'cart') {
    w.source = 'cart';
    w.words = state.cart.slice();
  } else if (key.startsWith('article:')) {
    w.source = 'article';
    w.articleId = key.slice(8);
    w.words = [];
  } else {
    w.source = 'vocab';
    w.words = [];
  }
  w.task = null;
  w.feedback = null;
  ensureWritingWords(true);
  closeSheet();
  renderWriting();
}

function writingTaskCard(task, level) {
  return `<div class="card">
    <div class="label" style="margin-top:0">题目 · ${esc(level)}</div>
    <div class="wtitle">${esc(task.title_en)}</div>
    ${task.title_zh ? `<div class="wtitle-zh">${esc(task.title_zh)}</div>` : ''}
    <div class="wbrief">${esc(task.brief)}</div>
    <div class="wmeta">必须用上：${task.must_use.map((x) => `<b>${esc(x)}</b>`).join('、')} · 篇幅不限</div>
  </div>`;
}

function writingFeedbackCard(fb) {
  const used = (fb.vocab || []).map((v) => `<span class="wv ${v.used ? (v.ok ? 'ok' : 'warn') : 'miss'}">${esc(v.word)}</span>`).join('');
  return `<div class="card">
    <div class="wscore-row">
      <div class="ring" style="background:conic-gradient(var(--acc) 0 ${fb.score}%, rgba(42,107,176,0.13) ${fb.score}% 100%)"><i>${fb.score}</i></div>
      <div>
        <div class="wscore-t">${fb.score >= 85 ? '写得很稳' : fb.score >= 70 ? '基本成型' : fb.score >= 55 ? '能读但别扭' : '问题比较多'}</div>
        <div class="wscore-s">估计水平 ${esc(fb.level_est || '—')}</div>
      </div>
    </div>
    ${fb.summary ? `<div class="ai-p" style="margin-top:14px">${esc(fb.summary)}</div>` : ''}
    ${used ? `<div class="def"><div class="lb">用词情况</div><div class="wv-row">${used}</div></div>` : ''}
    ${(fb.corrections || []).length ? `<div class="def"><div class="lb">需要改的地方</div>
      ${fb.corrections.map((c) => `<div class="wcorr"><s>${esc(c.original)}</s><span>→ ${esc(c.suggestion)}</span><i>${esc(c.reason)}</i></div>`).join('')}
    </div>` : ''}
    ${fb.polish ? `<div class="def"><div class="lb">润色版</div><div class="tx">${esc(fb.polish)}</div></div>` : ''}
    ${fb.next ? `<div class="wmeta" style="margin-top:12px">下一步：${esc(fb.next)}</div>` : ''}
    <div class="sheet-actions" style="margin-top:16px">
      <button class="btn" data-act="w-again">再写一篇</button>
    </div>
  </div>`;
}

function highlightWords(text, words) {
  const set = new Set(words.map((w) => String(w).toLowerCase()));
  return String(text)
    .split(/\n{2,}/)
    .map((par) => par
      .split(/([A-Za-z][A-Za-z'-]*)/)
      .map((part, i) => {
        if (i % 2 === 0) return esc(part);
        return set.has(part.toLowerCase()) ? `<b class="w-hit">${esc(part)}</b>` : esc(part);
      })
      .join(''))
    .map((par) => `<p>${par}</p>`)
    .join('');
}

async function restoreLastWriting() {
  const w = state.writing;
  if (w.essay || w.restoring || w.noRestore) return;
  w.restoring = true;
  try {
    const all = await dbAll('writings');
    const last = (all || []).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
    if (last && last.essay) {
      w.essay = last.essay;
      w.level = last.level || w.level;
      if (Array.isArray(last.words) && last.words.length) w.words = last.words;
      renderWriting();
    }
  } catch {}
  w.restoring = false;
}

function renderWriting() {
  setTop('以词生文');
  setTab('vocab');
  $('#backBtn').classList.remove('hidden');
  $('#modeBtn').classList.add('hidden');
  $('#moreBtn').classList.add('hidden');

  const w = state.writing;
  ensureWritingWords(false);
  const essay = w.essay;

  $('#view').innerHTML = `
    <div class="label-row">
      <span class="label" style="margin:0">难度</span>
      <button class="pill" data-act="w-level-sheet">
        ${esc(w.level)} · ${esc(LEVEL_NAME[w.level] || '')}
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 9l6 6 6-6"/></svg>
      </button>
    </div>

    <div class="label-row">
      <span class="label" style="margin:0">词源</span>
      <button class="pill" data-act="w-source-sheet">
        ${esc(sourceLabel())}
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 9l6 6 6-6"/></svg>
      </button>
    </div>

    <div class="word-strip">
      <div class="strip-scroll">
        ${w.words.map((x) => `<span class="wv">${esc(x)}</span>`).join('')}
      </div>
      <button class="strip-btn" data-act="w-shuffle" aria-label="换一批">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 10-2.6 6"/><path d="M20 5v6h-6"/></svg>
      </button>
    </div>

    ${!hasKey() ? `<div class="card" style="text-align:center"><div class="quiz-empty-s">生成范文需要 API Key，先去设置里填一下。</div></div>` : ''}

    ${w.busy ? `<div class="loading" style="margin:20px 0 0 4px"><span class="spin"></span>AI 正在用这些词写一篇…</div>` : ''}
    ${w.error ? `<div class="loading" style="color:#b25252;margin:14px 0 0 4px">${esc(w.error)}</div>` : ''}

    ${essay ? `
      <div class="card">
        <div class="essay-title">${esc(essay.title)}</div>
        <div class="wmeta" style="margin-bottom:10px">${countEnglishWords(essay.essay)} 词 · ${esc(w.level)}</div>
        <div class="essay-body">${highlightWords(essay.essay, w.words)}</div>
        <div class="sheet-actions" style="margin-top:14px">
          <button class="btn" data-act="w-speak">🔊 朗读全文</button>
          <button class="btn primary" data-act="w-save-article">存到阅读</button>
        </div>
        <div class="sheet-actions" style="margin-top:8px">
          <button class="btn block" data-act="w-again">再写一篇</button>
        </div>
      </div>

      ${essay.translation ? `<div class="label">中文对照</div>
      <div class="card"><div class="essay-trans">${esc(essay.translation).replace(/\n/g, '<br/>')}</div></div>` : ''}

      ${essay.notes?.length ? `<div class="label">用词说明</div>
      <div class="card">
        ${essay.notes.map((n) => `<div class="wnote"><b>${esc(n.word)}</b><span>${esc(n.usage)}</span></div>`).join('')}
      </div>` : ''}
    ` : ''}

    ${!w.busy && !essay ? `<button class="btn primary block" data-act="w-compose" ${hasKey() ? '' : 'disabled'} style="margin-top:6px">生成范文</button>` : ''}`;

  if (!essay) restoreLastWriting();
}

function countEnglishWords(t) {
  return (String(t).match(/[A-Za-z][A-Za-z'-]*/g) || []).length;
}

async function saveWritingToArticle() {
  const w = state.writing;
  if (!w?.essay?.essay) return;
  const title = (w.essay.title || '以词生文').trim();
  const text = String(w.essay.essay).trim();
  const article = makeArticle({ title, text, site: '以词生文' });
  article.words = w.words.slice();
  await saveArticle(article);
  toast('已存到阅读');
  go(`#/article/${article.id}`);
}

async function composeWriting() {
  const w = state.writing;
  if (!hasKey()) return toast('需要 API Key');
  if (w.busy) return;
  ensureWritingWords(false);
  if (!w.words.length) return toast('先选几个词');
  w.busy = true;
  w.error = '';
  w.essay = null;
  renderWriting();
  try {
    w.essay = await composeEssay({ words: w.words, level: w.level });
    await dbPut('writings', {
      id: uid(),
      type: 'composed',
      level: w.level,
      words: w.words,
      essay: w.essay,
      createdAt: Date.now(),
    });
  } catch (e) {
    w.error = e.message || '生成失败';
  }
  w.busy = false;
  renderWriting();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

/* ---------------- 词库清理 ---------------- */

// 判断一条"原句"是不是单词表残渣（大量数字、单词+编号交替）
function looksLikeWordList(ctx) {
  const t = String(ctx || '').trim();
  if (!t) return false;
  const nums = (t.match(/\d+/g) || []).length;
  const tokens = t.split(/\s+/).filter(Boolean).length;
  if (nums >= 4 && nums / Math.max(tokens, 1) > 0.12) return true;
  if (tokens > 14 && nums >= 6) return true;
  // 单个词 + 数字交替："potential 28 cautious 29 essential 30"
  const pairs = (t.match(/[A-Za-z]+\s+\d+/g) || []).length;
  if (pairs >= 3) return true;
  return false;
}

async function cleanContexts() {
  const dirty = state.words.filter((w) => looksLikeWordList(w.context));
  if (!dirty.length) return toast('没有发现异常的上下文');
  const ok = window.confirm(`发现 ${dirty.length} 个词的原句像是单词表残渣，清掉这些上下文？（词本身保留）`);
  if (!ok) return;
  for (const w of dirty) {
    w.context = '';
    await dbPut('words', w);
  }
  toast(`已清理 ${dirty.length} 个词的上下文`);
  route();
}



let syncTimer = null;
let syncing = false;
let suppressSync = false;

function tombstone(id) {
  if (!id) return;
  state.tombstones[id] = Date.now();
  metaSet('tombstones', state.tombstones).catch(() => {});
}

function scheduleSync(delay = 2500) {
  if (suppressSync) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => syncNow(), delay);
}

async function replaceStore(store, remoteList, localList, startedAt, tombstones) {
  const remoteMap = new Map((remoteList || []).map((r) => [r.id, r]));
  for (const r of remoteList || []) {
    const cur = localList.find((x) => x.id === r.id);
    if (cur && (Number(cur.updatedAt) || 0) >= startedAt) continue; // 本地更新，别覆盖
    if (!cur || (Number(cur.updatedAt) || 0) !== (Number(r.updatedAt) || 0)) {
      await dbPutRaw(store, r);
    }
  }
  for (const cur of localList) {
    if (remoteMap.has(cur.id)) continue;
    const ts = Number((tombstones || {})[cur.id] || 0);
    // 只有别处发来的删除墓碑才真删；服务器暂时没有的，多半是还没推上去，保留
    if (ts && ts >= (Number(cur.updatedAt) || 0)) await dbDel(store, cur.id);
  }
}

async function syncNow(manual = false) {
  if (syncing) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    if (manual) toast('没有网络');
    return;
  }
  syncing = true;
  suppressSync = true;
  const startedAt = Date.now();
  try {
    let data;
    if (String(state.settings.githubToken || '').trim()) {
      data = await syncViaGist();
    } else {
      const resp = await fetch('/api/sync', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          articles: state.articles,
          words: state.words,
          collections: state.collections,
          tombstones: state.tombstones,
        }),
        signal: AbortSignal.timeout(25000),
      });
      if (!resp.ok) throw new Error('sync failed');
      data = await resp.json();
    }

    const freshArticles = state.articles.filter((x) => (Number(x.updatedAt) || 0) >= startedAt);
    const freshWords = state.words.filter((x) => (Number(x.updatedAt) || 0) >= startedAt);
    const freshCollections = state.collections.filter((x) => (Number(x.updatedAt) || 0) >= startedAt);

    const tombs = data.tombstones || {};

    await replaceStore('articles', data.articles || [], state.articles, startedAt, tombs);
    await replaceStore('words', data.words || [], state.words, startedAt, tombs);
    await replaceStore('collections', data.collections || [], state.collections, startedAt, tombs);

    // 合并：服务器数据 + 本地更新/未推送的数据
    const mergeFresh = (remote, fresh, local) => {
      const map = new Map((remote || []).map((r) => [r.id, r]));
      for (const f of fresh) map.set(f.id, f);
      for (const cur of local) {
        if (map.has(cur.id)) continue;
        const ts = Number(tombs[cur.id] || 0);
        if (ts && ts >= (Number(cur.updatedAt) || 0)) continue;
        map.set(cur.id, cur);
      }
      return [...map.values()];
    };

    state.articles = mergeFresh(data.articles, freshArticles, state.articles).sort((a, b) => b.createdAt - a.createdAt);
    state.words = mergeFresh(data.words, freshWords, state.words);
    state.collections = mergeFresh(data.collections, freshCollections, state.collections).sort((a, b) => a.createdAt - b.createdAt);
    state.tombstones = data.tombstones || {};
    await metaSet('tombstones', state.tombstones);
    rebuildIndex();
    refreshBadge();

    state.syncInfo = { at: Date.now(), error: '' };
    renderCurrentView();
    if (manual) toast(`已同步 · ${state.articles.length} 篇文章 / ${state.words.length} 个词`);
  } catch (e) {
    state.syncInfo.error = e.message || '同步失败';
    if (manual) toast('同步失败，稍后再试');
  }
  syncing = false;
  suppressSync = false;
}

function renderCurrentView() {
  const { name, arg } = parseRoute();
  // 有本地交互状态的页面不因后台同步而重绘，否则会把用户的进度冲掉
  if (name === 'article' && arg) return;
  if (name === 'review') return;      // 复习进行中：保留当前卡片与「已揭晓」状态
  if (name === 'writing') return;     // 写作页：保留已生成的范文
  if (name === 'read' || !name) return renderRead();
  if (name === 'collection' && arg) return renderCollection(arg);
  if (name === 'vocab') return renderVocab();
  if (name === 'stats') return renderStats();
  if (name === 'settings') return renderSettings();
}

/* ---------------- Gist 同步（不依赖本机服务） ---------------- */

const GIST_FILE = 'qexclusive-sync.json';

async function gistCall(path, opts = {}) {
  const token = String(state.settings.githubToken || '').trim();
  if (!token) throw new Error('没有填 GitHub Token');
  const r = await fetch(`https://api.github.com${path}`, {
    ...opts,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      ...(opts.headers || {}),
    },
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) {
    let msg = '';
    try { msg = (await r.json())?.message || ''; } catch {}
    if (r.status === 401) throw new Error('Token 无效或已过期');
    if (r.status === 403) throw new Error('Token 权限不够（需要 gist 权限）');
    throw new Error(`GitHub ${r.status}${msg ? '：' + msg : ''}`);
  }
  return r.json();
}

async function syncViaGist() {
  const payload = {
    articles: state.articles,
    words: state.words,
    collections: state.collections,
    tombstones: state.tombstones,
  };

  let remote = null;
  let gid = String(state.settings.gistId || '').trim();

  // 没记过 gist id：先去账号里找一个已存在的（另一台设备建的）
  if (!gid) {
    try {
      const list = await gistCall('/gists?per_page=100');
      const hit = (list || []).find((g) => g.files && g.files[GIST_FILE]);
      if (hit) {
        gid = hit.id;
        state.settings.gistId = gid;
        await metaSet('settings', state.settings);
      }
    } catch {}
  }

  if (gid) {
    try {
      const g = await gistCall(`/gists/${gid}`);
      const f = g.files?.[GIST_FILE];
      if (f) {
        const text = f.truncated ? await (await fetch(f.raw_url)).text() : f.content;
        try { remote = JSON.parse(text); } catch {}
      }
    } catch (e) {
      // gist 被删了：重新建一个
      if (/404|Not Found/i.test(String(e.message))) gid = '';
      else throw e;
    }
  }

  const merged = mergeSyncPayload(remote, payload);
  const content = JSON.stringify(merged);

  if (!gid) {
    const created = await gistCall('/gists', {
      method: 'POST',
      body: JSON.stringify({
        description: "Q's exclusive 同步数据",
        public: false,
        files: { [GIST_FILE]: { content } },
      }),
    });
    gid = created.id;
    state.settings.gistId = gid;
    await metaSet('settings', state.settings);
  } else {
    await gistCall(`/gists/${gid}`, {
      method: 'PATCH',
      body: JSON.stringify({ files: { [GIST_FILE]: { content } } }),
    });
  }

  return merged;
}

/* ---------------- 词库批量操作 ---------------- */

async function clearVocab() {
  if (!state.words.length) return toast('词库本来就是空的');
  const n = state.words.length;
  if (!window.confirm(`要清空词库里的全部 ${n} 个单词吗？`)) return;
  if (!window.confirm('再确认一次：真的清空？建议先「导出备份」。')) return;

  const ids = state.words.map((w) => w.id);
  for (const id of ids) tombstone(id);
  await dbClear('words');
  state.words = [];
  rebuildIndex();
  refreshBadge();
  toast(`已清空 ${n} 个词`);
  route();
}

async function bulkAddFromArticle(articleId) {
  const a = state.articles.find((x) => x.id === articleId);
  if (!a) return;
  const seen = new Set();
  const list = [];
  for (const m of String(a.text || '').matchAll(/[A-Za-z][A-Za-z'-]{2,}/g)) {
    const w = m[0].toLowerCase().replace(/^['-]+|['-]+$/g, '');
    if (w.length < 3 || STOP.has(w)) continue;
    if (seen.has(w)) continue;
    seen.add(w);
    list.push(w);
  }
  const fresh = list.filter((w) => !state.index.get(w));
  if (!fresh.length) return toast('这篇里的词都已在词库');
  const cap = 2000;
  const todo = fresh.slice(0, cap);
  toast(`开始导入 ${todo.length} 个词，请稍等…`);

  let done = 0;
  let added = 0;
  let cursor = 0;
  const ctx = String(a.text || '').slice(0, 240);

  async function worker() {
    while (cursor < todo.length) {
      const w = todo[cursor++];
      if (state.index.get(w)) { done += 1; continue; }
      let phonetic = '', meaning = '', examples = [];
      try {
        const d = await dictZh(w);
        phonetic = d.phonetic || '';
        meaning = d.meaning || '';
        examples = d.examples || [];
      } catch {}
      const rec = {
        id: w, display: w, phonetic, pos: '', meaning, meaning_en: '',
        examples, culture: '', note: '', context: ctx,
        articleId: a.id, articleTitle: a.title,
        status: 'new', createdAt: Date.now(), srs: newSrs(), history: [],
      };
      try {
        await dbPut('words', rec);
        state.words.push(rec);
        state.index.set(w, rec);
        added += 1;
      } catch {}
      done += 1;
      if (done % 40 === 0) toast(`已处理 ${done}/${todo.length}`);
    }
  }

  await Promise.all([worker(), worker(), worker(), worker()]);
  rebuildIndex();
  refreshBadge();
  toast(`导入完成：新增 ${added} 个词`);
  route();
}

/* ---------------- 文件夹 / 文集 ---------------- */

function openNewCollection() {
  openModal('新建文件夹', `
    <div class="field">
      <label>名字</label>
      <input id="colName" placeholder="例如：经济学人精读、雅思阅读" />
    </div>
    <div class="sheet-actions">
      <button class="btn" data-close>取消</button>
      <button class="btn primary" data-act="save-collection">创建</button>
    </div>`);
  setTimeout(() => $('#colName')?.focus(), 120);
}

async function saveNewCollection() {
  const el = $('#colName');
  const name = (el?.value || '').trim();
  if (!name) return toast('给它起个名字');
  const col = { id: uid(), name, createdAt: Date.now() };
  await dbPut('collections', col);
  state.collections.push(col);
  closeModal();
  toast(`已创建「${name}」`);
  route();
}

async function renameCollection(id) {
  const c = state.collections.find((x) => x.id === id);
  if (!c) return;
  closeSheet();
  openModal('重命名', `
    <div class="field"><label>名字</label><input id="colName" value="${esc(c.name)}" /></div>
    <div class="sheet-actions">
      <button class="btn" data-close>取消</button>
      <button class="btn primary" data-act="save-rename" data-id="${esc(id)}">保存</button>
    </div>`);
  setTimeout(() => $('#colName')?.focus(), 120);
}

async function saveRenameCollection(id) {
  const c = state.collections.find((x) => x.id === id);
  if (!c) return;
  const name = ($('#colName')?.value || '').trim();
  if (!name) return toast('名字不能为空');
  c.name = name;
  await dbPut('collections', c);
  closeModal();
  route();
}

async function deleteCollection(id) {
  const c = state.collections.find((x) => x.id === id);
  if (!c) return;
  closeSheet();
  const n = state.articles.filter((a) => a.collectionId === id).length;
  openModal('删除文件夹', `
    <div class="quiz-empty-s">「${esc(c.name)}」里有 ${n} 篇文章。<br/>删掉文件夹后，文章会回到书桌，不会丢。</div>
    <div class="sheet-actions">
      <button class="btn" data-close>取消</button>
      <button class="btn danger" data-act="confirm-delete-collection" data-id="${esc(id)}">删除</button>
    </div>`);
}

async function confirmDeleteCollection(id) {
  const c = state.collections.find((x) => x.id === id);
  if (!c) return;
  for (const a of state.articles.filter((x) => x.collectionId === id)) {
    a.collectionId = '';
    await dbPut('articles', a);
  }
  tombstone(id);
  await dbDel('collections', id);
  state.collections = state.collections.filter((x) => x.id !== id);
  closeModal();
  toast('文件夹已删除，文章回到书桌');
  go('#/read');
}

function openFolderMenu(id) {
  const c = state.collections.find((x) => x.id === id);
  if (!c) return;
  openSheet(`
    <div class="sheet-title">${esc(c.name)}</div>
    <div class="mode-list">
      <button class="mode-item" data-act="rename-collection" data-id="${esc(id)}">
        <span class="mi-text"><b>重命名</b><i>改文件夹名字</i></span>
      </button>
      <button class="mode-item" data-act="delete-collection" data-id="${esc(id)}">
        <span class="mi-text" style="color:#b25252"><b>删除文件夹</b><i>里面的文章会回到书桌</i></span>
      </button>
    </div>`);
}

function openArticleMenu(id) {
  const a = state.articles.find((x) => x.id === id);
  if (!a) return;
  const cur = a.collectionId ? (state.collections.find((c) => c.id === a.collectionId)?.name || '') : '';
  openModal(a.title, `
    <div class="mode-list">
      <button class="mode-item" data-act="open-article" data-id="${esc(a.id)}">
        <span class="mi-text"><b>打开</b><i>继续读这篇</i></span>
      </button>
      <button class="mode-item" data-act="edit-article" data-id="${esc(a.id)}">
        <span class="mi-text"><b>编辑正文</b><i>导入的排版不对、想删几段，都在这里改</i></span>
      </button>
      <button class="mode-item" data-act="bulk-add-words" data-id="${esc(a.id)}">
        <span class="mi-text"><b>把这篇的单词全部加入词库</b><i>去重后逐个查释义，2000 词以内</i></span>
      </button>
      <button class="mode-item" data-act="tidy-article" data-id="${esc(a.id)}" ${hasKey() ? '' : 'disabled'}>
        <span class="mi-text"><b>AI 整理正文</b><i>${hasKey() ? '修断行、去页眉页码，不改内容' : '需要 API Key'}</i></span>
      </button>
      <button class="mode-item" data-act="move-article-sheet" data-id="${esc(a.id)}">
        <span class="mi-text"><b>移动到文件夹</b><i>${cur ? `当前：${esc(cur)}` : '当前在书桌'}</i></span>
      </button>
      <button class="mode-item" data-act="rename-article" data-id="${esc(a.id)}">
        <span class="mi-text"><b>重命名</b><i>改标题</i></span>
      </button>
      <button class="mode-item" data-act="delete-article" data-id="${esc(a.id)}">
        <span class="mi-text" style="color:#b25252"><b>删除文章</b><i>连同它的题和记录</i></span>
      </button>
    </div>`);
}

function openMoveSheet(id) {
  const a = state.articles.find((x) => x.id === id);
  if (!a) return;
  openModal('移动到文件夹', `
    <div class="mode-list">
      <button class="mode-item ${!a.collectionId ? 'on' : ''}" data-act="move-article" data-id="${esc(id)}" data-col="">
        <span class="mi-text"><b>书桌（不归档）</b><i>不在任何文件夹里</i></span>
        <span class="mi-check">${!a.collectionId ? '✓' : ''}</span>
      </button>
      ${state.collections.map((c) => `
        <button class="mode-item ${a.collectionId === c.id ? 'on' : ''}" data-act="move-article" data-id="${esc(id)}" data-col="${esc(c.id)}">
          <span class="mi-text"><b>${esc(c.name)}</b><i>${state.articles.filter((x) => x.collectionId === c.id).length} 篇</i></span>
          <span class="mi-check">${a.collectionId === c.id ? '✓' : ''}</span>
        </button>`).join('')}
      <button class="mode-item" data-act="new-collection">
        <span class="mi-text"><b>＋ 新建文件夹</b><i>再建一个主题</i></span>
      </button>
    </div>`);
}

async function moveArticle(id, colId) {
  const a = state.articles.find((x) => x.id === id);
  if (!a) return;
  a.collectionId = colId || '';
  await dbPut('articles', a);
  closeModal();
  toast(colId ? '已移入文件夹' : '已移回书桌');
  route();
}

function openRenameArticle(id) {
  const a = state.articles.find((x) => x.id === id);
  if (!a) return;
  openModal('重命名文章', `
    <div class="field"><label>标题</label><input id="artTitle" value="${esc(a.title)}" /></div>
    <div class="sheet-actions">
      <button class="btn" data-close>取消</button>
      <button class="btn primary" data-act="save-rename-article" data-id="${esc(id)}">保存</button>
    </div>`);
}

async function saveRenameArticle(id) {
  const a = state.articles.find((x) => x.id === id);
  if (!a) return;
  const t = ($('#artTitle')?.value || '').trim();
  if (!t) return toast('标题不能为空');
  a.title = t;
  await dbPut('articles', a);
  closeModal();
  toast('已重命名');
  route();
}

function confirmDeleteArticle(id) {
  const a = state.articles.find((x) => x.id === id);
  if (!a) return;
  openModal('删除文章', `
    <div class="quiz-empty-s">「${esc(a.title)}」会被删除，它的题目和练习记录也一起没了。</div>
    <div class="sheet-actions">
      <button class="btn" data-close>取消</button>
      <button class="btn danger" data-act="do-delete-article" data-id="${esc(id)}">删除</button>
    </div>`);
}

async function doDeleteArticle(id) {
  closeModal();
  await removeArticle(id, { silent: true });
  toast('已删除');
  route();
}

/* ---------------- 弹层基础 ---------------- */

function openSheet(html) {
  $('#toast').classList.add('hidden');
  $('#sheetBody').innerHTML = html;
  $('#sheet').classList.remove('hidden');
  $('#sheet').setAttribute('aria-hidden', 'false');
}
function closeSheet() {
  $('#sheet').classList.add('hidden');
  $('#sheet').setAttribute('aria-hidden', 'true');
}
function openModal(title, html) {
  $('#modalTitle').textContent = title;
  $('#modalBody').innerHTML = html;
  $('#modal').classList.remove('hidden');
  $('#modal').setAttribute('aria-hidden', 'false');
}
function closeModal() {
  $('#modal').classList.add('hidden');
  $('#modal').setAttribute('aria-hidden', 'true');
}
let toastTimer = null;
function toast(msg, opts = {}) {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(msg)}</span>${opts.action ? `<button class="toast-act" type="button">${esc(opts.action.label)}</button>` : ''}`;
  t.classList.remove('hidden');
  if (opts.action) {
    t.querySelector('.toast-act').addEventListener('click', (ev) => {
      ev.stopPropagation();
      t.classList.add('hidden');
      clearTimeout(toastTimer);
      opts.action.run?.();
    }, { once: true });
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), opts.action ? 5000 : 2400);
}

/* ---------------- 事件 ---------------- */

function bindEvents() {
  window.addEventListener('hashchange', route);
  window.addEventListener('dbchange', () => scheduleSync());
  window.addEventListener('online', () => scheduleSync(800));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') scheduleSync(600);
  });

  $('#dock').addEventListener('click', (e) => {
    const b = e.target.closest('.dock-i');
    if (b) go(`#/${b.dataset.tab}`);
  });

  $('#backBtn').addEventListener('click', () => {
    if (history.length > 1) history.back();
    else go('#/read');
  });

  $('#gearBtn').addEventListener('click', () => go('#/settings'));
  $('#modeBtn').addEventListener('click', () => openModeSheet());
  $('#moreBtn').addEventListener('click', () => {
    const id = $('#moreBtn').dataset.col;
    if (id) openFolderMenu(id);
  });

  document.addEventListener('pointerdown', cartSwipeStart, { passive: true });
  document.addEventListener('pointermove', cartSwipeMove, { passive: true });
  document.addEventListener('pointerup', cartSwipeEnd);
  document.addEventListener('pointercancel', cartSwipeEnd);

  document.addEventListener('pointerdown', swipeStart, { passive: true });
  document.addEventListener('pointermove', swipeMove, { passive: true });
  document.addEventListener('pointerup', swipeEnd);
  document.addEventListener('pointercancel', swipeEnd);

  document.addEventListener('selectionchange', () => {
    clearTimeout(state.selTimer);
    state.selTimer = setTimeout(refreshSelBar, 260);
  });
  document.addEventListener('pointerup', () => {
    setTimeout(refreshSelBar, 80);
  });
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('#selBar')) {
      setTimeout(() => {
        if (!currentSelectionText()) $('#selBar').classList.add('hidden');
      }, 60);
    }
  });

  document.addEventListener('click', async (e) => {
    if (suppressClick) { e.preventDefault(); return; }
    if (e.target.closest('[data-close]')) {
      closeSheet();
      closeModal();
      return;
    }

    const actEl = e.target.closest('[data-act]');
    if (actEl) {
      const act = actEl.dataset.act;
      if (act === 'open-import') return openImportModal();
      if (act === 'open-article') { closeModal(); return go(`#/article/${actEl.dataset.id}`); }
      if (act === 'new-collection') return openNewCollection();
      if (act === 'save-collection') return saveNewCollection();
      if (act === 'open-collection') return go(`#/collection/${actEl.dataset.id}`);
      if (act === 'rename-collection') return renameCollection(actEl.dataset.id);
      if (act === 'save-rename') return saveRenameCollection(actEl.dataset.id);
      if (act === 'delete-collection') return deleteCollection(actEl.dataset.id);
      if (act === 'confirm-delete-collection') return confirmDeleteCollection(actEl.dataset.id);
      if (act === 'article-menu') return openArticleMenu(actEl.dataset.id);
      if (act === 'move-article-sheet') return openMoveSheet(actEl.dataset.id);
      if (act === 'move-article') return moveArticle(actEl.dataset.id, actEl.dataset.col);
      if (act === 'rename-article') return openRenameArticle(actEl.dataset.id);
      if (act === 'save-rename-article') return saveRenameArticle(actEl.dataset.id);
      if (act === 'delete-article') return confirmDeleteArticle(actEl.dataset.id);
      if (act === 'do-delete-article') return doDeleteArticle(actEl.dataset.id);
      if (act === 'say') return speak(actEl.dataset.say);
      if (act === 'add-word') return addWord(actEl.dataset.w);
      if (act === 'remove-word') return removeWord(actEl.dataset.w);
      if (act === 'toggle-known') return toggleKnown(actEl.dataset.w);
      if (act === 'analyze-sent') return openSentenceAnalysis(actEl.dataset.text || state.currentSentence || '');
      if (act === 'reveal') { if (!state.review) return; state.review.revealed = true; return paintReviewCard(); }
      if (act === 'grade') return gradeCurrent(Number(actEl.dataset.g));
      if (act === 'mark-done') return markDone(actEl.dataset.id);
      if (act === 'mode' || act === 'set-mode') return switchMode(actEl.dataset.mode);
      if (act === 'extract-quiz') return extractQuizFlow(actEl.dataset.id);
      if (act === 'gen-quiz') return generateQuizFlow(actEl.dataset.id);
      if (act === 'tidy-article') return tidyArticleFlow(actEl.dataset.id);
      if (act === 'edit-article') return openEditArticle(actEl.dataset.id);
      if (act === 'save-edit-article') return saveEditedArticle(actEl.dataset.id);
      if (act === 'open-writing') { closeSheet(); return go('#/writing'); }
      if (act === 'open-cart') return openCart();
      if (act === 'cart-remove') return removeFromCart(actEl.dataset.w);
      if (act === 'cart-clear') return clearCart();
      if (act === 'cart-checkout') return checkoutCart();
      if (act === 'writing-this') return openWriting('article', actEl.dataset.id);
      if (act === 'w-level-sheet') return openLevelSheet();
      if (act === 'w-level') return setWritingLevel(actEl.dataset.level);
      if (act === 'w-source-sheet') return openSourceSheet();
      if (act === 'w-pick-source') return pickWritingSource(actEl.dataset.key);
      if (act === 'w-source') return setWritingSource(actEl.dataset.src);
      if (act === 'w-article') return setWritingArticle(actEl.dataset.id);
      if (act === 'w-shuffle') return shuffleWritingWords();
      if (act === 'w-compose') return composeWriting();
      if (act === 'w-speak') return speak(state.writing.essay?.essay || '');
      if (act === 'w-again') return resetWriting();
      if (act === 'w-save-article') return saveWritingToArticle();
      if (act === 'jump-quiz') {
        closeSheet();
        setTimeout(() => {
          const el = $('.quiz-divider');
          if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 120);
        return;
      }
      if (act === 'pick') return pickOption(actEl);
      if (act === 'submit-quiz') return submitQuiz(actEl.dataset.id);
      if (act === 'quiz-retry') return quizRetry(actEl.dataset.id);
      if (act === 'quiz-reanalyze') return quizAnalyze(actEl.dataset.id, true);
      if (act === 'sel-translate') return translatePhrase(selText);
      if (act === 'sel-save') return savePhrase(actEl.dataset.text || selText, state.lastPhrase?.zh || '');
      if (act === 'sel-split') return splitWordsToVocab(actEl.dataset.text || selText);
      if (act === 'sel-clear') return clearSelection();
      if (act === 'save-settings') return saveSettings();
      if (act === 'sync-now') return syncNow(true);
      if (act === 'vocab-group-sheet') return openVocabGroupSheet();
      if (act === 'vocab-group') {
        state.settings.vocabGroup = actEl.dataset.g || 'none';
        metaSet('settings', state.settings).catch(() => {});
        closeSheet();
        return renderVocab();
      }
      if (act === 'clean-contexts') return cleanContexts();
      if (act === 'clear-vocab') return clearVocab();
      if (act === 'bulk-add-words') return bulkAddFromArticle(actEl.dataset.id);
      if (act === 'set-accent') return setAccent(actEl.dataset.accent);
      if (act === 'set-autospeak') return setAutoSpeak(actEl.dataset.on === '1');
      if (act === 'set-tts') return setTtsProvider(actEl.dataset.p);
      if (act === 'test-voice') return speak('This is how it sounds.');
      if (act === 'test-ai') return testAI();
      if (act === 'export') return exportBackup();
      if (act === 'import-backup') return $('#backupFile').click();
      if (act === 'goto-vocab') return go('#/vocab');
      if (act === 'open-settings') { closeSheet(); closeModal(); return go('#/settings'); }
      if (act === 'imp-tab') {
        state.importMode = actEl.dataset.mode;
        $$('#impSeg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === state.importMode));
        return renderImportPane();
      }
      if (act === 'imp-go') return doImport();
      return;
    }

    const span = e.target.closest('.w');
    if (span && !currentSelectionText()) return onWordTap(span);
  });

  document.addEventListener('input', (e) => {
    if (e.target.id === 'setRate') {
      const v = Number(e.target.value);
      state.settings.speechRate = v;
      setSpeechOptions({ rate: v });
      const hint = $('#rateHint');
      if (hint) hint.textContent = `${v.toFixed(2)}×`;
      return;
    }
    if (e.target.id === 'wText') {
      state.writing.draft = e.target.value;
      const c = $('#wCount');
      if (c) c.textContent = `${countEnglishWords(e.target.value)} 词`;
    }
  });

  document.addEventListener('change', (e) => {
    if (e.target.id === 'impFile' && e.target.files?.[0]) {
      const n = $('#impFileName');
      if (n) n.textContent = e.target.files[0].name;
    }
    if (e.target.id === 'backupFile' && e.target.files?.[0]) importBackup(e.target.files[0]);
    if (e.target.id === 'setFont') {
      const v = e.target.value;
      document.documentElement.style.setProperty('--reader-size', `${v}px`);
      const hint = e.target.nextElementSibling;
      if (hint) hint.textContent = `${v}px`;
    }
  });
}

const MODES = [
  { key: 'plain', name: '原文', desc: '只读英文，点词查义、拖选翻译' },
  { key: 'sentence', name: '逐句对照', desc: '一行英文，一行中文' },
  { key: 'para', name: '段后译文', desc: '整段英文，译文跟在段后' },
];

function openModeSheet() {
  const cur = state.settings.readMode || 'plain';
  const a = state.currentArticle;
  const n = a?.quiz?.questions?.length || 0;

  const quizSec = !a
    ? ''
    : n
      ? `<div class="sheet-sec">练习</div>
         <button class="mode-item" data-act="jump-quiz">
           <span class="mi-text"><b>练习 · ${n} 题</b><i>跳到卷面开始做</i></span>
           <span class="mi-check">↓</span>
         </button>
         <button class="mode-item" data-act="extract-quiz" data-id="${esc(a.id)}">
           <span class="mi-text"><b>重新识别题目</b><i>材料换过、拆错了就重来一次</i></span>
         </button>
         <button class="mode-item" data-act="gen-quiz" data-id="${esc(a.id)}" ${hasKey() ? '' : 'disabled'}>
           <span class="mi-text"><b>智能出题</b><i>${hasKey() ? '这篇文章没带题时，让 AI 现场出 5 道' : '需要先在设置里填 API Key'}</i></span>
           <span class="mi-check">›</span>
         </button>
         <button class="mode-item" data-act="writing-this" data-id="${esc(a.id)}">
           <span class="mi-text"><b>以词生文</b><i>用这篇文章里的单词出题写作</i></span>
           <span class="mi-check">›</span>
         </button>`
      : `<div class="sheet-sec">练习</div>
         <button class="mode-item" data-act="extract-quiz" data-id="${esc(a.id)}">
           <span class="mi-text"><b>识别题目</b><i>完形填空可直接拆；阅读理解需要 API Key</i></span>
           <span class="mi-check">›</span>
         </button>
         <button class="mode-item" data-act="gen-quiz" data-id="${esc(a.id)}" ${hasKey() ? '' : 'disabled'}>
           <span class="mi-text"><b>智能出题</b><i>${hasKey() ? '这篇文章没带题时，让 AI 现场出 5 道' : '需要先在设置里填 API Key'}</i></span>
           <span class="mi-check">›</span>
         </button>
         <button class="mode-item" data-act="writing-this" data-id="${esc(a.id)}">
           <span class="mi-text"><b>以词生文</b><i>用这篇文章里的单词出题写作</i></span>
           <span class="mi-check">›</span>
         </button>`;

  openSheet(`
    <div class="sheet-title">阅读</div>
    <div class="mode-list">
      ${MODES.map((m) => `
        <button class="mode-item ${m.key === cur ? 'on' : ''}" data-act="set-mode" data-mode="${m.key}">
          <span class="mi-text"><b>${m.name}</b><i>${m.desc}</i></span>
          <span class="mi-check">${m.key === cur ? '✓' : ''}</span>
        </button>`).join('')}
    </div>
    <div class="sheet-sec">正文</div>
    <button class="mode-item" data-act="edit-article" data-id="${esc(a?.id || '')}">
      <span class="mi-text"><b>编辑正文</b><i>改标题、删多余段落、修排版</i></span>
      <span class="mi-check">›</span>
    </button>
    <button class="mode-item" data-act="tidy-article" data-id="${esc(a?.id || '')}" ${hasKey() ? '' : 'disabled'}>
      <span class="mi-text"><b>AI 整理正文</b><i>${hasKey() ? '修断行、去页眉页码，不改内容' : '需要先在设置里填 API Key'}</i></span>
      <span class="mi-check">›</span>
    </button>
    ${quizSec}`);
}

async function switchMode(mode) {
  if (!['plain', 'sentence', 'para'].includes(mode)) return;
  state.settings.readMode = mode;
  await metaSet('settings', state.settings);
  closeSheet();
  const a = state.currentArticle;
  if (a) renderArticle(a.id);
}

async function markDone(id) {
  const a = state.articles.find((x) => x.id === id);
  if (!a) return;
  a.progress = 1;
  a.lastReadAt = Date.now();
  await dbPut('articles', a);
  toast('读完一篇');
  go('#/read');
}

// 注册离线缓存（服务停了也能打开）
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

// 开场动画：播完就移除，点击可跳过
function dismissSplash() {
  const el = document.getElementById('splash');
  if (!el) return;
  el.style.animation = 'splashOut 0.3s ease-in-out forwards';
  setTimeout(() => el.remove(), 320);
}
setTimeout(dismissSplash, 2050);
document.getElementById('splash')?.addEventListener('click', dismissSplash);

boot().catch((e) => {
  document.body.innerHTML = `<div style="padding:40px;font-family:sans-serif;color:#333">启动失败：${esc(e.message)}</div>`;
});
