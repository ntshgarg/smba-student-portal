import {
  assertNever,
  defineWorkflowMachine,
  type WorkflowMachine,
  type WorkflowMachineMetadata,
} from "./core"

// ---------------------------------------------------------------------------
// 1. Two-Phase Preview-Then-Commit Workflow Machine
//    Used by: PaymentForm, RefundForm, HolidayComposer
// ---------------------------------------------------------------------------

export type TwoPhaseCommitState<Review, Feedback> =
  | { readonly kind: "editing"; readonly feedback: Feedback | null }
  | { readonly kind: "previewing" }
  | { readonly kind: "reviewed"; readonly review: Review; readonly feedback: Feedback | null }
  | { readonly kind: "committing"; readonly review: Review }

export type TwoPhaseCommitEvent<Review, Feedback> =
  | { readonly type: "EDIT"; readonly clearFeedback?: boolean }
  | { readonly type: "SET_FEEDBACK"; readonly feedback: Feedback | null }
  | { readonly type: "START_PREVIEW" }
  | { readonly type: "PREVIEW_SUCCEEDED"; readonly review: Review; readonly feedback?: Feedback | null }
  | { readonly type: "PREVIEW_FAILED"; readonly feedback: Feedback }
  | { readonly type: "START_COMMIT" }
  | { readonly type: "COMMIT_SUCCEEDED"; readonly feedback: Feedback | null }
  | { readonly type: "COMMIT_FAILED"; readonly feedback: Feedback; readonly keepReview?: boolean }
  | { readonly type: "RESET"; readonly feedback?: Feedback | null }

export function createTwoPhaseCommitMachine<Review, Feedback>({
  description,
  id,
  name,
}: {
  description: string
  id: string
  name: string
}): WorkflowMachine<TwoPhaseCommitState<Review, Feedback>, TwoPhaseCommitEvent<Review, Feedback>> {
  return defineWorkflowMachine({
    id,
    name,
    description,
    states: ["editing", "previewing", "reviewed", "committing"],
    invariants: [
      "START_COMMIT is only accepted from reviewed; committing without a current preview is impossible.",
      "EDIT from reviewed discards the stale review atomically and returns to editing.",
      "previewing and committing are distinct states so UI labels and disabled guards never rely on inferring phase from (busy && review).",
    ],
    reduce(state, event) {
      switch (event.type) {
        case "RESET":
          return { kind: "editing", feedback: event.feedback ?? null }
        case "EDIT": {
          if (state.kind === "previewing" || state.kind === "committing") return state
          const feedback = event.clearFeedback === false ? state.feedback : null
          return { kind: "editing", feedback }
        }
        case "SET_FEEDBACK": {
          if (state.kind === "editing") return { kind: "editing", feedback: event.feedback }
          if (state.kind === "reviewed") {
            return { kind: "reviewed", review: state.review, feedback: event.feedback }
          }
          return state
        }
        case "START_PREVIEW":
          if (state.kind === "previewing" || state.kind === "committing") return state
          return { kind: "previewing" }
        case "PREVIEW_SUCCEEDED":
          if (state.kind !== "previewing") return state
          return { kind: "reviewed", review: event.review, feedback: event.feedback ?? null }
        case "PREVIEW_FAILED":
          if (state.kind !== "previewing") return state
          return { kind: "editing", feedback: event.feedback }
        case "START_COMMIT":
          if (state.kind !== "reviewed") return state
          return { kind: "committing", review: state.review }
        case "COMMIT_SUCCEEDED":
          if (state.kind !== "committing") return state
          return { kind: "editing", feedback: event.feedback }
        case "COMMIT_FAILED":
          if (state.kind !== "committing") return state
          return event.keepReview === false
            ? { kind: "editing", feedback: event.feedback }
            : { kind: "reviewed", review: state.review, feedback: event.feedback }
        default:
          return assertNever(event, `Unhandled event in ${id}`)
      }
    },
  })
}

export const paymentCommitMachineMetadata = createTwoPhaseCommitMachine<unknown, unknown>({
  id: "ui.payment_commit",
  name: "Payment Preview & Record",
  description: "Two-phase preview-then-record workflow for Rapid Desk payments.",
}).describe()

export const refundCommitMachineMetadata = createTwoPhaseCommitMachine<unknown, unknown>({
  id: "ui.refund_commit",
  name: "Refund Preview & Record",
  description: "Two-phase preview-then-record workflow for player refunds.",
}).describe()

export const holidayCommitMachineMetadata = createTwoPhaseCommitMachine<unknown, unknown>({
  id: "ui.holiday_commit",
  name: "Holiday Impact Check & Closure",
  description: "Two-phase impact-check-then-close workflow for academy holidays.",
}).describe()

