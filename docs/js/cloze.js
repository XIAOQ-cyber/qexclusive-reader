// 完形填空本地解析：不依赖大模型，按固定格式拆出原文与选项
// 支持：A. xx B. xx C. xx D. xx（一行四列，可带题号/项目符号）

const OPT_LINE = /^\s*(?:[*•·-]\s*)?(?:(\d+)\s*[.)、．]\s*)?A\s*[.、)．]\s*(.+?)\s+B\s*[.、)．]\s*(.+?)\s+C\s*[.、)．]\s*(.+?)\s+D\s*[.、)．]\s*(.+?)\s*$/i;

const HEADING = /^\s*(?:#{1,6}\s*)?(?:[一二三四五六七八九十]+[、.]|第[一二三四五六七八九十]+[部分节]|完形填空|选择题|阅读理解|单项选择).{0,40}$/;

export function parseCloze(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const passageLines = [];
  const groups = [];
  let sawOptions = false;

  for (const line of lines) {
    const t = line.trim();
    if (!t) {
      if (!sawOptions) passageLines.push('');
      continue;
    }
    const m = t.match(OPT_LINE);
    if (m) {
      sawOptions = true;
      groups.push({
        no: m[1] ? Number(m[1]) : null,
        options: [m[2], m[3], m[4], m[5]].map((s) => s.trim()),
      });
      continue;
    }
    if (HEADING.test(t)) continue;
    if (!sawOptions) passageLines.push(t);
  }

  // 题干里得真有空格，否则不是完形
  const passage = passageLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const blankMatches = passage.match(/_{2,}\s*\d+\s*_{2,}|_{1,}\d+_{1,}|\(\d+\)\s*_{2,}|\d+\s*[.、]\s*_{2,}/g) || [];
  if (groups.length < 4 || blankMatches.length < 3) return null;

  const questions = groups.map((g, i) => ({
    no: g.no || i + 1,
    type: '',
    stem: '',
    options: g.options,
    answer: -1,
    explanation: '',
  }));

  return { passage, questions, answersKnown: false };
}
