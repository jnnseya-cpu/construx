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

## Assets and the schedule

17. **End of month.** A check owed a calendar month after 31 January is owed on
    the last day of February (28th, or 29th in a leap year), and likewise for
    any day the later month lacks. This is the earlier, conservative date. A
    competent reviewer confirms the policy.
18. **What counts as a check undertaken.** A PASS or a FAIL. A FAIL is a check
    that found a fault. PARTIAL, NOT_TESTED and NO_ACCESS are not checks
    undertaken and never move the next due date.
19. **"At least every N months"** is read as: the next check is owed on or
    before the date N calendar months after the last check actually made. It
    is overdue the day after.
20. **Door observations** are the four recommended in the FS22 fire door
    guidance — damage, gaps and seals, the self-closing device, obstruction.
    They are not a legal threshold. A self-closing device recorded as *not
    fitted* on a door registered with one is treated as a defect.
21. **Best endeavours** has no number of attempts in law. The platform requires
    at least one recorded attempt since the last check and a review by a person
    who recorded none of them. Whether the attempts amount to best endeavours
    is that person's judgement.
22. **Reminder windows** (7 days monthly, 14 quarterly, 30 annual) are internal
    reminders. They are shown as such and are not legal dates.
23. **Monthly regime scope.** Lifts designated for firefighters or evacuation,
    all key equipment and all additional essential equipment registered on a
    building where FS22-07-MONTHLY applies. Whether a particular system is in
    scope is the Responsible Person's judgement, recorded by registering it.


## Faults and the regulation 7(3) reports

24. **London time.** A time a person enters is London wall-clock time. In the
    hour the clocks skip in March no time exists, and one entered there is
    refused. In the hour they repeat in October a time is ambiguous and is read
    as the earlier instant, which starts the 24 hours sooner.
25. **Twenty-four hours** is 86,400 seconds of elapsed time from the instant
    the fault was identified, not the same clock time the next day: across a
    clock change those differ by an hour. Restored at exactly 24 hours is put to
    a person, because whether "within" includes the boundary is a legal question.
26. **Which faults the condition reaches.** Equipment registered under the
    monthly-check regime in a building where that regime applies on the verified
    profile. An ordinary lift, a door or anything else is tracked for repair
    only. Where scope is not settled (no verified profile, a lift of unknown
    designation) the report track runs until a person settles it, rather than
    being suppressed.
27. **A fault found on a check** was identified on the London date of that
    check; the time within the day is the person's.
28. **Restoration needs a second person.** Until a different person verifies
    the restoration, the clock runs as though the fault is unresolved. Once
    verified, the restoration time recorded is the one used; a fault shown as
    report required only because nobody had verified it then goes to a person's
    decision, never silently to "not required".
29. **The Responsible Person need not have an account.** Whoever approves a
    report states their capacity in words — the Responsible Person, or whom they
    act for and on what authority — and attests. The platform does not decide
    whether that authority is real.
30. **Nothing is sent and nothing is inferred.** A report is sent by a person
    by whatever route the fire and rescue authority accepts. An acknowledgement
    is recorded only when the authority sent one; sending is never taken as
    receipt.

## Residents' instructions and the evacuation plan

31. **A household is a flat and its dates.** The instructions are provided to
    the occupants of each flat; recording that needs the flat, the day, the
    channel and the outcome, and nothing about who lives there. No name or
    contact detail is held, and the schema refuses one.
32. **Moving in and the annual provision are separate occurrences.** A
    household that moves in during a period is given the instructions on moving
    in and again for that period. This is the conservative reading; a competent
    reviewer may decide one provision can serve both.
33. **Before the record.** A household recorded with no move-in date moved in
    before the record began: no move-in provision is claimed as owed. Missed
    annual periods are counted only from the period the household came onto the
    record.
34. **A portal is not provision.** The channels are hand delivery, post, email,
    in person, an accessible format, or other (stated). Publishing on a portal
    is not one of them.
35. **A material change** goes to each household living there on the day the
    new version was approved. Any provision of that version to them on or after
    that day satisfies it. A later move-in is covered by the move-in provision.
    The annual period is not reset.
36. **The evacuation plan's review clock** runs twelve months from the later of
    the version's approval and its last review. Approving an amended version
    starts its own clock. The internal reminder is 30 days.

## Residents whose ability to evacuate is compromised

37. **A reference, not a name.** A case is known by the Responsible Person's
    own housing reference for the resident. Matching it to a person happens in
    their housing system, not here.
38. **No health information.** What is recorded is what was done and when.
    The assessment report stays where it was written; the degree of assistance
    is recorded only when the resident consented to disclose it, in plain
    words.
39. **Representatives.** Parental responsibility, a registered lasting or
    enduring power of attorney, and a Court of Protection deputy are the
    recognised bases. Whether a particular attorney's scope covers this
    decision is the verifier's judgement, recorded as the scope.
40. **Review clock.** Twelve months from the first statement agreed (or the
    assessment, where none was agreed) and twelve months from each review
    after. A resident who declined and has no statement has no clock; the
    reasonable-steps offer is not yet scheduled.
41. **Who may see a case.** The safety and facilities functions and the owner.
    A company that wants a narrower circle uses custom roles.
42. **No data protection impact assessment has been done** for this
    processing. It is for the company that holds the data.

## Publishing a rule and the hold

43. **The company's reviewers, not the platform's.** CONSTRUX publishes no
    rule. A company that publishes one does so through people it names as its
    legal and technical reviewers; the platform records their stated
    qualification and does not verify it.
44. **What a published rule holds.** Only an approval the action registry
    classes as a hold candidate and maps to that rule, on a project linked to
    a building the publication covers. The rule's workflow and evidence text
    is a requirement for the person releasing, not a predicate the machine
    evaluates.
45. **Release.** Used once. A release for a step that creates its record (so
    has no reference yet) lapses at the end of the London day it was given.
46. **A changed rule set.** Signatures attach to the content hash of the rule
    set as read. A build that ships a changed rule file leaves a proposal
    unsignable; a rule already published stays published until withdrawn,
    and the screen shows the hash each was signed against.

## The assistant

47. **A quote is the test.** The assistant's proposal is kept only where the
    words it cites are in the pasted document. That proves the words exist, not
    that the document is current or right: the person who types the fact
    answers for it, and a second person verifies the profile.
48. **Safety material.** A pasted building document is treated as `SAFETY_L2`:
    sent only to a provider the company's owner has cleared for it. The screen
    asks for no resident information, and none is sent from the record.

## Erasing a resident's case

49. **Erasure is destroying the key.** A case on the chain is ciphertext. Once
    its key is destroyed, nobody can read it, and no event is changed or
    removed, so the chain still verifies. This treats encrypted data whose key
    no longer exists as erased. The company's data protection adviser should
    confirm that this is acceptable for its Article 17 duties.
50. **Closed first, and a person decides.** Only a closed case can be erased.
    The platform does not decide whether Article 17(3) requires a case to be
    kept, and it erases nothing on a schedule. A person with approve rights
    erases, giving the basis and the company's reference.
