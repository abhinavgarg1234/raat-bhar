# Raat Bhar — Final Build Plan

## 1. Product definition and exact demo story

Raat Bhar is a Hindi-first mobile web app that lets a person arriving in Delhi at night speak a familiar landmark, see which nearby night shelters actually have suitable beds, and atomically reserve those beds for 45 minutes before walking there. Shelter staff maintain four section counters — general, women-only, family, and wheelchair-accessible — with one-tap controls. Counts older than 90 minutes are visibly marked unconfirmed. The product does not use accounts, payments, real telephony, route optimisation, or real shelter partnerships; the 25 shelters are seeded demo data.

**Exact filmed story:** At 11pm, Sunita reaches New Delhi station with two children during fog. Staff at Paharganj Mandir Shelter tap the family counter from 1 to 0 as its last family bed is taken. Sunita speaks in Hindi that she is at New Delhi station with two children and needs a family bed. Raat Bhar confirms what it understood, shows Paharganj as full, and recommends Ajmeri Gate Family Shelter, approximately 0.9 km away, with exactly 3 confirmed family beds. She taps Hold. DynamoDB atomically moves those 3 beds from available to held and returns a five-character code, spoken in Hindi by Polly with directions and the 45-minute deadline. A second family then requests the same beds, is refused without being promised them, and is offered Sadar Bazaar Shelter instead. Kamla Market appears closer than Sadar Bazaar but is labelled unconfirmed because its count is 100 minutes old, so it is never recommended ahead of a confirmed shelter.

## 2. Architecture

Use one AWS region, `ap-south-1`, for every service. On the first evening, verify Hindi Transcribe and the Polly Hindi voice there; if Polly Kajal is unavailable, test Aditi, then call Polly from another region only if that works without complicating deployment, otherwise use browser speech synthesis and remove the Polly claim.

- **Amplify Hosting:** hosts the React/Vite/TypeScript PWA and provides HTTPS, which microphone access requires. Amplify owns only the frontend.
- **API Gateway HTTP API:** one public API with CORS restricted to the Amplify domain and `http://localhost:5173` during development.
- **AWS Lambda, Node.js 20 and TypeScript:** an `api` Lambda with an internal router and a separate `sweeper` Lambda. No Lambda-per-route sprawl.
- **DynamoDB:** two on-demand tables, `Shelters` and `Holds`. Transactions prevent double-booking. TTL is only garbage collection.
- **S3:** one private audio bucket for short voice uploads and Transcribe output. Browser uploads use presigned URLs.
- **Amazon Transcribe:** batch transcription with `hi-IN`. It is asynchronous from the browser's perspective: presign, upload, start job, poll, confirm, then hold. Never auto-hold from a transcript.
- **Amazon Polly:** synthesises the Hindi confirmation, code, deadline, and short directions after a successful hold. It can also speak the confirmation prompt.
- **EventBridge:** invokes the sweeper every minute to release expired holds transactionally.
- **SNS:** email notification to the shelter volunteer when a new hold is created. One topic, with a subscription filter on `shelterId`. No SMS, because Indian DLT/sender registration and the SNS sandbox are external dependencies. Confirm the demo subscription on Dec 17.
- **CloudWatch Logs:** structured logs for hold creation, refusal, expiry, check-in, voice job completion, and SNS publication. These are filmed as evidence.

Explicitly cut: Amazon Location Service, Amazon Translate, Cognito, streaming transcription, coordinator map/event feed, hold extension, safest-route routing, overflow prediction, user accounts, payments, and real telephony. Distance is haversine over seeded coordinates, labelled approximate. Landmark matching uses seeded Hindi, romanised, and common mangled aliases. If a map is added after feature freeze, use Leaflet/OpenStreetMap and do not claim it as an AWS service.

**Request flow:** staff updates counters through the API; seeker speaks or taps a landmark chip; audio goes to S3; Transcribe returns Hindi text; Lambda deterministically extracts landmark, section, and party size; the seeker confirms; Lambda ranks shelters; the seeker taps Hold; one DynamoDB transaction decrements availability and creates the hold; SNS email is published; Polly speaks the result. Typed Hindi/romanised input and landmark chips use the same extraction and ranking path without Transcribe.

