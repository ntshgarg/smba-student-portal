"use client"

import { Archive } from "lucide-react"

export function MemberAccessActions({
  archiveReady,
  nextTab,
  onArchive,
  onOpenTab,
  onReview,
  pending,
}: {
  archiveReady: boolean
  nextTab?: "training" | "fees"
  onArchive: () => void
  onOpenTab: (tab: "training" | "fees") => void
  onReview: () => void
  pending: "review" | "archive" | null
}) {
  return (
    <div className="coach-member-access-actions">
      <div>
        <span>Member access</span>
        <p>Archiving revokes portal access and preserves academy history.</p>
      </div>
      {nextTab ? (
        <button type="button" onClick={() => onOpenTab(nextTab)}>
          {nextTab === "training" ? "Open Training" : "Open member Fees"}
        </button>
      ) : null}
      <button
        type="button"
        data-archive-confirm={archiveReady || pending === "archive" ? "" : undefined}
        aria-disabled={pending !== null}
        onClick={() => {
          if (pending) return
          if (archiveReady) onArchive()
          else onReview()
        }}
      >
        <Archive aria-hidden="true" /> {pending === "review"
          ? "Reviewing…"
          : pending === "archive"
            ? "Archiving…"
            : archiveReady ? "Archive member" : "Review archive"}
      </button>
    </div>
  )
}
