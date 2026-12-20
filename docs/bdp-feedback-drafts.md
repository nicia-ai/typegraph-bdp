# BDP feedback drafts · 20 December 2026

Unsent drafts only, checked against upstream [`b90946c4`][main]. The status of every item is in
[upstream-feedback.md](./upstream-feedback.md#open-upstream-items).

Two earlier drafts are now posted: [#1114][version] (RC6 and RC7 advertise the same version) and [#1115][yaml]
(installable YAML for the domain packages).

The 16 December drafts are withdrawn because the new contract answers them. Invocation tracing is optional, as the Slack
draft asked, and `enumerate` is gone, which moots the `after` question.

## GitHub issue · Consent for a previewed delete

Reopens our [#951 comment][preview], which got no reply before the merge. The Annotation draft now gives it a concrete
case and marks [additional consent][annotation] as still under review.

> **Core delete: let a caller refuse a delete whose affected set grew after the preview**
>
> 1. Preview deleting issue A at r7. `affected` lists A and one Comment.
> 2. Someone adds a second Comment. It has its own identity, so A stays at r7.
> 3. Delete A with `cascade: true` and `ifRevision: r7`. Both Comments are retired, and the caller never saw the second.
>
> `write-preview` says execution recomputes the set and a preview confers no reservation. That is right for a caller who
> means "whatever depends on A". A person confirming a list has no way to say "only these".
>
> Could `DeleteResult` carry an optional opaque token for the previewed set, accepted by `delete` as a guard? A
> changed set would fail with `precondition-failed` and delete nothing. Like the other guards, a service could decline
> it in `DeleteLimits`.

## GitHub issue · Markdown for an informal type

Small, and not blocking. Until it is answered we will render front matter only.

> **Show: is a resource with an informal type covered by Markdown Projection?**
>
> `show-media` offers Markdown for a resource "covered by Model Markdown Projection", and renders with "the installed
> type's presentation metadata". A resource with an informal type has no installed type. Should `GET /{id}` without
> `Accept` return Markdown with every property in front matter, or is the resource outside the rule and served as JSON?

[main]: https://github.com/gastownhall/bdp/tree/b90946c40ce6e007353b3f1c3415de1852d59c9d
[preview]: https://github.com/gastownhall/bdp/pull/951#discussion_r4934720550
[annotation]: https://github.com/gastownhall/bdp/blob/b90946c4/specs/src/packages/annotation/rc7/annotation.lumen.md
[version]: https://github.com/gastownhall/bdp/issues/1114
[yaml]: https://github.com/gastownhall/bdp/issues/1115