## 3. Data model

### `Shelters` table

Partition key: `shelterId` string, for example `ajmeri-gate`. No sort key and no GSI are needed for 25 shelters; list operations use Scan.

Attributes:

- `name`, `nameHi`, `area`, `address`
- `lat`, `lng`
- `aliases`: list of landmark/search aliases in Devanagari, romanised Hindi, English, and expected transcription variants
- `directionsHi`, `directionsEn`: maximum three short landmark-relative steps
- `volunteerEmail` for seed reference; actual delivery is through SNS subscription filters
- `staffPinHash`: SHA-256 of the seeded demo PIN `1234`; state plainly in the writeup that this is demo gating, not production authentication
- `lastStaffUpdateAtMs`: epoch milliseconds
- For each section `general`, `women`, `family`, `wheelchair`, flat numeric attributes such as `familyCap`, `familyAvail`, `familyHeld`, and `familyHeadroom`

A section that is not offered has capacity 0 and is rendered as not offered, distinct from offered but full. Beds are always beds, never family units. Sunita's party of three consumes three family beds.

Invariant for every section: `avail + held + headroom = cap`, where `headroom` is occupied beds. This denormalised value avoids invalid arithmetic in DynamoDB condition expressions and makes staff adjustment safe:

- Hold `n`: condition `avail >= n`; update `avail -= n`, `held += n`.
- Cancel or expiry: condition `held >= n`; update `held -= n`, `avail += n`.
- Check-in: condition `held >= n`; update `held -= n`, `headroom += n`. Available does not change again.
- Staff minus one: condition `avail >= 1`; update `avail -= 1`, `headroom += 1`.
- Staff plus one: condition `headroom >= 1`; update `headroom -= 1`, `avail += 1`.

Every staff adjustment also sets `lastStaffUpdateAtMs = now`. A separate **Counts still correct** button updates only that timestamp, because unchanged counts still need a way to remain confirmed. Hold creation and check-in do not refresh freshness, because they do not verify all sections.

### `Holds` table

Partition key: `holdId` string. For a real hold, `holdId` is the globally unique five-character code, for example `7K4P2`, displayed as `RB-7K4P2` and spoken character by character. Use an unambiguous alphabet excluding `0`, `O`, `1`, `I`, and `Z`.

Attributes:

- `shelterId`, `section`, `beds`
- `status`: `ACTIVE`, `CHECKED_IN`, `EXPIRED`, or `CANCELLED`
- `createdAtMs`, `expiresAtMs`
- `expiresAtSec`: epoch seconds, used only as the DynamoDB TTL attribute and set to expiry plus 24 hours
- `language`: `hi` or `en`
- `clientRequestId`

GSI `StatusExpiryIndex`: partition key `status`, sort key `expiresAtMs`. The sweeper queries `status = ACTIVE` and `expiresAtMs <= now`. Staff active-hold lists can Scan and filter at this scale, or query active holds and filter by shelter; do not add another index unless implementation is already finished.

Idempotency records live in the same table with `holdId = REQ#<clientRequestId>`, plus `code` and `expiresAtSec = now + 24 hours`. The frontend generates one UUID per hold attempt, disables the button while pending, and reuses that UUID only when retrying the same attempt.

### Atomic hold transaction

`POST /holds` performs one `TransactWriteItems` across both tables:

1. Update the shelter section with condition `<section>Avail >= beds`, decrementing available and incrementing held.
2. Put the hold item with condition `attribute_not_exists(holdId)`.
3. Put the idempotency record with condition `attribute_not_exists(holdId)`.

There is no read-then-write availability check. If the transaction is cancelled, inspect `CancellationReasons`:

- Section condition failed: return HTTP 409 with ranked alternatives. Do not auto-hold an alternative.
- Idempotency condition failed: strongly consistent-read the idempotency record and return the original hold with HTTP 200. If it is not visible yet, return a retryable 409 rather than creating another hold.
- Hold-code collision: generate a new code and retry once.
- `TransactionConflict`: retry with short backoff up to three times. A conflict is not a refusal and must never be shown as one.

The race test must run repeatedly and assert exactly one 201 and one 409 when two concurrent requests compete for the last 3 family beds.

