"use client"

import { X } from "lucide-react"
import { useEffect, useRef, useState } from "react"

import { useSessionPortal } from "@/components/coach/coach-portal-provider"
import styles from "@/components/coach/sessions/sessions.module.css"
import { InlineNotice, type ActionFeedback, type InlineNoticeAction } from "@/components/inline-notice"
import { describeSaveFailure } from "@/lib/client/network-failure"
import { useWorkflowMachine } from "@/lib/client/use-workflow-machine"
import { formatDateKey } from "@/lib/format"
import type { HolidayImpact } from "@/lib/sessions/holidays"
import { createTwoPhaseCommitMachine } from "@/lib/state-machines/workflows"

const MAX_DATES = 31

type Feedback = { action?: InlineNoticeAction; message: string; tone: "error" | "info" | "success" }

const holidayCommitMachine = createTwoPhaseCommitMachine<HolidayImpact, Feedback>({
  id: "ui.holiday_commit",
  name: "Holiday Impact Check & Closure",
  description: "Two-phase impact-check-then-close workflow for academy holidays.",
})

/**
 * Every date from `from` to `to` inclusive. A closure is declared over calendar
 * days, not training days -- the academy is shut on the Sunday in the middle of
 * a Diwali block too, even though nothing was scheduled then. Dates with no
 * sessions simply cancel nothing.
 */