// ---------------------------------------------------------------------------
// 2. Onboarding Fee Plan Step Machine (Two-Phase + Confirmation + Session Reset)
//    Used by: components/coach/onboarding/register/fee-plan-step.tsx
// ---------------------------------------------------------------------------

export type OnboardingFeePlanState<Preview, Feedback> =
  | { readonly kind: "editing"; readonly feedback: Feedback | null }
  | { readonly kind: "previewing" }
  | {
    readonly kind: "reviewed"
    readonly preview: Preview
    readonly confirmed: boolean
    readonly feedback: Feedback | null
  }
  | { readonly kind: "completing"; readonly preview: Preview }
  | {
    readonly kind: "resetting"
    readonly previousPreview: Preview | null
    readonly previousConfirmed: boolean
  }

export type OnboardingFeePlanEvent<Preview, Feedback> =
  | { readonly type: "EDIT" }
  | { readonly type: "SET_FEEDBACK"; readonly feedback: Feedback | null }
  | { readonly type: "START_PREVIEW" }
  | { readonly type: "PREVIEW_SUCCEEDED"; readonly preview: Preview; readonly feedback?: Feedback | null }
  | { readonly type: "PREVIEW_FAILED"; readonly feedback: Feedback }
  | { readonly type: "SET_CONFIRMED"; readonly confirmed: boolean }
  | { readonly type: "START_COMPLETE" }
  | { readonly type: "COMPLETE_SUCCEEDED" }
  | { readonly type: "COMPLETE_FAILED"; readonly feedback: Feedback; readonly invalidatePreview?: boolean }
  | { readonly type: "START_RESET" }
  | { readonly type: "RESET_SUCCEEDED" }
  | { readonly type: "RESET_FAILED"; readonly feedback: Feedback }

export function createOnboardingFeePlanMachine<Preview, Feedback>(): WorkflowMachine<
  OnboardingFeePlanState<Preview, Feedback>,
  OnboardingFeePlanEvent<Preview, Feedback>
> {
  return defineWorkflowMachine({
    id: "ui.onboarding_fee_plan",
    name: "Onboarding Fee Plan Step",
    description:
      "Multi-phase workflow for previewing a player's first monthly fee, confirming terms, completing onboarding, or resetting a session assignment.",
    states: ["editing", "previewing", "reviewed", "completing", "resetting"],
    invariants: [
      "Completing onboarding requires a current reviewed preview AND explicit confirmation (confirmed === true).",
      "Editing fee inputs clears any preview and confirmation atomically.",
      "previewing, completing, and resetting are distinct busy states so retry and spinner copy never guess from a shared boolean.",
    ],
    reduce(state, event) {
      switch (event.type) {
        case "EDIT":
          if (state.kind === "previewing" || state.kind === "completing" || state.kind === "resetting") {
            return state
          }
          return { kind: "editing", feedback: null }
        case "SET_FEEDBACK":
          if (state.kind === "editing") return { kind: "editing", feedback: event.feedback }
          if (state.kind === "reviewed") return { ...state, feedback: event.feedback }
          return state
        case "START_PREVIEW":
          if (state.kind === "previewing" || state.kind === "completing" || state.kind === "resetting") {
            return state
          }
          return { kind: "previewing" }
        case "PREVIEW_SUCCEEDED":
          if (state.kind !== "previewing") return state
          return { kind: "reviewed", preview: event.preview, confirmed: false, feedback: event.feedback ?? null }
        case "PREVIEW_FAILED":
          if (state.kind !== "previewing") return state
          return { kind: "editing", feedback: event.feedback }
        case "SET_CONFIRMED":
          if (state.kind !== "reviewed") return state
          return { ...state, confirmed: event.confirmed, feedback: null }
        case "START_COMPLETE":
          if (state.kind !== "reviewed" || !state.confirmed) return state
          return { kind: "completing", preview: state.preview }
        case "COMPLETE_SUCCEEDED":
          if (state.kind !== "completing") return state
          return { kind: "editing", feedback: null }
        case "COMPLETE_FAILED":
          if (state.kind !== "completing") return state
          return event.invalidatePreview
            ? { kind: "editing", feedback: event.feedback }
            : {
              kind: "reviewed",
              preview: state.preview,
              confirmed: true,
              feedback: event.feedback,
            }
        case "START_RESET":
          if (state.kind === "previewing" || state.kind === "completing" || state.kind === "resetting") {
            return state
          }
          return {
            kind: "resetting",
            previousPreview: state.kind === "reviewed" ? state.preview : null,
            previousConfirmed: state.kind === "reviewed" ? state.confirmed : false,
          }
        case "RESET_SUCCEEDED":
          if (state.kind !== "resetting") return state
          return { kind: "editing", feedback: null }
        case "RESET_FAILED":
          if (state.kind !== "resetting") return state
          return state.previousPreview
            ? {
              kind: "reviewed",
              preview: state.previousPreview,
              confirmed: state.previousConfirmed,
              feedback: event.feedback,
            }
            : { kind: "editing", feedback: event.feedback }
        default:
          return assertNever(event, "Unhandled event in ui.onboarding_fee_plan")
      }
    },
  })
}

