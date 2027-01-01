"use server"

import { revalidatePath } from "next/cache"

import {
  approveRegistration,
  rejectRegistration,
  undoRegistrationRejection,
} from "@/lib/auth/account-service"
import { runCoachAction } from "@/lib/actions/coach-session"
import {
  OperationalActionError,
  operationalActionFailure,
  type OperationalActionResult,
  type SessionExpiredFailure,
} from "@/lib/actions/operational-result"
import { requireHeadAdminAction } from "@/lib/auth/current-coach"
import { createAuthMailer } from "@/lib/auth/mailer"
import { writeAuthSecurityEvent } from "@/lib/auth/security-context"
import { getIndiaDateKey } from "@/lib/coach/attendance-rules"
import {
  getCoachCalendarMonthSessionSnapshot,
  getCoachScheduleMutationSnapshot,
} from "@/lib/coach/session-read-models"
import {
  saveStaffAttendanceRecords,
  type StaffAttendanceChange,
} from "@/lib/coach/staff-attendance"
import type {
  ArchiveCoachInput,
  ArchiveCoachResult,
  ArchiveMemberInput,
  ArchiveMemberResult,
  MemberArchiveReview,
  MemberMutationResult,
  UpdateMemberInput,
} from "@/lib/coach/types"
import {
  archiveCoachRecord,
  archiveMemberRecord,
  checkMemberArchiveRecord,
  updateMemberRecord,
} from "@/lib/coach/member-service"
import { isValidDateKey } from "@/lib/date-keys"
import { initializeDatabase } from "@/lib/db/client"
import {
  findScheduledOccurrence,
} from "@/lib/sessions/database"
import {
  markAcademyHolidays,
  previewAcademyHolidays,
  retractAcademyHoliday,
  type HolidayImpact,
} from "@/lib/sessions/holidays"
import {
  cancelSessionOccurrence,
  createSessionSeriesRecords,
  endSessionSeriesRecords,
  previewEndSessionSeries,
  replaceSessionOccurrence,
  saveSessionAttendanceRecords,
  type EndSchedulePreview,
} from "@/lib/sessions/service"
import type {
  CreateSessionSeriesInput,
  SessionAttendanceChange,
} from "@/lib/sessions/types"

/**
 * The bare guard, for the actions this file has not moved onto
 * `runCoachAction` yet. Both attendance registers have moved; the other 11
 * exports here still throw an expiry across the server-action boundary, where
 * React replaces it with a fixed sentence and a digest.
 */
async function requireCoach() {
  return requireHeadAdminAction()
}

function runOperationalAction<T>(operation: () => T): OperationalActionResult<T> {
  try {
    return { ok: true, data: operation() }
  } catch (error) {
    if (error instanceof OperationalActionError) {
      return operationalActionFailure(error)
    }
    throw error
  }
}

/**
 * `/` stays, and the reason is worth recording because the obvious reading says it
 * should not. The homepage reads no academy data on the server -- its fee table is
 * the compile-time `monthlyFeePaise` table in `lib/finance/config.ts`, and its
 * announcements are fetched in the browser from `/api/public/announcements`, which
 * is `force-dynamic` and so never written to the incremental cache. (That endpoint's
 * freshness comes solely from the `s-maxage=60` header
 * it sets on every response; the `revalidatePath("/api/public/announcements")` in
 * `app/coach/announcements/actions.ts` is inert. Do not delete that header believing
 * a revalidation covers it.)
 *
 * But the footer renders `new Date().getFullYear()`, evaluated once at static
 * generation, so something has to expire the page or the copyright line reads a year
 * behind from every 1 January. The first attempt gave the page its own
 * `export const revalidate = 86400` and dropped it from this list. That works for the
 * year and breaks the application: it turns `/` from a fully static route into an ISR
 * one, and the client router then re-prefetches it without settling. Every
 * `<Link href={publicSiteUrl}>` becomes a request that never stops -- there are 13 of
 * them, including in `components/app-shell.tsx` and `components/coach/coach-shell.tsx`,
 * so essentially every page is affected. Measured against the stress fixture:
 * `page.goto("/login", { waitUntil: "networkidle" })` timed out at 60s with the
 * `revalidate` export and passed in 3.5s without it.
 *
 * So the cheap-looking win is not available. One `revalidatePath` on a route that
 * holds no coach-written data is the price of a correct copyright year, and it is far
 * cheaper than the alternative.
 */
