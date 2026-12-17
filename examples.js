/**
 * examples.js — 把各家词典的响应解析成例句 [{en, zh}]。
 *
 * 支持的来源：
 *   金山词霸 iciba.com/word?w=xxx —— 页面里的 __NEXT_DATA__ 带完整 JSON，**而且有 CORS**。
 *       注意：带 Referer 访问时 iciba 会把 Access-Control-Allow-Origin 去掉，
 *       所以 fetch 必须加 `referrerPolicy: 'no-referrer'`。加上之后纯前端就能直连，
 *       不需要任何服务端 —— 部署到 GitHub Pages 也能用。
 *   有道 dict.youdao.com —— 没有任何 CORS（fetch 一律 Failed to fetch），
 *       只能从快捷指令 / Mac 脚本 / Worker 拿到 HTML 再交给这里的正则。
 *       页面内嵌三块数据：
 *         blng_sents_part  sentence / sentence-translation   双语例句
 *         media_sents_part chn / eng                         影视例句
 *         auth_sents_part  foreign                           权威例句（常无中文）
 *   dictionaryapi.dev —— 有 CORS 但覆盖一般，留给最后兜底。
 */

const ESC = '(?:[^"\\\\]|\\\\.)*';

const RE_BILINGUAL = new RegExp(
  `sentence:"((?:[^"\\\\]|\\\\.)*)","sentence-eng":"${ESC}","sentence-translation":"((?:[^"\\\\]|\\\\.)*)"`,
  'g',
);
const RE_MEDIA = new RegExp(`chn:"(${ESC})",eng:"(${ESC})"`, 'g');
const RE_AUTH = new RegExp(`foreign:"(${ESC})"`, 'g');

/** 还原 JSON 字符串里的转义（\u003Cb\u003E 这类）。 */
function unescapeJson(s) {
  try {
    return JSON.parse(`"${s}"`);
  } catch {
    return s;
  }
}

function clean(s) {
  let out = unescapeJson(String(s || ''));
  out = out.replace(/<br\s*\/?>/gi, ' ');
  out = out.replace(/<[^>]+>/g, '');
  out = out
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * 从一页有道词典 HTML 里提取例句。
 *
 * @param {string} html
 * @returns {{en: string, zh: string}[]}
 */
export function extractExamplesFromHtml(html) {
  if (!html || typeof html !== 'string') return [];

  const out = [];
  const seen = new Set();

  const add = (en, zh) => {
    const e = clean(en);
    if (!e || seen.has(e)) return;
    seen.add(e);
    out.push({ en: e, zh: zh ? clean(zh) : '' });
  };

  for (const m of html.matchAll(RE_BILINGUAL)) add(m[1], m[2]);
  for (const m of html.matchAll(RE_MEDIA)) add(m[2], m[1]); // 注意顺序是 chn 在前
  for (const m of html.matchAll(RE_AUTH)) add(m[1], '');

  return out;
}

/**
 * 从有道 jsonapi 的返回（或 {examples:[...]}）里提取例句。
 * 这个结构比 HTML 干净，但页面更小 —— 给快捷指令当备选。
 */
export function extractExamplesFromJson(data) {
  const out = [];
  const seen = new Set();
  const add = (en, zh) => {
    const e = clean(en);
    if (!e || seen.has(e)) return;
    seen.add(e);
    out.push({ en: e, zh: zh ? clean(zh) : '' });
  };

  if (Array.isArray(data?.examples)) {
    for (const e of data.examples) add(e.en ?? e.eng ?? e.sentence ?? e, e.zh ?? e.chn ?? e.translation);
    return out;
  }

  for (const s of data?.media_sents_part?.sent || []) add(s.eng, s.chn);
  for (const s of data?.auth_sents_part?.sent || []) add(s.eng ?? s.foreign ?? s.en, s.chn);
  for (const pair of data?.blng_sents_part?.['sentence-pair'] || []) {
    add(pair?.sentence ?? pair?.['sentence-eng'] ?? pair?.eng, pair?.['sentence-translation'] ?? pair?.chn);
  }
  return out;
}

/**
 * 金山词霸 iciba.com。
 *
 * 两处数据来源，结构一样：
 *   1. `/_next/data/<buildId>/word.json?w=xxx` —— 纯 JSON，约 30KB，**不受 UA 影响**
 *   2. `www.iciba.com/word?w=xxx` 页面里的 `__NEXT_DATA__`
 *      （但手机 UA 会被 302 到 m.iciba.com，那边没有数据，所以优先用 1）
 *
 * buildId 会随 iciba 发版变化；拿法见 app.js 的 getIcibaBuildId()。
 *
 *   props.pageProps.initialReduxState.word.wordInfo
 *     .new_sentence[].sentences[]       { en, cn, from }   双语例句（最多）
 *     .collins[].entry[].example[]      { ex, tran }       柯林斯例句
 *     .bidec.parts[].means[].sentences[] { en, cn }        词典例句
 *     .baesInfo.symbols[0]              { ph_en, ph_am }   英/美音标
 */
function icibaWordInfo(data) {
  // __NEXT_DATA__ 里是 props.pageProps；/_next/data 的返回里 pageProps 直接在顶层
  const pageProps = data?.props?.pageProps ?? data?.pageProps;
  return pageProps?.initialReduxState?.word?.wordInfo || {};
}

export function extractExamplesFromIcibaData(data) {
  const out = [];
  const seen = new Set();
  const add = (en, zh) => {
    const e = clean(en);
    if (!e || seen.has(e)) return;
    seen.add(e);
    out.push({ en: e, zh: zh ? clean(zh) : '' });
  };

  const wi = icibaWordInfo(data);

  for (const group of wi.new_sentence || []) {
    for (const s of group.sentences || []) add(s.en, s.cn);
  }
  for (const collins of wi.collins || []) {
    for (const entry of collins.entry || []) {
      for (const ex of entry.example || []) add(ex.ex, ex.tran);
    }
  }
  for (const part of wi.bidec?.parts || []) {
    for (const mean of part.means || []) {
      for (const s of mean.sentences || []) add(s.en, s.cn);
    }
  }
  return out;
}

export function extractExamplesFromIciba(html) {
  if (!html || typeof html !== 'string') return [];
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return [];
  try {
    return extractExamplesFromIcibaData(JSON.parse(m[1]));
  } catch {
    return [];
  }
}

/** 从页面 HTML 里取 Next.js 的 buildId。 */
export function extractNextBuildId(html) {
  const m = String(html || '').match(/"buildId":"([^"]+)"/);
  return m ? m[1] : null;
}

