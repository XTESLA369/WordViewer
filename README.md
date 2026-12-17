# 背单词 · 艾宾浩斯复习

把 iCloud 里的 `EnglishIELTS.numbers` 当成词库，在 iPhone 上以「添加到主屏幕」的
App 形式复习。全部解析在手机本地完成，词库和进度都存在本机 IndexedDB 里，
不需要服务器，也不需要任何账号。

```
dist/                     ← 直接上传这个文件夹就能用
  index.html
  app.css  app.js         界面与复习调度
  numbers.js              .numbers 解析器（纯 JS，零依赖）
  examples.js             例句解析：金山词霸（JSON/HTML）+ 有道（HTML/JSON/纯文本）
  sw.js                   离线缓存
  _worker.js              Cloudflare Pages 入口：/api/examples 例句接口
  manifest.webmanifest
  icons/
tools/
  serve.mjs               本地静态服务器（开发用）
  make_icons.py           重新生成图标
  verify.mjs              和 numbers-parser 逐格对拍
  dump_reference.py       生成参照数据（需要 numbers-parser）
  e2e.mjs                 无头浏览器端到端测试
  test.sh                 一键跑全部测试
  fetch-examples.mjs      在 Mac 上批量抓有道例句，导出 JSON
  example-proxy-worker.js 独立 Worker 版例句代理（站点不在 Cloudflare 时用）
examples/
  simplified-template.numbers  四列最小表样例（可直接照抄）
```

## 表格结构

**只要四列就够了**（顺序无所谓）：

| 列 | 必填 | 用途 |
| --- | --- | --- |
| 单词 / word / 词汇 | ✅ 必需 | 卡片正面 |
| 释义 / 意思 / 中文 | 建议 | 卡片背面 |
| 备注 / 记忆 / note | 建议 | 卡片背面，自己写的联想 |
| 图片 / image | 可选 | 卡片背面，单元格里粘贴的图 |

发音和例句**不用存进表格** —— 它们本来就是从「单词」推导出来的公式，App 自己会拼：

| 表头关键字 | 省略时 |
| --- | --- |
| 英式 / 英音 / uk | 自动生成 `dictvoice?audio=<单词>&type=1` |
| 美式 / 美音 / us | 自动生成 `dictvoice?audio=<单词>&type=2` |
| 示例 / 例句 / 用法 | 自动生成 `result?word=<单词>&lang=en` |
| 录入日期 / 日期 | 可省略，纯记录用 |

### 那三列如果留着会怎样

留着也没问题，App 照样认，而且和自动生成的结果一致：

- **语音列**里是公式拼出来的 `dict.youdao.com/dictvoice?audio=anecdote&type=1`，
  App 用正则把 `audio=` 后面的单词抠出来，重建成能播放的完整地址。
  空格会被正确转义（`apartment block` → `apartment%20block`，有道对未转义的空格会报错）。
  某一行留空的话，直接退化成用「单词」列；表里写完整 URL 或只写单词也都认。
- **示例列**里是 `https://dict.youdao.com/result?word={anecdote}&lang=en`，
  花括号是公式拼接残留的，App 用 `/[{}]/g` 剔掉。

设置页「表格里的列」会把这两类区分开：表格里有的显示「第 N 列」，
没有的显示「自动生成」，省得你以为漏读了。

点击 🇬🇧 / 🇺🇸 才会去请求并播放，不点不耗流量。

### 把现在的表简化

`examples/simplified-template.numbers` 是一个只保留四列的最小样例，可以直接在
Numbers 里打开照抄格式。要简化你现在这张表：

1. 删掉「英式口音」「美式口音」「示例」三整列（以及表头）
2. 留下 单词 / 释义 / 备注（个性记忆）/ 图片
3. 存盘，到 App「设置 → 手动更新」重新选一次文件

导入完设置页「表格里的列」里那三项会变成「自动生成」，卡片上的发音按钮、
例句按钮、例句抓取全都照常工作。复习进度按单词保留，不会丢。

