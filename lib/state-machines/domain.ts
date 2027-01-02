import type { AnnouncementStatus } from "@/lib/announcements/contracts"
import type { AssessmentStatus } from "@/lib/assessments/contracts"
import type { ChargeLifecycle, PaymentLifecycle } from "@/lib/finance/types"
import { getAcademyDateKey } from "@/lib/format"

import { defineLifecycleMachine, type LifecycleMachine } from "./core"

export type TrainingChangeStatus = "scheduled" | "applied" | "cancelled" | "failed"
export type FeeAgreementStatus = "active" | "paused" | "ended"
export type ConcessionLifecycle = "active" | "reversed"

// ---------------------------------------------------------------------------
// 1. Account Registration Approval & Credential Access Lifecycles
// ---------------------------------------------------------------------------

export type RegistrationApprovalState = "pending" | "approved" | "rejected"
export type RegistrationApprovalEvent = "approve" | "reject" | "undo_rejection"

export const registrationApprovalMachine = defineLifecycleMachine<
  RegistrationApprovalState,
  RegistrationApprovalEvent
>({
  id: "account.registration_approval",
  name: "Account Registration Approval",
  description:
    "Review lifecycle for public player and assistant-coach join requests before portal access is granted.",
  states: ["pending", "approved", "rejected"],
  initialState: "pending",
  terminalStates: ["approved"],
  transitions: {
    pending: {
      approve: "approved",
      reject: "rejected",
    },
    rejected: {
      undo_rejection: "pending",
    },
    approved: {},
  },
  invariants: [
    "Only pending requests may be approved or rejected.",
    "Undoing a rejection returns the request to pending for review; it never approves directly.",
    "Once approved, approvalStatus does not regress (departure is tracked via archivedAt).",
  ],
})

export type CredentialAccessState = "pending" | "active" | "reset_required" | "revoked"
export type CredentialAccessEvent =
  | "activate"
  | "require_reset"
  | "complete_reset"
  | "revoke"

export const credentialAccessMachine = defineLifecycleMachine<
  CredentialAccessState,
  CredentialAccessEvent
>({
  id: "auth.credential_access",
  name: "Portal Credential Access",
  description:
    "Credential usability state for an account in auth_credential_states across activation, resets, and revocation.",
  states: ["pending", "active", "reset_required", "revoked"],
  initialState: "pending",
  terminalStates: ["revoked"],
  transitions: {
    pending: {
      activate: "active",
      revoke: "revoked",
    },
    active: {
      require_reset: "reset_required",
      revoke: "revoked",
    },
    reset_required: {
      complete_reset: "active",
      revoke: "revoked",
    },
    revoked: {},
  },
  invariants: [
    "Archiving a player or assistant coach transitions credential access to revoked and invalidates live sessions.",
    "Activation moves a pending credential to active only after onboarding prerequisites are met.",
  ],
})

export type ActivationClaimState =
  | "missing"
  | "expired"
  | "rejected"
  | "pending"
  | "onboarding"
  | "approved"
  | "active"

/**
 * Pure projection from multi-table account + enrollment + credential columns
 * into the explicit activation claim state shown on `/activate`.
 */
export function deriveActivationClaimState(input: {
  accountExists: boolean
  claimExpired: boolean
  approvalStatus: RegistrationApprovalState | null
  archived: boolean
  role: "player" | "coach" | "platform_admin" | null
  onboardingCompleted: boolean
  credentialStatus: CredentialAccessState | null
  hasPassword: boolean
}): ActivationClaimState {
  if (!input.accountExists || input.archived) return "missing"
  if (input.claimExpired) return "expired"
  if (input.approvalStatus === "rejected") return "rejected"
  if (input.approvalStatus !== "approved") return "pending"
  if (input.role === "player" && !input.onboardingCompleted) return "onboarding"
  if (input.credentialStatus === "active" && input.hasPassword) return "active"
  return "approved"
}

