'use strict'

// cap-human-click —— 用真实 Chrome 的「拟人点击」通过 cap (format-2) 人机验证，拿回令牌
//
// cap 的挑战 = 64 个 hashwx PoW + 1 个 instrumentation。
//   · hashwx：外层 sha256(seed||序号) 播种，wasm 现场生成函数，内层 65536 次迭代 —— 纯 Node 也能算；
//   · instrumentation：每次下发的随机 JS，在 sandbox iframe 里读 DOM / layout / 原型 / API，
//     结果哈希后交服务端用同一套 mock 重算比对 —— 伪造不了，只能让真浏览器自己跑。
//
// 所以本模块不碰 PoW，只做一件事：把真 Chrome 打开，点得像个活人，等 widget 吐出 token。
// 真正的难点在「点得像人」，服务端会拿轨迹/时序给行为打分，见 README 的踩坑清单。

const fs = require('fs')
const puppeteer = require('rebrowser-puppeteer-core')

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  // Windows
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  // macOS
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  // Linux
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
]

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

function findChrome () {
  for (const p of CHROME_CANDIDATES) {
    if (!p) continue
    try { if (fs.existsSync(p)) return p } catch (_) {}
  }
  throw new Error('找不到 Chrome/Edge，请用 opts.executablePath 或环境变量 CHROME_PATH 指定')
}

/**
 * 把「uuid 或者整条验证链接」统一成 URL。
 * 传整条链接最稳：站点换域名、加参数都不用改代码。
 */
