import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { mergeAccessibilityStress } from "../scripts/regression/merge-accessibility-stress"
import {
  accessibilityAdvisoryRegressions,
  readAccessibilityAdvisoryBaseline,
  readAccessibilityFixtureClock,
  type AccessibilityAdvisory,
  type AccessibilityResult,
} from "./e2e/support/accessibility-audit"
import {
  accessibilityViewports,
  compactAccessibilityViewport,
  type AccessibilityActor,
} from "./e2e/support/accessibility-matrix"
import {
  expectedStressAuditCoverage,
  stressAuditCoverageKey,
  type StressAuditShard,
} from "./e2e/support/accessibility-shards"

const resultsFile = "results.sanitized.json"
const clockFile = "fixture-clock.sanitized.json"
const summaryFile = "summary.sanitized.txt"
const { baseline } = readAccessibilityAdvisoryBaseline()
const pinnedClock = baseline.clocks?.stress
if (!pinnedClock) throw new Error("The stress audit needs a recorded fixture clock")

function shardRows(shard: StressAuditShard): AccessibilityResult[] {
  return expectedStressAuditCoverage(shard).map((key) => {
    const [actor, id, label] = key.split("/")
    const viewport = [...accessibilityViewports, compactAccessibilityViewport]
      .find((candidate) => candidate.label === label)
    if (!viewport) throw new Error(`Unknown viewport in audit plan: ${key}`)
    return {
      actor: actor as AccessibilityActor,
      description: id,
      findings: [],
      id,
      profile: "stress",
      route: "/sample",
      title: "Sample",
      url: "http://localhost/sample",
      viewport,
    }
  })
}

function writeResults(directory: string, results: unknown) {
  writeFileSync(path.join(directory, resultsFile), JSON.stringify(results), { mode: 0o600 })
}

function writeClock(directory: string, fixtureClock: string | null) {
  writeFileSync(path.join(directory, clockFile), JSON.stringify({ fixtureClock }), { mode: 0o600 })
}

