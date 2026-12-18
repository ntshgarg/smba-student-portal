"use client"

import { useRouter } from "next/navigation"
import { useEffect, useRef, useState } from "react"
import type { FormEvent } from "react"

import {
  applyChargeAdjustmentAction,
  reverseChargeAdjustmentAction,
  reversePaymentAction,
  type FinanceActionResult,
  voidChargeAction,
} from "@/app/coach/financials/actions"
import { InlineNotice } from "@/components/inline-notice"
import { useUnsavedWorkGuard } from "@/components/unsaved-work-guard"
import { describeSaveFailure } from "@/lib/client/network-failure"
import { useWorkflowMachine } from "@/lib/client/use-workflow-machine"
import { formatInr, parseRupeesToPaise } from "@/lib/format"
import {
  createCorrectionsPanelMachine,
  type CorrectionMode,
  type CorrectionTargetState,
} from "@/lib/state-machines/workflows"

import {
  formatDueDate,
  resultFeedback,
  useIdempotencyKey,
} from "../financials-client-utils"
import styles from "../fees.module.css"
import type { PlayerFinancialLedgerView } from "../types"
import type { SaveFeedback } from "./save-feedback"

type CorrectionFeedback = SaveFeedback & {
  field?: "amount" | "reason"
}

const correctionsPanelMachine = createCorrectionsPanelMachine<CorrectionFeedback>()

