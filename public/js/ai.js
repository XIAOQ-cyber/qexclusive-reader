// 大模型调用：所有请求走本机服务端代理，避免跨域、也避免密钥暴露在第三方页面
const cfg = { apiKey: '', apiBase: 'https://api.deepseek.com', model: 'deepseek-chat' };

export function setAIConfig(c) {
  if (!c) return;
  if (typeof c.apiKey === 'string') cfg.apiKey = c.apiKey.trim();
  if (c.apiBase) cfg.apiBase = c.apiBase.trim();
  if (c.model) cfg.model = c.model.trim();
}
export function hasKey() {
  return Boolean(cfg.apiKey);
}
export function getModel() {
  return cfg.model;
}

export class AIError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code || 'AI_ERROR';
  }
}

function stripFence(s) {
  let t = String(s).trim();
  const fence = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) t = fence[1].trim();
  const first = t.indexOf('{');
  const last = t.lastIndexOf('}');
  if (first > 0 || last < t.length - 1) {
    if (first >= 0 && last > first) t = t.slice(first, last + 1);
  }
  return t;
}

function endpointOf() {
  const base = cfg.apiBase.replace(/\/+$/, '');
  return /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`;
}

// 直连模型（服务没开时用；DeepSeek 允许网页直接调用）
async function postDirect(body) {
  const resp = await fetch(endpointOf(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify(body),
  });
  const raw = await resp.text();
  let data = null;
  try { data = JSON.parse(raw); } catch {}
  if (!resp.ok) {
    const msg = data?.error?.message || raw.slice(0, 200) || `HTTP ${resp.status}`;
    throw new AIError(`AI 返回错误：${msg}`, 'HTTP');
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new AIError('AI 没有返回内容', 'EMPTY');
  return content;
}

// 走本机服务（有服务时优先，避免浏览器跨域差异）
async function postProxy(body) {
  const resp = await fetch('/api/ai', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': cfg.apiKey,
      'x-api-base': cfg.apiBase,
    },
    body: JSON.stringify(body),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new AIError(data.error || `AI 请求失败（${resp.status}）`, 'HTTP');
  return data.content || '';
}

export async function chat({ system, user, json = true, temperature = 0.3, maxTokens = 1200 }) {
  if (!hasKey()) throw new AIError('还没填 API Key，请到「设置」里填写', 'NO_KEY');

  const body = {
    model: cfg.model,
    messages: [
      ...(system ? [{ role: 'system', content: system }] : []),
      { role: 'user', content: user },
    ],
    temperature,
    max_tokens: maxTokens,
  };
  if (json) body.response_format = { type: 'json_object' };

  let content = '';
  try {
    content = await postProxy(body);
  } catch (e) {
    if (e.code === 'HTTP') throw e;          // 服务在跑，只是模型报错：直接抛
    content = await postDirect(body);        // 服务不在（离线/没启动）：直连
  }

  if (!json) return content;
  try {
    return JSON.parse(stripFence(content));
  } catch {
    throw new AIError('AI 返回的内容没能解析，请再试一次', 'PARSE');
  }
}

/* ---------- 具体任务 ---------- */

const SYS_DICT = `你是一位为中文母语的英语学习者服务的词典编辑，风格准确、简洁、克制。
只输出 JSON，不要输出任何解释文字。字段缺失就用空字符串，不要省略字段。`;

export async function lookupWord(word, context) {
  const prompt = `词条：${word}
它出现的原句：${context || '（无）'}

请结合原句的语境，输出这个单词在句中的准确含义。JSON 结构：
{
  "word": "原形单词（小写，动词还原、名词还原单复数）",
  "phonetic": "英式或美式音标，带斜杠，如 /ˈbʌfələʊ/",
  "pos": "词性中文，如 名词 / 动词 / 形容词",
  "meaning": "中文释义，1 句，说清在句中的意思，可为与语境相关的义项",
  "meaning_en": "英文释义，1 句，简单英语",
  "examples": [{"en": "例句", "zh": "中文翻译"}],
  "culture": "如果这个词有文化背景、常见搭配或易混点，写 1-2 句；没有就空字符串",
  "note": "一句话的学习提示，例如记忆方法、常见误区；没有就空字符串"
}
examples 给 1 条即可，必须用得上这个词。`;

  const r = await chat({ system: SYS_DICT, user: prompt, maxTokens: 900 });
  return normalizeWord(r, word);
}

function normalizeWord(r, fallbackWord) {
  const obj = r && typeof r === 'object' ? r : {};
  const examples = Array.isArray(obj.examples)
    ? obj.examples
        .map((e) => (typeof e === 'string' ? { en: e, zh: '' } : { en: e?.en || '', zh: e?.zh || '' }))
        .filter((e) => e.en)
    : [];
  return {
    word: String(obj.word || fallbackWord || '').trim(),
    phonetic: String(obj.phonetic || '').trim(),
    pos: String(obj.pos || '').trim(),
    meaning: String(obj.meaning || obj.meaning_zh || '').trim(),
    meaning_en: String(obj.meaning_en || obj.meaningEn || '').trim(),
    examples,
    culture: String(obj.culture || '').trim(),
    note: String(obj.note || '').trim(),
  };
}

const SYS_SENT = `你是一位英语精读老师，为中文母语的学习者拆解句子。讲解要清楚、分层、不啰嗦。
只输出 JSON，不要输出任何多余文字。`;

export async function analyzeSentence(sentence) {
  const prompt = `句子：${sentence}

请输出 JSON：
{
  "translation": "自然的中文翻译",
  "structure": "用 / 或 + 拆出主谓宾、从句等成分，一行写清骨架",
  "grammar": ["逐条讲解语法点，每条一句，2-4 条"],
  "notes": ["值得记住的搭配、句型或易错点，0-3 条"]
}`;
  const r = await chat({ system: SYS_SENT, user: prompt, maxTokens: 1100 });
  return {
    translation: String(r?.translation || '').trim(),
    structure: String(r?.structure || '').trim(),
    grammar: Array.isArray(r?.grammar) ? r.grammar.map(String).filter(Boolean) : [],
    notes: Array.isArray(r?.notes) ? r.notes.map(String).filter(Boolean) : [],
  };
}

export async function summarizeArticle(title, text) {
  const prompt = `文章标题：${title}
正文（可能被截断）：
${text.slice(0, 6000)}

请输出 JSON：
{
  "summary": "全文中文摘要，3-4 句",
  "level": "难度估计，如 CEFR B2 / 大学四级水平",
  "keywords": ["5 个关键表达"]
}`;
  const r = await chat({ system: SYS_SENT, user: prompt, maxTokens: 900 });
  return {
    summary: String(r?.summary || '').trim(),
    level: String(r?.level || '').trim(),
    keywords: Array.isArray(r?.keywords) ? r.keywords.map(String).filter(Boolean) : [],
  };
}

/* ---------- 阅读练习 ---------- */

const SYS_QUIZ = `你是英语考试的命题与解析助手，服务对象是把「阅读材料 + 阅读理解题」整段粘进来的中文母语学习者。
你的活儿是把题目从材料里准确拆出来，并且（材料没给答案时）自己作答。
只输出 JSON，不要任何多余文字。`;

export async function extractQuiz(text) {
  const body = String(text).slice(0, 12000);
  const prompt = `下面是用户导入的一段材料，可能是一份英语试卷的片段：一篇阅读理解 + 后面的选择题（常见格式：题号 11. 12. 13.、选项 A. B. C. D.，有的材料选项是左右两栏排版、换行顺序可能是 A/C 在一栏、B/D 在另一栏）。

先判断材料类型：
- 如果正文里有编号空格，后面集中列出选项 → 这是**完形填空**
- 否则是**阅读理解**（每题一段题干 + 四个选项）

常见的完形填空格式（都要能认）：
- 空格写法：__5__ 、___5___ 、_5_ 、(5)、5.____
- 选项写法：一行四列，如 "1. A. students   B. teachers   C. parents   D. writers"；也可能每行一个选项、或 A) / A、 这种
- 空格编号与选项编号通常一一对应；如果材料只印了后半段（比如正文从第 5 空开始），就只提取能对上号的空
- **选项旁边的手写字母／勾画是学生的作答痕迹，不是标准答案，也不许混进选项文字里**