function revalidateAcademyData() {
  revalidatePath("/")
  revalidatePath("/coach")
  revalidatePath("/coach/attendance/players/register")
  revalidatePath("/coach/attendance/players/record")
  revalidatePath("/coach/attendance/staff/register")
  revalidatePath("/coach/attendance/adjustments")
  revalidatePath("/coach/calendar")
  revalidatePath("/coach/schedules")
  revalidatePath("/coach/schedules/new")
  revalidatePath("/coach/members")
  revalidatePath("/coach/onboarding")
  revalidatePath("/coach/financials")
  revalidatePath("/player")
  revalidatePath("/player/financials")
  revalidatePath("/player/reports")
}

export async function approveRegistrationAction(
  registrationId: string,
  requestedRole: "player" | "coach",
) {
  const coach = await requireCoach()
  const result = runOperationalAction(() => {
    if (typeof registrationId !== "string" || !registrationId.trim()) {
      throw new OperationalActionError(
        "NOT_FOUND",
        "This registration is no longer pending.",
        "registrationId",
      )
    }
    if (requestedRole !== "player" && requestedRole !== "coach") {
      throw new OperationalActionError(
        "INVALID_INPUT",
        "Choose a valid account type.",
        "requestedRole",
      )
    }
    const approved = approveRegistration(registrationId, coach.subjectId, { requestedRole })
    revalidateAcademyData()
    return approved
  })
  if (!result.ok) return result

  /*
   * The Academy ID is already durably allocated by this point, so a failed
   * notification email must not undo the approval -- it only means the coach
   * has to relay the ID some other way. `notificationDelivered` lets the UI
   * tell them that.
   */
  let notificationDelivered = true
  try {
    if (!result.data.contactEmail) {
      throw new Error("This account has no contact email on file.")
    }
    await createAuthMailer().sendAcademyIdIssued({
      academyId: result.data.academyId,
      fullName: result.data.fullName,
      role: result.data.role,
      to: result.data.contactEmail,
    })
    writeAuthSecurityEvent({
      accountId: result.data.accountId,
      actorAccountId: coach.subjectId,
      eventType: "academy_id_notification_sent",
      outcome: "success",
    })
  } catch {
    notificationDelivered = false
    writeAuthSecurityEvent({
      accountId: result.data.accountId,
      actorAccountId: coach.subjectId,
      eventType: "academy_id_notification_sent",
      metadata: { reason: "email_delivery" },
      outcome: "failure",
    })
  }

  return { ...result, data: { ...result.data, notificationDelivered } }
}

export async function rejectRegistrationAction(registrationId: string) {
  const coach = await requireCoach()
  return runOperationalAction(() => {
    if (typeof registrationId !== "string" || !registrationId.trim()) {
      throw new OperationalActionError(
        "NOT_FOUND",
        "This registration is no longer pending.",
        "registrationId",
      )
    }
    rejectRegistration(registrationId, coach.subjectId)
    revalidateAcademyData()
    return null
  })
}

/** Puts a rejected request back in the review queue. Approving it is still a separate step. */
export async function undoRegistrationRejectionAction(registrationId: string) {
  const coach = await requireCoach()
  return runOperationalAction(() => {
    if (typeof registrationId !== "string" || !registrationId.trim()) {
      throw new OperationalActionError(
        "NOT_FOUND",
        "This request is no longer rejected. Refresh the page to see where it stands.",
        "registrationId",
      )
    }
    undoRegistrationRejection(registrationId, coach.subjectId)
    revalidateAcademyData()
    return null
  })
}

