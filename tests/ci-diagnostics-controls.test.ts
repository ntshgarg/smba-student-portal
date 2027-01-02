import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { describe, expect, it, vi } from "vitest"

const repositoryRoot = path.resolve(import.meta.dirname, "..")
const e2eDirectory = path.join(repositoryRoot, "tests/e2e")

function readRepositoryFile(file: string) {
  return readFileSync(path.join(repositoryRoot, file), "utf8")
}

// Every step in these workflows begins at six spaces, so splitting before any
// six-space list item yields one string per step. Splitting on "- name: " alone
// would have absorbed an unnamed "- uses:" step -- GitHub's own idiomatic form --
// into the previous step's chunk. This split is only used to read one step's own
// keys; what actually rules out a second upload step is countUploadSteps below,
// which reads the whole file and does not depend on this regex.
function uploadArtifactSteps(workflow: string) {
  return workflow
    .split(/\n(?=      - )/u)
    .filter((step) => step.includes("uses: actions/upload-artifact"))
}

function countUploadSteps(workflow: string) {
  return (workflow.match(/uses: actions\/upload-artifact/gu) ?? []).length
}

function uploadedPaths(step: string) {
  const block = /\n          path: \|\n((?:            \S.*\n)+)/u.exec(step)
  return block ? block[1].trim().split("\n").map((line) => line.trim()) : []
}

const sanitizedEvidencePaths = [
  "output/failure-evidence/**/*.masked.png",
  "output/failure-evidence/**/*.sanitized.json",
  "output/failure-evidence/**/*.sanitized.txt",
]

const accessibilityResultPaths = [
  "results.sanitized.json",
  "summary.sanitized.txt",
  "fixture-clock.sanitized.json",
]

const evidenceUploads = [
  {
    file: ".github/workflows/quality.yml",
    steps: [{
      gate: "if: failure()",
      artifact: "name: browser-failure-${{ github.run_id }}-${{ github.run_attempt }}",
      paths: sanitizedEvidencePaths,
    }],
  },
  {
    file: ".github/workflows/ui-accessibility.yml",
    steps: [{
      gate: "if: always()",
      artifact: "name: ui-accessibility-results-${{ github.run_id }}-${{ matrix.shard }}",
      paths: accessibilityResultPaths.map((file) => `output/accessibility/*/${file}`),
    }, {
      gate: "if: failure()",
      artifact: "name: ui-accessibility-runner-failure-${{ github.run_id }}-${{ github.run_attempt }}-${{ matrix.shard }}",
      paths: sanitizedEvidencePaths,
    }, {
      gate: "if: failure()",
      artifact: "name: ui-accessibility-failure-${{ github.run_id }}-${{ github.run_attempt }}",
      paths: [
        "output/failure-evidence/accessibility/gate.sanitized.txt",
        ...accessibilityResultPaths.map((file) => `output/accessibility/**/${file}`),
      ],
    }],
  },
]

