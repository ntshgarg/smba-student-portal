import { describe, expect, it } from "vitest"

import { memberArchiveFeedback } from "@/components/coach/members/directory/shared"

describe("the next step for closing out member fees", () => {
  it("keeps the coach on the member record when only the fee plan needs closing", () => {
    const feedback = memberArchiveFeedback("member", {
      ok: false,
      code: "FINANCIAL_CLOSEOUT_REQUIRED",
      hasOpenFeePlan: true,
      hasOutstandingBalance: false,
      outstandingPaise: 0,
    })

    expect(feedback.archiveNextTab).toBe("fees")
    expect(feedback.message).toContain("Stop fees")
    expect(feedback.action).toBeUndefined()
  })

  it("opens the fee record without offering Stop fees once the plan is closed", () => {
    const feedback = memberArchiveFeedback("member/1", {
      ok: false,
      code: "FINANCIAL_CLOSEOUT_REQUIRED",
      hasOpenFeePlan: false,
      hasOutstandingBalance: true,
      outstandingPaise: 150000,
    })

    expect(feedback.message).toContain("₹1,500 outstanding")
    expect(feedback.archiveNextTab).toBeUndefined()
    expect(feedback.action).toEqual({
      label: "Open Fee Record",
      href: "/coach/financials/players/member%2F1?from=member-archive",
    })
  })
})
