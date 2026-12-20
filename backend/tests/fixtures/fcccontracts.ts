/**
 * Twenty subcontract and main-contract extracts, written for the agent's
 * clause reading test (`fccagent.test.ts`). They are written examples in the
 * style of UK construction amendments — not real contracts, and not taken from
 * any — each with the no-go terms it was written to contain listed beside it.
 * Every contract also carries ordinary clauses that are not no-go terms, some
 * of them deliberately close to one (a capped liability, a default bond, a
 * retention released on a date), so that a reader that flags every mention
 * fails the precision count.
 */

export type ContractCase = { name: string; text: string; expected: string[] };

export const CONTRACTS: ContractCase[] = [
  {
    name: 'Groundworks subcontract, amended JCT',
    expected: ['PAY_WHEN_PAID', 'UNCAPPED_LIABILITY', 'GROUND_RISK_NO_SI'],
    text: `
1. Definitions
1.1 In this Subcontract the Contractor means Northbank Build Ltd and the Subcontractor means the party named in the Appendix.
4. Payment
4.1 The Subcontractor shall submit an application for payment on the 25th day of each month.
4.2 The Contractor shall not be obliged to pay any sum to the Subcontractor until the Contractor has received payment of the corresponding sum from the Employer.
9. Liability
9.1 The Subcontractor's liability under or in connection with this Subcontract shall be unlimited.
12. Site conditions
12.1 The Subcontractor shall be deemed to have satisfied itself as to the ground conditions and shall bear all risk of unforeseen ground conditions, and no claim for additional payment shall be allowed.
14. Insurance
14.1 The Subcontractor shall maintain employer's liability insurance of not less than £10,000,000.
`,
  },
  {
    name: 'Mechanical package, bespoke terms',
    expected: ['LDS_ABOVE_10', 'ON_DEMAND_OR_LARGE_BOND', 'FITNESS_FOR_PURPOSE'],
    text: `
3. Programme
3.1 The Subcontractor shall complete the Subcontract Works by the Completion Date.
3.2 If the Subcontractor fails to complete by the Completion Date it shall pay liquidated damages at £5,000 per week, up to a maximum of 15% of the Subcontract Sum.
6. Security
6.1 The Subcontractor shall procure an on-demand performance bond from a bank approved by the Contractor.
8. Design
8.1 The Subcontractor warrants that the installation shall be fit for its intended purpose as stated in the Employer's Requirements.
10. Variations
10.1 No variation shall be valid unless instructed in writing.
`,
  },
  {
    name: 'Cladding subcontract',
    expected: ['UNCAPPED_INDEMNITY', 'CROSS_CONTRACT_SET_OFF', 'RETENTION_NO_RELEASE_DATE'],
    text: `
5. Indemnities
5.1 The Subcontractor shall indemnify the Contractor against all losses, claims, costs and expenses arising from any defect in the cladding.
7. Set-off
7.1 The Contractor may set off against any sum due to the Subcontractor any amount owed by the Subcontractor to the Contractor under any other contract between them.
11. Retention
11.1 The Contractor shall retain 5% of each payment as retention, to be released at the Contractor's sole discretion.
13. Notices
13.1 Notices shall be given in writing to the addresses in the Appendix.
`,
  },
  {
    name: 'Electrical package, NEC amended',
    expected: ['EQUIPMENT_NOT_SUPPLIED', 'THIRD_PARTY_COMPLETION'],
    text: `
X1 Warranties
X1.1 The Subcontractor shall guarantee the performance of the switchgear and transformers supplied by others for a period of 24 months.
X2 Completion
X2.1 Completion shall not be achieved until the distribution network operator has energised the new substation, and the Subcontractor shall complete the works regardless of any delay by the network operator.
X3 Payment
X3.1 Payment is due 30 days after the assessment date.
X4 Liability
X4.1 The Subcontractor's total liability shall not exceed the Subcontract Sum.
`,
  },
  {
    name: 'Civils main contract amendment schedule',
    expected: ['PAY_WHEN_PAID', 'LDS_ABOVE_10', 'GROUND_RISK_NO_SI'],
    text: `
Clause 2.1 The Contractor shall carry out and complete the Works in accordance with the Contract Documents.
Clause 4.9 Payment to the Contractor is conditional upon receipt by the Employer of the corresponding funding drawdown from the Funder.
Clause 2.32 Liquidated damages shall be payable at the rate of £20,000 per week. There shall be no cap on liquidated damages.
Clause 2.12 The Contractor accepts the risk of all ground conditions, including obstructions in the ground, whether or not foreseeable.
Clause 6.1 The Contractor shall take out insurance against injury to persons and property.
`,
  },
  {
    name: 'Roofing subcontract',
    expected: ['ON_DEMAND_OR_LARGE_BOND', 'RETENTION_NO_RELEASE_DATE'],
    text: `
1. The Subcontract Sum is £640,000.
2. The Subcontractor shall provide a performance bond in the sum of 20% of the Subcontract Sum within 14 days of the date of this Subcontract.
3. Retention of 3% shall be deducted from each payment. Retention shall be released only when the Contractor receives release of retention under the Main Contract.
4. The Subcontractor shall exercise reasonable skill and care in the performance of its design obligations.
5. Payment shall be made within 30 days of the due date.
`,
  },
  {
    name: 'Fit-out package with design',
    expected: ['FITNESS_FOR_PURPOSE', 'UNCAPPED_INDEMNITY'],
    text: `
7.1 The Subcontractor shall design the joinery so that, when completed, it is fit for purpose.
7.2 The Subcontractor shall hold harmless and indemnify the Contractor in full in respect of any claim by the Employer arising out of the Subcontract Works.
7.3 The Subcontractor's liability for loss of profit is limited to £250,000 in aggregate.
9.1 The Contractor shall pay the Subcontractor within 21 days of the final date for payment.
`,
  },
  {
    name: 'Piling subcontract',
    expected: ['GROUND_RISK_NO_SI', 'UNCAPPED_LIABILITY', 'CROSS_CONTRACT_SET_OFF'],
    text: `
3. Ground
3.1 The Subcontractor takes the risk of sub-soil conditions on a fixed-price basis and shall be solely responsible for any additional work arising from them. No site investigation has been carried out.
5. Liability
5.1 There shall be no limit on the Subcontractor's liability for delay.
6. Payment
6.1 The Contractor may deduct from any payment any sum due to it from the Subcontractor under other contracts or projects.
8. Disputes
8.1 Either party may refer a dispute to adjudication at any time.
`,
  },
  {
    name: 'Highways works contract',
    expected: ['THIRD_PARTY_COMPLETION', 'LDS_ABOVE_10'],
    text: `
21. Completion
21.1 The Contractor shall complete the works on or before the Completion Date, including the diversion of apparatus by statutory undertakers, for which no extension of time will be given.
22. Damages
22.1 Delay damages of £8,000 per day shall apply, capped at 25% of the Contract Price.
23. Defects
23.1 The defects date is 52 weeks after Completion.
24. Retention
24.1 Retention of 3% is held and half is released at Completion, the balance at the defects date.
`,
  },
  {
    name: 'Steel frame subcontract',
    expected: ['PAY_WHEN_PAID', 'EQUIPMENT_NOT_SUPPLIED'],
    text: `
4. Payment
4.1 Back-to-back payment terms shall apply: sums are payable to the Subcontractor only once the Contractor has been paid by the Employer.
10. Guarantee
10.1 The Subcontractor warrants the performance of the free-issue steel supplied by the Employer.
11. Programme
11.1 The Subcontractor shall comply with the Contractor's programme as revised from time to time.
12. Bond
12.1 The Subcontractor shall provide a default bond of 10% of the Subcontract Sum.
`,
  },
  {
    name: 'Drainage subcontract, short form',
    expected: ['RETENTION_NO_RELEASE_DATE', 'UNCAPPED_INDEMNITY'],
    text: `
1. The Subcontractor shall carry out the drainage works shown on the drawings.
2. The Contractor shall hold retention of 5% of the value of the works.
3. The Subcontractor shall indemnify the Contractor against any and all claims, damages and liabilities, without limit.
4. Payment shall be made 28 days after receipt of a valid invoice.
`,
  },
  {
    name: 'M&E design and build subcontract',
    expected: ['FITNESS_FOR_PURPOSE', 'ON_DEMAND_OR_LARGE_BOND', 'CROSS_CONTRACT_SET_OFF'],
    text: `
2.4 The Subcontractor warrants that the completed building services will be fit for the purposes stated in the performance specification.
16.1 The Subcontractor shall deliver a bond payable on first written demand without proof of default.
17.1 The Contractor shall be entitled to withhold from sums due under this Subcontract any amount it claims under any other subcontract with the Subcontractor.
18.1 The Contractor shall not be liable to the Subcontractor for loss of profit.
`,
  },
  {
    name: 'Demolition and enabling works',
    expected: ['GROUND_RISK_NO_SI', 'THIRD_PARTY_COMPLETION'],
    text: `
5. The Subcontractor is deemed to have inspected the site and accepts all risk of contaminated ground and underground obstructions, at its own risk.
6. Completion of the enabling works is dependent on utility companies disconnecting supplies, and the Subcontractor bears the risk of their delay.
7. The Contractor shall pay within 30 days of the due date.
8. Liability for each claim is limited to the value of the work.
`,
  },
  {
    name: 'Brickwork subcontract',
    expected: ['LDS_ABOVE_10', 'PAY_WHEN_PAID'],
    text: `
1. Programme: the Subcontractor shall complete each section on the date in the Appendix.
2. LADs: £2,500 per week per section, with no limit on the aggregate.
3. Payment: payment shall be made within 7 days after the Contractor's receipt of payment from the Employer.
4. Retention: 5%, half released at practical completion and the remainder 12 months later.
`,
  },
  {
    name: 'Lift installation contract',
    expected: ['EQUIPMENT_NOT_SUPPLIED', 'UNCAPPED_LIABILITY'],
    text: `
8.1 The Supplier shall provide a 5 year guarantee covering the lift shafts and motor rooms, which are provided by the Client.
9.1 Nothing in this Contract limits liability for death or personal injury caused by negligence.
9.2 The Supplier's liability for breach of this Contract is uncapped.
10.1 Payment is due 30 days from invoice.
`,
  },
  {
    name: 'Façade retrofit subcontract',
    expected: ['RETENTION_NO_RELEASE_DATE', 'ON_DEMAND_OR_LARGE_BOND', 'LDS_ABOVE_10'],
    text: `
4. Retention money shall be held until the end of the Main Contract and shall not be released until the final account is agreed under the Main Contract.
5. The Subcontractor shall provide a parent company guarantee and a performance bond equal to 12.5% of the Subcontract Sum.
6. Liquidated and ascertained damages: £3,000 per day, limited to 20% of the Subcontract Sum.
7. The Subcontractor's design liability is limited to the level of its professional indemnity insurance.
`,
  },
  {
    name: 'Rail possession works',
    expected: ['THIRD_PARTY_COMPLETION', 'FITNESS_FOR_PURPOSE', 'CROSS_CONTRACT_SET_OFF'],
    text: `
14.1 The Contractor shall achieve Completion within the possessions granted by the network operator and shall complete the works irrespective of any possession cancelled by a third party.
14.2 The Works shall be fit for their intended purpose.
14.3 The Employer may contra-charge against monies due under this contract any sums it is owed by the Contractor under any other contract.
15.1 The Contractor's design shall be carried out with reasonable skill, care and diligence, and the Contractor gives no warranty of fitness for purpose.
`,
  },
  {
    name: 'School extension, amended standard form',
    expected: ['UNCAPPED_INDEMNITY', 'PAY_WHEN_PAID', 'GROUND_RISK_NO_SI'],
    text: `
Clause 6.1 The Contractor shall indemnify the Employer against any expense, liability, loss, claim or proceedings in respect of injury to property, and such indemnity shall be unlimited.
Clause 4.12 The Employer shall not be obliged to pay the Contractor unless and until grant funding for the relevant stage has been received.
Clause 2.40 The Contractor takes the risk of ground conditions and shall not be entitled to an adjustment of the Contract Sum for them.
Clause 2.41 The Contractor shall be entitled to an extension of time for exceptionally adverse weather.
`,
  },
  {
    name: 'Scaffolding hire and erect',
    expected: ['CROSS_CONTRACT_SET_OFF', 'RETENTION_NO_RELEASE_DATE'],
    text: `
1. Hire charges are invoiced four-weekly in arrears.
2. The Contractor may set-off any sum due to it from the Subcontractor under any contract between the parties.
3. A retention of 2.5% shall be held, with no date fixed for its release.
4. The Subcontractor's liability is limited to £1,000,000 per event.
`,
  },
  {
    name: 'Water treatment process package',
    expected: ['EQUIPMENT_NOT_SUPPLIED', 'FITNESS_FOR_PURPOSE', 'UNCAPPED_LIABILITY', 'LDS_ABOVE_10'],
    text: `
5.1 The Subcontractor shall warrant the process performance of the whole plant, including pumps and filters supplied by the Employer.
5.2 The plant shall be fit for the purpose of treating the flows in the Employer's Requirements.
6.1 The Subcontractor's liability for performance shortfall shall not be limited.
7.1 Liquidated damages for delay are £10,000 per day.
7.2 Performance liquidated damages are payable for each shortfall in output.
8.1 Payment is due monthly on the valuation date.
`,
  },
];

/** Clauses that are not no-go terms, in the words a reader might mistake for one. */
export const BENIGN: string[] = [
  "9.1 The Subcontractor's total liability under this Subcontract shall not exceed the Subcontract Sum.",
  '12.1 The Subcontractor shall provide a default bond of 10% of the Subcontract Sum.',
  '15.1 The design shall be carried out with reasonable skill and care, and the Subcontractor gives no warranty that the works are fit for purpose.',
  '4.1 Retention of 3% is held; half is released at practical completion and the balance on the expiry of the rectification period.',
  '6.2 Liquidated damages of £1,000 per week apply, capped at 5% of the Subcontract Sum.',
  '8.3 The Subcontractor shall indemnify the Contractor against third-party claims caused by its negligence, up to a maximum of £5,000,000.',
  '2.5 The Contractor shall be entitled to an extension of time where completion is delayed by statutory undertakers.',
  '3.3 The Employer will provide the site investigation report, and the Contractor shall be entitled to relief for ground conditions that differ materially from it.',
  '7.7 Payment is due 14 days after the due date, whether or not the Contractor has been paid by the Employer.',
  '11.2 The Contractor may set off sums properly due under this Subcontract only, following a pay less notice.',
];
