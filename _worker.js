/**
 * _worker.js — Cloudflare Pages「高级模式」入口。
 *
 * 把 dist 整个上传到 Cloudflare Pages 后，这个文件会自动生效：
 *   /api/examples?q=word  → 转发有道词典，返回例句 JSON（同源，没有 CORS 问题）
 *   其它所有路径          → 交给静态资源（env.ASSETS）
 *
 * 有了它，App 不需要配置任何代理地址，例句就能直接抓进卡片里。
 * 部署到别的静态托管（Netlify / GitHub Pages）时这个文件不起作用，
 * App 会自动退回 dictionaryapi.dev + 可选的代理地址。
 */

const YOUDAO = 'https://dict.youdao.com/jsonapi';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,OPTIONS',
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=604800',
      ...CORS,
    },
  });

const clean = (s) =>
  String(s ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();

function extractExamples(data) {
  const out = [];
  const seen = new Set();
  const add = (en, zh) => {
    const e = clean(en);
    if (!e || seen.has(e)) return;
    seen.add(e);
    out.push({ en: e, zh: clean(zh) });
  };

  for (const s of data?.media_sents_part?.sent || []) add(s.eng, s.chn);
  for (const s of data?.auth_sents_part?.sent || []) add(s.eng, s.chn);
  // 双语例句：sentence 是纯文本，sentence-eng 带 <b> 高亮，优先用前者
  for (const pair of data?.blng_sents_part?.['sentence-pair'] || []) {
    add(pair?.sentence ?? pair?.['sentence-eng'] ?? pair?.eng, pair?.['sentence-translation'] ?? pair?.chn);
  }
  return out;
}

async function handleExamples(url) {
  const word = url.searchParams.get('q') || url.searchParams.get('word');
  if (!word) return json({ error: 'missing q' }, 400);

  const dicts = JSON.stringify({
    count: 99,
    dicts: [['ec'], ['media_sents_part'], ['auth_sents_part'], ['blng_sents_part']],
  });

  try {
    const res = await fetch(
      `${YOUDAO}?q=${encodeURIComponent(word)}&dicts=${encodeURIComponent(dicts)}`,
      { headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' } },
    );
    if (!res.ok) return json({ error: `upstream ${res.status}` }, 502);

    const data = await res.json();
    const simple = data?.simple?.word?.[0] || {};
    return json({
      word,
      phonetic: { uk: simple.ukphone || '', us: simple.usphone || '' },
      examples: extractExamples(data).slice(0, 8),
    });
  } catch (err) {
    return json({ error: `fetch failed: ${err.message}` }, 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/examples') {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      return handleExamples(url);
    }

    // 其它请求照常交给静态资源
    return env.ASSETS.fetch(request);
  },
};