// ---------------------------------------------------------------------------
// 3. Async Data Load Machine (Eliminates `data !== null && failed === true`)
//    Used by: EndSchedulePanel, MemberTrainingActions (attendance marks)
// ---------------------------------------------------------------------------

export type AsyncLoadState<Data, Err> =
  | { readonly kind: "idle" }
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly data: Data }
  | { readonly kind: "failed"; readonly error: Err }

export type AsyncLoadEvent<Data, Err> =
  | { readonly type: "START" }
  | { readonly type: "RESOLVE"; readonly data: Data }
  | { readonly type: "FAIL"; readonly error: Err }
  | { readonly type: "RESET" }

export function createAsyncLoadMachine<Data, Err>({
  description,
  id,
  name,
}: {
  description: string
  id: string
  name: string
}): WorkflowMachine<AsyncLoadState<Data, Err>, AsyncLoadEvent<Data, Err>> {
  return defineWorkflowMachine({
    id,
    name,
    description,
    states: ["idle", "loading", "ready", "failed"],
    invariants: [
      "Loaded data and load failure are mutually exclusive states.",
      "Starting a new load clears stale data or prior failure atomically.",
    ],
    reduce(_state, event) {
      switch (event.type) {
        case "START":
          return { kind: "loading" }
        case "RESOLVE":
          return { kind: "ready", data: event.data }
        case "FAIL":
          return { kind: "failed", error: event.error }
        case "RESET":
          return { kind: "idle" }
        default:
          return assertNever(event, `Unhandled event in ${id}`)
      }
    },
  })
}

// ---------------------------------------------------------------------------
// 4. Assessment Form Workflow Machine
//    Used by: components/assessments/assessment-form.tsx
// ---------------------------------------------------------------------------

export type AssessmentFormState<Notice> =
  | {
    readonly kind: "editing_new"
    readonly expectedPublishedCount: number
    readonly notice: Notice | null
  }
  | {
    readonly kind: "editing_draft"
    readonly assessmentId: string
    readonly expectedPublishedCount: number
    readonly confirmingDiscard: boolean
    readonly notice: Notice | null
  }
  | {
    readonly kind: "editing_published"
    readonly assessmentId: string
    readonly expectedPublishedCount: number
    readonly notice: Notice | null
  }
  | {
    readonly kind: "saving_draft"
    readonly assessmentId: string | null
    readonly expectedPublishedCount: number
  }
  | {
    readonly kind: "publishing"
    readonly assessmentId: string | null
    readonly wasPublished: boolean
    readonly expectedPublishedCount: number
  }
  | {
    readonly kind: "discarding"
    readonly assessmentId: string
    readonly expectedPublishedCount: number
  }
  | {
    readonly kind: "discarded"
    readonly notice: Notice | null
  }

export type AssessmentFormEvent<Notice> =
  | { readonly type: "CLEAR_NOTICE" }
  | { readonly type: "SET_NOTICE"; readonly notice: Notice }
  | { readonly type: "REQUEST_DISCARD_CONFIRM" }
  | { readonly type: "CANCEL_DISCARD_CONFIRM" }
  | { readonly type: "START_SAVE_DRAFT" }
  | { readonly type: "SAVE_DRAFT_SUCCEEDED"; readonly assessmentId: string; readonly notice: Notice }
  | {
    readonly type: "SAVE_DRAFT_FAILED"
    readonly notice: Notice
    readonly publishedElsewhere?: boolean
  }
  | { readonly type: "START_PUBLISH" }
  | { readonly type: "PUBLISH_SUCCEEDED"; readonly assessmentId: string; readonly notice: Notice }
  | {
    readonly type: "PUBLISH_FAILED"
    readonly notice: Notice
    readonly currentPublishedCount?: number
    readonly publishedElsewhere?: boolean
  }
  | { readonly type: "START_DISCARD" }
  | { readonly type: "DISCARD_SUCCEEDED"; readonly notice?: Notice | null }
  | {
    readonly type: "DISCARD_FAILED"
    readonly notice: Notice
    readonly publishedElsewhere?: boolean
  }

export function createAssessmentFormMachine<Notice>(): WorkflowMachine<
  AssessmentFormState<Notice>,
  AssessmentFormEvent<Notice>
