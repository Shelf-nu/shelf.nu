# Out of Service

An asset that is broken, in repair or waiting for inspection can be taken
**out of service**, with a reason and an optional expected-back date. While it
is out of service nothing new can start on it, everything already running on
it can still end, and every screen on the web and the phone says so.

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
chip beside it, so the badge never hides who holds it.

Nothing happens automatically when the expected-back date passes: the date
then reads as overdue. The date travels as a bare `YYYY-MM-DD` so no time zone
shifts it (`toOutOfServiceDateString`).

Only individually tracked assets have the state. A quantity-tracked pool is
refused with a sentence, and skipped in bulk, the same limit Archiving has.
Kits have no state of their own: a kit with an out-of-service member shows a
red "Has out-of-service asset" chip naming it.

## Who can set it

Owners, Administrators and Managers take an asset out of service and put it
back, one at a time from the asset page or in bulk from the asset index
(select-all included). Managers hold it through the `asset: out-of-service`
matrix action, not through the "Managers can edit assets" switch. Base and
Self service members cannot, but they see the state, the reason and the date
wherever they see the asset.

Each change writes one asset note and one activity event
(`ASSET_OUT_OF_SERVICE`, `ASSET_BACK_IN_SERVICE`) in the same transaction.

## What it blocks

Every new start, refused on the server with HTTP 400 and a sentence that names
the asset (never 403):

- custody: assign, take, bulk, scanner, kit custody, adding an asset to a kit
  that is in custody or on an active booking, and the phone;
- bookings: adding to a booking, reserve, check out, partial check out,
  "Check out remaining", fulfil, and book-by-model availability.

A kit with an out-of-service member is refused whole, with the member named;
it is never silently booked without it. A member the booking already sent out
does not hold the rest of its kit back.

## What stays allowed

Release custody, check in, edit, move location, audits, reminders, notes,
report a problem, archive, delete and the "Available for bookings" switch.

Running things continue: an asset in custody or checked out can be taken out
of service. A booking that still has to send it out cannot be reserved or
checked out until it is removed or put back; the booking itself is not
changed. Its other items can still be scanned out.

## How it differs

|                   | Out of service                          | Archived                            | "Available for bookings" off  |
| ----------------- | --------------------------------------- | ----------------------------------- | ----------------------------- |
| Meaning           | Temporarily unusable                    | Retired, read-only                  | The owner's "never lend this" |
| Reason, date, who | Yes                                     | No                                  | No                            |
| Blocks            | Every new custody, booking or check-out | Everything but reinstate and delete | Reserve only                  |
| Editable          | Yes                                     | No                                  | Yes                           |

Turning "Available for bookings" off also hides the asset from Base and Self
service lists, which is why taking an asset out of service never touches the
switch: those members still see an out-of-service asset and its reason.
Archiving an out-of-service asset is allowed; reinstating it leaves it out of
service, and the toast says so. A duplicated asset starts in service.

## Deploying

Migrate first. The columns are additive and nullable
(`20261202090000_add_asset_out_of_service`), and the two activity actions are
in their own migration (`20261202090100_add_asset_out_of_service_activity_actions`),
so the previous version keeps working while the new one rolls out. Existing
data is not converted: assets marked not bookable stay as they are.

## For developers

- **One guard, one wording.** Starts call `assertAssetsAreInService`
  (`utils/org-validation.server.ts`), `assertKitsHaveNoOutOfServiceAssets`
  (`modules/booking/kit-holds.server.ts`) or `assertBookingStartIsInService`
  (`modules/booking/out-of-service-guard.server.ts`), inside the transaction
  after the row lock. Refusals carry `additionalData.reason` set to
  `OUT_OF_SERVICE_REFUSAL_REASON` (`"out-of-service"`), and their sentences
  come from `@shelf/labels` (`outOfServiceAssetsRefusal`,
  `kitsWithOutOfServiceAssetsRefusal`). No route writes its own.
- **Release and return paths never read the state.** Do not add a guard to a
  check-in, release or removal.
- **The registry test.**
  `apps/webapp/test/routes-tests/out-of-service-guards.registry.test.ts`
  parses `app/routes`, `app/modules` and `app/utils` and finds, per function,
  every archived-guard call, every out-of-service guard call and every custody
  or booking start write. Each must be classified `"blocks"` (and the test
  checks it reaches a guard) or allowed with a reason. A new write path fails
  the test until it is classified.
  Its limits: it sees a status written as a literal (`status: "RESERVED"`,
  `BookingStatus.RESERVED`), not one passed through a variable
  (`data: { status }`), and it checks that a function reaches a guard, not that
  every write in that function runs after it. Treat it as a net for new
  functions, not as proof; the entry-point suites below prove the behaviour.
- **Behaviour per entry point** is pinned by the
  `out-of-service-{custody,booking}-{starts,releases,ends}` suites beside it.
- **Scanner drawers** raise `assets-out-of-service` and
  `kits-with-out-of-service-assets` in the assign custody, add to booking,
  partial check-out and fulfil lists, pinned by each builder's manifest test.
  Check-in and release never raise them.
- **The status badge** takes the out-of-service fields as a required prop, so
  a caller that does not pass them does not build.
