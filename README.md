# TeleS3

TeleS3 is an S3-compatible gateway built with Hono. Object bytes are
stored as private Telegram channel documents; bucket, object, chunk, credential,
and multipart metadata are stored through Drizzle ORM in local PGlite or an
external PostgreSQL database such as Nile.

Drizzle does not provide a MongoDB dialect. Local deployments use PGlite, while
stateless deployments such as Vercel use PostgreSQL/Nile with the same Drizzle
schema and migrations.

It is designed for personal storage, development, and small single-node
deployments. It is not a replacement for a distributed production object store.

## How it works

```text
S3 client
   │  AWS Signature V4 + S3 XML/HTTP
   ▼
Hono gateway
   ├── PGlite or PostgreSQL / Drizzle: metadata and cleanup journal
   └── Telegram Bot API: private document messages containing object bytes
```

Every object is split into documents of at most 19 MiB. The standard Telegram
cloud Bot API accepts larger uploads, but `getFile` only downloads files up to
20 MB, so the lower chunk size is necessary for reliable reads. Each manifest
stores a SHA-256 hash per chunk; reads download and verify the complete
overlapping chunk before returning bytes, including for S3 range requests.

## Supported S3 operations

- AWS Signature V4 authorization headers and presigned query URLs
- Path-style endpoints and optional virtual-host style endpoints
- `ListBuckets`, `CreateBucket`, `HeadBucket`, `DeleteBucket`
- `GetBucketLocation`
- `PutObject`, `GetObject`, `HeadObject`, `DeleteObject`
- `DeleteObjects`
- `CopyObject` within the same owner's buckets, with `COPY` or `REPLACE`
  metadata directives (the copy gets its own Telegram chunks; `x-amz-copy-source-if-*`
  conditions and version IDs are not supported)
- `ListObjectsV2` with prefix, delimiter, pagination, `start-after`, URL encoding,
  and owner output
- Single byte ranges, `If-*` read conditions, `If-Range`, object metadata, and
  common content headers
- Multipart initiate, upload part, paginated list parts, complete, and abort
- Regular payload hashes, `Content-MD5`, SigV4 signed chunks, and current AWS SDK
  unsigned `aws-chunked` uploads with CRC32, CRC64NVME, or SHA-256 trailers
- Flexible CRC32, CRC64NVME, and SHA-256 request checksum validation for
  `PutObject`, `UploadPart`, and signed control requests
- Browser form uploads (`POST Object`) signed with a SigV4 POST policy: the
  signature, expiration, `eq`, `starts-with`, exact-match and
  `content-length-range` conditions are enforced, and a form field the policy
  doesn't cover is refused. Only the `private` ACL is accepted. The form is read
  into memory, up to `POST_OBJECT_MAX_BYTES`
- CORS for the origins in `CORS_ALLOWED_ORIGINS`: preflights are answered without
  credentials, and every response to an allowed origin, errors included, carries
  `Access-Control-Allow-Origin` and exposes `ETag`

Not implemented: ACLs, policies, versioning, tagging, lifecycle, object lock,
server-side encryption, UploadPartCopy, ListMultipartUploads,
multipart composite checksums, SigV4A, and multiple byte ranges. Requests that
claim one of these unsupported features are rejected instead of silently
returning success.

### Behind Cloudflare

Do not let Cloudflare cache the S3 hostname. On a cache MISS for a cache-eligible
request, Cloudflare strips the signed `Range` header (the request then fails with
`SignatureDoesNotMatch`, naming the missing header) and turns `HEAD` into `GET`
(clients see `Content-Length` missing on the first `HEAD`). Add a Cache Rule
for the hostname with **Cache eligibility: Bypass cache**.

## Requirements

- Node.js 20 or later
- pnpm
- A Telegram bot
- A private Telegram channel where the bot can post and delete messages

## Setup