> {
  return defineWorkflowMachine({
    id: "ui.assessment_form",
    name: "Assessment Form Workflow",
    description:
      "Discriminated-union state machine governing unsaved, draft, published, in-flight, and discarded player assessments.",
    states: [
      "editing_new",
      "editing_draft",
      "editing_published",
      "saving_draft",
      "publishing",
      "discarding",
      "discarded",
    ],
    invariants: [
      "Only editing_draft may request or confirm discard.",
      "Only editing_new and editing_draft may save a draft; editing_published can only publish updates.",
      "discarded is terminal and ignores all subsequent save, publish, or discard events.",
      "Concurrent mutations are rejected while in saving_draft, publishing, or discarding.",
    ],
    reduce(state, event) {
      switch (event.type) {
        case "CLEAR_NOTICE":
          if (state.kind === "editing_new" || state.kind === "editing_draft" || state.kind === "editing_published") {
            return state.notice === null ? state : { ...state, notice: null }
          }
          return state

        case "SET_NOTICE":
          if (state.kind === "editing_new" || state.kind === "editing_draft" || state.kind === "editing_published") {
            return { ...state, notice: event.notice }
          }
          return state

        case "REQUEST_DISCARD_CONFIRM":
          if (state.kind !== "editing_draft") return state
          return { ...state, confirmingDiscard: true, notice: null }

        case "CANCEL_DISCARD_CONFIRM":
          if (state.kind !== "editing_draft") return state
          return { ...state, confirmingDiscard: false }

        case "START_SAVE_DRAFT":
          if (state.kind === "editing_new") {
            return {
              kind: "saving_draft",
              assessmentId: null,
              expectedPublishedCount: state.expectedPublishedCount,
            }
          }
          if (state.kind === "editing_draft") {
            return {
              kind: "saving_draft",
              assessmentId: state.assessmentId,
              expectedPublishedCount: state.expectedPublishedCount,
            }
          }
          return state

        case "SAVE_DRAFT_SUCCEEDED":
          if (state.kind !== "saving_draft") return state
          return {
            kind: "editing_draft",
            assessmentId: event.assessmentId,
            expectedPublishedCount: state.expectedPublishedCount,
            confirmingDiscard: false,
            notice: event.notice,
          }

        case "SAVE_DRAFT_FAILED":
          if (state.kind !== "saving_draft") return state
          if (event.publishedElsewhere && state.assessmentId) {
            return {
              kind: "editing_published",
              assessmentId: state.assessmentId,
              expectedPublishedCount: state.expectedPublishedCount,
              notice: event.notice,
            }
          }
          return state.assessmentId
            ? {
              kind: "editing_draft",
              assessmentId: state.assessmentId,
              expectedPublishedCount: state.expectedPublishedCount,
              confirmingDiscard: false,
              notice: event.notice,
            }
            : {
              kind: "editing_new",
              expectedPublishedCount: state.expectedPublishedCount,
              notice: event.notice,
            }

        case "START_PUBLISH":
          if (state.kind === "editing_new") {
            return {
              kind: "publishing",
              assessmentId: null,
              wasPublished: false,
              expectedPublishedCount: state.expectedPublishedCount,
            }
          }
          if (state.kind === "editing_draft") {
            return {
              kind: "publishing",
              assessmentId: state.assessmentId,
              wasPublished: false,
              expectedPublishedCount: state.expectedPublishedCount,
            }
          }
          if (state.kind === "editing_published") {
            return {
              kind: "publishing",
              assessmentId: state.assessmentId,
              wasPublished: true,
              expectedPublishedCount: state.expectedPublishedCount,
            }
          }
          return state

        case "PUBLISH_SUCCEEDED":
          if (state.kind !== "publishing") return state
          return {
            kind: "editing_published",
            assessmentId: event.assessmentId,
            expectedPublishedCount: state.wasPublished
              ? state.expectedPublishedCount
              : state.expectedPublishedCount + 1,
            notice: event.notice,
          }

        case "PUBLISH_FAILED": {
          if (state.kind !== "publishing") return state
          const nextCount = event.currentPublishedCount ?? state.expectedPublishedCount
          if ((state.wasPublished || event.publishedElsewhere) && state.assessmentId) {
            return {
              kind: "editing_published",
              assessmentId: state.assessmentId,
              expectedPublishedCount: nextCount,
              notice: event.notice,
            }
          }
          return state.assessmentId
            ? {
              kind: "editing_draft",
              assessmentId: state.assessmentId,
              expectedPublishedCount: nextCount,
              confirmingDiscard: false,
              notice: event.notice,
            }
            : {
              kind: "editing_new",
              expectedPublishedCount: nextCount,
              notice: event.notice,
            }
        }

        case "START_DISCARD":
          if (state.kind !== "editing_draft") return state
          return {
            kind: "discarding",
            assessmentId: state.assessmentId,
            expectedPublishedCount: state.expectedPublishedCount,
          }

        case "DISCARD_SUCCEEDED":
          if (state.kind !== "discarding") return state
          return {
            kind: "discarded",
            notice: event.notice ?? null,
          }

        case "DISCARD_FAILED":
          if (state.kind !== "discarding") return state
          if (event.publishedElsewhere) {
            return {
              kind: "editing_published",
              assessmentId: state.assessmentId,
              expectedPublishedCount: state.expectedPublishedCount,
              notice: event.notice,
            }
          }
          return {
            kind: "editing_draft",
            assessmentId: state.assessmentId,
            expectedPublishedCount: state.expectedPublishedCount,
            confirmingDiscard: false,
            notice: event.notice,
          }

        default:
          return assertNever(event, "Unhandled event in ui.assessment_form")
      }
    },
  })
}