### Expiry and staleness

DynamoDB TTL never releases beds. It can lag for hours and does not update counters. EventBridge invokes `sweeper` every minute. For each expired active hold, one transaction updates the hold to `EXPIRED` only if it is still `ACTIVE` and expired, and returns its beds from held to available only if `held >= beds`. This is idempotent and race-safe against check-in. Worst-case release is about a minute after the 45-minute deadline; say so honestly. TTL deletes the historical hold and idempotency records a day later. Name millisecond and second fields distinctly and assert in seed/reset code that TTL values are epoch seconds.

Freshness is computed at read time: confirmed when `now - lastStaffUpdateAtMs <= 90 minutes`, otherwise unconfirmed. Unconfirmed shelters remain visible and holdable, because a maybe-bed can beat a certain walk, but they are ranked after every confirmed shelter that fits the party and are labelled with minutes since update. Narration and UI copy must use this rule consistently; never claim unconfirmed shelters cannot receive holds.

Ranking for a section and party size: first confirmed shelters with `avail >= beds`, sorted by approximate distance; then unconfirmed shelters with `avail >= beds`, sorted by distance; full shelters may be shown below for explanation, especially the nearest full shelter in the demo. Walking minutes are estimated from distance and labelled approximate.

## 4. API routes and Lambda functions

Commit one shared TypeScript contract file on Dec 17 and import it from frontend and Lambda. Field names are frozen: `shelterId`, `section`, `beds`, `clientRequestId`, `code`, `expiresAtMs`.

### `api` Lambda routes

- `GET /shelters?lat=&lng=&section=&beds=` — ranked shelters with section availability, held counts, approximate distance, estimated walking minutes, freshness, and minutes since update.
- `GET /shelters/{shelterId}` — one shelter with all sections.
- `POST /holds` — body `{ shelterId, section, beds, clientRequestId, language }`; returns 201 `{ code, displayCode, expiresAtMs, shelter, directionsHi, directionsEn }`, or 409 `{ reason: 'INSUFFICIENT_BEDS', alternatives: [...] }`.
- `GET /holds/{code}` — hold status, shelter, section, beds, expiry, and directions. The code is the credential; no account exists.
- `POST /holds/{code}/cancel` — transactionally returns beds if still active.
- `POST /voice/presign` — body `{ contentType }`; returns `{ jobId, objectKey, uploadUrl }`.
- `POST /voice/jobs` — body `{ jobId, objectKey }`; starts the Transcribe job and returns immediately.
- `GET /voice/jobs/{jobId}` — returns `PROCESSING`, or `COMPLETED` with transcript, extracted landmark, section, beds, confidence/match quality, candidate landmarks, and ranked shelters. It never creates a hold.
- `POST /voice/interpret-text` — body `{ text }`; same extraction and ranking for typed input and landmark chips.
- `POST /speak` — body `{ text, language }`; returns Polly MP3 as base64 plus content type. Keep text short and templated.
- `POST /staff/shelters/{shelterId}/adjust` — header `x-staff-pin`; body `{ section, delta }` where delta is `1` or `-1`.
- `POST /staff/shelters/{shelterId}/confirm-counts` — header `x-staff-pin`; refreshes freshness only.
- `GET /staff/shelters/{shelterId}/holds` — header `x-staff-pin`; active holds for that shelter.
- `POST /staff/holds/{code}/check-in` — header `x-staff-pin`; body `{ shelterId }`; verifies the hold belongs to that shelter and moves held beds to occupied.
- `POST /demo/reset` — header `x-demo-secret`; restores exact seed state with timestamps relative to reset time and deletes demo holds/idempotency records.
- `POST /demo/simulate-race` — header `x-demo-secret`; fires genuinely concurrent hold requests with distinct idempotency keys. Use it for rehearsal and the race test, not as a substitute for showing a real second request in the video unless the narration says exactly what the button does.

### `sweeper` Lambda

Triggered by EventBridge every minute. Queries expired active holds, releases each transactionally, logs `HOLD_EXPIRED`, and continues past individual failures while logging them. It does not send staleness nudges; that system is cut.

After a successful hold transaction, `api` publishes one SNS message with message attributes `{ shelterId, section }` and body containing code, beds, shelter name, and expiry. SNS failure is logged but does not roll back or invalidate the hold.

