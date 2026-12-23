import assert from 'node:assert/strict'
import test from 'node:test'
import { isModelUnavailableFailure } from '../src/zen-failures.ts'
import { describeTransportCause } from '../src/zen-fetch.ts'
import { PROBE_MAX_TOKENS, probeModel } from '../src/zen-probe.ts'
import { fetchZenModelIds } from '../src/zen-provider.ts'
import { modelFor, plugin } from './plugin-under-test.mjs'

/** Header lookup that survives Headers, plain objects and header arrays. */
function readNodeHeader(headers, name) {
  const want = String(name).toLowerCase()
  if (headers === null || headers === undefined) return undefined
  if (typeof headers.get === 'function') return headers.get(want)
  if (Array.isArray(headers)) {
    const hit = headers.find(([k]) => String(k).toLowerCase() === want)
    return hit ? hit[1] : undefined
  }
  const entry = Object.entries(headers).find(([k]) => k.toLowerCase() === want)
  return entry ? entry[1] : undefined
}

// ── availability probe (model-probe P5) ─────────────────────────────────────

/** A completions-shaped SSE reply with real text, so a probe reads `ok`. */
const okSse = [
  'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":null}]}',
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":3,"total_tokens":10}}',
  'data: [DONE]',
  '',
].join('\n\n')

const sseReply = () => new Response(okSse, { headers: { 'Content-Type': 'text/event-stream' } })

test('GUARD: the probe request carries the read+shell gate, streams, and asks for enough tokens', async () => {
  // A tool-less probe 403s on EVERY model at the anonymous tier (measured
  // 2026-09-27), so a probe that skipped the tools would report the whole
  // catalogue dead.
  //
  // The budget is PROBE_MAX_TOKENS (1024), not the 512 this comment used to
  // claim. The value moved on 2026-09-30 after a live A/B (1024 vs 16, two runs
  // in agreement): a smaller ceiling does not make the expensive models cheaper,
  // it makes the two most expensive ones stop answering altogether. The old
  // ">= 512" assertion below could not have noticed, because 1024 passes it —
  // it is now an exact comparison against the constant, so a drift in either
  // direction is caught.
  const p = plugin.zenProvider(
    () => 'probe-session',
    () => undefined,
  )
  const model = p.getModels().find((m) => m.api === 'openai-completions')
  let body
  const outcome = await probeModel(model, {
    provider: p,
    apiKey: 'public',
    fetchImpl: async (_url, init) => {
      body = JSON.parse(init.body)
      return sseReply()
    },
  })
  assert.equal(outcome.kind, 'ok')
  assert.deepEqual(body.tools.map((t) => t.function.name).sort(), ['read', 'shell'])
  assert.equal(body.stream, true)
  assert.equal(body.max_tokens, PROBE_MAX_TOKENS, `the probe budget must be the one constant, not a floor`)

  assert.equal(body.model, model.id)
})

test('a live-shaped 403 refusal carries the marker that explains it', async () => {
  // The seam the panel reads. The upstream body is the only place the three
  // anonymous-gate conditions are distinguishable, and an `inconclusive` is
  // never persisted — so before this, a refusal round left behind a code
  // (`anon-gated`) that named none of them, and three rounds of diagnosis
  // stalled on "which one was it?".
  const p = plugin.zenProvider(
    () => 'probe-session',
    () => undefined,
  )
  const model = p.getModels().find((m) => m.api === 'openai-completions')
  const body =
    '{"type":"error","error":{"type":"FreeTierError","message":"OpenCode\'s free tier can only be used from within OpenCode"}}'
  const outcome = await probeModel(model, {
    provider: p,
    apiKey: 'public',
    fetchImpl: async () =>
      new Response(body, { status: 403, headers: { 'Content-Type': 'application/json' } }),
  })
  assert.equal(outcome.kind, 'inconclusive', 'a gate refusal is never a verdict about the model')
  assert.equal(outcome.code, 'anon-gated')
  assert.equal(outcome.http, 403)
  assert.equal(outcome.marker, 'FreeTierError', 'and it names which condition answered')
})

