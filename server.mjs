// JingChuan Reading — 本机小型服务器
// 作用：托管前端页面 + 抓取网页正文 + 代理大模型请求（避开浏览器跨域与密钥泄露）
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import { spawn } from 'node:child_process';

// 本机 DNS 常给出 IPv6 地址但网络没有 IPv6，强制 IPv4 优先，避免连接卡住
dns.setDefaultResultOrder('ipv4first');
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.crt': 'application/x-x509-ca-cert',
  '.pem': 'application/x-x509-ca-cert',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/* ---------------- 工具 ---------------- */

function decodeEntities(s) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', middot: '·', laquo: '«', raquo: '»' };
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, k) => named[k.toLowerCase()] ?? m);
}

function clean(s) {
  return decodeEntities(String(s))
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/[\u200b-\u200f\ufeff]/g, '')
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\s+([,.;:!?，。；：！？])/g, '$1')
    .trim();
}

// 从 HTML 里抽出正文：优先取 <article>/<main> 里的段落，退化为全文纯文本
function extractFromHtml(html, url) {
  const title =
    clean((html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i) || [])[1] || '') ||
    clean((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');

  let doc = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe|form|nav|footer|aside|button|select)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(header)[\s\S]*?<\/\1>/gi, ' ');

  const scope =
    (doc.match(/<article[^>]*>([\s\S]*?)<\/article>/i) || [])[1] ||
    (doc.match(/<main[^>]*>([\s\S]*?)<\/main>/i) || [])[1] ||
    (doc.match(/<body[^>]*>([\s\S]*?)<\/body>/i) || [])[1] ||
    doc;

  const blocks = [];
  const re = /<(h1|h2|h3|p|li|blockquote|pre)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let m;
  while ((m = re.exec(scope))) {
    const tag = m[1].toLowerCase();
    const text = clean(m[2]);
    if (!text) continue;
    if (text.length < 2) continue;
    // 丢掉导航式的短条目
    if (text.length < 40 && /^(菜单|登录|注册|分享|评论|广告|更多|阅读全文|subscribe|share|comment|menu|login|sign in)$/i.test(text)) continue;
    blocks.push({ tag, text });
  }

  // 段落太少时退化：整页纯文本
  const total = blocks.reduce((n, b) => n + b.text.length, 0);
  let out = blocks;
  if (blocks.length < 3 || total < 400) {
    const flat = clean(scope.replace(/<\/(p|div|h\d|li|section|tr)>/gi, '\n').replace(/<[^>]+>/g, ' '));
    if (flat.length > total) out = flat.split(/\n+/).map((t) => ({ tag: 'p', text: t.trim() })).filter((b) => b.text);
  }

  // 去掉署名、图片说明这类碎片
  const junk = /^(by |photo by|image|illustration|listen to this|read time|\d+ minute|share$|tags?:|topics?:)/i;
  let blocks2 = out.filter((b) => b.text && !junk.test(b.text));

  // 结尾常混进"相关文章 / 更多阅读"区块：从这类小标题处截断
  const related = /^(related|more from|more on|more stories|you (might|may) also like|recommended|further reading|read more|更多|相关)/i;
  for (let i = Math.floor(blocks2.length * 0.4); i < blocks2.length; i += 1) {
    if (/^h\d$/.test(blocks2[i].tag) && related.test(blocks2[i].text)) {
      blocks2 = blocks2.slice(0, Math.max(i, 3));
      break;
    }
  }

  // 再兜一层：从结尾连续去掉"卡片式"碎块（短标题 / 无句末标点的短句）
  const endsSentence = (t) => /[.!?…]["'”’)\]]?$/.test(t);
  while (blocks2.length > 6) {
    const t = blocks2[blocks2.length - 1].text;
    const isTitle = t.length < 40 && !endsSentence(t);
    const isCard = t.length < 140 && !endsSentence(t);
    if (isTitle || isCard) blocks2.pop();
    else break;
  }

  const paragraphs = blocks2.map((b) => b.text);

  const text = paragraphs.join('\n\n');
  let host = '';
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch {}
  return { title: title || host || '未命名文章', text, site: host };
}

/* ---------------- 接口 ---------------- */

