import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { and, eq, isNull } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "smba-member-closeout-"))
process.env.DB_FILE_NAME = path.join(temporaryDirectory, "member-closeout.db")

describe("member archival financial closeout", () => {
  let accountService: typeof import("@/lib/auth/account-service")
  let database: ReturnType<typeof import("@/lib/db/client")["initializeDatabase"]>
  let finance: typeof import("@/lib/finance/service")
  let memberService: typeof import("@/lib/coach/member-service")
  let schema: typeof import("@/lib/db/schema")
  let training: typeof import("@/lib/training/changes")

  const coachId = "00000000-0000-4000-8000-000000000001"
  const now = new Date("2026-08-20T10:00:00+05:30")
  let nextId = 0
  const createId = () => `member-closeout-${String(nextId += 1).padStart(4, "0")}`

  function createPlayer(name: string, feeReference: string) {
    const playerId = accountService.registerAccount(name, "player")
    accountService.approveRegistration(playerId, coachId, {
      createFeeReference: () => feeReference,
      createFinanceId: createId,
      now,
      requestedRole: "player",
    })
    database.update(schema.playerEnrollments).set({
      academyPlan: "weekday-3-day",
      level: "Beginner",
      batch: "Weekday",
      status: "unassigned",
      trainingStartConfirmedAt: now,
      trainingStartConfirmedByAccountId: coachId,
      trainingStartOn: "2026-08-20",
      updatedAt: now,
    }).where(eq(schema.playerEnrollments.accountId, playerId)).run()
    const seriesId = `${playerId}:series`
    database.insert(schema.sessionSeries).values({
      id: seriesId,
      title: `${name} Beginner Weekday`,
      programme: "Beginner",
      batch: "Weekday",
      venue: "SMBA Court",
      startsOn: "2026-08-20",
      status: "active",
      createdByAccountId: coachId,
      createdAt: now,
    }).run()
    database.insert(schema.sessionAssignments).values({
      id: `${playerId}:assignment`,
      accountId: playerId,
      seriesId,
      effectiveFrom: "2026-08-20",
      effectiveTo: null,
      assignedByAccountId: coachId,
      assignedAt: now,
    }).run()
    database.insert(schema.sessionAssignmentWeekdays).values({
      id: `${playerId}:weekday`,
      assignmentId: `${playerId}:assignment`,
      weekday: 3,
    }).run()
    database.insert(schema.sessionOccurrences).values({
      id: `${playerId}:occurrence`,
      createdAt: now,
      durationMinutes: 60,
      occurrenceDate: "2026-09-02",
      seriesId,
      startsAt: new Date("2026-09-02T06:00:00+05:30"),
      venue: "SMBA Court",
    }).run()
    const terms = {
      playerId,
      academyPlan: "weekday-3-day",
      level: "Beginner",
      batch: "Weekday",
      agreedMonthlyFeePaise: 350_000,
      monthlyDueDay: 5,
    } as const
    const context = {
      coachId,
      createFeeReference: () => feeReference,
      createId,
      database,
      now,
    }
    const preview = finance.previewPlayerOnboardingFinance(terms, context)
    const completion = finance.completePlayerOnboardingFinance({
      ...terms,
      previewFingerprint: preview.fingerprint,
    }, context)
    const agreement = database.select().from(schema.feeAgreements)
      .where(eq(schema.feeAgreements.id, completion.agreementId)).get()
    if (!agreement) throw new Error("The completed onboarding Fee plan is unavailable.")
    database.update(schema.sessionAssignments).set({
      effectiveTo: "2026-08-19",
    }).where(eq(schema.sessionAssignments.accountId, playerId)).run()
    return { agreement, playerId }
  }

  function archiveRequest(playerId: string) {
    const expectedRevision = database.select({ revision: schema.playerEnrollments.recordRevision })
      .from(schema.playerEnrollments)
      .where(eq(schema.playerEnrollments.accountId, playerId)).get()?.revision
    if (expectedRevision === undefined) throw new Error("The member enrollment is unavailable.")
    return { coachId, database, input: { memberId: playerId, expectedRevision }, now }
  }

  function archive(playerId: string) {
    return memberService.archiveMemberRecord(archiveRequest(playerId))
  }

  beforeAll(async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    accountService = await import("@/lib/auth/account-service")
    finance = await import("@/lib/finance/service")
    memberService = await import("@/lib/coach/member-service")
    schema = await import("@/lib/db/schema")
    training = await import("@/lib/training/changes")
    const { prepareDatabase } = await import("@/lib/db/setup")
    database = prepareDatabase({ seed: true })
    finance.activateFinance({
      trackingMonth: "2026-08",
      idempotencyKey: "member-closeout-activation",
    }, { coachId, createId, database, now })
  })

  afterAll(() => {
    vi.useRealTimers()
    fs.rmSync(temporaryDirectory, { force: true, recursive: true })
  })

  it("keeps ended-plan debt payable until closeout and only then permits archival", () => {
    const { agreement, playerId } = createPlayer(
      "Financial Closeout Player",
      "SMBA-CLSEABCD",
    )
    database.insert(schema.authSessions).values({
      tokenHash: "member-closeout-active-session",
      accountId: playerId,
      expiresAt: new Date("2026-08-30T10:00:00+05:30"),
      createdAt: now,
    }).run()

    const before = {
      auditCount: database.select().from(schema.financialAuditEvents).all().length,
      chargeCount: database.select().from(schema.financialCharges).all().length,
      enrollmentRevision: database.select({ revision: schema.playerEnrollments.recordRevision })
        .from(schema.playerEnrollments)
        .where(eq(schema.playerEnrollments.accountId, playerId)).get()?.revision,
    }

    expect(archive(playerId)).toEqual({
      ok: false,
      code: "FINANCIAL_CLOSEOUT_REQUIRED",
      hasOpenFeePlan: true,
      hasOutstandingBalance: true,
      outstandingPaise: 100_000,
    })
    expect(database.select().from(schema.accounts)
      .where(eq(schema.accounts.id, playerId)).get()?.archivedAt).toBeNull()
    expect(database.select().from(schema.playerEnrollments)
      .where(eq(schema.playerEnrollments.accountId, playerId)).get()?.recordRevision)
      .toBe(before.enrollmentRevision)
    expect(database.select().from(schema.authMethods).where(and(
      eq(schema.authMethods.accountId, playerId),
      isNull(schema.authMethods.revokedAt),
    )).all()).toHaveLength(1)
    expect(database.select().from(schema.authSessions)
      .where(eq(schema.authSessions.accountId, playerId)).all()).toHaveLength(1)
    expect(database.select().from(schema.financialCharges).all()).toHaveLength(before.chargeCount)
    expect(database.select().from(schema.financialAuditEvents).all()).toHaveLength(before.auditCount)

    finance.endFeeAgreement({
      agreementId: agreement.id,
      effectiveThroughPeriod: "2026-09",
      reason: "Player is leaving the academy",
      expectedRevision: agreement.recordRevision,
      idempotencyKey: "member-closeout-end-plan",
    }, { coachId, createId, database, now })

    expect(archive(playerId)).toEqual({
      ok: false,
      code: "FINANCIAL_CLOSEOUT_REQUIRED",
      hasOpenFeePlan: false,
      hasOutstandingBalance: true,
      outstandingPaise: 100_000,
    })

    const rapidDesk = finance.getCoachFinanceRapidDesk({
      period: "2026-08",
      playerId,
      scope: "outstanding",
    }, { coachId, database, now })
    expect(rapidDesk.players).toContainEqual(expect.objectContaining({
      playerId,
      hasActiveFeePlan: false,
      paymentEligible: true,
      outstandingPaise: 100_000,
    }))
    expect(rapidDesk.selectedLedger?.playerId).toBe(playerId)

    const preview = finance.previewPaymentAllocations({
      playerId,
      amountPaise: 100_000,
    }, { coachId, database, now })
    const payment = finance.recordAllocatedPayment({
      playerId,
      amountPaise: 100_000,
      receivedOn: "2026-08-20",
      method: "upi",
      allocations: preview.allocations,
      mutationId: "00000000-0000-4000-8000-000000009001",
    }, { coachId, createId, database, now })
    expect(payment.reused).toBe(false)
    expect(finance.readPlayerFinancialCloseoutState(database, playerId, now)).toEqual({
      hasOpenFeePlan: false,
      hasOutstandingBalance: false,
      outstandingPaise: 0,
    })

    expect(archive(playerId)).toEqual({ ok: true, memberId: playerId })
    expect(database.select().from(schema.authMethods)
      .where(eq(schema.authMethods.accountId, playerId)).get()?.revokedAt).toBeInstanceOf(Date)
    expect(database.select().from(schema.authSessions)
      .where(eq(schema.authSessions.accountId, playerId)).all()).toHaveLength(0)

    const record = finance.getCoachFinancePlayerRecord(playerId, {
      coachId,
      database,
      now,
    })
    expect(record).toMatchObject({
      archived: true,
      currentBalancePaise: 0,
      registrationCharge: { outstandingPaise: 0 },
    })
    expect(record?.receipts).toContainEqual(expect.objectContaining({
      id: payment.receipt.id,
      amountPaise: 100_000,
    }))
  })

  it("requires an open zero-balance Fee plan to end before archival", () => {
    const { playerId } = createPlayer("Open Plan Player", "SMBA-CLSEABCE")
    const charge = finance.getCoachFinancePlayerRecord(playerId, {
      coachId,
      database,
      now,
    })?.registrationCharge
    if (!charge) throw new Error("The registration Charge is unavailable.")
    finance.applyChargeAdjustment({
      chargeId: charge.id,
      kind: "manual_credit",
      amountPaise: charge.outstandingPaise,
      reason: "Approved registration waiver",
      idempotencyKey: "member-closeout-zero-balance",
    }, { coachId, createId, database, now })

    expect(archive(playerId)).toEqual({
      ok: false,
      code: "FINANCIAL_CLOSEOUT_REQUIRED",
      hasOpenFeePlan: true,
      hasOutstandingBalance: false,
      outstandingPaise: 0,
    })
  })
  it("refuses an unissued month but permits archive after its fee is voided as a waiver", () => {
    const { agreement, playerId } = createPlayer("Unbilled Month Player", "SMBA-CLSEABCF")
    // They trained 1-10 August and left before any August fee was issued.
    database.update(schema.sessionAssignments).set({ effectiveFrom: "2026-08-01", effectiveTo: "2026-08-10" })
      .where(eq(schema.sessionAssignments.accountId, playerId)).run()
    database.update(schema.playerEnrollments).set({ trainingStartOn: "2026-08-01" })
      .where(eq(schema.playerEnrollments.accountId, playerId)).run()
    database.update(schema.sessionOccurrences)
      .set({ occurrenceDate: "2026-08-05", startsAt: new Date("2026-08-05T06:00:00+05:30") })
      .where(eq(schema.sessionOccurrences.id, `${playerId}:occurrence`)).run()
    database.update(schema.feeAgreements).set({ effectiveFrom: "2026-08-01" })
      .where(eq(schema.feeAgreements.id, agreement.id)).run()
    const charge = finance.getCoachFinancePlayerRecord(playerId, { coachId, database, now })?.registrationCharge
    if (!charge) throw new Error("The registration Charge is unavailable.")
    finance.applyChargeAdjustment({
      chargeId: charge.id,
      kind: "manual_credit",
      amountPaise: charge.outstandingPaise,
      reason: "Approved registration waiver",
      idempotencyKey: "member-closeout-unbilled-waiver",
    }, { coachId, createId, database, now })
    finance.endFeeAgreement({
      agreementId: agreement.id,
      effectiveThroughPeriod: "2026-09",
      reason: "Player is leaving the academy",
      expectedRevision: agreement.recordRevision,
      idempotencyKey: "member-closeout-unbilled-end-plan",
    }, { coachId, createId, database, now })

    expect(archive(playerId)).toMatchObject({
      ok: false,
      code: "FEES_NOT_ISSUED",
      month: { period: "2026-08", label: "August 2026" },
      message: expect.stringContaining("August 2026"),
    })

    const context = { coachId, createId, database, now }
    finance.prepareMonthlyCharges({ period: "2026-08", idempotencyKey: "member-closeout-issue-to-waive" }, context)
    const monthlyCharge = finance.getCoachFinancePlayerRecord(playerId, context)?.monthlyCharges
      .find((fee) => fee.billingPeriod === "2026-08")
    if (!monthlyCharge) throw new Error("The August fee was not issued.")
    finance.voidCharge({
      chargeId: monthlyCharge.id,
      expectedChargeRevision: monthlyCharge.recordRevision,
      idempotencyKey: "member-closeout-void-month",
      reason: "Approved August waiver",
    }, context)
    expect(memberService.checkMemberArchiveRecord(archiveRequest(playerId))).toEqual({ ok: true })
    expect(archive(playerId)).toEqual({ ok: true, memberId: playerId })
  })

  it("walks a training closure through kept fees, issuance and settlement, and rechecks when archiving", () => {
    const { agreement, playerId } = createPlayer("Archive Readiness Player", "SMBA-CLSEABCG")
    // Start with a live place and a past session whose monthly fee has yet to be issued.
    database.update(schema.sessionAssignments).set({ effectiveFrom: "2026-08-01", effectiveTo: null })
      .where(eq(schema.sessionAssignments.accountId, playerId)).run()
    database.update(schema.playerEnrollments).set({ status: "active", trainingStartOn: "2026-08-01" })
      .where(eq(schema.playerEnrollments.accountId, playerId)).run()
    database.update(schema.sessionOccurrences)
      .set({ occurrenceDate: "2026-08-05", startsAt: new Date("2026-08-05T06:00:00+05:30") })
      .where(eq(schema.sessionOccurrences.id, `${playerId}:occurrence`)).run()
    database.update(schema.feeAgreements).set({ effectiveFrom: "2026-08-01" })
      .where(eq(schema.feeAgreements.id, agreement.id)).run()

    const context = { coachId, createId, database, now }
    const registrationCharge = finance.getCoachFinancePlayerRecord(playerId, context)?.registrationCharge
    if (!registrationCharge) throw new Error("The registration Charge is unavailable.")
    finance.applyChargeAdjustment({
      chargeId: registrationCharge.id,
      kind: "manual_credit",
      amountPaise: registrationCharge.outstandingPaise,
      reason: "Approved registration waiver",
      idempotencyKey: "archive-readiness-registration-waiver",
    }, context)

    const check = () => memberService.checkMemberArchiveRecord(archiveRequest(playerId))
    expect(check()).toMatchObject({ ok: false, code: "ACTIVE_ASSIGNMENTS" })

    training.endTrainingNow({ playerId, stopFees: false }, context)
    expect(check()).toEqual(archive(playerId))
    expect(check()).toMatchObject({
      ok: false,
      code: "FINANCIAL_CLOSEOUT_REQUIRED",
      hasOpenFeePlan: true,
      hasOutstandingBalance: false,
    })

    training.stopFeePlan({ playerId }, context)
    expect(check()).toEqual(archive(playerId))
    expect(check()).toMatchObject({
      ok: false,
      code: "FEES_NOT_ISSUED",
      month: { period: "2026-08", label: "August 2026" },
    })

    finance.prepareMonthlyCharges({ period: "2026-08", idempotencyKey: "archive-readiness-issue" }, context)
    const amountPaise = finance.getCoachFinancePlayerRecord(playerId, context)?.currentBalancePaise ?? 0
    expect(amountPaise).toBeGreaterThan(0)
    const unpaid = {
      ok: false,
      code: "FINANCIAL_CLOSEOUT_REQUIRED",
      hasOpenFeePlan: false,
      hasOutstandingBalance: true,
      outstandingPaise: amountPaise,
    }
    expect(check()).toEqual(unpaid)

    const pay = (mutationId: string) => finance.recordAllocatedPayment({
      playerId,
      amountPaise,
      receivedOn: "2026-08-20",
      method: "upi",
      allocations: finance.previewPaymentAllocations({ playerId, amountPaise }, context).allocations,
      mutationId,
    }, context)
    const firstPayment = pay("00000000-0000-4000-8000-000000009002")
    const reviewed = archiveRequest(playerId)
    expect(memberService.checkMemberArchiveRecord(reviewed)).toEqual({ ok: true })
    expect(database.select().from(schema.accounts)
      .where(eq(schema.accounts.id, playerId)).get()?.archivedAt).toBeNull()
    expect(archiveRequest(playerId).input.expectedRevision).toBe(reviewed.input.expectedRevision)
    expect(database.select().from(schema.authMethods).where(and(
      eq(schema.authMethods.accountId, playerId),
      isNull(schema.authMethods.revokedAt),
    )).all()).toHaveLength(1)

    finance.reversePayment({
      paymentId: firstPayment.receipt.id,
      reason: "Payment was entered in error",
      idempotencyKey: "archive-readiness-payment-correction",
    }, context)
    // Payments do not bump the Members revision. Confirm still has to re-read the ledger.
    expect(memberService.archiveMemberRecord(reviewed)).toEqual(unpaid)
    expect(database.select().from(schema.accounts)
      .where(eq(schema.accounts.id, playerId)).get()?.archivedAt).toBeNull()

    const settled = pay("00000000-0000-4000-8000-000000009003")
    expect(check()).toEqual({ ok: true })
    expect(archive(playerId)).toEqual({ ok: true, memberId: playerId })
    expect(finance.getCoachFinancePlayerRecord(playerId, context)).toMatchObject({
      archived: true,
      currentBalancePaise: 0,
      receipts: expect.arrayContaining([expect.objectContaining({ id: settled.receipt.id })]),
    })
  })
})