// ---------------------------------------------------------------------------
// 5. Member Directory Focus Machine
//    Used by: components/coach/members/directory/use-member-directory.ts
// ---------------------------------------------------------------------------

export type MemberDirectoryFocusState<Draft, Errors> =
  | { readonly kind: "idle" }
  | { readonly kind: "expanded"; readonly memberId: string }
  | {
    readonly kind: "editing"
    readonly memberId: string
    readonly revision: number
    readonly draft: Draft
    readonly errors: Errors
  }
  | {
    readonly kind: "saving"
    readonly memberId: string
    readonly revision: number
    readonly draft: Draft
    readonly errors: Errors
  }
  | { readonly kind: "reviewing_archive"; readonly memberId: string }
  | { readonly kind: "archiving"; readonly memberId: string }

export type MemberDirectoryFocusEvent<Draft, Errors> =
  | { readonly type: "COLLAPSE" }
  | { readonly type: "EXPAND"; readonly memberId: string }
  | {
    readonly type: "START_EDIT"
    readonly memberId: string
    readonly revision: number
    readonly draft: Draft
    readonly emptyErrors: Errors
  }
  | { readonly type: "UPDATE_DRAFT"; readonly draft: Draft; readonly errors: Errors }
  | { readonly type: "SET_ERRORS"; readonly errors: Errors }
  | { readonly type: "CANCEL_EDIT" }
  | { readonly type: "START_SAVE" }
  | { readonly type: "SAVE_SUCCEEDED" }
  | { readonly type: "SAVE_FAILED"; readonly errors?: Errors }
  | { readonly type: "START_ARCHIVE_REVIEW"; readonly memberId: string }
  | { readonly type: "ARCHIVE_REVIEW_FINISHED" }
  | { readonly type: "START_ARCHIVE"; readonly memberId: string }
  | { readonly type: "ARCHIVE_SUCCEEDED" }
  | { readonly type: "ARCHIVE_FAILED" }

export function createMemberDirectoryFocusMachine<Draft, Errors>(): WorkflowMachine<
  MemberDirectoryFocusState<Draft, Errors>,
  MemberDirectoryFocusEvent<Draft, Errors>
> {
  return defineWorkflowMachine({
    id: "ui.member_directory_focus",
    name: "Member Directory Focus & Edit",
    description:
      "Couples card expansion, profile editing, save in-flight, archive review in-flight, and archive commit in-flight into one discriminated union.",
    states: ["idle", "expanded", "editing", "saving", "reviewing_archive", "archiving"],
    invariants: [
      "editing and saving always carry a non-null memberId, revision, and draft together.",
      "saving, reviewing_archive, and archiving are mutually exclusive and block switching or collapsing the active member.",
      "Editing always belongs to the currently expanded member.",
    ],
    reduce(state, event) {
      const busy = state.kind === "saving"
        || state.kind === "reviewing_archive"
        || state.kind === "archiving"
      switch (event.type) {
        case "COLLAPSE":
          if (busy) return state
          return { kind: "idle" }
        case "EXPAND":
          if (busy) return state
          return { kind: "expanded", memberId: event.memberId }
        case "START_EDIT":
          if (busy) return state
          return {
            kind: "editing",
            memberId: event.memberId,
            revision: event.revision,
            draft: event.draft,
            errors: event.emptyErrors,
          }
        case "UPDATE_DRAFT":
          if (state.kind !== "editing") return state
          return { ...state, draft: event.draft, errors: event.errors }
        case "SET_ERRORS":
          if (state.kind !== "editing") return state
          return { ...state, errors: event.errors }
        case "CANCEL_EDIT":
          if (state.kind !== "editing") return state
          return { kind: "expanded", memberId: state.memberId }
        case "START_SAVE":
          if (state.kind !== "editing") return state
          return {
            kind: "saving",
            memberId: state.memberId,
            revision: state.revision,
            draft: state.draft,
            errors: state.errors,
          }
        case "SAVE_SUCCEEDED":
          if (state.kind !== "saving") return state
          return { kind: "expanded", memberId: state.memberId }
        case "SAVE_FAILED":
          if (state.kind !== "saving") return state
          return {
            kind: "editing",
            memberId: state.memberId,
            revision: state.revision,
            draft: state.draft,
            errors: event.errors ?? state.errors,
          }
        case "START_ARCHIVE_REVIEW":
          if (busy) return state
          return { kind: "reviewing_archive", memberId: event.memberId }
        case "ARCHIVE_REVIEW_FINISHED":
          if (state.kind !== "reviewing_archive") return state
          return { kind: "expanded", memberId: state.memberId }
        case "START_ARCHIVE":
          if (busy) return state
          return { kind: "archiving", memberId: event.memberId }
        case "ARCHIVE_SUCCEEDED":
          if (state.kind !== "archiving") return state
          return { kind: "idle" }
        case "ARCHIVE_FAILED":
          if (state.kind !== "archiving") return state
          return { kind: "expanded", memberId: state.memberId }
        default:
          return assertNever(event, "Unhandled event in ui.member_directory_focus")
      }
    },
  })
}