async function handleFetchArticle(req, res) {
  const { url } = await readJson(req);
  if (!url || !/^https?:\/\//i.test(url)) return sendJson(res, 400, { error: '请填写以 http(s):// 开头的网址' });

  let resp;
  try {
    resp = await fetch(url, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Mobile Safari/537.36',
        accept: 'text/html,application/xhtml+xml',
        'accept-language': 'en,zh-CN;q=0.8',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(25000),
    });
  } catch (e) {
    return sendJson(res, 502, { error: '抓取失败：' + (e.message || '网络错误') });
  }
  if (!resp.ok) return sendJson(res, 502, { error: `抓取失败：目标网站返回 ${resp.status}` });

  const ctype = resp.headers.get('content-type') || '';
  const raw = await resp.text();
  if (/pdf/i.test(ctype)) return sendJson(res, 400, { error: '这是 PDF 文件，暂时请先复制文字粘贴进来（PDF 支持排在下一版）' });
  if (!/html|xml|text\/plain/i.test(ctype)) return sendJson(res, 400, { error: '这个链接不是网页正文，试试直接复制内容粘贴' });

  const article = extractFromHtml(raw, url);
  if (article.text.replace(/\s/g, '').length < 80) {
    return sendJson(res, 422, { error: '这个页面没抓到正文（可能需要登录或靠脚本渲染）。可以打开后手动复制文字粘贴' });
  }
  return sendJson(res, 200, article);
}

async function handleAi(req, res) {
  const body = await readJson(req);
  const key = req.headers['x-api-key'];
  const base = (req.headers['x-api-base'] || 'https://api.deepseek.com').replace(/\/+$/, '');
  if (!key) return sendJson(res, 401, { error: '还没有填 API Key，请到「设置」里填写' });
  if (!body || !Array.isArray(body.messages)) return sendJson(res, 400, { error: '请求格式不对' });

  const endpoint = /\/chat\/completions$/.test(base) ? base : base + '/chat/completions';
  const payload = {
    model: body.model || 'deepseek-chat',
    messages: body.messages,
    temperature: typeof body.temperature === 'number' ? body.temperature : 0.3,
    stream: false,
  };
  if (body.max_tokens) payload.max_tokens = body.max_tokens;
  if (body.response_format) payload.response_format = body.response_format;

  let resp;
  try {
    resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(120000),
    });
  } catch (e) {
    return sendJson(res, 502, { error: 'AI 连接失败：' + (e.message || '网络错误') });
  }
  const raw = await resp.text();
  let data = null;
  try { data = JSON.parse(raw); } catch {}
  if (!resp.ok) {
    const msg = data?.error?.message || data?.message || raw.slice(0, 300) || `HTTP ${resp.status}`;
    return sendJson(res, resp.status, { error: `AI 返回错误：${msg}` });
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') return sendJson(res, 502, { error: 'AI 没有返回内容' });
  return sendJson(res, 200, { content });
}

