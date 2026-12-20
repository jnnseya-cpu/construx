import * as liquidity from '../domain/commercialrisk/liquidity.ts';
import * as costToComplete from '../domain/commercialrisk/costtocomplete.ts';
import * as riskRegisters from '../domain/commercialrisk/registers.ts';
import * as fccRegisters from '../domain/fcc/registers.ts';
import * as fccSettings from '../domain/fcc/settings.ts';
import { liveProjects } from '../domain/structure.ts';
import type { EngineContext } from '../engines/context.ts';
import type { Platform, PlatformUser } from '../platform.ts';

/**
 * The Financial Control Centre's part of the Meridian demonstration.
 *
 * Without it the screen reads "No data yet" on five of its eight lenses,
 * which is true of an account that has recorded nothing and shows a visitor
 * nothing of what the module does. Everything here is written through the
 * same domain functions a customer's people use, by the seat that holds the
 * authority for each act — the owner states the financial position, finance
 * proposes the funding capacity and the owner approves it, the QS records
 * the bonds, the preliminaries and the contract terms, and each person books
 * their own time — so every figure on the screen is computed from records by
 * the engine, never typed into a tile.
 *
 * It runs only for the demonstration tenancy (the caller finds it by name),
 * and only once: the account's Financial Control settings are the marker,
 * written last, so a seed interrupted part-way is completed on the next boot
 * rather than duplicated. Dates are relative to the day it runs, so the
 * demonstration is current on the day it is created and ages like a real
 * account afterwards.
 */

type Users = { owner: PlatformUser; admin: PlatformUser; pm: PlatformUser; qs: PlatformUser };

const DAY = 86_400_000;
const isoDay = (offsetDays: number) => new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);
const gbp = (pounds: number) => Math.round(pounds * 100);

