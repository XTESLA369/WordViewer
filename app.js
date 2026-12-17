/**
 * 背单词 — 从 Numbers 表格读取词条，按艾宾浩斯遗忘曲线调度复习。
 */

import { parseNumbersFile, openPackage } from './numbers.js';
import {
  parseMarkedPages,
  extractExamplesFromJson,
  extractExamplesFromIciba,
  extractExamplesFromIcibaData,
  extractNextBuildId,
} from './examples.js';

// ───────────────────────────────────────────────────────── 小工具 ──

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function h(tag, attrs, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return node;
}

/** 往容器里塞节点，自动跳过 null / false（Element.append 会把它们变成字符串）。 */
function mount(parent, ...kids) {
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    parent.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return parent;
}

let toastTimer;
function toast(msg, ms = 2200) {
  const box = $('#toast');
  box.textContent = msg;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    box.hidden = true;
  }, ms);
}

function showLoading(text) {
  let box = $('.loading');
  if (!box) {
    box = h(
      'div',
      { class: 'loading' },
      h('div', { class: 'loading__box' }, h('div', { class: 'loading__spinner' }), h('div', { class: 'loading__text' })),
    );
    document.body.append(box);
  }
  $('.loading__text', box).textContent = text;
  box.hidden = false;
  box.style.display = 'flex';
  return {
    update: (t) => {
      const n = $('.loading__text');
      if (n) n.textContent = t;
    },
    close: () => box.remove(),
  };
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function pickWeighted(items) {
  let total = 0;
  for (const it of items) total += it.weight;
  if (total <= 0) return items[0]?.value ?? null;
  let r = Math.random() * total;
  for (const it of items) {
    r -= it.weight;
    if (r <= 0) return it.value;
  }
  return items[items.length - 1].value;
}

// ──────────────────────────────────────────────────── IndexedDB 层 ──

const DB_NAME = 'wordreviewer';
const DB_VERSION = 2;
let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('cards')) db.createObjectStore('cards', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('states')) db.createObjectStore('states', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('images')) db.createObjectStore('images', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'k' });
      if (!db.objectStoreNames.contains('examples')) db.createObjectStore('examples', { keyPath: 'id' });
    };
    req.onsuccess = () => {
      const db = req.result;
      // 这个连接随时可能失效：iOS 切到后台会被系统回收，别的标签页升级版本也会把它挤掉。
      // 不处理的话之后每次 db.transaction() 都会抛
      // "Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing."
      // 所以一旦失效就把缓存作废，下一条事务会重新建连接。
      db.onversionchange = () => {
        try {
          db.close();
        } catch {
          /* 已经关了 */
        }
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
    req.onblocked = () => {
      // 别处还开着旧版本的连接，等它关掉即可
      console.warn('IndexedDB 升级被另一个页面阻塞');
    };
  });
  return dbPromise;
}

/**
 * 跑一个事务。连接失效时自动重连一次再试 —— 我们用的全是幂等操作
 * （get / put / delete / clear），重试不会有副作用。
 */
async function tx(store, mode, fn) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    const db = await openDB();
    try {
      return await new Promise((resolve, reject) => {
        let request = null;
        try {
          const t = db.transaction(store, mode);
          const os = t.objectStore(store);
          request = fn(os);
          t.oncomplete = () => resolve(request && 'result' in request ? request.result : undefined);
          t.onerror = () => reject(t.error || new Error('IndexedDB 事务失败'));
          t.onabort = () => reject(t.error || new Error('IndexedDB 事务被中止'));
        } catch (err) {
          reject(err);
        }
      });
    } catch (err) {
      lastErr = err;
      const retryable =
        err &&
        (err.name === 'InvalidStateError' ||
          err.name === 'NotFoundError' ||
          err.name === 'TransactionInactiveError');
      if (attempt === 0 && retryable) {
        dbPromise = null; // 丢掉这个失效的连接，下一轮重新 open
        await new Promise((r) => setTimeout(r, 60));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

const idbGet = (store, key) => tx(store, 'readonly', (os) => os.get(key));
const idbGetAll = (store) => tx(store, 'readonly', (os) => os.getAll());
const idbPut = (store, value) => tx(store, 'readwrite', (os) => os.put(value));
const idbDel = (store, key) => tx(store, 'readwrite', (os) => os.delete(key));
const idbClear = (store) => tx(store, 'readwrite', (os) => os.clear());

// ─────────────────────────────────────────────────────────── 设置 ──

const SETTINGS_KEY = 'wordreviewer.settings';

const defaultSettings = {
  newPerDay: 20, // 每日新词上限
  showImage: true,
  autoSpeak: 'uk', // off | uk | us
  autoDelay: 6, // 轮播每张秒数
  proxy: '', // 例句抓取代理（可选，不填就用免费词典）
  autoExamples: true, // 自动抓取并缓存例句
};

let settings = { ...defaultSettings };

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) settings = { ...defaultSettings, ...JSON.parse(raw) };
  } catch {
    /* 忽略损坏的设置 */
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* 隐私模式下可能写不进 */
  }
}

// ──────────────────────────────────────────────────── 艾宾浩斯调度 ──

/** 复习阶段：每升一级，下次见面的间隔按遗忘曲线拉长。 */
const STAGES = [
  { label: '10 分钟', mins: 10 },
  { label: '1 小时', mins: 60 },
  { label: '12 小时', mins: 720 },
  { label: '1 天', mins: 1440 },
  { label: '2 天', mins: 2880 },
  { label: '4 天', mins: 5760 },
  { label: '7 天', mins: 10080 },
  { label: '15 天', mins: 21600 },
  { label: '30 天', mins: 43200 },
  { label: '60 天', mins: 86400 },
  { label: '120 天', mins: 172800 },
];

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

/** 给定评分，算出这张卡下一次什么时候再出现。 */
function schedule(current, level, now = Date.now()) {
  const st = { ...(current || { id: null, stage: 0, reps: 0, lapses: 0 }) };
  st.reps = (st.reps || 0) + 1;
  st.lastAt = now;

  if (level === 0) {
    // 忘记 —— 从头开始，1 分钟后重来
    st.lapses = (st.lapses || 0) + 1;
    st.stage = 0;
    st.due = now + 1 * MIN;
    return st;
  }
  if (level === 1) {
    // 模糊 —— 不升级，用当前阶段的间隔再来一次
    st.due = now + STAGES[st.stage].mins * MIN;
    return st;
  }
  // 记得 / 秒答 —— 升级
  st.stage = Math.min(STAGES.length - 1, st.stage + (level === 3 ? 2 : 1));
  st.due = now + STAGES[st.stage].mins * MIN;
  return st;
}

/** 评分按钮上显示的“下次复习时间”。 */
function nextLabel(stage, level) {
  if (level === 0) return '1 分钟';
  if (level === 1) return STAGES[Math.min(STAGES.length - 1, stage)].label;
  const next = Math.min(STAGES.length - 1, stage + (level === 3 ? 2 : 1));
  return STAGES[next].label;
}

// ──────────────────────────────────────────────────────────── 状态 ──

const S = {
  cards: [],
  cardById: new Map(),
  states: new Map(),
  meta: {},
  imageUrls: new Map(),
  examples: new Map(), // id -> [{en, zh}]
  tab: 'review',
  current: null,
  revealed: false,
  session: { reviewed: 0 },
  auto: { running: false, revealTimer: null, nextTimer: null, raf: null },
};

// ───────────────────────────────────────────── 字段识别（表头驱动）──

function normHeader(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/[\s（）()【】\[\]：:]/g, '');
}

const COLUMN_KEYS = [
  ['uk', ['英式', '英音', 'uk']],
  ['us', ['美式', '美音', 'us']],
  ['meaning', ['释义', '意思', '中文', '含义', '翻译']],
  ['example', ['示例', '例句', '用法', 'example']],
  ['image', ['图片', '图像', 'image', 'picture']],
  ['note', ['备注', '记忆', '笔记', 'note']],
  ['date', ['录入日期', '日期', 'date']],
  ['word', ['单词', '词汇', '生词', 'word', '英文', '英语']],
];