export async function saveMemberAction(
  input: UpdateMemberInput,
): Promise<MemberMutationResult> {
  const coach = await requireCoach()
  const result = updateMemberRecord({
    coachId: coach.subjectId,
    database: initializeDatabase(),
    input,
  })
  if (result.ok) revalidateAcademyData()
  return result
}

export async function archiveMemberAction(
  input: ArchiveMemberInput,
): Promise<ArchiveMemberResult> {
  const coach = await requireCoach()
  const result = archiveMemberRecord({
    coachId: coach.subjectId,
    database: initializeDatabase(),
    input,
  })
  if (result.ok) revalidateAcademyData()
  return result
}

export async function checkMemberArchiveAction(
  input: ArchiveMemberInput,
): Promise<MemberArchiveReview | SessionExpiredFailure> {
  return runCoachAction((coach) => checkMemberArchiveRecord({
    coachId: coach.subjectId,
    database: initializeDatabase(),
    input,
  }))
}

export async function archiveCoachAction(
  input: ArchiveCoachInput,
): Promise<ArchiveCoachResult | SessionExpiredFailure> {
  return runCoachAction((coach) => {
    const result = archiveCoachRecord({
      coachId: coach.subjectId,
      database: initializeDatabase(),
      input,
    })
    if (result.ok) revalidateAcademyData()
    return result
  })
}

export async function saveAttendanceRegisterAction(input: {
  changes: SessionAttendanceChange[]
}) {
  return runCoachAction((coach) => runOperationalAction(() => {
    if (!Array.isArray(input?.changes) || !input.changes.length) return { applied: 0 }
    const db = initializeDatabase()
    const now = new Date()
    const result = saveSessionAttendanceRecords({
      changes: input.changes,
      coachId: coach.subjectId,
      database: db,
      now,
      referenceDate: getIndiaDateKey(now),
    })
    revalidateAcademyData()
    return result
  }))
}

export async function saveStaffAttendanceAction(input: {
  changes: StaffAttendanceChange[]
}) {
  return runCoachAction((coach) => runOperationalAction(() => {
    if (!Array.isArray(input?.changes) || !input.changes.length) {
      return { applied: 0 }
    }
    const result = saveStaffAttendanceRecords({
      changes: input.changes,
      markedByAccountId: coach.subjectId,
      now: new Date(),
    })
    revalidatePath("/coach")
    revalidatePath("/coach/attendance/staff/register")
    // The staff roll call is the first card on the Mark tab.
    revalidatePath("/coach/attendance/players/record")
    return result
  }))
}

export async function createSessionSeriesAction(input: CreateSessionSeriesInput) {
  const coach = await requireCoach()
  return runOperationalAction(() => {
    const db = initializeDatabase()
    const now = new Date()
    const id = createSessionSeriesRecords({
      coachId: coach.subjectId,
      database: db,
      input,
      now,
    })
    revalidateAcademyData()
    return { createdSeriesId: id, ...getCoachScheduleMutationSnapshot() }
  })
}

/** What End schedule would do, for its confirm panel. Changes nothing. */
export async function previewEndSessionSeriesAction(
  seriesId: string,
): Promise<OperationalActionResult<EndSchedulePreview>> {
  const coach = await requireCoach()
  return runOperationalAction(() => previewEndSessionSeries({
    coachId: coach.subjectId,
    database: initializeDatabase(),
    now: new Date(),
    seriesId,
  }))
}

/*
 * End schedule also pauses players, ends or keeps their fee plans and cancels
 * bookings onto the schedule (lib/sessions/service.ts), so the fee screens and
 * the players' records are refreshed along with the academy's sessions.
 */
