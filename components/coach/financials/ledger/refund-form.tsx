"use client"

import { useRef, useState } from "react"
import type { FormEvent } from "react"
import { useRouter } from "next/navigation"

import {
  previewRefundAllocationsAction,
  recordRefundAction,
} from "@/app/coach/financials/actions"
import { InlineNotice } from "@/components/inline-notice"
import { useUnsavedWorkGuard } from "@/components/unsaved-work-guard"
import { describeSaveFailure } from "@/lib/client/network-failure"
import { useWorkflowMachine } from "@/lib/client/use-workflow-machine"
import { formatInr, getAcademyDateKey, parseRupeesToPaise } from "@/lib/format"
import type {
  CoachReceiptView,
  PaymentMethod,
  RefundAllocationPreviewItem,
} from "@/lib/finance/types"
import { createTwoPhaseCommitMachine } from "@/lib/state-machines/workflows"

import {
  createAllocationDraft,
  validateAllocationDraft,
} from "../allocation-draft"
import {
  formatDueDate,
  paymentMethods,
  resultFeedback,
  useIdempotencyKey,
} from "../financials-client-utils"
import styles from "../financials.module.css"
import type { SaveFeedback } from "./save-feedback"

type RefundReview = {
  allocations: RefundAllocationPreviewItem[]
  amountPaise: number
}

const refundCommitMachine = createTwoPhaseCommitMachine<RefundReview, SaveFeedback>({
  id: "ui.refund_commit",
  name: "Refund Preview & Record",
  description: "Two-phase preview-then-record workflow for player refunds.",
})

/*
 * The withdrawal dates the server accepts (withdrawalDateWindow in
 * lib/finance/domain.ts): inside the fee's month, not before it was paid and
 * not after today. Today is the default when it qualifies, else the nearest
 * day that does, so the form does not open on a date it will refuse.
 */
function withdrawalDateLimits(receipt: CoachReceiptView) {
  const today = getAcademyDateKey()
  const earliest = receipt.refundWindow?.earliest ?? receipt.receivedOn
  const latest = receipt.refundWindow?.latest ?? today
  const initial = today < earliest ? earliest : today > latest ? latest : today
  return { earliest, initial, latest }
}