/** 按表头名字认列，认不出来的返回 -1。 */
function mapColumns(headerRow) {
  const heads = headerRow.map((c) => normHeader(c?.text));
  const map = {};
  for (const [field, keys] of COLUMN_KEYS) {
    // 已经被别的字段占掉的列不能再用（比如“英式口音”不能被“单词”抢走）
    map[field] = heads.findIndex(
      (head, i) => head && !Object.values(map).includes(i) && keys.some((k) => head.includes(k)),
    );
  }
  return map;
}

// ────────────────────────────────────────────── 字段值清洗（正则）──

function safeDecode(s) {
  try {
    return decodeURIComponent(String(s).replace(/\+/g, ' '));
  } catch {
    return String(s);
  }
}

const encodeSpaces = (url) => url.replace(/ /g, '%20');

/**
 * 语音列清洗。
 * 表里是 `dict.youdao.com/dictvoice?audio=anecdote&type=1`（公式拼出来的），
 * 用正则把真正的单词抠出来，再按需要重建一个可播放的完整 URL。
 */
function buildAudioUrl(raw, word, type) {
  const src = String(raw || '').trim();

  if (src) {
    const m = src.match(/[?&]audio=([^&]*)/i);
    if (m && safeDecode(m[1]).trim()) {
      const spoken = safeDecode(m[1]).trim();
      return `https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(spoken)}&type=${type}`;
    }
    if (/^https?:\/\//i.test(src)) return encodeSpaces(src);
    // 只写了一个单词的情况
    if (/^[\p{L}\p{M}'’.\- ]+$/u.test(src) && src.split(/\s+/).length <= 5) {
      return `https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(src)}&type=${type}`;
    }
  }
  // 兜底：直接用单词本身
  return word ? `https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(word)}&type=${type}` : '';
}

/**
 * 示例列清洗。
 * 表里是 `https://dict.youdao.com/result?word={anecdote}&lang=en`，花括号是
 * 公式留下的，用正则剔掉就是一条能打开的链接。
 */
function cleanExample(raw, word) {
  const src = String(raw || '').trim();
  let url = '';
  if (src) {
    const noBraces = src.replace(/[{}]/g, '').trim();
    if (/^https?:\/\//i.test(noBraces)) url = encodeSpaces(noBraces);
    else if (/^[\w-]+(\.[\w-]+)+/.test(noBraces)) url = encodeSpaces(`https://${noBraces}`);
  }
  if (!url && word) {
    url = `https://dict.youdao.com/result?word=${encodeURIComponent(word)}&lang=en`;
  }
  // 不是链接的话，就把它当成手写的例句文本
  const text = url ? '' : src;
  return { url, text };
}

const tidy = (s) => String(s || '').replace(/\s+$/gm, '').trim();

// ────────────────────────────────────────────── 导入 Numbers 文件 ──

function pickTable(doc) {
  let best = null;
  for (const table of doc.tables) {
    for (let r = 0; r < Math.min(3, table.rows.length); r++) {
      const map = mapColumns(table.rows[r] || []);
      if (map.word < 0) continue;
      const score = table.numRows;
      if (!best || score > best.score) best = { table, map, score, headerRow: r };
      break;
    }
  }
  return best;
}

function extractCards(table, map, headerRow) {
  const cards = [];
  const seen = new Set();

  for (let r = headerRow + 1; r < table.rows.length; r++) {
    const row = table.rows[r];
    const wordRaw = map.word >= 0 ? tidy(row[map.word]?.text) : '';
    if (!wordRaw) continue;

    const id = wordRaw.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);

    const ukRaw = map.uk >= 0 ? row[map.uk]?.text : '';
    const usRaw = map.us >= 0 ? row[map.us]?.text : '';
    const exRaw = map.example >= 0 ? row[map.example]?.text : '';
    const ex = cleanExample(exRaw, wordRaw);
    const img = map.image >= 0 ? row[map.image]?.image : null;

    cards.push({
      id,
      word: wordRaw,
      meaning: map.meaning >= 0 ? tidy(row[map.meaning]?.text) : '',
      note: map.note >= 0 ? tidy(row[map.note]?.text) : '',
      date: map.date >= 0 ? tidy(row[map.date]?.text) : '',
      ukUrl: buildAudioUrl(ukRaw, wordRaw, 1),
      usUrl: buildAudioUrl(usRaw, wordRaw, 2),
      exampleUrl: ex.url,
      exampleText: ex.text,
      hasImage: !!img,
      imagePath: img?.zipPath || null,
    });
  }
  return cards;
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('图片解码失败'));
    img.src = src;
  });
}

/** 把大图缩到适合手机的大小，免得 IndexedDB 被几百兆图片撑爆。 */
async function shrinkImage(bytes, maxSide = 1024, quality = 0.82) {
  const original = new Blob([bytes]);
  if (bytes.length < 160 * 1024) return original;

  const url = URL.createObjectURL(original);
  try {
    const img = await loadImage(url);
    const longest = Math.max(img.naturalWidth, img.naturalHeight);
    if (!longest) return original;
    const scale = Math.min(1, maxSide / longest);
    if (scale >= 1) return original;

    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const hgt = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = hgt;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, hgt);
    ctx.drawImage(img, 0, 0, w, hgt);

    const out = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', quality));
    return out && out.size < original.size ? out : original;
  } catch {
    return original;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function importNumbersFile(file) {
  const job = showLoading(`正在读取 ${file.name}…`);
  const started = Date.now();

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    job.update('正在解析 Numbers 表格…');

    const doc = await parseNumbersFile(bytes);
    const picked = pickTable(doc);
    if (!picked) {
      throw new Error('这张表里没找到「单词」列，请检查表头');
    }

    const cards = extractCards(picked.table, picked.map, picked.headerRow);
    if (cards.length === 0) throw new Error('表格里没有读到任何单词');

    const previous = new Set(S.cards.map((c) => c.id));
    const added = cards.filter((c) => !previous.has(c.id)).length;
    const updated = cards.length - added;

    // 卡片内容整体替换，但复习进度按单词保留
    job.update('正在写入词库…');
    await idbClear('cards');
    await tx('cards', 'readwrite', (os) => {
      for (const card of cards) os.put(card);
    });

    // 图片
    const imageCards = cards.filter((c) => c.imagePath);
    if (imageCards.length) {
      const pkg = openPackage(bytes);
      for (let i = 0; i < imageCards.length; i++) {
        const card = imageCards[i];
        job.update(`正在处理图片 ${i + 1}/${imageCards.length}…`);
        try {
          const raw = await pkg.read(card.imagePath);
          if (!raw) continue;
          const blob = await shrinkImage(raw);
          await idbPut('images', { id: card.id, blob });
        } catch {
          /* 单张图片失败不影响整体导入 */
        }
      }
      // 清掉已经没有图片的卡片残留
      const keep = new Set(imageCards.map((c) => c.id));
      for (const id of S.imageUrls.keys()) {
        if (!keep.has(id)) {
          URL.revokeObjectURL(S.imageUrls.get(id));
          S.imageUrls.delete(id);
        }
      }
      for (const card of cards) {
        if (!card.hasImage) await idbDel('images', card.id).catch(() => {});
      }
    } else {
      await idbClear('images');
      for (const url of S.imageUrls.values()) URL.revokeObjectURL(url);
      S.imageUrls.clear();
    }

    // 元信息（保留每日新词计数）
    const previousMeta = (await idbGet('meta', 'source')) || {};
    const meta = {
      ...previousMeta,
      k: 'source',
      fileName: file.name,
      fileSize: file.size,
      importedAt: Date.now(),
      tableName: picked.table.name,
      sheetName: picked.table.sheet,
      columns: picked.map,
      cardCount: cards.length,
      elapsedMs: Date.now() - started,
    };
    await idbPut('meta', meta);

    // 重新加载到内存
    await loadLibrary();

    job.close();
    const parts = [`读取 ${cards.length} 个单词`];
    if (previous.size) parts.push(`新增 ${added}`, `更新 ${updated}`);
    if (imageCards.length) parts.push(`图片 ${imageCards.length} 张`);
    toast(parts.join(' · '), 3000);
    render();

    // 后台慢慢把例句抓齐，卡片翻面就能直接看到
    if (settings.autoExamples) prefetchExamples();
  } catch (err) {
    job.close();
    console.error(err);
    toast(`导入失败：${err.message || err}`, 4200);
  }
}