describe("CI failure diagnostics and deployment verification", () => {
  it("uploads only allowlisted sanitized files from each upload step", () => {
    for (const { file, steps: expected } of evidenceUploads) {
      const workflow = readRepositoryFile(file)
      const steps = uploadArtifactSteps(workflow)

      // Count every upload across the workflow, including steps without a name.
      expect(countUploadSteps(workflow), file).toBe(expected.length)
      expect(steps, file).toHaveLength(expected.length)
      for (const [index, { gate, artifact, paths }] of expected.entries()) {
        expect(steps[index], file).toContain(gate)
        expect(steps[index], file).toContain(artifact)
        expect(uploadedPaths(steps[index]), file).toEqual(paths)
      }
    }
  })

  it("requires both audit runners and their complete summary under the existing check", () => {
    const workflow = readRepositoryFile(".github/workflows/ui-accessibility.yml")
    const [runners, gate] = workflow.split("\n  accessibility:\n")
    expect(runners).toContain("shard: [1, 2]")
    expect(runners).toContain("SMBA_ACCESSIBILITY_STRESS_SHARD: ${{ matrix.shard }}")
    for (const profile of ["admin", "clean"]) {
      expect(runners).toContain(`id: ${profile}\n        if: matrix.shard == 1`)
    }
    // Capture signs in as the same coach after the stress audit sets the PIN.
    const [stress, capture] = runners.split("      - name: Capture responsive regression evidence\n")
    expect(stress).toContain("id: stress")
    expect(stress).toContain("DB_FILE_NAME: /tmp/smba-accessibility-stress.db")
    expect(capture).toContain("id: capture\n        if: matrix.shard == 2")
    expect(capture).toContain("DB_FILE_NAME: /tmp/smba-accessibility-stress.db")
    for (const step of ["admin", "clean", "stress", "capture", "fixtures"]) {
      expect(runners).toContain(`test "\${{ steps.${step}.outcome }}" = success`)
    }
    expect(gate).toContain("name: UI accessibility / WCAG 2.2 AA\n    needs: audits\n    if: ${{ always() }}")
    expect(gate).toContain("merge-accessibility-stress.ts")
    expect(gate).toContain("summarize-accessibility.ts")
    expect(gate).toContain('test "${{ needs.audits.result }}" = success')
  })

  /*
   * The five configurations this named were the five that gated on the day it
   * was written. Two more gate now, and neither was added here, so the rule went
   * on passing while the only two suites that did retain a raw trace were
   * exactly the ones nothing was looking at. Reading the directory deletes the
   * step a person has to remember. Every configuration is in scope except the
   * capture harness, which never runs in a workflow and exists to produce
   * artifacts a person reads (tests/e2e/README.md): a suite does not have to be
   * wired up yet to be forbidden from writing a trace zip nothing can collect.
   *
   * Asserted against the evaluated configuration rather than its source: these
   * files build half of `use` from the environment at module scope, and a
   * `toContain('trace: "off"')` would be satisfied just as well by that literal
   * sitting in a comment above a key that says something else.
   */
  it("disables raw trace, video and automatic screenshot retention in every suite but the manual capture harness", async () => {
    const configFileNames = readdirSync(e2eDirectory)
      .filter((entry) => entry.startsWith("playwright.")
        && entry.endsWith(".config.ts")
        && entry !== "playwright.config.ts")
      .sort()
    expect(configFileNames.length).toBeGreaterThan(5)

    // Two configurations refuse to load without the environment their runner
    // supplies. These values only have to satisfy those guards; nothing here
    // starts a server, and the database only has to exist.
    const temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), "smba-diagnostics-"))
    const disposableDatabase = path.join(temporaryDirectory, "academy-stress.db")
    writeFileSync(disposableDatabase, "")
    vi.stubEnv("SMBA_PHASE8_DISPOSABLE_DB", disposableDatabase)
    vi.stubEnv("SMBA_REGISTRATION_RESILIENCE_BASE_URL", "http://127.0.0.1:3101")

    try {
      for (const fileName of configFileNames) {
        const specifier = pathToFileURL(path.join(e2eDirectory, fileName)).href
        const loaded = await import(/* @vite-ignore */ specifier) as {
          default: { use?: { screenshot?: unknown; trace?: unknown; video?: unknown } }
        }

        expect(loaded.default.use?.screenshot, fileName).toBe("off")
        expect(loaded.default.use?.trace, fileName).toBe("off")
        expect(loaded.default.use?.video, fileName).toBe("off")
      }
    } finally {
      vi.unstubAllEnvs()
      rmSync(temporaryDirectory, { force: true, recursive: true })
    }
  })

  it("keeps production-included log sanitization independent from ignored test files", () => {
    const sanitizer = readRepositoryFile("scripts/regression/sanitize-server-log.ts")

    expect(sanitizer).toContain('from "./failure-evidence-sanitizer"')
    expect(sanitizer).not.toContain("tests/")
  })

  it("excludes regression scripts that import test support from Vercel builds", () => {
    const directory = "scripts/regression"
    const vercelIgnore = readRepositoryFile(".vercelignore").split("\n")
    for (const entry of readdirSync(path.join(repositoryRoot, directory))) {
      if (!entry.endsWith(".ts")) continue
      const file = `${directory}/${entry}`
      if (readRepositoryFile(file).includes('from "../../tests/')) {
        expect(vercelIgnore, file).toContain(file)
      }
    }
  })

  it("smokes only the canonical origin after a trusted deployment", () => {
    const alerts = readRepositoryFile(".github/workflows/production-alerts.yml")
    const health = readRepositoryFile(".github/workflows/production-health.yml")

    expect(alerts).toContain("github.event.deployment.environment == 'Production'")
    expect(alerts).toContain("github.event.deployment.creator.login == 'vercel[bot]'")
    expect(alerts).toContain("github.event.deployment.task == 'deploy'")
    expect(alerts).toContain("contains(fromJSON('[\"success\",\"failure\",\"error\"]'), github.event.deployment_status.state)")
    expect(alerts).toContain('ref: ${{ github.event.repository.default_branch }}')
    expect(alerts).toContain("classify-production-deployment.js")
    expect(alerts).toContain("https://smbaacademy.in --attempts 12 --delay-ms 10000")
    expect(health).toContain("https://smbaacademy.in --attempts 3 --delay-ms 5000")
    expect(health).not.toContain("runs-on: ubuntu-latest")
  })
})
