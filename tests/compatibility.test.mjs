import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { swapCompactionPrompt } from '../src/zen-compaction.ts'
import { ZEN_FAILURE_GUIDANCE, anonGateMarker, classifyZenFailure } from '../src/zen-failures.ts'
import { isEncryptedContentError, stripStaleReasoning } from '../src/zen-fetch.ts'
import {
  OPENCODE_USER_AGENT,
  PROVIDER_ID,
  requestHeader,
  resolveZenApiKey,
  sessionHeader,
} from '../src/zen-identity.ts'
import { freeModels } from '../src/zen-provider.ts'
import { modelFor, plugin } from './plugin-under-test.mjs'

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url)))
const srcUrl = new URL('../src/', import.meta.url)
const sources = await Promise.all(
  (await readdir(srcUrl))
    .filter((name) => name.endsWith('.ts'))
    .map(async (name) => ({ name, text: await readFile(new URL(name, srcUrl), 'utf8') })),
)
const libUrl = new URL('../lib/', import.meta.url)
const hostFiles = (await readdir(libUrl)).filter((f) => f.endsWith('.js')).sort()
const host = (await Promise.all(hostFiles.map((f) => readFile(new URL(f, libUrl), 'utf8')))).join('\n')
const { PiAiAdapter } = await import('@deepseek-ai/dsh-llm-pi-ai')
const { resolveRetryPolicy } = await import('@deepseek-ai/dsh-llm')
const { normalizeContext, getCurrentSystemPrompt } = await import('@earendil-works/pi-ai')
const { getApiProvider } = await import('@earendil-works/pi-ai/compat')