请做三件事：
1. 抽出正文段落（去掉选项列表、答案、页眉页脚、卷面编号、手写标记），完形填空要**保留文章里的空格位置**，用 ___序号___ 标出
2. 把题目找出来，按出现顺序从 1 开始编号
3. 材料没给标准答案时，你自己作答，并写清解析

输出 JSON：
{
  "hasQuiz": true 或 false,
  "kind": "cloze 或 reading",
  "passage": "纯正文，段落之间用 \\n\\n 分隔",
  "questions": [
    {
      "no": 11,
      "type": "主旨题 / 细节题 / 词义猜测 / 推理题 / 态度题 之一",
      "stem": "题干原文（英文，保留 ____ 这样的填空标记，去掉题号）",
      "options": ["A 选项文本", "B 选项文本", "C 选项文本", "D 选项文本"],
      "answer": 0,
      "explanation": "中文解析：为什么选它，其他选项错在哪，点一句原文依据"
    }
  ]
}

要求：
- options 必须是 A、B、C、D 的原顺序（如果是多列排版导致顺序被打乱，按字母重新排好）
- 完形填空的 stem 留空字符串，用 no 表示空号
- options 里不要带 "A." "B)" "(C)" 这类前缀
- no 按出现顺序从 1 开始编号
- answer 是 0-3 的下标
- 题干和选项保持英文原样，不要翻译
- 解析用中文，2-3 句，必须引用原文线索
- 材料里没有任何题目时，hasQuiz 设为 false，questions 为空数组