async function translateFreeOne(text) {
  const q = String(text).slice(0, 480).trim();
  if (!q) return '';
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(q)}&langpair=en|zh-CN`;
  const r = await fetch(url, { signal: AbortSignal.timeout(12000), headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error('翻译服务不可用');
  const j = await r.json();
  const t = j?.responseData?.translatedText;
  if (!t) throw new Error('翻译服务没有返回内容');
  if (/MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID/i.test(t)) throw new Error('免费翻译额度已用完');
  return decodeEntities(String(t));
}

async function translateAI(texts, key, base, model) {
  const endpoint = /\/chat\/completions$/.test(base) ? base : base + '/chat/completions';
  const payload = {
    model: model || 'deepseek-chat',
    messages: [
      { role: 'system', content: '你是英文到中文的翻译，译文自然、准确、不加解释。只输出 JSON，不要多余文字。' },
      {
        role: 'user',
        content: `把下面 ${texts.length} 条英文逐条翻译成自然的中文。条数必须与输入一致，按顺序输出。\nJSON 格式：{"zh":["译文1","译文2"]}\n\n${JSON.stringify(texts, null, 0)}`,
      },
    ],
    temperature: 0.2,
    max_tokens: 2000,
    response_format: { type: 'json_object' },
  };
  const r = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120000),
  });
  const raw = await r.text();
  if (!r.ok) throw new Error('AI 翻译失败：' + raw.slice(0, 160));
  const data = JSON.parse(raw);
  const content = data?.choices?.[0]?.message?.content || '{}';
  let parsed;
  try { parsed = JSON.parse(content.replace(/^```(?:json)?|```$/g, '').trim()); } catch { throw new Error('AI 译文解析失败'); }
  const arr = Array.isArray(parsed?.zh) ? parsed.zh : null;
  if (!arr) throw new Error('AI 译文格式不对');
  return texts.map((_, i) => String(arr[i] || ''));
}

async function handleTranslate(req, res) {
  const body = await readJson(req);
  const texts = Array.isArray(body?.texts) ? body.texts.slice(0, 60).map((t) => String(t)) : [];
  if (!texts.length) return sendJson(res, 400, { error: '缺少要翻译的内容' });

  const key = req.headers['x-api-key'];
  const base = (req.headers['x-api-base'] || 'https://api.deepseek.com').replace(/\/+$/, '');
  const model = req.headers['x-api-model'] || 'deepseek-chat';

  if (key) {
    try {
      const zh = await translateAI(texts, key, base, model);
      return sendJson(res, 200, { zh, engine: 'ai' });
    } catch (e) {
      return sendJson(res, 502, { error: e.message || 'AI 翻译失败' });
    }
  }

  // 免费通道：并发 4，逐条翻
  const out = new Array(texts.length).fill('');
  const errors = [];
  let cursor = 0;
  async function worker() {
    while (cursor < texts.length) {
      const i = cursor++;
      try {
        out[i] = await translateFreeOne(texts[i]);
      } catch (e) {
        out[i] = '';
        if (errors.length < 2) errors.push(e.message);
      }
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  if (out.every((t) => !t)) return sendJson(res, 502, { error: errors[0] || '翻译暂时不可用' });
  return sendJson(res, 200, { zh: out, engine: 'free', warning: errors[0] || '' });
}

async function handleDict(req, res) {
  const body = await readJson(req);
  const word = String(body?.word || '').trim().slice(0, 40);
  if (!word) return sendJson(res, 400, { error: '缺少单词' });
  try {
    const r = await fetch(`https://dict.youdao.com/jsonapi?q=${encodeURIComponent(word)}`, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Mobile Safari/537.36',
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) throw new Error(`dict ${r.status}`);
    const j = await r.json();

    const sw = j?.simple?.word?.[0] || {};
    const phonetic = sw.usphone || sw.ukphone || '';

    const meanings = [];
    for (const w of j?.ec?.word || []) {
      for (const t of w.trs || []) {
        for (const tr of t.tr || []) {
          for (const line of tr?.l?.i || []) {
            const t2 = clean(line);
            if (t2) meanings.push(t2);
          }
        }
      }
    }

    const pairs = j?.blng_sents_part?.['sentence-pair'] || [];
    const examples = pairs.slice(0, 2).map((p) => ({
      en: clean(p.sentence || p['sentence-eng'] || ''),
      zh: clean(p['sentence-translation'] || ''),
    })).filter((e) => e.en);

    return sendJson(res, 200, { phonetic, meaning: meanings.join('；'), examples, source: 'youdao' });
  } catch (e) {
    return sendJson(res, 502, { error: '词典暂时查不到：' + (e.message || '网络问题') });
  }
}

/* ---------------- 语音代理 ---------------- */

const ttsCache = new Map(); // key -> {buf, at}
const TTS_CONF_PATH = path.join(__dirname, 'tts-config.json');
const FREE_VOICES = ['ErXwobaYiN019PkySvjV', 'EXAVITQu4vr4xnSDxMaL', 'pNInz6obpgDQGcFmaJgB'];
let ttsConf = { provider: 'local', key: '', voice: 'ErXwobaYiN019PkySvjV', model: 'eleven_turbo_v2_5' };

async function loadTtsConf() {
  try {
    const raw = await fs.readFile(TTS_CONF_PATH, 'utf8');
    ttsConf = { ...ttsConf, ...JSON.parse(raw) };
  } catch {}
}
function saveTtsConf() {
  fs.writeFile(TTS_CONF_PATH, JSON.stringify(ttsConf, null, 2)).catch(() => {});
}