## 5. Screens and voice flow

Build two real surfaces and one guarded demo panel. Protect the seeker confirmation screen and staff counter board; everything else stays plain.

### Seeker `/`

- **Speak screen:** deep indigo background, one huge amber microphone button, large Devanagari prompt 'आप कहाँ हैं? बोलिए' with English beneath, and need chips for family, women-only, and wheelchair. General is the default. Below are landmark chips and a Type instead field. No login, menu, or settings.
- **Listening/processing:** recording state, stop button, maximum 8 seconds, then three visible steps: listening/transcribing, finding place, finding beds. Poll the voice job every 800 ms. Show the transcript when available. Do not hide a long Transcribe wait in the product; in the video, any trim is captioned.
- **Confirm understanding:** show the interpreted landmark, section, and beds in large Hindi and English, with Yes and Say again buttons. If matching is weak, show up to three tappable landmark candidates. There is no terminal error screen.
- **Result:** show the recommended shelter first, with name, approximate distance and walking minutes, free beds for the chosen section, freshness badge, and one giant Hold button. Show the nearest full shelter and one unconfirmed shelter below when relevant, so the ranking logic is understandable. A See another control cycles through at most three fitting shelters.
- **Confirmed:** giant code, shelter name, countdown from server `expiresAtMs`, directions, replay-audio button, and Release bed button. Cache this screen's data in `localStorage` so reopening restores it until expiry; do not build broader offline mode. Every spoken element also appears as text, and audio has a replay button because autoplay is not guaranteed.

On 409, speak and show that the beds just filled, then present the first alternative for explicit confirmation. Never silently reserve a different shelter.

### Staff `/staff/:shelterId`

PIN entry, shelter name, freshness status, and four large section rows. Each row shows available and held beds separately, with minus and plus buttons at least 72 px. Add Counts still correct, an active-holds list, and code check-in. Poll every 3 seconds while open. A new hold may flash the screen, but do not build chimes, complex alerts, or an event feed.

### Demo panel

A `?demo=1` panel on the seeker page, unlocked by entering the demo secret once, with Reset demo data and Simulate race. No coordinator map, no live event feed, and no claim that refused holds appear in a feed. The race is proved by the two seeker results, race-test output, DynamoDB items, and CloudWatch logs.

### Voice extraction

Record with `MediaRecorder`, upload the clip to S3, start Transcribe `hi-IN`, and poll. Parse deterministically: landmark by alias matching across Devanagari, romanised, and rehearsed mangled variants; section by keywords such as परिवार/बच्चे for family, महिला/औरत for women, and व्हीलचेयर/विकलांग for wheelchair; beds from Hindi number words एक to दस or digits, defaulting to 1, or 3 when children are mentioned and no number is found. Custom vocabulary is allowed only if the Dec 17 spike proves it works within an hour; otherwise cut it. The filmed phrase is rehearsed exactly, and a prerecorded clip can be uploaded through the same pipeline if room noise or microphone permission fails.

Visual direction: night indigo, warm amber accent, off-white text, teal for confirmed, amber for unconfirmed, red only for full/urgent states. Devanagari first, English second, Arabic numerals, minimum 64 px touch targets, and icons plus words rather than colour alone. No stock imagery of poverty.

## 6. Repo structure and IaC

```text
raat-bhar/
  template.yaml
  samconfig.toml
  package.json
  shared/
    contract.ts
  services/
    api/src/index.ts
    api/src/router.ts
    api/src/handlers/
    api/src/lib/dynamo.ts
    api/src/lib/holds.ts
    api/src/lib/ranking.ts
    api/src/lib/voice-parse.ts
    sweeper/src/index.ts
  apps/web/
    src/routes/Seeker.tsx
    src/routes/Staff.tsx
    src/components/
    src/lib/api.ts
  data/shelters.json
  scripts/seed.ts
  scripts/reset-demo.ts
  scripts/race-test.ts
  README.md
```

