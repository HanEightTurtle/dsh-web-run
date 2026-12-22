import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareUsage } from './usage.mjs'

const usage = { uncachedInputTokens: 50, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 0 }
const baseline = { correct: true, end: usage }
const candidate = { correct: false, start: usage, end: { ...usage, uncachedInputTokens: 65, outputTokens: 27 } }
const pair = { model: 'fixture', task: 'section', cache: 'cold', baseline, candidate }

test('paired usage subtracts snapshots, separates cache conditions and charges unsuccessful attempts', () => {
  const [a, b, warmA, warmB] = compareUsage([pair, { ...pair, candidate: { ...candidate, correct: true } }, { ...pair, cache: 'warm' }])
  assert.equal(a.uncachedPerCorrect, 50)
  assert.equal(a.cacheReadTokens, 60)
  assert.equal(b.uncachedPerCorrect, 30)
  assert.equal(b.outputPerCorrect, 14)
  assert.equal(b.cacheReadTokens, 0)
  assert.equal(warmA.runs, 1)
  assert.equal(warmB.uncachedPerCorrect, null)
})

test('incomplete measurements and counter resets do not count as savings', () => {
  for (const candidate of [undefined, { correct: false, end: {} }, { correct: true, start: usage, end: usage },
    { correct: true, start: usage, end: { ...usage, outputTokens: 5 } }]) {
    assert.throws(() => compareUsage([{ ...pair, candidate }]), /pair 0/)
  }
})
