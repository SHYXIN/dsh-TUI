/**
 * 下一句输入建议（composer ghost text，settings
 * `dsh-tui.composer.nextInputSuggestion`，Discussion #2087）回归：
 *  - 开关默认关闭：回合落定零 sideQuestion 调用、零 ghost 渲染。
 *  - 触发：回合落定（working true→false）+ 空草稿 → 恰一次调用；回答
 *    落定后 ghost 出现在空输入行（保留的空 caret 单元之后）。
 *  - 键语义：Enter 走既有提交管线（命令先试、否则 channel.submit，
 *    not-ready 拒收）；Tab 填充为可编辑草稿；Esc 仅清 ghost（不触发
 *    rewind 双击臂）；任意打字/箭头先清 ghost 再走正常路径。
 *  - 取消三件套：在途调用遇新回合被 abort 且迟到答案丢弃；会话切换
 *    retire；打字即清。
 *  - sideQuery 能力缺失：零调用。NONE / 超时：无 ghost、无任何提示。
 *  - idle 不刷新：打字清掉后空回草稿也不重新发起（调用数不变）。
 * 运行：node --import tsx/esm scripts/verify-ghost-suggestion.tsx
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'

process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_LANG = 'zh'
const fixtureHome = mkdtempSync(join(tmpdir(), 'verify-ghost-'))
process.env.HOME = fixtureHome
process.env.USERPROFILE = fixtureHome

const [React, { Terminal: XTerm }, ui, prefs, { setLang }, { PromptInput }, { LOCAL_COMMANDS }] = await Promise.all([
  import('react'),
  import('@xterm/headless'),
  import('../src/ui.js'),
  import('../src/tuiDisplayPrefs.js'),
  import('../src/i18n.js'),
  import('../src/components/PromptInput.js'),
  import('../src/commands.js'),
])
const { render, ThemeProvider } = ui
const { applyGhostSuggestionEnabled } = prefs
const ghostStore = await import('../src/components/ghostSuggestion.js')
const { resetGhostSuggestionForTest } = ghostStore
setLang('zh')

const ROWS = 24
let failures = 0
function check(name: string, ok: boolean, extra = ''): void {
  if (ok) console.log('PASS: ' + name)
  else { failures += 1; console.error('FAIL: ' + name + (extra ? '  (' + extra + ')' : '')) }
}
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const ESC = String.fromCharCode(27)

/** 可编排的 sideQuestion：记录调用、可流式/落定/失败，尊重 abort 信号
 *  （真实 sideQuery 的合同：被 abort 时回 null 无 error）。 */
function scriptedAsk() {
  const calls: string[] = []
  let settle: ((outcome: { answer: string | null; error?: string }) => void) | null = null
  const ask = (question: string, options?: { signal?: AbortSignal }) => {
    calls.push(question)
    const onAbort = (): void => { settle?.({ answer: null }); settle = null }
    options?.signal?.addEventListener('abort', onAbort, { once: true })
    return new Promise(resolve => { settle = resolve })
  }
  return {
    calls,
    ask,
    finish(answer: string) { settle?.({ answer }); settle = null },
  }
}

interface FakeChannel {
  version: number
  rows: unknown[]
  working: boolean
  agentId: string
  pending: unknown[]
  attachedContexts: unknown[]
  ready: true
  submitted: string[]
  notices: string[]
  rewindRequests: number
  commands: { name: string; raw: string }[]
  setWorking(next: boolean): void
  setAgentId(id: string): void
  emit(): void
  [key: string]: unknown
}