export async function endSessionSeriesAction(input: { seriesId: string; stopFees: boolean }) {
  const coach = await requireCoach()
  return runOperationalAction(() => {
    const closeout = endSessionSeriesRecords({
      coachId: coach.subjectId,
      database: initializeDatabase(),
      now: new Date(),
      seriesId: input?.seriesId,
      stopFees: input?.stopFees === true,
    })
    revalidateAcademyData()
    revalidatePath("/coach/financials/records")
    revalidatePath("/coach/financials/players/[playerId]", "page")
    return { ...getCoachScheduleMutationSnapshot(), closeout }
  })
}

export async function cancelSessionOccurrenceAction(occurrenceId: string) {
  const coach = await requireCoach()
  return runOperationalAction(() => {
    const now = new Date()
    const sourceOccurrence = findScheduledOccurrence(occurrenceId)
    cancelSessionOccurrence({
      coachId: coach.subjectId,
      database: initializeDatabase(),
      now,
      occurrenceId,
      referenceDate: getIndiaDateKey(now),
    })
    revalidateAcademyData()
    if (!sourceOccurrence) throw new Error("The cancelled session could not be reloaded.")
    return getCoachCalendarMonthSessionSnapshot(sourceOccurrence.occurrenceDate.slice(0, 7))
  })
}

/*
 * Closing a day is the one destructive session action that is allowed to reach
 * backwards, so it is split into a read and a write. The read reports what the
 * closure would touch -- in particular attendance already recorded, which no
 * other cancellation path can ever encounter -- and the coach confirms against
 * it. Preview and apply deliberately do not share a token: a stale preview can
 * miss marks taken since the check (they come back if the holiday is removed),
 * and refusing the write on a changed preview would block a holiday for the
 * sake of a count.
 */
export async function previewAcademyHolidaysAction(
  dateKeys: string[],
): Promise<OperationalActionResult<HolidayImpact>> {
  await requireCoach()
  return runOperationalAction(() => previewAcademyHolidays({
    database: initializeDatabase(),
    dateKeys,
    now: new Date(),
  }))
}

export async function markAcademyHolidaysAction(input: {
  dateKeys: string[]
  label: string
  /** The month on screen; the returned snapshot is that month's. */
  viewMonth?: string
}) {
  const coach = await requireCoach()
  return runOperationalAction(() => {
    const result = markAcademyHolidays({
      coachId: coach.subjectId,
      database: initializeDatabase(),
      dateKeys: input.dateKeys,
      label: input.label,
      now: new Date(),
    })
    revalidateAcademyData()
    const viewMonth = typeof input.viewMonth === "string"
      && isValidDateKey(`${input.viewMonth}-01`)
      ? input.viewMonth
      : (result.closedDates[0] ?? input.dateKeys.slice().sort()[0]).slice(0, 7)
    return {
      ...getCoachCalendarMonthSessionSnapshot(viewMonth),
      ...result,
    }
  })
}

export async function retractAcademyHolidayAction(dateKey: string) {
  const coach = await requireCoach()
  return runOperationalAction(() => {
    const result = retractAcademyHoliday({
      coachId: coach.subjectId,
      database: initializeDatabase(),
      dateKey,
      now: new Date(),
    })
    revalidateAcademyData()
    return {
      ...getCoachCalendarMonthSessionSnapshot(dateKey.slice(0, 7)),
      ...result,
    }
  })
}

export async function replaceSessionOccurrenceAction(input: {
  occurrenceId: string
  dateKey: string
  startTime: string
  durationMinutes: number
  venue: string
}) {
  const coach = await requireCoach()
  return runOperationalAction(() => {
    const sourceOccurrence = findScheduledOccurrence(input.occurrenceId)
    replaceSessionOccurrence({
      ...input,
      coachId: coach.subjectId,
      database: initializeDatabase(),
      now: new Date(),
      referenceDate: getIndiaDateKey(),
    })
    revalidateAcademyData()
    if (!sourceOccurrence) throw new Error("The replaced session could not be reloaded.")
    return getCoachCalendarMonthSessionSnapshot(sourceOccurrence.occurrenceDate.slice(0, 7))
  })
}