export function CorrectionsPanel({
  ledger,
  startCharge,
}: {
  ledger: PlayerFinancialLedgerView
  /** "Correct this fee" on a fee card: start on that fee. A new object each press. */
  startCharge?: { chargeId: string } | null
}) {
  const router = useRouter()
  const activeCharges = ledger.charges.filter((charge) => charge.status !== "void")
  const receipts = ledger.management.receipts.filter((receipt) => (
    receipt.lifecycle === "recorded"
    && !receipt.refunds.some((refund) => refund.lifecycle === "recorded")
  ))
  const adjustments = activeCharges.flatMap((charge) => charge.adjustments
    .filter((adjustment) => (
      adjustment.canReverse
      && !adjustment.reversed
      && adjustment.kind !== "concession_credit"
    ))
    .map((adjustment) => ({ adjustment, charge })))
  const voidableCharges = activeCharges.filter((charge) => charge.canVoid)
  const [workflow, send] = useWorkflowMachine(correctionsPanelMachine, () => ({
    kind: "editing" as const,
    target: { kind: "manual_credit" as const, chargeId: activeCharges[0]?.id ?? "", amount: "" },
    reason: "",
    dirty: false,
    feedback: null,
  }))
  const mode = workflow.target.kind
  const pending = workflow.kind === "submitting"
  const { dirty, feedback, reason } = workflow
  const amount = workflow.target.kind === "manual_credit" || workflow.target.kind === "manual_debit"
    ? workflow.target.amount
    : ""
  // A corrected record leaves these lists. The box then shows the first one
  // left, so that is the one the correction must act on, not the one just fixed.
  const chargeChoices = mode === "void_charge" ? voidableCharges : activeCharges
  const pickedChargeId = workflow.target.kind === "manual_credit"
    || workflow.target.kind === "manual_debit"
    || workflow.target.kind === "void_charge"
    ? workflow.target.chargeId
    : ""
  const pickedPaymentId = workflow.target.kind === "reverse_payment" ? workflow.target.paymentId : ""
  const pickedAdjustmentId = workflow.target.kind === "reverse_adjustment" ? workflow.target.adjustmentId : ""
  const chargeId = chargeChoices.some((charge) => charge.id === pickedChargeId)
    ? pickedChargeId
    : chargeChoices[0]?.id ?? ""
  const paymentId = receipts.some((receipt) => receipt.id === pickedPaymentId)
    ? pickedPaymentId
    : receipts[0]?.id ?? ""
  const adjustmentId = adjustments.some(({ adjustment }) => adjustment.id === pickedAdjustmentId)
    ? pickedAdjustmentId
    : adjustments[0]?.adjustment.id ?? ""
  const chargeRef = useRef<HTMLSelectElement>(null)
  // A press of "Correct this fee" starts the form on that fee. The fee picker
  // shows for these kinds only, and a void needs a fee that can be voided.
  const [seenStart, setSeenStart] = useState<typeof startCharge>(null)
  if (startCharge !== seenStart) {
    setSeenStart(startCharge)
    if (startCharge) {
      const voidable = voidableCharges.some((charge) => charge.id === startCharge.chargeId)
      const nextTarget: CorrectionTargetState = workflow.target.kind === "manual_debit"
        ? { kind: "manual_debit", chargeId: startCharge.chargeId, amount: workflow.target.amount }
        : workflow.target.kind === "void_charge" && voidable
          ? { kind: "void_charge", chargeId: startCharge.chargeId }
          : {
            kind: "manual_credit",
            chargeId: startCharge.chargeId,
            amount: workflow.target.kind === "manual_credit" ? workflow.target.amount : "",
          }
      send({ type: "SELECT_MODE", target: nextTarget })
    }
  }
  useEffect(() => {
    if (startCharge) window.requestAnimationFrame(() => chargeRef.current?.focus())
  }, [startCharge])
  const reasonRef = useRef<HTMLTextAreaElement>(null)
  const amountRef = useRef<HTMLInputElement>(null)
  const requestKey = useIdempotencyKey()
  // After a save whose reply was lost, the same key goes with an edited retry,
  // so a credit or charge that did save cannot be saved a second time.
  const keepKey = useRef(false)
  const feedbackId = `correction-feedback-${ledger.playerId}`
  const invalidField = feedback?.tone === "error" ? feedback.field : undefined

  useUnsavedWorkGuard({
    isDirty: dirty && !pending,
    message: "You have an unfinished financial correction. Leave without saving?",
    scope: `financial-correction-${ledger.playerId}`,
  })

  function resetKeyIfAllowed() {
    if (!keepKey.current) requestKey.reset()
  }

  function defaultTargetForMode(nextMode: CorrectionMode): CorrectionTargetState {
    switch (nextMode) {
      case "reverse_payment":
        return { kind: "reverse_payment", paymentId: receipts[0]?.id ?? "" }
      case "reverse_adjustment":
        return { kind: "reverse_adjustment", adjustmentId: adjustments[0]?.adjustment.id ?? "" }
      case "void_charge":
        return { kind: "void_charge", chargeId: voidableCharges[0]?.id ?? "" }
      case "manual_credit":
        return { kind: "manual_credit", chargeId, amount }
      case "manual_debit":
        return { kind: "manual_debit", chargeId, amount }
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    if (!reason.trim()) {
      send({ type: "SET_FEEDBACK", feedback: { field: "reason", message: "Add a reason for this correction", tone: "error" } })
      reasonRef.current?.focus()
      return
    }

    // The amount has to be checked before the confirmation, otherwise the coach
    // approves a correction and only then learns the amount was unusable.
    const isManualAdjustment = mode === "manual_credit" || mode === "manual_debit"
    const adjustmentAmountPaise = isManualAdjustment ? parseRupeesToPaise(amount) : 0
    if (adjustmentAmountPaise === null) {
      send({ type: "SET_FEEDBACK", feedback: { field: "amount", message: "Enter a valid adjustment amount", tone: "error" } })
      amountRef.current?.focus()
      return
    }

    const confirmed = window.confirm(
      mode === "reverse_payment"
        ? "Reverse this recorded payment? The original record will remain in the audit history."
        : mode === "reverse_adjustment"
          ? "Reverse this adjustment? The original record will remain in the audit history."
          : mode === "void_charge"
            ? "Void this charge? The original record will remain in the audit history."
            : "Apply this adjustment to the selected charge?",
    )
    if (!confirmed) return

    send({ type: "START_SUBMIT" })
    try {
      let result: FinanceActionResult
      if (mode === "reverse_payment") {
        result = await reversePaymentAction({
          idempotencyKey: requestKey.current(),
          paymentId,
          reason: reason.trim(),
        })
      } else if (mode === "reverse_adjustment") {
        result = await reverseChargeAdjustmentAction({
          adjustmentId,
          idempotencyKey: requestKey.current(),
          reason: reason.trim(),
        })
      } else if (mode === "void_charge") {
        const charge = voidableCharges.find((item) => item.id === chargeId)
        if (!charge) {
          send({ type: "SUBMIT_FAILED", feedback: { message: "This charge cannot be voided", tone: "error" } })
          return
        }
        result = await voidChargeAction({
          chargeId,
          expectedChargeRevision: charge.revision,
          idempotencyKey: requestKey.current(),
          reason: reason.trim(),
        })
      } else {
        result = await applyChargeAdjustmentAction({
          amountPaise: adjustmentAmountPaise,
          chargeId,
          idempotencyKey: requestKey.current(),
          kind: mode,
          reason: reason.trim(),
        })
      }

      keepKey.current = false
      if (!result.ok && result.code === "IDEMPOTENCY_CONFLICT") {
        requestKey.reset()
        send({
          type: "SUBMIT_FAILED",
          feedback: {
            message: "Your earlier correction was saved before the connection dropped. Check the record before adding another.",
            tone: "error",
          },
        })
        router.refresh()
        return
      }
      const nextFeedback = resultFeedback(result)
      if (result.ok) {
        requestKey.reset()
        send({ type: "SUBMIT_SUCCEEDED", feedback: nextFeedback })
        router.refresh()
      } else {
        send({ type: "SUBMIT_FAILED", feedback: nextFeedback })
        if (result.code === "BALANCE_CHANGED") {
          // Load the fee as it is now, so the next try is checked against it.
          router.refresh()
        }
      }
    } catch (error) {
      const failure = describeSaveFailure({
        error,
        retained: "Your correction details are still on screen",
        subject: "The correction",
      })
      keepKey.current = true
      send({
        type: "SUBMIT_FAILED",
        feedback: {
          action: failure.signIn,
          message: failure.message,
          offerRetry: failure.offerRetry,
          tone: "error",
        },
      })
    }
  }

  if (!activeCharges.length) return null

  const kinds: Array<{ disabled: boolean; label: string; value: CorrectionMode }> = [
    { disabled: false, label: "Apply credit", value: "manual_credit" },
    { disabled: false, label: "Apply additional charge", value: "manual_debit" },
    { disabled: !receipts.length, label: "Reverse payment", value: "reverse_payment" },
    { disabled: !adjustments.length, label: "Reverse adjustment", value: "reverse_adjustment" },
    { disabled: !voidableCharges.length, label: "Void charge", value: "void_charge" },
  ]

  return (
    <form autoComplete="off" onSubmit={(event) => void submit(event)}>
      <fieldset className={styles.q}>
        <legend>What needs correcting</legend>
        <div className={styles.methods}>
          {kinds.map((kind) => (
            <label key={kind.value} data-disabled={kind.disabled || undefined}>
              <input
                checked={mode === kind.value}
                disabled={pending || kind.disabled}
                name="correctionType"
                type="radio"
                value={kind.value}
                onChange={() => {
                  send({ type: "SELECT_MODE", target: defaultTargetForMode(kind.value), markDirty: true })
                  resetKeyIfAllowed()
                }}
              />
              {kind.label}
            </label>
          ))}
        </div>
      </fieldset>

      <div className={`${styles.q} ${styles.two}`}>
        {mode === "reverse_payment" ? (
          <label className={styles.q}>
            <span>Recorded payment</span>
            <select name="paymentId" value={paymentId} disabled={pending} onChange={(event) => { send({ type: "SELECT_TARGET_ID", id: event.target.value }); resetKeyIfAllowed() }}>
              {receipts.map((receipt) => (
                <option key={receipt.id} value={receipt.id}>
                  {formatInr(receipt.amountPaise)} · {receipt.receiptReference} · {formatDueDate(receipt.receivedOn)}
                </option>
              ))}
            </select>
          </label>
        ) : mode === "reverse_adjustment" ? (
          <label className={styles.q}>
            <span>Recorded adjustment</span>
            <select name="adjustmentId" value={adjustmentId} disabled={pending} onChange={(event) => { send({ type: "SELECT_TARGET_ID", id: event.target.value }); resetKeyIfAllowed() }}>
              {adjustments.map(({ adjustment, charge }) => (
                <option key={adjustment.id} value={adjustment.id}>
                  {adjustment.kind.replaceAll("_", " ")} · {formatInr(adjustment.amountPaise)} · {charge.feeReference}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label className={styles.q}>
            <span>Charge</span>
            <select ref={chargeRef} name="chargeId" value={chargeId} disabled={pending} onChange={(event) => { send({ type: "SELECT_TARGET_ID", id: event.target.value }); resetKeyIfAllowed() }}>
              {chargeChoices.map((charge) => (
                <option key={charge.id} value={charge.id}>{charge.description} · {charge.feeReference}</option>
              ))}
            </select>
          </label>
        )}

        {mode === "manual_credit" || mode === "manual_debit" ? (
          <label className={styles.q}>
            <span>Amount (₹)</span>
            <input name="amount" ref={amountRef} inputMode="decimal" value={amount} disabled={pending} aria-invalid={invalidField === "amount" || undefined} aria-describedby={invalidField === "amount" ? feedbackId : undefined} onChange={(event) => { send({ type: "SET_AMOUNT", amount: event.target.value }); resetKeyIfAllowed() }} />
          </label>
        ) : null}
      </div>

      <label className={styles.q}>
        <span>Reason</span>
        <textarea name="reason" ref={reasonRef} rows={3} value={reason} disabled={pending} aria-invalid={invalidField === "reason" || undefined} aria-describedby={invalidField === "reason" ? feedbackId : undefined} onChange={(event) => { send({ type: "SET_REASON", reason: event.target.value }); resetKeyIfAllowed() }} />
      </label>
      <p className={styles.note}>Use corrections only when a recorded fee or payment needs to be reconciled. Nothing is deleted.</p>

      <InlineNotice action={feedback?.action} id={feedbackId} message={feedback?.message} reserveSpace={false} tone={feedback?.tone} />
      <div className={styles.actions}>
        <button className={styles.primary} type="submit" disabled={pending || (mode === "reverse_payment" && !paymentId) || (mode === "reverse_adjustment" && !adjustmentId) || (mode === "void_charge" && !chargeId)}>
          {pending ? "Saving…" : feedback?.offerRetry ? "Apply correction again" : "Apply correction"}
        </button>
      </div>
    </form>
  )
}
