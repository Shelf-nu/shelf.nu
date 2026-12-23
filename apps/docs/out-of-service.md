# Out of Service

An asset that is broken, in repair or waiting for inspection can be taken
**out of service**, with a reason and an optional expected-back date. While it
is out of service nothing new can start on it, everything already running on
it can still end, and its status badge says so on the web and on the phone.

## The state

Out of service is a state kept beside an asset's status, like Archived. It
lives in four nullable columns on `Asset`:

| Column               | Meaning                                                       |
| -------------------- | ------------------------------------------------------------- |
| `outOfServiceAt`     | When it was taken out of service. `null` means in service.    |
| `outOfServiceReason` | Why, 3 to 200 characters of plain text. Required.             |
| `outOfServiceUntil`  | Expected back, a calendar date with no time. Optional.        |
| `outOfServiceById`   | Who took it out (`User`, set to null if the user is deleted). |

`status` (Available, In custody, Checked out) keeps its meaning. One display
rule, `assetDisplayState()` in `@shelf/labels`, decides what a badge shows in
both apps: Archived wins; otherwise "Out of service" replaces "Available"; an
asset in custody or checked out keeps its status with a red "Out of service"
chip beside it, so the badge never hides that someone holds it.

Nothing happens automatically when the expected-back date passes: the date
then reads as overdue. `toOutOfServiceDateString` reads the column as a bare
`YYYY-MM-DD`, so no time zone shifts it.

Only individually tracked assets have the state. A quantity-tracked pool is
refused with a sentence, and skipped in bulk, the same limit Archiving has.

Kits have no out-of-service column. While a member is out of service, the kits
list and the kit page mark the kit in red, on the web and on the phone, and on
the web the mark's tooltip names the member. An archived member does not count.

## Who can set it

Owners, Administrators and Managers take an asset out of service and put it
back: one at a time from the asset page on the web or the phone, or in bulk
from the asset index on the web (select-all included). Managers hold it
through the `asset: out-of-service` matrix action, not through the "Managers
can edit assets" switch. Base and Self service members cannot, but the badge
shows them the state, and the asset page the reason and the date.

Each change writes one asset note and one activity event
(`ASSET_OUT_OF_SERVICE`, `ASSET_BACK_IN_SERVICE`) in the same transaction.

## What it blocks

Every new start. The server refuses the request, from the web or the phone,
with HTTP 400 and a sentence that names the asset (never 403):

- custody: assign, take, bulk, scanner, kit custody, and adding an asset to a
  kit that is in custody or on an unfinished booking (draft, reserved, ongoing
  or overdue);
- bookings: adding to a booking, reserve, check out, partial check out,
  "Check out remaining" and fulfil.

Book-by-model leaves out-of-service units out of the model's pool.

A kit with an out-of-service member is refused whole, with the member named;
it is never silently booked without it. A member the booking already sent out
does not hold the rest of its kit back. A CSV import that would put such a kit
into custody finishes without that custody and lists the refusal as a warning.

## What stays allowed

Release custody, check in, edit, move location, audits, reminders, notes,
"Report an issue", archive and delete. Adding the asset to a kit that is
neither in custody nor on an unfinished booking is allowed too.

On the web asset page the out-of-service card takes the place of the
"Available for bookings" switch, which returns with its stored setting once
the asset is put back. Until then the setting can still be changed with the
bulk actions "Mark as available" and "Mark as unavailable", or by a CSV
update.

Running things continue: an asset in custody or checked out can be taken out
of service. A booking that still has to send it out cannot be reserved or
checked out whole until it is removed or put back; the booking itself is not
changed. Its other items can still be scanned out. Duplicating a booking keeps
the asset in the new draft, where the same rule holds.

## How it differs

|                   | Out of service                          | Archived                                        | "Available for bookings" off |
| ----------------- | --------------------------------------- | ----------------------------------------------- | ---------------------------- |
| Meaning           | Temporarily unusable                    | Retired, read-only                              | Not to be booked, by choice  |
| Reason, date, who | All three                               | The date only (`archivedAt`)                    | None                         |
| Blocks            | Every new custody, booking or check-out | The same, plus edits, location moves, reminders | Reserve, on the server       |
| Editable          | Yes                                     | No                                              | Yes                          |

