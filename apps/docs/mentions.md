# Mentions & Notifications

Booking comments can mention people (`@Sam`) and role groups
(`@Base users`). A mentioned person sees a row in the Notifications inbox at
once, with a live unread count in the sidebar, gets a push on their phone, and
gets one email ten minutes later if they still have not read it.

## Where the code lives

| Part                                                  | File                                                                              |
| ----------------------------------------------------- | --------------------------------------------------------------------------------- |
| The tag, placeholders and the 10-person rule          | `apps/webapp/app/utils/mention-markdoc.ts`                                        |
| Who can mention whom, who can be mentioned            | `apps/webapp/app/modules/notification/mention-eligibility.server.ts`              |
| Writing rows, announcing, queueing jobs               | `apps/webapp/app/modules/notification/service.server.ts`                          |
| Role mention fan-out job                              | `apps/webapp/app/modules/notification/fan-out.server.ts`                          |
| Delayed email job                                     | `apps/webapp/app/modules/notification/mention-email.server.ts`                    |
| The `mention-queue` and `mention-email-queue` workers | `apps/webapp/app/modules/notification/worker.server.ts`                           |
| Saving a booking comment                              | `apps/webapp/app/modules/booking-note/service.server.ts` (`createBookingComment`) |
| The phone's comments, with the names to show          | `apps/webapp/app/routes/api+/mobile+/bookings.$bookingId.activity.ts`             |
| Picker matching                                       | `packages/labels/index.js` (`matchMentionTerms`)                                  |
| Who may mention a role                                | `packages/permissions/src/policies.ts` (`notifications.mentionRoleGroups`)        |

## How a mention travels

1. The comment's transaction writes the comment, one `Mention` and one
   `Notification` per person named, and one `RoleMention` per role.
2. After the commit, the people named are told: their open tabs refetch the
   unread count (the `notificationsChanged` signal on the notification bus and
   the SSE stream), and one `sendPush` goes to all of them.
3. Also after the commit, one queue write adds the comment's email job (ten
   minutes out, on `mention-email-queue`) and one `fanOut` job per role
   mention (on `mention-queue`).
4. The `fanOut` job writes the role's members' rows in batches of 500 with
   `skipDuplicates`, and announces and pushes only the rows it inserted. Safe
   to run twice.
5. The email job sends each person who has not read the comment one email
   listing every unread, not yet emailed mention of theirs on that booking.
   For each person it checks again that
   they may still be told and have emails on, claims their rows by stamping
   `emailQueuedAt`, and hands the email to the mail server itself, at once.
   It never uses the shared `email-queue`, so booking and invite emails
   waiting there for a retry never wait behind mention emails.

In the phone app, tapping the push opens the booking's comments at that
comment. Reading it there does not mark the notification read: the count stays
until it is read on the web, and the email still goes out.

A job that fails to queue is logged to Sentry with its ids. A job whose last
attempt fails is logged with its ids; an attempt that expires is retried or
dropped by pg-boss without reaching that log. Nothing sweeps for lost jobs. For
people named in a comment, a lost job costs at most one email: their inbox
rows, count and push never depend on a job. A role mention's members are
written only by its fan-out job, so a lost fan-out job reaches nobody until it
is queued again by hand from the logged `roleMentionId`.

An email job handles at most 50 recipients a run and queues a follow-on job
for the rest, starting after the last recipient it handled. The
`mention-email-queue` worker runs one job at a time per machine, and a job
pauses 250 ms after each email (sent or refused), so one machine sends at
most four mention emails a second. 300 people take 300 times (the mail server's reply time + 250 ms):
about a minute and a half when the server answers at once, about six minutes
when it takes a second per email. An email that fails releases its rows and
the job retries: 12 times, 5 minutes apart, so a mail server that is down for
an hour still gets the emails afterwards. One already sent is not sent again.
Two cases lose an email, and the notification stays in the inbox: a machine
that stops between claiming a person's rows and sending, and a send still
waiting on the mail server when its job expires (30 minutes), whose rows a
retry skips as claimed. One case sends an email twice: the mail server
accepted it but the connection dropped before it answered, so the send
counts as failed, the rows are released and a retry sends it again. A row
that another comment's email claimed and released is sent by its own
comment's job, unless that job ran during the seconds the row was claimed. A fan-out job retries 3 times, from 30 seconds
apart, doubling.

A comment can hold up to 50 mention chips, counting each time a person is
named (`MAX_MENTION_TAGS_PER_NOTE`), and mention up to 10 distinct people.
A chip is stored as a much longer tag than its placeholder, so the chip limit
bounds how far a comment grows past the length checked on its text.

## Rules

- At most 10 people per comment; above that the save is refused with a field
  error. A role does not count toward the 10.
- Each role at most once per comment.
- Only owners, administrators and managers may mention a role
  (`notifications.mentionRoleGroups`). The owner is never offered as a role
  (`notifications.offeredAsRoleGroup`).
- A role is offered only when at least one member of it may be told about the
  booking.
- Never compare roles in this code; ask `@shelf/permissions` (`isInRoleGroup`,
  `mentionableRoleGroups`, the policy fields).

## Real-database tests

The guarantees that rest on the database (a fan-out run twice inserts nothing,
a person named and reached through a role gets one row, two email jobs never
claim the same row, the cascades, the inbox's scoping) are pinned by the
`notification-*.db.test.ts` files in `apps/webapp/test/db/`. They run with the
other real-database tests in the "Database tests" job of CI, and locally with
`pnpm webapp:test:db` against a throwaway database whose name ends in `_test`
(see `apps/webapp/vitest.db.config.ts`). Each file creates its own workspace
and people (`ZZ ... Test`, `example.com`) and deletes them at the end.