/** 顺带取音标（目前 App 用不到，留给以后）。 */
export function extractPhoneticFromIcibaData(data) {
  const sym = icibaWordInfo(data)?.baesInfo?.symbols?.[0];
  if (!sym) return null;
  return { uk: sym.ph_en || '', us: sym.ph_am || '' };
}

/**
 * 从「已经转成纯文本」的页面里提取例句。
 *
 * iOS 快捷指令里如果用了「制作多信息文本」，HTML 就被抹成纯文本了，
 * 上面那几条吃 HTML 结构的正则就失效了。这里改成按「• 序号」切块，
 * 再用第一个中日韩字符把英文和中文分开。
 */
export function extractExamplesFromText(text) {
  const out = [];
  const seen = new Set();
  const add = (en, zh) => {
    const e = clean(en);
    if (!e || seen.has(e)) return;
    seen.add(e);
    out.push({ en: e, zh: zh ? clean(zh) : '' });
  };

  let region = String(text || '');
  const start = region.indexOf('双语例句');
  if (start >= 0) region = region.slice(start);
  const end = region.indexOf('查看更多');
  if (end >= 0) region = region.slice(0, end);

  const chunks = region.split(/[•·]\s*(?=\d)/).slice(1);
  const CJK = /[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff01-\uff60\u2018\u2019\u201c\u201d]/;

  for (const chunk of chunks) {
    let item = chunk.replace(/^\d+/, '').trim();
    if (!item) continue;

    // 去掉结尾的《词典名》出处标记
    item = item.replace(/《[^》]*》\s*$/, '').trim();
    if (!item) continue;

    const idx = item.search(CJK);
    if (idx < 0) {
      add(item, '');
    } else {
      add(item.slice(0, idx), item.slice(idx));
    }
  }
  return out;
}

/** 单页内容：先当 JSON 试，再按 HTML 解析，都不行就当纯文本。 */
function extractFromPage(page) {
  const trimmed = page.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const list = extractExamplesFromJson(JSON.parse(trimmed));
      if (list.length) return list;
    } catch {
      /* 不是合法 JSON，继续 */
    }
  }
  const fromHtml = extractExamplesFromHtml(page);
  if (fromHtml.length) return fromHtml;
  return extractExamplesFromText(page);
}

/**
 * 解析「多页合并」的文本：每页前面有一行 `@@@WORD 单词` 标记。
 * 这是给 iOS 快捷指令用的格式 —— 快捷指令只要把单词和页面内容拼起来就行，
 * 不用在快捷指令里写正则。页面内容可以是 HTML 也可以是 jsonapi 的 JSON。
 *
 * @param {string} text
 * @returns {Record<string, {en:string, zh:string}[]>}
 */
export function parseMarkedPages(text) {
  const result = {};
  const lines = String(text || '').split('\n');
  let word = null;
  let buffer = [];

  const flush = () => {
    if (!word) return;
    const examples = extractFromPage(buffer.join('\n'));
    if (examples.length) result[word] = examples;
  };

  for (const line of lines) {
    const m = line.match(/^@@@WORD\s+(.+?)\s*$/);
    if (m) {
      flush();
      word = m[1];
      buffer = [];
    } else {
      buffer.push(line);
    }
  }
  flush();
  return result;
}