describe("stress accessibility artifact merge", () => {
  let root: string
  let one: string
  let two: string
  let output: string
  let first: AccessibilityResult[]
  let second: AccessibilityResult[]

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "smba-stress-merge-"))
    one = path.join(root, "one")
    two = path.join(root, "two")
    output = path.join(root, "merged")
    first = shardRows(1)
    second = shardRows(2)
    for (const [directory, results] of [[one, first], [two, second]] as const) {
      mkdirSync(directory)
      writeResults(directory, results)
      writeClock(directory, pinnedClock)
    }
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it("writes one complete stress profile in the existing report format", () => {
    mergeAccessibilityStress(one, two, output)
    const merged: AccessibilityResult[] = JSON.parse(readFileSync(path.join(output, resultsFile), "utf8"))
    expect(merged).toHaveLength(first.length + second.length)
    expect(merged.map(stressAuditCoverageKey).sort()).toEqual(expectedStressAuditCoverage())
    expect(readAccessibilityFixtureClock(output)).toEqual({ fixtureClock: pinnedClock, problem: null })
    expect(readFileSync(path.join(output, summaryFile), "utf8")).toContain("All audited states passed")
  })

  it("refuses a missing result artifact", () => {
    rmSync(path.join(two, resultsFile))
    expect(() => mergeAccessibilityStress(one, two, output)).toThrow("Cannot read stress shard 2 results")
    expect(existsSync(output)).toBe(false)
  })

  it("refuses an unreadable result artifact", () => {
    writeFileSync(path.join(one, resultsFile), "{")
    expect(() => mergeAccessibilityStress(one, two, output)).toThrow("Cannot read stress shard 1 results")
    expect(existsSync(output)).toBe(false)
  })

  it("refuses an empty result artifact", () => {
    writeResults(two, [])
    expect(() => mergeAccessibilityStress(one, two, output)).toThrow("Invalid stress shard 2 results")
    expect(existsSync(output)).toBe(false)
  })

  it("refuses incompatible result fields", () => {
    writeResults(one, [{ ...first[0], findings: [{ id: "missing severity" }] }, ...first.slice(1)])
    expect(() => mergeAccessibilityStress(one, two, output)).toThrow("Invalid stress shard 1 results")
    expect(existsSync(output)).toBe(false)
  })

  it("refuses a partial result artifact", () => {
    writeResults(one, first.slice(1))
    expect(() => mergeAccessibilityStress(one, two, output)).toThrow(`Missing: ${stressAuditCoverageKey(first[0])}`)
    expect(existsSync(output)).toBe(false)
  })

  it("refuses a complete artifact assigned to the wrong shard", () => {
    expect(() => mergeAccessibilityStress(two, one, output)).toThrow("Stress shard 1 coverage differs")
    expect(existsSync(output)).toBe(false)
  })

  it("refuses duplicate state and viewport pairs across the artifacts", () => {
    writeResults(two, [...second, first[0]])
    expect(() => mergeAccessibilityStress(one, two, output)).toThrow("Duplicate stress audit result")
    expect(existsSync(output)).toBe(false)
  })

  it("refuses a missing or invalid fixture clock", () => {
    rmSync(path.join(one, clockFile))
    expect(() => mergeAccessibilityStress(one, two, output)).toThrow("Invalid stress shard 1 fixture clock")
    writeClock(one, null)
    expect(() => mergeAccessibilityStress(one, two, output)).toThrow("Invalid stress shard 1 fixture clock")
    expect(existsSync(output)).toBe(false)
  })

  it("refuses to combine runs with different fixture clocks", () => {
    writeClock(two, "2000-01-01")
    expect(() => mergeAccessibilityStress(one, two, output)).toThrow("Stress shard fixture clocks disagree")
    expect(existsSync(output)).toBe(false)
  })

  it("writes complete evidence before failing a mismatched advisory baseline clock", () => {
    writeClock(one, "2000-01-01")
    writeClock(two, "2000-01-01")
    expect(() => mergeAccessibilityStress(one, two, output)).toThrow("advisory ceilings were counted against")
    expect(existsSync(path.join(output, resultsFile))).toBe(true)
    expect(readFileSync(path.join(output, summaryFile), "utf8")).toContain("advisory ceilings were counted against")
  })

  it("applies the rule ceiling to both shards' advisories combined", () => {
    const recorded = Object.entries(baseline.profiles.stress ?? {}).find(([, ceiling]) => ceiling > 1)
    if (!recorded) throw new Error("This test needs a recorded stress rule with a nontrivial ceiling")
    const [id, ceiling] = recorded
    const advisory: AccessibilityAdvisory = {
      category: "needs-review",
      id,
      impact: "moderate",
      message: "Sample advisory",
      source: "axe",
    }
    const count = Math.floor(ceiling / 2) + 1
    first[0].advisories = Array<AccessibilityAdvisory>(count).fill(advisory)
    second[0].advisories = Array<AccessibilityAdvisory>(count).fill(advisory)
    expect(accessibilityAdvisoryRegressions(first)).toEqual([])
    expect(accessibilityAdvisoryRegressions(second)).toEqual([])
    writeResults(one, first)
    writeResults(two, second)

    const breach = `${id}: ${count * 2} advisories exceed the recorded baseline of ${ceiling}`
    expect(() => mergeAccessibilityStress(one, two, output)).toThrow(breach)
    expect(existsSync(path.join(output, resultsFile))).toBe(true)
    expect(readFileSync(path.join(output, summaryFile), "utf8")).toContain(breach)
  })

  it("writes complete evidence before failing a blocking finding", () => {
    second[0].findings.push({
      id: "sample-rule",
      impact: "serious",
      message: "Sample finding",
      source: "dom",
    })
    writeResults(two, second)

    expect(() => mergeAccessibilityStress(one, two, output)).toThrow("sample-rule: Sample finding")
    expect(existsSync(path.join(output, resultsFile))).toBe(true)
    expect(readFileSync(path.join(output, summaryFile), "utf8")).toContain("Sample finding")
  })
})
