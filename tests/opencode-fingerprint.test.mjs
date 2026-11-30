import assert from 'node:assert/strict'
import test from 'node:test'
import { compareFingerprints, fingerprintOf } from '../scripts/opencode-fingerprint.mjs'

const year = String(new Date().getFullYear())

// A captured main request as the official CLI sends it from `work` under `home`.
function captured({ version = '2.4.2', work = '/tmp/a/work', home = '/tmp/a/home', tools, env, headers = {} } = {}) {
  return {
    method: 'POST',
    path: '/inference/v1/chat/completions',
    headers: {
      authorization: 'Bearer public',
      'content-type': 'application/json',
      'user-agent': `opencode/latest/${version}/cli`,
      'x-opencode-session': 'ses_0123456789abAbCdEfGhIjKlMn',
      traceparent: '00-0123-4567-01',
      host: '127.0.0.1:1234',
      'content-length': '99',
      ...headers,
    },
    body: {
      model: 'deepseek-v4.1-flash-free',
      stream: true,
      messages: [
        { role: 'system', content: `Prompt.\nToday's date: Fri Nov 27 ${year}\n<env>\n${env ?? `  Working directory: ${work}\n  Is directory a git repo: no\n  Platform: linux`}\n</env>\nMore.` },
        { role: 'user', content: 'say hi' },
      ],
      tools: tools ?? [
        { type: 'function', function: { name: 'read', description: `Read a file in ${work}. Notes live in ${home}/.notes.`, parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
        { type: 'function', function: { name: 'websearch', description: `The current year is ${year}.`, parameters: { type: 'object', properties: {} } } },
      ],
    },
  }
}

const context = (overrides = {}) => ({ cliVersion: '2.4.2', platform: 'linux-x64', model: 'deepseek-v4.1-flash-free', baseUrl: 'https://opencode.ai/inference/openai/v1', basePath: '/inference/v1', work: '/tmp/a/work', home: '/tmp/a/home', ...overrides })

test('volatile values do not change the fingerprint', () => {
  const before = fingerprintOf(captured(), context())
  const after = fingerprintOf(
    captured({ version: '2.4.3', work: '/tmp/b/work', home: '/tmp/b/home', headers: { 'x-opencode-session': 'ses_ffffffffffffAbCdEfGhIjKlMn', traceparent: '00-9999-8888-01', host: '127.0.0.1:9', 'content-length': '7' } }),
    context({ cliVersion: '2.4.3', work: '/tmp/b/work', home: '/tmp/b/home' }),
  )
  assert.deepEqual(compareFingerprints(before, after), { kind: 'same', lines: [] })
})

test('the fingerprint keeps what the gate reads and drops transport headers', () => {
  const print = fingerprintOf(captured(), context())
  assert.deepEqual(print.env, ['Working directory', 'Is directory a git repo', 'Platform'])
  assert.deepEqual(print.headers, ['authorization', 'content-type', 'traceparent', 'user-agent', 'x-opencode-session'])
  assert.equal(print.userAgent, 'opencode/latest/<version>/cli')
  assert.deepEqual(print.endpoint, { baseUrl: 'https://opencode.ai/inference/openai/v1', path: '/chat/completions' })
  assert.equal(print.tools[0].description, 'Read a file in <workdir>. Notes live in <home>/.notes.')
  assert.equal(print.tools[1].description, 'The current year is <year>.')
})

test('a changed tool description is reported by tool name', () => {
  const before = fingerprintOf(captured(), context())
  const tools = captured().body.tools.map(tool => tool.function.name === 'read' ? { ...tool, function: { ...tool.function, description: 'Read any file.' } } : tool)
  const result = compareFingerprints(before, fingerprintOf(captured({ tools }), context()))
  assert.equal(result.kind, 'changed')
  assert.deepEqual(result.lines, ['tool read: description changed'])
})

test('added, removed, reordered tools and changed schemas are each reported', () => {
  const before = fingerprintOf(captured(), context())
  const [read, websearch] = captured().body.tools
  const glob = { type: 'function', function: { name: 'glob', description: 'Find files.', parameters: { type: 'object', properties: {} } } }
  const changedRead = { ...read, function: { ...read.function, parameters: { type: 'object', properties: { file: { type: 'string' } } } } }
  assert.deepEqual(compareFingerprints(before, fingerprintOf(captured({ tools: [read, websearch, glob] }), context())).lines, ['tool added: glob'])
  assert.deepEqual(compareFingerprints(before, fingerprintOf(captured({ tools: [read] }), context())).lines, ['tool removed: websearch'])
  assert.deepEqual(compareFingerprints(before, fingerprintOf(captured({ tools: [websearch, read] }), context())).lines, ['tool order changed: websearch read'])
  assert.deepEqual(compareFingerprints(before, fingerprintOf(captured({ tools: [changedRead, websearch] }), context())).lines, ['tool read: parameters changed'])
})

test('env labels, headers, the User-Agent form and the endpoint are compared', () => {
  const before = fingerprintOf(captured(), context())
  const after = fingerprintOf(
    captured({ env: '  Working directory: /x\n  Shell: bash', headers: { 'x-opencode-request': 'msg_1', 'user-agent': 'opencode/2.4.2' } }),
    context({ baseUrl: 'https://opencode.ai/zen/v1' }),
  )
  assert.deepEqual(compareFingerprints(before, after).lines, [
    'endpoint base URL: https://opencode.ai/inference/openai/v1 -> https://opencode.ai/zen/v1',
    'User-Agent form: opencode/latest/<version>/cli -> opencode/<version>',
    'header added: x-opencode-request',
    'env field added: Shell',
    'env field removed: Is directory a git repo',
    'env field removed: Platform',
  ])
})

test('a different model is not comparable', () => {
  const before = fingerprintOf(captured(), context())
  const after = fingerprintOf(captured(), context({ model: 'other-free' }))
  assert.deepEqual(compareFingerprints(before, after), { kind: 'rebaseline', lines: ['baseline model deepseek-v4.1-flash-free is not in the official free list; captured with other-free'] })
})
