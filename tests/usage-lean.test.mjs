import test from 'node:test'
import assert from 'node:assert/strict'
import { createUsageReader } from '../src/usage.mjs'

test('quota refresh requests only telegram status and caches the result', async () => {
  const urls = []
  const reader = createUsageReader({ fetchImpl: async url => {
    urls.push(String(url))
    assert.match(String(url), /\/api\/telegram\/status$/)
    return new Response(JSON.stringify({ success: true, verified: true, tokens_allowance: 1000000, tokens_used: 250 }), { headers: { 'content-type': 'application/json' } })
  } })
  const auth = { key: 'fm_' + 'LeanQuota'.repeat(4), metadata: { cookies: { PHPSESSID: 'fixture' } } }
  const first = await reader.read(auth)
  const cached = await reader.read(auth)
  assert.equal(first.windows[0].amount, 250)
  assert.equal(first.windows[0].used, 0.025)
  assert.deepEqual(cached, first)
  assert.equal(urls.length, 1)
})
