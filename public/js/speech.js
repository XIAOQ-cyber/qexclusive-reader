// 发音：单词用有道真人音，句子用百度语音合成，失败回退系统 TTS
let voice = null;
let primed = false;
let currentAudio = null;
let playToken = 0;

const opts = { accent: 'us', rate: 0.95 };

export function setSpeechOptions(o = {}) {
  if (o.accent === 'uk' || o.accent === 'us') opts.accent = o.accent;
  if (Number.isFinite(Number(o.rate))) opts.rate = Math.min(1.4, Math.max(0.5, Number(o.rate)));
}

export function getSpeechOptions() {
  return { ...opts };
}

function pickVoice() {
  const voices = window.speechSynthesis?.getVoices() || [];
  if (!voices.length) return null;
  const score = (v) => {
    let s = 0;
    if (/^en[-_]/i.test(v.lang)) s += 10;
    if (/en[-_]US/i.test(v.lang)) s += 4;
    if (/en[-_]GB/i.test(v.lang)) s += 3;
    if (/google|samsung|microsoft|natural|neural/i.test(v.name)) s += 2;
    if (v.localService) s += 1;
    return s;
  };
  return voices.slice().sort((a, b) => score(b) - score(a))[0] || null;
}

export function primeVoices() {
  if (primed || !('speechSynthesis' in window)) return;
  primed = true;
  window.speechSynthesis.getVoices();
  window.speechSynthesis.onvoiceschanged = () => { voice = pickVoice(); };
  voice = pickVoice();
}

export function canSpeak() {
  return 'speechSynthesis' in window;
}

function wordUrl(text) {
  const type = opts.accent === 'uk' ? 1 : 2;
  return `https://dict.youdao.com/dictvoice?type=${type}&audio=${encodeURIComponent(text)}`;
}

function sentenceUrl(text) {
  const spd = opts.rate < 0.85 ? 2 : opts.rate > 1.15 ? 4 : 3;
  // 走本机代理：由服务器去取音频，避开浏览器 referer 被拒的问题
  return `/api/tts?spd=${spd}&text=${encodeURIComponent(text)}`;
}

function sentenceUrlDirect(text) {
  const spd = opts.rate < 0.85 ? 2 : opts.rate > 1.15 ? 4 : 3;
  return `https://fanyi.baidu.com/gettts?lan=en&text=${encodeURIComponent(text)}&spd=${spd}&source=web`;
}

function speakLocal(text, rate = opts.rate) {
  if (!canSpeak()) return false;
  const synth = window.speechSynthesis;
  synth.cancel();
  if (!voice) voice = pickVoice();
  const u = new SpeechSynthesisUtterance(String(text));
  u.lang = voice?.lang || 'en-US';
  if (voice) u.voice = voice;
  u.rate = rate;
  u.pitch = 1;
  synth.speak(u);
  return true;
}

function playUrl(url, rate) {
  return new Promise((resolve, reject) => {
    const audio = new Audio();
    // 关键：不带 referer，否则接口会把请求判为非法，只返回网页而不是音频
    audio.referrerPolicy = 'no-referrer';
    audio.preload = 'auto';
    audio.src = url;
    audio.playbackRate = Math.min(1.5, Math.max(0.6, rate));
    currentAudio = audio;
    audio.addEventListener('ended', () => resolve(true), { once: true });
    audio.addEventListener('error', () => reject(new Error('audio error')), { once: true });
    audio.play().catch(reject);
  });
}

function splitChunks(text, size = 280) {
  const clean = String(text).replace(/\s+/g, ' ').trim();
  if (clean.length <= size) return [clean];
  const parts = [];
  let buf = '';
  for (const sent of clean.split(/(?<=[.!?…])\s+/)) {
    if ((buf + ' ' + sent).trim().length > size && buf) {
      parts.push(buf.trim());
      buf = sent;
    } else {
      buf = (buf ? `${buf} ` : '') + sent;
    }
  }
  if (buf.trim()) parts.push(buf.trim());
  return parts;
}

// 统一朗读入口
export async function speak(text, rate = opts.rate) {
  const t = String(text || '').trim();
  if (!t) return false;
  stopSpeak();
  const token = playToken;

  const words = t.split(/\s+/).filter(Boolean);
  const isWord = words.length <= 2 && t.length <= 40;

  const chunks = isWord ? [t] : splitChunks(t, 280);
  let played = false;

  for (const chunk of chunks) {
    if (token !== playToken) return true;
    const url = isWord ? wordUrl(chunk) : sentenceUrl(chunk);
    try {
      await playUrl(url, rate);
      played = true;
    } catch (e) {
      if (token !== playToken) return true;
      // 代理不通（比如离线打开）时，退一步直连，再不行交回系统
      try {
        await playUrl(sentenceUrlDirect(chunk), rate);
        played = true;
      } catch (e2) {
        if (token !== playToken) return true;
        speakLocal(chunk, rate);
        return true;
      }
    }
  }
  return played;
}

export function stopSpeak() {
  playToken += 1;
  if (currentAudio) {
    try { currentAudio.pause(); } catch {}
    currentAudio = null;
  }
  if (canSpeak()) window.speechSynthesis.cancel();
}