// ---------------------------------------------------------------------------
// 6. Announcement Composer Workflow Machine
//    Used by: components/coach/announcements/announcement-composer.tsx
// ---------------------------------------------------------------------------

export type AnnouncementComposerState<Publication, Feedback> =
  | { readonly kind: "composing"; readonly feedback: Feedback | null }
  | { readonly kind: "reviewing"; readonly publication: Publication; readonly feedback: Feedback | null }
  | { readonly kind: "publishing"; readonly publication: Publication }
  | { readonly kind: "published"; readonly publication: Publication }

export type AnnouncementComposerEvent<Publication, Feedback> =
  | { readonly type: "OPEN_REVIEW"; readonly publication: Publication }
  | { readonly type: "CANCEL_REVIEW" }
  | { readonly type: "START_PUBLISH" }
  | { readonly type: "PUBLISH_SUCCEEDED" }
  | { readonly type: "PUBLISH_FAILED"; readonly feedback: Feedback }
  | { readonly type: "SET_FEEDBACK"; readonly feedback: Feedback | null }
  | { readonly type: "RESET" }

export function createAnnouncementComposerMachine<Publication, Feedback>(): WorkflowMachine<
  AnnouncementComposerState<Publication, Feedback>,
  AnnouncementComposerEvent<Publication, Feedback>
> {
  return defineWorkflowMachine({
    id: "ui.announcement_composer",
    name: "Announcement Composer & Review",
    description:
      "Lifecycle for composing, reviewing, and publishing a broadcast announcement with idempotent publication metadata.",
    states: ["composing", "reviewing", "publishing", "published"],
    invariants: [
      "reviewing, publishing, and published always carry the prepared publication metadata.",
      "Cancelling review from reviewing returns to composing; cancelling while publishing is ignored.",
      "published is terminal for the current composition until explicitly reset.",
    ],
    reduce(state, event) {
      switch (event.type) {
        case "OPEN_REVIEW":
          if (state.kind !== "composing" && state.kind !== "reviewing") return state
          return { kind: "reviewing", publication: event.publication, feedback: state.feedback }
        case "CANCEL_REVIEW":
          if (state.kind !== "reviewing") return state
          return { kind: "composing", feedback: state.feedback }
        case "START_PUBLISH":
          if (state.kind !== "reviewing") return state
          return { kind: "publishing", publication: state.publication }
        case "PUBLISH_SUCCEEDED":
          if (state.kind !== "reviewing" && state.kind !== "publishing") return state
          return { kind: "published", publication: state.publication }
        case "PUBLISH_FAILED":
          if (state.kind !== "publishing") return state
          return { kind: "composing", feedback: event.feedback }
        case "SET_FEEDBACK":
          if (state.kind === "composing") return { kind: "composing", feedback: event.feedback }
          if (state.kind === "reviewing") {
            return { kind: "reviewing", publication: state.publication, feedback: event.feedback }
          }
          return state
        case "RESET":
          return { kind: "composing", feedback: null }
        default:
          return assertNever(event, "Unhandled event in ui.announcement_composer")
      }
    },
  })
}

// ---------------------------------------------------------------------------
// 7. Financial Corrections Panel Workflow Machine
//    Used by: components/coach/financials/ledger/corrections-panel.tsx
// ---------------------------------------------------------------------------

