"use client"

import { usePathname, useSearchParams } from "next/navigation"
import { useEffect, useMemo, useRef, useState } from "react"

import { useMemberDirectoryPortal } from "@/components/coach/coach-portal-provider"
import {
  draftFromPlayer,
  validateDraft,
  type DraftErrors,
  type MemberDraft,
} from "@/components/coach/members/directory/member-draft"
import { useMemberTraining } from "@/components/coach/members/directory/member-training-context"
import type {
  MemberEditor,
  MemberFeedback,
} from "@/components/coach/members/directory/shared"
import { buildMemberDirectoryIndex } from "@/components/coach/members/member-directory-index"
import {
  memberDirectoryCriteriaKey,
  memberDirectoryHref,
  memberDirectorySearch,
  parseMemberDirectoryCriteria,
  type MemberDirectoryCriteria,
} from "@/components/coach/members/member-directory-query"
import {
  initialMemberPage,
  MEMBERS_PER_PAGE,
  memberPageAfterCriteriaChange,
  memberPageAfterEditingEnds,
  memberPageCount,
  shownMemberPage,
} from "@/components/coach/members/member-window"
import type { ActionFeedback } from "@/components/inline-notice"
import { useUnsavedWorkGuard } from "@/components/unsaved-work-guard"
import { describeSaveFailure } from "@/lib/client/network-failure"
import { useWorkflowMachine } from "@/lib/client/use-workflow-machine"
import type {
  AcademyStaffMember,
  ArchiveMemberResult,
  MemberField,
  PlayerMemberRecord,
} from "@/lib/coach/types"
import { formatDateKey, formatInr } from "@/lib/format"
import { termFinishedToMove } from "@/lib/sessions/term"
import { createMemberDirectoryFocusMachine } from "@/lib/state-machines/workflows"
import {
  academyPlanIsValid,
  academyPlansFor,
  type AcademyPlan,
} from "@/lib/training/academy-plans"
import type { MemberScheduledChange } from "@/lib/training/member-summaries"
import { onboardingFinished } from "@/lib/coach/onboarding"

const memberDirectoryFocusMachine = createMemberDirectoryFocusMachine<MemberDraft, DraftErrors>()

/**
 * How to end the fee plan Archive refused over, naming the action the record
 * actually offers (member-training-actions.tsx): Stop fees only for a player
 * with no place and nothing booked; End training while they still have a
 * place; a booked change has to be dealt with first.
 */
export function feePlanEndRoute(
  scheduled: Pick<MemberScheduledChange, "effectiveOn" | "kind" | "stopFees"> | null,
  hasPlace: boolean,
) {
  if (scheduled?.kind === "end" && scheduled.stopFees) {
    return `wait for the End training booked for ${formatDateKey(scheduled.effectiveOn, { day: "numeric", month: "short", weekday: undefined, year: "numeric" })}, which ends the player’s Fee plan`
  }
  if (scheduled) return "cancel the booked change on the Training tab, then end the player’s Fee plan with Stop fees on the Fees tab"
  if (hasPlace) return "end the player’s Fee plan with End training on the Training tab (Stop fees after this month)"
  return "end the player’s Fee plan with Stop fees on the Fees tab"
}

export function financialCloseoutMessage(
  result: Extract<ArchiveMemberResult, { code: "FINANCIAL_CLOSEOUT_REQUIRED" }>,
  route = feePlanEndRoute(null, false),
) {
  if (result.hasOpenFeePlan && result.hasOutstandingBalance) {
    return `Resolve ${formatInr(result.outstandingPaise)} outstanding before archiving, and ${route}`
  }
  if (result.hasOpenFeePlan) {
    return `Before archiving, ${route}`
  }
  return `Resolve ${formatInr(result.outstandingPaise)} outstanding before archiving`
}

