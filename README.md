# SiftCut

Long-form context. Short-form clarity.

SiftCut is a provider-neutral, AI-assisted editing product family for podcast,
YouTube, and small-studio creator teams:

- **SiftCut Desktop** is the free, MIT-licensed, local/offline-first editor.
- **SiftCut Cloud** is the paid managed workspace with bounded included AI and
  media processing, private storage, collaboration, rendering, and support.
- **SiftCut Mobile** is the paid Cloud companion for capture, review, and
  managed workflows—not a full mobile edit bay.

SiftCut is open source under the [MIT License](LICENSE). Release builds
also contain separately licensed third-party components; see
[Third-party notices](THIRD_PARTY_NOTICES.md).

The authoritative v1 engineering requirements and current implementation matrix
are in [`SPEC.md`](SPEC.md). If this README, source comments, tests, or current
code conflict with the specification, `SPEC.md` wins.

The commercial product family shares the SiftCut brand, while Desktop remains
independently useful and independently specified. Cloud and Mobile share an
account, subscription, and managed-usage allowance. Their requirements and
boundaries are in
[`docs/saas/SPEC.md`](docs/saas/SPEC.md), with delivery tracked in
[`docs/saas/ROADMAP.md`](docs/saas/ROADMAP.md) and naming in
[`docs/saas/BRAND.md`](docs/saas/BRAND.md); they do not alter the authoritative
desktop specification or imply automatic desktop-data synchronization.

Release consumers can use the generated
[`docs/release-interfaces-v1.md`](docs/release-interfaces-v1.md) guide and its
linked machine-readable HTTP, MCP schema, and compatibility artifacts.

The current vertical slice includes:

- source-in-place media inventory with path/fingerprint deduplication;
- persistent, restart-safe jobs and an explicit local/cloud authorization boundary;
- deterministic transcript-window candidate generation and review;
- revision-safe Short projects and invalidation of stale renders/schedules;
- a versioned, supervised Python worker host with strict framing, capability
  reporting, bounded cancellation/restart, and typed provider-operation results;
- installed-model-only faster-whisper English transcription with normalized
  segment/word timing, explicit absent diarization, and local provenance;
- immutable accepted transcript revisions with safe text/timing/speaker edits,
  optimistic conflicts, exact history reads, and downstream invalidation;
- configurable Ollama analysis plus explicitly authorized OpenAI transcription,
  diarization, and strict structured analysis with no silent model fallback;
- versioned starter composition templates;
- immutable revision-bound render preflight with typed, actionable findings and
  no output creation, plus final-output validation through `ffprobe`;
- a timezone-aware, rules-based launch scheduler;
- a versioned HTTP API, React dashboard, Electron shell, and typed MCP adapter.

The v1 public beta targets Apple Silicon Macs running macOS 14 or newer. FFmpeg,
ffprobe, the worker runtime, native SQLite binding, and fonts are packaged
application resources; the English transcription model is an explicit optional
first-run installation. Ollama and OpenAI remain optional.

## Development

Requires Node 22.22.2+ (22.x), 24.15+ (24.x), or 26+. Install dependencies, then:

```bash
npm install
npm test
npm run dev
```

The core listens on `127.0.0.1:43120` by default. Packaged builds use
application-managed paths and do not require PATH or environment setup.
Environment overrides remain available for development and automated tests.

### Hosted platform development

The target hosted platform is Cloudflare Worker, D1, private R2, and Queues,
configured through Wrangler and Terraform with secrets supplied by EnvBank.
Use `npm run typecheck:saas`, `npm run test:cloudflare`, and the Worker dry-run
before staging. The older PostgreSQL/Railway surface below is retained only as
a temporary rollback and local compatibility path until Cloudflare staging
acceptance passes.

### Temporary PostgreSQL compatibility path

The M1 hosted API is isolated from the desktop runtime and uses PostgreSQL 17.5.
Start the local role-separated database, apply migrations as the migrator, and
run the project/event API as the non-owner API role:

```bash
npm run db:up
export MIGRATOR_DATABASE_URL='postgres://siftcut_migrator:local-migrator@127.0.0.1:54329/siftcut'
npm run db:migrate
export DATABASE_URL='postgres://siftcut_api:local-api@127.0.0.1:54329/siftcut'
export DEV_AUTH_TOKENS='{"local-owner":{"userId":"00000000-0000-4000-8000-000000000001","organizationId":"00000000-0000-4000-8000-000000000002","role":"owner","sessionId":"local-owner"}}'
npm run dev:api
```

Development bearer mappings are explicit and default to empty. They are
rejected when `NODE_ENV=production`. Production uses Clerk organizations and
requires `CLERK_ISSUER`, `CLERK_AUDIENCE`, `CLERK_AUTHORIZED_PARTIES`,
`CLERK_WEBHOOK_SIGNING_SECRET`, and `CLERK_SECRET_KEY`; `CLERK_JWT_KEY` can be
set for networkless JWT verification, otherwise `CLERK_JWKS_URL` or the
issuer's well-known JWKS endpoint is used. Configure Clerk to deliver signed
webhooks to `POST /webhooks/clerk`.