async function handleTtsConfig(req, res) {
  if (req.method === 'GET') {
    return sendJson(res, 200, {
      provider: ttsConf.provider,
      hasKey: Boolean(ttsConf.key),
      voice: ttsConf.voice,
    });
  }
  const body = await readJson(req);
  if (!body) return sendJson(res, 400, { error: 'bad body' });
  if (typeof body.provider === 'string') ttsConf.provider = body.provider === 'elevenlabs' ? 'elevenlabs' : 'local';
  if (typeof body.key === 'string' && body.key.trim()) ttsConf.key = body.key.trim();
  if (typeof body.voice === 'string' && body.voice.trim()) ttsConf.voice = body.voice.trim();
  if (typeof body.model === 'string' && body.model.trim()) ttsConf.model = body.model.trim();
  saveTtsConf();
  sendJson(res, 200, { ok: true, provider: ttsConf.provider, hasKey: Boolean(ttsConf.key) });
}

async function elevenLabsTts(text, voiceOverride) {
  const voice = voiceOverride || ttsConf.voice;
  const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_128`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'xi-api-key': ttsConf.key,
      accept: 'audio/mpeg',
    },
    body: JSON.stringify({
      text,
      model_id: ttsConf.model || 'eleven_turbo_v2_5',
      voice_settings: { stability: 0.5, similarity_boost: 0.75, style: 0.0, use_speaker_boost: true },
    }),
    signal: AbortSignal.timeout(45000),
  });
  if (!r.ok) {
    const msg = await r.text().catch(() => '');
    const err = new Error(`elevenlabs ${r.status} ${msg.slice(0, 120)}`);
    err.status = r.status;
    err.detail = msg;
    throw err;
  }
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 800) throw new Error('elevenlabs empty');
  return buf;
}
const TTS_CACHE_MAX = 120;

async function handleTts(req, res) {
  const u = new URL(req.url, 'http://x');
  const text = (u.searchParams.get('text') || '').slice(0, 600).trim();
  const spd = u.searchParams.get('spd') || '3';
  if (!text) return sendText(res, 400, 'missing text');

  const key = `${spd}:${text}`;
  const hit = ttsCache.get(key);
  if (hit && Date.now() - hit.at < 86400000) {
    res.writeHead(200, {
      'content-type': hit.type || 'audio/mpeg',
      'content-length': hit.buf.length,
      'cache-control': 'public, max-age=86400',
    });
    return res.end(hit.buf);
  }

  // 0) 云端 ElevenLabs（填了 Key 才走）
  if (ttsConf.provider === 'elevenlabs' && ttsConf.key) {
    let ebuf = null;
    try {
      ebuf = await elevenLabsTts(text);
    } catch (e) {
      // 音色可能属于付费库：自动换一个免费可用的，并记住
      const paid = e.status === 402 || /paid_plan_required|library voice|Free users/i.test(e.detail || '');
      if (paid) {
        for (const v of FREE_VOICES) {
          if (v === ttsConf.voice) continue;
          try {
            ebuf = await elevenLabsTts(text, v);
            ttsConf.voice = v;
            saveTtsConf();
            break;
          } catch {}
        }
      }
    }
    if (ebuf) {
      ttsCache.set(key, { buf: ebuf, at: Date.now(), type: 'audio/mpeg' });
      res.writeHead(200, {
        'content-type': 'audio/mpeg',
        'content-length': ebuf.length,
        'cache-control': 'public, max-age=86400',
      });
      return res.end(ebuf);
    }
  }

  // 1) 本地神经语音（最自然，离线可用）
  try {
    const lr = await fetch(`http://127.0.0.1:3011/tts?text=${encodeURIComponent(text)}`, {
      signal: AbortSignal.timeout(30000),
    });
    if (lr.ok) {
      const lbuf = Buffer.from(await lr.arrayBuffer());
      if (lbuf.length > 1000) {
        ttsCache.set(key, { buf: lbuf, at: Date.now(), type: 'audio/wav' });
        res.writeHead(200, {
          'content-type': 'audio/wav',
          'content-length': lbuf.length,
          'cache-control': 'public, max-age=86400',
        });
        return res.end(lbuf);
      }
    }
  } catch {}

  // 2) 兜底：百度在线语音
  try {
    const r = await fetch(`https://fanyi.baidu.com/gettts?lan=en&text=${encodeURIComponent(text)}&spd=${spd}&source=web`, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Mobile Safari/537.36',
        referer: 'https://fanyi.baidu.com/',
        accept: 'audio/mpeg,*/*',
      },
      signal: AbortSignal.timeout(20000),
    });
    const buf = Buffer.from(await r.arrayBuffer());
    const type = r.headers.get('content-type') || '';
    if (!/audio/.test(type) || buf.length < 800) {
      return sendJson(res, 502, { error: '语音接口没返回音频' });
    }
    if (ttsCache.size > TTS_CACHE_MAX) {
      const oldest = [...ttsCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) ttsCache.delete(oldest[0]);
    }
    ttsCache.set(key, { buf, at: Date.now() });

    res.writeHead(200, {
      'content-type': 'audio/mpeg',
      'content-length': buf.length,
      'cache-control': 'public, max-age=86400',
    });
    res.end(buf);
  } catch (e) {
    sendJson(res, 502, { error: '语音服务不可用：' + (e.message || '') });
  }
}