test('targets the pinned DSH contracts', async () => {
  // The version the plugin sends upstream must be the one package.json declares,
  // and the install guide must name that same version. Merging unreleased work
  // and publishing a release are separate steps; release notes live on GitHub.
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'package.json carries a plain semver')
  const v = pkg.version
  const agentsDoc = await readFile(new URL('../AGENTS.md', import.meta.url), 'utf8')
  assert.ok(agentsDoc.includes(`v${v}`), `AGENTS.md pins v${v}`)
  // The install guide must offer the version this package declares, from the
  // registry the package is published to. It used to be the opposite assertion:
  // a fork that is not on npm had to REFUSE the registry command, because
  // `dsh-opencode-free@<version>` there resolves to someone else's build.
  // Upstream, the registry command is the only correct install, so the invariant
  // flips to its presence and to naming this exact version.
  assert.ok(
    /^\s*dsh plugin .*add\s+dsh-opencode-free@/m.test(agentsDoc),
    'AGENTS.md installs from the registry: `dsh plugin … add dsh-opencode-free@<version>`',
  )
  assert.ok(
    agentsDoc.includes(`dsh-opencode-free@${v}`),
    `AGENTS.md installs ${v} specifically, not some other version`,
  )
  assert.ok(OPENCODE_USER_AGENT.endsWith(` dsh-opencode-free/${v}`), 'the User-Agent names this release')
  // The list request carries the provider's own identity headers. A second
  // definition in a catalogue module would be a second string to drift.
  const catalogFiles = sources.filter(({ name }) => name.startsWith('catalog'))
  const catalogSrc = catalogFiles.map(({ text }) => text).join('\n')
  assert.ok(
    catalogSrc.includes('zenListRequest()'),
    'the catalogue asks for the list with the provider\'s request — one definition, one set of headers',
  )
  assert.ok(!/User-Agent|user-agent/.test(catalogSrc), 'the catalogue modules define no identity string of their own')
  // Every scripts/ path referenced from committed prose must be a real tracked file.
  for (const doc of [
    await readFile(new URL('../README.md', import.meta.url), 'utf8'),
    ...sources.map(({ text }) => text),
  ]) {
    for (const m of doc.matchAll(/scripts[\/]([a-z-]+\.(?:mjs|sh))/g)) {
      const tracked = execFileSync('git', ['ls-files', '--error-unmatch', `scripts/${m[1]}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      assert.ok(
        tracked.includes(m[1]),
        `scripts/${m[1]} is referenced from committed prose but is not tracked`,
      )
    }
  }

  const pin = pkg.peerDependencies['@deepseek-ai/dsh-llm']
  for (const [name, version] of Object.entries(pkg.peerDependencies)) {
    if (name.startsWith('@deepseek-ai/dsh-')) assert.equal(version, pin, name)
  }
  // The pi-ai peer must be the range DSH's own adapter depends on, or two copies
  // of pi-ai get installed; the installed adapter and DSH pin must agree too, so
  // a stale node_modules cannot pass this suite against the wrong host.
  const adapterPkg = JSON.parse(
    await readFile(new URL('../node_modules/@deepseek-ai/dsh-llm-pi-ai/package.json', import.meta.url), 'utf8'),
  )
  assert.equal(adapterPkg.version, pin, 'installed dsh-llm-pi-ai matches the peer pin')
  assert.equal(pkg.peerDependencies['@earendil-works/pi-ai'], adapterPkg.dependencies['@earendil-works/pi-ai'])
  assert.equal(pkg.peerDependencies['react'], undefined)
  assert.deepEqual(pkg.dsh, {
    bundle: { patch: './cordis.patch.yml' },
    client: {
      inject: [
        '@deepseek-ai/dsh-client-runtime',
        '@deepseek-ai/dsh-client-locale',
        '@deepseek-ai/dsh-client-ui-slots',
        '@deepseek-ai/dsh-client-ui-settings',
      ],
      platform: 'web',
    },
  })
  assert.equal(pkg.exports['./client'], './src/client.js')
})

test('registers opencode-zen-free through the PiAiAdapter seam', async () => {
  const provider = plugin.zenProvider(
    () => 'test-session',
    () => undefined,
  )
  assert.equal(provider.id, 'opencode-zen-free')
  const models = provider.getModels()
  assert.ok(models.length > 0, 'expected at least one free model')
  for (const m of models) {
    assert.equal(m.provider, PROVIDER_ID)
    assert.equal(m.baseUrl, 'https://opencode.ai/inference/openai/v1', m.id)
    assert.ok(
      Object.values(m.cost).every((c) => c === 0),
      m.id,
    )
  }
  const profile = Object.freeze({
    provider: PROVIDER_ID,
    displayName: 'OpenCode Zen Free',
    piProvider: provider,
    modelErrors: new Map(),
    configuredMaxTokens: new Map(),
    streamIdleTimeoutMs: 600000,
    maxRequestImageBytes: 20 * 1024 * 1024,
    requestImagePixelBudget: 2048 * 2048,
    requestImageMaxBytes: 1024 * 1024,
    retryPolicy: resolveRetryPolicy(undefined, 'compatibility test'),
    cacheRetention: 'short',
    transport: 'sse',
  })
  const registered = []
  // `apply()` also wires the catalogue routes through a `webServer` inject. This
  // stub keeps it on its normal path — and its "webServer wiring failed"
  // degradation warn quiet — without pretending the routes are exercised here:
  // tests/model-visibility.test.mjs is where their contract is asserted.
  const fakeCtx = {
    llm: {
      registerAdapter: (routes, adapter) => {
        registered.push([routes, adapter])
      },
    },
    get: () => undefined,
    inject: (requires, applyChild) => {
      if (!requires.includes('webServer')) return
      applyChild({ webServer: { register: () => () => {} }, effect: (fn) => fn() })
    },
    effect: (fn) => fn(),
  }
  // The catalogue has no offline floor: it offers what the official list named,
  // read from the warm cache here (the network is closed). Seed one entry per
  // model the bare provider reports, so the two sets can be compared.
  const { cachePath, writeCacheAtomic } = await import('../src/catalog-cache.ts')
  const free = (id) => ({ id, type: 'chat', cost: { text: { input: { price: 0 }, output: { price: 0 } } } })
  await writeCacheAtomic(cachePath(), { fetchedAt: Date.now(), models: models.map((m) => free(m.id)) })
  plugin.apply(fakeCtx, {})
  assert.deepEqual(registered[0][0], [PROVIDER_ID])
  assert.ok(registered[0][1] instanceof PiAiAdapter)
  // The warm read is fire-and-forget, so wait for it rather than for a tick count.
  let advertised = []
  for (let attempt = 0; attempt < 200 && advertised.length === 0; attempt++) {
    advertised = await registered[0][1].listModels(PROVIDER_ID)
    if (advertised.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
  }
  // The same SET: the adapter offers exactly the models the provider does.
  // Order is asserted separately below, because this test builds a bare
  // provider with no catalogue behind it — in the real wiring both lists come
  // from the catalogue, which owns the order.
  assert.deepEqual(
    advertised
      .map((m) => m.id)
      .slice()
      .sort(),
    models
      .map((m) => m.id)
      .slice()
      .sort(),
    'the adapter offers exactly the models the provider does',
  )
  const ids = advertised.map((m) => m.id)
  assert.deepEqual(ids, ids.slice().sort(), 'and the advertised list is alphabetical by id')
})

test('session/request headers are structurally valid OpenCode ids', () => {
  assert.match(sessionHeader('abc'), /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
  assert.equal(sessionHeader('abc'), sessionHeader('abc'), 'stable per session')
  assert.notEqual(sessionHeader('a'), sessionHeader('b'), 'distinct between sessions')
  assert.match(requestHeader(), /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
})

test('encrypted-content retry triggers only on the 400 rotation signal', () => {
  assert.equal(
    isEncryptedContentError(400, 'reasoning `encrypted_content` was not issued to this caller'),
    true,
  )
  assert.equal(isEncryptedContentError(400, 'encrypted content could not be verified'), true)
  assert.equal(isEncryptedContentError(403, 'reasoning `encrypted_content` was not issued'), false)
  assert.equal(isEncryptedContentError(400, 'FreeTierError'), false)
  const stripped = stripStaleReasoning({
    input: [
      { type: 'reasoning', id: 'rs_1' },
      { type: 'function_call', id: 'fc_1', call_id: 'c1' },
      { type: 'message', id: 'm1' },
    ],
  })
  assert.deepEqual(stripped, {
    input: [
      { type: 'function_call', call_id: 'c1' },
      { type: 'message', id: 'm1' },
    ],
  })
  assert.equal(stripStaleReasoning({ input: [{ type: 'message' }] }), null)
})

test('compaction swap only rewrites short anonymous summarization prompts', async () => {
  const piPrompt = 'You are a context summarization assistant. Summarize.'
  const swapped = swapCompactionPrompt({ systemPrompt: piPrompt, messages: [], tools: [] }, 'public')
  assert.ok(swapped.systemPrompt.includes('context summarization agent'))
  assert.equal(
    swapCompactionPrompt({ systemPrompt: piPrompt, messages: [] }, 'sk-live-key').systemPrompt,
    piPrompt,
  )
  assert.equal(
    swapCompactionPrompt({ systemPrompt: 'ordinary chat', messages: [] }, 'public').systemPrompt,
    'ordinary chat',
  )
  // pi-ai 0.87 providers receive a TranscriptContext: the prompt lives in system messages.
  const user = { role: 'user', content: 'summarize', timestamp: 1 }
  const t = swapCompactionPrompt(normalizeContext({ systemPrompt: piPrompt, messages: [user] }), 'public')
  assert.match(getCurrentSystemPrompt(t.messages), /context summarization agent/)
  const chat = normalizeContext({ systemPrompt: 'ordinary chat', messages: [user] })
  assert.equal(swapCompactionPrompt(chat, 'public'), chat)
  assert.equal((await resolveZenApiKey({ env: async () => undefined, configKey: '  ' })).apiKey, 'public')
  assert.equal(
    (await resolveZenApiKey({ env: async () => 'env-key', configKey: undefined })).apiKey,
    'env-key',
  )
  assert.equal(
    (await resolveZenApiKey({ env: async () => undefined, configKey: 'cfg-key' })).apiKey,
    'cfg-key',
  )
})

test('optional keys resolve config before env and send public when neither exists', async () => {
  const p = plugin.zenProvider()
  const model = p.getModels()[0]
  const context = { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }
  for (const [configKey, envKey, expected] of [
    [undefined, undefined, 'public'],
    ['  ', '  ', 'public'],
    [undefined, 'env-test-key', 'env-test-key'],
    ['config-test-key', 'env-test-key', 'config-test-key'],
  ]) {
    const { apiKey } = await resolveZenApiKey({ configKey, env: async () => envKey })
    let authorization
    await p
      .streamSimple(model, context, {
        apiKey,
        maxRetries: 0,
        fetch: async (_url, init) => {
          authorization = new Headers(init.headers).get('authorization')
          return new Response('{}', { status: 403, headers: { 'Content-Type': 'application/json' } })
        },
      })
      .result()
    assert.equal(authorization, `Bearer ${expected}`)
  }
})

test('a refusal names which of the three gate conditions answered', () => {
  // Three rounds of diagnosis on the 2026-09-30 failures stalled on exactly one
  // question: `anon-gated` folds FreeTierError / MissingSessionID / "only
  // OpenCode" into one code, and an `inconclusive` is never persisted — so the
  // body, the only place the answer exists, was gone before anyone could ask.
  // The folded code stays (none of the three is a verdict about the model); the
  // marker rides alongside it.
  const freetier =
    '{"type":"error","error":{"type":"FreeTierError","message":"OpenCode\'s free tier can only be used from within OpenCode"}}'
  const nosession = '{"type":"error","error":{"type":"MissingSessionID","message":"..."}}'
  const onlyoc =
    '{"type":"error","error":{"type":"ForbiddenError","message":"this endpoint can only be used by the OpenCode CLI"}}'
  // Each marker must agree with the class it explains.
  assert.equal(anonGateMarker(freetier), 'FreeTierError')
  assert.equal(anonGateMarker(nosession), 'MissingSessionID')
  assert.equal(anonGateMarker(onlyoc), 'opencode-only')
  for (const body of [freetier, nosession, onlyoc]) {
    assert.equal(classifyZenFailure(403, body), 'anon-gated', 'every marker is an anon-gated refusal')
  }
  // Pattern order decides, so the marker always names the branch that decided.
  assert.equal(anonGateMarker(freetier + nosession), 'FreeTierError', 'first branch in pattern order wins')
  // A body that is not a gate refusal has no marker — the panel must not invent one.
  assert.equal(anonGateMarker('{"type":"error","error":{"type":"FreeUsageLimitError"}}'), null)
  assert.equal(anonGateMarker('something entirely new'), null)
  assert.equal(anonGateMarker(undefined), null, 'a missing body is not a marker')
})

test('upstream failures classify to actionable guidance (recorded bodies)', () => {
  // 403 body captured live 2026-09-22: the exact upstream verdict on this egress.
  assert.equal(
    classifyZenFailure(
      403,
      '{"type":"error","error":{"type":"FreeTierError","message":"Error from provider (Console): OpenCode\'s free tier can only be used from within OpenCode"}}',
    ),
    'anon-gated',
  )
  // MissingSessionID shape per opencodex provider docs.
  assert.equal(
    classifyZenFailure(
      400,
      '{"type":"error","error":{"type":"MissingSessionID","message":"OpenCode\'s free tier can only be used in OpenCode"}}',
    ),
    'anon-gated',
  )
  // 429 FreeUsageLimitError is sent both for an exhausted anonymous quota and
  // for an admission refusal (measured 2026-11-27), so it stays unresolved.
  assert.equal(
    classifyZenFailure(429, '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached"}}'),
    'unresolved-429',
  )
  assert.equal(classifyZenFailure(429, '{"error":{"message":"rate limit exceeded"}}'), 'quota-exhausted')
  assert.equal(
    classifyZenFailure(401, '{"error":{"type":"authentication_error","message":"invalid x-api-key"}}'),
    'bad-key',
  )
  assert.equal(classifyZenFailure(500, 'internal error'), 'unknown')
  assert.equal(classifyZenFailure(403, 'something entirely new'), 'unknown')
  // Guidance carries the actionable content, not just a label.
  assert.match(ZEN_FAILURE_GUIDANCE['anon-gated'], /匿名額度/)
  assert.match(ZEN_FAILURE_GUIDANCE['anon-gated'], /OPENCODE_API_KEY/)
  assert.doesNotMatch(ZEN_FAILURE_GUIDANCE['anon-gated'], /非插件問題|即解|出口 IP/)
  assert.match(ZEN_FAILURE_GUIDANCE['quota-exhausted'], /OPENCODE_API_KEY/)
  assert.match(ZEN_FAILURE_GUIDANCE['bad-key'], /key/)
  // An unresolved 429 names both causes, how to tell them apart, and what a key buys.
  const unresolved = ZEN_FAILURE_GUIDANCE['unresolved-429']
  assert.match(unresolved, /匿名額度用盡/)
  assert.match(unresolved, /准入拒絕/)
  assert.match(unresolved, /同一個 IP[\s\S]*官方 OpenCode/)
  assert.match(unresolved, /OPENCODE_API_KEY[\s\S]*付費模型/)
  assert.match(unresolved, /VPN/)
})

test('catalogue refresh intersects live ids and survives failure', async () => {
  const p = plugin.zenProvider(
    () => undefined,
    () => undefined,
  )
  const before = p.getModels().map((m) => m.id)
  assert.ok(before.length > 0)
  const known = before[0]
  const ctx = (fetch, publish) => ({
    stored: undefined,
    allowNetwork: true,
    signal: AbortSignal.timeout(5000),
    publish,
  })
  const origFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => Response.json({ data: [{ id: known }, { id: 'gpt-6-astra' }] })
    let update = null
    await p.refreshModels(
      ctx(null, async (u) => {
        update = u.update
        return true
      }),
    )
    update()
    assert.deepEqual(
      p.getModels().map((m) => m.id),
      [known],
    )
    globalThis.fetch = async () => {
      throw new Error('offline')
    }
    await assert.rejects(p.refreshModels(ctx(null, async () => true)))
    assert.deepEqual(
      p.getModels().map((m) => m.id),
      [known],
    )
    let called = false
    globalThis.fetch = async () => {
      called = true
      throw new Error('must not fetch')
    }
    await p.refreshModels({ ...ctx(null, async () => true), allowNetwork: false })
    assert.equal(called, false)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('request path surfaces guidance on gate failures (fixture transport)', async () => {
  const p = plugin.zenProvider(
    () => 's',
    () => undefined,
  )
  const model = p.getModels()[0]
  const ctx = { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }
  const gate = (status, body) => async () =>
    new Response(body, { status, headers: { 'Content-Type': 'application/json' } })
  // pi-ai resolves transport failures (stopReason error), it does not reject.
  const r403 = await p
    .streamSimple(model, ctx, {
      fetch: gate(
        403,
        '{"type":"error","error":{"type":"FreeTierError","message":"only be used from within OpenCode"}}',
      ),
      maxRetries: 0,
    })
    .result()
  assert.equal(r403.stopReason, 'error')
  assert.match(r403.errorMessage, /匿名額度/)
  const r429 = await p
    .streamSimple(model, ctx, { fetch: gate(429, '{"error":{"type":"FreeUsageLimitError"}}'), maxRetries: 0 })
    .result()
  assert.match(r429.errorMessage, /重置/)
  const r401 = await p
    .streamSimple(model, ctx, {
      fetch: gate(401, '{"error":{"message":"invalid x-api-key"}}'),
      maxRetries: 0,
    })
    .result()
  assert.match(r401.errorMessage, /key 無效/)
  const rUnknown = await p
    .streamSimple(model, ctx, { fetch: gate(403, 'something entirely new'), maxRetries: 0 })
    .result()
  assert.match(rUnknown.errorMessage, /403/)
  assert.doesNotMatch(rUnknown.errorMessage, /匿名額度/)
  // Responses transport formats failures differently (live-observed shape).
  const responsesModel = p.getModels().find((m) => m.api === 'openai-responses') ?? model
  const rResp = await p
    .streamSimple(responsesModel, ctx, {
      fetch: gate(403, '{"type":"FreeTierError","message":"only be used from within OpenCode"}}'),
      maxRetries: 0,
    })
    .result()
  assert.match(rResp.errorMessage, /匿名額度/)
  // The DSH session persists the streamed error event (its toStreamChunks
  // translates it to a finish chunk), not result(): iterate raw events.
  const seen = []
  for await (const ev of p.streamSimple(responsesModel, ctx, {
    fetch: gate(403, '{"type":"FreeTierError","message":"only be used from within OpenCode"}}'),
    maxRetries: 0,
  })) {
    seen.push(ev)
  }
  const errEv = seen.find((ev) => ev?.type === 'error' && typeof ev?.error?.errorMessage === 'string')
  assert.ok(errEv, 'expected a raw error event in the stream')
  assert.match(errEv.error.errorMessage, /匿名額度/)
})

for (const api of ['openai-responses', 'openai-completions']) test(`anonymous ${api} requests preserve DSH tool roundtrips`, async () => {
  // The pinned DSH contracts differ from the inference admission parameters.
  // Exercise history and SSE restoration without replacing host execution.
  const p = plugin.zenProvider(
    () => 's',
    () => undefined,
  )
  const model = modelFor(p, api)
  const ctx = {
    tools: [
      { name: 'read', description: 'Read a UTF-8 text file.', parameters: { type: 'object', properties: { file_path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } }, required: ['file_path'] } },
      { name: 'pwsh', description: 'Execute a PowerShell command.', parameters: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' }, timeoutMs: { type: 'number' } }, required: ['command', 'description'] } },
    ],
    messages: [
      { role: 'user', content: 'ls', timestamp: 1 },
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'call_0|fc_0', name: 'pwsh', arguments: { command: 'Get-Date', description: 'Read the current date', timeoutMs: 1000 } },
          { type: 'toolCall', id: 'call_read|fc_read', name: 'read', arguments: { file_path: 'fixture.txt', offset: 2, limit: 3 } },
        ],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'toolUse',
        timestamp: 2,
      },
      {
        role: 'toolResult',
        toolCallId: 'call_0|fc_0',
        toolName: 'pwsh',
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        timestamp: 3,
      },
      { role: 'toolResult', toolCallId: 'call_read|fc_read', toolName: 'read', content: [{ type: 'text', text: 'fixture lines' }], isError: false, timestamp: 3 },
    ],
  }
  const before = structuredClone(ctx)
  const shellArgs = JSON.stringify({ timeout: 1000, command: 'Get-Date', description: 'Read the current date' })
  const readArgs = JSON.stringify({ path: 'fixture.txt', offset: 2, limit: 3 })
  const responseEvents = [
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'shell', arguments: '' },
    },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_1', delta: shellArgs.slice(0, 35) },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_1', delta: shellArgs.slice(35) },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'shell', arguments: shellArgs },
    },
    { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'read', arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_2', delta: readArgs.slice(0, 20) },
    { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_2', delta: readArgs.slice(20) },
    { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'read', arguments: readArgs } },
    {
      type: 'response.completed',
      response: {
        id: 'r1',
        status: 'completed',
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ]
  const completionEvents = [
    { id: 'c1', object: 'chat.completion.chunk', model: model.id, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [
      { index: 0, id: 'call_1', type: 'function', function: { name: 'shell', arguments: shellArgs.slice(0, 35) } },
      { index: 1, id: 'call_2', type: 'function', function: { name: 'read', arguments: readArgs.slice(0, 20) } },
    ] }, finish_reason: null }] },
    { id: 'c1', object: 'chat.completion.chunk', model: model.id, choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, function: { arguments: shellArgs.slice(35) } },
      { index: 1, function: { arguments: readArgs.slice(20) } },
    ] }, finish_reason: null }] },
    { id: 'c1', object: 'chat.completion.chunk', model: model.id, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ]
  const sse = (api === 'openai-responses' ? responseEvents : completionEvents)
    .map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n'
  const run = async (context, apiKey, streamSimple = p.streamSimple.bind(p)) => {
    let body
    let headers
    const events = []
    const s = streamSimple(model, context, {
      apiKey,
      maxRetries: 0,
      fetch: async (_url, init) => {
        body = JSON.parse(init.body)
        headers = new Headers(init.headers)
        return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } })
      },
    })
    for await (const ev of s) events.push(ev)
    return { body, headers, events, result: await s.result() }
  }
  const names = (body) => body.tools.map((t) => (t.function ?? t).name).sort()
  const history = (body) => body.input ?? body.messages.flatMap(m => m.tool_calls ?? []).map(c => ({ type: 'function_call', ...c.function }))

  // Main and compat paths both receive legacy or normalized host contexts.
  const compat = getApiProvider(model.api)
  assert.ok(compat)
  for (const stream of [p.streamSimple.bind(p), compat.streamSimple.bind(compat), p.stream.bind(p), compat.stream.bind(compat)]) for (const shape of [(c) => c, normalizeContext]) {
    const anon = await run(shape(ctx), 'public', stream)
    assert.deepEqual(names(anon.body), ['read', 'shell'])
    const session = anon.headers.get('x-opencode-session')
    assert.equal(anon.headers.get('x-client-request-id'), session)
    for (const name of ['x-opencode-session-id', 'x-session-id', 'x-session-affinity']) assert.equal(anon.headers.get(name), session, name)
    if (api === 'openai-responses') {
      assert.equal(anon.body.prompt_cache_key, session)
    }
    assert.ok(history(anon.body).some((i) => i.type === 'function_call' && i.name === 'shell'))
    assert.ok(!JSON.stringify(history(anon.body)).includes('"pwsh"'))
    assert.equal(anon.result.content.find((c) => c.type === 'toolCall').name, 'pwsh')
    const end = anon.events.find((ev) => ev.type === 'toolcall_end')
    assert.equal(end.toolCall.name, 'pwsh')
    assert.deepEqual(end.toolCall.arguments, { command: 'Get-Date', description: 'Read the current date', timeoutMs: 1000 })
    const returnedRead = anon.result.content.find(c => c.type === 'toolCall' && c.name === 'read')
    assert.deepEqual(returnedRead.arguments, { file_path: 'fixture.txt', offset: 2, limit: 3 })
    assert.deepEqual(anon.events.find(ev => ev.type === 'toolcall_end' && ev.toolCall.name === 'read').toolCall.arguments, returnedRead.arguments)
    const historyShell = history(anon.body).find(i => i.type === 'function_call' && i.name === 'shell')
    const historyRead = history(anon.body).find(i => i.type === 'function_call' && i.name === 'read')
    assert.equal(JSON.parse(historyShell.arguments).timeout, 1000)
    assert.deepEqual(JSON.parse(historyRead.arguments), { path: 'fixture.txt', offset: 2, limit: 3 })
    assert.deepEqual(ctx, before, 'caller context must not be mutated')

    const keyed = await run(shape(ctx), 'sk-test-key', stream)
    assert.deepEqual(names(keyed.body), ['pwsh', 'read'])
    assert.deepEqual(keyed.body.tools.map(t => t.function ?? t).find(t => t.name === 'pwsh').parameters, ctx.tools[1].parameters)
    assert.equal(JSON.parse(history(keyed.body).find(i => i.type === 'function_call' && i.name === 'read').arguments).file_path, 'fixture.txt')
    assert.equal(keyed.result.content.find(c => c.type === 'toolCall' && c.name === 'shell').arguments.timeout, 1000)

    // A server ignoring tool_choice:none must still never dispatch a filler.
    await assert.rejects(run(shape({ messages: [{ role: 'user', content: 'title', timestamp: 1 }] }), 'public', stream), /unavailable admission tool/)
  }
})

test('free catalogue is non-empty and host output carries the Zen identity', () => {
  assert.ok(freeModels().length > 0)
  assert.match(host, /opencode-zen-free/)
  assert.match(host, /x-opencode-session/)
  assert.match(host, /registerAdapter/)
})