export type CorrectionTargetState =
  | { readonly kind: "reverse_payment"; readonly paymentId: string }
  | { readonly kind: "reverse_adjustment"; readonly adjustmentId: string }
  | { readonly kind: "manual_credit"; readonly chargeId: string; readonly amount: string }
  | { readonly kind: "manual_debit"; readonly chargeId: string; readonly amount: string }
  | { readonly kind: "void_charge"; readonly chargeId: string }

export type CorrectionMode = CorrectionTargetState["kind"]

export type CorrectionsPanelState<Feedback> = {
  readonly kind: "editing" | "submitting"
  readonly target: CorrectionTargetState
  readonly reason: string
  readonly dirty: boolean
  readonly feedback: Feedback | null
}

export type CorrectionsPanelEvent<Feedback> =
  | {
    readonly type: "SELECT_MODE"
    readonly target: CorrectionTargetState
    readonly markDirty?: boolean
  }
  | { readonly type: "SELECT_TARGET_ID"; readonly id: string }
  | { readonly type: "SET_AMOUNT"; readonly amount: string }
  | { readonly type: "SET_REASON"; readonly reason: string }
  | { readonly type: "SET_FEEDBACK"; readonly feedback: Feedback | null }
  | { readonly type: "START_SUBMIT" }
  | { readonly type: "SUBMIT_SUCCEEDED"; readonly feedback: Feedback }
  | { readonly type: "SUBMIT_FAILED"; readonly feedback: Feedback }

export function createCorrectionsPanelMachine<Feedback>(): WorkflowMachine<
  CorrectionsPanelState<Feedback>,
  CorrectionsPanelEvent<Feedback>
> {
  return defineWorkflowMachine({
    id: "ui.financial_corrections_panel",
    name: "Financial Corrections Panel",
    description:
      "Mode-discriminated correction form state where each correction mode carries only its valid target ID and optional amount.",
    states: ["editing", "submitting"],
    invariants: [
      "Only manual_credit and manual_debit carry an amount field.",
      "Switching modes resets target fields cleanly and clears prior feedback.",
      "Edits are ignored while submitting.",
    ],
    reduce(state, event) {
      switch (event.type) {
        case "SELECT_MODE":
          if (state.kind === "submitting") return state
          return {
            ...state,
            target: event.target,
            dirty: event.markDirty ? true : state.dirty,
            feedback: null,
          }
        case "SELECT_TARGET_ID":
          if (state.kind === "submitting") return state
          switch (state.target.kind) {
            case "reverse_payment":
              return { ...state, target: { kind: "reverse_payment", paymentId: event.id }, dirty: true, feedback: null }
            case "reverse_adjustment":
              return { ...state, target: { kind: "reverse_adjustment", adjustmentId: event.id }, dirty: true, feedback: null }
            case "manual_credit":
              return { ...state, target: { ...state.target, chargeId: event.id }, dirty: true, feedback: null }
            case "manual_debit":
              return { ...state, target: { ...state.target, chargeId: event.id }, dirty: true, feedback: null }
            case "void_charge":
              return { ...state, target: { kind: "void_charge", chargeId: event.id }, dirty: true, feedback: null }
          }
        case "SET_AMOUNT":
          if (state.kind === "submitting") return state
          if (state.target.kind !== "manual_credit" && state.target.kind !== "manual_debit") return state
          return {
            ...state,
            target: { ...state.target, amount: event.amount },
            dirty: true,
            feedback: null,
          }
        case "SET_REASON":
          if (state.kind === "submitting") return state
          return { ...state, reason: event.reason, dirty: true, feedback: null }
        case "SET_FEEDBACK":
          if (state.kind === "submitting") return state
          return { ...state, feedback: event.feedback }
        case "START_SUBMIT":
          if (state.kind === "submitting") return state
          return { ...state, kind: "submitting" }
        case "SUBMIT_SUCCEEDED": {
          if (state.kind !== "submitting") return state
          const clearedTarget: CorrectionTargetState =
            state.target.kind === "manual_credit" || state.target.kind === "manual_debit"
              ? { ...state.target, amount: "" }
              : state.target
          return {
            kind: "editing",
            target: clearedTarget,
            reason: "",
            dirty: false,
            feedback: event.feedback,
          }
        }
        case "SUBMIT_FAILED":
          if (state.kind !== "submitting") return state
          return {
            ...state,
            kind: "editing",
            feedback: event.feedback,
          }
        default:
          return assertNever(event, "Unhandled event in ui.financial_corrections_panel")
      }
    },
  })
}

// ---------------------------------------------------------------------------
// 8. Unsaved-Work History Boundary Machine
//    Used by: components/unsaved-work-guard.tsx
// ---------------------------------------------------------------------------

