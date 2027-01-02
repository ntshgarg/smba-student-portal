import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

import { z } from "zod"

import {
  accessibilityAdvisoryClockMismatch,
  accessibilityAdvisoryRegressions,
  formatAccessibilityFailures,
  readAccessibilityFixtureClock,
  writeAccessibilityResults,
  type AccessibilityResult,
} from "../../tests/e2e/support/accessibility-audit"
import {
  accessibilityViewports,
  compactAccessibilityViewport,
} from "../../tests/e2e/support/accessibility-matrix"
import {
  expectedStressAuditCoverage,
  stressAuditCoverageKey,
  type StressAuditShard,
} from "../../tests/e2e/support/accessibility-shards"

const finding = z.strictObject({
  helpUrl: z.string().optional(),
  id: z.string().min(1),
  impact: z.enum(["critical", "serious", "moderate", "minor"]),
  message: z.string(),
  source: z.enum(["axe", "dom", "interaction", "layout"]),
  targets: z.array(z.string()).optional(),
})

const advisory = finding.extend({
  category: z.enum(["best-practice", "best-practice-needs-review", "needs-review", "text-resize"]),
})

const viewports = [...accessibilityViewports, compactAccessibilityViewport]
const viewport = z.strictObject({
  height: z.number(),
  label: z.string(),
  width: z.number(),
}).transform((value, context) => {
  const match = viewports.find(({ height, label, width }) => (
    value.height === height && value.label === label && value.width === width
  ))
  if (match) return match
  context.addIssue({ code: "custom", message: "Unsupported accessibility viewport" })
  return z.NEVER
})

const shardResults = z.array(z.strictObject({
  actor: z.enum(["guest", "platform-admin", "head-coach", "junior-coach", "player"]),
  advisories: z.array(advisory).optional(),
  description: z.string(),
  findings: z.array(finding),
  id: z.string().min(1),
  profile: z.literal("stress"),
  route: z.string(),
  title: z.string(),
  url: z.string(),
  viewport,
})).min(1)

function readStressShard(directory: string, shard: StressAuditShard) {
  const resultPath = path.join(directory, "results.sanitized.json")
  let rawResults: unknown
  try {
    rawResults = JSON.parse(readFileSync(resultPath, "utf8"))
  } catch (error) {
    throw new Error(`Cannot read stress shard ${shard} results at ${resultPath}: ${(error as Error).message}`)
  }
  const parsed = shardResults.safeParse(rawResults)
  if (!parsed.success) {
    throw new Error(`Invalid stress shard ${shard} results at ${resultPath}:\n${z.prettifyError(parsed.error)}`)
  }

  const { fixtureClock, problem } = readAccessibilityFixtureClock(directory)
  if (!fixtureClock || !z.iso.date().safeParse(fixtureClock).success) {
    throw new Error(`Invalid stress shard ${shard} fixture clock: ${problem ?? "expected a pinned academy date"}`)
  }
  return { fixtureClock, results: parsed.data }
}

function verifyShardCoverage(shard: StressAuditShard, results: readonly AccessibilityResult[]) {
  const expected = new Set(expectedStressAuditCoverage(shard))
  const actual = new Set(results.map(stressAuditCoverageKey))
  const missing = [...expected].filter((key) => !actual.has(key))
  const unexpected = [...actual].filter((key) => !expected.has(key))
  if (missing.length || unexpected.length) {
    throw new Error([
      `Stress shard ${shard} coverage differs from its audit plan.`,
      ...missing.map((key) => `Missing: ${key}`),
      ...unexpected.map((key) => `Unexpected: ${key}`),
    ].join("\n"))
  }
}

export function mergeAccessibilityStress(shardOne: string, shardTwo: string, output: string) {
  const one = readStressShard(shardOne, 1)
  const two = readStressShard(shardTwo, 2)
  if (one.fixtureClock !== two.fixtureClock) {
    throw new Error(`Stress shard fixture clocks disagree: ${one.fixtureClock} and ${two.fixtureClock}`)
  }
  const results = [...one.results, ...two.results]
  const states = new Set<string>()
  for (const { id, viewport: { label } } of results) {
    const key = `${id} · ${label}`
    if (states.has(key)) throw new Error(`Duplicate stress audit result: ${key}`)
    states.add(key)
  }
  verifyShardCoverage(1, one.results)
  verifyShardCoverage(2, two.results)
  results.sort((left, right) => stressAuditCoverageKey(left).localeCompare(stressAuditCoverageKey(right)))

  const clockMismatch = accessibilityAdvisoryClockMismatch("stress", one.fixtureClock)
  const regressions = clockMismatch ? [clockMismatch] : accessibilityAdvisoryRegressions(results)
  const failures = formatAccessibilityFailures(results)
  writeAccessibilityResults(output, results, one.fixtureClock, regressions)
  if (failures.length || regressions.length) {
    throw new Error([
      `Merged stress audit found ${failures.length} findings and ${regressions.length} advisory baseline failures.`,
      ...failures.slice(0, 80),
      ...regressions,
    ].join("\n"))
  }
  console.log(`Merged ${results.length} stress audits (${one.results.length} + ${two.results.length}).`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: {
        "shard-one": { type: "string" },
        "shard-two": { type: "string" },
        output: { type: "string" },
      },
    })
    const { "shard-one": shardOne, "shard-two": shardTwo, output } = values
    if (!shardOne || !shardTwo || !output) {
      throw new Error(
        "Usage: merge-accessibility-stress.ts --shard-one <directory> --shard-two <directory> --output <directory>",
      )
    }
    mergeAccessibilityStress(shardOne, shardTwo, output)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
