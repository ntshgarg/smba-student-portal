import "server-only"

import { and, eq, isNull, sql } from "drizzle-orm"

import { requireHeadAdminAccess } from "@/lib/auth/coach-access"
import {
  formatAcademyId,
  identityNameParts,
  normalizeFullName,
  normalizedNameKey,
} from "@/lib/auth/identity"
import { normalizeEmailAddress, registrationSubjectKey } from "@/lib/auth/recovery-service"
import { writeAuthSecurityEvent } from "@/lib/auth/security-context"
import { academyToday } from "@/lib/clock"
import type {
  ArchiveCoachInput,
  ArchiveCoachResult,
  ArchiveMemberBlocker,
  ArchiveMemberInput,
  ArchiveMemberResult,
  MemberArchiveReview,
  MemberField,
  MemberMutationResult,
  PlayerMemberRecord,
  UpdateMemberInput,
} from "@/lib/coach/types"
import type { SmbaDatabaseExecutor, SmbaDatabase } from "@/lib/db/client"
import {
  academyIdAllocations,
  accounts,
  authCredentialStates,
  authMethods,
  authPinCredentials,
  authRuntimeSessions,
  authSessions,
  authVerifications,
  coachProfiles,
  playerEnrollments,
  sessionAssignments,
  sessionSeries,
  trainingChanges,
} from "@/lib/db/schema"
import { readFirstUnissuedMonth, readPlayerFinancialCloseoutState } from "@/lib/finance/service"
import { getAcademyDateKey } from "@/lib/format"
import { loadOpenPlaces } from "@/lib/sessions/open-places"
import { formatTermDate, playerTrainingStatus } from "@/lib/sessions/term"
import type { TrainingBatch, TrainingProgramme } from "@/lib/sessions/types"
import {
  type AcademyPlan,
  academyPlanIsValid,
} from "@/lib/training/academy-plans"
import { onboardingFinished } from "@/lib/coach/onboarding"

const TRAINING_LEVELS = ["Beginner", "Intermediate", "Advanced", "Adult", "Elite"] as const
const TRAINING_BATCHES = ["Weekday", "Weekend"] as const
const ACADEMY_PLANS = [
  "weekday-3-day",
  "weekday-4-day",
  "weekday-5-day",
  "weekend-standard",
] as const
const CONTACT_RELATIONSHIPS = ["Parent", "Guardian", "Self", "Other"] as const
const MAX_PHONE_INPUT_LENGTH = 32

type ValidatedMemberUpdate = {
  academyPlan: AcademyPlan | null
  batch: TrainingBatch | null
  contactName: string | null
  contactPhone: string | null
  contactRelationship: string | null
  fullName: string
  level: TrainingProgramme | null
}

function memberFailure(
  code: Exclude<MemberMutationResult, { ok: true }>["code"],
  message: string,
  fieldErrors?: Partial<Record<MemberField, string>>,
): MemberMutationResult {
  return { ok: false, code, message, ...(fieldErrors ? { fieldErrors } : {}) }
}

function textValue(value: unknown) {
  return typeof value === "string" ? value.trim() : null
}