/* ---------------- 数据同步 ---------------- */

const DATA_DIR = path.join(__dirname, 'data');
const SYNC_PATH = path.join(DATA_DIR, 'sync.json');
let syncState = { articles: [], words: [], collections: [], tombstones: {}, at: 0 };

async function loadSyncState() {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const raw = await fs.readFile(SYNC_PATH, 'utf8');
    syncState = { ...syncState, ...JSON.parse(raw) };
  } catch {}
}

async function persistSyncState() {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(SYNC_PATH, JSON.stringify(syncState));
  } catch {}
}

function mergeList(remoteList, incomingList, tombstones) {
  const map = new Map();
  for (const r of remoteList || []) if (r && r.id) map.set(r.id, r);
  for (const r of incomingList || []) {
    if (!r || !r.id) continue;
    const cur = map.get(r.id);
    if (!cur || (Number(r.updatedAt) || 0) >= (Number(cur.updatedAt) || 0)) map.set(r.id, r);
  }
  for (const [id, ts] of Object.entries(tombstones || {})) {
    const cur = map.get(id);
    if (cur && (Number(cur.updatedAt) || 0) <= Number(ts)) map.delete(id);
  }
  return [...map.values()];
}

async function handleSync(req, res) {
  if (req.method === 'GET') return sendJson(res, 200, syncState);

  const body = (await readJson(req)) || {};
  const tin = { ...(syncState.tombstones || {}), ...(body.tombstones || {}) };
  const tombstones = {};
  for (const [id, ts] of Object.entries(tin)) {
    tombstones[id] = Math.max(Number(ts) || 0, Number(tombstones[id]) || 0);
  }

  const articles = mergeList(syncState.articles, body.articles, tombstones);
  const words = mergeList(syncState.words, body.words, tombstones);
  const collections = mergeList(syncState.collections, body.collections, tombstones);

  syncState = { articles, words, collections, tombstones, at: Date.now() };
  await persistSyncState();
  return sendJson(res, 200, syncState);
}

/* ---------------- 文件导入：TXT / DOCX / PDF ---------------- */

function decodeText(buf) {
  const t = buf.toString('utf8');
  // 粗略判断是否乱码（GBK 之类），乱码就换 latin1 兜底
  const bad = (t.match(/\uFFFD/g) || []).length;
  return bad > t.length * 0.02 ? buf.toString('latin1') : t;
}

function docxToText(buf) {
  const AdmZip = require('adm-zip');
  const zip = new AdmZip(buf);
  const entry = zip.getEntry('word/document.xml');
  if (!entry) throw new Error('这个 docx 里没有正文');
  let xml = entry.getData().toString('utf8');
  xml = xml
    .replace(/<w:tab[^/]*\/>/g, '\t')
    .replace(/<w:br[^/]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeEntities(xml).replace(/\n{3,}/g, '\n\n').trim();
}

async function pdfToText(buf) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), useSystemFonts: true }).promise;
  const out = [];
  const pages = Math.min(doc.numPages, 60);
  for (let i = 1; i <= pages; i += 1) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    let line = '';
    for (const item of content.items) {
      if (item.str) line += item.str;
      if (item.hasEOL) { out.push(line.trim()); line = ''; }
    }
    if (line.trim()) out.push(line.trim());
    out.push('');
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function handleExtract(req, res) {
  const body = await readJson(req);
  const name = String(body?.name || 'file').toLowerCase();
  const b64 = String(body?.data || '');
  if (!b64) return sendJson(res, 400, { error: '没有收到文件' });
  const buf = Buffer.from(b64, 'base64');
  if (buf.length > 25 * 1024 * 1024) return sendJson(res, 400, { error: '文件太大了（上限 25MB）' });

  try {
    let text = '';
    if (name.endsWith('.txt') || name.endsWith('.md')) {
      text = decodeText(buf);
    } else if (name.endsWith('.docx')) {
      text = docxToText(buf);
    } else if (name.endsWith('.pdf')) {
      text = await pdfToText(buf);
    } else {
      return sendJson(res, 400, { error: '只支持 TXT / DOCX / PDF' });
    }

    text = text.replace(/\r/g, '').trim();
    if (text.replace(/\s/g, '').length < 20) {
      return sendJson(res, 422, {
        error: name.endsWith('.pdf')
          ? '这份 PDF 里没有可读文字（可能是扫描件），需要 OCR'
          : '文件里没读到内容',
      });
    }
    return sendJson(res, 200, { text, chars: text.length });
  } catch (e) {
    return sendJson(res, 500, { error: '解析失败：' + (e.message || e) });
  }
}