With "Available for bookings" off, both apps also leave the asset out of the
booking asset picker and refuse it in an add-to-booking scan list, the website
disables Check out for a booking that holds it, and the lists of Base and Self
service members who do not hold it leave it out. Taking an asset out of service
therefore never touches the switch: members who could find the asset before
still find it, with its reason. Archiving an out-of-service asset is allowed;
reinstating it leaves it out of service, and the toast says so. A duplicated
asset starts in service.

## Migrations

Two migrations hold the schema:
`20261202090000_add_asset_out_of_service` adds the nullable columns, and
`20261202090100_add_asset_out_of_service_activity_actions` adds the two
activity actions. Both only add, and neither converts existing data: an asset
marked not bookable stays as it is. The app reads the columns, so an instance
upgrading from a version without them applies both before the new version
starts. The Docker image does that by default (see
[Docker Setup](./docker.md#database-migrations)).

## For developers

- **Shared guards, one wording.** Three guards refuse a start:
  `assertAssetsAreInService` (`utils/org-validation.server.ts`),
  `assertKitsHaveNoOutOfServiceAssets` (`modules/booking/kit-holds.server.ts`)
  and, for bookings, `assertBookingStartIsInService`
  (`modules/booking/out-of-service-guard.server.ts`), which asks the other
  two, kits first. Refusals carry `additionalData.reason` set to
  `OUT_OF_SERVICE_REFUSAL_REASON` (`"out-of-service"`), and their sentences
  come from `@shelf/labels` (`outOfServiceAssetsRefusal`,
  `kitsWithOutOfServiceAssetsRefusal`). No route writes its own.
- **Booking starts lock, then ask.** Inside its transaction a booking start
  calls `lockAndAssertBookingStartIsInService`, or
  `lockAndAssertBookingDeparturesAreInService`
  (`modules/booking/service.server.ts`) to judge everything the booking still
  has to send out. The caller already holds the row of an existing booking.
  The helper then locks the kits, the asset models the caller names, and the
  assets, every current member of the kits included, in that order, before it
  asks the guard. The read-only `assertBookingStartIsInService` and
  `assertBookingDeparturesAreInService` are only for a check before the
  transaction opens; the transaction asks again under its locks.
- **Custody and kit membership** paths call the asset or kit guard themselves,
  inside the transaction and after the asset rows are locked. Taking an asset
  out of service locks the same row, so a take-out and a start cannot both
  pass.
- **Release and return paths never refuse on it.** Do not add a guard to a
  check-in, release or removal. The web's custody releases (asset page, kit
  page and both bulk actions) do read the state, after the release has
  committed and only to word the toast, through `lookUpReleaseWording`
  (`modules/custody/release-wording-lookup.server.ts`).
- **The registry test.**
  `apps/webapp/test/routes-tests/out-of-service-guards.registry.test.ts`
  parses `app/routes`, `app/modules` and `app/utils` and finds, per function,
  every archived-guard call, every out-of-service guard call and every custody
  or booking start write. Each must be classified `"blocks"` (and the test
  checks it reaches a guard) or allowed with a reason. A new write path fails
  the test until it is classified.
  It also checks the locks: inside a transaction only
  `lockAndAssertBookingStartIsInService` calls a read-only booking guard;
  `app/modules/booking` calls the asset and kit guards only from
  `out-of-service-guard.server.ts`; and every `"blocks"` function there that
  writes a booking start reaches the lock helper.
  Its limits: it sees a status written as a literal (`status: "RESERVED"`,
  `BookingStatus.RESERVED`), not one passed through a variable
  (`data: { status }`), and it checks that a function reaches a guard, not that
  every write in that function runs after it. Treat it as a net for new
  functions, not as proof; the entry-point suites below prove the behaviour.
- **Behaviour per entry point** is pinned by four suites beside it:
  `out-of-service-custody-starts`, `out-of-service-custody-releases`,
  `out-of-service-booking-starts` and `out-of-service-booking-ends`.
- **Scanner drawers** on the web raise `assets-out-of-service` and
  `kits-with-out-of-service-assets` in the assign custody, add to booking,
  partial check-out and fulfil lists, pinned by each builder's manifest test.
  Check-in and release never raise them.
- **The status badge** takes the out-of-service fields as a required prop, so
  a caller that does not pass them does not build.