// ──────────────────────────────────────────────────────── 载入内存 ──

async function loadLibrary() {
  const [cards, states, meta, examples] = await Promise.all([
    idbGetAll('cards'),
    idbGetAll('states'),
    idbGet('meta', 'source'),
    idbGetAll('examples'),
  ]);

  // 内容换了，之前缓存的图片地址可能对不上，全部做废
  for (const url of S.imageUrls.values()) URL.revokeObjectURL(url);
  S.imageUrls.clear();

  S.cards = cards || [];
  S.cardById = new Map(S.cards.map((c) => [c.id, c]));
  S.states = new Map((states || []).map((s) => [s.id, s]));
  S.meta = meta || {};
  S.examples = new Map(
    (examples || []).map((e) => [e.id, { examples: e.examples || [], defs: e.defs || [] }]),
  );
  S.current = null;
  S.revealed = false;
}

async function getImageUrl(id) {
  if (S.imageUrls.has(id)) return S.imageUrls.get(id);
  const row = await idbGet('images', id);
  if (!row?.blob) return null;
  const url = URL.createObjectURL(row.blob);
  S.imageUrls.set(id, url);
  return url;
}

// ────────────────────────────────────────────────────────── 选牌 ──

function dailyNewCount() {
  const today = new Date().toISOString().slice(0, 10);
  const log = S.meta.newLog || {};
  return log.date === today ? log.count : 0;
}

async function bumpNewCount() {
  const today = new Date().toISOString().slice(0, 10);
  const count = dailyNewCount() + 1;
  S.meta.newLog = { date: today, count };
  await idbPut('meta', { k: 'source', ...S.meta });
}

/** 挑下一张卡：到期的按逾期程度加权随机，新词按每日额度放行。 */
function pickNext(excludeId) {
  const now = Date.now();
  const dueItems = [];
  const newCards = [];
  let dueCount = 0;

  for (const card of S.cards) {
    if (card.id === excludeId) continue;
    const st = S.states.get(card.id);
    if (!st) {
      newCards.push(card);
    } else if (st.due <= now) {
      dueCount++;
      const overdueDays = (now - st.due) / DAY;
      // 逾期越久越容易被抽到，但保留随机性
      dueItems.push({ value: card, weight: 1 + Math.min(overdueDays, 7) });
    }
  }

  if (dueItems.length) {
    return { card: pickWeighted(dueItems), kind: 'due' };
  }

  const quota = settings.newPerDay;
  if (newCards.length && dailyNewCount() < quota) {
    return { card: newCards[Math.floor(Math.random() * newCards.length)], kind: 'new' };
  }

  return { card: null, kind: 'done', dueCount };
}

function stats() {
  const now = Date.now();
  let due = 0;
  let fresh = 0;
  let learned = 0;
  for (const card of S.cards) {
    const st = S.states.get(card.id);
    if (!st) fresh++;
    else {
      learned++;
      if (st.due <= now) due++;
    }
  }
  return { total: S.cards.length, due, fresh, learned };
}

// ────────────────────────────────────────────────────────── 发音 ──

const player = new Audio();
player.preload = 'auto';

let audioUnlocked = false;

/** iOS 上第一次播放必须由用户手势触发，先用一段静音“解锁”。 */
function unlockAudio() {
  if (audioUnlocked) return;
  audioUnlocked = true;
  try {
    player.src =
      'data:audio/mpeg;base64,SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjU4Ljc2LjEwMAAAAAAAAAAAAAAA//tQxAADB8AhSmxhIIEVCSiJrDCQBTcu3UrAIwUdkRgQbFAZC1CQEwTJ9mjRvBA4UOLD8nKVOWfh+UlK3z/177OXrfOdKl7pyn3Xf//WreyTRUoAWgBgkOAGbZHBgG1OF6zM82DWbZaUmMBptgQhGjsyYqc9ae9XFz280948NMBWInljyzsNRFLPWdnZGWrddDsjK1unuSrVN9jJsK8KuQtQCtMBjCEtImISdNKJOopIpBFpNSMbIHCSRpRR5iakjTiyzLhchUUBwCgyKiweBv/7UsQbg8isVNoMPMjAAAA0gAAABEVFGmgqK/////7+CaBgkPIATYD7LpKAAPLpQWCYtQKSLsAseNJYLBsOD6LG5Vv6bZ4W0zW5SoYHDjw4uJXzDhw4eHzFZmkNNCpIujrohfnQXmUX17bUuJF///7UsQYg8isVNoMPMjAAAA0gAAABFVWAH0F////7+CaBgkPIAzbCRRgAeXSgAA';
    player.play().catch(() => {});
    player.pause();
  } catch {
    /* 忽略 */
  }
}

function playAudio(url) {
  if (!url) return;
  try {
    player.pause();
    player.src = url;
    player.currentTime = 0;
    const p = player.play();
    if (p && p.catch) p.catch(() => {});
  } catch {
    /* 忽略播放失败 */
  }
}

function speak(card, accent) {
  if (!card) return;
  playAudio(accent === 'us' ? card.usUrl : card.ukUrl);
}

// ──────────────────────────────────────────────────────── 渲染：复习 ──

function confidence(stage) {
  // 0..1，用来在界面上显示“熟练度”
  return Math.min(1, stage / (STAGES.length - 1));
}

function renderCardFront(card) {
  return h(
    'div',
    { class: 'card', onclick: () => reveal() },
    h('div', { class: 'card__word' }, card.word),
    h(
      'div',
      { class: 'card__audio' },
      h(
        'button',
        {
          class: 'pill',
          type: 'button',
          onclick: (e) => {
            e.stopPropagation();
            unlockAudio();
            speak(card, 'uk');
          },
        },
        '🇬🇧 英',
      ),
      h(
        'button',
        {
          class: 'pill',
          type: 'button',
          onclick: (e) => {
            e.stopPropagation();
            unlockAudio();
            speak(card, 'us');
          },
        },
        '🇺🇸 美',
      ),
    ),
    S.revealed ? renderCardBack(card) : h('div', { class: 'hint' }, '轻点卡片看释义'),
  );
}

function renderCardBack(card) {
  const parts = [];

  const meaning = card.meaning
    ? h(
        'div',
        { class: 'card__meaning' },
        ...card.meaning
          .split(/\s*,\s*|\s*；\s*|\s*;\s*/)
          .filter(Boolean)
          .flatMap((piece, i) => (i ? [h('span', { class: 'sep' }, '·'), piece] : [piece])),
      )
    : h('div', { class: 'card__meaning', style: 'color: var(--text-3); font-weight: 400' }, '（没有释义）');
  parts.push(meaning);

  if (card.note) {
    parts.push(h('div', { class: 'card__note' }, card.note));
  }

  if (card.exampleText) {
    parts.push(
      h(
        'div',
        { class: 'card__examples' },
        h('div', { class: 'card__section-title' }, '示例'),
        h('div', { class: 'example' }, h('div', { class: 'example__en' }, card.exampleText)),
      ),
    );
  }

  parts.push(renderExampleSection(card));

  if (settings.showImage && card.hasImage) {
    parts.push(h('img', { class: 'card__image', dataset: { image: card.id }, alt: '' }));
  }

  return h('div', { class: 'card__back', dataset: { role: 'back' } }, ...parts);
}