function makeChannel(ask: ReturnType<typeof scriptedAsk>, over: Record<string, unknown> = {}): FakeChannel {
  const listeners = new Set<() => void>()
  const channel: FakeChannel = {
    version: 0,
    rows: [{ kind: 'user', id: 0 }, { kind: 'assistant', id: 1 }],
    working: false,
    agentId: 'sess-ghost',
    pending: [],
    attachedContexts: [],
    ready: true,
    submitted: [],
    notices: [],
    rewindRequests: 0,
    commands: [],
    status: 'idle',
    notifications: [],
    sideQuestion: ask.ask,
    commandCompletions: () => [],
    commandList: [],
    // 忠实于真 DSH 通道：全部本地命令都由后端供（空数组会让每个本地
    // 命令都判「后端不可用」而拒绝派发——那是另一条行为，不是本回归的对象）。
    backendCapabilities: { backendId: 'dsh', backendLabel: 'DSH', sideQuery: true, commands: LOCAL_COMMANDS.map(entry => entry.name) },
    mode: { plan: false },
    sessionColor: '',
    submit(text: string) { channel.submitted.push(text) },
    steer() {},
    cancel() {},
    clear() {},
    notify(text: string) { channel.notices.push(text) },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    emit() { channel.version += 1; for (const listener of [...listeners]) listener() },
    setWorking(next: boolean) { channel.working = next; channel.emit() },
    setAgentId(id: string) { channel.agentId = id; channel.emit() },
    ...over,
  }
  return channel
}

class FakeStdout extends Writable {
  columns: number
  rows = ROWS
  isTTY = true
  term: import('@xterm/headless').Terminal
  constructor(term: import('@xterm/headless').Terminal, cols: number) { super(); this.term = term; this.columns = cols }
  _write(chunk: unknown, _e: BufferEncoding, cb: () => void) {
    this.term.write(String(chunk))
    cb()
  }
}
class FakeStderr extends Writable { isTTY = true; _write(_c: unknown, _e: BufferEncoding, cb: () => void) { cb() } }
class FakeStdin extends PassThrough { isTTY = true; setRawMode() { return this }; ref() { return this }; unref() { return this } }