// ---------------------------------------------------------------------------
// 2. Player Onboarding Pipeline & Place Standing
// ---------------------------------------------------------------------------

export type OnboardingPipelineState =
  | "request"
  | "assessment"
  | "session"
  | "feePlan"
  | "completed"
export type OnboardingPipelineEvent =
  | "approve_request"
  | "save_assessment"
  | "assign_session"
  | "reset_session_assignment"
  | "complete_fee_plan"

export const onboardingPipelineMachine = defineLifecycleMachine<
  OnboardingPipelineState,
  OnboardingPipelineEvent
>({
  id: "onboarding.pipeline",
  name: "Player Onboarding Pipeline",
  description:
    "Four-step onboarding flow from join request through court assessment, session assignment, and first fee plan.",
  states: ["request", "assessment", "session", "feePlan", "completed"],
  initialState: "request",
  terminalStates: ["completed"],
  transitions: {
    request: {
      approve_request: "assessment",
    },
    assessment: {
      save_assessment: "session",
    },
    session: {
      assign_session: "feePlan",
      save_assessment: "session",
    },
    feePlan: {
      complete_fee_plan: "completed",
      reset_session_assignment: "session",
      save_assessment: "feePlan",
    },
    completed: {},
  },
  invariants: [
    "Assessment remains editable until onboarding is completed.",
    "Resetting a session assignment from feePlan returns the player to session so another court time can be picked.",
    "Completed onboarding is terminal; subsequent training or fee changes happen in Members.",
  ],
})

export type OnboardingPlaceStanding = "running" | "finished" | "ended" | "unusable"

/**
 * Pure projection of an onboarding player's current session assignment into
 * explicit place standing, eliminating nested ternary conditions.
 */
export function deriveOnboardingPlaceStanding(input: {
  hasEffectiveRange: boolean
  effectiveTo: string | null
  seriesStatus: "active" | "ended"
  seriesEndsOn: string | null
  referenceDate: string
}): OnboardingPlaceStanding {
  if (!input.hasEffectiveRange) return "unusable"
  if (input.effectiveTo !== null || input.seriesStatus === "ended") return "ended"
  if (input.seriesEndsOn !== null && input.seriesEndsOn < input.referenceDate) return "finished"
  return "running"
}

// ---------------------------------------------------------------------------
// 3. Player Training Standing
// ---------------------------------------------------------------------------

export type PlayerTrainingStanding = "unassigned" | "active" | "paused" | "finished"
export type PlayerTrainingStandingEvent =
  | "assign_schedule"
  | "end_training"
  | "term_elapsed"
  | "schedule_ended"

export const playerTrainingStandingMachine = defineLifecycleMachine<
  PlayerTrainingStanding,
  PlayerTrainingStandingEvent
>({
  id: "training.player_standing",
  name: "Player Training Standing",
  description:
    "Effective player training standing combining persisted enrollment status with schedule term end dates.",
  states: ["unassigned", "active", "paused", "finished"],
  initialState: "unassigned",
  terminalStates: [],
  transitions: {
    unassigned: {
      assign_schedule: "active",
    },
    active: {
      assign_schedule: "active",
      end_training: "paused",
      term_elapsed: "finished",
      schedule_ended: "paused",
    },
    paused: {
      assign_schedule: "active",
    },
    finished: {
      assign_schedule: "active",
      end_training: "paused",
      schedule_ended: "paused",
    },
  },
  invariants: [
    "An active enrollment whose assigned schedules have all reached endsOn < today derives as finished without mutating the enrollment row.",
    "Assigning a new running schedule returns paused, finished, or unassigned players to active.",
  ],
})

// ---------------------------------------------------------------------------
// 4. Player Assessment Lifecycle
// ---------------------------------------------------------------------------

export type AssessmentLifecycleState = "new" | AssessmentStatus | "discarded"
export type AssessmentLifecycleEvent = "save_draft" | "publish" | "discard"