export function RefundForm({ receipt }: { receipt: CoachReceiptView }) {
  const router = useRouter()
  const dateLimits = withdrawalDateLimits(receipt)
  const [amount, setAmount] = useState("")
  const [withdrawalEffectiveOn, setWithdrawalEffectiveOn] = useState(dateLimits.initial)
  const [refundedOn, setRefundedOn] = useState(getAcademyDateKey())
  // Until the coach picks it, the refund date follows today, so a form left
  // open overnight does not record the refund on yesterday.
  const refundedOnChosen = useRef(false)
  const [method, setMethod] = useState<PaymentMethod>(receipt.method)
  const [externalReference, setExternalReference] = useState("")
  const [internalNote, setInternalNote] = useState("")
  const [allocationValues, setAllocationValues] = useState<Record<string, string>>({})
  const [dirty, setDirty] = useState(false)
  const [workflow, send] = useWorkflowMachine(refundCommitMachine, {
    kind: "editing",
    feedback: null,
  })
  const amountRef = useRef<HTMLInputElement>(null)
  const requestKey = useIdempotencyKey()
  const allocationFeedbackId = `refund-allocation-feedback-${receipt.id}`

  const reviewedAmountPaise = workflow.kind === "reviewed" || workflow.kind === "committing"
    ? workflow.review.amountPaise
    : null
  const reviewedAllocations = workflow.kind === "reviewed" || workflow.kind === "committing"
    ? workflow.review.allocations
    : []
  const pending = workflow.kind === "previewing"
    ? "preview"
    : workflow.kind === "committing"
      ? "record"
      : null
  const feedback = workflow.kind === "editing" || workflow.kind === "reviewed"
    ? workflow.feedback
    : null

  const allocationValidation = reviewedAmountPaise === null
    ? null
    : validateAllocationDraft({
        expectedTotalPaise: reviewedAmountPaise,
        limits: reviewedAllocations.map((allocation) => ({
          id: allocation.paymentAllocationId,
          availablePaise: allocation.refundablePaise,
        })),
        values: allocationValues,
      })
  const invalidAllocationId = allocationValidation && !allocationValidation.ok
    ? allocationValidation.fieldId
    : undefined

  useUnsavedWorkGuard({
    isDirty: dirty && pending === null,
    message: "You have an unfinished refund. Leave without saving?",
    scope: `financial-refund-${receipt.id}`,
  })

  function resetMutation() {
    requestKey.reset()
    send({ type: "SET_FEEDBACK", feedback: null })
    setDirty(true)
  }

  function invalidateReview() {
    setAllocationValues({})
    send({ type: "EDIT" })
    requestKey.reset()
    setDirty(true)
  }

  function editAmount(next: string) {
    setAmount(next)
    invalidateReview()
  }

  async function review() {
    if (pending) return
    const amountPaise = parseRupeesToPaise(amount)
    if (amountPaise === null) {
      send({ type: "SET_FEEDBACK", feedback: { message: "Enter a valid refund amount", tone: "error" } })
      amountRef.current?.focus()
      return
    }
    if (reviewedAmountPaise === null && !refundedOnChosen.current) {
      setRefundedOn(getAcademyDateKey())
    }
    send({ type: "START_PREVIEW" })
    try {
      const result = await previewRefundAllocationsAction({
        amountPaise,
        expectedPaymentRevision: receipt.recordRevision,
        paymentId: receipt.id,
        withdrawalEffectiveOn,
      })
      if (!result.ok) {
        send({ type: "PREVIEW_FAILED", feedback: { message: result.message, tone: "error" } })
        if (result.field === "amountPaise") amountRef.current?.focus()
        // Load the receipt as it is now, so the next review is checked against it.
        if (result.code === "BALANCE_CHANGED") router.refresh()
        return
      }
      const suggested = new Map(result.data.allocations.map((allocation) => [
        allocation.paymentAllocationId,
        allocation.amountPaise,
      ]))
      setAllocationValues(createAllocationDraft(result.data.allocations.map((allocation) => ({
        id: allocation.paymentAllocationId,
        amountPaise: suggested.get(allocation.paymentAllocationId) ?? 0,
      }))))
      send({
        type: "PREVIEW_SUCCEEDED",
        review: {
          allocations: result.data.allocations,
          amountPaise: result.data.amountPaise,
        },
      })
      setDirty(true)
    } catch (error) {
      const failure = describeSaveFailure({
        error,
        retained: "Your refund details are still on screen",
        subject: "The refund review",
      })
      send({
        type: "PREVIEW_FAILED",
        feedback: {
          action: failure.signIn,
          message: failure.message,
          offerRetry: failure.offerRetry,
          tone: "error",
        },
      })
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (workflow.kind !== "reviewed" || !allocationValidation?.ok) return
    if (refundedOn < withdrawalEffectiveOn) {
      send({
        type: "SET_FEEDBACK",
        feedback: { message: "The refund date cannot be before the date the member withdrew.", tone: "error" },
      })
      return
    }
    const { allocations: activeAllocations, amountPaise } = workflow.review
    if (!window.confirm(
      `Record a ${formatInr(amountPaise)} refund for ${receipt.receiptReference} and end the fee plan on ${formatDueDate(withdrawalEffectiveOn)}?`,
    )) return

    const reviewedAllocation = activeAllocations[0]
    if (!reviewedAllocation) return
    send({ type: "START_COMMIT" })
    try {
      const result = await recordRefundAction({
        allocations: allocationValidation.allocations.map((allocation) => ({
          amountPaise: allocation.amountPaise,
          paymentAllocationId: allocation.id,
        })),
        amountPaise,
        expectedAgreementRevision: reviewedAllocation.expectedAgreementRevision,
        expectedChargeRevision: reviewedAllocation.expectedChargeRevision,
        expectedPaymentRevision: receipt.recordRevision,
        externalReference: externalReference.trim() || undefined,
        internalNote: internalNote.trim() || undefined,
        method,
        mutationId: requestKey.current(),
        paymentId: receipt.id,
        refundedOn,
        withdrawalEffectiveOn,
      })
      const nextFeedback = resultFeedback(result)
      if (result.ok) {
        requestKey.reset()
        setDirty(false)
        setAmount("")
        setExternalReference("")
        setInternalNote("")
        setAllocationValues({})
        send({ type: "COMMIT_SUCCEEDED", feedback: nextFeedback })
        router.refresh()
      } else if (result.code === "BALANCE_CHANGED") {
        // The review was made against the old receipt or fee: load them as
        // they are now and ask for a fresh review.
        setAllocationValues({})
        send({ type: "COMMIT_FAILED", feedback: nextFeedback, keepReview: false })
        router.refresh()
      } else {
        send({ type: "COMMIT_FAILED", feedback: nextFeedback })
      }
    } catch (error) {
      const failure = describeSaveFailure({
        error,
        retained: "Your refund details are still on screen",
        subject: "The refund",
      })
      send({
        type: "COMMIT_FAILED",
        feedback: {
          action: failure.signIn,
          message: failure.message,
          offerRetry: failure.offerRetry,
          tone: "error",
        },
      })
    }
  }

  return (
    <details className={styles.refundForm}>
      <summary>Record mid-term withdrawal refund</summary>
      <form autoComplete="off" onSubmit={(event) => void submit(event)}>
        <p className={styles.concessionHelp}>
          Use this only when a fully paid member leaves mid-month. The unused-training
          credit and offline refund are recorded together, so no new balance is created.
        </p>
        <div className={styles.fieldRow}>
          <label className={styles.field}>
            <span>Refund amount</span>
            <div className={styles.moneyInput}>
              <span aria-hidden="true">₹</span>
              <input
                ref={amountRef}
                name="refundAmount"
                inputMode="decimal"
                value={amount}
                disabled={Boolean(pending)}
                onChange={(event) => editAmount(event.target.value)}
              />
            </div>
            <small>Enter the coach-approved amount for the unused training period.</small>
          </label>
          <label className={styles.field}>
            <span>Member withdrew on</span>
            <input
              name="withdrawalEffectiveOn"
              type="date"
              min={dateLimits.earliest}
              max={dateLimits.latest}
              value={withdrawalEffectiveOn}
              disabled={Boolean(pending)}
              onChange={(event) => {
                setWithdrawalEffectiveOn(event.target.value)
                invalidateReview()
              }}
            />
          </label>
        </div>

        <div className={styles.fieldRow}>
          <label className={styles.field}>
            <span>Refunded on</span>
            <input
              name="refundedOn"
              type="date"
              min={withdrawalEffectiveOn || receipt.receivedOn}
              max={getAcademyDateKey()}
              value={refundedOn}
              disabled={Boolean(pending)}
              onChange={(event) => {
                refundedOnChosen.current = true
                setRefundedOn(event.target.value)
                resetMutation()
              }}
            />
          </label>
          <label className={styles.field}>
            <span>Refund method</span>
            <select name="refundMethod" value={method} disabled={Boolean(pending)} onChange={(event) => { setMethod(event.target.value as PaymentMethod); resetMutation() }}>
              {paymentMethods.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </label>
        </div>

        <label className={styles.field}>
          <span>Reference <em>Optional</em></span>
          <input name="externalReference" value={externalReference} disabled={Boolean(pending)} onChange={(event) => { setExternalReference(event.target.value); resetMutation() }} />
        </label>

        <label className={styles.field}>
          <span>Internal note <em>Optional</em></span>
          <textarea name="internalNote" rows={2} value={internalNote} disabled={Boolean(pending)} onChange={(event) => { setInternalNote(event.target.value); resetMutation() }} />
        </label>

        {reviewedAmountPaise === null ? (
          <div className={styles.paymentFooter}>
            <InlineNotice action={feedback?.action} className={styles.notice} message={feedback?.message} tone={feedback?.tone} />
            <button className={styles.quietButton} type="button" disabled={Boolean(pending)} onClick={() => void review()}>
              {pending === "preview"
                ? "Reviewing…"
                : feedback?.offerRetry ? "Review refund again" : "Review refund"}
            </button>
          </div>
        ) : (
          <div className={styles.allocationReview}>
            <div className={styles.allocationHeading}>
              <div><span>Refund allocation</span><strong>{formatInr(reviewedAmountPaise)} returned from these fees</strong></div>
              <button type="button" disabled={Boolean(pending)} onClick={() => editAmount(amount)}>Recalculate</button>
            </div>
            <div className={styles.allocationRows}>
              {reviewedAllocations.map((allocation) => (
                <label key={allocation.paymentAllocationId} className={styles.allocationRow}>
                  <span>
                    <strong>{allocation.description}</strong>
                    <small>{allocation.feeReference} · Refundable {formatInr(allocation.refundablePaise)}</small>
                  </span>
                  <span className={styles.allocationInput}>
                    <span aria-hidden="true">₹</span>
                    <input
                      id={`refund-allocation-${allocation.paymentAllocationId}`}
                      name={`refundAllocation.${allocation.paymentAllocationId}`}
                      inputMode="decimal"
                      aria-label={`Refund allocated from ${allocation.description}`}
                      aria-invalid={invalidAllocationId === allocation.paymentAllocationId || undefined}
                      aria-describedby={invalidAllocationId === allocation.paymentAllocationId
                        ? allocationFeedbackId
                        : undefined}
                      value={allocationValues[allocation.paymentAllocationId] ?? "0"}
                      disabled={Boolean(pending)}
                      onChange={(event) => {
                        setAllocationValues((current) => ({ ...current, [allocation.paymentAllocationId]: event.target.value }))
                        resetMutation()
                      }}
                    />
                  </span>
                </label>
              ))}
            </div>
            <div className={styles.paymentFooter}>
              <InlineNotice
                action={feedback?.action}
                className={styles.notice}
                id={allocationFeedbackId}
                message={feedback?.message ?? (allocationValidation && !allocationValidation.ok ? allocationValidation.message : undefined)}
                tone={feedback?.tone ?? (allocationValidation && !allocationValidation.ok ? "error" : undefined)}
              />
              <button className={styles.correctionButton} type="submit" disabled={Boolean(pending) || !allocationValidation?.ok}>
                {pending === "record"
                  ? "Recording…"
                  : feedback?.offerRetry ? "Record refund again" : "Record refund"}
              </button>
            </div>
          </div>
        )}
      </form>
    </details>
  )
}
