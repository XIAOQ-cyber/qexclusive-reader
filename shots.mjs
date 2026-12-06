import pw from '/tmp/pw/node_modules/playwright-core/index.js';
const { chromium } = pw;
import fs from 'node:fs';

const EXE = '/root/.cache/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-linux-arm64/chrome-headless-shell';
const OUT = '/root/workspace/english-reader/shots';
fs.mkdirSync(OUT, { recursive: true });

const SAMPLE = `The Buffalo buffalo
Buffalo buffalo Buffalo buffalo buffalo buffalo Buffalo buffalo.

The phrase is a grammatically valid sentence in American English, used as an example of how homonyms and homophones can be used to create complicated linguistic constructs. It has been discussed in literature since 1972.

The sentence is often used to demonstrate the complexity of natural language parsing. It exploits the fact that the word buffalo can be a noun, a verb, and a city name.

Crazy Buffalo bulls from the city of Buffalo, New York, that other Buffalo bulls bully, themselves bully other Buffalo bulls. This reading requires a great deal of context to be understood.

The example has been cited by linguists as evidence that English syntax is far more intricate than casual speakers assume.`;

const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 393, height: 852 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

await page.goto('http://127.0.0.1:3000/', { waitUntil: 'networkidle' });
await page.waitForTimeout(600);
await page.screenshot({ path: `${OUT}/01-home-empty.png` });

// 导入弹窗
await page.click('[data-act="open-import"]');
await page.waitForTimeout(400);
await page.screenshot({ path: `${OUT}/02-import.png` });

await page.fill('#impTitle', 'Buffalo buffalo buffalo');
await page.fill('#impText', SAMPLE);
await page.click('#impGo');
await page.waitForTimeout(900);
await page.screenshot({ path: `${OUT}/03-reader.png` });

// 点一个词
await page.click('.reader .w >> nth=4');
await page.waitForTimeout(2500);
await page.screenshot({ path: `${OUT}/04-word-sheet.png` });

// 直接写词库数据，验证词汇/复习/数据页
const seeded = await page.evaluate(async () => {
  const open = () => new Promise((res, rej) => { const r = indexedDB.open('jingchuan-reading'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const db = await open();
  const words = [
    ['intricate', '/ˈɪntrɪkət/', '形容词', '错综复杂的；精细的', 'Something intricate has many small parts arranged in a complicated way.', 'The example has been cited by linguists as evidence that English syntax is far more intricate than casual speakers assume.'],
    ['homonym', '/ˈhɒmənɪm/', '名词', '同形异义词', 'A word that is spelled or pronounced the same as another but has a different meaning.', 'The phrase exploits homonyms and homophones to create complicated constructs.'],
    ['parse', '/pɑːz/', '动词', '解析（句子结构）', 'To analyse a sentence into its grammatical parts.', 'The sentence demonstrates the complexity of natural language parsing.'],
    ['bull', '/bʊl/', '名词', '公牛；也可作动词，指欺负、威吓', 'A male cow; as a verb, to bully or intimidate.', 'Other Buffalo bulls bully these bulls.'],
  ];
  await new Promise((res, rej) => {
    const tx = db.transaction('words', 'readwrite');
    const st = tx.objectStore('words');
    words.forEach(([w, ph, pos, mean, men, ctx], i) => {
      st.put({
        id: w, display: w, phonetic: ph, pos, meaning: mean, meaning_en: men,
        examples: [], culture: '', note: '', context: ctx,
        articleId: '', articleTitle: '', status: i === 0 ? 'learning' : 'new',
        createdAt: Date.now() - i * 86400000,
        srs: { ease: 2.5, interval: i === 0 ? 3 : 0, due: Date.now() - 1000, reps: i === 0 ? 2 : 0, lapses: 0, last: Date.now() - 86400000 },
        history: i === 0 ? [{ at: Date.now() - 86400000, g: 2 }] : [],
      });
    });
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
  });
  return words.length;
});
console.log('seeded', seeded);
await page.reload({ waitUntil: 'networkidle' });
await page.waitForTimeout(400);

await page.goto('http://127.0.0.1:3000/#/read', { waitUntil: 'networkidle' });
await page.waitForTimeout(500);
await page.screenshot({ path: `${OUT}/05-home-list.png` });

await page.goto('http://127.0.0.1:3000/#/vocab', { waitUntil: 'networkidle' });
await page.waitForTimeout(500);
await page.screenshot({ path: `${OUT}/06-vocab.png` });

await page.goto('http://127.0.0.1:3000/#/review', { waitUntil: 'networkidle' });
await page.waitForTimeout(500);
await page.screenshot({ path: `${OUT}/07-review-front.png` });
await page.click('[data-act="reveal"]');
await page.waitForTimeout(400);
await page.screenshot({ path: `${OUT}/08-review-back.png` });

await page.goto('http://127.0.0.1:3000/#/stats', { waitUntil: 'networkidle' });
await page.waitForTimeout(500);
await page.screenshot({ path: `${OUT}/09-stats.png` });

await page.goto('http://127.0.0.1:3000/#/settings', { waitUntil: 'networkidle' });
await page.waitForTimeout(500);
await page.screenshot({ path: `${OUT}/10-settings.png` });

const errs = [];
page.on('pageerror', (e) => errs.push(String(e)));
console.log(errs.length ? errs.join('\n') : 'no page errors');
await browser.close();