function validateMemberUpdate(input: UpdateMemberInput):
  | { ok: true; value: ValidatedMemberUpdate }
  | { ok: false; result: MemberMutationResult } {
  const fieldErrors: Partial<Record<MemberField, string>> = {}

  const fullNameInput = textValue(input.profile?.fullName)
  const fullName = fullNameInput === null ? "" : normalizeFullName(fullNameInput)
  if (fullName.length < 2 || fullName.length > 80) {
    fieldErrors.fullName = "Enter a player name between 2 and 80 characters."
  }

  const rawLevel = input.training?.level as unknown
  const rawBatch = input.training?.batch as unknown
  const rawAcademyPlan = input.training?.academyPlan as unknown
  const level = rawLevel === "Assessment pending"
    ? null
    : TRAINING_LEVELS.includes(rawLevel as typeof TRAINING_LEVELS[number])
      ? rawLevel as TrainingProgramme
      : undefined
  const batch = rawBatch === "Assessment pending"
    ? null
    : TRAINING_BATCHES.includes(rawBatch as typeof TRAINING_BATCHES[number])
      ? rawBatch as TrainingBatch
      : undefined
  const academyPlan = rawAcademyPlan === null
    ? null
    : ACADEMY_PLANS.includes(rawAcademyPlan as typeof ACADEMY_PLANS[number])
      ? rawAcademyPlan as AcademyPlan
      : undefined

  if (level === undefined) fieldErrors.level = "Choose a valid training level."
  if (batch === undefined) fieldErrors.batch = "Choose Weekday or Weekend."
  if (academyPlan === undefined) fieldErrors.academyPlan = "Choose a valid Academy Plan."

  if (level !== undefined && batch !== undefined && ((level === null) !== (batch === null))) {
    fieldErrors.level = "Choose both the player’s level and batch, or leave both pending."
    fieldErrors.batch = "Choose both the player’s level and batch, or leave both pending."
  }
  if (level === null && batch === null && academyPlan !== null && academyPlan !== undefined) {
    fieldErrors.academyPlan = "Set the level and batch before choosing an Academy Plan."
  }
  if (level && batch && academyPlan !== undefined
    && !academyPlanIsValid(academyPlan, level, batch)) {
    fieldErrors.academyPlan = "Choose an Academy Plan that matches the player’s level and batch."
  }

  const primaryContact = input.profile?.primaryContact as unknown
  const contactObject = primaryContact && typeof primaryContact === "object"
    ? primaryContact as Record<string, unknown>
    : null
  const contactNameValue = textValue(contactObject?.name)
  const contactRelationshipValue = textValue(contactObject?.relationship)
  const contactPhoneValue = textValue(contactObject?.phone)
  if (primaryContact !== undefined && !contactObject) {
    fieldErrors["primaryContact.name"] = "Review the primary contact details."
  }
  const contactName = contactNameValue === null ? "" : normalizeFullName(contactNameValue)
  const contactRelationship = contactRelationshipValue ?? ""
  const contactPhone = contactPhoneValue ?? ""
  const hasContact = Boolean(contactName || contactRelationship || contactPhone)
  if (hasContact) {
    // Approval copies only the registration mobile, so a number alone must still save.
    const phoneOnly = !contactName && !contactRelationship
    if (!phoneOnly && (contactName.length < 2 || contactName.length > 80)) {
      fieldErrors["primaryContact.name"] = "Enter a contact name between 2 and 80 characters."
    }
    if (!phoneOnly && !CONTACT_RELATIONSHIPS.includes(
      contactRelationship as typeof CONTACT_RELATIONSHIPS[number],
    )) {
      fieldErrors["primaryContact.relationship"] = "Choose Parent, Guardian, Self or Other."
    }
    const phoneDigits = contactPhone.replace(/\D/gu, "")
    const phoneCharactersAreValid = /^[+\d().\-\s]+$/u.test(contactPhone)
    if (contactPhone.length > MAX_PHONE_INPUT_LENGTH
      || phoneDigits.length < 10
      || phoneDigits.length > 15
      || !phoneCharactersAreValid) {
      fieldErrors["primaryContact.phone"] = "Enter a phone number containing 10 to 15 digits."
    }
  }

  if (Object.keys(fieldErrors).length) {
    return {
      ok: false,
      result: memberFailure(
        "VALIDATION",
        "Review the highlighted member details.",
        fieldErrors,
      ),
    }
  }

  return {
    ok: true,
    value: {
      academyPlan: academyPlan as AcademyPlan | null,
      batch: batch as TrainingBatch | null,
      contactName: hasContact ? contactName : null,
      contactPhone: hasContact ? contactPhone : null,
      contactRelationship: hasContact ? contactRelationship : null,
      fullName,
      level: level as TrainingProgramme | null,
    },
  }
}