1. Create a bot with [@BotFather](https://t.me/BotFather).
2. Create a private Telegram channel and add the bot as an administrator with
   permission to post and delete messages.
3. Obtain the channel's numeric chat ID, normally beginning with `-100`.
4. Copy the environment template and set the credentials:

```bash
cp .env.example .env
```

At minimum, replace:

```dotenv
S3_ACCESS_KEY=tele-s3
S3_SECRET_KEY=a-long-random-secret-with-at-least-32-characters
TELEGRAM_BOT_TOKEN=123456:telegram-token
TELEGRAM_CHAT_ID=-1001234567890
```

Install, start, and check the public health endpoint:

```bash
pnpm install
pnpm dev
curl http://localhost:3000/_tele-s3/health
```

Migrations run automatically at startup. Locally, metadata is persisted under
`DATABASE_PATH` (`./data/pglite` by default). Set `DATABASE_URL` to use Nile or
another PostgreSQL database instead.

The health route is public and checks database readiness:

```bash
curl --fail http://localhost:3000/_tele-s3/health
```

For a browser-based API test, open:

```text
http://localhost:3000/_tele-s3/test
```

The page signs requests locally with Web Crypto and can create/list/delete
buckets, upload/download/head/delete objects, and show raw S3 responses. It
does not persist the secret key.

### Important configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_PATH` | `./data/pglite` | Persistent PGlite directory |
| `DATABASE_URL` | unset | PostgreSQL/Nile connection string; overrides `DATABASE_PATH` and is required on Vercel |
| `DATABASE_SSL` | `require` | External PostgreSQL TLS mode: `require`, `prefer`, or `disable` |
| `CRON_SECRET` | unset | Secret of at least 16 characters protecting the Vercel cleanup cron |
| `S3_REGION` | `us-east-1` | Region accepted by SigV4 |
| `S3_DOMAIN` | unset | Optional virtual-host base domain |
| `CORS_ALLOWED_ORIGINS` | unset | Comma-separated browser origins allowed to call the API (`*` for any); unset turns CORS off |
| `POST_OBJECT_MAX_BYTES` | `104857600` | Largest browser form upload body, read into memory |
| `TELEGRAM_CHAT_ID` | required | Target Telegram channel or supergroup chat ID |
| `TELEGRAM_TOPIC_ID` | unset | Optional target topic ID (`message_thread_id`) for forum supergroups |
| `TELEGRAM_CHUNK_SIZE_BYTES` | `19922944` | Telegram document size; cloud mode must remain at or below 19 MiB |
| `TELEGRAM_UPLOAD_INTERVAL_MS` | `1100` | Delay between serialized bot uploads |
| `TELEGRAM_DELETE_GRACE_MS` | `3600000` | Read-safety delay before deleting replaced object chunks |
| `TELEGRAM_GC_INTERVAL_MS` | `30000` | Persistent cleanup-queue polling interval |
| `TELEGRAM_MAX_RETRIES` | `5` | Retry count for retryable Telegram calls |

## Use with AWS clients

AWS CLI:

```bash
export AWS_ACCESS_KEY_ID=tele-s3
export AWS_SECRET_ACCESS_KEY='your S3_SECRET_KEY'
export AWS_DEFAULT_REGION=us-east-1

aws configure set default.s3.addressing_style path
aws --endpoint-url http://localhost:3000 s3api create-bucket \
  --bucket my-bucket
aws --endpoint-url http://localhost:3000 s3 cp ./photo.jpg \
  s3://my-bucket/photo.jpg
aws --endpoint-url http://localhost:3000 s3 ls \
  s3://my-bucket/
```

AWS SDK for JavaScript:

```ts
import { S3Client } from '@aws-sdk/client-s3'

const s3 = new S3Client({
  endpoint: 'http://localhost:3000',
  region: 'us-east-1',
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY!,
    secretAccessKey: process.env.S3_SECRET_KEY!,
  },
})
```

For virtual-host style access, set `S3_DOMAIN=s3.example.com`, configure wildcard
DNS/TLS for `*.s3.example.com`, and point clients at that domain.

## Docker

```bash
cp .env.example .env
# Fill in .env
docker compose up --build -d
```

The compose file mounts `/app/data` in a named volume. Do not run more than one
TeleS3 process against the same PGlite directory.

## Deploy to Vercel with Nile

Vercel containers have no persistent local filesystem, so production must use
Nile (or another hosted PostgreSQL service) instead of PGlite.

1. In Vercel, create a Nile database from **Storage → Create Database**, connect
   it to the TeleS3 project, and make its connection string available as
   `DATABASE_URL`.
2. Add the Telegram and S3 values from `.env.example` plus a random
   `CRON_SECRET` of at least 16 characters to the Vercel project.
3. Deploy from this directory:

```bash
pnpm dlx vercel@latest deploy --prod
```

Vercel detects `Dockerfile.vercel` automatically. The protected daily cron in
`vercel.json` drains the durable Telegram deletion queue; daily scheduling works
on the Hobby plan and remains below Telegram's 48-hour deletion window.

After deployment, open:

```text
https://YOUR-PROJECT.vercel.app/_tele-s3/health
https://YOUR-PROJECT.vercel.app/_tele-s3/test
```

## Development

```bash
pnpm typecheck
pnpm test
pnpm build
pnpm db:generate
```

The compatibility suite starts a real local Hono server, uses an in-memory
Telegram adapter, and drives it through the current AWS SDK. It covers regular
and `aws-chunked` uploads, CRC64, range integrity, metadata, listings, presigned
URLs, multipart completion/pagination, cleanup leases, strict XML parsing, and
file-backed PGlite restart durability.

## Operational and security notes

- Put the gateway behind TLS before exposing it beyond a trusted local network;
  SigV4 authenticates requests but does not encrypt HTTP traffic.
- Keep the Telegram channel private. Anyone who can delete its messages can
  corrupt stored objects.
- Keep using the same Telegram bot. Telegram `file_id` values are bot-scoped;
  replacing `TELEGRAM_BOT_TOKEN` with a token for another bot makes existing
  chunks unreadable. Rotating the token for the same bot is safe.
- Protect both `.env` and the PGlite data directory. The bootstrap S3 secret is
  persisted so the service can verify SigV4 requests.
- Telegram file URLs include the bot token. TeleS3 never returns those URLs to
  clients.
- TeleS3 does not provide application-level encryption at rest or implement S3
  server-side-encryption headers.
- Telegram applies flood limits. Uploads are serialized and retry `429`/`5xx`
  responses; tune `TELEGRAM_UPLOAD_INTERVAL_MS` if the channel hits limits.
- Deleting or overwriting an S3 object changes metadata atomically and queues
  old Telegram messages for delayed deletion. The queue survives restarts,
  retries failures with backoff, and will not delete chunks with an active local
  read lease.
- Newly uploaded chunks are journaled until their object or multipart part is
  committed. Failed requests delete them and leave retryable cleanup records.
  A timeout after Telegram accepted `sendDocument`, or a crash in the tiny
  interval before the response is journaled, can still leave an orphan message.
- Telegram only guarantees `deleteMessage` for messages younger than 48 hours.
  Keep the delete grace and GC interval comfortably below that limit. Deletion
  is not guaranteed secure erasure.
- Back up the PGlite directory and the Telegram channel together. A database
  backup alone contains manifests, not object bytes.
- PGlite is single-process. Use `DATABASE_URL` with Nile or another PostgreSQL
  service for multiple replicas or higher concurrency.

### Backup and restore

Take a quiesced metadata snapshot so the cleanup worker cannot delete a message
referenced by the snapshot while it is being copied:

```bash
# Stop writes and the cleanup worker first.
docker compose stop
mkdir -p backups
docker compose run --rm --no-deps --user 0:0 \
  -v "$PWD/backups:/backup" \
  --entrypoint sh tele-s3 \
  -c 'tar -C /app/data -czf /backup/pglite-$(date +%Y%m%d-%H%M%S).tar.gz pglite'
docker compose start
```

For a non-container deployment, stop TeleS3 and archive the directory named by
`DATABASE_PATH`. Test restores periodically, and retain the associated private
channel history for at least as long as metadata backups.

Telegram's current cloud limits are documented in the
[Bot API file methods](https://core.telegram.org/bots/api#sending-files),
[`getFile`](https://core.telegram.org/bots/api#getfile), and
[`deleteMessage`](https://core.telegram.org/bots/api#deletemessage).