// ──────────────────────────────────────────────────────── 例句 ──

/**
 * 卡片上的例句区。
 *
 * 有道词典的接口没有 CORS 头，浏览器读不到，所以走两条路：
 *   1. 配了代理 → 有道的双语句子（带中文翻译，效果最好）
 *   2. 没配代理 → api.dictionaryapi.dev，这个站带 CORS，不用任何配置
 * 抓到就存进 IndexedDB，之后离线也能看，不用重复请求。
 */
function renderExampleSection(card) {
  const cached = S.examples.get(card.id);
  const box = h('div', { class: 'card__examples', dataset: { role: 'examples' } });

  const fill = (data) => {
    box.replaceChildren();
    const examples = data?.examples || [];
    const defs = data?.defs || [];

    if (examples.length) {
      box.append(h('div', { class: 'card__section-title' }, '例句'));
      for (const ex of examples) {
        box.append(
          h(
            'div',
            { class: 'example' },
            h('div', { class: 'example__en' }, ex.en),
            ex.zh ? h('div', { class: 'example__zh' }, ex.zh) : null,
          ),
        );
      }
      return true;
    }

    // 没有例句就退回英文释义，总比一片空白强
    if (defs.length) {
      box.append(h('div', { class: 'card__section-title' }, '英文释义'));
      for (const d of defs) {
        box.append(
          h(
            'div',
            { class: 'example' },
            h('div', { class: 'example__en' }, d.text),
            d.pos ? h('div', { class: 'example__zh' }, d.pos) : null,
          ),
        );
      }
      return true;
    }

    box.append(h('div', { class: 'card__section-title' }, '例句'));
    box.append(h('div', { class: 'hint', style: 'padding: 4px 0' }, '没找到例句'));
    return false;
  };

  if (cached) {
    fill(cached);
  } else if (settings.proxy || settings.autoExamples) {
    // 还没抓过：先占位，同时发起抓取，回来后再重绘
    box.append(h('div', { class: 'card__section-title' }, '例句'));
    box.append(h('div', { class: 'hint', style: 'padding: 4px 0' }, '正在获取例句…'));
    loadExamplesFor(card).then((data) => {
      if (S.current?.id !== card.id) return;
      if ((data?.examples?.length || 0) + (data?.defs?.length || 0) > 0) render();
      else fill(null);
    });
  }

  const actions = [];
  if (settings.proxy || settings.autoExamples) {
    actions.push(
      h(
        'button',
        {
          class: 'pill pill--ghost',
          type: 'button',
          onclick: async (e) => {
            e.stopPropagation();
            const data = await loadExamplesFor(card, { force: true });
            const n = (data?.examples?.length || 0) + (data?.defs?.length || 0);
            toast(n ? `抓到 ${n} 条` : '没找到例句');
            if (S.current?.id === card.id) render();
          },
        },
        '重新抓取',
      ),
    );
  }
  // 跳转入口只当兜底，做成不起眼的小字，主路径是把例句抓进卡片
  if (card.exampleUrl) {
    actions.push(
      h(
        'button',
        {
          class: 'link-quiet',
          type: 'button',
          onclick: (e) => {
            e.stopPropagation();
            window.open(card.exampleUrl, '_blank', 'noopener');
          },
        },
        '网页上打开 ↗',
      ),
    );
  }

  return h(
    'div',
    { class: 'example-section' },
    box,
    h('div', { class: 'card__actions', style: 'margin-top: 12px' }, ...actions),
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 同一张卡片可能被渲染多次（翻面、轮播），用这个表把并发的重复请求合并掉
const examplesInflight = new Map();

/** 抓取并缓存一张卡片的例句。 */
function loadExamplesFor(card, { force = false } = {}) {
  if (!force && S.examples.has(card.id)) return Promise.resolve(S.examples.get(card.id));
  if (!force && examplesInflight.has(card.id)) return examplesInflight.get(card.id);

  const empty = { examples: [], defs: [] };

  const job = (async () => {
    const { examples, defs, source } = await fetchExamplesFromAnySource(card.word);
    if (examples.length || defs.length) {
      const data = { examples, defs };
      S.examples.set(card.id, data);
      await idbPut('examples', {
        id: card.id,
        examples,
        defs,
        source,
        fetchedAt: Date.now(),
      }).catch(() => {});
      return data;
    }
    return empty;
  })();

  examplesInflight.set(card.id, job);
  job.finally(() => examplesInflight.delete(card.id));
  return job;
}

let prefetching = false;

/**
 * 后台按顺序把还没有例句的词抓一遍。
 * 节流一下，别把免费接口打爆；抓到的会落库，以后离线也能看。
 */
async function prefetchExamples() {
  if (prefetching) return;
  prefetching = true;
  try {
    const gap = settings.proxy || sameOriginApi !== false ? 420 : 380;
    for (const card of S.cards) {
      if (S.examples.has(card.id)) continue;
      await loadExamplesFor(card);
      await sleep(gap);
      updateExampleCount();
    }
  } finally {
    prefetching = false;
    updateExampleCount();
  }
}

/** 设置页上的「例句缓存」计数，抓取过程中就地更新，不整页重绘。 */
function updateExampleCount() {
  const node = $('#exampleCount');
  if (!node) return;
  const done = S.cards.filter((c) => S.examples.has(c.id)).length;
  node.textContent = `${done} / ${S.cards.length}`;
}

// null = 还没试过；true = 站点自带接口可用；false = 这个托管没有接口
let sameOriginApi = null;

/**
 * 站点自带的例句接口（dist/_worker.js，部署到 Cloudflare Pages 时生效）。
 * 同源，完全没有 CORS 问题，也不用用户配置任何东西。
 */
async function fetchViaSameOrigin(word) {
  if (sameOriginApi === false) return [];
  try {
    const res = await fetch(`./api/examples?q=${encodeURIComponent(word)}`);
    const type = res.headers.get('content-type') || '';
    if (!res.ok || !type.includes('json')) {
      sameOriginApi = false;
      return [];
    }
    sameOriginApi = true;
    return extractExamplesFromJson(await res.json()).slice(0, 4);
  } catch {
    sameOriginApi = false;
    return [];
  }
}

async function fetchExamplesFromAnySource(word) {
  // 1. 站点自带接口（同源，最优）
  const own = await fetchViaSameOrigin(word);
  if (own.length) return { examples: own, defs: [], source: 'youdao-same-origin' };

  // 2. 用户自己配的代理
  if (settings.proxy) {
    const list = await fetchViaProxy(word);
    if (list.length) return { examples: list, defs: [], source: 'youdao-proxy' };
  }

  // 3. 金山词霸 —— 有 CORS，中文例句，纯前端直连，不需要任何服务端
  const iciba = await fetchFromIciba(word);
  if (iciba.length) return { examples: iciba, defs: [], source: 'iciba' };

  // 4. 免费词典（带 CORS，覆盖面有限）
  const { examples, defs } = await fetchFromFreeDictionary(word);
  if (examples.length) return { examples, defs: [], source: 'dictionaryapi.dev' };
  // 免费词典常常没有例句，那就退回它的英文释义
  if (defs.length) return { examples: [], defs, source: 'dictionaryapi.dev/defs' };
  return { examples: [], defs: [], source: null };
}

/** 走用户自己的代理（比如 tools/example-proxy-worker.js）。 */
async function fetchViaProxy(word) {
  try {
    const base = settings.proxy.trim();
    const url = `${base}${base.includes('?') ? '&' : '?'}q=${encodeURIComponent(word)}`;
    const res = await fetch(url);
    if (!res.ok) return [];
    return extractExamplesFromJson(await res.json()).slice(0, 4);
  } catch {
    return [];
  }
}

const ICIBA_BUILD_KEY = 'wordreviewer.icibaBuildId';
let icibaBuildId = null;

/**
 * 拿 iciba 的 Next.js buildId。
 *
 * 手机 UA 访问 www.iciba.com 会被 302 到 m.iciba.com（那边没数据），
 * 但请求一个不存在的 /_next/static/... 路径会返回 404 页面，里面就带着 buildId，
 * 而且这个响应是带 CORS 的。拿到之后 /_next/data/<buildId>/word.json 就能用了。
 */
async function getIcibaBuildId(force = false) {
  if (!force) {
    if (icibaBuildId) return icibaBuildId;
    try {
      const cached = localStorage.getItem(ICIBA_BUILD_KEY);
      if (cached) {
        icibaBuildId = cached;
        return cached;
      }
    } catch {
      /* 读不到就算了 */
    }
  }
  try {
    const res = await fetch('https://www.iciba.com/_next/static/chunks/pages/_app.js', {
      referrerPolicy: 'no-referrer',
    });
    const id = extractNextBuildId(await res.text());
    if (id) {
      icibaBuildId = id;
      try {
        localStorage.setItem(ICIBA_BUILD_KEY, id);
      } catch {
        /* 忽略 */
      }
      return id;
    }
  } catch {
    /* 拿不到 buildId，下面走 HTML */
  }
  return null;
}

/**
 * 金山词霸 —— 目前唯一「零配置 + 中文例句 + 纯静态托管也能用」的来源。
 *
 * 关键点：iciba 收到 Referer 会去掉 Access-Control-Allow-Origin，
 * 所以所有请求都必须 `referrerPolicy: 'no-referrer'`。
 */
async function fetchFromIciba(word) {
  const url = (bid) =>
    `https://www.iciba.com/_next/data/${bid}/word.json?w=${encodeURIComponent(word)}`;

  // 首选 JSON 数据路由（约 30KB，不受 UA 影响）
  for (let attempt = 0; attempt < 2; attempt++) {
    const bid = await getIcibaBuildId(attempt > 0);
    if (!bid) break;
    try {
      const res = await fetch(url(bid), { referrerPolicy: 'no-referrer' });
      if (res.status === 404) continue; // buildId 过期，重取一次
      if (!res.ok) break;
      const list = extractExamplesFromIcibaData(await res.json());
      if (list.length) return list.slice(0, 4);
      break; // 这个站正常返回了但没例句
    } catch {
      break;
    }
  }

  // 退路：直接抓页面（桌面 UA 下可用，手机上会 302 到没有数据的移动版）
  try {
    const res = await fetch(`https://www.iciba.com/word?w=${encodeURIComponent(word)}`, {
      referrerPolicy: 'no-referrer',
    });
    if (!res.ok) return [];
    return extractExamplesFromIciba(await res.text()).slice(0, 4);
  } catch {
    return [];
  }
}

/** 免费词典，带 CORS，无需任何配置。整词查不到就退回首个单词再查。 */
async function fetchFromFreeDictionary(word) {
  const queries = [word];
  const first = word.split(/\s+/)[0];
  if (first && first !== word) queries.push(first);

  for (const q of queries) {
    try {
      const res = await fetch(
        `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(q)}`,
      );
      if (!res.ok) continue;
      const data = await res.json();
      const examples = [];
      const defs = [];
      const seenEx = new Set();
      const seenDef = new Set();
      for (const entry of Array.isArray(data) ? data : []) {
        for (const m of entry.meanings || []) {
          for (const d of m.definitions || []) {
            const ex = String(d.example || '').trim();
            if (ex && !seenEx.has(ex)) {
              seenEx.add(ex);
              examples.push({ en: ex, zh: '', pos: m.partOfSpeech || '' });
            }
            const text = String(d.definition || '').trim();
            if (text && !seenDef.has(text)) {
              seenDef.add(text);
              defs.push({ text, pos: m.partOfSpeech || '' });
            }
          }
        }
      }
      if (examples.length || defs.length) {
        return { examples: examples.slice(0, 4), defs: defs.slice(0, 3) };
      }
    } catch {
      /* 换下一个查询 */
    }
  }
  return { examples: [], defs: [] };
}

async function hydrateImages() {
  const imgs = $$('.card__image');
  for (const img of imgs) {
    const id = img.dataset.image;
    if (!id || img.src) continue;
    const url = await getImageUrl(id);
    if (url) img.src = url;
    else img.remove();
  }
}

function renderReview() {
  const view = $('#view');
  view.replaceChildren();

  if (S.cards.length === 0) {
    mount(view, emptyState());
    return;
  }

  if (!S.current) {
    const next = pickNext(null);
    if (!next.card) {
      mount(view, 
        h(
          'div',
          { class: 'empty' },
          h('div', { class: 'empty__icon' }, '✅'),
          h('h2', {}, '今天复习完了'),
          h(
            'p',
            {},
            `共 ${stats().total} 个单词。记得到期的单词明天会自动回来，也可以去「设置 → 手动更新」把新的 Numbers 表格同步进来。`,
          ),
          h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => render() }, '重新检查'),
        ),
      );
      return;
    }
    S.current = next.card;
    S.revealed = false;
    if (next.kind === 'new') bumpNewCount();
  }

  const card = S.current;
  const wrap = h('div', { class: 'card-wrap' }, renderCardFront(card));
  mount(view, wrap);

  if (S.revealed) {
    const st = S.states.get(card.id);
    const stage = st?.stage ?? 0;
    const ratings = h(
      'div',
      { class: 'ratings' },
      ...[
        { level: 0, label: '忘记' },
        { level: 1, label: '模糊' },
        { level: 2, label: '记得' },
        { level: 3, label: '秒答' },
      ].map((r) =>
        h(
          'button',
          {
            class: 'rating',
            type: 'button',
            dataset: { rate: String(r.level) },
            onclick: () => rate(r.level),
          },
          r.label,
          h('small', {}, nextLabel(stage, r.level)),
        ),
      ),
    );
    mount(view, ratings);
  }

  hydrateImages();
}