export function readCanonicalPlayerRecord(
  database: SmbaDatabaseExecutor,
  memberId: string,
  today = academyToday(),
): PlayerMemberRecord | null {
  const row = database.select({
    activatedAt: authCredentialStates.activatedAt,
    academyIdSerial: academyIdAllocations.serial,
    academyPlan: playerEnrollments.academyPlan,
    ageGroup: playerEnrollments.ageGroup,
    batch: playerEnrollments.batch,
    contactName: playerEnrollments.primaryContactName,
    contactPhone: playerEnrollments.primaryContactPhone,
    contactRelationship: playerEnrollments.primaryContactRelationship,
    fullName: accounts.fullName,
    id: accounts.id,
    approvedAt: accounts.approvedAt,
    onboardingCompletedAt: playerEnrollments.onboardingCompletedAt,
    requestedAt: accounts.createdAt,
    trainingStartOn: playerEnrollments.trainingStartOn,
    trainingStartConfirmedAt: playerEnrollments.trainingStartConfirmedAt,
    level: playerEnrollments.level,
    recordRevision: playerEnrollments.recordRevision,
    status: playerEnrollments.status,
  }).from(accounts)
    .innerJoin(playerEnrollments, eq(playerEnrollments.accountId, accounts.id))
    .innerJoin(academyIdAllocations, eq(academyIdAllocations.accountId, accounts.id))
    .leftJoin(authCredentialStates, eq(authCredentialStates.accountId, accounts.id))
    .where(and(
      eq(accounts.id, memberId),
      eq(accounts.role, "player"),
      eq(accounts.approvalStatus, "approved"),
      isNull(accounts.archivedAt),
    ))
    .get()
  if (!row) return null

  // The same rule as the directory read (lib/coach/database.ts), so a saved
  // edit cannot turn a term-finished player back into an "active" one.
  const openPlaces = loadOpenPlaces(database, [memberId]).get(memberId) ?? []
  const activeSessionIds = openPlaces.map((place) => place.seriesId)
  const { status, termFinishedOn } = playerTrainingStatus({
    enrollmentStatus: row.status,
    openPlaces,
    today,
  })

  return {
    member: {
      id: row.id,
      role: "player",
      academyId: formatAcademyId(row.academyIdSerial),
      activatedAt: row.activatedAt?.toISOString() ?? null,
      approvedAt: row.approvedAt?.toISOString() ?? null,
      fullName: row.fullName,
      initials: identityNameParts(row.fullName).initials,
      onboardingCompletedAt: row.onboardingCompletedAt?.toISOString() ?? null,
      requestedAt: row.requestedAt.toISOString(),
      trainingStartOn: row.trainingStartOn,
      trainingStartConfirmedAt: row.trainingStartConfirmedAt?.toISOString() ?? null,
      primaryContact: {
        name: row.contactName ?? "",
        relationship: row.contactRelationship ?? "",
        phone: row.contactPhone ?? "",
      },
    },
    training: {
      memberId: row.id,
      ageGroup: row.ageGroup ?? "Not recorded",
      level: row.level ?? "Assessment pending",
      batch: row.batch ?? "Assessment pending",
      academyPlan: row.academyPlan,
      activeSessionIds,
      recordRevision: row.recordRevision,
      status,
      termFinishedOn,
    },
  }
}

