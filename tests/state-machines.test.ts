import { describe, expect, it } from "vitest"

import {
  ALL_DOMAIN_LIFECYCLE_MACHINES,
  InvalidStateTransitionError,
  STATE_MACHINE_REGISTRY,
  assessmentLifecycleMachine,
  attendanceAdjustmentMachine,
  authenticatorResetMachine,
  broadcastLifecycleMachine,
  chargeLifecycleMachine,
  concessionLifecycleMachine,
  createAnnouncementComposerMachine,
  createAssessmentFormMachine,
  createAsyncLoadMachine,
  createCorrectionsPanelMachine,
  createMemberDirectoryFocusMachine,
  createOnboardingFeePlanMachine,
  createTwoPhaseCommitMachine,
  credentialAccessMachine,
  deriveActivationClaimState,
  deriveAttendanceAdjustmentState,
  deriveBroadcastLifecycle,
  deriveEmailChallengeState,
  deriveOnboardingPlaceStanding,
  deriveSetupClaimState,
  emailChallengeMachine,
  feeAgreementMachine,
  isTrainingChangeNoticeActive,
  onboardingPipelineMachine,
  paymentLifecycleMachine,
  playerTrainingStandingMachine,
  refundLifecycleMachine,
  registrationApprovalMachine,
  sessionOccurrenceMachine,
  setupClaimMachine,
  trainingChangeMachine,
  unsavedWorkBoundaryMachine,
} from "@/lib/state-machines"

describe("state-machine registry graph invariants", () => {
  it("registers unique, well-formed domain lifecycle machines with reachable states and sink terminals", () => {
    const ids = new Set<string>()

    for (const machine of ALL_DOMAIN_LIFECYCLE_MACHINES) {
      expect(ids.has(machine.id)).toBe(false)
      ids.add(machine.id)

      const graph = machine.describeGraph()
      const stateSet = new Set(graph.states)

      expect(graph.states.length).toBeGreaterThan(0)
      expect(stateSet.has(graph.initialState)).toBe(true)
      expect(graph.invariants.length).toBeGreaterThan(0)

      for (const terminal of graph.terminalStates) {
        expect(stateSet.has(terminal)).toBe(true)
        expect(machine.isTerminal(terminal)).toBe(true)
        expect(machine.allowedEvents(terminal)).toEqual([])
      }

      const adjacency = new Map<string, Set<string>>()
      for (const edge of graph.edges) {
        expect(stateSet.has(edge.from)).toBe(true)
        expect(stateSet.has(edge.to)).toBe(true)
        const targets = adjacency.get(edge.from) ?? new Set<string>()
        targets.add(edge.to)
        adjacency.set(edge.from, targets)
      }

      // BFS reachability from initialState
      const visited = new Set<string>([graph.initialState])
      const queue = [graph.initialState]
      while (queue.length > 0) {
        const current = queue.shift()!
        for (const next of adjacency.get(current) ?? []) {
          if (!visited.has(next)) {
            visited.add(next)
            queue.push(next)
          }
        }
      }
      expect([...visited].sort()).toEqual([...graph.states].sort())
    }
  })

  it("registers unique, self-documenting UI workflow machine descriptors", () => {
    const ids = new Set<string>()
    for (const descriptor of STATE_MACHINE_REGISTRY.uiWorkflows) {
      expect(ids.has(descriptor.id)).toBe(false)
      ids.add(descriptor.id)
      expect(descriptor.states.length).toBeGreaterThan(0)
      expect(descriptor.invariants.length).toBeGreaterThan(0)
    }
  })
})