test('GUARD: the probe re-asserts its admission tools on the final payload', async () => {
  // The failure this exists for. Measured 2026-09-30 inside the DSH host: the
  // probe's outgoing body carried NO `tools`, and upstream answered
  // `403 FreeTierError: "OpenCode's free tier can only be used from within
  // OpenCode"` — the documented consequence of a tool-less request at this tier.
  // The same code outside the host sent the
  // tools and was admitted, so the loss happens between the context gate and
  // the wire, somewhere this plugin does not own.
  //
  // The payload hook is the last boundary before the bytes leave, so the probe
  // guarantees its own admission there instead of trusting four layers above it.
  const p = plugin.zenProvider(
    () => 'probe-session',
    () => undefined,
  )
  const model = p.getModels().find((m) => m.api === 'openai-completions')
  // A provider that drops the tools on the way down — the host's observed shape.
  const lossy = {
    streamSimple: (m, context, options) => {
      const stripped = { ...context }
      delete stripped.tools
      return p.streamSimple(m, stripped, options)
    },
  }
  let body
  const outcome = await probeModel(model, {
    provider: lossy,
    apiKey: 'public',
    fetchImpl: async (_url, init) => {
      body = JSON.parse(init.body)
      return sseReply()
    },
  })
  assert.equal(outcome.kind, 'ok', 'the probe still gets its answer')
  const names = (body.tools ?? []).map((t) => t.function?.name ?? t.name)
  assert.ok(
    names.includes('read') && names.includes('shell'),
    `admission tools must reach the wire even when a layer drops them, got ${JSON.stringify(names)}`,
  )
})

test('GUARD: a reasoning model that spends the budget thinking still counts as answered', async () => {
  // The reference implementation's issue #3010, reproduced: a reasoning model
  // can burn the whole token budget on chain-of-thought and return
  // finish_reason "length" with NO text — only a `thinking` part. That is a
  // working model, and reading it as "no reply" reported a healthy model as
  // failed. The free tier is mostly reasoning models, so this was not an edge
  // case: it was the common case.
  const p = plugin.zenProvider(
    () => 'probe-session',
    () => undefined,
  )
  const model = p.getModels().find((m) => m.api === 'openai-completions')
  const thinkingOnly = [
    'data: {"choices":[{"index":0,"delta":{"reasoning_content":"let me think about OK..."},"finish_reason":null}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}',
    'data: [DONE]',
    '',
  ].join('\n\n')
  const outcome = await probeModel(model, {
    provider: p,
    apiKey: 'public',
    fetchImpl: async () => new Response(thinkingOnly, { headers: { 'Content-Type': 'text/event-stream' } }),
  })
  assert.equal(outcome.kind, 'ok', 'a thinking-only reply is a reply')
  // And the budget has to leave room for an answer at all: 512 was measured
  // against a model that thought for 60 tokens, not one that thinks like
  // muse-spark at xhigh. The reference implementation settled on 1024.
  let body
  await probeModel(model, {
    provider: p,
    apiKey: 'public',
    fetchImpl: async (_url, init) => {
      body = JSON.parse(init.body)
      return sseReply()
    },
  })
  assert.ok(body.max_tokens >= 1024, `max_tokens was ${body.max_tokens}, want room for reasoning + an answer`)
})

test('GUARD: every probe in a round shares one session instead of minting a new one', async () => {
  // Zen accounts free-tier quota PER SESSION and routes a session to a sticky
  // backend. A probe that mints a fresh session per model therefore (a) burns
  // one bucket per model instead of one per round, which is how you talk
  // yourself into the very 429 you are probing for, and (b) measures different
  // backends, so the per-model latency the panel shows is partly a measurement
  // of backend selection rather than of the model.
  const p = plugin.zenProvider(
    () => undefined,
    () => undefined,
  ) // as index.ts wires it
  const model = p.getModels().find((m) => m.api === 'openai-completions')
  const seen = []
  for (let i = 0; i < 3; i += 1) {
    await probeModel(model, {
      provider: p,
      apiKey: 'public',
      fetchImpl: async (_url, init) => {
        seen.push(readNodeHeader(init.headers, 'x-opencode-session'))
        return sseReply()
      },
    })
  }
  assert.equal(seen.length, 3)
  const distinct = new Set(seen)
  assert.equal(
    distinct.size,
    1,
    `three probes produced ${distinct.size} sessions: ${[...distinct].join(', ')}`,
  )
  for (const value of seen) {
    assert.match(String(value), /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/, 'and the shared one is canonical')
  }
})