> 已实测：用 5 个词的四列表导入，`uk`/`us`/`example` 三列索引都是 -1，
> 生成出来的地址是 `dictvoice?audio=apartment%20block&type=1` 和
> `result?word=apartment%20block&lang=en`，和原来公式算出来的一致。

### 例句：抓取到卡片里，不跳转

翻面后卡片里直接列出例句（英文 + 中文翻译），不用点出去。后台抓一次、存进本机
IndexedDB，**之后离线也能看**。跳转只在实在抓不到时作为兜底，是角落里一行灰色小字
「网页上打开 ↗」，不是主路径。

App 按下面的顺序找例句，能用就用：

| 顺序 | 条件 | 来源 | 效果 |
| --- | --- | --- | --- |
| 1 | 已导入 / 已缓存 | 本机 IndexedDB | 中英对照，离线可用 |
| 2 | 站点自带 `/api/examples`（Cloudflare Pages） | 有道词典 | 中英对照 |
| 3 | 设置里填了代理地址 | 有道词典 | 中英对照 |
| 4 | **默认** | [金山词霸 iciba](https://www.iciba.com) | **中英对照，纯前端直连，GitHub Pages 也能用** |
| 5 | iciba 也没有 | [dictionaryapi.dev](https://dictionaryapi.dev) | 英文例句，约一半的词有 |
| 6 | 免费词典也没例句 | 退回英文释义 | 标成「英文释义」，总比空白强 |

**第 4 项是重点**：金山词霸的单词页带 CORS，纯前端就能直连，不需要任何服务端。
所以**部署到 GitHub Pages 也能零配置拿到中文例句** —— 实测 3 个词各 4 条，
`anecdote` 62 条、`best man` 32 条、`mitigate` 48 条可选。

> 有道那边纯前端确实没戏：实测 `/result`、`/w/`、`/jsonapi`、`/suggest` 的 fetch
> 全是 `Failed to fetch`；`jsonapi` 不支持 JSONP；页面带 `X-Frame-Options: SAMEORIGIN`。
> 但有道不是唯一选择 —— iciba 顶上来了。

## 例句是从哪来的

### 默认：直连金山词霸 iciba（零配置，静态托管可用）

`app.js` 的 `fetchFromIciba()` 直接请求 iciba，浏览器原生 fetch 就能拿到，**不需要代理、
不需要 Worker、不需要快捷指令**。这条路踩过两个坑，都绕过去了：

1. **iciba 收到 `Referer` 就会去掉 `Access-Control-Allow-Origin`**（实测）→
   所以请求统一加 `referrerPolicy: 'no-referrer'`。
2. **手机 UA 访问 `www.iciba.com/word?w=x` 会被 302 到 `m.iciba.com`**，而移动版页面
   没有数据（前端再拉）→ 所以改用 Next.js 的数据路由
   `/_next/data/<buildId>/word.json?w=x`，它不受 UA 影响，还只有 30KB。
   `buildId` 会随 iciba 发版变化，通过请求一个不存在的 `/_next/static/...` 路径
   拿到 404 页面（里面带 buildId，且响应带 CORS），缓存进 localStorage，
   遇到 404 再刷新一次。

### 可选：有道（Cloudflare Pages / 代理 / 导入文件）

想用有道的话有三种方式，都不影响默认那条路：

**方式一：Cloudflare Pages 自带（零配置）**

`dist` 上传到 Cloudflare Pages 后，`dist/_worker.js` 会自动提供 `/api/examples`，
同源访问有道。App 启动后第一次抓例句时会探测，能用就优先用它。

**方式二：独立 Worker**

把 `tools/example-proxy-worker.js` 部署成一个 Worker，地址填进「设置 → 代理地址」。

**方式三：不部署，用文件导入**

```bash
node tools/fetch-examples.mjs          # Mac 上批量抓有道例句，导出 JSON
```

或者在 iPhone 上用快捷指令抓页面 HTML，每页前面加一行 `@@@WORD 单词` 拼成一个文本文件，
再到 App「设置 → 导入例句」选进来。

> 为什么有道非要绕这一圈：它的四个接口都不带 `Access-Control-Allow-Origin`，
> 浏览器 `fetch` 一律 `Failed to fetch`；`jsonapi` 不支持 JSONP；页面带
> `X-Frame-Options: SAMEORIGIN`，iframe 嵌不进来。而快捷指令 / curl / Worker 都是原生
> 网络请求，没有 CORS 限制，能拿到 HTML。
> 正则本身完全没问题 —— `dist/examples.js` 用三条正则从有道 HTML 里抠例句，
> 实测每个词 6–8 条。

### 本地调试

```bash
node tools/serve.mjs          # 5178，自带 /api/examples（有道的同源接口）
```

### 设置页里的例句控制

- **自动抓取并缓存**：开着的话，导入 Numbers 文件后会在后台把没例句的词逐个抓一遍
  （节流 ~0.3 秒一个，100 个词约半分钟），抓到就落库。
- **已缓存例句 N / M**：进度。抓的过程中会实时更新。
- **抓齐**：手动补抓剩下的。**清空**：删掉所有例句缓存，下次重新抓。
- 卡片上有「重新抓取」按钮，单张强制重抓。
- **导入例句文件**：选方式二 / 方式三产出的文件。
- **复制待抓单词**：把还没有例句的单词复制出来，喂给快捷指令。

## 部署到 iPhone

### 1. 上传（任选其一，都免费）

三个都行，**例句都是开箱即用的**（默认走金山词霸 iciba，纯前端直连）：

- **GitHub Pages**：把 `dist` 里的文件推到仓库，Settings → Pages 里开启。
  注意免费账号要求**仓库是公开的**。
- **Cloudflare Pages**：Direct Upload 上传 `dist`。额外好处是 `_worker.js` 会生效，
  例句可以改用有道（在 App 里优先级高于 iciba）。
- **Netlify Drop**：把 `dist` 拖到 <https://app.netlify.com/drop>，最快。

> 一句话：**只想放 GitHub 就 GitHub Pages，够用**；想让例句走有道就接 Cloudflare Pages。

### 2. 添加到主屏幕

iPhone 用 **Safari** 打开上面拿到的地址 → 分享按钮 → **添加到主屏幕**。
之后从主屏幕图标进去就是全屏 App，没有地址栏。

> iOS 上 Service Worker（离线打开）要求 HTTPS 或 localhost。
> 用上面的托管地址就自动满足；如果只在局域网用 `http://192.168.x.x` 访问，
> 功能都正常，但拿不到离线缓存。

### 3. 第一次导入词库

打开 App → 点「选择 Numbers 文件」→ 在 iCloud 云盘里选 `EnglishIELTS.numbers`。
解析完会显示读到了多少单词、多少张图片。

### 4. 以后更新

Numbers 里改完表格并保存后，到 App 的 **设置 → 手动更新**，再选一次这个文件即可。
词条内容整体刷新，**复习进度按单词保留**，不会因为重新导入而归零。
导入结束会提示「新增 N · 更新 M」。

## 复习逻辑

遗忘曲线分 11 个阶段：

```
10 分钟 → 1 小时 → 12 小时 → 1 天 → 2 天 → 4 天 → 7 天 → 15 天 → 30 天 → 60 天 → 120 天
```

四个评分按钮对应：

| 按钮 | 效果 | 下次见面 |
| --- | --- | --- |
| 忘记 | 掉回第 1 阶段 | 1 分钟后 |
| 模糊 | 不升级 | 用当前阶段间隔 |
| 记得 | 升 1 级 | 下一阶段的间隔 |
| 秒答 | 升 2 级 | 跳两级后的间隔 |

按钮上会直接标出「下次多久再见」，不用猜。

**轮播**页是「定期随机播放」：每 N 秒（3/6/10/20 可调）自动换一张，前 45% 时间只
显示单词，之后自动翻面。抽卡按遗忘曲线到期情况加权随机 —— 逾期越久越容易被抽到，
同时保留随机性，不会每次都按固定顺序。轮播只是在放，**不点评分就不会改排期**。

新词每天有上限（10 / 20 / 40 / 不限），避免一次性倒给大脑几百个生词。

## 图片

单元格里粘贴的图片会被解析出来（走样式 → 填充 → 图片数据引用 → 包内 `Data/` 文件
这条链路），显示在卡片背面。超过 1024px 的大图导入时会自动缩成 JPEG 存进
IndexedDB —— 几百张原图会撑爆手机的存储配额。

## 本地开发

```bash
node tools/serve.mjs          # http://localhost:5178/ ，自带 /api/examples
node tools/serve.mjs 8080     # 换端口
```

本地服务器和 `dist/_worker.js` 用同一套例句逻辑，所以本地调试时例句也是
有道直连、同源，不需要额外开代理进程。

改了 `dist/` 里的文件后，把 `dist/sw.js` 顶部的 `VERSION` 加一，
否则已经装过 App 的设备会继续用旧缓存。

## 测试

### 一键跑（推荐）

```bash
./tools/test.sh
```

默认测 iCloud 里的 `EnglishIELTS.numbers`。第一次跑会自动装依赖：在项目里建
`.venv` 装 `numbers-parser`，在 `tools/` 里 `npm install puppeteer-core`。

```bash
./tools/test.sh ~/Desktop/别的表.numbers      # 指定文件
./tools/test.sh "" verify                    # 只跑解析器对拍
./tools/test.sh "" e2e                       # 只跑端到端
```

### 分开跑

**① 解析器对拍** —— 拿 `dist/numbers.js` 和 Python 的 `numbers-parser` 逐格比对：

```bash
python3 -m venv .venv && .venv/bin/pip install numbers-parser

.venv/bin/python tools/dump_reference.py \
  ~/Library/Mobile\ Documents/com~apple~Numbers/Documents/EnglishIELTS.numbers \
  /tmp/ref.json

node tools/verify.mjs \
  ~/Library/Mobile\ Documents/com~apple~Numbers/Documents/EnglishIELTS.numbers \
  /tmp/ref.json
```

输出 `0 处差异` 就是通过（退出码 0）。不带第二个参数时只打印解析结果。

**② 端到端** —— 无头浏览器里真的导入一次文件、翻面、评分、手动更新：

```bash
cd tools && npm install && cd ..
node tools/e2e.mjs ~/Library/Mobile\ Documents/com~apple~Numbers/Documents/EnglishIELTS.numbers
```

浏览器默认用 Microsoft Edge（`/Applications/Microsoft Edge.app`），
换别的加环境变量：`BROWSER_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"`。
截图会存到 `/tmp/e2e/`。

> `npm install` 如果报 `~/.npm` 不可写，加 `--cache /tmp/npmcache` 再试一次。

解析器已对拍过 4 个真实 Numbers 文件（含 389 行 / 1945 单元格、多 sheet、富文本、
货币单元格、启用了排序的表格），单元格差异为 0。

## 已知边界

- 只支持 Numbers 的扁平单文件格式（iCloud 里存的就是这种）。加密的文档不支持。
- 例句依赖第三方站点（默认金山词霸 iciba）。iciba 改版、加防盗链或改 `buildId`
  机制的话这条路会断，届时退回免费词典或换成「导入例句文件」。
  `buildId` 拿不到时会自动退回直接抓页面。
- 表格若启用了「排序」，App 按**物理存储顺序**读取（也就是你录入的顺序），
  而不是 Numbers 里那个排序视图。
- 合并单元格只取锚点格的值。
- 没有 `单词` 列的表会被跳过。
