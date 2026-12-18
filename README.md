# Raat Bhar

**Do not walk to a full shelter.** Raat Bhar is a Hindi-first mobile web app for reserving winter night-shelter beds in Delhi for 45 minutes.

> Status: initial project foundation. The shared contract and seeded demo data are in place; the frontend, backend, scripts, and AWS deployment are being built against them. Nothing in this README claims a live deployment yet.

## The problem

On a cold, foggy Delhi night, a person arriving at a station or bus terminal may know a nearby landmark but not which night shelter still has a suitable bed. A listing alone does not help if the last beds fill during the walk. Raat Bhar lets a seeker speak or tap a landmark, confirm what the app understood, see ranked shelters, and atomically hold beds before walking there.

Shelter staff maintain four counters — general, women, family, and wheelchair — with one-tap controls. Counts older than 90 minutes are labelled unconfirmed and ranked after confirmed shelters, but they remain visible and holdable: a possible bed can still be better than a certain walk.

## Demo story

At 11pm, Sunita reaches New Delhi station with two children and needs three family beds.

1. Staff at Paharganj Mandir Shelter tap the family counter from 1 available bed to 0.
2. Sunita speaks in Hindi that she is at New Delhi station with two children, then confirms the app's interpretation.
3. Paharganj Mandir is shown full. Ajmeri Gate, about 0.9 km away, has exactly 3 confirmed family beds, and Sunita holds all three for 45 minutes.
4. A competing family requests the same beds, is refused without being promised them, and is offered Sadar Bazaar instead.
5. Kamla Market is closer than Sadar Bazaar but its count is 100 minutes old, so it is labelled unconfirmed and never ranked ahead of a confirmed shelter that fits.

## How it works

- The seeker speaks Hindi, types Hindi or romanised Hindi, or taps a landmark chip.
- Voice audio is uploaded to S3 and transcribed with Amazon Transcribe (`hi-IN`). The app extracts a landmark, section, and party size deterministically and always asks the seeker to confirm. It never auto-holds from a transcript.
- Shelters are ranked by confirmed status first, then approximate distance. Distance is haversine over seeded coordinates and is labelled approximate; walking minutes are estimates.
- A hold is one DynamoDB transaction across the `Shelters` and `Holds` tables: it decrements available beds, increments held beds, creates the hold, and writes an idempotency record. There is no read-then-write availability check, so two families cannot both be promised the last beds.
- A successful hold returns a code in the form `RB-XXXXX`, directions, and a 45-minute deadline. Amazon Polly speaks the Hindi confirmation, and every spoken element also appears as text.
- An EventBridge-scheduled sweeper runs every minute and transactionally releases expired holds. DynamoDB TTL is only garbage collection for old records; it never releases beds.
- Staff can adjust counters, confirm that counts are still correct, see active holds, and check a seeker in by code. SNS sends an email notification to the shelter volunteer when a hold is created; an SNS failure does not invalidate the hold.

## Architecture

All AWS services run in `ap-southeast-2`.

| Part | Service | Role |
| --- | --- | --- |
| Frontend | React + Vite + TypeScript on Amplify Hosting | Hindi-first mobile web app; Amplify hosts the frontend only and provides HTTPS for microphone access |
| API | API Gateway HTTP API | Public API with CORS for the Amplify domain and local development |
| Compute | AWS Lambda, Node.js 20, TypeScript | One `api` Lambda with an internal router, plus a separate `sweeper` Lambda |
| Data | DynamoDB | `Shelters` and `Holds` tables; transactions prevent double-booking |
| Audio | S3 | Private bucket for short voice uploads and Transcribe output, via presigned URLs |
| Speech to text | Amazon Transcribe | Batch transcription with `hi-IN` |
| Text to speech | Amazon Polly | Hindi confirmation, code, deadline, and short directions |
| Scheduling | EventBridge | Invokes the sweeper every minute to release expired holds |
| Notifications | SNS | Email to the shelter volunteer on a new hold, filtered by shelter |
| Logs | CloudWatch Logs | Structured logs for holds, refusals, expiry, check-in, voice jobs, and SNS publication |
| Infrastructure | AWS SAM | Backend infrastructure as code |

