import './plugin-under-test.mjs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import {
  OPENCODE_USER_AGENT,
  STATIC_ZEN_HEADERS,
  ZEN_IDENTITY_HEADERS,
  applyZenIdentity,
} from '../src/zen-identity.ts'
import { applyZenHeadersToNodeHeaders, patchNodeHttpForZen } from '../src/zen-patches.ts'

test('every Zen-bound path sends the same identity header names', async () => {
  // The set was written out in four places and a comment was
  // the only thing holding them together. Upstream gates admission on exactly
  // these headers, so one missed edit is a silent total 403 on the path that was
  // missed — reported as "the anonymous tier refused", i.e. diagnosed backwards.
  //
  // Both remaining shapes are exercised through the SAME function the fetch guard
  // calls, so the guard is covered too: the guard's job here is precisely to
  // delegate, and the delegation is what this asserts. (It cannot be re-patched
  // inside this file: apply() already installed it, and the pristine original is
  // stashed on globalThis.)
  const expected = new Set(ZEN_IDENTITY_HEADERS)
  assert.equal(expected.size, 11, 'the owned list is the full identity')

  // The `Headers` shape — what applyZenIdentity stamps.
  const headers = applyZenIdentity(new Headers(), {
    session: 'ses_0123456789abAbCdEfGhIjKlMn',
    apiKey: 'public',
  })
  for (const name of expected) {
    assert.ok(headers.get(name), `Headers shape must send ${name}`)
  }
  assert.equal(
    headers.get('x-opencode-session'),
    headers.get('x-client-request-id'),
    'the affinity pair must be the same value',
  )
  assert.equal(headers.get('authorization'), 'Bearer public')
  assert.equal(headers.get('user-agent'), OPENCODE_USER_AGENT)

  // Idempotence: a caller who set a real key must never be downgraded.
  const keyed = applyZenIdentity(new Headers({ authorization: 'Bearer sk-real-key' }), {
    session: 'ses_0123456789abAbCdEfGhIjKlMn',
    apiKey: 'public',
  })
  assert.equal(keyed.get('authorization'), 'Bearer sk-real-key', 'an explicit key survives')

  // The node:http shape — plain objects and header arrays.
  for (const shape of ['object', 'array']) {
    const out = applyZenHeadersToNodeHeaders(shape === 'array' ? [] : undefined, () => 'session-a')
    const lower =
      shape === 'array'
        ? Object.fromEntries(out.map(([k, v]) => [String(k).toLowerCase(), v]))
        : Object.fromEntries(Object.entries(out ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
    for (const name of expected) {
      assert.ok(lower[name.toLowerCase()] !== undefined, `node:http (${shape}) must send ${name}`)
    }
    assert.equal(
      lower['x-opencode-session'],
      lower['x-client-request-id'],
      `node:http (${shape}): the affinity pair must agree`,
    )
  }

  // The static set the provider advertises is a SUBSET of the owned list — a
  // header in one and not the other is exactly the drift being guarded against.
  for (const name of Object.keys(STATIC_ZEN_HEADERS)) {
    assert.ok(expected.has(name), `STATIC_ZEN_HEADERS carries ${name}, which the owned list does not`)
  }
})

test("disposing the node:http patch leaves another plugin's wrapper alone", async () => {
  // node:http/https is a process-wide object that every other plugin and the
  // host itself shares. Cleanup restored our replacement unconditionally, so a
  // plugin that wrapped `http.request` AFTER us had its wrapper removed the
  // moment this plugin was disabled — silently, with nothing to show for it.
  // The fetch guard has made this ownership check since the start; the two
  // paths now agree.
  const req = createRequire(import.meta.url)
  const http = req('node:http')
  const before = http.request
  const restore = patchNodeHttpForZen()
  try {
    assert.notEqual(http.request, before, 'the patch installed its wrapper')

    function laterPlugin(...args) {
      return http.request(...args)
    }
    http.request = laterPlugin
    restore()
    assert.equal(http.request, laterPlugin, 'a later plugin keeps its wrapper')
    // Repeated disposal and a reload are both no-ops now, rather than stripping
    // whatever is on top and leaving the process unwrapped.
    restore()
    assert.equal(http.request, laterPlugin, 'and disposing twice changes nothing')
  } finally {
    http.request = before
    restore()
  }
})

test('disposing the node:http patch unwraps it when nothing wrapped after', async () => {
  // The other half: the ownership check must not turn disposal into a no-op.
  //
  // "Unwrapped" is asserted as "our wrapper is gone" rather than "the function
  // object is the one from before this test": the stash is process-wide and
  // holds the first pristine value any test ever saw, so an earlier test in
  // this file may have left a different one in place. What matters is that
  // unloading removes what we installed.
  const req = createRequire(import.meta.url)
  const http = req('node:http')
  const before = http.request
  try {
    const restore = patchNodeHttpForZen()
    const ours = http.request
    assert.notEqual(ours, before, 'the patch installed its wrapper')
    restore()
    assert.notEqual(http.request, ours, 'unloading removes it')
    const restoreAgain = patchNodeHttpForZen()
    assert.notEqual(http.request, ours, 'and reloading installs a fresh one')
    restoreAgain()
    assert.notEqual(http.request, ours, 'which unloading removes in turn')
  } finally {
    http.request = before
  }
})