function reveal() {
  if (S.revealed || !S.current) return;
  S.revealed = true;
  renderReview();
  if (settings.autoSpeak !== 'off' && S.tab === 'auto') speak(S.current, settings.autoSpeak);
}

async function rate(level) {
  const card = S.current;
  if (!card) return;

  const st = schedule(S.states.get(card.id), level);
  st.id = card.id;
  S.states.set(card.id, st);
  await idbPut('states', st);

  S.session.reviewed++;
  S.current = null;
  S.revealed = false;
  render();
}

// ──────────────────────────────────────────────────────── 渲染：轮播 ──

function renderAuto() {
  const view = $('#view');
  view.replaceChildren();

  if (S.cards.length === 0) {
    mount(view, emptyState());
    return;
  }

  if (!S.current) {
    S.current = pickNext(null).card || S.cards[Math.floor(Math.random() * S.cards.length)];
    S.revealed = false;
  }

  const card = S.current;

  mount(view, 
    h('div', { class: 'card-wrap' }, renderCardFront(card)),
    h('div', { class: 'auto-progress' }, h('div', { class: 'auto-progress__bar', id: 'autoBar' })),
    h(
      'div',
      { class: 'auto-controls' },
      h(
        'button',
        {
          class: `btn ${S.auto.running ? 'btn--ghost' : ''}`,
          type: 'button',
          onclick: () => toggleAuto(),
        },
        S.auto.running ? '⏸ 暂停' : '▶︎ 开始轮播',
      ),
      h(
        'button',
        {
          class: 'btn btn--ghost',
          type: 'button',
          onclick: () => {
            stopAuto();
            S.current = null;
            render();
          },
        },
        '换一张',
      ),
    ),
    h(
      'div',
      { class: 'hint' },
      `每 ${settings.autoDelay} 秒自动换一张，按遗忘曲线随机抽取${settings.autoSpeak === 'off' ? '' : '，自动朗读'}`,
    ),
    S.revealed
      ? h(
          'div',
          { class: 'ratings', style: 'grid-template-columns: repeat(3, 1fr)' },
          ...[
            { level: 0, label: '忘记' },
            { level: 2, label: '记得' },
            { level: 3, label: '秒答' },
          ].map((r) =>
            h(
              'button',
              {
                class: 'rating',
                type: 'button',
                dataset: { rate: String(r.level) },
                onclick: () => rate(r.level),
              },
              r.label,
            ),
          ),
        )
      : null,
  );

  hydrateImages();
  updateAutoBar();
}