export function updateMemberRecord({
  coachId,
  database,
  input,
  now: requestedNow,
}: {
  coachId: string
  database: SmbaDatabase
  input: UpdateMemberInput
  now?: Date
}): MemberMutationResult {
  const now = requestedNow ?? new Date()
  // Only the read-back below uses the academy's today; what is written keeps
  // its own timestamp.
  const today = requestedNow ? getAcademyDateKey(requestedNow) : academyToday()
  requireHeadAdminAccess(coachId, { database })
  if (!input || typeof input !== "object") {
    return memberFailure("VALIDATION", "The member update is invalid.")
  }
  if (typeof input.memberId !== "string" || !input.memberId.trim()) {
    return memberFailure("NOT_FOUND", "Player account was not found.")
  }
  const validated = validateMemberUpdate(input)
  if (!validated.ok) return validated.result

  return database.transaction((tx) => {
    const current = tx.select({
      academyPlan: playerEnrollments.academyPlan,
      batch: playerEnrollments.batch,
      contactEmail: accounts.contactEmail,
      level: playerEnrollments.level,
      onboardingCompletedAt: playerEnrollments.onboardingCompletedAt,
      recordRevision: playerEnrollments.recordRevision,
      registrationIdentityKey: accounts.registrationIdentityKey,
    }).from(accounts)
      .innerJoin(playerEnrollments, eq(playerEnrollments.accountId, accounts.id))
      .where(and(
        eq(accounts.id, input.memberId),
        eq(accounts.role, "player"),
        eq(accounts.approvalStatus, "approved"),
        isNull(accounts.archivedAt),
      ))
      .get()
    if (!current) return memberFailure("NOT_FOUND", "Player account was not found.")
    if (!Number.isInteger(input.expectedRevision)
      || input.expectedRevision < 0
      || current.recordRevision !== input.expectedRevision) {
      return memberFailure(
        "STALE_RECORD",
        "This member changed elsewhere. Close and reopen the record before saving again.",
      )
    }

    /*
     * The registration identity key travels with the name. It is derived from
     * (contact email, name), so a coach fixing a typo used to strand it on the
     * old spelling: that player's own status lookup then answered "nothing on
     * file", and the only button on that screen registered them a second time --
     * the exact duplicate the key exists to prevent.
     *
     * The collision is checked here rather than caught off the unique index,
     * because by the time the account UPDATE runs the enrollment row has already
     * been written, and returning a failure from inside the transaction commits.
     */
    const currentEmail = current.contactEmail ? normalizeEmailAddress(current.contactEmail) : null
    const renamedIdentityKey = current.registrationIdentityKey && currentEmail
      ? registrationSubjectKey(currentEmail, normalizedNameKey(validated.value.fullName))
      : current.registrationIdentityKey
    if (renamedIdentityKey && renamedIdentityKey !== current.registrationIdentityKey) {
      const taken = tx.select({ id: accounts.id }).from(accounts)
        .where(eq(accounts.registrationIdentityKey, renamedIdentityKey))
        .get()
      if (taken) {
        const message = "Another registration already uses that name with this contact email."
        return memberFailure("VALIDATION", message, { fullName: message })
      }
    }

    const activeAssignments = tx.select({
      series: {
        batch: sessionSeries.batch,
        programme: sessionSeries.programme,
      },
    }).from(sessionAssignments)
      .innerJoin(sessionSeries, eq(sessionSeries.id, sessionAssignments.seriesId))
      .where(and(
        eq(sessionAssignments.accountId, input.memberId),
        isNull(sessionAssignments.effectiveTo),
      ))
      .all()
    const classificationChanges = validated.value.level !== current.level
      || validated.value.batch !== current.batch
      || validated.value.academyPlan !== current.academyPlan
    if (classificationChanges && onboardingFinished(current)) {
      return memberFailure(
        "ACTIVE_ASSIGNMENTS",
        "Change the level, batch or plan with Change schedule or Start training on the Training tab.",
      )
    }
    if (activeAssignments.length && classificationChanges) {
      return memberFailure(
        "ACTIVE_ASSIGNMENTS",
        "End the player’s active sessions before changing their training classification.",
      )
    }
    // Until onboarding is finished a place that has ended still counts, as it
    // does on the onboarding screens: changing the classification under it
    // leaves onboarding with no way forward.
    if (classificationChanges && !onboardingFinished(current) && tx.select({
      id: sessionAssignments.id,
    }).from(sessionAssignments)
      .where(eq(sessionAssignments.accountId, input.memberId))
      .get()) {
      return memberFailure(
        "ACTIVE_ASSIGNMENTS",
        "Finish onboarding before changing the level, batch or plan. This player already has a schedule place.",
      )
    }
    if (activeAssignments.some(({ series }) => (
      series.programme !== validated.value.level
      || series.batch !== validated.value.batch
    ))) {
      return memberFailure(
        "ACTIVE_ASSIGNMENTS",
        "The player’s active sessions must match their level and batch.",
      )
    }

    const enrollmentUpdate = tx.update(playerEnrollments).set({
      academyPlan: validated.value.academyPlan,
      batch: validated.value.batch,
      level: validated.value.level,
      primaryContactName: validated.value.contactName,
      primaryContactPhone: validated.value.contactPhone,
      primaryContactRelationship: validated.value.contactRelationship,
      recordRevision: sql`${playerEnrollments.recordRevision} + 1`,
      updatedAt: now,
    }).where(and(
      eq(playerEnrollments.accountId, input.memberId),
      eq(playerEnrollments.recordRevision, input.expectedRevision),
    )).run()
    if (enrollmentUpdate.changes !== 1) {
      return memberFailure(
        "STALE_RECORD",
        "This member changed elsewhere. Close and reopen the record before saving again.",
      )
    }
    const accountUpdate = tx.update(accounts).set({
      fullName: validated.value.fullName,
      normalizedName: normalizedNameKey(validated.value.fullName),
      registrationIdentityKey: renamedIdentityKey,
      updatedAt: now,
    }).where(eq(accounts.id, input.memberId)).run()
    if (accountUpdate.changes !== 1) {
      throw new Error("Member account changed during an immediate transaction.")
    }

    const record = readCanonicalPlayerRecord(tx, input.memberId, today)
    if (!record) return memberFailure("NOT_FOUND", "Player account was not found.")
    return { ok: true, record }
  }, { behavior: "immediate" })
}