describe("domain lifecycle machines & projections", () => {
  it("enforces registration approval transitions and throws structured errors on invalid transitions", () => {
    expect(registrationApprovalMachine.assertTransition("pending", "approve")).toBe("approved")
    expect(registrationApprovalMachine.assertTransition("pending", "reject")).toBe("rejected")
    expect(registrationApprovalMachine.assertTransition("rejected", "undo_rejection")).toBe("pending")

    expect(registrationApprovalMachine.canTransition("approved", "reject")).toBe(false)
    expect(registrationApprovalMachine.canTransition("pending", "undo_rejection")).toBe(false)

    try {
      registrationApprovalMachine.assertTransition("approved", "reject")
      expect.unreachable("Expected InvalidStateTransitionError")
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidStateTransitionError)
      const transitionError = error as InvalidStateTransitionError
      expect(transitionError.machineId).toBe("account.registration_approval")
      expect(transitionError.from).toBe("approved")
      expect(transitionError.event).toBe("reject")
      expect(transitionError.allowedEvents).toEqual([])
    }
  })

  it("derives activation claim states across all 7 branches", () => {
    const base = {
      accountExists: true,
      approvalStatus: "approved" as const,
      archived: false,
      claimExpired: false,
      credentialStatus: "pending" as const,
      hasPassword: false,
      onboardingCompleted: true,
      role: "player" as const,
    }

    expect(deriveActivationClaimState({ ...base, accountExists: false })).toBe("missing")
    expect(deriveActivationClaimState({ ...base, archived: true })).toBe("missing")
    expect(deriveActivationClaimState({ ...base, claimExpired: true })).toBe("expired")
    expect(deriveActivationClaimState({ ...base, approvalStatus: "rejected" })).toBe("rejected")
    expect(deriveActivationClaimState({ ...base, approvalStatus: "pending" })).toBe("pending")
    expect(deriveActivationClaimState({ ...base, onboardingCompleted: false })).toBe("onboarding")
    expect(deriveActivationClaimState(base)).toBe("approved")
    expect(
      deriveActivationClaimState({ ...base, credentialStatus: "active", hasPassword: true }),
    ).toBe("active")
    // Assistant coaches skip player onboarding
    expect(
      deriveActivationClaimState({ ...base, role: "coach", onboardingCompleted: false }),
    ).toBe("approved")
  })

  it("enforces assessment lifecycle rules (published cannot regress to draft or be discarded)", () => {
    expect(assessmentLifecycleMachine.assertTransition("new", "save_draft")).toBe("draft")
    expect(assessmentLifecycleMachine.assertTransition("new", "publish")).toBe("published")
    expect(assessmentLifecycleMachine.assertTransition("draft", "publish")).toBe("published")
    expect(assessmentLifecycleMachine.assertTransition("draft", "discard")).toBe("discarded")
    expect(assessmentLifecycleMachine.assertTransition("published", "publish")).toBe("published")

    expect(assessmentLifecycleMachine.canTransition("published", "save_draft")).toBe(false)
    expect(assessmentLifecycleMachine.canTransition("published", "discard")).toBe(false)
    expect(assessmentLifecycleMachine.canTransition("discarded", "publish")).toBe(false)
  })

  it("derives and guards attendance adjustment review/void lifecycles", () => {
    const now = new Date("2026-11-15T10:00:00Z")
    expect(deriveAttendanceAdjustmentState({ reviewRequiredAt: null, voidedAt: null })).toBe("published")
    expect(deriveAttendanceAdjustmentState({ reviewRequiredAt: now, voidedAt: null })).toBe("review_required")
    // Voided takes precedence even when historical reviewRequiredAt is preserved
    expect(deriveAttendanceAdjustmentState({ reviewRequiredAt: now, voidedAt: now })).toBe("voided")

    expect(attendanceAdjustmentMachine.assertTransition("published", "flag_for_review")).toBe("review_required")
    expect(attendanceAdjustmentMachine.assertTransition("review_required", "clear_review")).toBe("published")
    expect(attendanceAdjustmentMachine.assertTransition("review_required", "void")).toBe("voided")
    expect(attendanceAdjustmentMachine.canTransition("voided", "clear_review")).toBe(false)
    expect(attendanceAdjustmentMachine.canTransition("voided", "void")).toBe(false)
  })

  it("derives onboarding place standing and enforces onboarding pipeline transitions", () => {
    expect(
      deriveOnboardingPlaceStanding({
        effectiveTo: null,
        hasEffectiveRange: false,
        referenceDate: "2026-11-15",
        seriesEndsOn: null,
        seriesStatus: "active",
      }),
    ).toBe("unusable")
    expect(
      deriveOnboardingPlaceStanding({
        effectiveTo: null,
        hasEffectiveRange: true,
        referenceDate: "2026-11-15",
        seriesEndsOn: null,
        seriesStatus: "ended",
      }),
    ).toBe("ended")
    expect(
      deriveOnboardingPlaceStanding({
        effectiveTo: null,
        hasEffectiveRange: true,
        referenceDate: "2026-11-15",
        seriesEndsOn: "2026-11-10",
        seriesStatus: "active",
      }),
    ).toBe("finished")
    expect(
      deriveOnboardingPlaceStanding({
        effectiveTo: null,
        hasEffectiveRange: true,
        referenceDate: "2026-11-15",
        seriesEndsOn: "2026-12-31",
        seriesStatus: "active",
      }),
    ).toBe("running")

    expect(onboardingPipelineMachine.assertTransition("request", "approve_request")).toBe("assessment")
    expect(onboardingPipelineMachine.assertTransition("assessment", "save_assessment")).toBe("session")
    expect(onboardingPipelineMachine.assertTransition("session", "assign_session")).toBe("feePlan")
    expect(onboardingPipelineMachine.assertTransition("feePlan", "reset_session_assignment")).toBe("session")
    expect(onboardingPipelineMachine.assertTransition("feePlan", "complete_fee_plan")).toBe("completed")
    expect(onboardingPipelineMachine.canTransition("completed", "reset_session_assignment")).toBe(false)
  })

  it("enforces training change, auth challenge, broadcast, session, and financial lifecycles", () => {
    expect(trainingChangeMachine.assertTransition("scheduled", "apply")).toBe("applied")
    expect(trainingChangeMachine.assertTransition("scheduled", "retry_later")).toBe("scheduled")
    expect(trainingChangeMachine.canTransition("applied", "cancel")).toBe(false)
    expect(
      isTrainingChangeNoticeActive({ status: "failed", failureReason: "Oops", dismissedAt: null }),
    ).toBe(true)
    expect(
      isTrainingChangeNoticeActive({ status: "cancelled", failureReason: "Schedule ended", dismissedAt: null }),
    ).toBe(true)
    expect(
      isTrainingChangeNoticeActive({ status: "cancelled", failureReason: null, dismissedAt: null }),
    ).toBe(false)
    expect(
      isTrainingChangeNoticeActive({ status: "failed", failureReason: "Oops", dismissedAt: new Date() }),
    ).toBe(false)

    const now = new Date("2026-11-15T10:00:00Z")
    const future = new Date("2026-11-15T10:15:00Z")
    const past = new Date("2026-11-15T09:45:00Z")

    expect(
      deriveEmailChallengeState(
        { claimedAt: null, secondFactorVerifiedAt: null, consumedAt: null, expiresAt: future, failedAttempts: 0 },
        { maxAttempts: 5, now },
      ),
    ).toBe("issued")
    expect(
      deriveEmailChallengeState(
        { claimedAt: now, secondFactorVerifiedAt: now, consumedAt: null, expiresAt: future, failedAttempts: 1 },
        { maxAttempts: 5, now },
      ),
    ).toBe("second_factor_verified")
    expect(
      deriveEmailChallengeState(
        { claimedAt: now, secondFactorVerifiedAt: null, consumedAt: null, expiresAt: future, failedAttempts: 5 },
        { maxAttempts: 5, now },
      ),
    ).toBe("exhausted")
    expect(
      deriveEmailChallengeState(
        { claimedAt: null, secondFactorVerifiedAt: null, consumedAt: null, expiresAt: past, failedAttempts: 0 },
        { maxAttempts: 5, now },
      ),
    ).toBe("expired")
    expect(emailChallengeMachine.canTransition("consumed", "claim")).toBe(false)

    expect(deriveSetupClaimState({ claimedAt: null, consumedAt: null, expiresAt: future }, now)).toBe("issued")
    expect(deriveSetupClaimState({ claimedAt: now, consumedAt: null, expiresAt: future }, now)).toBe("claimed")
    expect(deriveSetupClaimState({ claimedAt: now, consumedAt: now, expiresAt: future }, now)).toBe("consumed")
    expect(setupClaimMachine.canTransition("consumed", "claim")).toBe(false)

    expect(authenticatorResetMachine.assertTransition("pending", "approve")).toBe("approved")
    expect(authenticatorResetMachine.canTransition("approved", "reject")).toBe(false)

    expect(deriveBroadcastLifecycle({ expiresOn: "2026-11-10", withdrawnAt: null }, now)).toBe("expired")
    expect(deriveBroadcastLifecycle({ expiresOn: "2026-11-10", withdrawnAt: now }, now)).toBe("withdrawn")
    expect(broadcastLifecycleMachine.assertTransition("expired", "withdraw")).toBe("withdrawn")
    expect(broadcastLifecycleMachine.canTransition("withdrawn", "expire")).toBe(false)

    expect(sessionOccurrenceMachine.assertTransition("scheduled", "cancel_for_holiday")).toBe("cancelled")
    expect(sessionOccurrenceMachine.assertTransition("cancelled", "retract_holiday")).toBe("scheduled")

    expect(credentialAccessMachine.assertTransition("pending", "activate")).toBe("active")
    expect(credentialAccessMachine.assertTransition("active", "revoke")).toBe("revoked")
    expect(credentialAccessMachine.canTransition("revoked", "activate")).toBe(false)

    expect(playerTrainingStandingMachine.assertTransition("active", "term_elapsed")).toBe("finished")
    expect(playerTrainingStandingMachine.assertTransition("finished", "assign_schedule")).toBe("active")

    expect(feeAgreementMachine.assertTransition("active", "pause")).toBe("paused")
    expect(feeAgreementMachine.assertTransition("paused", "resume")).toBe("active")
    expect(feeAgreementMachine.assertTransition("active", "end")).toBe("ended")
    expect(feeAgreementMachine.canTransition("ended", "resume")).toBe(false)

    expect(chargeLifecycleMachine.assertTransition("issued", "void")).toBe("void")
    expect(chargeLifecycleMachine.canTransition("void", "void")).toBe(false)
    expect(paymentLifecycleMachine.assertTransition("recorded", "reverse")).toBe("reversed")
    expect(refundLifecycleMachine.assertTransition("recorded", "reverse")).toBe("reversed")
    expect(concessionLifecycleMachine.assertTransition("active", "reverse")).toBe("reversed")
  })
})

