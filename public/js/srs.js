// 复习排期：自适应（简化版 SM-2）
//
// 每个词有自己的 ease（难度系数），间隔按你答得怎么样伸缩：
//   忘了   → 回到 10 分钟后再来，ease 下调（本次复习末尾还会再出现一次）
//   模糊   → 间隔 ×1.4，ease 略降
//   记得   → 间隔 ×ease（第一次 1 天）
//   简单   → 间隔 ×ease×1.25，ease 上调
export const DAY = 86400000;
export const MIN = 60000;
export const RELEARN_MIN = 10;
const MAX_DAYS = 365;

export function newSrs(now = Date.now()) {
  return { ease: 2.5, interval: 0, reps: 0, lapses: 0, due: now, last: 0 };
}

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

export function gradeWord(srs, grade, now = Date.now()) {
  const s = { ...newSrs(now), ...(srs || {}) };
  let ease = clamp(Number(s.ease) || 2.5, 1.3, 3.0);
  let interval = Math.max(0, Number(s.interval) || 0);
  let reps = Math.max(0, Number(s.reps) || 0);
  let lapses = Math.max(0, Number(s.lapses) || 0);

  if (grade <= 0) {
    lapses += 1;
    reps = 0;
    ease = Math.max(1.3, ease - 0.2);
    const mins = RELEARN_MIN;
    return {
      ease: Math.round(ease * 100) / 100,
      interval: mins / 1440,
      reps,
      lapses,
      last: now,
      due: now + mins * MIN,
      relearn: true,
    };
  }

  if (grade === 1) {
    reps += 1;
    interval = interval < 1 ? 1 : interval * 1.4;
    ease = Math.max(1.3, ease - 0.15);
  } else if (grade === 2) {
    reps += 1;
    interval = interval < 1 ? 1 : interval * ease;
  } else {
    reps += 1;
    interval = interval < 1 ? 3 : interval * ease * 1.25;
    ease = Math.min(3.0, ease + 0.1);
  }

  interval = Math.min(interval, MAX_DAYS);
  return {
    ease: Math.round(ease * 100) / 100,
    interval: Math.round(interval * 100) / 100,
    reps,
    lapses,
    last: now,
    due: now + Math.max(interval, 10 / 1440) * DAY,
  };
}

export function isDue(srs, now = Date.now()) {
  return !srs || !srs.due || srs.due <= now;
}

export function humanInterval(srs) {
  if (!srs) return '现在';
  const d = Number(srs.interval) || 0;
  if (d <= 0) return '现在';
  if (d < 1) return `${Math.max(1, Math.round(d * 24 * 60))} 分钟后`;
  if (d < 30) return `${Math.round(d)} 天后`;
  return `${Math.round(d / 30)} 个月后`;
}

// 间隔落在哪个档，用于数据页的分布图
export const INTERVAL_BUCKETS = [
  { label: '未复习', test: (w) => !w.srs || (w.srs.reps || 0) === 0 },
  { label: '1天', test: (w) => w.srs && w.srs.reps > 0 && (w.srs.interval || 0) <= 1.5 },
  { label: '3天', test: (w) => w.srs && w.srs.interval > 1.5 && w.srs.interval <= 3.5 },
  { label: '1周', test: (w) => w.srs && w.srs.interval > 3.5 && w.srs.interval <= 8 },
  { label: '1月', test: (w) => w.srs && w.srs.interval > 8 && w.srs.interval <= 32 },
  { label: '更久', test: (w) => w.srs && w.srs.interval > 32 },
];