/** Use the same ordered checks for the coach's review and the final write. */
function readMemberArchiveBlocker(
  tx: SmbaDatabaseExecutor,
  input: ArchiveMemberInput,
  now: Date,
): ArchiveMemberBlocker | null {
  if (!input || typeof input !== "object"
    || typeof input.memberId !== "string"
    || !input.memberId.trim()) {
    return { ok: false, code: "NOT_FOUND", message: "Player account was not found." }
  }

  const current = tx.select({ recordRevision: playerEnrollments.recordRevision })
    .from(accounts)
    .innerJoin(playerEnrollments, eq(playerEnrollments.accountId, accounts.id))
    .where(and(
      eq(accounts.id, input.memberId),
      eq(accounts.role, "player"),
      eq(accounts.approvalStatus, "approved"),
      isNull(accounts.archivedAt),
    ))
    .get()
  if (!current) return { ok: false, code: "NOT_FOUND", message: "Player account was not found." }
  if (!Number.isInteger(input.expectedRevision)
    || input.expectedRevision < 0
    || current.recordRevision !== input.expectedRevision) {
    return {
      ok: false,
      code: "STALE_RECORD",
      message: "This member changed elsewhere. Review archive again after the record refreshes.",
    }
  }

  const activeAssignment = tx.select({ id: sessionAssignments.id })
    .from(sessionAssignments)
    .where(and(
      eq(sessionAssignments.accountId, input.memberId),
      isNull(sessionAssignments.effectiveTo),
    ))
    .get()
  if (activeAssignment) {
    return {
      ok: false,
      code: "ACTIVE_ASSIGNMENTS",
      message: "This player still has an open schedule place, even if the term has finished. Use End training on the Training tab, or wait for a booked end to apply.",
    }
  }
  // Nothing booked may be left behind on an archived player: a booked start
  // would put them back on a schedule, and a booked end (left behind when
  // their place closed some other way) would fail on its day.
  const booked = tx.select({ effectiveOn: trainingChanges.effectiveOn, kind: trainingChanges.kind })
    .from(trainingChanges)
    .where(and(
      eq(trainingChanges.playerAccountId, input.memberId),
      eq(trainingChanges.status, "scheduled"),
    ))
    .get()
  if (booked) {
    return {
      ok: false,
      code: "ACTIVE_ASSIGNMENTS",
      message: booked.kind === "change"
        ? `Training is booked to start on ${formatTermDate(booked.effectiveOn)}. Use Cancel scheduled change on the Training tab before archiving.`
        : booked.effectiveOn <= getAcademyDateKey(now)
          // Its day has come; it applies when a page next opens, and after a
          // fault it is tried again an hour later (lib/training/changes.ts).
          ? `An End training booked for ${formatTermDate(booked.effectiveOn)} has not been applied yet. A retry can take up to an hour after a temporary failure. Check the booking on the Training tab or use Cancel scheduled change there.`
          : `An End training is booked for ${formatTermDate(booked.effectiveOn)}. Wait for it to apply, or use Cancel scheduled change on the Training tab.`,
    }
  }

  const financialCloseout = readPlayerFinancialCloseoutState(tx, input.memberId, now)
  if (financialCloseout.hasOpenFeePlan || financialCloseout.hasOutstandingBalance) {
    return {
      ok: false,
      code: "FINANCIAL_CLOSEOUT_REQUIRED",
      ...financialCloseout,
    }
  }
  const month = readFirstUnissuedMonth(tx, input.memberId, now)
  if (month) {
    return {
      ok: false,
      code: "FEES_NOT_ISSUED",
      month,
      message: `${month.label} fees have not been issued for this member. In Fees, use Review & issue for that month. Then resolve any balance and review archive again.`,
    }
  }

  return null
}