describe("UI workflow machines", () => {
  it("prevents committing without preview and drops stale review on edit in TwoPhaseCommitMachine", () => {
    const machine = createTwoPhaseCommitMachine<{ amountPaise: number }, string>({
      id: "test.two_phase",
      name: "Test Two Phase",
      description: "Test",
    })

    let state = machine.transition({ kind: "editing", feedback: null }, { type: "START_COMMIT" })
    // Guarded: cannot commit before previewing
    expect(state).toEqual({ kind: "editing", feedback: null })

    state = machine.transition(state, { type: "START_PREVIEW" })
    expect(state).toEqual({ kind: "previewing" })

    state = machine.transition(state, { type: "PREVIEW_SUCCEEDED", review: { amountPaise: 350000 } })
    expect(state).toEqual({ kind: "reviewed", review: { amountPaise: 350000 }, feedback: null })

    // Editing drops stale review atomically
    const edited = machine.transition(state, { type: "EDIT" })
    expect(edited).toEqual({ kind: "editing", feedback: null })

    // Committing from reviewed works and keeps review on transient failure unless keepReview: false
    let committing = machine.transition(state, { type: "START_COMMIT" })
    expect(committing).toEqual({ kind: "committing", review: { amountPaise: 350000 } })

    const retryable = machine.transition(committing, { type: "COMMIT_FAILED", feedback: "Network error" })
    expect(retryable).toEqual({
      kind: "reviewed",
      review: { amountPaise: 350000 },
      feedback: "Network error",
    })

    committing = machine.transition(retryable, { type: "START_COMMIT" })
    const balanceChanged = machine.transition(committing, {
      type: "COMMIT_FAILED",
      feedback: "Balance changed",
      keepReview: false,
    })
    expect(balanceChanged).toEqual({ kind: "editing", feedback: "Balance changed" })
  })

  it("enforces explicit confirmation and distinct resetting/completing phases in OnboardingFeePlanMachine", () => {
    const machine = createOnboardingFeePlanMachine<{ fingerprint: string }, string>()
    let state = machine.transition({ kind: "editing", feedback: null }, { type: "START_PREVIEW" })
    state = machine.transition(state, {
      type: "PREVIEW_SUCCEEDED",
      preview: { fingerprint: "fp-1" },
      feedback: "Fees worked out",
    })
    expect(state.kind).toBe("reviewed")

    // Cannot complete until confirmed === true
    expect(machine.transition(state, { type: "START_COMPLETE" })).toBe(state)

    // Resetting while reviewed preserves previous preview if reset fails
    const resetting = machine.transition(state, { type: "START_RESET" })
    expect(resetting.kind).toBe("resetting")
    const resetFailed = machine.transition(resetting, { type: "RESET_FAILED", feedback: "Offline" })
    expect(resetFailed).toEqual({
      kind: "reviewed",
      preview: { fingerprint: "fp-1" },
      confirmed: false,
      feedback: "Offline",
    })

    // Confirming allows completion
    const confirmed = machine.transition(resetFailed, { type: "SET_CONFIRMED", confirmed: true })
    const completing = machine.transition(confirmed, { type: "START_COMPLETE" })
    expect(completing).toEqual({ kind: "completing", preview: { fingerprint: "fp-1" } })

    // Conflict invalidates preview
    const conflict = machine.transition(completing, {
      type: "COMPLETE_FAILED",
      feedback: "Stale preview",
      invalidatePreview: true,
    })
    expect(conflict).toEqual({ kind: "editing", feedback: "Stale preview" })
  })

  it("makes loaded data and load failure mutually exclusive in AsyncLoadMachine", () => {
    const machine = createAsyncLoadMachine<string[], string>({
      id: "test.load",
      name: "Test Load",
      description: "Test",
    })

    let state = machine.transition({ kind: "idle" }, { type: "START" })
    expect(state).toEqual({ kind: "loading" })
    state = machine.transition(state, { type: "RESOLVE", data: ["a"] })
    expect(state).toEqual({ kind: "ready", data: ["a"] })
    state = machine.transition(state, { type: "FAIL", error: "offline" })
    expect(state).toEqual({ kind: "failed", error: "offline" })
    expect("data" in state).toBe(false)
  })

  it("prevents impossible flag states in AssessmentFormMachine", () => {
    const machine = createAssessmentFormMachine<string>()

    // Unsaved new assessment cannot request discard
    const fresh = { kind: "editing_new" as const, expectedPublishedCount: 1, notice: null }
    expect(machine.transition(fresh, { type: "REQUEST_DISCARD_CONFIRM" })).toBe(fresh)
    expect(machine.transition(fresh, { type: "START_DISCARD" })).toBe(fresh)

    // Save draft transitions to editing_draft
    let state = machine.transition(fresh, { type: "START_SAVE_DRAFT" })
    state = machine.transition(state, { type: "SAVE_DRAFT_SUCCEEDED", assessmentId: "a-1", notice: "Saved" })
    expect(state.kind).toBe("editing_draft")

    // Saving a draft that was published in another tab upgrades state to editing_published
    const savingAgain = machine.transition(state, { type: "START_SAVE_DRAFT" })
    const publishedElsewhere = machine.transition(savingAgain, {
      type: "SAVE_DRAFT_FAILED",
      notice: "Already published",
      publishedElsewhere: true,
    })
    expect(publishedElsewhere).toEqual({
      kind: "editing_published",
      assessmentId: "a-1",
      expectedPublishedCount: 1,
      notice: "Already published",
    })

    // Published assessment cannot save draft or request discard
    expect(machine.transition(publishedElsewhere, { type: "START_SAVE_DRAFT" })).toBe(publishedElsewhere)
    expect(machine.transition(publishedElsewhere, { type: "REQUEST_DISCARD_CONFIRM" })).toBe(publishedElsewhere)

    // Discarded assessment is terminal
    const confirming = machine.transition(state, { type: "REQUEST_DISCARD_CONFIRM" })
    const discarding = machine.transition(confirming, { type: "START_DISCARD" })
    const discarded = machine.transition(discarding, { type: "DISCARD_SUCCEEDED" })
    expect(discarded.kind).toBe("discarded")
    expect(machine.transition(discarded, { type: "START_PUBLISH" })).toBe(discarded)
  })

  it("couples expansion, editing, saving, and archiving in MemberDirectoryFocusMachine", () => {
    const machine = createMemberDirectoryFocusMachine<{ name: string }, { name?: string }>()

    let state = machine.transition({ kind: "idle" }, { type: "EXPAND", memberId: "p-1" })
    state = machine.transition(state, {
      type: "START_EDIT",
      memberId: "p-1",
      revision: 3,
      draft: { name: "Asha" },
      emptyErrors: {},
    })
    expect(state.kind).toBe("editing")

    // Saving blocks archiving or switching cards
    const saving = machine.transition(state, { type: "START_SAVE" })
    expect(machine.transition(saving, { type: "START_ARCHIVE", memberId: "p-1" })).toBe(saving)
    expect(machine.transition(saving, { type: "EXPAND", memberId: "p-2" })).toBe(saving)

    const saved = machine.transition(saving, { type: "SAVE_SUCCEEDED" })
    expect(saved).toEqual({ kind: "expanded", memberId: "p-1" })

    const reviewingArchive = machine.transition(saved, { type: "START_ARCHIVE_REVIEW", memberId: "p-1" })
    expect(reviewingArchive).toEqual({ kind: "reviewing_archive", memberId: "p-1" })
    expect(machine.transition(reviewingArchive, { type: "COLLAPSE" })).toBe(reviewingArchive)
    expect(machine.transition(reviewingArchive, { type: "START_ARCHIVE", memberId: "p-1" })).toBe(reviewingArchive)
    const afterReview = machine.transition(reviewingArchive, { type: "ARCHIVE_REVIEW_FINISHED" })
    expect(afterReview).toEqual({ kind: "expanded", memberId: "p-1" })

    const archiving = machine.transition(afterReview, { type: "START_ARCHIVE", memberId: "p-1" })
    expect(machine.transition(archiving, { type: "COLLAPSE" })).toBe(archiving)
    expect(machine.transition(archiving, { type: "ARCHIVE_SUCCEEDED" })).toEqual({ kind: "idle" })
  })

  it("guards announcement composer and mode-discriminated financial corrections", () => {
    const composer = createAnnouncementComposerMachine<{ key: string }, string>()
    let cState = composer.transition(
      { kind: "composing", feedback: null },
      { type: "OPEN_REVIEW", publication: { key: "k-1" } },
    )
    expect(cState.kind).toBe("reviewing")
    cState = composer.transition(cState, { type: "START_PUBLISH" })
    // Cannot cancel review while publish is in flight
    expect(composer.transition(cState, { type: "CANCEL_REVIEW" })).toBe(cState)
    cState = composer.transition(cState, { type: "PUBLISH_SUCCEEDED" })
    expect(cState.kind).toBe("published")

    const corrections = createCorrectionsPanelMachine<string>()
    let fState = corrections.transition(
      {
        kind: "editing",
        target: { kind: "void_charge", chargeId: "c-1" },
        reason: "",
        dirty: false,
        feedback: null,
      },
      // SET_AMOUNT is ignored in void_charge mode
      { type: "SET_AMOUNT", amount: "500" },
    )
    expect(fState.target).toEqual({ kind: "void_charge", chargeId: "c-1" })

    fState = corrections.transition(fState, {
      type: "SELECT_MODE",
      target: { kind: "manual_credit", chargeId: "c-1", amount: "" },
      markDirty: true,
    })
    fState = corrections.transition(fState, { type: "SET_AMOUNT", amount: "500" })
    fState = corrections.transition(fState, { type: "SET_REASON", reason: "Sibling credit" })
    fState = corrections.transition(fState, { type: "START_SUBMIT" })
    // Edits ignored during submitting
    expect(corrections.transition(fState, { type: "SET_REASON", reason: "Changed" })).toBe(fState)

    const done = corrections.transition(fState, { type: "SUBMIT_SUCCEEDED", feedback: "Applied" })
    expect(done).toEqual({
      kind: "editing",
      target: { kind: "manual_credit", chargeId: "c-1", amount: "" },
      reason: "",
      dirty: false,
      feedback: "Applied",
    })
  })

  it("models the unsaved-work browser history boundary transitions deterministically", () => {
    let state = unsavedWorkBoundaryMachine.transition({ kind: "idle" }, { type: "ARM_BOUNDARY" })
    expect(state).toEqual({ kind: "armed" })
    // Idempotent arm
    expect(unsavedWorkBoundaryMachine.transition(state, { type: "ARM_BOUNDARY" })).toBe(state)

    // Re-becoming dirty while releasing returns directly to armed
    const releasing = unsavedWorkBoundaryMachine.transition(state, { type: "BEGIN_RELEASE_AFTER_CLEAN" })
    expect(releasing).toEqual({ kind: "releasing_after_clean" })
    expect(unsavedWorkBoundaryMachine.transition(releasing, { type: "DIRTY_BECAME_ACTIVE" })).toEqual({
      kind: "armed",
    })

    // Confirmed link navigation retains boundary until clean release clears it during allowance
    const allowing = unsavedWorkBoundaryMachine.transition(state, {
      type: "ALLOW_NAVIGATION",
      keepBoundary: true,
    })
    expect(allowing).toEqual({ kind: "allowing_navigation", boundaryPresent: true })
    const cleared = unsavedWorkBoundaryMachine.transition(allowing, {
      type: "CLEAR_BOUNDARY_DURING_ALLOWANCE",
    })
    expect(cleared).toEqual({ kind: "allowing_navigation", boundaryPresent: false })
    expect(unsavedWorkBoundaryMachine.transition(cleared, { type: "ALLOWANCE_EXPIRED" })).toEqual({
      kind: "idle",
    })

    // Committed navigation settles to idle when popstate is consumed
    const cb = () => {}
    state = unsavedWorkBoundaryMachine.transition(
      { kind: "armed" },
      { type: "BEGIN_COMMITTED_NAVIGATION", pendingCallback: cb },
    )
    expect(state).toEqual({ kind: "committed_navigating", pendingCallback: cb })
    expect(unsavedWorkBoundaryMachine.transition(state, { type: "POPSTATE_CONSUMED" })).toEqual({
      kind: "idle",
    })
  })
})