export function seedFinancialControlDemonstration(
  platform: Platform,
  tenantId: string,
  users: Users,
  contextFor: (user: PlatformUser, projectId: string) => EngineContext,
): string[] {
  const done: string[] = [];
  const governance = `${tenantId}-governance`;
  const company = (user: PlatformUser) => contextFor(user, governance);

  if (fccSettings.settingsOf(company(users.owner)).source === 'ACCOUNT') return done;

  const projects = liveProjects(platform.ledger, tenantId);
  const projectNamed = (name: string) => projects.find((record) => record.state.name === name)?.refId;
  const rossendale = projectNamed('Rossendale Trunk Main Diversion');
  const ashworth = projectNamed('Ashworth Water Treatment Works — Phase 2');

  // The company's position, from which cash, the cash floor and the weeks of
  // cover are measured. Stated by the owner, as at yesterday.
  if (!riskRegisters.financialPosition(company(users.owner))) {
    riskRegisters.recordFinancialPosition(company(users.owner), {
      cashMinor: gbp(1_850_000),
      cashAsAt: isoDay(-1),
      fixedOverheadMonthlyMinor: gbp(240_000),
      bondingFacilityMinor: gbp(6_000_000),
      source: 'Demonstration: management accounts, bank balances at close of business',
    });
    done.push('financial position (cash £1.85m, overhead £240k a month, £6m bonding facility)');
  }

  // Funding capacity, proposed by one person and approved by another, as the
  // liquidity controls require. Its loss capital is what the loss tests divide by.
  const capacity = liquidity.capacityPositionOf(company(users.owner), isoDay(0));
  if (capacity.status !== 'KNOWN') {
    const proposed = liquidity.proposeCapacity(company(users.admin), {
      asOf: isoDay(-1),
      unrestrictedCashMinor: gbp(1_850_000),
      undrawnFacilitiesMinor: gbp(750_000),
      reserveMinor: gbp(300_000),
      existingNeedsMinor: gbp(0),
      protectedMinor: gbp(0),
      lossCapitalMinor: gbp(2_500_000),
      capitalReviewDate: isoDay(90),
      capitalBasis: 'Demonstration: shareholders’ funds less intangibles, per the latest management accounts',
    });
    const revisionId = proposed.pending?.id;
    if (revisionId) {
      liquidity.approveCapacity(company(users.owner), { revisionId, note: 'Agreed to the management accounts' });
      done.push('funding capacity proposed by the administrator and approved by the owner (loss capital £2.5m)');
    }
  }

  // Bonds: a conditional performance bond on Rossendale, and an on-demand
  // advance payment bond on Ashworth, which the bonding lens flags as a no-go term.
  if (riskRegisters.bondRegister(company(users.qs)).bonds.length === 0) {
    if (rossendale) {
      riskRegisters.recordBond(company(users.qs), {
        kind: 'PERFORMANCE_BOND',
        reference: 'PB-ROS-001',
        projectId: rossendale,
        beneficiary: 'North West Water Services',
        issuer: 'Demonstration Surety plc',
        amountMinor: gbp(410_000),
        onDemand: false,
        issuedOn: isoDay(-120),
        expiresOn: isoDay(520),
      });
    }
    if (ashworth) {
      riskRegisters.recordBond(company(users.qs), {
        kind: 'ADVANCE_PAYMENT_BOND',
        reference: 'APB-ASH-002',
        projectId: ashworth,
        beneficiary: 'Ashworth Water Authority',
        issuer: 'Demonstration Bank plc',
        amountMinor: gbp(250_000),
        cashCollateralMinor: gbp(62_500),
        onDemand: true,
        issuedOn: isoDay(-200),
        expiresOn: isoDay(45),
      });
    }
    done.push('two bonds (a conditional performance bond, and an on-demand advance payment bond expiring in 45 days)');
  }

  if (ashworth && riskRegisters.liabilityRegister(company(users.qs)).provisions.length === 0) {
    riskRegisters.recordLiability(company(users.qs), {
      projectId: ashworth,
      source: 'DEFECT',
      description: 'Demonstration: replacement of two clarifier scraper drives under the defects period',
      estimatedCostMinor: gbp(85_000),
      recognised: true,
    });
    done.push('a defects provision on Ashworth (£85k)');
  }

  // Cost to complete on Rossendale, per work code on the approved baseline.
  if (rossendale) {
    try {
      costToComplete.recordWorkCodeForecasts(contextFor(users.qs, rossendale), {
        lines: [
          { costCode: 'DIV.001', uncommittedQuantity: 0, forecastRateMinor: 0, remainingTimeChargeMinor: gbp(186_000), residualRiskMinor: gbp(20_000), note: 'Demonstration: establishment and traffic management to the end' },
          { costCode: 'DIV.002', uncommittedQuantity: 620, forecastRateMinor: gbp(1_260), remainingTimeChargeMinor: gbp(0), residualRiskMinor: gbp(60_000), note: 'Demonstration: the second 620 m of trench and main' },
          { costCode: 'DIV.003', uncommittedQuantity: 6, forecastRateMinor: gbp(38_000), remainingTimeChargeMinor: gbp(0), residualRiskMinor: gbp(15_000), note: 'Demonstration: six chambers with valves' },
          { costCode: 'DIV.004', uncommittedQuantity: 1, forecastRateMinor: gbp(64_000), remainingTimeChargeMinor: gbp(0), residualRiskMinor: gbp(10_000), note: 'Demonstration: pressure test, swab and chlorinate' },
        ],
      });
      done.push('a cost-to-complete forecast on Rossendale by work code');
    } catch {
      // A baseline without one of these work codes refuses the forecast; the
      // rest of the demonstration does not depend on it.
    }
  }

  // Cost rates, then each person's own time, over the last three weeks.
  const owner = company(users.owner);
  for (const [role, pounds] of [['Project manager', 68], ['Quantity surveyor', 58], ['Director', 95]] as const) {
    fccRegisters.recordCostRate(owner, { role, costRateMinorPerHour: gbp(pounds), effectiveFrom: isoDay(-60) });
  }
  const isPerson = (id: string) => platform.users(tenantId).some((user) => user.id === id);
  const book = (user: PlatformUser, role: string, projectId: string | null, daysAgo: number, hours: number, billable: boolean, recoveryRoute: string, note: string) =>
    fccRegisters.recordTime(contextFor(user, projectId ?? governance), { role, projectId, date: isoDay(-daysAgo), hours, billable, recoveryRoute, note }, isPerson);
  if (rossendale) {
    for (const daysAgo of [3, 4, 5, 6, 7, 10, 11, 12, 13, 14]) {
      book(users.pm, 'Project manager', rossendale, daysAgo, 7.5, true, 'PRELIMS', 'Demonstration: site management');
      book(users.qs, 'Quantity surveyor', rossendale, daysAgo, 4, true, 'PRELIMS', 'Demonstration: valuation and cost reporting');
    }
    book(users.qs, 'Quantity surveyor', rossendale, 5, 3.5, false, 'NONE', 'Demonstration: re-measuring work the client has not instructed');
    book(users.pm, 'Project manager', rossendale, 6, 2, false, 'NONE', 'Demonstration: reworking the programme after the shutdown moved');
  }
  if (ashworth) {
    book(users.qs, 'Quantity surveyor', ashworth, 4, 3, true, 'VARIATION', 'Demonstration: pricing the change to the inlet works');
    book(users.owner, 'Director', ashworth, 7, 2.5, false, 'NONE', 'Demonstration: dispute meeting on the scraper drives');
  }
  book(users.owner, 'Director', null, 3, 6, false, 'NONE', 'Demonstration: bidding and company administration');
  done.push('cost rates for three roles and three weeks of booked time');

  // Preliminaries on Rossendale: spend ahead of recovery and a programme overrun.
  if (rossendale) {
    const qs = contextFor(users.qs, rossendale);
    fccRegisters.setPrelimLine(qs, { projectId: rossendale, item: 'Site management team', basis: 'TIME', budgetMinor: gbp(420_000), recoveredToDateMinor: gbp(168_000), spendToDateMinor: gbp(205_000), weeksPlanned: 52, weeksActual: 26, namedRoleAllowance: { role: 'Project manager', hours: 390 } });
    fccRegisters.setPrelimLine(qs, { projectId: rossendale, item: 'Traffic management', basis: 'TIME', budgetMinor: gbp(180_000), recoveredToDateMinor: gbp(72_000), spendToDateMinor: gbp(96_000), weeksPlanned: 40, weeksActual: 22 });
    fccRegisters.setPrelimLine(qs, { projectId: rossendale, item: 'Welfare and site establishment', basis: 'FIXED', budgetMinor: gbp(65_000), recoveredToDateMinor: gbp(65_000), spendToDateMinor: gbp(61_000), weeksPlanned: 52, weeksActual: 26 });
    done.push('three preliminary lines on Rossendale');

    fccRegisters.setContractTerm(qs, { projectId: rossendale, clauseType: 'LDS_ABOVE_10', valueText: 'Liquidated damages capped at 12% of the contract sum', capPercent: 12, mitigation: 'Demonstration: seeking a reduction to 8% at the next commercial meeting', status: 'OPEN', source: 'MANUAL' });
    fccRegisters.setContractTerm(qs, { projectId: rossendale, clauseType: 'PAY_WHEN_PAID', valueText: 'Payment to subcontractors on receipt from the employer', mitigation: 'Demonstration: clarified as void under the Construction Act; removed from the subcontract', status: 'REMOVED', source: 'MANUAL' });
  }
  if (ashworth) {
    fccRegisters.setContractTerm(contextFor(users.qs, ashworth), { projectId: ashworth, clauseType: 'ON_DEMAND_OR_LARGE_BOND', valueText: 'Advance payment bond payable on first demand', mitigation: 'Demonstration: the bond expires in 45 days; no renewal to be offered on demand terms', status: 'OPEN', source: 'MANUAL' });
  }
  done.push('contract terms, two still open on the no-go list');

  fccRegisters.setCommitment(owner, { kind: 'LEASE', projectId: null, amountMinor: gbp(18_500), dueDate: isoDay(20), probabilityPercent: 100, note: 'Demonstration: quarterly office lease' });
  fccRegisters.setCommitment(owner, { kind: 'TAX', projectId: null, amountMinor: gbp(142_000), dueDate: isoDay(55), probabilityPercent: 100, note: 'Demonstration: corporation tax instalment' });
  if (ashworth) {
    fccRegisters.setCommitment(owner, { kind: 'CLAIM', projectId: ashworth, amountMinor: gbp(120_000), dueDate: isoDay(150), probabilityPercent: 40, note: 'Demonstration: subcontractor loss-and-expense claim, assessed at 40%' });
  }
  done.push('three future commitments (a lease, a tax instalment and a claim at 40%)');

  // Last, because it is the marker that the demonstration is complete.
  fccSettings.writeSettings(owner, { structure: 'COMPANY', targetMarginPercent: 8, cashFloorWeeks: 4, supplierPaymentDays: 30, pursuitDivisor: 3 });
  done.push('Financial Control set up as a single company, 8% target margin');
  return done;
}
