// Asks whether Zen still answers the plugin's anonymous requests, and tells an
// exhausted quota from an admission refusal without a person comparing by hand.
//
//   pnpm live:check [--tools] [--report <file.md>]
//
// Runs the compat run for the pinned DSH on one free model (L0 and L1; `--tools` adds
// L2). Only when Zen refuses that run does it ask the official OpenCode CLI once from
// the same IP; only when the CLI is answered does it compare the CLI's request format
// with the capture baseline (ADR 0011) and, with --report, saves the new capture beside
// the report as `opencode-cli-capture.json`. Sends real anonymous requests.
//
// Exit 0: answered. 1: the plugin is refused or broken. 2: nothing was established.
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { DEFAULT_MODEL, isolatedCli, latestCli, officialBinary, officialFreeModels, unverified } from './opencode-cli.mjs'

const EXIT = { ok: 0, refused: 1, fault: 1, incomplete: 2 }
const CONTROL_TIMEOUT_MS = 120_000

/** The compat report for one model → what it says about Zen and the plugin. */
export function judge(report) {
  if (!report) return { kind: 'incomplete', reason: 'compat run 沒有產生報告' }
  if (report.exitCode === 0) return { kind: 'ok', reason: `通過 ${report.acceptance.requiredLayers.join('、')}` }
  if (report.catalogue?.error) return { kind: 'incomplete', reason: `讀不到官方模型清單：${report.catalogue.error}` }
  if (report.warmup && !report.warmup.ok) return { kind: 'fault', reason: report.warmup.error }
  const row = report.models[0]
  const reason = row?.reason || `compat run 結束碼 ${report.exitCode}`
  if (row?.verdict === 'rate-limited' || row?.verdict === 'gate-refused') return { kind: 'refused', reason }
  return { kind: report.exitCode === 1 ? 'fault' : 'incomplete', reason }
}

/**
 * @param steps `compat()` returns the compat report, `control()` whether the official
 *   CLI is answered from this IP, `compare()` the capture comparison as text.
 */
export async function liveCheck({ compat, control, compare }) {
  const first = judge(await compat())
  if (first.kind !== 'refused') return first
  if (!(await control())) return { kind: 'incomplete', reason: `${first.reason}；同一個 IP 的官方 CLI 也沒有得到回覆，匿名額度可能已用盡` }
  return { ...first, reason: `${first.reason}；同一個 IP 的官方 CLI 有得到回覆，屬於准入拒絕`, comparison: await compare() }
}

const HEADLINE = {
  ok: 'Zen 有回應外掛的匿名請求。',
  refused: 'Zen 拒絕外掛的請求，但接受官方 CLI。請比對請求格式並調整外掛。',
  fault: '外掛或 DSH 端有問題。',
  incomplete: '這次沒有驗證到結果，不代表外掛壞掉。',
}

export function renderReport(result, { dsh, model }) {
  const lines = [HEADLINE[result.kind], '', `- DSH：\`${dsh}\``, `- 模型：\`${model}\``, `- 結果：\`${result.kind}\`，${result.reason}`]
  if (result.comparison) lines.push('', '官方 CLI 與擷取基準的比對：', '', '```', result.comparison, '```')
  return `${lines.join('\n')}\n`
}

function runCompat({ dsh, model, tools }) {
  const out = mkdtempSync(join(tmpdir(), 'opf-live-'))
  try {
    spawnSync(process.execPath, ['scripts/compat-run.mjs', '--dsh', dsh, '--model', model, '--out', out, ...(tools ? ['--tools'] : [])], { stdio: ['ignore', 2, 2] })
    const file = readdirSync(out).find(name => name.endsWith('.json'))
    return file && JSON.parse(readFileSync(join(out, file), 'utf8'))
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}

/** One anonymous request through the official CLI. It can keep retrying a 429, so a timeout counts as no answer. */
async function officialAnswers(version, model) {
  const root = mkdtempSync(join(tmpdir(), 'opf-control-'))
  try {
    const binary = await officialBinary(version, `${process.platform}-${process.arch}`, root)
    const { dirs, env } = isolatedCli(root)
    return await new Promise(resolve => {
      const child = spawn(binary, ['run', '--standalone', '-m', `opencode/${model}`, 'Reply with OK only.'], { cwd: dirs.work, env, stdio: ['ignore', 'pipe', 'ignore'], timeout: CONTROL_TIMEOUT_MS, killSignal: 'SIGKILL' })
      let stdout = ''
      child.stdout.setEncoding('utf8').on('data', chunk => (stdout += chunk))
      child.on('error', () => resolve(false))
      child.on('close', code => resolve(code === 0 && stdout.trim() !== ''))
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function compareFormat(captureFile) {
  const result = spawnSync(process.execPath, ['scripts/opencode-latest.mjs', ...(captureFile ? ['--out', captureFile] : [])], { encoding: 'utf8' })
  return (result.stdout.trim() || result.stderr.trim()).slice(0, 8_000)
}

async function main() {
  const { values } = parseArgs({ options: { tools: { type: 'boolean', default: false }, report: { type: 'string' } } })
  const dsh = JSON.parse(readFileSync('package.json', 'utf8')).peerDependencies['@deepseek-ai/dsh-llm']
  let model = DEFAULT_MODEL
  let result
  try {
    const cli = await latestCli()
    const free = await officialFreeModels(cli)
    if (!free.length) unverified('the official list has no free model')
    model = (free.find(entry => entry.id === DEFAULT_MODEL) ?? free[0]).id
    result = await liveCheck({
      compat: () => runCompat({ dsh, model, tools: values.tools }),
      control: () => officialAnswers(cli, model),
      compare: () => compareFormat(values.report && join(dirname(values.report), 'opencode-cli-capture.json')),
    })
  } catch (error) {
    result = { kind: 'incomplete', reason: error.message }
  }
  if (values.report) writeFileSync(values.report, renderReport(result, { dsh, model }))
  console.log(`${result.kind}: ${result.reason}`)
  if (result.comparison) console.log(result.comparison)
  process.exitCode = EXIT[result.kind]
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main()