export const assessmentLifecycleMachine = defineLifecycleMachine<
  AssessmentLifecycleState,
  AssessmentLifecycleEvent
>({
  id: "assessment.lifecycle",
  name: "Player Assessment Lifecycle",
  description:
    "Draft/publish lifecycle for player skill assessments. Published assessments are player-visible and never revert to draft or get discarded.",
  states: ["new", "draft", "published", "discarded"],
  initialState: "new",
  terminalStates: ["discarded"],
  transitions: {
    new: {
      save_draft: "draft",
      publish: "published",
    },
    draft: {
      save_draft: "draft",
      publish: "published",
      discard: "discarded",
    },
    published: {
      publish: "published",
    },
    discarded: {},
  },
  invariants: [
    "A published assessment cannot transition back to draft or be discarded.",
    "Publishing an already-published assessment updates it in place and increments revision.",
    "At most one draft per player may exist at any time.",
  ],
})

// ---------------------------------------------------------------------------
// 5. Attendance Adjustment (Make-up) Lifecycle
// ---------------------------------------------------------------------------

export type AttendanceAdjustmentState = "published" | "review_required" | "voided"
export type AttendanceAdjustmentEvent = "flag_for_review" | "clear_review" | "void"

export const attendanceAdjustmentMachine = defineLifecycleMachine<
  AttendanceAdjustmentState,
  AttendanceAdjustmentEvent
>({
  id: "attendance.adjustment_lifecycle",
  name: "Attendance Adjustment (Make-up) Lifecycle",
  description:
    "Explicit lifecycle encoded by (reviewRequiredAt, voidedAt) columns on attendance_adjustments.",
  states: ["published", "review_required", "voided"],
  initialState: "published",
  terminalStates: ["voided"],
  transitions: {
    published: {
      flag_for_review: "review_required",
      void: "voided",
    },
    review_required: {
      clear_review: "published",
      void: "voided",
    },
    voided: {},
  },
  invariants: [
    "Voided make-ups are terminal and preserve reviewRequiredAt as historical audit context.",
    "Clearing review (Keep) requires an active Present mark on the completion session.",
  ],
})

/**
 * Pure projection from nullable timestamp columns into the explicit
 * attendance adjustment lifecycle state.
 */
export function deriveAttendanceAdjustmentState(row: {
  reviewRequiredAt: Date | null
  voidedAt: Date | null
}): AttendanceAdjustmentState {
  if (row.voidedAt) return "voided"
  if (row.reviewRequiredAt) return "review_required"
  return "published"
}

// ---------------------------------------------------------------------------
// 6. Training Change Scheduling & Retry Lifecycle
// ---------------------------------------------------------------------------

export type TrainingChangeEvent = "apply" | "cancel" | "retry_later" | "exhaust_retries"

export const trainingChangeMachine = defineLifecycleMachine<
  TrainingChangeStatus,
  TrainingChangeEvent
>({
  id: "training.scheduled_change",
  name: "Scheduled Training Change",
  description:
    "Lifecycle for future-dated schedule moves, plan edits, and training endings with bounded automatic retries.",
  states: ["scheduled", "applied", "cancelled", "failed"],
  initialState: "scheduled",
  terminalStates: ["applied", "cancelled", "failed"],
  transitions: {
    scheduled: {
      apply: "applied",
      cancel: "cancelled",
      retry_later: "scheduled",
      exhaust_retries: "failed",
    },
    applied: {},
    cancelled: {},
    failed: {},
  },
  invariants: [
    "Only scheduled changes can be applied, retried, cancelled, or marked failed.",
    "A cancelled change may still carry a failureReason notice when cancelled due to a schedule ending.",
  ],
})

export function isTrainingChangeNoticeActive(row: {
  status: TrainingChangeStatus
  failureReason: string | null
  dismissedAt: Date | null
}): boolean {
  if (row.dismissedAt !== null) return false
  return row.status === "failed" || (row.status === "cancelled" && row.failureReason !== null)
}