function buildUrl (uuidOrUrl, baseUrl) {
  const raw = String(uuidOrUrl || '').trim()
  if (!raw) throw new Error('缺少 uuid 或验证链接')
  if (/^https?:\/\//i.test(raw)) return raw
  const base = String(baseUrl || process.env.CAP_BASE_URL || '').replace(/\/+$/, '')
  if (!base) throw new Error('只给了 uuid 时必须提供 baseUrl（或环境变量 CAP_BASE_URL），例如 https://captcha.example.com')
  return `${base}/session?uuid=${encodeURIComponent(raw)}`
}

/**
 * 从一段文本（游戏弹窗正文、聊天记录、复制来的链接）里揪出 uuid。
 * cap 的 uuid 是 16 位 hex 的「本次会话」随机 id，不是玩家 UUID。
 */
function extractSessionUuid (text) {
  const m = String(text || '').match(/[?&]uuid=([0-9a-f]{8,64})/i)
  return m ? m[1].toLowerCase() : null
}

/**
 * 打开验证页、拟人点击、等 token。
 *
 * @param {string} uuidOrUrl  uuid，或完整的 https://<cap-host>/session?uuid=… 链接
 * @param {object} [opts]
 * @param {string}  [opts.baseUrl]        只给 uuid 时的站点根地址
 * @param {boolean} [opts.headful=false]  有头模式；被判定风险偏高、或想观察过程时开
 * @param {string}  [opts.executablePath] 浏览器路径
 * @param {number}  [opts.timeoutMs=60000] 等 token 的上限（PoW 正常 4~6s）
 * @param {(msg:string)=>void} [opts.onLog] 进度回调
 * @returns {Promise<string>} 形如 "9330a08a87924533:39e36c92365691325b866ec687a8a1"
 */
async function getCaptchaToken (uuidOrUrl, opts = {}) {
  const log = opts.onLog || (() => {})
  const url = buildUrl(uuidOrUrl, opts.baseUrl)

  const browser = await puppeteer.launch({
    executablePath: opts.executablePath || findChrome(),
    headless: !opts.headful,
    defaultViewport: { width: 1280, height: 900 },
    // 关键 1：puppeteer 默认带 --enable-automation，等于自报「我被自动化控制」。
    //         服务端会把它记进 hp.cdp / automated_browser 两个 flag。
    ignoreDefaultArgs: ['--enable-automation'],
    // 关键 2：靠这个开关让 navigator.webdriver 原生就是 false。
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check',
      '--lang=zh-CN',
      '--window-size=1280,900',
    ],
  })

  try {
    const page = await browser.newPage()
    // 关键 3：千万不要 Object.defineProperty(navigator, 'webdriver', ...)。
    //         覆盖后 getter 的 toString 不再是 native code，比不抹更容易被识破；
    //         也不要往页面里塞调试标记（会被记进 p.ig 列表）。
    page.on('pageerror', e => log('pageerror: ' + e.message))

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
    await sleep(1200)

    const box = await page.evaluate(() => {
      const w = document.querySelector('cap-widget')
      if (!w) return null
      const r = w.getBoundingClientRect()
      return { x: r.x, y: r.y, w: r.width, h: r.height }
    }).catch(() => null)
    if (!box) throw new Error('页面里没有 cap-widget：uuid 可能已过期，或不是从游戏内入口打开的会话')

    const cx = Math.round(box.x + box.w / 2)
    const cy = Math.round(box.y + box.h / 2)
    log(`widget 在 (${cx},${cy})，准备接近`)

    // 关键 4：widget 拿到 challenge 后只是「待命」，必须真实点击才开始求解。
    //         而且「人手动点就过、脚本点有时不过」的差别不在事件来源，而在行为特征：
    //         真人会从远处挪过来、分段接近、落点有几次 1~3px 微调；
    //         脚本 600ms 匀速直线冲过去点一下，行为分就低。
    //         每步都交给 Chrome 自己插值（steps），单次瞬移哪怕 6px 也会被算「跳」。
    //         总跨度控制在 ~250px 内：跨度太大同样命中 bh_warp_click。
    await page.bringToFront().catch(() => {})
    const lx = Math.max(10, cx - (200 + Math.random() * 120))
    const ly = Math.min(860, cy + (80 + Math.random() * 80))
    await page.mouse.move(lx, ly, { steps: 3 })
    await sleep(350 + Math.random() * 350)

    const seg = [
      [cx - 110 + (Math.random() - 0.5) * 40, cy + 58 + (Math.random() - 0.5) * 26],
      [cx - 42 + (Math.random() - 0.5) * 18, cy + 24 + (Math.random() - 0.5) * 12],
      [cx - 5, cy + 3],
    ]
    let px = lx
    let py = ly
    for (const [tx, ty] of seg) {
      const n = 12 + Math.floor(Math.random() * 8)
      const bow = 7 + Math.random() * 10
      const dir = Math.random() < 0.5 ? 1 : -1
      for (let i = 1; i <= n; i++) {
        const t = i / n
        const e = t * t * (3 - 2 * t)                     // smoothstep：两端慢中间快
        const x = px + (tx - px) * e + Math.sin(t * Math.PI) * bow * dir
        const y = py + (ty - py) * e + (Math.random() - 0.5) * 2
        await page.mouse.move(x, y, { steps: 2 + Math.floor(Math.random() * 3) })
        await sleep(6 + Math.random() * 16)
      }
      px = tx
      py = ty
      await sleep(140 + Math.random() * 220)              // 段间停顿
    }
    // 落点微调：真人第一次落点不会刚好是中心
    const jitters = 3 + Math.floor(Math.random() * 3)
    for (let i = 0; i < jitters; i++) {
      await page.mouse.move(cx + (Math.random() - 0.5) * 6, cy + (Math.random() - 0.5) * 4,
        { steps: 1 + Math.floor(Math.random() * 3) })
      await sleep(50 + Math.random() * 130)
    }
    await sleep(260 + Math.random() * 320)

    // 关键 5：page.mouse.click() 的 down/up 间隔是 0ms，会被判 bh_instant_press。
    //         人按按钮 100~200ms，必须手动 down → sleep → up。
    await page.mouse.down()
    await sleep(105 + Math.random() * 95)
    await page.mouse.up()
    log('已点击，等 PoW + 环境校验…')
    // 关键 6：点完立刻停手。之后任何鼠标瞬移都会被算进路径，重新触发 bh_warp_click。

    const end = Date.now() + (opts.timeoutMs || 60000)
    let lastNote = 0
    while (Date.now() < end) {
      const st = await page.evaluate(() => {
        const b = document.querySelector('[data-copy]')
        const v = b && b.getAttribute('data-copy')
        if (v && /^[0-9a-f]+:[0-9a-f]+$/i.test(v)) return { token: v }
        const f = document.querySelector('[data-cap-token]')
        const t = f && (f.textContent || '').trim()
        if (t && /^[0-9a-f]+:[0-9a-f]+$/i.test(t)) return { token: t }
        const s = document.querySelector('[data-cap-status]')
        return {
          token: null,
          status: s && !s.hidden ? String(s.textContent || '').trim() : '',
          text: String(document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 300),
        }
      }).catch(() => ({ token: null }))

      if (st.token) return st.token

      // 页面自己都说失败了就别干等到超时：抛出去，让上层换个 uuid 重来
      if (/验证失败|请重试|重新验证|服务繁忙|尝试次数/.test(st.text || '') &&
          !/正在验证/.test(st.text || '')) {
        throw new Error('服务端拒绝：' + String(st.text).slice(0, 90))
      }
      if (Date.now() - lastNote > 8000) {
        lastNote = Date.now()
        log(`等待中… ${(st.status || st.text || '').slice(0, 70)}`)
      }
      await sleep(700)
    }

    const why = await page.evaluate(() => {
      const s = document.querySelector('[data-cap-status]')
      const st = s && !s.hidden ? String(s.textContent || '').trim() : ''
      const body = String(document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 90)
      return (st ? st + ' / ' : '') + body
    }).catch(() => '?')
    throw new Error('等待令牌超时（页面状态：' + why + '）')
  } finally {
    await browser.close().catch(() => {})
  }
}

module.exports = { getCaptchaToken, extractSessionUuid, buildUrl, findChrome }

// 命令行直接测：
//   node index.js "https://<cap-host>/session?uuid=xxxxxxxxxxxxxxxx"
//   CAP_BASE_URL=https://<cap-host> node index.js xxxxxxxxxxxxxxxx --show
if (require.main === module) {
  const arg = process.argv[2]
  if (!arg) {
    console.log('用法: node index.js <uuid|验证链接> [--show]')
    console.log('      --show  有头模式，能看见浏览器')
    process.exit(1)
  }
  getCaptchaToken(arg, { headful: process.argv.includes('--show'), onLog: m => console.log('[cap]', m) })
    .then(t => { console.log('TOKEN', t); process.exit(0) })
    .catch(e => { console.error('FAIL', e.message); process.exit(1) })
}