AWS SAM owns the HTTP API, both Lambdas, both DynamoDB tables and the GSI, EventBridge rule, SNS topic, audio bucket, IAM policies, and log groups. Amplify Hosting owns only the frontend and receives `VITE_API_BASE_URL` as an environment variable. Delete CloudFront from the SAM template. The demo secret and staff PIN are deployment parameters/environment variables, never committed. Seed data is the source of truth in `data/shelters.json`; seed and reset compute timestamps relative to execution time.

Seed 25 shelters clustered around New Delhi station/Paharganj, Old Delhi/Chandni Chowk, Sarai Kale Khan/ISBT, AIIMS/Safdarjung, Yamuna Pushta, Anand Vihar, Karol Bagh, Lajpat Nagar, and Rohini. Use real area names, approximate coordinates, and clearly demo-flavoured shelter names. Most have general and women sections; about 15 have family and 10 wheelchair. Include several fully full shelters and varied freshness.

**Exact filmed seed rows after reset:**

- `paharganj-mandir`: approximately 0.4 km from New Delhi station; family cap 12, avail 1, held 2, headroom 9; updated 4 minutes ago. Staff tap minus on camera to reach avail 0.
- `ajmeri-gate`: approximately 0.9 km; family cap 18, avail 3, held 0, headroom 15; updated 2 minutes ago. Sunita holds all 3.
- `kamla-market`: approximately 1.6 km; family cap 20, avail 5, held 0, headroom 15; updated 100 minutes ago, therefore unconfirmed.
- `sadar-bazaar`: approximately 2.1 km; family cap 16, avail 4, held 1, headroom 11; updated 6 minutes ago. The competing family is offered this shelter.

All other shelters are updated 5–60 minutes ago unless deliberately full or stale for list realism. The demo volunteer's confirmed SNS email subscription filters to `ajmeri-gate`.

## 7. Day-by-day schedule, Dec 17–20

### Dec 17 evening — contract, AWS proof, deployed skeleton

- **Both, first hour:** confirm AWS credits, MFA, IAM access for both developers, billing alarm, region `ap-south-1`; create the public repo; freeze the shared contract, data model, staleness rule, code format, and seed choreography.
- **Dev A:** SAM template with tables, API, `api` Lambda, audio bucket, SNS topic, EventBridge rule; deploy a real `GET /shelters`; confirm the SNS email subscription; spike Polly Hindi.
- **Dev B:** Vite/React scaffold, Amplify connection, seeker and staff shells using the frozen contract; test microphone permission on the deployed HTTPS URL on the actual filming phone; spike Transcribe with three rehearsed Hindi/Hinglish phrases.
- **Integration checkpoint:** deployed Amplify page renders seeded shelters from DynamoDB on a phone; CORS works; Transcribe and Polly go/no-go is decided that night. If Transcribe fails the spike, chips and typed input become the filmed input path and voice input is cut immediately, while Polly remains if it works.

### Dec 18 — core loop, then voice integration

- **09:00–11:00 Dev A:** hold transaction, 409 alternatives, idempotency, conflict retry, race test. **Dev B:** seeker result, hold, confirmation, countdown, release, and 409 re-route UI.
- **11:00–13:00 Dev A:** staff adjust, confirm-counts, check-in, cancel, sweeper. **Dev B:** staff counter board, active holds, check-in UI.
- **13:00–14:00 both:** integration checkpoint on phones — staff decrement, Sunita holds, competitor is refused and re-routed, check-in does not double-decrement, shortened expiry releases beds through the sweeper.
- **14:00–16:00 Dev A:** staleness ranking, SNS publish with shelter filter, structured logs. **Dev B:** freshness badges, full/unconfirmed explanations, Hindi UI strings.
- **16:00–19:00 Dev A:** voice presign/start/poll, deterministic parsing, Polly endpoint. **Dev B:** recording, upload, processing states, confirm-understanding screen, chip and typed fallbacks, audio replay.
- **19:00–21:00 both:** demo reset, simulate-race, seed polish, rehearsal of the exact story.
- **21:00 gate:** the full story works end to end. No new features after 22:00.

### Dec 19 — freeze, rehearse, film, write

