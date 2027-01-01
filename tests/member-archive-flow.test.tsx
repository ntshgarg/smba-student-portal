import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { PlayerMemberRecord } from "@/lib/coach/types"
import type { MemberFeeSummary, MemberTrainingSummaries } from "@/lib/training/member-summaries"

const harness = vi.hoisted(() => ({
  archive: vi.fn(),
  checkArchive: vi.fn(),
  confirm: vi.fn(),
  controls: [] as Array<{ children: unknown; onClick: () => unknown }>,
  fee: null as MemberFeeSummary | null,
  refs: [] as Array<{ current: unknown }>,
  refIndex: 0,
  revision: 3,
  search: "",
  state: [] as Array<{ value: unknown }>,
  stateIndex: 0,
}))

// This suite runs in Node. Retain the hooks' state between static renders and
// drive the real callbacks captured from the Members buttons.
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react")
  return {
    ...actual,
    useRef(initial: unknown) {
      const index = harness.refIndex++
      return harness.refs[index] ??= { current: initial }
    },
    useState(initial: unknown) {
      const index = harness.stateIndex++
      const state = harness.state[index] ??= { value: typeof initial === "function" ? initial() : initial }
      return [state.value, (next: unknown) => {
        state.value = typeof next === "function" ? next(state.value) : next
      }]
    },
  }
})

vi.mock("react/jsx-dev-runtime", async () => {
  const actual = await vi.importActual<typeof import("react/jsx-dev-runtime")>("react/jsx-dev-runtime")
  return {
    ...actual,
    jsxDEV(...args: Parameters<typeof actual.jsxDEV>) {
      const [tag, rawProps] = args
      const props = rawProps as { children?: unknown; disabled?: boolean; onClick?: () => unknown } | undefined
      if (tag === "button" && typeof props?.onClick === "function" && !props.disabled) {
        harness.controls.push({ children: props.children, onClick: props.onClick })
      }
      return actual.jsxDEV(...args)
    },
  }
})

