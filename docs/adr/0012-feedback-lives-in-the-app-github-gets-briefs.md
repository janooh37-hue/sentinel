---
status: accepted
---

# Feedback lives in the app; GitHub gets only Engineering briefs

Staff need a way to send a Problem, an Improvement, or a Help question from
inside the app and to follow what happens to it. Engineering work on this
repository is already tracked in GitHub issues and driven by the task pipeline
(`docs/superpowers/specs/2026-08-23-task-pipeline-design.md`), so it is tempting
to create a GitHub issue for every Feedback submission and track it there.

The repository is public. Staff write in their own words about their own work,
so their text will contain employee names, medical leave, violations, and
fragments of Secret records. Staff have no GitHub accounts, and the office
server's internet connection is intermittent.

## Decision

- The app's database on the office server is the only source of truth for
  Feedback submissions: their text, Replies, Owner notes, Feedback status,
  Related submissions, and Closure reasons. Sending one needs only the office
  network.
- Nothing reaches GitHub automatically. When work is needed, the owner writes an
  Engineering brief: a de-identified description with synthetic reproduction
  steps and acceptance criteria, never the Submitter's words, names, or
  screenshots. One brief may serve several Feedback submissions, and one
  submission may need several briefs.
- GitHub state never sets a Feedback status by itself. A merge closes its issue
  (`Closes #N`) but deploys stay manual (ADR 0011), so a submission is Resolved
  only once its fix runs in production. Until then it is Awaiting rollout.
- Walker Friction findings keep going straight to GitHub and never enter the
  Feedback inbox.

## Considered options

- **A GitHub issue per submission, synced both ways:** rejected. It publishes HR
  data, fails offline, and floods the task pipeline with Help questions and
  related reports.
- **A redacted copy of each submission:** rejected. Redaction of free text is
  never complete, and a public leak cannot be recalled.