- **09:00–12:00:** bugfixes only for the filmed path; run reset and the full rehearsal at least five times; verify console tabs show the same code and counts as the app take.
- **12:00:** feature freeze.
- **13:00–16:00:** visual polish limited to legibility, spacing, captions, and the confirmation/staff screens; draft writeup and README; prepare architecture diagram using only deployed services.
- **16:00–20:00:** record separate clips for staff update, voice request, hold, competing request, staleness/SNS, console evidence, architecture, and close. Edit to 2:50, add subtitles, upload to YouTube.
- **20:00–22:00:** final writeup, AI-tools disclosure, repo cleanup, secret scan, submission-ready check.
- **22:00 gate:** video uploaded, writeup complete, repo public. The team could submit immediately if the portal were open.

### Dec 20 — submit only

At 07:00, run one production rehearsal and reset. When submissions open at 08:00, copy every portal field into a checklist, submit within the first hour, reopen the submission, verify every link and team member, and screenshot confirmation. After submission, do not make the video private, rename the repo, or force-push history.

## 8. Timed three-minute demo script

Target **2:50**, 1080p, English narration, burned-in English subtitles, Hindi request and reply subtitled. Record segments separately. Pre-open and zoom console tabs; blur the AWS account ID; capture console evidence immediately after the app take and before reset, so code, shelter, and counts match.

- **0:00–0:12 Problem.** Foggy station/title card. Narration introduces Sunita, two children, 11pm, and the unknown family bed.
- **0:12–0:25 Staff counts.** Paharganj staff screen; tap family minus from 1 to 0. Show all four section counters and held beds.
- **0:25–0:45 Hindi voice.** Sunita speaks the rehearsed request. Show recording, processing steps, transcript, and confirm-understanding screen. If waiting is trimmed, caption 'Transcription wait trimmed'.
- **0:45–1:05 Hold.** Show Paharganj full, Ajmeri Gate confirmed with 3 family beds, and Kamla Market unconfirmed. Tap Hold. Show code, countdown, directions, and play Polly Hindi confirmation with subtitles.
- **1:05–1:25 Race.** Second browser/phone requests 3 family beds near New Delhi station, attempts Ajmeri Gate, receives refusal, and is offered Sadar Bazaar. Narration states DynamoDB allowed only one transaction to take the beds.
- **1:25–1:40 Staleness and notification.** Zoom on Kamla Market's unconfirmed badge and minutes since update. Show the SNS email for Ajmeri Gate if it has arrived; otherwise show SNS topic/subscription and the CloudWatch publish log without claiming instant inbox delivery.
- **1:40–2:20 AWS evidence.** Five captioned inserts, about 8 seconds each: Transcribe completed `hi-IN` job with the filmed transcript; DynamoDB Ajmeri Gate item showing family available 0 and held 3; DynamoDB hold item with the same code, status, expiry, and TTL seconds; CloudWatch `HOLD_CREATED` and refusal log lines; EventBridge one-minute sweeper rule plus SNS subscription/topic. If expiry is shown, use a clearly disclosed shortened demo hold and say the normal hold is 45 minutes.
- **2:20–2:40 Architecture.** One diagram: Amplify PWA → API Gateway → Lambda → DynamoDB, with S3/Transcribe, Polly, EventBridge, SNS, and CloudWatch. Name only services actually deployed and shown. Do not include Location Service or Translate.
- **2:40–2:50 Close.** Confirmation screen and line: 'Do not walk to a full shelter.' End card with project name, team name, and public repo URL.

## 9. Risks, fallbacks, and ordered cut list

1. **Transcribe latency or Hindi/Hinglish accuracy.** Spike Dec 17 on the filming phone in the filming room; alias-match Devanagari, romanised, and mangled variants; confirm before holding. Fallback is chips/typed input through the same pipeline, plus a prerecorded clip uploaded through the real voice flow.
2. **Polly voice or pronunciation.** Test the exact confirmation sentence and code pronunciation Dec 17. Fallback order: Kajal, Aditi, cross-region Polly if trivial, browser speech synthesis. Always show text and replay.
3. **Transaction conflicts and counter drift.** One transaction shape, cancellation-reason handling, conflict retry, repeated race test, and counters changed only through conditioned transactions.
4. **TTL misunderstanding.** EventBridge sweeper releases beds; TTL only deletes old records after 24 hours. Keep epoch-second TTL fields separate from millisecond timestamps.
5. **SNS email delay or spam.** Confirm subscription Dec 17, use shelter filter, film topic/subscription/publish log, and treat inbox arrival as a bonus insert.
6. **CORS, HTTPS, microphone, and MediaRecorder differences.** Deploy Dec 17, test on the exact filming device/browser, and keep prerecorded-clip upload as fallback.
7. **Public demo endpoints.** Require `x-demo-secret`, keep buttons behind the demo panel, make reset idempotent and fast, and never commit the secret.
8. **Console footage mismatch or illegibility.** Capture immediately after the app take, zoom to 150–175 percent, freeze inserts, caption the fact being proved, and blur account identifiers.
9. **Time.** Freeze Dec 19 at noon, film Dec 19, and submit Dec 20. Every day ends with a demoable product.

