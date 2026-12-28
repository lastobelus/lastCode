# How LastCode's guidance limits complexity accretion

**Analysis date:** 2026-12-13. Quotes and evidence rechecked 2026-12-18.

This is a dated snapshot for readers who know T3 Code and have seen Codex Sol
accrete complexity, but don't know the LastCode fork. The skills and instructions
it quotes are the authority on current behaviour, and they will drift from this
page.

A **complexity accretion spiral** is a review loop that grows instead of
converging: each round of fixes adds machinery, pulls in adjacent paths, and
invites more findings.

## Summary

Most of the guidance doesn't tell the implementer to write less. It limits what a
review finding can demand, gives the implementer a fixed response to each kind of
finding, and hands a loop that won't settle to a judge who didn't write the code.
Each layer asks the same question: does the intent need this?

The guidance lives in two places:

- **Global guidance**, shared by Claude and Codex across projects: the `council`,
  `review-loop`, `babysit`, `churn-gate` and `full-send` skills, plus global agent
  instructions. Its repository, `lasto-env`, is private, so those PR links open
  only for people with access. The relevant text is quoted here.
- **This repository**: [AGENTS.md](../../AGENTS.md), the project skills, and the
  instructions LastCode gives agents that brief other agents.

## The layers

### 1. Settle scope before code exists

