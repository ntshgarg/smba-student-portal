import type {
  DraftErrors,
  MemberDraft,
} from "@/components/coach/members/directory/member-draft"
import type { ActionFeedback } from "@/components/inline-notice"
import type { ArchiveMemberBlocker, PlayerMemberRecord } from "@/lib/coach/types"
import { formatDateKey, formatInr } from "@/lib/format"

/**
 * Saving edits and archiving share one notice, so `retryAction` names which of
 * the two controls should offer the retry: cancelling an edit leaves the notice
 * in place while swapping which control is on screen.
 */
export type MemberFeedback = ActionFeedback & {
  memberId: string
  offerRetry?: boolean
  archiveReadyRevision?: number
  archiveNextTab?: "training" | "fees"
  retryAction?: "save"
}

export function memberArchiveFeedback(memberId: string, blocker: ArchiveMemberBlocker): MemberFeedback {
  if (blocker.code === "FINANCIAL_CLOSEOUT_REQUIRED") {
    const steps = [
      blocker.hasOpenFeePlan ? "Use Stop fees on the member’s Fees tab to close the fee plan." : null,
      blocker.hasOutstandingBalance ? `Resolve ${formatInr(blocker.outstandingPaise)} outstanding in the Fee Record.` : null,
      "Then review archive again.",
    ]
    return {
      memberId,
      message: steps.filter(Boolean).join(" "),
      tone: "error",
      ...(blocker.hasOpenFeePlan ? { archiveNextTab: "fees" as const } : {}),
      ...(blocker.hasOutstandingBalance ? {
        action: {
          href: `/coach/financials/players/${encodeURIComponent(memberId)}?from=member-archive`,
          label: "Open Fee Record",
        },
      } : {}),
    }
  }
  if (blocker.code === "FEES_NOT_ISSUED") {
    const search = new URLSearchParams({
      view: "fees",
      mode: "monthly",
      period: blocker.month.period,
      status: "not_prepared",
      archiveMember: memberId,
    })
    return {
      memberId,
      message: blocker.message,
      tone: "error",
      action: {
        href: `/coach/financials/records?${search}`,
        label: `Review ${blocker.month.label} fees`,
      },
    }
  }
  return {
    memberId,
    message: blocker.message,
    tone: "error",
    ...(blocker.code === "ACTIVE_ASSIGNMENTS" ? { archiveNextTab: "training" as const } : {}),
  }
}

/**
 * The nine edit controls only ever travel together, and every one of them is
 * meaningless for a row that is not the one being edited — `MemberDetailRow`
 * forwards the bundle without reading it. Naming them once is what keeps that
 * row at thirteen props instead of twenty-one. `draft` is not a member of it:
 * it is the one value the detail row has to narrow to non-null before it can
 * render the form at all, so it stays a prop of its own.
 */
export type MemberEditor = {
  errors: DraftErrors
  formRef: React.RefObject<HTMLFormElement | null>
  isDirty: boolean
  isSaving: boolean
  onCancel: () => void
  onSave: (player: PlayerMemberRecord) => void
  onSelectBatch: (batch: MemberDraft["batch"]) => void
  onSelectLevel: (level: MemberDraft["level"]) => void
  onUpdateField: <Key extends keyof MemberDraft>(
    field: Key,
    value: MemberDraft[Key],
  ) => void
}

export function formatJoinedDate(value: string) {
  return formatDateKey(value, {
    day: "numeric",
    month: "short",
    year: "numeric",
    weekday: undefined,
  })
}

/** A name split for the record's band: the first word upright, the rest in italic. */
export function nameParts(fullName: string) {
  const [first = "", ...rest] = fullName.trim().split(/\s+/u)
  return { first, rest: rest.join(" ") }
}

/** Up to two initials for a row's badge. */
export function initials(fullName: string) {
  return fullName.trim().split(/\s+/u).slice(0, 2).map((word) => word[0] ?? "").join("").toLocaleUpperCase()
}
