/** Compare paired DSH tokenUsage samples supplied on stdin. No session access,
 * provider calls, estimated tokens or assumptions about cache pricing. */
import assert from 'node:assert/strict'
import { json } from 'node:stream/consumers'

const counters = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']

export function compareUsage(pairs) {
  assert.ok(Array.isArray(pairs) && pairs.length, 'Expected an array of paired measurements')
  const groups = new Map()
  for (const [i, pair] of pairs.entries()) {
    const { model, task, cache } = pair
    assert.ok(typeof model === 'string' && model.trim() && typeof task === 'string' && task.trim(), `Missing model/task at pair ${i}`)
    assert.ok(cache === 'cold' || cache === 'warm', `Expected cold or warm at pair ${i}`)
    for (const variant of ['baseline', 'candidate']) {
      const sample = pair[variant]
      assert.equal(typeof sample?.correct, 'boolean', `Missing ${variant} verdict at pair ${i}`)
      const key = JSON.stringify([model, cache, variant])
      const row = groups.get(key) ?? { model, cache, variant, runs: 0, correct: 0 }
      row.runs++
      row.correct += Number(sample.correct)
      let reported = false
      for (const name of counters) {
        const start = sample.start === undefined ? 0 : sample.start[name]
        const end = sample.end?.[name]
        assert.ok(Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(end) && end >= start,
          `Missing or decreasing ${name} for ${variant} at pair ${i}`)
        reported ||= end > start
        row[name] = (row[name] ?? 0) + (end - start)
      }
      assert.ok(reported, `No usage reported for ${variant} at pair ${i}`)
      groups.set(key, row)
    }
  }
  // Failed attempts still cost tokens. Zero successes has no finite unit cost.
  return Array.from(groups.values(), row => ({ ...row,
    uncachedPerCorrect: row.correct ? row.uncachedInputTokens / row.correct : null,
    outputPerCorrect: row.correct ? row.outputTokens / row.correct : null,
  }))
}

if (import.meta.main) console.table(compareUsage(await json(process.stdin)))