A council is a panel of reviewer models that scores a draft. When the owner asks
for one alongside a fix or feature, it judges the plan first
([lasto-env #78](https://github.com/lastobelus/lasto-env/pull/78)):

> draft the implementation plan in this thread and run council on it before
> writing code.

Councils can spiral too, so the skill tells the author to resist growth, and a
stalled council must report it
([lasto-env #68](https://github.com/lastobelus/lasto-env/pull/68)):

> Do not let repeated reviews result in scope creep. It is your job to fight to
> keep scope limited.

> **Growth:** what each round added to the design. Rising scores with a growing
> design can be a spiral, not progress.

This repository's [review-plan](../../.agents/skills/review-plan/SKILL.md) skill
also has a KISS lens: "simpler architecture, duplicate logic, unnecessary
compatibility layers, YAGNI, migration churn."

### 2. Stop unlikely edge cases from becoming blockers

A common way in: a reviewer finds a plausible race, the implementer adds a lock,
and the lock creates new findings. The standard reviewer brief in `review-loop`
sets severity by consequence
([lasto-env #29](https://github.com/lastobelus/lasto-env/pull/29)):

> blocker = intended case wrong. should = real bug users or callers hit because of
> this change. nit = the rest, including races and edges unlikely to be hit given
> near-term use, or cheaper to recover from than to prevent. Weigh impact x
> likelihood x unique vector: a rare leak of payment data is a should; the same
> race behind a private network is a nit.

The same brief makes over-building something a reviewer can report:

> Find bugs, broken callers, mismatches with intent, and code the intent does not
> need.

The idea appeared a month earlier in the global Codex instructions
([lasto-env #21](https://github.com/lastobelus/lasto-env/pull/21)):

> Only after the immediate need is satisfied, address races, concurrency, and
> security concerns that would matter only under repeated, concurrent, or
> unattended use; raise them as follow-ups instead of gating delivery on them.

### 3. Fix the response to each finding

`review-loop` has the implementer re-judge every finding, then respond by rule:

> Agree → make the smallest fix, preferring to delete or narrow code over adding a
> helper, lock, cache or option.

> Nit → decline it and number it as a follow-up.

> If review has grown the diff, cut it back.

Declined nits become numbered follow-ups in the report, which the owner can have
filed as issues. A run stops at three rounds by default, or five when a security,
auth, data-loss or concurrency blocker is open with evidence behind it.

### 4. Tag where each finding came from

From round two, the implementer tags every new finding:

> _Caused_: a review fix introduced it or made it reachable.

> _Missed_: this change's own code, unchanged since round 1.

> _Adjacent_: behaviour from before the base. It becomes a follow-up.

The tags separate three problems that otherwise look alike. _Caused_ findings are
the signature of a spiral. _Missed_ findings mean an earlier review wasn't thorough
enough. _Adjacent_ findings are scope drift, and leave the PR.

The `babysit` skill keeps one round count across local reviews and Codex reviews
on GitHub. If an accepted blocker or should is open, it escalates when that finding
is _caused_, from the second Codex round on, or when the count reaches five
([lasto-env #30](https://github.com/lastobelus/lasto-env/pull/30)).

### 5. Give the decision to a fresh judge

`churn-gate` runs when `review-loop` reaches its cap unclean, when a dispute stays
open after two replies, or when `babysit` escalates. The implementer must start a
fresh judge, even when it runs the same model, "so the judge comes in unanchored."
The judge was Claude Opus at first and has been Claude Fable since
[lasto-env #56](https://github.com/lastobelus/lasto-env/pull/56). It looks for:

> machinery the intent does not need

> fixes spreading into paths adjacent to the intent

> findings in each round that the previous round's fixes created

It returns one of two verdicts
([lasto-env #37](https://github.com/lastobelus/lasto-env/pull/37)):

> **MEDIUM:** the implementer can fix this by cutting. List the exact cuts and the
> findings to move to follow-ups.

> **HIGH:** the change is cheaper to redo than to repair. Write a revised plan for
> a fresh start from the base, naming each trap to avoid.

After a HIGH verdict the owner has 30 minutes to step in. With no reply, a fresh
implementer restarts from the base on a new branch.

An earlier version had a middle level where the judge refactored the code in
place. In the three runs compared, that ended with more lines and no fewer serious
bugs than cutting or restarting, so it was removed.

### 6. Keep the guidance from accreting

A rule added after every failure is the same spiral in prose.
[AGENTS.md](../../AGENTS.md) says what to do instead
([#415](https://github.com/lastobelus/lastCode/pull/415)):

> Otherwise change the sentence that misled, in the one file that owns the rule,
> and point to it from anywhere else that needs it. State the rule and its reason.
> The attempts that failed along the way do not each need a prohibition.

Agents briefing other agents are also told not to add constraints
([#942](https://github.com/lastobelus/lastCode/pull/942)):

> Say what suffices; make scope exclusive only if the owner does. Add no methods,
> per-record reports, response formats or constraints.

### 7. What comes from upstream, and what the fork adds

Several rules came from upstream T3 Code:

- The note in AGENTS.md: "Do not introduce machinery because it looks
  architecturally impressive" and "Fight scope creep"
  ([t3code #4782](https://redirect.github.com/pingdotgg/t3code/pull/4782)).
- "One request is one PR"
  ([t3code #15041](https://redirect.github.com/pingdotgg/t3code/pull/15041)).
- A [keep bar for tests](../internals/15_testing.md): a fix needs proof, but the
  proof isn't automatically a permanent test
  ([t3code #49340](https://redirect.github.com/pingdotgg/t3code/pull/49340)).

The fork's [placement rules](fork-conventions.md#where-lastcode-changes-go) serve
mainly to reduce rebase conflicts, but they also contain a change: new behaviour
goes in fork-owned modules, joined to upstream files through a few small seams
([#721](https://github.com/lastobelus/lastCode/pull/721),
[#769](https://github.com/lastobelus/lastCode/pull/769)).

## Evidence from use

The research found `churn-gate` runs on five LastCode PRs, with six verdicts. All
six were MEDIUM.

| PR                                                      | Judge       | What the judge found                                                                                                                          | Result                                                                 |
| ------------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| [#633](https://github.com/lastobelus/lastCode/pull/633) | Opus        | Review had grown the diff from +148/−8 to +404/−10, but the design was converging. "What drives the spiral now is the process, not the code." | Cut one fallback branch, ran one narrow check, merged                  |
| [#634](https://github.com/lastobelus/lastCode/pull/634) | Opus        | "Each round found another case of the same cycle, which is the spiral pattern." The last fix had reached the root cause.                      | Corrected a comment, stopped reviewing that family of findings, merged |
| [#639](https://github.com/lastobelus/lastCode/pull/639) | Opus, twice | Converging both times. The second judge replaced submodule handling with a one-line hint.                                                     | Merged after 4 local and at least 10 GitHub review rounds              |
| [#852](https://github.com/lastobelus/lastCode/pull/852) | Fable       | "Not a spiral." The gate had tripped on round count alone.                                                                                    | No cuts required, merged                                               |
| [#860](https://github.com/lastobelus/lastCode/pull/860) | Fable       | One finding was caused by an earlier fix. Both came from clean-up the intent never needed.                                                    | Removed the clean-up, so neither bug could occur, merged               |

#860 is the clearest example of the intended effect: the judge deleted the source
of the findings instead of guarding against them. In #633, #634 and #852 the
verdict mattered at least as much for ending further review rounds.

Before the two-level gate shipped, its judge, then Opus, was replayed on past
changes:

| Case                                                   | HIGH verdicts |
| ------------------------------------------------------ | ------------- |
| 13 earlier LastCode review states                      | 0 of 26       |
| A change in another project that its owner later redid | 4 of 4        |
| A borderline change in a third project, early states   | 2 of 8        |
| The same borderline change, late states                | 4 of 6        |

## Limits

- **The restart path is unproven in use.** The research found no live HIGH
  verdict.
- **Nothing here shows that loops got shorter overall.** Round counts weren't
  compared before and after the guidance changed. The evidence shows targeted
  cuts and stopped loops on individual PRs.
- **The judge replays don't cover the current judge.** They used Opus; live runs
  since #56 use Fable.
- **There may be other runs.** Archived threads were searched by title, not full
  text.

## Method

The analysis covered PRs merged from 2026-09-01 to 2026-12-13 in `lasto-env` and
in this repository, plus the threads where `churn-gate` was designed and used. The
quotes were checked against the guidance files on 2026-12-18, and the verdicts
against the judges' replies and the PR descriptions.