材料如下：
"""
${body}
"""`;
  const r = await chat({ system: SYS_QUIZ, user: prompt, maxTokens: 3000, temperature: 0.2 });
  return normalizeQuiz(r);
}

export function normalizeQuiz(r) {
  const obj = r && typeof r === 'object' ? r : {};
  const raw = Array.isArray(obj.questions) ? obj.questions : [];
  const kind = String(obj.kind || '').toLowerCase() === 'cloze' ? 'cloze' : 'reading';

  const questions = raw
    .map((q, idx) => {
      const rawOptions = Array.isArray(q?.options) ? q.options.map(String) : [];

      // 选项可能是 A/B/C/D 前缀，也可能因为双栏排版顺序被打乱：先按字母排，再去前缀
      const parsed = rawOptions.map((text, i) => {
        const m = text.match(/^\s*\(?([A-Da-d])[.):、．]\s*/);
        return { letter: m ? m[1].toUpperCase() : String.fromCharCode(65 + i), text: m ? text.slice(m[0].length).trim() : text.trim() };
      });
      const sorted = parsed.slice().sort((a, b) => a.letter.localeCompare(b.letter));
      const options = sorted.map((o) => o.text).filter(Boolean);

      // answer 可能是下标，也可能是字母
      let answer = Number(q?.answer);
      if (!Number.isInteger(answer)) {
        const letter = String(q?.answer || '').trim().toUpperCase().slice(0, 1);
        answer = 'ABCD'.indexOf(letter);
      }
      if (!Number.isInteger(answer) || answer < 0 || answer >= options.length) answer = 0;

      const num = Number(q?.no);
      return {
        no: kind === 'cloze' && Number.isFinite(num) && num > 0 ? Math.round(num) : idx + 1,
        type: String(q?.type || '细节题'),
        stem: String(q?.stem || '').replace(/^\s*\d+[.)、．]\s*/, '').trim(),
        options,
        answer,
        explanation: String(q?.explanation || '').trim(),
      };
    })
    .filter((q) => q.options.length >= 2 && (kind === 'cloze' || q.stem));

  return {
    hasQuiz: Boolean(obj.hasQuiz) && questions.length > 0,
    kind,
    passage: String(obj.passage || '').trim(),
    questions,
  };
}

const SYS_ANALYZE = `你是英语阅读老师，正在批改学生的选择题并写讲评。讲评要具体、承认不确定、不空泛。
只输出 JSON。`;

export async function analyzeQuiz({ passage, questions, answers }) {
  const rows = questions.map((q, i) => ({
    no: i + 1,
    type: q.type,
    stem: q.stem,
    options: q.options,
    correct: q.answer,
    user: answers[i] ?? null,
    ok: answers[i] === q.answer,
  }));
  const wrong = rows.filter((r) => !r.ok);
  const prompt = `文章（节选）：
${String(passage).slice(0, 4000)}

题目与作答情况：
${JSON.stringify(rows)}

学生答对 ${rows.length - wrong.length}/${rows.length} 题。

