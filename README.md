# cap-human-click

用**真实 Chrome 的拟人点击**通过 [cap](https://github.com/tiagozip/cap)（format-2）人机验证，拿回一次性令牌。

不是破解 PoW，也不是伪造指纹 —— 是把浏览器打开，然后**点得像个活人**。

```js
const { getCaptchaToken } = require('cap-human-click')

const token = await getCaptchaToken('https://captcha.example.com/session?uuid=6b1ad3c42cfc4511')
// → "9330a08a87924533:39e36c92365691325b866ec687a8a1"
```

> 场景：服务器在你登录后弹一个「请先完成人机验证」，需要把网页验证的结果（令牌）填回游戏弹窗。这个模块负责中间那一段。

---

## 为什么不能"纯算"

cap 的新版挑战是 **64 个 hashwx + 1 个 instrumentation** 两部分拼起来的：

| 部分 | 是什么 | 能不能离线算 |
|---|---|---|
| `hashwx` × 64 | 外层 `sha256(salt‖LE64(nonce))` 播种 → wasm 现场生成函数 → 内层 65536 次迭代，阈值 `(2⁶⁴-1)/d` | **能**。纯 Node 约 30 万 hash/s，6 线程跑完 64 个 ~7.5s |
| `instrumentation` × 1 | 每次下发的**随机生成 JS**（base64+deflate-raw，约 23KB），注入 sandbox iframe，读真实 DOM / layout / 原型 / API，把结果哈希上交 | **不能**。服务端拿同一套 mock 重算比对 |

只算 PoW 提交，服务端直接回 `instr_failed`。所以这个模块完全不碰数学，只做一件事：**让真浏览器把 widget 跑完**。

同时它也不做"通用 stealth"那套 —— 桌面指纹补丁、`navigator.webdriver` 覆写之类的反而更容易暴露（见下表）。实测结论是：**瓶颈在行为特征，不在环境伪造**。

---

## 服务端到底在判什么

以下 flag 都是从真实响应里读出来的（`POST /cap/api/<uuid>/redeem` 返回的 `error` / `flags` 字段）：

| flag | 触发原因 | 本模块的对策 |
|---|---|---|
| `hp.cdp` / `ag:["cdp_trap"]` | 原生 puppeteer 的 CDP 会话有可探测特征 | 换 [`rebrowser-puppeteer-core`](https://github.com/rebrowser/rebrowser-puppeteer-core) 打补丁 |
| `automated_browser` | 启动参数带 `--enable-automation` | `ignoreDefaultArgs: ['--enable-automation']` |
| `natives_tampered` | 覆写了 `navigator.webdriver` 等原生 getter | **什么都不覆写**，靠 `--disable-blink-features=AutomationControlled` |
| `p.ig:["CAP_DEBUG"]` | 页面里塞了调试全局变量 | 不注入任何标记 |
| `behavior_no_interaction` | `moves: 0`，页面没收到鼠标事件 | 用 `page.mouse`（不是独立 CDPSession，后者事件不进页面） |
| `bh_instant_press` | down/up 间隔 < 10ms | 手动 `down()` → 停 105~200ms → `up()` |
| `bh_warp_click` | 轨迹里有大跨度瞬移（实测 `maxDeviation > 300` 中招） | 分段接近，总跨度 ≤ ~250px，每步都带 `steps` 让 Chrome 插值 |
| `env_failed` / `instr_failed` | 声明的环境与 instrumentation 探测结果不符 | 真浏览器跑，不干预 |

**关键认知**：用户手动点一下就过、脚本点有时不过 —— 差别不在事件是不是 CDP 发的（rebrowser 已经不留把柄），而在**鼠标从哪来、怎么到、按多久**。所以下面这些"多余动作"全都是必要的：

1. 先把鼠标移到远处，停 350~700ms
2. 分三段接近（段间停 140~360ms），每段带弧度、smoothstep 缓动
3. 落在按钮上再微调 3~5 次（每次 1~6px）
4. 停顿 260~580ms
5. 按下 → 停 105~200ms → 松开
6. **点完立刻停手**，之后任何移动都会被算进路径

---

## 安装

```bash
npm i cap-human-click
# 需要本机有 Chrome / Edge / Chromium；没有就用 CHROME_PATH 指定
```

Node ≥ 18。Windows / macOS / Linux 都会自动找浏览器。

## 用法

### 命令行

```bash
# 直接给整条链接最省事
node index.js "https://captcha.example.com/session?uuid=6b1ad3c42cfc4511"

# 或者给 uuid + 站点根地址
CAP_BASE_URL=https://captcha.example.com node index.js 6b1ad3c42cfc4511 --show
```

### 作为库

```js
const { getCaptchaToken, extractSessionUuid } = require('cap-human-click')

const uuid = extractSessionUuid(dialogText)        // 从弹窗正文/日志里抠 uuid

const token = await getCaptchaToken(uuid, {
  baseUrl: 'https://captcha.example.com',
  headful: true,                                    // 想看着它点就开
  onLog: m => console.log(m),
})
```

| 选项 | 默认 | 说明 |
|---|---|---|
| `baseUrl` | `process.env.CAP_BASE_URL` | 只给 uuid 时的站点根地址；给整条链接可省略 |
| `headful` | `false` | 有头模式。被判风险偏高、或要观察过程时开 |
| `executablePath` | 自动探测 | 浏览器路径 |
| `timeoutMs` | `60000` | 等 token 上限（正常 4~6s 就出） |
| `onLog` | 空函数 | 进度回调 |

返回值是一次性令牌，形如 `xxxx:xxxx`（32 hex : 40 hex）。

### 接进登录流程

`example/login-flow.js` 是完整可跑的接线示范：弹窗 → 点开链接 → 从 notice 抠 uuid → 取 token → 填回输入框 → 点确认。

```bash
node example/login-flow.js --dry      # 只看流程，不开浏览器
```

```mermaid
sequenceDiagram
  participant B as Bot
  participant S as Game Server
  participant C as cap (Chrome)
  B->>S: 提交账号密码
  S-->>B: 弹窗①：code 输入框 + 「确认验证」 + 「打开验证页面」
  B->>S: 点「打开验证页面」
  S-->>B: 弹窗② notice（5s 自动关）：…/session?uuid=xxxx
  B->>C: 打开该 URL
  C->>C: 拿 challenge（64 hashwx + 1 instrumentation）
  B->>C: 拟人点击（约 2~4s）
  C-->>B: token
  B->>S: 提交 code=token
  S-->>B: 放行，进世界
```

---

## 实测（format-2 线上环境）

```
 4.12s  拿到 uuid
 9.83s  challenge 下发（64 × hashwx + 1 × instrumentation）
11.93s  真实点击
16.45s  redeem 200 → token 9330a08a87924533:39e36c92…
19.82s  令牌提交
20.20s  服务器播报「加入了游戏」
```

`uuid → token` 约 **12 秒**（PoW 4s + 环境校验 6s）。改成拟人轨迹后连续多次通过；改之前 600ms 匀速直线冲过去，5 次挂 2 次。

**令牌不要缓存**：绑会话、约 10 分钟过期、redeem 一次即作废。

---

## 排查

| 现象 | 多半是 |
|---|---|
| `页面里没有 cap-widget` | uuid 已过期；或不是从游戏内入口点开的会话（这种 uuid 只对注册它的浏览器/时间窗有效） |
| `等待令牌超时` | 点了但没起来：看 `onLog` 里有没有"已点击"；有头模式看一眼是不是点空了 |
| `服务端拒绝：验证失败…` | 行为分太低。加大接近距离/停顿，或直接 `headful: true` |
| 一直 `bh_instant_press` | 用 `page.mouse.click()` 了，换 `down/up` 手动停 |
| 一直 `behavior_no_interaction` | 用了独立 CDPSession（如 `ghost-cursor`），事件不进页面，换 `page.mouse` |

---

## 已知边界

- 只对 **cap standalone + format-2** 验证过的路径有效；老版（纯 sha256、无 instrumentation）其实不需要浏览器，纯算更快。
- widget 必须是**点击门控**的（点了才开始求解）。若某部署改成自动开始，这段轨迹逻辑要跟着调。
- 依赖真实窗口尺寸与布局：`cap-widget` 必须在视口内，否则拿不到坐标。

## License

MIT © [chandou-code](https://github.com/chandou-code)

## 免责

仅供**自动化自己的账号**、减少重复劳动使用。请自行确认目标服务的用户协议是否允许自动化登录；不要用于绕过他人访问控制、批量注册或刷量。使用后果自负。