function updateAutoBar() {
  const bar = $('#autoBar');
  if (!bar) return;
  if (!S.auto.running) {
    bar.style.width = '0%';
    return;
  }
  const elapsed = Date.now() - S.auto.startedAt;
  const pct = Math.min(100, (elapsed / (settings.autoDelay * 1000)) * 100);
  bar.style.width = `${pct}%`;
}

function stopAuto() {
  S.auto.running = false;
  clearTimeout(S.auto.revealTimer);
  clearTimeout(S.auto.nextTimer);
  clearInterval(S.auto.raf);
  S.auto.raf = null;
}

function toggleAuto() {
  if (S.auto.running) {
    stopAuto();
    render();
    return;
  }
  unlockAudio();
  S.auto.running = true;
  advanceAuto();
}

function advanceAuto() {
  if (!S.auto.running) return;
  const delay = settings.autoDelay * 1000;

  const card = pickNext(S.current?.id).card || S.cards[Math.floor(Math.random() * S.cards.length)];
  S.current = card;
  S.revealed = false;
  S.auto.startedAt = Date.now();
  render();

  if (settings.autoSpeak !== 'off') speak(card, settings.autoSpeak);

  S.auto.raf = setInterval(updateAutoBar, 200);

  // 前 45% 时间只看单词，之后自动翻面
  S.auto.revealTimer = setTimeout(() => {
    if (!S.auto.running) return;
    S.revealed = true;
    render();
  }, delay * 0.45);

  S.auto.nextTimer = setTimeout(() => {
    if (!S.auto.running) return;
    clearInterval(S.auto.raf);
    advanceAuto();
  }, delay);
}

// ─────────────────────────────────────────────────────── 渲染：设置 ──

function emptyState() {
  return h(
    'div',
    { class: 'empty' },
    h('div', { class: 'empty__icon' }, '📚'),
    h('h2', {}, '还没有词库'),
    h(
      'p',
      {},
      '点下面的按钮，从「文件」里选中 iCloud 云盘中的 EnglishIELTS.numbers，我会把单词、释义、备注、图片和发音链接全部读进来。',
    ),
    h(
      'button',
      { class: 'btn', type: 'button', onclick: () => pickFile() },
      '选择 Numbers 文件',
    ),
  );
}