test("GUARD: the availability check is one cheap catalogue GET, in 9router's shape", async () => {
  // This is the request that decides availability, so its shape is a contract:
  // it must be free of inference quota, and it must carry the identity the
  // free tier accepts. Without `Bearer public` and a versioned opencode UA the
  // same GET answers 403 FreeTierError — which is how a cheap check turns into
  // a wrong one.
  const seen = []
  const ids = await fetchZenModelIds(async (url, init) => {
    seen.push({ url: String(url), init })
    return new Response(JSON.stringify({ data: [{ id: 'big-pickle' }, { id: 'space-bunny-free' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  })
  assert.equal(seen.length, 1, 'one request, and it is a GET of the catalogue')
  assert.equal(seen[0].url, 'https://opencode.ai/inference/openai/v1/models')
  assert.equal(seen[0].init.method, undefined, 'no body, no method override: a plain GET')
  const headers = readNodeHeader(seen[0].init.headers, 'authorization')
  assert.equal(headers, 'Bearer public', 'the free tier runs on the literal "public" key')
  assert.match(
    String(readNodeHeader(seen[0].init.headers, 'user-agent')),
    /^opencode\/latest\/2\.\d+\.\d+\/cli /,
    'versioned opencode UA',
  )
  assert.equal(readNodeHeader(seen[0].init.headers, 'x-opencode-client'), 'cli')
  assert.deepEqual([...ids], ['big-pickle', 'space-bunny-free'])
  // A failure must read as "unknown", never as "nothing is available": this
  // value narrows the catalogue, so an empty answer here would empty the picker.
  for (const bad of [
    async () => new Response('nope', { status: 403 }),
    async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
    async () => new Response(JSON.stringify({ models: [{ id: 'big-pickle' }] }), { status: 200 }),
    async () => new Response('not json', { status: 200 }),
    async () => {
      throw new Error('socket died')
    },
  ]) {
    assert.equal(await fetchZenModelIds(bad), null, 'resolves null instead of narrowing')
  }
  // Non-string entries are not ids to gate on and must not become `undefined`.
  const mixed = await fetchZenModelIds(
    async () =>
      new Response(JSON.stringify({ data: [{ id: 'big-pickle' }, { id: 42 }, null, {}, { id: '' }] }), {
        status: 200,
      }),
  )
  assert.deepEqual([...mixed], ['big-pickle'])
})

test('GUARD: a model that only answers on another channel is alive, not dead', async () => {
  // The bug this whole change exists for. Our channel comes from the
  // official list entry, which can name a channel the model is not actually
  // served on — we infer it. A wrong inference
  // is answered with "model not supported", the same sentence a dead model
  // produces, so one wrong guess did not report a routing mistake: it removed a
  // working model from the picker PERMANENTLY. A liveness check that can be
  // defeated by its own routing is not a liveness check.
  //
  // A stub prober, deliberately: this asserts the ROUTING DECISION, and
  // hand-writing fixtures for different SDK stream parsers would test the
  // SDKs instead. The error classification is covered by the real-wire tests
  // below.
  const model = { id: 'mystery-free', api: 'openai-completions' }
  const asked = []
  const provider = {
    streamSimple: (m) => {
      asked.push(m.api)
      return {
        result: async () =>
          m.api === 'openai-completions'
            ? { stopReason: 'error', content: [] } // refused here
            : { stopReason: 'stop', content: [{ type: 'text', text: 'OK' }] },
      }
    },
  }
  const outcome = await probeModel(model, { provider, apiKey: 'public' })
  assert.equal(outcome.kind, 'ok', 'a model alive on another channel is ok')
  assert.equal(asked[0], 'openai-completions', 'the inferred channel is tried first')
  assert.ok(asked.length >= 2, `an unanswered channel does not end the sweep (asked ${asked.length})`)
  assert.ok(new Set(asked).size === asked.length, 'no channel is asked twice')
  // A channel swap must not carry the previous channel's transport overrides.
  const swapped = asked.slice(1)
  assert.ok(swapped.length > 0 && !swapped.includes('openai-completions'))
})

test('GUARD: dead is only concluded after every channel has refused', async () => {
  // The other half of the guarantee: the retry must not become a loophole that
  // makes a genuinely gone model immortal. A refusal on every implemented
  // channel, then gone.
  const p = plugin.zenProvider(
    () => 'probe-session',
    () => undefined,
  )
  const model = p.getModels().find((m) => m.api === 'openai-completions')
  let calls = 0
  const outcome = await probeModel(model, {
    provider: p,
    apiKey: 'public',
    fetchImpl: async () => {
      calls += 1
      return new Response(JSON.stringify({ error: { message: 'model not found' } }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      })
    },
  })
  assert.equal(outcome.kind, 'dead', 'a model no channel serves is dead')
  assert.equal(outcome.code, 'dead')
  assert.equal(outcome.http, 404)
  assert.ok(calls >= 2, `all channels were asked (asked ${calls})`)
})

test('GUARD: a gate or a quota wall is never retried on another channel', async () => {
  // Both are properties of the caller, not the model, and retrying would spend
  // the very quota that is already exhausted — twice over.
  for (const [status, body, expect] of [
    [403, '{"error":{"type":"FreeTierError","message":"only be used in OpenCode"}}', 'anon-gated'],
    [429, '{"error":{"type":"FreeUsageLimitError"}}', 'unresolved-429'],
    [401, '{"error":{"message":"Invalid API key provided"}}', 'bad-key'],
  ]) {
    const p = plugin.zenProvider(
      () => 'probe-session',
      () => undefined,
    )
    const model = p.getModels().find((m) => m.api === 'openai-completions')
    let calls = 0
    const outcome = await probeModel(model, {
      provider: p,
      apiKey: 'public',
      fetchImpl: async () => {
        calls += 1
        return new Response(body, { status, headers: { 'Content-Type': 'application/json' } })
      },
    })
    assert.equal(outcome.code, expect, `HTTP ${status}`)
    assert.equal(calls, 1, `HTTP ${status} costs exactly one request, not one per channel`)
  }
})

test('GUARD: dead is only concluded when every channel that was asked finished', async (t) => {
  // Control expiry explicitly: a real 5ms deadline can turn even the 404 or
  // socket fixture into a timeout on a busy runner before its result is read.
  // A background catalogue refresh can create its own deadline after the
  // probe's, so expiry aborts every deadline created so far, not just the last.
  const deadlines = []
  t.mock.method(AbortSignal, 'timeout', () => {
    const deadline = new AbortController()
    deadlines.push(deadline)
    return deadline.signal
  })

  // A 404 down the wrong channel reads exactly like a dead model — that is why
  // the sweep exists at all. But a channel that never FINISHED has said nothing
  // about the model, and "this request did not complete" is not "this model is
  // gone". Ranking `dead` above that silence (which is what the old strength
  // comparison did) meant one dropped socket on the second channel turned a
  // wrong-channel 404 into a permanent removal.
  //
  // Silence vetoes; it does not merely lose an argument.
  const GONE = () =>
    new Response(JSON.stringify({ error: { message: 'Model does not exist' } }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    })
  const TRANSPORT = () => {
    const e = new TypeError('fetch failed')
    e.cause = Object.assign(new Error('socket disconnected'), { code: 'ECONNRESET' })
    throw e
  }
  // Expire the actual probe signal, then surface the same socket error. This
  // checks that signal expiry, not the provider's flattened error, decides why
  // the channel could not answer, without depending on elapsed wall-clock time.
  const TIMEOUT = () => {
    for (const deadline of deadlines) deadline.abort()
    return TRANSPORT()
  }

  const p = plugin.zenProvider(
    () => 'probe-session',
    () => undefined,
  )
  const model = p.getModels().find((m) => m.api === 'openai-completions')

  for (const [label, silent] of [
    ['transport', TRANSPORT],
    ['timeout', TIMEOUT],
  ]) {
    for (const order of ['dead-first', 'silent-first']) {
      let calls = 0
      const outcome = await probeModel(model, {
        provider: p,
        apiKey: 'public',
        timeoutMs: 5,
        fetchImpl: async () => {
          calls += 1
          const silentNow = order === 'dead-first' ? calls === 2 : calls === 1
          return silentNow ? silent() : GONE()
        },
      })
      // The OUTCOME is the assertion, and it is strictly stronger than counting
      // requests: a sweep that asked only the first channel would answer `dead`
      // here and fail this. Counting fetch calls instead proved to depend on how
      // many times pi-ai issues one per probe, which is not this test's business
      // — and on a Linux runner it read 1 where the veto had clearly still
      // happened, hiding the outcome behind a bookkeeping failure.
      assert.equal(
        outcome.kind,
        'inconclusive',
        `${label}/${order}: the removal is vetoed (calls=${calls}, kind=${outcome.kind})`,
      )
      assert.equal(outcome.code, label, `${label}/${order}: the row says why it could not tell`)
    }
  }
})

test('GUARD: every channel saying dead still removes the model', async () => {
  // The other half of the veto. Silence blocking a conclusion must not become a
  // way to never conclude one: when both channels positively refuse, that is a
  // real verdict and it still removes the model.
  const p = plugin.zenProvider(
    () => 'probe-session',
    () => undefined,
  )
  const model = p.getModels().find((m) => m.api === 'openai-completions')
  let calls = 0
  const outcome = await probeModel(model, {
    provider: p,
    apiKey: 'public',
    fetchImpl: async () => {
      calls += 1
      return new Response(JSON.stringify({ error: { message: 'Model does not exist' } }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      })
    },
  })
  assert.ok(calls >= 2, 'both channels were asked')
  assert.equal(outcome.kind, 'dead', 'a positive refusal on every channel is conclusive')
  assert.equal(outcome.http, 404)
})

test('GUARD: placeholder efforts never reach the wire', async () => {
  // "off" is offered as an explicit level, but pi-ai renders it as
  // `reasoning: { effort: "none" }` when nothing is chosen and as
  // `effort: "off"` when it is explicitly chosen on the responses channel.
  // Neither value is ever sent by pi-ai's own records or by OpenCode, so the
  // request path strips exactly those two back to "no reasoning object".
  // Real levels pass through untouched.
  const p = plugin.zenProvider(
    () => 's',
    () => undefined,
  )
  const base = modelFor(p, 'openai-responses')
  // A map with `off` absent (offered), like every derived record carries —
  // and an id outside the muse-spark xhigh default, so nothing is chosen.
  const { off: _dropped, ...rest } = base.thinkingLevelMap ?? {}
  const model = { ...base, id: 'probe-responses-free', thinkingLevelMap: rest }
  const ctx = { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }
  // Run each case and read the captured body. The stub answers 400 so the
  // stream settles immediately; onPayload has already run by then.
  const bodies = {}
  for (const [key, opts] of [
    ['default', {}],
    ['explicit-off', { reasoning: 'off' }],
    ['real-level', { reasoning: 'low' }],
  ]) {
    let body
    await p
      .streamSimple(model, ctx, {
        ...opts,
        maxRetries: 0,
        fetch: async (_url, init) => {
          body = JSON.parse(init.body)
          return new Response('{"error":{"message":"stop here"}}', { status: 400 })
        },
      })
      .result()
    bodies[key] = body
  }
  assert.equal(bodies.default.reasoning, undefined, 'no effort chosen sends no reasoning object')
  assert.equal(bodies['explicit-off'].reasoning, undefined, 'explicit "off" sends no reasoning object')
  assert.equal(bodies['real-level'].reasoning?.effort, 'low', 'a real level passes through')
})

test('probe verdicts: a text reply is ok, only a positive signal is dead', async () => {
  const p = plugin.zenProvider(
    () => 'probe-session',
    () => undefined,
  )
  const model = p.getModels().find((m) => m.api === 'openai-completions')
  const run = (fetchImpl) => probeModel(model, { provider: p, apiKey: 'public', fetchImpl })

  assert.equal((await run(async () => sseReply())).kind, 'ok')

  // dead requires positive evidence about THIS model.
  for (const [status, text] of [
    [404, '{"error":{"message":"model not found"}}'],
    [410, '{"error":{"message":"no longer available"}}'],
    [400, '{"error":{"message":"The model has been retired"}}'],
  ]) {
    const outcome = await run(async () => new Response(text, { status }))
    assert.equal(outcome.kind, 'dead', `${status} ${text}`)
  }

  // Everything the request path already understands is inconclusive: none of
  // it is evidence about the model.
  for (const [status, text] of [
    [403, '{"type":"error","error":{"type":"FreeTierError","message":"only be used from within OpenCode"}}'],
    [429, '{"error":{"type":"FreeUsageLimitError"}}'],
    [401, '{"error":{"message":"invalid x-api-key"}}'],
    [500, 'internal error'],
    [403, 'something entirely new'],
    // A body carrying BOTH a quota marker and model wording must resolve to
    // the safe side, or one throttled minute could empty the picker.
    [429, '{"error":{"message":"usage limit exceeded; model not found"}}'],
  ]) {
    const outcome = await run(async () => new Response(text, { status }))
    assert.equal(outcome.kind, 'inconclusive', `${status} ${text}`)
  }
  assert.equal(isModelUnavailableFailure(429, 'usage limit exceeded; model not found'), false)

  // Calibrated against real Zen bodies, 2026-09-29. These three are one word
  // apart from each other, and reading any of them wrong empties the picker.
  const DEAD_400 =
    '{"error":{"type":"server_error","message":"Error from provider (Console): Upstream request failed: Model is unavailable."}}'
  const ENDPOINT_400 =
    '{"error":{"type":"server_error","message":"Error from provider (Console): Upstream request failed: Endpoint is unavailable."}}'
  // The free route declining to serve a model the official list still shows as free.
  const UNSUPPORTED_401 =
    '{"type":"error","error":{"type":"ModelError","message":"Model kimi-k2.5-free is not supported"}}'
  // The SAME sentence about the request instead of the model: a healthy model
  // sent down the wrong channel. Never a death notice.
  const FORMAT_401 =
    '{"type":"error","error":{"type":"ModelError","message":"Model space-bunny-free is not supported for format openai"}}'
  assert.equal(isModelUnavailableFailure(400, DEAD_400), true, 'the model is gone')
  assert.equal(isModelUnavailableFailure(400, ENDPOINT_400), false, 'the ENDPOINT is gone, not the model')
  assert.equal(isModelUnavailableFailure(401, UNSUPPORTED_401), true, 'the free route will not serve it')
  assert.equal(isModelUnavailableFailure(401, FORMAT_401), false, 'wrong channel, healthy model')
  assert.equal((await run(async () => new Response(DEAD_400, { status: 400 }))).kind, 'dead')
  assert.equal((await run(async () => new Response(ENDPOINT_400, { status: 400 }))).kind, 'inconclusive')
  assert.equal((await run(async () => new Response(UNSUPPORTED_401, { status: 401 }))).kind, 'dead')
  assert.equal((await run(async () => new Response(FORMAT_401, { status: 401 }))).kind, 'inconclusive')

  // A bad key must never empty the picker, however it is phrased.
  for (const body of [
    '{"error":{"message":"Invalid API key provided"}}',
    '{"detail":"Unauthorized"}',
    '{"error":{"type":"authentication_error","message":"bad credentials"}}',
  ]) {
    assert.equal(isModelUnavailableFailure(401, body), false, body)
    assert.equal((await run(async () => new Response(body, { status: 401 }))).kind, 'inconclusive', body)
  }

  // A thrown transport error concludes nothing, and never rejects.
  const thrown = await run(async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: new Error('ECONNRESET') })
  })
  assert.equal(thrown.kind, 'inconclusive')
  assert.match(thrown.reason, /transport failure/)
  assert.match(thrown.reason, /ECONNRESET/)

  // An empty completion is not a reply: no text means no conclusion.
  const empty = await run(
    async () =>
      new Response('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      }),
  )
  assert.equal(empty.kind, 'inconclusive')
})

test('GUARD: every inconclusive outcome carries a code and a status the card can word', async () => {
  // The panel localizes the failure itself, so the outcome must hand it
  // something structured. A red badge that can only read "failed" is exactly
  // the report this test exists to prevent — the prober is the only place
  // that still knows WHY.
  const p = plugin.zenProvider(
    () => 's',
    () => undefined,
  )
  const model = p.getModels().find((m) => m.api === 'openai-completions')
  const run = (fetchImpl) => probeModel(model, { provider: p, apiKey: 'public', fetchImpl })
  const CODES = new Set(['anon-gated', 'unresolved-429', 'quota-exhausted', 'bad-key', 'unknown', 'timeout', 'transport'])

  // A gated anonymous request, a quota wall, a bad key, an empty completion and
  // a thrown socket: five different situations, five different sentences.
  const bodies = [
    { status: 403, text: '{"error":{"type":"FreeTierError","message":"only be used in OpenCode"}}' },
    { status: 429, text: '{"error":{"type":"FreeUsageLimitError"}}' },
    { status: 401, text: '{"error":{"message":"Invalid API key provided"}}' },
    {
      status: 200,
      text: 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      sse: true,
    },
  ]
  for (const { status, text, sse } of bodies) {
    const outcome = await run(
      async () =>
        new Response(text, {
          status,
          headers: sse ? { 'Content-Type': 'text/event-stream' } : undefined,
        }),
    )
    assert.equal(outcome.kind, 'inconclusive', `HTTP ${status}`)
    assert.ok(CODES.has(outcome.code), `HTTP ${status} produced code ${outcome.code}`)
    assert.equal(typeof outcome.http, 'number', `HTTP ${status} carries a status`)
    if (status !== 0) assert.equal(outcome.http, status, `HTTP ${status} is reported as itself`)
  }

  const thrown = await run(async () => {
    throw new TypeError('fetch failed')
  })
  assert.equal(thrown.kind, 'inconclusive')
  assert.ok(CODES.has(thrown.code), `a thrown socket produced code ${thrown.code}`)
  assert.equal(thrown.http, 0, 'no response means no status, not a fake one')

  // A timeout is its own code: "the model sat there" and "the socket broke"
  // need different things from the reader, and an AbortError is the only
  // evidence that separates them.
  const aborted = await run(async () => {
    throw Object.assign(new Error('aborted'), { name: 'AbortError' })
  })
  assert.equal(aborted.code, 'timeout', 'a blown AbortSignal is reported as a timeout')

  // And a genuinely dead model says dead, with the status that proved it.
  const dead = await run(
    async () => new Response('{"error":{"message":"The model does not exist"}}', { status: 404 }),
  )
  assert.equal(dead.kind, 'dead')
  assert.equal(dead.code, 'dead')
  assert.equal(dead.http, 404)
})

test('a socket failure reports its cause instead of a bare "Connection error."', async () => {
  // The chain this exists for, recorded live 2026-09-29: undici rejects, the
  // OpenAI SDK flattens it to `APIConnectionError { message: 'Connection
  // error.' }` and keeps the reason in `cause`, and pi-ai reads only
  // `error.message`. Without the recorder the user saw those four words for
  // 45 minutes with no way to act on them.
  const socket = () => {
    const err = new TypeError('fetch failed')
    err.cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
    throw err
  }
  assert.equal(
    describeTransportCause(
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
      }),
    ),
    'TypeError: fetch failed <- Error/UND_ERR_SOCKET: other side closed',
  )
  // A cause carrying its own three-digit run must not be able to re-file a
  // socket kill as an upstream status error: the host reads 4xx/5xx literals
  // off this message before it ever reaches the transport rule.
  assert.doesNotMatch(
    describeTransportCause(
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('read ECONNRESET after 500 bytes'), { code: 'ECONNRESET' }),
      }),
    ),
    /\b\d{3}\b/,
  )
  assert.equal(describeTransportCause('not an error'), 'string')

  const p = plugin.zenProvider(
    () => 's',
    () => undefined,
  )
  const model = p.getModels().find((m) => m.api === 'openai-completions')
  const ctx = { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }
  const r = await p.streamSimple(model, ctx, { fetch: socket, maxRetries: 0 }).result()
  assert.equal(r.stopReason, 'error')
  assert.match(r.errorMessage, /Connection error\./)
  assert.match(r.errorMessage, /UND_ERR_SOCKET/)
  assert.match(r.errorMessage, /other side closed/)
  assert.match(r.errorMessage, /網路層/)
  // APPENDED, not substituted: the host classifies from this message, and the
  // original wording is what still carries the transport class.
  assert.ok(r.errorMessage.startsWith('Connection error.'), r.errorMessage)

  // A healthy request records nothing and is left exactly as it was.
  const sse =
    'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
  const ok = await p
    .streamSimple(model, ctx, {
      maxRetries: 0,
      fetch: async () => new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } }),
    })
    .result()
  assert.equal(ok.stopReason, 'stop')
  assert.equal(ok.errorMessage, undefined)
})