/**
 * Every piece of Member Directory state lives here rather than in the rows that
 * read it, and that is a deliberate departure from the ledger and onboarding
 * splits this directory otherwise copies. There the extracted children each own
 * their own draft, so the root became pure composition. Here one register-wide
 * machine drives the rows: `openMember` closes an open editor, `handleArchive`
 * collapses the row it archived and writes the directory notice, `endEditing`
 * reaches back into the page state, and one `memberFeedback` is shared
 * between the save and archive controls. Pushing any of it into a row would
 * either duplicate it per row or reintroduce it as callbacks pointing the other
 * way, so the state stays in one named machine and the rows stay presentational.
 *
 * The hook is called first and unconditionally, so the hook order React sees is
 * the order the component itself used: usePathname, useSearchParams, the two
 * portal contexts, the training summaries' context, two useMemos, twelve useStates, six useRefs, the filter
 * useMemo, useUnsavedWorkGuard, then five useEffects. All 449 statement lines
 * moved here byte for byte, indentation included, which is why that order is
 * checkable rather than asserted.
 */
export function useMemberDirectory(staff: AcademyStaffMember[] = []) {
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const {
    archiveMember,
    players,
    saveMember: persistMember,
    sessionAssignments,
    sessionSeries,
  } = useMemberDirectoryPortal()
  // The academy's today, read on the server with the training summaries, so a
  // schedule whose term has finished is labelled by the same clock that set
  // each player's status.
  const memberTraining = useMemberTraining()
  const today = memberTraining?.today ?? null
  const memberIndex = useMemo(
    () => buildMemberDirectoryIndex(players, sessionAssignments, sessionSeries, today),
    [players, sessionAssignments, sessionSeries, today],
  )
  const { earliestByPlayer, playerById, sessionTimesByPlayer } = memberIndex
  const urlCriteria = useMemo(
    () => parseMemberDirectoryCriteria(searchParams),
    [searchParams],
  )
  const query = urlCriteria.query
  const { batch, level, role, status } = urlCriteria
  const requestedMemberId = searchParams.get("player")
  const deepLinkedMemberId = requestedMemberId && playerById.has(requestedMemberId)
    ? requestedMemberId
    : null
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [memberPage, setMemberPage] = useState(() => initialMemberPage(Number(searchParams.get("page"))))
  const [focus, sendFocus] = useWorkflowMachine(
    memberDirectoryFocusMachine,
    () => (deepLinkedMemberId ? { kind: "expanded" as const, memberId: deepLinkedMemberId } : { kind: "idle" as const }),
  )
  const [revealedContacts, setRevealedContacts] = useState<Set<string>>(() => new Set())
  const [directoryFeedback, setDirectoryFeedback] = useState<ActionFeedback | null>(null)
  const [memberFeedback, setMemberFeedback] = useState<MemberFeedback | null>(null)
  const expandedMemberId = focus.kind === "idle" ? null : focus.memberId
  const editingMemberId = focus.kind === "editing" || focus.kind === "saving" ? focus.memberId : null
  const draft = focus.kind === "editing" || focus.kind === "saving" ? focus.draft : null
  const errors = focus.kind === "editing" || focus.kind === "saving" ? focus.errors : {}
  const isSaving = focus.kind === "saving"
  const archivingMemberId = focus.kind === "archiving" ? focus.memberId : null
  const memberFormRef = useRef<HTMLFormElement>(null)
  const directorySummaryRef = useRef<HTMLHeadingElement>(null)
  const editButtonRefs = useRef(new Map<string, HTMLButtonElement>())
  const contactLinkRefs = useRef(new Map<string, HTMLAnchorElement>())
  const criteriaKey = memberDirectoryCriteriaKey(urlCriteria)
  const previousCriteriaKeyRef = useRef(criteriaKey)
  const focusedDeepLinkRef = useRef(false)

  const filteredPlayers = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase()

    return [...players]
      .filter((player) => {
        const matchesSearch = !normalizedQuery
          || player.member.fullName.toLocaleLowerCase().includes(normalizedQuery)
          || player.member.academyId.toLocaleLowerCase().includes(normalizedQuery)
          || player.member.primaryContact.name.toLocaleLowerCase().includes(normalizedQuery)
        const matchesLevel = level === "All levels"
          || player.training.level === level
        // "finished" is the dashboard's link to the players to move, so it
        // lists exactly the ones its count does: a term-finished player with
        // a move or an end already booked has been dealt with
        // (termFinishedToMove in lib/sessions/term.ts).
        const matchesStatus = status === "all" || (status === "finished"
          ? termFinishedToMove(
            player.training.status,
            Boolean(memberTraining?.summaries[player.member.id]?.scheduled),
            !onboardingFinished(player.member),
          )
          : player.training.status === status)
        const matchesBatch = batch === "All batches" || player.training.batch === batch
        // The role filter is the only one that can empty this list wholesale.
        // It is applied here rather than at the render so the count in the
        // heading, the pages and "no results" all agree.
        const matchesRole = role !== "staff"

        return player.member.id === editingMemberId
          || player.member.id === expandedMemberId
          || (matchesSearch && matchesLevel && matchesBatch && matchesStatus && matchesRole)
      })
      .sort((a, b) => a.member.fullName.localeCompare(b.member.fullName))
  }, [batch, editingMemberId, expandedMemberId, level, memberTraining, players, query, role, status])

  /*
   * Coaches have no level, batch or training status. Under Everyone they are
   * listed only while none of those filters is set: a coach marked "Active"
   * under Paused or Term finished read as a mistake. Coaching staff lists them
   * whatever level, batch or status was chosen, as that role disables those three filters.
   */
  const trainingFilterSet = level !== "All levels" || batch !== "All batches" || status !== "all"
  const filteredStaff = useMemo(() => {
    if (role === "players") return []
    const normalizedQuery = query.trim().toLocaleLowerCase()

    return [...staff]
      .filter((member) => member.id === expandedMemberId || (
        (role === "staff" || !trainingFilterSet)
        && (!normalizedQuery
          || member.fullName.toLocaleLowerCase().includes(normalizedQuery)
          || member.academyId.toLocaleLowerCase().includes(normalizedQuery))
      ))
      .sort((a, b) => a.fullName.localeCompare(b.fullName))
  }, [expandedMemberId, query, role, staff, trainingFilterSet])

  /*
   * One set of pages over both halves, not one each. Staff come after the
   * players, so a page counts straight through the boundary: five members is
   * five cards whether they are five players, or two players and three coaches.
   */
  const directoryCount = filteredPlayers.length + filteredStaff.length
  const editingMemberIndex = editingMemberId
    ? filteredPlayers.findIndex((player) => player.member.id === editingMemberId)
    : -1
  const expandedPlayerIndex = expandedMemberId
    ? filteredPlayers.findIndex((player) => player.member.id === expandedMemberId)
    : -1
  const expandedStaffIndex = expandedMemberId
    ? filteredStaff.findIndex((member) => member.id === expandedMemberId)
    : -1
  const expandedMemberIndex = expandedStaffIndex >= 0
    ? filteredPlayers.length + expandedStaffIndex
    : expandedPlayerIndex
  const page = shownMemberPage(
    directoryCount,
    memberPage,
    Math.max(editingMemberIndex, expandedMemberIndex),
  )
  const pageCount = memberPageCount(directoryCount)
  const pageStart = (page - 1) * MEMBERS_PER_PAGE
  const pageEnd = pageStart + MEMBERS_PER_PAGE
  const visiblePlayers = filteredPlayers.slice(pageStart, pageEnd)
  const visibleStaff = filteredStaff.slice(
    Math.max(0, pageStart - filteredPlayers.length),
    Math.max(0, pageEnd - filteredPlayers.length),
  )

  const editingPlayer = editingMemberId
    ? playerById.get(editingMemberId) ?? null
    : null
  const isDirty = Boolean(editingPlayer && draft
    && JSON.stringify(draft) !== JSON.stringify(draftFromPlayer(editingPlayer)))
  const { confirmNavigation } = useUnsavedWorkGuard({
    isDirty,
    message: "Discard the unsaved changes to this member?",
    scope: "coach-member-editor",
  })
  // Level, batch and status do nothing for staff, so staff-only counts the role alone.
  const activeFilterCount = Number(role !== "everyone") + (role === "staff" ? 0
    : Number(level !== "All levels") + Number(status !== "all") + Number(batch !== "All batches"))
  const hasDirectoryCriteria = Boolean(query.trim()) || activeFilterCount > 0

  useEffect(() => {
    const canonicalSearch = memberDirectorySearch(searchParams.toString(), urlCriteria)
    if (canonicalSearch === searchParams.toString()) return

    window.history.replaceState(
      null,
      "",
      memberDirectoryHref(pathname, canonicalSearch),
    )
  }, [pathname, searchParams, urlCriteria])

  useEffect(() => {
    if (!requestedMemberId || deepLinkedMemberId) return
    const parameters = new URLSearchParams(window.location.search)
    parameters.delete("player")
    window.history.replaceState(null, "", memberDirectoryHref(pathname, parameters.toString()))
  }, [deepLinkedMemberId, pathname, requestedMemberId])

  useEffect(() => {
    if (!deepLinkedMemberId
      || expandedMemberId !== deepLinkedMemberId
      || focusedDeepLinkRef.current) return
    const frame = window.requestAnimationFrame(() => {
      const heading = document.getElementById(`member-details-title-${deepLinkedMemberId}`)
      if (!heading) return
      focusedDeepLinkRef.current = true
      heading.focus({ preventScroll: true })
      heading.scrollIntoView({ block: "center", behavior: "auto" })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [deepLinkedMemberId, expandedMemberId])

  useEffect(() => {
    if (criteriaKey === previousCriteriaKeyRef.current) return
    previousCriteriaKeyRef.current = criteriaKey
    setMemberPage((current) => memberPageAfterCriteriaChange(
      current,
      Boolean(editingMemberId),
      Number(searchParams.get("page")),
    ))
  }, [criteriaKey, editingMemberId, searchParams])

  // Back and Forward bring the page number with them: the page follows the
  // link whenever the link's page changes (set during render, not an effect).
  const linkedPage = searchParams.get("page")
  const [seenLinkedPage, setSeenLinkedPage] = useState(linkedPage)
  if (linkedPage !== seenLinkedPage) {
    setSeenLinkedPage(linkedPage)
    const requested = initialMemberPage(Number(linkedPage))
    setMemberPage((current) => (current.page === requested.page ? current : requested))
  }

  useEffect(() => {
    if (!editingMemberId) return

    const frame = window.requestAnimationFrame(() => {
      memberFormRef.current
        ?.querySelector<HTMLInputElement>("input:not([type='hidden'])")
        ?.focus()
    })

    return () => window.cancelAnimationFrame(frame)
  }, [editingMemberId])

  function focusAfterRender(target: () => HTMLElement | null | undefined) {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => target()?.focus())
    })
  }

  function restoreEditFocus(memberId: string) {
    focusAfterRender(() => editButtonRefs.current.get(memberId))
  }

  function setEditButtonRef(memberId: string, node: HTMLButtonElement | null) {
    if (node) editButtonRefs.current.set(memberId, node)
    else editButtonRefs.current.delete(memberId)
  }

  function setContactLinkRef(memberId: string, node: HTMLAnchorElement | null) {
    if (node) contactLinkRefs.current.set(memberId, node)
    else contactLinkRefs.current.delete(memberId)
  }

  function updateDraftField<Key extends keyof MemberDraft>(
    field: Key,
    value: MemberDraft[Key],
  ) {
    if (focus.kind !== "editing") return
    sendFocus({
      type: "UPDATE_DRAFT",
      draft: { ...focus.draft, [field]: value },
      errors: { ...focus.errors, [field]: undefined },
    })
  }

  function updateDirectoryCriteria(
    criteria: MemberDirectoryCriteria,
    historyMode: "push" | "replace",
  ) {
    // A new search or filter starts again at the first page.
    const current = new URLSearchParams(searchParams.toString())
    current.delete("page")
    const nextSearch = memberDirectorySearch(current, criteria)
    const href = memberDirectoryHref(pathname, nextSearch)
    if (historyMode === "push" && !editingMemberId) {
      window.history.pushState(null, "", href)
    } else {
      window.history.replaceState(null, "", href)
    }
  }

  /** Another page closes the open record first, asking about unsaved work. */
  function goToPage(nextPage: number) {
    if (expandedMemberId) {
      if (!canDiscardChanges()) return
      sendFocus({ type: "COLLAPSE" })
      setMemberPage(memberPageAfterEditingEnds)
      setRevealedContacts(new Set())
    }
    setMemberPage(initialMemberPage(nextPage))
    const parameters = new URLSearchParams(window.location.search)
    parameters.delete("player")
    if (nextPage > 1) parameters.set("page", String(nextPage))
    else parameters.delete("page")
    window.history.replaceState(null, "", memberDirectoryHref(pathname, parameters.toString()))
    focusAfterRender(() => directorySummaryRef.current)
  }

  // Asks about any unfinished work on the record: the edit form or a training or fee form.
  function canDiscardChanges() {
    return confirmNavigation()
  }

  function openMember(memberId: string) {
    if (memberId === expandedMemberId) {
      if (!canDiscardChanges()) return
      sendFocus({ type: "COLLAPSE" })
      setRevealedContacts(new Set())
      // Stay on the page the record was open on (a deep link or a filter
      // change may have brought the list there), with its card still in view.
      setMemberPage(initialMemberPage(page))
      const parameters = new URLSearchParams(window.location.search)
      parameters.delete("player")
      if (page > 1) parameters.set("page", String(page))
      else parameters.delete("page")
      window.history.replaceState(null, "", memberDirectoryHref(pathname, parameters.toString()))
      return
    }

    if (!canDiscardChanges()) return
    sendFocus({ type: "EXPAND", memberId })
    setMemberPage(memberPageAfterEditingEnds)
    setMemberFeedback(null)
    setRevealedContacts(new Set())
    const parameters = new URLSearchParams(window.location.search)
    parameters.set("player", memberId)
    window.history.replaceState(null, "", memberDirectoryHref(pathname, parameters.toString()))
  }

  function beginEditing(player: PlayerMemberRecord) {
    if (!canDiscardChanges()) return
    sendFocus({
      type: "START_EDIT",
      memberId: player.member.id,
      revision: player.training.recordRevision,
      draft: draftFromPlayer(player),
      emptyErrors: {},
    })
    setMemberFeedback(null)
  }

  function cancelEditing() {
    if (!canDiscardChanges()) return
    const memberId = editingMemberId
    sendFocus({ type: "CANCEL_EDIT" })
    setMemberPage(memberPageAfterEditingEnds)
    setMemberFeedback(null)
    if (memberId) restoreEditFocus(memberId)
  }

  async function saveMember(player: PlayerMemberRecord) {
    if (focus.kind !== "editing" || focus.memberId !== player.member.id) return
    const activeDraft = focus.draft
    const activeRevision = focus.revision
    const nextErrors = validateDraft(activeDraft)
    sendFocus({ type: "SET_ERRORS", errors: nextErrors })
    if (Object.keys(nextErrors).length) {
      window.requestAnimationFrame(() => {
        memberFormRef.current
          ?.querySelector<HTMLElement>("[aria-invalid='true']")
          ?.focus()
      })
      return
    }

    sendFocus({ type: "START_SAVE" })
    setMemberFeedback(null)
    try {
      const result = await persistMember({
        memberId: player.member.id,
        expectedRevision: activeRevision,
        profile: {
          fullName: activeDraft.fullName,
          primaryContact: {
            name: activeDraft.contactName.trim(),
            relationship: activeDraft.contactName.trim() ? activeDraft.relationship : "",
            phone: activeDraft.phone.trim(),
          },
        },
        training: {
          batch: activeDraft.batch,
          academyPlan: activeDraft.academyPlan,
          level: activeDraft.level,
        },
      })
      if (!result.ok) {
        const fieldMap: Partial<Record<MemberField, keyof MemberDraft>> = {
          fullName: "fullName",
          "primaryContact.name": "contactName",
          "primaryContact.relationship": "relationship",
          "primaryContact.phone": "phone",
          level: "level",
          batch: "batch",
          academyPlan: "academyPlan",
        }
        const serverErrors = Object.entries(result.fieldErrors ?? {}).reduce<DraftErrors>(
          (next, [field, message]) => {
            const draftField = fieldMap[field as MemberField]
            if (draftField && message) next[draftField] = message
            return next
          },
          {},
        )
        sendFocus({ type: "SAVE_FAILED", errors: serverErrors })
        setMemberFeedback({
          memberId: player.member.id,
          message: result.message,
          tone: "error",
        })
        if (Object.keys(serverErrors).length) {
          focusAfterRender(() => (
            memberFormRef.current?.querySelector<HTMLElement>("[aria-invalid='true']")
          ))
        }
        return
      }
      sendFocus({ type: "SAVE_SUCCEEDED" })
      setMemberPage(memberPageAfterEditingEnds)
      setMemberFeedback({
        memberId: player.member.id,
        message: "Member details saved",
        tone: "success",
      })
      restoreEditFocus(player.member.id)
    } catch (error) {
      sendFocus({ type: "SAVE_FAILED" })
      const failure = describeSaveFailure({
        error,
        retained: "Your edits are still on screen",
        subject: "The member update",
      })
      setMemberFeedback({
        action: failure.signIn,
        memberId: player.member.id,
        message: failure.message,
        offerRetry: failure.offerRetry,
        retryAction: "save",
        tone: "error",
      })
    }
  }

  async function handleArchive(player: PlayerMemberRecord) {
    if (focus.kind === "archiving" || focus.kind === "saving") return
    const confirmed = window.confirm(
      `Archive ${player.member.fullName}? Their portal access will be revoked, while attendance and reports remain preserved.`,
    )
    if (!confirmed) return

    sendFocus({ type: "START_ARCHIVE", memberId: player.member.id })
    setMemberFeedback(null)
    try {
      const result = await archiveMember({
        memberId: player.member.id,
        expectedRevision: player.training.recordRevision,
      })
      if (!result.ok) {
        sendFocus({ type: "ARCHIVE_FAILED" })
        if (result.code === "FINANCIAL_CLOSEOUT_REQUIRED") {
          setMemberFeedback({
            memberId: player.member.id,
            message: financialCloseoutMessage(result, feePlanEndRoute(
              memberTraining?.summaries[player.member.id]?.scheduled ?? null,
              sessionAssignments.some((assignment) => (
                assignment.playerId === player.member.id && assignment.effectiveTo === null
              )),
            )),
            recoveryHref: `/coach/financials/players/${encodeURIComponent(player.member.id)}`,
            tone: "error",
          })
          return
        }
        setMemberFeedback({
          memberId: player.member.id,
          message: result.message,
          tone: "error",
        })
        return
      }
      sendFocus({ type: "ARCHIVE_SUCCEEDED" })
      setMemberPage(memberPageAfterEditingEnds)
      setRevealedContacts(new Set())
      setDirectoryFeedback({
        message: `${player.member.fullName} archived and portal access revoked`,
        tone: "success",
      })
      focusAfterRender(() => directorySummaryRef.current)
    } catch (error) {
      sendFocus({ type: "ARCHIVE_FAILED" })
      const failure = describeSaveFailure({
        error,
        retained: "The member is still active",
        unconfirmed: "Check the connection, then reload the page to see whether the member was archived",
        subject: "The member archive",
      })
      setMemberFeedback({
        action: failure.signIn,
        memberId: player.member.id,
        message: failure.message,
        offerRetry: failure.offerRetry,
        retryAction: "archive",
        tone: "error",
      })
    }
  }

  // The staff list is server data, so the archived coach's row leaves when the
  // page refreshes; this closes it and says what happened in the meantime.
  function noteStaffArchived(staffMember: AcademyStaffMember) {
    sendFocus({ type: "COLLAPSE" })
    setDirectoryFeedback({
      message: `${staffMember.fullName} archived and their sign-in switched off`,
      tone: "success",
    })
    focusAfterRender(() => directorySummaryRef.current)
  }

  function planForClassification(
    nextLevel: MemberDraft["level"],
    nextBatch: MemberDraft["batch"],
    currentPlan: AcademyPlan | null,
  ) {
    if (nextLevel === "Assessment pending" || nextBatch === "Assessment pending") return null
    if (academyPlanIsValid(currentPlan, nextLevel, nextBatch)) return currentPlan
    return academyPlansFor(nextLevel, nextBatch)[0] ?? null
  }

  function selectLevel(nextLevel: MemberDraft["level"]) {
    if (focus.kind !== "editing") return
    sendFocus({
      type: "UPDATE_DRAFT",
      draft: {
        ...focus.draft,
        level: nextLevel,
        academyPlan: planForClassification(nextLevel, focus.draft.batch, focus.draft.academyPlan),
      },
      errors: { ...focus.errors, level: undefined, academyPlan: undefined },
    })
  }

  function selectBatch(nextBatch: MemberDraft["batch"]) {
    if (focus.kind !== "editing") return
    sendFocus({
      type: "UPDATE_DRAFT",
      draft: {
        ...focus.draft,
        batch: nextBatch,
        academyPlan: planForClassification(focus.draft.level, nextBatch, focus.draft.academyPlan),
      },
      errors: { ...focus.errors, batch: undefined, academyPlan: undefined },
    })
  }

  function revealContact(memberId: string) {
    setRevealedContacts((current) => new Set(current).add(memberId))
    focusAfterRender(() => contactLinkRefs.current.get(memberId))
  }

  function resetFilters() {
    updateDirectoryCriteria({
      query: "",
      level: "All levels",
      batch: "All batches",
      role: "everyone",
      status: "all",
    }, "push")
    setFiltersOpen(false)
  }

  const editor: MemberEditor = {
    errors,
    formRef: memberFormRef,
    isDirty,
    isSaving,
    onCancel: cancelEditing,
    onSave: saveMember,
    onSelectBatch: selectBatch,
    onSelectLevel: selectLevel,
    onUpdateField: updateDraftField,
  }

  return {
    activeFilterCount,
    archivingMemberId,
    directoryCount,
    filteredStaff,
    role,
    visibleStaff,
    beginEditing,
    directoryFeedback,
    directorySummaryRef,
    draft,
    earliestByPlayer,
    editingMemberId,
    editor,
    expandedMemberId,
    filteredPlayers,
    filtersOpen,
    handleArchive,
    hasDirectoryCriteria,
    memberFeedback,
    noteStaffArchived,
    openMember,
    players,
    resetFilters,
    revealContact,
    goToPage,
    page,
    pageCount,
    revealedContacts,
    sessionTimesByPlayer,
    setContactLinkRef,
    setEditButtonRef,
    setFiltersOpen,
    updateDirectoryCriteria,
    urlCriteria,
    visiblePlayers,
  }
}
