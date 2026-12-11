---
description: "GitHub text follows the gh-writing skill; read it before writing a PR, issue, commit, branch or review reply"
alwaysApply: true
---
# GitHub-facing writing

Before writing a PR body, an issue body, a commit message, a branch name, or a reply to a
review comment, read `skill://gh-writing`. It holds the block skeletons, which blocks each
change type uses, and the rules for when work becomes an issue at all.

Three documents, three readers. A commit informs an engineer reading `git log` years from
now with no browser open. A PR body gets a reviewer to approve this week. An issue gets a
maintainer to schedule. Never paste one into another.

A review reply is written in the dev's own voice: first person, one or two sentences,
framed softly as opinion (`I think`, `I don't think`, `I'd rather`), with no evidence dump
and no summary comment restating the inline replies.

The reader has not read the conversation that produced the work. A sentence that only
makes sense to someone who was in it does not belong in the document. Any `#N`, ADR, or
internal nickname carries its load-bearing fact in the same sentence.

Shorter is better, with no fixed limit. Cut exposition, never evidence.

A suggested commit is a subject line only; a body comes only when the dev asks for one.

Bodies go in a file, so `gh pr create --body-file` rather than an inline `--body` or a
heredoc.

Writing style for these documents, and for everything else a human reads, is
`rule://plain-voice`.