The browser requires `VITE_API_URL` and `VITE_CLERK_PUBLISHABLE_KEY`. Its Clerk
organization switcher provides sign-in, sign-out, creation, switching,
invitations, and member management. SiftCut revalidates every signed session
against its synchronized active membership, clears organization-derived
browser state before a switch, and enforces owner/editor/viewer permissions on
the server. Set Clerk's default organization membership limit to five. Disable
Clerk's built-in organization deletion control and use the SiftCut danger zone:
it requires an owner, exact typed name, and a signed Clerk
factor-verification age of at most five minutes.

The API does not expose upload routes until the M3 S3 adapter exists.

`GET /health` is process liveness. `GET /ready` checks both a live pool query
and the complete checksum-matched migration set. Missing, stale, modified, or
newer-than-binary schemas return HTTP 503 with a categorical reason and no
connection details. Requests receive an `x-request-id`, JSON bodies default to
a 1 MB limit, and logs are structured JSON with credential-shaped fields and
configured connection strings redacted.

`SIGTERM` and `SIGINT` stop new connections, cancel open event streams, drain
ordinary requests up to `SHUTDOWN_TIMEOUT_MS` (15 seconds by default), stop an
attached outbox publisher, and close the PostgreSQL pool. Run the M1 acceptance
gate against the isolated `siftcut_test` database with:

```bash
npm run verify:saas:m1
```

### Development transcription setup

Install the worker dependency independently from the Node dependencies:

```bash
python3 -m pip install -r resources/worker/requirements.txt
```

SiftCut deliberately does not download models while transcribing. Put a
faster-whisper/CTranslate2 model containing `model.bin` below a dedicated model
directory, then identify the selectable local models:

```bash
export SHORT_EDITOR_WHISPER_MODEL_DIR=/path/to/short-editor-models
hf download Systran/faster-whisper-small.en \
  --local-dir "$SHORT_EDITOR_WHISPER_MODEL_DIR/small.en"
export SHORT_EDITOR_WHISPER_MODEL_IDS=small.en
export SHORT_EDITOR_WHISPER_MODEL=small.en
```

`SHORT_EDITOR_WHISPER_MODEL_IDS` is a comma-separated inventory; missing entries
remain visible as not installed. The selected `SHORT_EDITOR_WHISPER_MODEL` must
be installed before a job starts. Optional
`SHORT_EDITOR_WHISPER_DEVICE`/`SHORT_EDITOR_WHISPER_COMPUTE_TYPE` values are
passed to faster-whisper for host-specific CPU/GPU configuration. The worker
resolves the selected ID to an existing local directory and uses
`local_files_only=True`; it never silently downloads, switches models, invokes
OpenAI, or falls back to another provider.

On Apple Silicon, `npm run release:prepare` downloads checksum-pinned sources,
builds the static GPL FFmpeg and frozen Python worker, creates deterministic
model and corresponding-source archives, writes the concrete runtime manifest,
and validates every staged resource. `npm run release:publish-model` publishes
both model assets only when the target GitHub repository is public and the
versioned tag does not already exist. Run `npm run package:mac` afterward;
without a Developer ID it emits unsigned test artifacts, while signing and
notarization credentials are supplied only by the release environment.

### macOS data

During macOS development, SiftCut stores its database at
`~/Library/Application Support/ShortEditor/short-editor.db`. Set
`SHORT_EDITOR_DATA_DIR` to override the containing data directory,
`SHORT_EDITOR_FFMPEG` to override the FFmpeg executable, or
`SHORT_EDITOR_FFPROBE` to override the ffprobe executable.

On startup the core also creates `artifacts/` and `logs/` below that data
directory. Application-generated media is finalized through the artifact store;
source media remains in place. Development data found at the earlier
`~/AppData/Local/ShortEditor` default is verified and migrated to the native
location with a timestamped backup. If both locations contain data, startup
stops without opening or changing either database so the conflict can be
resolved explicitly.

Install Node dependencies independently on each operating system so native
packages such as `better-sqlite3` are built or downloaded for the current host;
do not copy `node_modules` between operating systems. Release acceptance is run
against the exact signed and notarized Apple Silicon artifact on clean macOS
14 and newer accounts.

## Safety and privacy

Sources are referenced in place and never modified. Local mode makes no cloud
requests. Cloud work requires a current persisted project or batch grant created
through the desktop disclosure UI; caller-supplied authorization flags are
ignored or rejected. Credential values are encrypted with Electron
`safeStorage` (DPAPI on Windows), while SQLite and public APIs retain only opaque
handles and non-secret grant metadata.

## Community

See [Contributing](CONTRIBUTING.md), the
[Code of Conduct](CODE_OF_CONDUCT.md), [Support](SUPPORT.md), and the
[Security policy](SECURITY.md). Please report vulnerabilities privately through
GitHub Security Advisories rather than public issues.
