# Fire safety — assumptions and open questions

Each item is something the platform assumes because the law or the pack leaves
it to judgement. None has been reviewed by a qualified lawyer or fire engineer.
They are listed so the review knows exactly what to check.

## Legal review

1. **No rule has been reviewed.** The 58 rules are the pack's, unchanged, each
   `DRAFT_REQUIRES_LEGAL_AND_TECHNICAL_REVIEW`. The platform computes what each
   would mean and labels it advisory. It enforces nothing and sends nothing.
2. **Research date.** The pack's research date is carried with the rule set and
   shown beside every evaluation. Law that changed after it is not reflected.

## The predicates

3. **Commencement dates** (`predicates.ts`, `COMMENCEMENT`):
   FSA21 in England 16 May 2022; FSA21 in Wales 1 October 2021; FS22
   23 January 2023; REP25 6 April 2026. Compared on the Europe/London calendar
   date.
4. **Scotland and Northern Ireland** have neither FSA21 nor the English
   regulations: every predicate is `NO` there. Their own regimes are not
   modelled.
5. **Wales** has FSA21 scope and none of FS22 or REP25.
6. **Height** is the top storey height in whole millimetres, measured as
   Approved Document B Appendix D describes. The person drafting states how it
   was measured; the verifier attests it. The platform does not compute a
   height from a model.
7. **Thresholds are strict**: door checks over 11 m (11,001 mm and more);
   FS22 high-rise at 18,000 mm or seven qualifying storeys, either alone.
8. **Qualifying storeys** are counted by the person, not derived. Whether a
   basement or a roof plant room counts is their judgement, recorded in the
   measurement basis.
9. **Whether the Fire Safety Order applies** is recorded as a verified fact,
   not inferred. FSA21 scope rests on it.
10. **Exclusions** under FS22 and REP25 are one verified yes/no each. Which
    exclusion applies is the person's judgement, recorded in the basis.
11. **REP25 regulation 10(4)**: outside FS22 high-rise, a secure information
    box is needed only where the fire and rescue authority asks for paper and
    there is no box. The profile holds no such fact, so that rule is `UNKNOWN`,
    never `NO`, for a specified-REP building that is not high-rise.
12. **FS22 high-rise is not a higher-risk building** under the Building Safety
    Act 2022. The platform does not classify higher-risk buildings.

## Duty scope

13. A **proposed** profile, or a building under construction, has future
    duties: the rules are shown as forecasts for readiness, never as current
    duties.
14. **Uncertain** duty scope (it is not clear whether the building is
    occupied) is carried as stated; the rules still show what would apply.

## Records

15. Several **Responsible Persons** may hold duties in one building, each for
    a part, and none needs an account. The platform records them; it does not
    decide who the Responsible Person is.
16. The platform **does not decide competence**. A verifier states theirs, in
    words, and is accountable for it.