function fmtDate(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtSize(n) {
  if (!n) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function seg(options, current, onPick) {
  return h(
    'div',
    { class: 'seg' },
    ...options.map((opt) =>
      h(
        'button',
        {
          type: 'button',
          'aria-pressed': String(String(opt.value) === String(current)),
          onclick: () => onPick(opt.value),
        },
        opt.label,
      ),
    ),
  );
}

function renderSettings() {
  const view = $('#view');
  view.replaceChildren();

  const st = stats();
  const src = S.meta || {};

  // 数据源
  mount(view, 
    h('div', { class: 'panel__title' }, '数据源'),
    h(
      'div',
      { class: 'panel' },
      h(
        'div',
        { class: 'row' },
        h(
          'div',
          { class: 'row__label' },
          'Numbers 文件',
          h(
            'div',
            { class: 'row__sub' },
            src.fileName
              ? `${src.fileName}${src.fileSize ? ' · ' + fmtSize(src.fileSize) : ''}`
              : '还没有选择文件',
          ),
          src.importedAt
            ? h('div', { class: 'row__sub' }, `上次同步 ${fmtDate(src.importedAt)}`)
            : null,
        ),
        h('button', { class: 'btn btn--ghost', type: 'button', onclick: () => pickFile() }, '选取'),
      ),
      h(
        'div',
        { class: 'row' },
        h(
          'div',
          { class: 'row__label' },
          '手动更新',
          h(
            'div',
            { class: 'row__sub' },
            canReuseHandle()
              ? '直接重读上次那个文件，不用再选；复习进度不会丢'
              : '表格改完后点一下即可同步，复习进度不会丢',
          ),
        ),
        h('button', { class: 'btn', type: 'button', onclick: () => startImport(true) }, '更新'),
      ),
      h(
        'div',
        { class: 'row' },
        h('div', { class: 'row__label' }, '词条数'),
        h('div', { class: 'row__value' }, `${st.total} 个`),
      ),
      h(
        'div',
        { class: 'row' },
        h('div', { class: 'row__label' }, '今日待复习 / 新词'),
        h('div', { class: 'row__value' }, `${st.due} / ${st.fresh}`),
      ),
      h(
        'div',
        { class: 'row' },
        h('div', { class: 'row__label' }, '已学单词'),
        h('div', { class: 'row__value' }, `${st.learned} 个`),
      ),
    ),
  );

  // 复习
  mount(view, 
    h('div', { class: 'panel__title' }, '复习'),
    h(
      'div',
      { class: 'panel' },
      h(
        'div',
        { class: 'row' },
        h('div', { class: 'row__label' }, '每日新词上限'),
        seg(
          [
            { value: 10, label: '10' },
            { value: 20, label: '20' },
            { value: 40, label: '40' },
            { value: 999, label: '不限' },
          ],
          settings.newPerDay,
          (v) => {
            settings.newPerDay = v;
            saveSettings();
            render();
          },
        ),
      ),
      h(
        'div',
        { class: 'row' },
        h('div', { class: 'row__label' }, '自动发音'),
        seg(
          [
            { value: 'off', label: '关' },
            { value: 'uk', label: '英' },
            { value: 'us', label: '美' },
          ],
          settings.autoSpeak,
          (v) => {
            settings.autoSpeak = v;
            saveSettings();
            render();
          },
        ),
      ),
      h(
        'div',
        { class: 'row' },
        h('div', { class: 'row__label' }, '轮播间隔'),
        seg(
          [
            { value: 3, label: '3秒' },
            { value: 6, label: '6秒' },
            { value: 10, label: '10秒' },
            { value: 20, label: '20秒' },
          ],
          settings.autoDelay,
          (v) => {
            settings.autoDelay = v;
            saveSettings();
            render();
          },
        ),
      ),
      h(
        'div',
        { class: 'row' },
        h('div', { class: 'row__label' }, '显示图片'),
        seg(
          [
            { value: true, label: '开' },
            { value: false, label: '关' },
          ],
          settings.showImage,
          (v) => {
            settings.showImage = v;
            saveSettings();
            render();
          },
        ),
      ),
    ),
  );

  // 例句
  mount(view, 
    h('div', { class: 'panel__title' }, '例句'),
    h(
      'div',
      { class: 'panel' },
      h(
        'div',
        { class: 'row' },
        h(
          'div',
          { class: 'row__label' },
          '例句来源',
          h(
            'div',
            { class: 'row__sub' },
            sameOriginApi === true
              ? '有道词典（站点自带接口，中英对照）'
              : settings.proxy
                ? '有道词典（走你的代理，中英对照）'
                : '金山词霸 iciba（中文例句，浏览器直连）',
          ),
        ),
      ),
      h(
        'div',
        { class: 'row' },
        h(
          'div',
          { class: 'row__label' },
          '自动抓取并缓存',
          h('div', { class: 'row__sub' }, '导入后后台慢慢抓齐，抓到就存在本机，之后离线也能看'),
        ),
        seg(
          [
            { value: true, label: '开' },
            { value: false, label: '关' },
          ],
          settings.autoExamples,
          (v) => {
            settings.autoExamples = v;
            saveSettings();
            render();
            if (v) prefetchExamples();
          },
        ),
      ),
      h(
        'div',
        { class: 'row' },
        h('div', { class: 'row__label' }, '已缓存例句'),
        h('div', { class: 'row__value', id: 'exampleCount' }, `${S.cards.filter((c) => S.examples.has(c.id)).length} / ${S.cards.length}`),
      ),
      h(
        'div',
        { class: 'row', style: 'display:block' },
        h('div', { class: 'row__label', style: 'margin-bottom:8px' }, '代理地址（可选，填了就用有道）'),
        h('input', {
          class: 'field',
          type: 'url',
          inputmode: 'url',
          autocapitalize: 'off',
          autocorrect: 'off',
          spellcheck: 'false',
          placeholder: 'https://你的-worker.workers.dev/',
          value: settings.proxy,
          onchange: (e) => {
            settings.proxy = e.target.value.trim();
            saveSettings();
            toast(settings.proxy ? '已改用有道（经代理）' : '已改回免费词典');
            render();
          },
        }),
        h(
          'div',
          { class: 'row__sub', style: 'margin-top:10px' },
          sameOriginApi === true
            ? '当前站点自带 /api/examples 例句接口（dist/_worker.js），已经在用有道词典了，这里不用填。'
            : '不填也行：默认直连金山词霸 iciba 抓中文例句，纯前端就能用，GitHub Pages 这类静态托管照样工作。如果想换成有道，把 tools/example-proxy-worker.js 部署成独立 Worker 后把地址填在这里。',
        ),
      ),
      h(
        'div',
        { class: 'row' },
        h(
          'div',
          { class: 'row__label' },
          '维护例句缓存',
          h('div', { class: 'row__sub' }, prefetching ? '正在后台抓取…' : '抓齐剩下的，或全部清掉重来'),
        ),
        h(
          'div',
          { style: 'display:flex; gap:8px; flex-wrap:wrap; justify-content:flex-end' },
          h(
            'button',
            {
              class: 'btn btn--ghost',
              type: 'button',
              disabled: prefetching,
              onclick: () => {
                prefetchExamples();
                toast('开始在后台抓取例句');
              },
            },
            '抓齐',
          ),
          h(
            'button',
            {
              class: 'btn btn--danger',
              type: 'button',
              onclick: async () => {
                await idbClear('examples');
                S.examples.clear();
                toast('例句缓存已清空');
                render();
              },
            },
            '清空',
          ),
        ),
      ),
      h(
        'div',
        { class: 'row', style: 'display:block' },
        h('div', { class: 'row__label', style: 'margin-bottom:8px' }, '导入例句文件'),
        h(
          'div',
          { style: 'display:flex; gap:8px; flex-wrap:wrap' },
          h(
            'button',
            { class: 'btn btn--ghost', type: 'button', onclick: () => pickExampleFile() },
            '选择文件',
          ),
          h(
            'button',
            {
              class: 'btn btn--ghost',
              type: 'button',
              onclick: async () => {
                const missing = S.cards.filter((c) => !S.examples.has(c.id)).map((c) => c.word);
                if (!missing.length) {
                  toast('所有单词都已有例句');
                  return;
                }
                try {
                  await navigator.clipboard.writeText(missing.join('\n'));
                  toast(`已复制 ${missing.length} 个单词`);
                } catch {
                  toast(`复制失败，请手动复制：${missing.slice(0, 3).join(', ')}…`, 4000);
                }
              },
            },
            '复制待抓单词',
          ),
        ),
        h(
          'div',
          { class: 'row__sub', style: 'margin-top:10px' },
          '浏览器拿不到有道页面（无 CORS），但别的工具能拿到。两种导法都支持：① 用 tools/fetch-examples.mjs 在 Mac 上批量抓，得到 JSON；② 用 iOS 快捷指令抓 HTML，每页前面加一行「@@@WORD 单词」再合并成一个文本文件。选进来就能用，导入后会写进本机缓存。',
        ),
      ),
    ),
  );

  // 数据维护
  mount(view, 
    h('div', { class: 'panel__title' }, '维护'),
    h(
      'div',
      { class: 'panel' },
      h(
        'div',
        { class: 'row' },
        h(
          'div',
          { class: 'row__label' },
          '重置复习进度',
          h('div', { class: 'row__sub' }, '单词内容保留，只清空艾宾浩斯排期'),
        ),
        h(
          'button',
          {
            class: 'btn btn--danger',
            type: 'button',
            onclick: async () => {
              if (!confirm('确定要重置所有复习进度吗？')) return;
              await idbClear('states');
              S.states.clear();
              S.current = null;
              toast('复习进度已重置');
              render();
            },
          },
          '重置',
        ),
      ),
      h(
        'div',
        { class: 'row' },
        h(
          'div',
          { class: 'row__label' },
          '清空全部数据',
          h('div', { class: 'row__sub' }, '删除词库、图片和进度'),
        ),
        h(
          'button',
          {
            class: 'btn btn--danger',
            type: 'button',
            onclick: async () => {
              if (!confirm('确定要清空全部数据吗？这个操作不可撤销。')) return;
              await Promise.all([idbClear('cards'), idbClear('states'), idbClear('images'), idbClear('meta')]);
              for (const url of S.imageUrls.values()) URL.revokeObjectURL(url);
              S.imageUrls.clear();
              await loadLibrary();
              toast('已清空');
              render();
            },
          },
          '清空',
        ),
      ),
    ),
  );

  // 关于
  const cols = src.columns || {};
  mount(view, 
    h('div', { class: 'panel__title' }, '表格里的列'),
    h(
      'div',
      { class: 'panel' },
      ...[
        { label: '单词', key: 'word' },
        { label: '释义', key: 'meaning' },
        { label: '备注（个性记忆）', key: 'note' },
        { label: '图片', key: 'image' },
        { label: '英式口音', key: 'uk', auto: true },
        { label: '美式口音', key: 'us', auto: true },
        { label: '示例链接', key: 'example', auto: true },
      ].map(({ label, key, auto }) => {
        const idx = src.columns?.[key];
        const known = Number.isInteger(idx) && idx >= 0;
        return h(
          'div',
          { class: 'row' },
          h('div', { class: 'row__label' }, label),
          h(
            'div',
            { class: 'row__value' },
            known ? `第 ${idx + 1} 列` : auto ? '自动生成' : '未识别',
          ),
        );
      }),
    ),
    h(
      'div',
      { class: 'hint', style: 'text-align: left; padding: 10px 6px 0' },
      '「自动生成」的三项不需要在表格里存在 —— App 会用「单词」列自己拼出发音和例句地址。想要更简单的表格，只留 单词 / 释义 / 图片 / 备注 四列就够了。',
    ),
  );

  mount(view, 
    h(
      'div',
      { class: 'hint' },
      `背单词 · 本地离线存储${src.tableName ? ` · 数据来自 ${src.sheetName} / ${src.tableName}` : ''}`,
    ),
  );
}

// ───────────────────────────────────────────────────────── 导航/渲染 ──

const TITLES = { review: '复习', auto: '轮播', settings: '设置' };

function render() {
  $('#title').textContent = TITLES[S.tab];

  for (const tab of $$('.tab')) {
    tab.setAttribute('aria-selected', String(tab.dataset.tab === S.tab));
  }

  const st = stats();
  const meta = $('#counts');
  if (S.cards.length === 0) meta.textContent = '';
  else if (S.tab === 'review') meta.textContent = `待复习 ${st.due} · 新词 ${st.fresh}`;
  else if (S.tab === 'auto') meta.textContent = `共 ${st.total} 个`;
  else meta.textContent = `${st.total} 个词`;

  if (S.tab === 'review') renderReview();
  else if (S.tab === 'auto') renderAuto();
  else renderSettings();
}

function switchTab(tab) {
  if (S.tab === tab) return;
  stopAuto();
  S.tab = tab;
  if (tab !== 'review') {
    S.current = null;
    S.revealed = false;
  }
  render();
}

// ──────────────────────────────────────────────────────── 文件选择 ──

let importing = false;

// File System Access 的文件句柄。支持的浏览器（桌面 Chrome / Edge）会把它存进
// IndexedDB，这样「手动更新」可以直接重读同一个文件，不用再弹选择器。
// iOS Safari 没有这个 API，只能重新选 —— 见 startImport()。
let numbersHandle = null;
let warnedNoHandle = false;

/** 有没有记住的文件句柄（决定「更新」按钮是直接读还是重新选）。 */
const canReuseHandle = () => !!numbersHandle;

async function ensureHandlePermission(handle) {
  try {
    const opts = { mode: 'read' };
    if ((await handle.queryPermission(opts)) === 'granted') return true;
    return (await handle.requestPermission(opts)) === 'granted';
  } catch {
    return false;
  }
}

async function rememberHandle(handle) {
  numbersHandle = handle;
  try {
    await idbPut('meta', { k: 'fileHandle', handle });
  } catch {
    /* 有些环境不支持把句柄存进 IndexedDB，忽略即可 */
  }
}

/**
 * 导入 Numbers 文件。
 * reuse=true 时先尝试复用上次记住的文件句柄（「手动更新」走这条）。
 */
async function startImport(reuse = false) {
  if (importing) return;

  // 1. 复用上次数文件（桌面 Chrome / Edge）
  if (reuse && numbersHandle) {
    if (await ensureHandlePermission(numbersHandle)) {
      try {
        await importNumbersFile(await numbersHandle.getFile());
        return;
      } catch (err) {
        console.warn('复用文件句柄失败，改为重新选择', err);
      }
    }
  } else if (reuse && typeof window.showOpenFilePicker !== 'function' && !warnedNoHandle) {
    // iOS Safari / Firefox：没有 File System Access API，拿不到文件句柄
    warnedNoHandle = true;
    toast('iOS 上更新需要重新选一次文件（系统限制），选完会自动同步', 3400);
  }

  // 2. 用 File System Access API 选，选完记住句柄
  if (typeof window.showOpenFilePicker === 'function') {
    try {
      const [handle] = await window.showOpenFilePicker({ multiple: false });
      if (handle) {
        await rememberHandle(handle);
        await importNumbersFile(await handle.getFile());
        return;
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return; // 用户取消
      console.warn('File System Access API 失败，退回 <input>', err);
    }
  }

  // 3. 兜底：普通 <input type=file>
  const input = $('#filePicker');
  input.value = '';
  input.click();
}

const pickFile = () => startImport(false);

function pickExampleFile() {
  const input = $('#examplePicker');
  input.value = '';
  input.click();
}

// ───────────────────────────────────────────────── 例句文件导入 ──

/** 把各种形状的例句数据统一成 { word: [{en, zh}] }。 */
function normalizeExampleImport(data) {
  const out = {};

  const take = (word, list) => {
    if (!word || !Array.isArray(list)) return;
    const rows = list
      .map((e) => ({
        en: String((e && (e.en ?? e.eng ?? e.sentence ?? e)) || '').trim(),
        zh: String((e && (e.zh ?? e.chn ?? e.translation)) || '').trim(),
      }))
      .filter((e) => e.en);
    if (rows.length) out[String(word).trim()] = rows;
  };

  if (Array.isArray(data)) {
    for (const item of data) take(item?.word, item?.examples);
    return out;
  }

  const source = data?.entries && typeof data.entries === 'object' ? data.entries : data;
  if (source && typeof source === 'object') {
    for (const [word, list] of Object.entries(source)) {
      if (Array.isArray(list)) take(word, list);
    }
  }
  return out;
}

/**
 * 导入例句文件。支持：
 *   - tools/fetch-examples.mjs 产出的 JSON
 *   - 「@@@WORD 单词」标记的合并文本（iOS 快捷指令那条路）
 */
async function importExampleFile(file) {
  const job = showLoading(`正在读取 ${file.name}…`);
  try {
    const text = await file.text();
    let map = null;

    const looksJson = file.name.toLowerCase().endsWith('.json') || text.trimStart().startsWith('{');
    if (looksJson) {
      try {
        map = normalizeExampleImport(JSON.parse(text));
      } catch {
        map = null;
      }
    }
    if (!map || Object.keys(map).length === 0) map = parseMarkedPages(text);

    const entries = Object.entries(map || {});
    if (!entries.length) {
      throw new Error('文件里没解析出例句（JSON 格式不对，或缺少 @@@WORD 标记）');
    }

    let words = 0;
    let count = 0;
    let unmatched = 0;
    for (const [word, list] of entries) {
      const card = S.cardById.get(word.toLowerCase());
      if (!card) {
        unmatched++;
        continue;
      }
      const examples = list.slice(0, 6);
      S.examples.set(card.id, { examples, defs: [] });
      await idbPut('examples', {
        id: card.id,
        examples,
        defs: [],
        source: 'imported',
        fetchedAt: Date.now(),
      });
      words++;
      count += examples.length;
    }

    job.close();
    const parts = [`${words} 个单词 / ${count} 条例句`];
    if (unmatched) parts.push(`跳过 ${unmatched} 个不在词库里的词`);
    toast(`已导入 ${parts.join('，')}`, 3200);
    render();
  } catch (err) {
    job.close();
    console.error(err);
    toast(`导入失败：${err.message || err}`, 4200);
  }
}

function initFilePicker() {
  const input = $('#filePicker');
  input.addEventListener('change', async () => {
    const file = input.files && input.files[0];
    if (!file || importing) return;
    importing = true;
    try {
      await importNumbersFile(file);
    } finally {
      importing = false;
      input.value = '';
    }
  });

  const exampleInput = $('#examplePicker');
  exampleInput.addEventListener('change', async () => {
    const file = exampleInput.files && exampleInput.files[0];
    if (!file) return;
    await importExampleFile(file);
    exampleInput.value = '';
  });
}

// ────────────────────────────────────────────────────────────── 启动 ──

async function init() {
  loadSettings();

  for (const tab of $$('.tab')) {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
  }

  // 首次交互解锁音频
  document.addEventListener('pointerdown', unlockAudio, { once: true, passive: true });

  // 空格 / 回车 也能翻面（外接键盘时方便）
  document.addEventListener('keydown', (e) => {
    const t = e.target;
    if (t && t.matches && t.matches('input, textarea')) return;
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      reveal();
    }
  });

  initFilePicker();

  // 存储层出错时别再静默吞掉（iOS 上连接被回收的情况以前会变成 unhandledrejection）
  let lastStorageToast = 0;
  window.addEventListener('unhandledrejection', (e) => {
    const msg = String((e.reason && e.reason.message) || e.reason || '');
    if (!/IndexedDB|IDBDatabase|transaction|object store/i.test(msg)) return;
    if (Date.now() - lastStorageToast < 5000) return;
    lastStorageToast = Date.now();
    toast(`存储出错：${msg}`, 4200);
  });

  try {
    await loadLibrary();
  } catch (err) {
    console.error(err);
  }

  // 恢复上次记住的 Numbers 文件句柄（桌面 Chrome / Edge 才有）
  try {
    const row = await idbGet('meta', 'fileHandle');
    if (row && row.handle) numbersHandle = row.handle;
  } catch {
    /* 句柄读不到就退回重新选文件 */
  }

  render();

  // 从后台切回来时，重新算一遍到期情况
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && S.tab === 'review' && !S.revealed) {
      render();
    }
  });

  // Service Worker
  if ('serviceWorker' in navigator) {
    try {
      await navigator.serviceWorker.register('./sw.js', { scope: './' });
    } catch (err) {
      console.warn('Service Worker 注册失败', err);
    }
  }
}

init();