**Ordered cut list if behind:** map entirely; SNS if subscription is not confirmed by Dec 18; live voice input while keeping Polly; spoken directions beyond shelter, beds, code, and deadline; check-in endpoint; wheelchair UI row while keeping seed fields; 25 shelters down to 12; animation and PWA polish beyond legibility.

**Never cut:** atomic hold with competing-request refusal and re-route, staff counters, 90-minute staleness badge and ranking rule, demo reset, race test, or the Dec 19 recording block.

## 10. Submission checklist and writeup outline

Checklist:

- Public repo with no AWS keys, demo secret, personal email addresses, or `.env` files in current tree or recent commits.
- README opens with the one-line promise, demo video link, live app link, problem, demo scenario, architecture, AWS service table, data model, API routes, local run steps, deployment steps, limits, AI-tools disclosure, team, and licence.
- YouTube video is public, under 3:00, audible, subtitled, and readable in a private browser window.
- Architecture diagram and writeup list only deployed AWS services: Amplify Hosting, API Gateway, Lambda, DynamoDB, S3, Transcribe, Polly, EventBridge, SNS, and CloudWatch. Remove any service that was cut or failed.
- Writeup discloses seeded data, no real telephony, no accounts/payments, demo PIN limitation, approximate distances, sweeper-based expiry, and unconfirmed-but-holdable staleness rule.
- AI-tools disclosure lists the actual tools used and what they assisted with, and states that the team reviewed, tested, integrated, configured AWS, and verified the end-to-end flow.
- Submit early on Dec 20, reopen the submission, verify repo/video/app links and team members, and save confirmation screenshots.

Writeup outline: problem; Sunita as user; solution; why a listing is not a reservation; how it was built; AWS services tied to visible video moments; hard parts — Hindi voice, atomic last-bed allocation, stale counts, expiry despite TTL lag; demo proof; explicit cuts; next steps — shelter partnerships, missed-call/IVR access, staff verification, more languages, and field testing with operators; AI-tools disclosure.

## 11. First five concrete coding tasks, in order

1. **Freeze and commit the contract.** Create the public repo, `shared/contract.ts`, exact API routes/field names, section names, code format, staleness rule, and the four filmed seed rows. No developer invents a route or field after this commit.
2. **Prove AWS access and voice primitives.** Apply credits, set billing alarm, confirm both developers can deploy in `ap-south-1`, confirm the SNS email subscription, and spike Transcribe `hi-IN` plus Polly Hindi using the exact filmed phrase and confirmation sentence on the filming phone.
3. **Deploy the thinnest real slice.** SAM template with `Shelters`, `Holds`, HTTP API, `api` Lambda, audio bucket, SNS topic, and EventBridge rule; seed 25 shelters; implement `GET /shelters`; connect Amplify; render real seeded data on the deployed HTTPS URL.
4. **Build and prove the atomic hold.** Implement `POST /holds` with the three-write transaction, cancellation-reason handling, conflict retry, idempotency, 409 alternatives, cancel, check-in, staff adjust/confirm-counts, and the sweeper. Ship `scripts/race-test.ts` and run it repeatedly until exactly one request wins every time.
5. **Build the tap-first Sunita loop.** Seeker landmark chips/typed input, ranked results with freshness, hold confirmation with code/countdown/directions, staff counter board, demo reset, and simulate-race. Only after this loop works on a phone, wire live microphone → S3 → Transcribe → confirm → hold and Polly playback into the same path.