export function checkMemberArchiveRecord({
  coachId,
  database,
  input,
  now = new Date(),
}: {
  coachId: string
  database: SmbaDatabase
  input: ArchiveMemberInput
  now?: Date
}): MemberArchiveReview {
  requireHeadAdminAccess(coachId, { database })
  return readMemberArchiveBlocker(database, input, now) ?? { ok: true }
}

export function archiveMemberRecord({
  coachId,
  database,
  input,
  now = new Date(),
}: {
  coachId: string
  database: SmbaDatabase
  input: ArchiveMemberInput
  now?: Date
}): ArchiveMemberResult {
  requireHeadAdminAccess(coachId, { database })
  return database.transaction((tx) => {
    const blocker = readMemberArchiveBlocker(tx, input, now)
    if (blocker) return blocker

    /*
     * The identity key is released, not kept. `registrationStandingFor` reports
     * an archived account as absent so that archiving cannot be used to probe
     * who was ever registered -- but the partial unique index had no matching
     * exemption, so a returning player's registration took the create branch and
     * collided with the row still holding their key. That threw a raw
     * SqliteError out of the server action, the transaction rolled back leaving
     * the code unspent, and every retry failed the same way: a permanent, silent
     * dead end for anyone who had once left the academy.
     */
    const accountUpdate = tx.update(accounts).set({
      archivedAt: now,
      archivedByAccountId: coachId,
      registrationIdentityKey: null,
      updatedAt: now,
    }).where(and(eq(accounts.id, input.memberId), isNull(accounts.archivedAt))).run()
    const enrollmentUpdate = tx.update(playerEnrollments).set({
      recordRevision: sql`${playerEnrollments.recordRevision} + 1`,
      updatedAt: now,
    }).where(and(
      eq(playerEnrollments.accountId, input.memberId),
      eq(playerEnrollments.recordRevision, input.expectedRevision),
    )).run()
    if (accountUpdate.changes !== 1 || enrollmentUpdate.changes !== 1) {
      throw new Error("Member changed during an immediate archive transaction.")
    }
    revokePortalAccess(tx, input.memberId, now, coachId)

    return { ok: true, memberId: input.memberId }
  }, { behavior: "immediate" })
}