// ---------------------------------------------------------------------------
// 7. Auth Email Challenge, Setup Claim & Authenticator Reset Lifecycles
// ---------------------------------------------------------------------------

export type EmailChallengeState =
  | "issued"
  | "claimed"
  | "second_factor_verified"
  | "consumed"
  | "expired"
  | "exhausted"

export type EmailChallengeEvent =
  | "claim"
  | "verify_second_factor"
  | "consume"
  | "expire"
  | "exhaust"

export const emailChallengeMachine = defineLifecycleMachine<
  EmailChallengeState,
  EmailChallengeEvent
>({
  id: "auth.email_challenge",
  name: "Auth Email Challenge",
  description:
    "Multi-step verification challenge state encoded across claimedAt, secondFactorVerifiedAt, consumedAt, expiresAt, and failedAttempts.",
  states: [
    "issued",
    "claimed",
    "second_factor_verified",
    "consumed",
    "expired",
    "exhausted",
  ],
  initialState: "issued",
  terminalStates: ["consumed", "expired", "exhausted"],
  transitions: {
    issued: {
      claim: "claimed",
      consume: "consumed",
      expire: "expired",
      exhaust: "exhausted",
    },
    claimed: {
      verify_second_factor: "second_factor_verified",
      consume: "consumed",
      expire: "expired",
      exhaust: "exhausted",
    },
    second_factor_verified: {
      consume: "consumed",
      expire: "expired",
      exhaust: "exhausted",
    },
    consumed: {},
    expired: {},
    exhausted: {},
  },
  invariants: [
    "Consumed, expired, and attempt-exhausted challenges are terminal and can never be reused.",
    "For TOTP-enabled accounts, password reset requires passing through second_factor_verified before consume.",
  ],
})

export function deriveEmailChallengeState(
  row: {
    claimedAt: Date | null
    secondFactorVerifiedAt: Date | null
    consumedAt: Date | null
    expiresAt: Date
    failedAttempts: number
  },
  { maxAttempts, now = new Date() }: { maxAttempts: number; now?: Date },
): EmailChallengeState {
  if (row.consumedAt) return "consumed"
  if (row.failedAttempts >= maxAttempts) return "exhausted"
  if (row.expiresAt.getTime() <= now.getTime()) return "expired"
  if (row.secondFactorVerifiedAt) return "second_factor_verified"
  if (row.claimedAt) return "claimed"
  return "issued"
}

export type SetupClaimState = "issued" | "claimed" | "consumed" | "expired"
export type SetupClaimEvent = "claim" | "consume" | "expire"

export const setupClaimMachine = defineLifecycleMachine<SetupClaimState, SetupClaimEvent>({
  id: "auth.setup_claim",
  name: "Initial Setup Claim",
  description: "Single-use academy head-coach setup claim lifecycle.",
  states: ["issued", "claimed", "consumed", "expired"],
  initialState: "issued",
  terminalStates: ["consumed", "expired"],
  transitions: {
    issued: {
      claim: "claimed",
      expire: "expired",
    },
    claimed: {
      consume: "consumed",
      expire: "expired",
    },
    consumed: {},
    expired: {},
  },
  invariants: [
    "Setup claims are single-use and expire after their TTL window.",
  ],
})

export function deriveSetupClaimState(
  row: { claimedAt: Date | null; consumedAt: Date | null; expiresAt: Date },
  now = new Date(),
): SetupClaimState {
  if (row.consumedAt) return "consumed"
  if (row.expiresAt.getTime() <= now.getTime()) return "expired"
  if (row.claimedAt) return "claimed"
  return "issued"
}

export type AuthenticatorResetState = "pending" | "approved" | "rejected" | "expired"
export type AuthenticatorResetEvent = "approve" | "reject" | "withdraw" | "expire"

export const authenticatorResetMachine = defineLifecycleMachine<
  AuthenticatorResetState,
  AuthenticatorResetEvent
