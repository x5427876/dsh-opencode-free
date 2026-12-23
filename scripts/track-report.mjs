// Renders what the daily tracking workflow publishes, from the files its read-only
// job left in <dir>: `live.md`, `dsh.json` (step name → exit code), `dsh-live.md` and
// one `<step>.log` per step. A missing file is reported as missing, never as a pass.
//
//   node scripts/track-report.mjs pr <dir>      body of the DSH upgrade pull request
//   node scripts/track-report.mjs issue <dir>   body of the attention issue
//
// Reads RUN_URL, REPO_URL and GITHUB_SHA from the environment.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Every step a DSH upgrade must pass, in the order the workflow runs them. */
export const STEPS = {
  install: 'pnpm install',
  check: 'pnpm run check',
  replay: 'pnpm replay（離線）',
  'compat-l0': 'pnpm compat --l0-only（全部免費模型 L0）',
  live: 'pnpm live:check --tools（單一模型 L0–L2）',
}

/** Marks a pull request whose steps all passed on this main commit; the workflow skips it. */
export const verifiedMarker = sha => `<!-- verified on ${sha} -->`

const outcome = code => (code === undefined ? '未執行' : code === 0 ? '通過' : code === 2 ? '未完成（exit 2）' : `失敗（exit ${code}）`)
const details = (title, text) => ['', `<details><summary>${title}</summary>`, '', '```', text, '```', '</details>']
const tail = text => text.trimEnd().split('\n').slice(-40).join('\n')

export function pullRequestBody({ version, plugin, codes, logs, live, runUrl, repoUrl, sha }) {
  const passed = Object.keys(STEPS).every(step => codes[step] === 0)
  return [
    `npm \`@deepseek-ai/dsh\` 的 \`latest\` 是 \`${version}\`，比目前的 pin 新。由[每日追蹤](${runUrl})產生。`,
    '',
    '| 步驟 | 結果 |',
    '| --- | --- |',
    ...Object.entries(STEPS).map(([step, label]) => `| ${label} | ${outcome(codes[step])} |`),
    '',
    passed
      ? `全部通過。合併前讀新版的 release notes 與 manifest（[release checklist](${repoUrl}/blob/main/docs/release.md)）；pi-ai 與 schemastery 範圍已跟 adapter 對齊，其他 peer 沒有自動調整。\n\n**合併就會準備發佈插件 ${plugin}**：建立 Release 草稿並送到 npm 待核准區，你在 npm 用 2FA 核准後才公開。`
      : '還有步驟沒通過，先不要合併。每日追蹤會重跑，直到全部通過。',
    ...(live ? ['', '### 真實請求檢查', '', live.trimEnd()] : []),
    ...Object.keys(STEPS).filter(step => codes[step] !== undefined && codes[step] !== 0 && logs[step]).flatMap(step => details(`${step}.log（最後 40 行）`, tail(logs[step]))),
    ...(passed ? ['', verifiedMarker(sha)] : []),
    '',
  ].join('\n')
}

export function issueBody({ live, runUrl, repoUrl }) {
  return [
    `[每日追蹤](${runUrl})沒有全部成功。恢復正常後，這個 issue 會自動關閉。`,
    '',
    '### 真實請求檢查',
    '',
    live?.trimEnd() ?? '沒有產生結果，請看執行紀錄。',
    '',
    `若上面的結果是 \`ok\`，問題出在其他步驟（查詢 DSH 版本、升版或開 PR），請看執行紀錄。官方 CLI 的新擷取檔（有比對時）在該次執行的 \`track\` artifact。調整請求格式的做法見[升版評估](${repoUrl}/blob/main/docs/upgrade-evaluation.md#4-check-the-official-cli-payload)。`,
    '',
  ].join('\n')
}

function main([kind, dir]) {
  const read = name => {
    try {
      return readFileSync(join(dir, name), 'utf8')
    } catch {
      return undefined
    }
  }
  const { RUN_URL: runUrl, REPO_URL: repoUrl, GITHUB_SHA: sha } = process.env
  if (kind === 'issue') return issueBody({ live: read('live.md'), runUrl, repoUrl })
  if (kind !== 'pr') throw new Error('usage: node scripts/track-report.mjs pr|issue <dir>')
  const { version, plugin, ...codes } = JSON.parse(read('dsh.json'))
  const logs = Object.fromEntries(Object.keys(STEPS).map(step => [step, read(`${step}.log`)]))
  return pullRequestBody({ version, plugin, codes, logs, live: read('dsh-live.md'), runUrl, repoUrl, sha })
}

if (process.argv[1]?.endsWith('track-report.mjs')) console.log(main(process.argv.slice(2)))