export function expandDateRange(from: string, to: string): string[] {
  if (!from || !to || to < from) return []
  const dates: string[] = []
  const cursor = new Date(`${from}T00:00:00.000Z`)
  const last = new Date(`${to}T00:00:00.000Z`)
  while (cursor.getTime() <= last.getTime() && dates.length <= MAX_DATES) {
    dates.push(cursor.toISOString().slice(0, 10))
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return dates
}

export function pluralSessions(count: number) {
  return `${count} ${count === 1 ? "session" : "sessions"}`
}

/**
 * What the closure did, from the saved result rather than the earlier check:
 * sessions can be added or moved between the check and the save.
 */
export function holidayClosedMessage(
  label: string,
  {
    adjustmentsFlaggedForReview,
    cancelledSessions,
    closedDates,
    skippedDates,
  }: {
    adjustmentsFlaggedForReview: number
    cancelledSessions: number
    closedDates: string[]
    skippedDates: string[]
  },
) {
  const name = label.trim().replace(/\s+/gu, " ")
  if (!closedDates.length) {
    return `Nothing changed. ${skippedDates.length === 1 ? "That day was" : "Those days were"} already a holiday.`
  }
  const days = closedDates.length === 1
    ? formatDateKey(closedDates[0])
    : `${closedDates.length} days`
  const parts = [
    `Closed ${days} for ${name}. ${cancelledSessions ? `${pluralSessions(cancelledSessions)} cancelled.` : "No sessions needed cancelling."}`,
  ]
  if (skippedDates.length) {
    parts.push(`${skippedDates.length} ${skippedDates.length === 1 ? "day was" : "days were"} already a holiday and left as ${skippedDates.length === 1 ? "it was" : "they were"}.`)
  }
  if (adjustmentsFlaggedForReview) {
    parts.push(`${adjustmentsFlaggedForReview} make-up${adjustmentsFlaggedForReview === 1 ? " is" : "s are"} waiting for review on Attendance adjustments.`)
  }
  return parts.join(" ")
}

export function HolidayComposer({
  onClose,
  onNotice,
  selectedDate,
  today,
  viewMonth,
}: {
  onClose: () => void
  /** The calendar's own notice: what a saved closure actually did. */
  onNotice: (feedback: ActionFeedback) => void
  selectedDate: string
  today: string
  /** The month the calendar has on screen. */
  viewMonth: string
}) {
  const { markAcademyHolidays, previewAcademyHolidays } = useSessionPortal()
  const fromRef = useRef<HTMLInputElement>(null)
  const labelRef = useRef<HTMLInputElement>(null)
  const [from, setFrom] = useState(selectedDate)
  const [to, setTo] = useState(selectedDate)
  const [label, setLabel] = useState("")
  const [workflow, send] = useWorkflowMachine(holidayCommitMachine, {
    kind: "editing",
    feedback: null,
  })

  const impact = workflow.kind === "reviewed" || workflow.kind === "committing"
    ? workflow.review
    : null
  const busy = workflow.kind === "previewing" || workflow.kind === "committing"
  const feedback = workflow.kind === "editing" || workflow.kind === "reviewed"
    ? workflow.feedback
    : null

  // It opens in place above the day, so focus goes to its first field rather than staying on the link that opened it.
  useEffect(() => {
    fromRef.current?.focus()
  }, [])

  const dates = expandDateRange(from, to)
  const rangeTooLong = dates.length > MAX_DATES
  const rangeInvalid = !from || !to || to < from

  // Any edit invalidates the checked impact, so the confirm button can never
  // apply a closure the coach has not seen the consequences of.
  function editRange(next: { from?: string; to?: string }) {
    if (next.from !== undefined) {
      setFrom(next.from)
      if (to < next.from) setTo(next.from)
    }
    if (next.to !== undefined) setTo(next.to)
    send({ type: "EDIT" })
  }

  async function check() {
    if (busy || rangeInvalid || rangeTooLong) return
    send({ type: "START_PREVIEW" })
    try {
      const result = await previewAcademyHolidays(dates)
      if (!result.ok) {
        send({ type: "PREVIEW_FAILED", feedback: { message: result.message, tone: "error" } })
        return
      }
      send({ type: "PREVIEW_SUCCEEDED", review: result.data })
    } catch (error) {
      const failure = describeSaveFailure({
        error,
        retained: "Your dates are still on screen",
        subject: "The check",
      })
      send({
        type: "PREVIEW_FAILED",
        feedback: { action: failure.signIn, message: failure.message, tone: "error" },
      })
    }
  }

  async function confirm() {
    if (workflow.kind !== "reviewed") return
    if (!label.trim()) {
      send({
        type: "SET_FEEDBACK",
        feedback: { message: "Name the holiday so the register can show it.", tone: "error" },
      })
      labelRef.current?.focus()
      return
    }
    send({ type: "START_COMMIT" })
    try {
      const result = await markAcademyHolidays({ dateKeys: dates, label, viewMonth })
      if (!result.ok) {
        send({
          type: "COMMIT_FAILED",
          feedback: { message: result.message, tone: "error" },
        })
        return
      }
      send({ type: "COMMIT_SUCCEEDED", feedback: null })
      onNotice({ message: holidayClosedMessage(label, result.data), tone: "success" })
      onClose()
    } catch (error) {
      const failure = describeSaveFailure({
        error,
        retained: "Your dates and holiday name are still on screen",
        subject: "The closure",
      })
      send({
        type: "COMMIT_FAILED",
        feedback: { action: failure.signIn, message: failure.message, tone: "error" },
      })
    }
  }

  // While a closure is being saved the panel stays: closing it would not stop
  // the save, and the coach would lose sight of whether it went through.
  function dismiss() {
    if (busy) return
    onClose()
  }

  const closingPast = impact?.dates.some(
    (date) => date.dateKey < today || date.startedSessions > 0,
  ) ?? false
  // Pluralised on the number of DAYS being closed, not on the number of marks
  // or make-ups found. Twenty-four marks on one day is still "this day".
  const dayWord = impact && impact.totals.datesToClose === 1 ? "this day" : "these days"
  const warnings = impact
    ? [
      impact.totals.attendanceMarks > 0 && {
        key: "attendance",
        title: `Attendance is already recorded on ${dayWord}`,
        body: `${impact.totals.attendanceMarks} mark${impact.totals.attendanceMarks === 1 ? "" : "s"} across ${impact.totals.attendancePlayers} player${impact.totals.attendancePlayers === 1 ? "" : "s"} will stop counting towards attendance. The marks are kept, so removing the holiday restores them.`,
      },
      impact.totals.makeUpCompletions > 0 && {
        key: "makeups",
        title: `${impact.totals.makeUpCompletions} make-up session${impact.totals.makeUpCompletions === 1 ? " was" : "s were"} completed on ${dayWord}`,
        body: "Those players are still credited for the session they originally missed. Each will be flagged for review on the Attendance adjustments screen so you can decide.",
      },
    ].filter((warning): warning is { key: string; title: string; body: string } => Boolean(warning))
    : []

  return (
    <section
      className={styles.sheet}
      aria-labelledby="holiday-composer-title"
      onKeyDown={(event) => {
        if (event.key === "Escape") dismiss()
      }}
    >
      <div className={styles.sheetHead}>
        <h2 id="holiday-composer-title">Mark a holiday</h2>
        <button type="button" onClick={dismiss} disabled={busy} aria-label="Close holiday panel">
          <X aria-hidden="true" />
        </button>
      </div>

      <div className={styles.sheetBody}>
        <div className={styles.three}>
          <label className={styles.field}>
            <span>First day</span>
            <input
              ref={fromRef}
              name="holidayFrom"
              type="date"
              value={from}
              disabled={busy}
              onChange={(event) => editRange({ from: event.target.value })}
            />
          </label>
          <label className={styles.field}>
            <span>Last day</span>
            <input
              name="holidayTo"
              type="date"
              value={to}
              min={from}
              disabled={busy}
              onChange={(event) => editRange({ to: event.target.value })}
            />
          </label>
          <label className={styles.field}>
            <span>Name</span>
            <input
              ref={labelRef}
              name="holidayLabel"
              value={label}
              maxLength={60}
              placeholder="Diwali"
              disabled={busy}
              onChange={(event) => {
                setLabel(event.target.value)
                send({ type: "SET_FEEDBACK", feedback: null })
              }}
            />
          </label>
        </div>

        <p className={styles.help}>
          {rangeInvalid
            ? "Choose a last day on or after the first day."
            : rangeTooLong
              ? `Close at most ${MAX_DATES} days at a time.`
              : dates.length === 1
                ? `${formatDateKey(dates[0], { year: "numeric" })}. Every session that day is cancelled. Nobody is marked absent, and fees don’t change.`
                : `${dates.length} days, ${formatDateKey(dates[0])} to ${formatDateKey(dates[dates.length - 1], { year: "numeric" })}. Every session on these days is cancelled. Nobody is marked absent, and fees don’t change.`}
        </p>

        {impact ? (
          <div className={styles.impact}>
            <h3>
              {impact.totals.datesToClose === 0
                ? "Nothing left to close"
                : `Closing ${impact.totals.datesToClose} day${impact.totals.datesToClose === 1 ? "" : "s"} cancels ${pluralSessions(impact.totals.scheduledSessions)}`}
            </h3>
            {impact.totals.datesAlreadyClosed > 0 ? (
              <p>
                {impact.totals.datesAlreadyClosed} of these days {impact.totals.datesAlreadyClosed === 1 ? "is" : "are"} already
                a holiday and will be left as {impact.totals.datesAlreadyClosed === 1 ? "it is" : "they are"}.
              </p>
            ) : null}
            {closingPast ? (
              <p>
                This closure covers sessions that have already run. That is allowed, and it
                is why the checks below matter.
              </p>
            ) : null}

            {warnings.length ? (
              <ul>
                {warnings.map((warning) => (
                  <li key={warning.key} className={styles.warning}>
                    <strong>{warning.title}</strong>
                    {warning.body}
                  </li>
                ))}
              </ul>
            ) : impact.totals.datesToClose > 0 ? (
              <p>
                No attendance has been recorded on {dayWord}, so nothing is being undone.
              </p>
            ) : null}

            <ul className={styles.dates}>
              {impact.dates.map((date) => (
                <li key={date.dateKey}>
                  <span>{formatDateKey(date.dateKey)}</span>
                  <strong>
                    {date.existingHolidayLabel
                      ? `Already a holiday — ${date.existingHolidayLabel}`
                      : date.scheduledSessions
                        ? pluralSessions(date.scheduledSessions)
                        : "No sessions"}
                  </strong>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <InlineNotice action={feedback?.action} message={feedback?.message} tone={feedback?.tone} reserveSpace={false} />

        <div className={styles.actions}>
          <button className={styles.button} type="button" onClick={onClose} disabled={busy}>Cancel</button>
          {impact ? (
            <button
              className={styles.primary}
              type="button"
              onClick={() => void confirm()}
              disabled={busy || impact.totals.datesToClose === 0}
            >
              {workflow.kind === "committing" ? "Closing…" : label.trim() ? `Close the academy for ${label.trim()}` : "Close the academy"}
            </button>
          ) : (
            <button
              className={styles.primary}
              type="button"
              onClick={() => void check()}
              disabled={busy || rangeInvalid || rangeTooLong}
            >
              {workflow.kind === "previewing" ? "Checking…" : "Check what this closes"}
            </button>
          )}
        </div>
      </div>
    </section>
  )
}