>({
  id: "auth.authenticator_reset",
  name: "Authenticator Reset Request",
  description:
    "Admin-mediated authenticator reset approval lifecycle for head coaches locked out of TOTP.",
  states: ["pending", "approved", "rejected", "expired"],
  initialState: "pending",
  terminalStates: ["approved", "rejected", "expired"],
  transitions: {
    pending: {
      approve: "approved",
      reject: "rejected",
      withdraw: "rejected",
      expire: "expired",
    },
    approved: {},
    rejected: {},
    expired: {},
  },
  invariants: [
    "Only pending requests may be approved, rejected, withdrawn by the requester, or expired.",
    "Withdrawal and admin rejection both persist status 'rejected' and are distinguished by resolvedByAccountId === accountId.",
  ],
})

// ---------------------------------------------------------------------------
// 8. Announcement / Broadcast Lifecycle
// ---------------------------------------------------------------------------

export type BroadcastLifecycleEvent = "expire" | "withdraw"

export const broadcastLifecycleMachine = defineLifecycleMachine<
  AnnouncementStatus,
  BroadcastLifecycleEvent
>({
  id: "announcements.broadcast_lifecycle",
  name: "Announcement Broadcast Lifecycle",
  description:
    "Visibility lifecycle of a published academy broadcast across expiry date and coach withdrawal.",
  states: ["active", "expired", "withdrawn"],
  initialState: "active",
  terminalStates: ["withdrawn"],
  transitions: {
    active: {
      expire: "expired",
      withdraw: "withdrawn",
    },
    expired: {
      withdraw: "withdrawn",
    },
    withdrawn: {},
  },
  invariants: [
    "Withdrawal is permanent and overrides expiry status.",
    "Expiry is date-derived (expiresOn < today in academy timezone) without a background job.",
  ],
})

export function deriveBroadcastLifecycle(
  input: { expiresOn: string | null; withdrawnAt: Date | null },
  now = new Date(),
): AnnouncementStatus {
  if (input.withdrawnAt) return "withdrawn"
  if (input.expiresOn && input.expiresOn < getAcademyDateKey(now)) return "expired"
  return "active"
}

// ---------------------------------------------------------------------------
// 9. Session Occurrence Lifecycle
// ---------------------------------------------------------------------------

export type SessionOccurrenceState = "scheduled" | "cancelled"
export type SessionOccurrenceEvent =
  | "cancel_ordinary"
  | "cancel_for_move"
  | "cancel_for_holiday"
  | "retract_holiday"

export const sessionOccurrenceMachine = defineLifecycleMachine<
  SessionOccurrenceState,
  SessionOccurrenceEvent
>({
  id: "sessions.occurrence_lifecycle",
  name: "Session Occurrence Lifecycle",
  description:
    "Lifecycle for an individual scheduled court session occurrence across ordinary cancellations, moves, and holiday closures.",
  states: ["scheduled", "cancelled"],
  initialState: "scheduled",
  terminalStates: [],
  transitions: {
    scheduled: {
      cancel_ordinary: "cancelled",
      cancel_for_move: "cancelled",
      cancel_for_holiday: "cancelled",
    },
    cancelled: {
      retract_holiday: "scheduled",
    },
  },
  invariants: [
    "Only occurrences cancelled for a holiday (holidayId != null) may transition back to scheduled via retract_holiday.",
    "Ordinary cancellations and moved occurrences never return to scheduled.",
  ],
})

// ---------------------------------------------------------------------------
// 10. Financial Ledger Entity Lifecycles
// ---------------------------------------------------------------------------

export type FeeAgreementEvent = "pause" | "resume" | "end"

export const feeAgreementMachine = defineLifecycleMachine<
  FeeAgreementStatus,
  FeeAgreementEvent