export type UnsavedWorkBoundaryState =
  | { readonly kind: "idle" }
  | { readonly kind: "armed" }
  | { readonly kind: "releasing_after_clean" }
  | { readonly kind: "committed_navigating"; readonly pendingCallback: (() => void) | null }
  | { readonly kind: "allowing_navigation"; readonly boundaryPresent: boolean }

export type UnsavedWorkBoundaryEvent =
  | { readonly type: "ARM_BOUNDARY" }
  | { readonly type: "BEGIN_RELEASE_AFTER_CLEAN" }
  | { readonly type: "BEGIN_COMMITTED_NAVIGATION"; readonly pendingCallback: (() => void) | null }
  | { readonly type: "ALLOW_NAVIGATION"; readonly keepBoundary?: boolean }
  | { readonly type: "CLEAR_BOUNDARY_DURING_ALLOWANCE" }
  | { readonly type: "POPSTATE_CONSUMED" }
  | { readonly type: "RELEASE_TIMEOUT_EXPIRED" }
  | { readonly type: "ALLOWANCE_EXPIRED" }
  | { readonly type: "DIRTY_BECAME_ACTIVE" }
  | { readonly type: "RESET" }

export const unsavedWorkBoundaryMachine = defineWorkflowMachine<
  UnsavedWorkBoundaryState,
  UnsavedWorkBoundaryEvent
>({
  id: "ui.unsaved_work_boundary",
  name: "Unsaved-Work History Boundary",
  description:
    "Explicit browser history sentinel state machine coordinating pushState guards, popstate confirmations, clean release, and committed navigation callbacks.",
  states: [
    "idle",
    "armed",
    "releasing_after_clean",
    "committed_navigating",
    "allowing_navigation",
  ],
  invariants: [
    "Only one history sentinel entry is pushed per dirty session (ARM_BOUNDARY is idempotent when already armed or allowing_navigation).",
    "A popstate while releasing_after_clean or committed_navigating is consumed silently and settles back to idle.",
    "Re-becoming dirty during releasing_after_clean cancels release and returns to armed without duplicating history entries.",
  ],
  reduce(state, event) {
    switch (event.type) {
      case "RESET":
        return { kind: "idle" }
      case "ARM_BOUNDARY":
        if (state.kind === "armed" || state.kind === "allowing_navigation") return state
        return { kind: "armed" }
      case "BEGIN_RELEASE_AFTER_CLEAN":
        if (state.kind !== "armed") return state
        return { kind: "releasing_after_clean" }
      case "BEGIN_COMMITTED_NAVIGATION":
        return { kind: "committed_navigating", pendingCallback: event.pendingCallback }
      case "ALLOW_NAVIGATION":
        return {
          kind: "allowing_navigation",
          boundaryPresent: event.keepBoundary === true && state.kind === "armed",
        }
      case "CLEAR_BOUNDARY_DURING_ALLOWANCE":
        if (state.kind !== "allowing_navigation") return state
        return { kind: "allowing_navigation", boundaryPresent: false }
      case "POPSTATE_CONSUMED":
        if (state.kind === "releasing_after_clean" || state.kind === "committed_navigating") {
          return { kind: "idle" }
        }
        return state
      case "RELEASE_TIMEOUT_EXPIRED":
        if (state.kind === "releasing_after_clean" || state.kind === "committed_navigating") {
          return { kind: "idle" }
        }
        return state
      case "ALLOWANCE_EXPIRED":
        if (state.kind !== "allowing_navigation") return state
        return state.boundaryPresent ? { kind: "armed" } : { kind: "idle" }
      case "DIRTY_BECAME_ACTIVE":
        if (state.kind === "releasing_after_clean") return { kind: "armed" }
        return state
      default:
        return assertNever(event, "Unhandled event in ui.unsaved_work_boundary")
    }
  },
})

export const ALL_WORKFLOW_MACHINE_METADATA: readonly WorkflowMachineMetadata[] = [
  paymentCommitMachineMetadata,
  refundCommitMachineMetadata,
  holidayCommitMachineMetadata,
  createOnboardingFeePlanMachine<unknown, unknown>().describe(),
  createAsyncLoadMachine<unknown, unknown>({
    id: "ui.async_load",
    name: "Async Load",
    description: "Mutually exclusive idle/loading/ready/failed state for client data fetches.",
  }).describe(),
  createAssessmentFormMachine<unknown>().describe(),
  createMemberDirectoryFocusMachine<unknown, unknown>().describe(),
  createAnnouncementComposerMachine<unknown, unknown>().describe(),
  createCorrectionsPanelMachine<unknown>().describe(),
  unsavedWorkBoundaryMachine.describe(),
]
