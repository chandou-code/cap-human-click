'use strict'

// 集成示例：把 getCaptchaToken 接进「登录 → 人机验证 → 进服」的流程里
//
// 真实服务器（很多 cap 部署都是这个套路）会下发两轮自定义弹窗：
//   1) 验证弹窗：一个 code 输入框 + 一个「确认验证」按钮，正文里还藏一个可点的
//      「点击此处打开验证页面」；点它才会注册出一个一次性 uuid 的会话。
//   2) 5 秒后自动关掉的 notice 弹窗：正文里带 https://<cap-host>/session?uuid=…
//
// 所以顺序必须是：点开链接 → 从 notice 里抠 uuid → 拿 token → 填回 code → 点确认。
// 注意：uuid 只在点开链接之后才存在，也不能提前预生成；每次点开都是新会话，
// token 绑会话、约 10 分钟过期、兑换一次即作废，不要缓存复用。
//
// 跑起来看流程（不会开浏览器）：
//   node example/login-flow.js --dry
// 真解一次：
//   CAP_BASE_URL=https://<cap-host> node example/login-flow.js <uuid>

const { getCaptchaToken, extractSessionUuid } = require('..')

// ── 下面这三个函数对应你自己 bot 的收发能力，这里用假实现占位 ──────────────
const sendClick = (actionId, payload) => ({ state: 'sent', actionId, payload })
const log = (...a) => console.log('[flow]', ...a)

// 服务器下发的验证弹窗（字段名随服务端而定，这里用最常见的形状）
const dialogAfterLogin = {
  title: '请先完成人机验证',
  body: '为防止机器人，请点击此处打开验证页面 完成验证后回到这里点「确认验证」',
  inputs: [{ id: 'code', placeholder: '验证令牌' }],
  actions: [
    { id: 'verify_open', label: '点击此处打开验证页面', kind: 'text' },
    { id: 'verify', label: '确认验证' },
  ],
}

// 服务器随后推送的 notice（5 秒自动关）
const dialogNotice = (uuid) => ({
  title: '验证页面',
  body: `请在新窗口完成验证：https://captcha.example.com/session?uuid=${uuid} （5 秒后自动关闭）`,
  actions: [],
})

// ── 主流程 ───────────────────────────────────────────────────────────────
async function onVerifyDialog (dialog, { dryRun = false } = {}) {
  // 1) 先点开链接，让服务端注册会话
  const opener = dialog.actions.find(a => /verify_open|打开|open/i.test(a.id + a.label))
  if (!opener) throw new Error('弹窗里没有「打开验证页面」入口')
  sendClick(opener.id, {})
  log('已点开验证页面，等 notice 里的 uuid')

  // 2) 从 notice 正文抠 uuid（弹窗只活 5 秒，要第一时间抓）
  const notice = dialogNotice(dryRun ? '0123456789abcdef' : await waitNotice(8000))
  const uuid = extractSessionUuid(notice.body)
  if (!uuid) throw new Error('notice 里没有 uuid：' + notice.body.slice(0, 80))
  log('uuid =', uuid)
  if (dryRun) return { uuid, token: '(dry-run 不取)' }

  // 3) 拿 token（这一步会起 Chrome，5~7 秒）
  const token = await getCaptchaToken(uuid, {
    headful: process.env.HEADFUL === '1',
    onLog: m => log('[cap]', m),
  })
  log('token =', token.slice(0, 20) + '…')

  // 4) 填回 code 再点确认
  const btn = dialog.actions.find(a => /verify|确认/i.test(a.id + a.label))
  sendClick(btn.id, { code: { type: 'string', value: token } })
  log('令牌已提交，等服务器放行')
  return { uuid, token }
}

// 占位：真实实现里这里是等下一个 show_dialog 包到达
function waitNotice (ms) {
  return new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error(`等 notice 超时（${ms}ms）`)), ms)
  })
}

module.exports = { onVerifyDialog }

if (require.main === module) {
  const dryRun = process.argv.includes('--dry')
  if (!dryRun && !process.argv[2]) {
    console.log('用法: node example/login-flow.js --dry        # 只看流程')
    console.log('      CAP_BASE_URL=... node example/login-flow.js <uuid>')
    process.exit(1)
  }
  onVerifyDialog(dialogAfterLogin, { dryRun })
    .then(r => log('done', JSON.stringify(r).slice(0, 120)))
    .catch(e => { console.error('FAIL', e.message); process.exit(1) })
}