/** 挂 PromptInput（被测组件本体）+ 订阅 channel 版本的重渲染包装。 */
async function mountPrompt(channel: FakeChannel, cols = 80) {
  const term = new XTerm({ cols, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(term, cols)
  const stdin = new FakeStdin()
  const Harness = () => {
    const [, bump] = React.useState(0)
    React.useEffect(() => (channel.subscribe as (l: () => void) => () => void)(() => bump(t => t + 1)), [channel])
    return (
      <PromptInput
        channel={channel as never}
        helpOpen={false}
        onToggleHelp={() => {}}
        onRunCommand={(name: string, raw: string) => { channel.commands.push({ name, raw }); return channel.commandConsumed === true }}
        selectionActive={false}
        onRewindRequest={() => { channel.rewindRequests += 1 }}
      />
    )
  }
  const app = await render(
    <ThemeProvider theme="dark"><Harness /></ThemeProvider>,
    { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, stderr: new FakeStderr() as unknown as NodeJS.WriteStream, exitOnCtrlC: false, patchConsole: false },
  )
  await delay(300)
  const screen = (): string => {
    const buf = term.buffer.active
    const out: string[] = []
    for (let y = 0; y < ROWS; y += 1) out.push(buf.getLine(y)?.translateToString(true) ?? '')
    return out.join('\n')
  }
  return { channel, stdin, screen, unmount: async () => { await app.unmount() } }
}

/** 单场景脚手架：全新 channel + 挂载 + 用例间复位。 */
async function scenario(over: Record<string, unknown> = {}, cols = 80) {
  resetGhostSuggestionForTest()
  applyGhostSuggestionEnabled(false)
  const ask = scriptedAsk()
  const channel = makeChannel(ask, over)
  const frame = await mountPrompt(channel, cols)
  return { ask, ...frame }
}

// ── G1: 默认关闭 → 回合落定零调用、零渲染 ────────────────────────────
{
  const { ask, channel, screen, unmount } = await scenario()
  channel.setWorking(true)
  await delay(150)
  channel.setWorking(false)
  await delay(300)
  check('G1a. 关闭时回合落定零 sideQuestion 调用', ask.calls.length === 0)
  check('G1b. 关闭时屏幕无 ghost 文本', !screen().includes('下一步'))
  await unmount()
}

// ── G2: 开启 → 落定触发恰一次；回答落定后 ghost 上屏 ──────────────────
{
  const { ask, channel, screen, unmount } = await scenario()
  applyGhostSuggestionEnabled(true)
  // enable 是 live 设置：开关本身触发一次 effect（mount 后 idle 有对话行）
  await delay(200)
  check('G2a. 开启即按当前 idle 状态发起一次', ask.calls.length === 1)
  check('G2b. 请求携带 side-question 上下文契约', ask.calls[0]?.includes('<side-question-context>') === true
    && ask.calls[0]?.includes('Predict the single line') === true)
  ask.finish('把回归脚本补齐')
  await delay(300)
  check('G2c. 回答落定后 ghost 出现在输入行', screen().includes('把回归脚本补齐'), screen())
  check('G2d. 幽灵行不产生提交通知', channel.submitted.length === 0 && channel.notices.length === 0)
  await unmount()
}

// ── G3: Enter 直接发送（既有提交管线：命令先试，未消费则提交）──────────
{
  // 命令形态：本地命令 /recap 经 onRunCommand 派发并被消费
  const consumed = await scenario({ commandConsumed: true })
  applyGhostSuggestionEnabled(true)
  await delay(200)
  consumed.ask.finish('/recap')
  await delay(300)
  consumed.stdin.write('\r')
  await delay(300)
  check('G3a. ghost 是本地命令时先过命令解析（onRunCommand 派发 recap）',
    consumed.channel.commands.some(entry => entry.name === 'recap'),
    JSON.stringify(consumed.channel.commands))
  check('G3b. 命令被消费时不提交文本', consumed.channel.submitted.length === 0,
    JSON.stringify(consumed.channel.submitted))
  check('G3c. 发送后 ghost 消失', !consumed.screen().includes('/recap'))
  await consumed.unmount()

  // 普通文本形态：非命令 ghost 走 channel.submit 原文
  const plain = await scenario()
  applyGhostSuggestionEnabled(true)
  await delay(200)
  plain.ask.finish('帮我把测试补齐')
  await delay(300)
  plain.stdin.write('\r')
  await delay(300)
  check('G3d. 普通文本 ghost 走 channel.submit 原文', plain.channel.submitted.includes('帮我把测试补齐'),
    JSON.stringify(plain.channel.submitted))
  check('G3e. 发送后 ghost 消失', !plain.screen().includes('帮我把测试补齐'))
  await plain.unmount()
}

// ── G4: Tab 填充为可编辑草稿 ──────────────────────────────────────────
{
  const { ask, channel, stdin, screen, unmount } = await scenario()
  applyGhostSuggestionEnabled(true)
  await delay(200)
  ask.finish('帮我把测试补齐')
  await delay(300)
  stdin.write('\t')
  await delay(300)
  check('G4a. Tab 后建议文本成为草稿（仍可见）', screen().includes('帮我把测试补齐'))
  check('G4b. Tab 填充不发送', channel.submitted.length === 0)
  // 继续编辑：追打一个字，草稿仍在且追加
  stdin.write('！')
  await delay(200)
  check('G4c. 填充后可继续编辑（追加字符）', screen().includes('帮我把测试补齐！'), screen())
  await unmount()
}

// ── G5: 任意打字即清（不拦截输入本身）─────────────────────────────────
{
  const { ask, stdin, screen, unmount } = await scenario()
  applyGhostSuggestionEnabled(true)
  await delay(200)
  ask.finish('这一句是建议')
  await delay(300)
  check('G5a. 打字前 ghost 在场', screen().includes('这一句是建议'))
  stdin.write('y')
  await delay(250)
  check('G5b. 首个按键清掉 ghost', !screen().includes('这一句是建议'), screen())
  check('G5c. 该按键本身正常入草稿', screen().includes('y'))
  await unmount()
}

// ── G6: Esc 仅清 ghost（不触发 rewind 双击臂）────────────────────────
{
  const { ask, channel, stdin, screen, unmount } = await scenario()
  applyGhostSuggestionEnabled(true)
  await delay(200)
  ask.finish('按 Esc 试试')
  await delay(300)
  stdin.write(ESC)
  await delay(300)
  check('G6a. Esc 清掉 ghost', !screen().includes('按 Esc 试试'))
  check('G6b. Esc 不触发 rewind 请求', channel.rewindRequests === 0)
  await unmount()
}

// ── G7: 在途调用遇新回合被 abort，迟到答案丢弃 ────────────────────────
{
  const { ask, channel, screen, unmount } = await scenario()
  applyGhostSuggestionEnabled(true)
  await delay(200)
  check('G7a. 在途请求已发出', ask.calls.length === 1)
  channel.setWorking(true)
  await delay(150)
  // abort 后真实合同回 null；这里模拟迟到答案（未被 abort 的路径）
  ask.finish('迟到的答案')
  await delay(300)
  check('G7b. 新回合后迟到答案不上屏', !screen().includes('迟到的答案'), screen())
  channel.setWorking(false)
  await delay(300)
  check('G7c. 回合落定重新恰一次请求（总数 2）', ask.calls.length === 2, String(ask.calls.length))
  await unmount()
}

// ── G8: 会话切换 retire ──────────────────────────────────────────────
{
  const { ask, channel, screen, unmount } = await scenario()
  applyGhostSuggestionEnabled(true)
  await delay(200)
  ask.finish('旧会话的建议')
  await delay(300)
  check('G8a. 切换前 ghost 在场', screen().includes('旧会话的建议'))
  channel.setAgentId('sess-other')
  await delay(300)
  check('G8b. 会话切换后 ghost 退休', !screen().includes('旧会话的建议'))
  // 切换本身是「落到一个 idle 且有对话的会话」——对齐 auto-recap 的 on-open
  // 先例：新会话立刻获得自己的建议请求（这是设计行为，不是刷新）。
  check('G8c. 新会话获得自己的建议请求（总数 2）', ask.calls.length === 2, String(ask.calls.length))
  await unmount()
}

// ── G9: sideQuery 能力缺失 → 零调用 ──────────────────────────────────
{
  const { ask, channel, unmount } = await scenario({
    backendCapabilities: { backendId: 'dsh', backendLabel: 'DSH', sideQuery: false, commands: [] },
  })
  applyGhostSuggestionEnabled(true)
  await delay(200)
  channel.setWorking(true)
  await delay(100)
  channel.setWorking(false)
  await delay(300)
  check('G9. sideQuery 缺失时零调用', ask.calls.length === 0, String(ask.calls.length))
  await unmount()
}

// ── G10: NONE / 空答案 → 无 ghost、无提示 ────────────────────────────
{
  const { ask, channel, screen, unmount } = await scenario()
  applyGhostSuggestionEnabled(true)
  await delay(200)
  ask.finish('NONE')
  await delay(300)
  check('G10. NONE 答案无 ghost、无通知', !screen().includes('NONE') && channel.notices.length === 0)
  await unmount()
}

// ── G11: 超时（3000ms 预算耗尽）静默无 ghost ─────────────────────────
{
  const { ask, screen, unmount } = await scenario()
  applyGhostSuggestionEnabled(true)
  await delay(200)
  // 不 finish：等预算耗尽（abort → 假 ask 回 null → 静默）
  await delay(3400)
  check('G11. 超时后无 ghost、无错误提示', !screen().includes('预测') && ask.calls.length === 1)
  await unmount()
}

// ── G12: idle 不刷新——打字清掉后清空草稿也不重新发起 ─────────────────
{
  const { ask, stdin, unmount } = await scenario()
  applyGhostSuggestionEnabled(true)
  await delay(200)
  ask.finish('这条建议会被打字清掉')
  await delay(300)
  stdin.write('q')
  await delay(200)
  // 退格清空草稿，回到「空 + idle」——但不再发起新请求
  stdin.write('\x7f')
  await delay(400)
  check('G12. 打字清掉后 idle 不刷新（仍只有一次调用）', ask.calls.length === 1, String(ask.calls.length))
  await unmount()
}

// ── G13: 窄终端截断（28 列）——ghost 单行不溢出、不换行 ────────────────
{
  const { ask, screen, unmount } = await scenario({}, 28)
  applyGhostSuggestionEnabled(true)
  await delay(200)
  ask.finish('这是一个非常长的建议文本用来验证窄终端下的单行截断行为是否安全')
  await delay(300)
  const rows = screen().split('\n')
  const withGhost = rows.filter(row => row.includes('这是一个非常长'))
  check('G13a. 窄终端 ghost 只占一行', withGhost.length === 1, JSON.stringify(withGhost))
  check('G13b. 截断后无第二行泄漏（省略号收尾或宽度内截断）', rows.every(row => !row.includes('行为是否安全')))
  await unmount()
}

console.log(failures === 0 ? '\nghost-suggestion: ALL PASS' : `\nghost-suggestion: ${failures} FAIL`)
process.exit(failures === 0 ? 0 : 1)