/* ---------------- 静态资源 ---------------- */

async function serveStatic(req, res) {
  let pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (pathname === '/') pathname = '/index.html';
  const filePath = path.join(PUBLIC, path.normalize(pathname).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC)) return sendText(res, 403, 'forbidden');
  try {
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(data);
  } catch {
    // 单页应用：未知路径回落到 index.html
    try {
      const html = await fs.readFile(path.join(PUBLIC, 'index.html'));
      res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-cache' });
      res.end(html);
    } catch {
      sendText(res, 404, 'not found');
    }
  }
}

/* ---------------- 基础 ---------------- */

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}
function sendText(res, code, text) {
  res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(text);
}
function readJson(req) {
  return new Promise((resolve) => {
    let buf = '';
    req.on('data', (c) => {
      buf += c;
      if (buf.length > 8 * 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      try { resolve(JSON.parse(buf || '{}')); } catch { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}

// 本地神经语音（Piper）：服务起来时一并拉起，失败不影响主服务
let ttsWorker = null;
function startTtsWorker() {
  try {
    ttsWorker = spawn('python3', [path.join(__dirname, 'tts_server.py')], { stdio: 'ignore', detached: false });
    ttsWorker.on('exit', () => { ttsWorker = null; });
    ttsWorker.on('error', () => { ttsWorker = null; });
  } catch {}
}
startTtsWorker();
loadTtsConf();
loadSyncState();

async function handleRequest(req, res) {
  const { pathname } = new URL(req.url, 'http://x');
  try {
    if (req.method === 'POST' && pathname === '/api/fetch') return handleFetchArticle(req, res);
    if (req.method === 'POST' && pathname === '/api/ai') return handleAi(req, res);
    if (req.method === 'POST' && pathname === '/api/dict') return handleDict(req, res);
    if (req.method === 'POST' && pathname === '/api/translate') return handleTranslate(req, res);
    if (pathname === '/api/health') return sendJson(res, 200, { ok: true, app: 'jingchuan-reading' });
    if (pathname === '/api/tts') return handleTts(req, res);
    if (pathname === '/api/sync') return handleSync(req, res);
    if (req.method === 'POST' && pathname === '/api/extract') return handleExtract(req, res);
    if (pathname === '/api/tts-config' && (req.method === 'POST' || req.method === 'GET')) return handleTtsConfig(req, res);
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res);
    return sendJson(res, 405, { error: 'method not allowed' });
  } catch (e) {
    return sendJson(res, 500, { error: '服务器出错：' + (e.message || e) });
  }
}

const server = http.createServer(handleRequest);
server.listen(PORT, HOST, () => {
  console.log(`[jingchuan-reading] http://${HOST}:${PORT}`);
});

// 本机 HTTPS：给平板安装 PWA 用（证书在 certs/）
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 3443);
try {
  const key = await fs.readFile(path.join(__dirname, 'certs', 'server.key'));
  const cert = await fs.readFile(path.join(__dirname, 'certs', 'server.crt'));
  https.createServer({ key, cert }, handleRequest).listen(HTTPS_PORT, HOST, () => {
    console.log(`[jingchuan-reading] https://${HOST}:${HTTPS_PORT}`);
  });
} catch {
  console.log('[jingchuan-reading] 未找到 HTTPS 证书，跳过 3443');
}