vi.mock("next/navigation", () => ({
  usePathname: () => "/coach/members",
  useRouter: () => ({ refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(harness.search),
}))

vi.mock("@/app/coach/actions", () => ({ checkMemberArchiveAction: harness.checkArchive }))
vi.mock("@/app/coach/members/training-actions", () => ({}))
vi.mock("@/components/unsaved-work-guard", () => ({
  useUnsavedWorkGuard: () => ({ confirmDiscard: () => true }),
}))
vi.mock("@/components/coach/coach-portal-provider", () => ({
  useMemberDirectoryPortal: () => ({
    archiveMember: harness.archive,
    players: [{ ...player, training: { ...player.training, recordRevision: harness.revision } }],
    saveMember: vi.fn(),
    sessionAssignments: [],
    sessionSeries: [],
  }),
  useSessionPortal: () => ({ sessionAssignments: [], sessionSeries: [] }),
}))

import { MemberTrainingProvider } from "@/components/coach/members/directory/member-training-context"
import { MemberDirectory } from "@/components/coach/members/member-directory"

const player: PlayerMemberRecord = {
  member: {
    academyId: "SMBA#0042",
    fullName: "Mira Rao",
    id: "player-closeout",
    initials: "MR",
    onboardingCompletedAt: "2026-10-01T01:00:00.000Z",
    primaryContact: { name: "", phone: "", relationship: "" },
    role: "player",
    trainingStartOn: "2026-10-01",
  },
  training: {
    activeSessionIds: [],
    academyPlan: "weekday-3-day",
    ageGroup: "",
    batch: "Weekday",
    level: "Beginner",
    memberId: "player-closeout",
    recordRevision: 3,
    status: "paused",
    termFinishedOn: null,
  },
}

const training: MemberTrainingSummaries = {
  financeActive: true,
  nextMonthStart: "2026-12-01",
  summaries: {
    "player-closeout": { failed: null, fee: null, note: null, scheduled: null },
  },
  today: "2026-11-13",
}

const unissued = {
  ok: false,
  code: "FEES_NOT_ISSUED",
  message: "October 2026 fees have not been issued for this member.",
  month: { label: "October 2026", period: "2026-10" },
}

function renderMembers() {
  harness.controls.length = 0
  harness.refIndex = 0
  harness.stateIndex = 0
  const data = {
    ...training,
    summaries: {
      "player-closeout": { ...training.summaries["player-closeout"], fee: harness.fee },
    },
  }
  return renderToStaticMarkup(
    <MemberTrainingProvider value={data}><MemberDirectory /></MemberTrainingProvider>,
  )
}

function childText(value: unknown): string {
  if (typeof value === "string") return value
  if (Array.isArray(value)) return value.map(childText).join("")
  if (value && typeof value === "object" && "props" in value && value.props
    && typeof value.props === "object" && "children" in value.props) {
    return childText(value.props.children)
  }
  return ""
}

async function press(name: string) {
  const candidates = harness.controls.filter(({ children }) => childText(children).trim() === name)
  expect(candidates, `Rendered buttons named ${JSON.stringify(name)}`).toHaveLength(1)
  await candidates[0].onClick()
}

async function openProfile() {
  renderMembers()
  await press("Profile")
  renderMembers()
}

describe("member archive review", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    harness.fee = null
    harness.refs.length = 0
    harness.revision = 3
    harness.search = "player=player-closeout"
    harness.state.length = 0
    harness.confirm.mockReturnValue(true)
    vi.stubGlobal("window", { confirm: harness.confirm, requestAnimationFrame: () => 0 })
    vi.stubGlobal("document", { getElementById: () => null })
  })

  afterEach(() => vi.unstubAllGlobals())

  it("reopens the Profile tab when the coach returns from a fee record", () => {
    harness.search += "&memberTab=profile"
    expect(renderMembers()).toMatch(/<button(?=[^>]*id="member-player-closeout-tab-profile")(?=[^>]*aria-selected="true")/u)
    expect(harness.controls.some(({ children }) => childText(children).trim() === "Review archive")).toBe(true)
    expect(harness.checkArchive).not.toHaveBeenCalled()
  })

  it("takes the coach to the exact unissued fee month without asking to archive", async () => {
    harness.checkArchive.mockResolvedValue(unissued)
    await openProfile()
    await press("Review archive")
    const html = renderMembers()

    expect(html).toContain("October 2026 fees")
    expect(html).toContain("Review October 2026 fees")
    expect(html).toMatch(/href="\/coach\/financials\/records\?(?=[^"]*period=2026-10)(?=[^"]*archiveMember=player-closeout)/u)
    expect(harness.checkArchive).toHaveBeenCalledExactlyOnceWith({ memberId: "player-closeout", expectedRevision: 3 })
    expect(harness.confirm).not.toHaveBeenCalled()
    expect(harness.archive).not.toHaveBeenCalled()
  })

  it("opens the Training tab when the server says training still blocks archive", async () => {
    harness.checkArchive.mockResolvedValue({
      ok: false,
      code: "ACTIVE_ASSIGNMENTS",
      message: "End training before archiving this member.",
    })
    await openProfile()
    await press("Review archive")
    expect(renderMembers()).toContain("End training before archiving this member")
    await press("Open Training")

    expect(renderMembers()).toMatch(/<button(?=[^>]*id="member-player-closeout-tab-training")(?=[^>]*aria-selected="true")/u)
    expect(harness.archive).not.toHaveBeenCalled()
  })

  it("opens the member's Fees tab to stop a retained plan and links to the outstanding balance", async () => {
    harness.fee = {
      activeAgreementId: "fee-plan",
      activeAgreementRevision: 0,
      concession: null,
      feeChangeStartsOn: "2026-12-01",
      monthlyFeePaise: 350_000,
      nextMonthFeePaise: null,
      nextMonthNoFee: "no-schedule",
      thisMonth: null,
      waitingFeeChange: null,
    }
    harness.checkArchive.mockResolvedValue({
      ok: false,
      code: "FINANCIAL_CLOSEOUT_REQUIRED",
      hasOpenFeePlan: true,
      hasOutstandingBalance: true,
      outstandingPaise: 350_000,
    })
    await openProfile()
    await press("Review archive")
    const html = renderMembers()
    expect(html).toContain("Stop fees")
    expect(html).toContain("₹3,500")
    expect(html).toContain('href="/coach/financials/players/player-closeout?from=member-archive"')
    await press("Open member Fees")

    expect(renderMembers()).toMatch(/<button(?=[^>]*id="member-player-closeout-tab-fees")(?=[^>]*aria-selected="true")/u)
    expect(harness.controls.some(({ children }) => childText(children).trim() === "Stop fees")).toBe(true)
    expect(harness.archive).not.toHaveBeenCalled()
  })

  it("asks for confirmation before archive and displays a new blocker found during the write", async () => {
    harness.checkArchive.mockResolvedValue({ ok: true })
    harness.archive.mockResolvedValue(unissued)
    await openProfile()
    await press("Review archive")
    expect(renderMembers()).toContain("No blockers found. You can archive this member")
    expect(harness.confirm).not.toHaveBeenCalled()

    harness.confirm.mockReturnValueOnce(false)
    await press("Archive member")
    expect(harness.archive).not.toHaveBeenCalled()

    await press("Archive member")
    expect(harness.archive).toHaveBeenCalledExactlyOnceWith({
      memberId: "player-closeout",
      expectedRevision: 3,
    })
    expect(renderMembers()).toContain("Review October 2026 fees")
    expect(harness.controls.some(({ children }) => childText(children).trim() === "Archive member")).toBe(false)
  })

  it("requires a fresh review when the member revision changes after a clear review", async () => {
    harness.checkArchive.mockResolvedValue({ ok: true })
    await openProfile()
    await press("Review archive")
    expect(renderMembers()).toContain("No blockers found")

    harness.revision = 4
    expect(renderMembers()).not.toContain("No blockers found")
    expect(harness.controls.some(({ children }) => childText(children).trim() === "Archive member")).toBe(false)
    await press("Review archive")

    expect(harness.checkArchive).toHaveBeenLastCalledWith({ memberId: "player-closeout", expectedRevision: 4 })
    expect(harness.archive).not.toHaveBeenCalled()
  })
})