请写一份讲评，输出 JSON：
{
  "overall": "总体判断，2-3 句，说他读得怎么样、错在哪一类题",
  "issues": ["针对每道错题说清错因，格式：第N题：…", "…"],
  "weakness": "一句话指出最核心的薄弱点",
  "actions": ["2-3 条具体可执行的建议"],
  "vocab": ["从文章里挑 3-5 个值得记的词或短语"]
}
要求：最多 3 条 issues，别复述题干，直接说错因和原文依据。`;
  const r = await chat({ system: SYS_ANALYZE, user: prompt, maxTokens: 1200, temperature: 0.4 });
  return {
    overall: String(r?.overall || '').trim(),
    issues: Array.isArray(r?.issues) ? r.issues.map(String).filter(Boolean) : [],
    weakness: String(r?.weakness || '').trim(),
    actions: Array.isArray(r?.actions) ? r.actions.map(String).filter(Boolean) : [],
    vocab: Array.isArray(r?.vocab) ? r.vocab.map(String).filter(Boolean) : [],
  };
}

// 翻译兜底：本机服务不可用时，直接用模型翻
export async function translateWithAI(texts) {
  const r = await chat({
    system: '你是英文到中文的翻译，译文自然、准确、不加解释。只输出 JSON。',
    user: `把下面 ${texts.length} 条英文逐条翻译成自然的中文，条数一致，按顺序输出。\nJSON：{"zh":["译文1","译文2"]}\n\n${JSON.stringify(texts)}`,
    json: true,
    temperature: 0.2,
    maxTokens: 2000,
  });
  const arr = Array.isArray(r?.zh) ? r.zh : [];
  return texts.map((_, i) => String(arr[i] || ''));
}

/* ---------- 用词写作 ---------- */

const SYS_WRITE = `你是一位英语写作教练，为中文母语学习者出题与批改。要求具体、克制、不空泛。
只输出 JSON。`;

export async function buildWritingTask({ words, level, mode = 'essay' }) {
  const prompt = `请为 CEFR ${level} 水平的中国学习者出一道英文写作题。

必须用上的词（来自他的生词本）：${JSON.stringify(words)}
形式：${mode === 'sentence' ? '句子写作（3-5 句一段话）' : '短文写作'}

要求：
- 题目贴近生活或学习场景，别太抽象
- 必须用上全部给定单词，并且是自然的用法
- **不限制篇幅**：不设最少字数，也不设上限，写多长由内容和用词需要决定
- 难度只影响句子结构的复杂度和表达深度，不影响字数
- 给出中文提示，说明写作角度和这几词该怎么串起来

输出 JSON：
{
  "title_en": "英文题目",
  "title_zh": "中文题目",
  "brief": "2-3 句中文说明：要写什么、从哪个角度、这几个词可以怎么用上",
  "must_use": ["词1","词2"]
}`;
  const r = await chat({ system: SYS_WRITE, user: prompt, maxTokens: 900, temperature: 0.7 });
  return {
    title_en: String(r?.title_en || 'Writing task'),
    title_zh: String(r?.title_zh || ''),
    brief: String(r?.brief || ''),
    must_use: Array.isArray(r?.must_use) && r.must_use.length ? r.must_use.map(String) : words,
  };
}

export async function gradeWriting({ task, text, level }) {
  const prompt = `批改下面这篇 CEFR ${level} 水平的英文写作。

题目：${task.title_en}
必须用上的词：${JSON.stringify(task.must_use)}
学生作文：
"""
${text}
"""

输出 JSON：
{
  "score": 0-100 的整数,
  "level_est": "估计的实际水平，如 B1+ / B2",
  "summary": "2-3 句中文总评：表达是否清楚、结构怎样、最该改什么",
  "corrections": [{"original": "原文片段", "suggestion": "改写", "reason": "中文说明，一句话"}],
  "vocab": [{"word": "给定词", "used": true/false, "ok": true/false, "comment": "用法点评"}],
  "polish": "润色后的完整英文版本（不要改得超出学生水平太多）",
  "next": "一句话建议下一步练什么"
}