/**
 * Switches off every way an archived account signs in: the Academy ID, every
 * open session, and the credential (so activation, recovery and the PIN all
 * refuse it), and logs who archived it. Shared by player and coach archiving.
 */
function revokePortalAccess(
  tx: SmbaDatabaseExecutor,
  accountId: string,
  now: Date,
  archivedByAccountId: string,
) {
  writeAuthSecurityEvent({
    accountId,
    actorAccountId: archivedByAccountId,
    eventType: "account_archived",
    outcome: "success",
  }, { database: tx, now })
  tx.update(authMethods).set({ revokedAt: now }).where(and(
    eq(authMethods.accountId, accountId),
    isNull(authMethods.revokedAt),
  )).run()
  tx.delete(authSessions).where(eq(authSessions.accountId, accountId)).run()
  tx.delete(authRuntimeSessions).where(eq(authRuntimeSessions.userId, accountId)).run()
  // Trusted browsers and half-finished sign-ins (the code screen) are Better
  // Auth verification rows holding the account id; a code entered on a screen
  // left open used to start a session for the archived account. Its PIN goes too.
  tx.delete(authVerifications).where(eq(authVerifications.value, accountId)).run()
  tx.delete(authPinCredentials).where(eq(authPinCredentials.accountId, accountId)).run()
  tx.update(authCredentialStates).set({
    status: "revoked",
    updatedAt: now,
  }).where(eq(authCredentialStates.accountId, accountId)).run()
}

/**
 * Archives an assistant coach who has left. Until this existed nothing in the
 * portal could end a coach's access: archiving took players only, so a coach
 * who left kept signing in to the Coach Workspace and kept appearing on the
 * staff register.
 *
 * Their history stays: past staff attendance still shows on the register,
 * which stops offering days after the archive date, and every record they
 * marked keeps their name. Only an assistant coach can be archived here; the
 * head coach's own account is set up and replaced by the platform owner.
 */
export function archiveCoachRecord({
  coachId,
  database,
  input,
  now = new Date(),
}: {
  coachId: string
  database: SmbaDatabase
  input: ArchiveCoachInput
  now?: Date
}): ArchiveCoachResult {
  requireHeadAdminAccess(coachId, { database })
  const notFound: ArchiveCoachResult = {
    ok: false,
    code: "NOT_FOUND",
    message: "Assistant coach was not found.",
  }
  if (!input || typeof input !== "object"
    || typeof input.coachAccountId !== "string"
    || !input.coachAccountId.trim()) {
    return notFound
  }
  if (input.coachAccountId === coachId) {
    return { ok: false, code: "SELF", message: "You cannot archive your own account." }
  }
  return database.transaction((tx) => {
    const current = tx.select({ accessLevel: coachProfiles.accessLevel })
      .from(accounts)
      .innerJoin(coachProfiles, eq(coachProfiles.accountId, accounts.id))
      .where(and(
        eq(accounts.id, input.coachAccountId),
        eq(accounts.role, "coach"),
        eq(accounts.approvalStatus, "approved"),
        isNull(accounts.archivedAt),
      ))
      .get()
    if (!current) return notFound
    if (current.accessLevel !== "junior_coach") {
      return {
        ok: false,
        code: "HEAD_COACH",
        message: "Only an assistant coach can be archived here.",
      }
    }

    // The identity key is released for the same reason as a player's: a coach
    // who later returns registers again rather than colliding with this row.
    const accountUpdate = tx.update(accounts).set({
      archivedAt: now,
      archivedByAccountId: coachId,
      registrationIdentityKey: null,
      updatedAt: now,
    }).where(and(eq(accounts.id, input.coachAccountId), isNull(accounts.archivedAt))).run()
    if (accountUpdate.changes !== 1) {
      throw new Error("Coach changed during an immediate archive transaction.")
    }
    revokePortalAccess(tx, input.coachAccountId, now, coachId)

    return { ok: true, coachAccountId: input.coachAccountId }
  }, { behavior: "immediate" })
}
