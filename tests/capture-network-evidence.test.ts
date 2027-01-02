import { EventEmitter } from "node:events"
import type { Page, Request, Response } from "@playwright/test"
import { afterEach, describe, expect, it, vi } from "vitest"
import { evidenceViolations, PageEvidenceCollector } from "./e2e/support/capture-runtime"
import type { CaptureEvidence } from "./e2e/support/capture-types"

function captureRequest(responseEnd = 12.67) {
  const failure = vi.fn<() => { errorText: string } | null>().mockReturnValue(null)
  const request = {
    failure,
    method: () => "GET",
    resourceType: () => "fetch",
    timing: () => ({ responseEnd }),
    url: () => "http://localhost:3000/coach?token=fixture-token",
  } as unknown as Request
  return { failure, request }
}

function captureResponse(request: Request, status = 200) {
  return { request: () => request, status: () => status } as Response
}

function collectorFixture() {
  vi.useFakeTimers()
  const page = new EventEmitter()
  const collector = new PageEvidenceCollector(page as unknown as Page)
  return { page, collector }
}

function strictViolations(collector: PageEvidenceCollector) {
  const evidence: CaptureEvidence = {
    actions: [],
    artifacts: [],
    console: collector.console,
    dom: null,
    error: null,
    httpErrors: collector.httpErrors,
    network: collector.network,
    pageErrors: collector.pageErrors,
    performance: null,
    requestFailures: collector.requestFailures,
  }
  return evidenceViolations(evidence)
}

afterEach(() => vi.useRealTimers())

describe("responsive capture network evidence", () => {
  it("records duration from request completion and keeps HTTP errors in strict evidence", async () => {
    const { page, collector } = collectorFixture()
    const { request } = captureRequest()
    page.emit("request", request)
    page.emit("response", captureResponse(request, 503))

    expect(collector.network[0]).not.toHaveProperty("durationMs")
    page.emit("requestfinished", request)
    await collector.waitForNetworkEvidence()

    expect(vi.getTimerCount()).toBe(0)
    expect(collector.network).toEqual([expect.objectContaining({ durationMs: 12.7, status: 503 })])
    expect(collector.network[0].url).not.toContain("fixture-token")
    expect(strictViolations(collector)).toEqual([expect.stringContaining("HTTP 503")])
  })

  it("does not wait for a response whose request was canceled after headers arrived", async () => {
    const { page, collector } = collectorFixture()
    const { failure, request } = captureRequest()
    page.emit("request", request)
    page.emit("response", captureResponse(request))
    failure.mockReturnValue({ errorText: "net::ERR_ABORTED" })
    page.emit("requestfailed", request)

    await collector.waitForNetworkEvidence()

    expect(vi.getTimerCount()).toBe(0)
    expect(collector.requestFailures).toEqual([expect.objectContaining({ failure: "net::ERR_ABORTED" })])
    expect(collector.network[0]).not.toHaveProperty("durationMs")
    expect(strictViolations(collector)).toEqual([])
  })

  it("waits for an in-flight request with no response yet and records a late failure", async () => {
    const { page, collector } = collectorFixture()
    const { failure, request } = captureRequest()
    page.emit("request", request)
    const observed = vi.fn()
    const observation = collector.waitForNetworkEvidence().then(observed)

    await vi.advanceTimersByTimeAsync(400)
    expect(observed).not.toHaveBeenCalled()
    failure.mockReturnValue({ errorText: "net::ERR_CONNECTION_RESET" })
    page.emit("requestfailed", request)
    await observation

    expect(vi.getTimerCount()).toBe(0)
    expect(strictViolations(collector)).toEqual([expect.stringContaining("net::ERR_CONNECTION_RESET")])
  })

  it("bounds the wait when a response stays open", async () => {
    const { page, collector } = collectorFixture()
    const { request } = captureRequest()
    page.emit("request", request)
    page.emit("response", captureResponse(request))
    const observed = vi.fn()
    const observation = collector.waitForNetworkEvidence().then(observed)

    await vi.advanceTimersByTimeAsync(749)
    expect(observed).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await observation

    expect(observed).toHaveBeenCalledOnce()
    expect(collector.network[0]).not.toHaveProperty("durationMs")
  })
})