>({
  id: "finance.fee_agreement",
  name: "Player Fee Agreement",
  description: "Lifecycle of a player's monthly fee agreement.",
  states: ["active", "paused", "ended"],
  initialState: "active",
  terminalStates: ["ended"],
  transitions: {
    active: {
      pause: "paused",
      end: "ended",
    },
    paused: {
      resume: "active",
      end: "ended",
    },
    ended: {},
  },
  invariants: [
    "Ended fee agreements are immutable; changing a fee creates a new agreement.",
  ],
})

export const chargeLifecycleMachine = defineLifecycleMachine<ChargeLifecycle, "void">({
  id: "finance.charge_lifecycle",
  name: "Financial Charge Lifecycle",
  description: "Immutable ledger lifecycle for an issued financial charge.",
  states: ["issued", "void"],
  initialState: "issued",
  terminalStates: ["void"],
  transitions: {
    issued: { void: "void" },
    void: {},
  },
  invariants: [
    "Voiding a charge is terminal and requires zero live payment allocations.",
  ],
})

export const paymentLifecycleMachine = defineLifecycleMachine<PaymentLifecycle, "reverse">({
  id: "finance.payment_lifecycle",
  name: "Payment Lifecycle",
  description: "Immutable ledger lifecycle for a recorded payment receipt.",
  states: ["recorded", "reversed"],
  initialState: "recorded",
  terminalStates: ["reversed"],
  transitions: {
    recorded: { reverse: "reversed" },
    reversed: {},
  },
  invariants: [
    "Payments are never deleted or edited; mistakes are corrected by terminal reversal.",
  ],
})

export const refundLifecycleMachine = defineLifecycleMachine<PaymentLifecycle, "reverse">({
  id: "finance.refund_lifecycle",
  name: "Refund Lifecycle",
  description: "Immutable ledger lifecycle for a recorded refund.",
  states: ["recorded", "reversed"],
  initialState: "recorded",
  terminalStates: ["reversed"],
  transitions: {
    recorded: { reverse: "reversed" },
    reversed: {},
  },
  invariants: [
    "Refunds are never deleted; reversing a withdrawal refund may restore the fee plan.",
  ],
})

export const concessionLifecycleMachine = defineLifecycleMachine<
  ConcessionLifecycle,
  "reverse"
>({
  id: "finance.concession_lifecycle",
  name: "Concession Lifecycle",
  description: "Lifecycle for a player's one-off or recurring fee concession.",
  states: ["active", "reversed"],
  initialState: "active",
  terminalStates: ["reversed"],
  transitions: {
    active: { reverse: "reversed" },
    reversed: {},
  },
  invariants: [
    "Reversed concessions stop future applications and remain on the audit trail.",
  ],
})

export const ALL_DOMAIN_LIFECYCLE_MACHINES: readonly LifecycleMachine<string, string>[] = [
  registrationApprovalMachine as LifecycleMachine<string, string>,
  credentialAccessMachine as LifecycleMachine<string, string>,
  onboardingPipelineMachine as LifecycleMachine<string, string>,
  playerTrainingStandingMachine as LifecycleMachine<string, string>,
  assessmentLifecycleMachine as LifecycleMachine<string, string>,
  attendanceAdjustmentMachine as LifecycleMachine<string, string>,
  trainingChangeMachine as LifecycleMachine<string, string>,
  emailChallengeMachine as LifecycleMachine<string, string>,
  setupClaimMachine as LifecycleMachine<string, string>,
  authenticatorResetMachine as LifecycleMachine<string, string>,
  broadcastLifecycleMachine as LifecycleMachine<string, string>,
  sessionOccurrenceMachine as LifecycleMachine<string, string>,
  feeAgreementMachine as LifecycleMachine<string, string>,
  chargeLifecycleMachine as LifecycleMachine<string, string>,
  paymentLifecycleMachine as LifecycleMachine<string, string>,
  refundLifecycleMachine as LifecycleMachine<string, string>,
  concessionLifecycleMachine as LifecycleMachine<string, string>,
]