Explicitly out of scope: Amazon Location Service, Amazon Translate, Cognito, streaming transcription, user accounts, payments, real telephony, route optimisation, and overflow prediction.

## Repository layout

```text
shared/contract.ts   Frozen types and constants shared by web, Lambda, and scripts
data/shelters.json   Seeded demo shelters (source of truth for seed/reset)
apps/web/            React/Vite frontend (Amplify Hosting)
services/            Lambda source (api and sweeper)
scripts/             Seed, demo reset, and race-test scripts
template.yaml        AWS SAM backend infrastructure
```

The frozen contract in `shared/contract.ts` defines the section names (`general`, `women`, `family`, `wheelchair`), shelter and hold shapes, API request/response types, voice interpretation types, staff types, the error shape, the `RB-XXXXX` code format, the 45-minute hold duration, and the 90-minute staleness threshold. For every section, `avail + held + headroom = cap`, where headroom is occupied beds. A section with capacity 0 is not offered, which is distinct from offered but full.

## Seeded data disclosure

The 25 shelters in `data/shelters.json` are seeded demo data, not real shelter partnerships. Area names are real Delhi areas and coordinates are approximate; shelter names, addresses, counters, freshness values, and `example.com` volunteer emails are demo values. Seed and reset compute staff-update timestamps relative to when they run, so the filmed rows keep their intended freshness: Paharganj Mandir updated 4 minutes ago, Ajmeri Gate 2 minutes ago, Kamla Market 100 minutes ago (unconfirmed), and Sadar Bazaar 6 minutes ago.

## Local run

Prerequisites: Node.js 20 or later and npm. AWS-backed features also need AWS credentials for an account you control; no credentials or secrets are committed to this repository.

```bash
npm install
npm run typecheck
npm run dev:web
```

The web app expects the API base URL in `VITE_API_BASE_URL`. Backend and script commands:

```bash
npm run seed        # write data/shelters.json into the Shelters table
npm run reset-demo  # restore exact demo seed state and clear demo holds
npm run race-test   # concurrent hold requests; exactly one may win the last beds
npm run build:web   # production frontend build
```

Staff PIN and demo secret are supplied only as deployment parameters or environment variables. They are never committed, and the staff PIN is demo gating, not production authentication.

## Deployment outline

1. Deploy the backend with AWS SAM in `ap-southeast-2`, passing the staff PIN and demo secret as parameters. SAM owns the HTTP API, both Lambdas, both DynamoDB tables, the EventBridge rule, the SNS topic, the audio bucket, IAM policies, and log groups.
2. Seed the shelters with `npm run seed` against the deployed tables.
3. Confirm the SNS email subscription for the demo volunteer, filtered to the demo shelter.
4. Deploy the frontend with Amplify Hosting, setting `VITE_API_BASE_URL` to the deployed HTTP API URL. Amplify owns only the frontend.
5. Run `npm run reset-demo` and `npm run race-test` against the deployment before any demo.

## Limits

- Demo data only: no real shelter partnerships, accounts, payments, or telephony.
- Distances are approximate haversine values over seeded coordinates, not routes.
- Transcription is batch, not streaming, and the seeker always confirms the interpretation before any hold.
- Unconfirmed counts (older than 90 minutes) are ranked after confirmed shelters but remain holdable.
- Expired holds are released by the once-a-minute sweeper, so release can lag the 45-minute deadline by about a minute.
- The staff PIN is demo gating, not production authentication.

## AI-tools disclosure

Placeholder — to be completed accurately before submission with the actual AI tools used, what they assisted with, and how the team reviewed, tested, integrated, and verified the work.