要求：corrections 最多 5 条，只挑真问题；vocab 覆盖所有给定词，没用上的标 used:false；不要因为篇幅长短扣分，只看是否把词用对、用顺。`;
  const r = await chat({ system: SYS_WRITE, user: prompt, maxTokens: 1600, temperature: 0.3 });
  return {
    score: Math.max(0, Math.min(100, Number(r?.score) || 0)),
    level_est: String(r?.level_est || ''),
    summary: String(r?.summary || ''),
    corrections: Array.isArray(r?.corrections) ? r.corrections.filter((c) => c && c.original) : [],
    vocab: Array.isArray(r?.vocab) ? r.vocab.filter((v) => v && v.word) : [],
    polish: String(r?.polish || ''),
    next: String(r?.next || ''),
  };
}

// 文章没带题时，让模型现场出题（四六级风格）
export async function generateQuiz(text) {
  const body = String(text).slice(0, 10000);
  const prompt = `请根据下面这篇文章，出 5 道英语阅读理解单选题（每题 4 个选项）。

文章：
"""
${body}
"""

要求：
- 题型分布：主旨 1 题、细节 2 题、词义猜测 1 题、推理 1 题
- 所有题目必须能只靠这篇文章作答，不要考文章没提的内容
- 题干和选项用英文，保持考试风格；解析用中文
- 4 个选项里只有一个正确答案，干扰项要"看起来合理但原文没依据"
- 按出现顺序从 1 开始编号

输出 JSON：
{
  "questions": [
    {
      "no": 1,
      "type": "主旨题 / 细节题 / 词义猜测 / 推理题 之一",
      "stem": "题干",
      "options": ["A 选项", "B 选项", "C 选项", "D 选项"],
      "answer": 0,
      "explanation": "中文解析：为什么选它，其他选项错在哪，点一句原文依据"
    }
  ]
}`;
  const r = await chat({ system: SYS_QUIZ, user: prompt, maxTokens: 2600, temperature: 0.5 });
  return normalizeQuiz({ hasQuiz: true, questions: r?.questions || [] });
}

// 用给定单词生成一篇范文（不是让用户写）
export async function composeEssay({ words, level }) {
  const prompt = `请用下面这些英文单词写一篇 CEFR ${level} 水平的英文短文。

必须自然用上全部单词：${JSON.stringify(words)}
要求：
- 用词要自然，不要像在凑词；如果实在难塞，可以调整词形（时态、单复数）
- **不限制篇幅**：不设最少字数也不设上限，该多长就多长，只要把词用顺
- 难度只影响句子结构和用词深度，不影响字数
- 主题自选贴近生活或学习的内容，但必须让这些词都能用上
- 段落不要太长

输出 JSON：
{
  "title": "英文标题",
  "essay": "英文正文，段落之间用 \\n\\n 分隔",
  "translation": "整篇的中文译文",
  "notes": [{"word": "给定词", "usage": "一句话说明它在这篇里的用法"}]
}`;
  const r = await chat({
    system: '你是英语写作老师，擅长用指定词汇写出自然、地道的范文。只输出 JSON。',
    user: prompt,
    maxTokens: 1600,
    temperature: 0.7,
  });
  const notes = Array.isArray(r?.notes)
    ? r.notes.filter((n) => n && n.word).map((n) => ({ word: String(n.word), usage: String(n.usage || '') }))
    : [];
  return {
    title: String(r?.title || 'A short piece'),
    essay: String(r?.essay || '').trim(),
    translation: String(r?.translation || '').trim(),
    notes,
  };
}

// 整理导入的正文：去噪、修断行，不改写内容
export async function tidyArticle(text) {
  const body = String(text).slice(0, 12000);
  const prompt = `下面是从 PDF/DOCX 或网页里提取出来的英文正文，格式可能很乱。请整理成干净、可阅读的正文。

要求：
- 去掉页眉、页脚、页码、目录行、脚注编号、乱码字符
- 修复被硬换行截断的句子（把同一句的断行接回去）
- 保留原有段落划分；如果原文没有分段，按内容合理分段
- **不要改写、翻译、缩写或增删内容**，只做排版和去噪
- 保留原有的标点和大小写

只输出 JSON：{"text": "整理后的正文，段落之间用 \\n\\n 分隔"}

原文：
"""
${body}
"""`;
  const r = await chat({
    system: '你是文本整理助手，只做排版与去噪，绝不改写内容。只输出 JSON。',
    user: prompt,
    maxTokens: 4000,
    temperature: 0.1,
  });
  const out = String(r?.text || '').trim();
  if (!out) throw new Error('AI 没有返回整理结果');
  return out;
}
