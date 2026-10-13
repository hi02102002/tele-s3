// Delete the empty `probe-bsign-*` buckets left behind by clients probing
// random bucket names (see commit 216384a).
//
// Usage:
//   node --env-file=.env scripts/delete-probe-buckets.mjs          # dry run
//   node --env-file=.env scripts/delete-probe-buckets.mjs --yes    # delete
//
// Env: S3_ACCESS_KEY, S3_SECRET_KEY, optional S3_ENDPOINT, S3_REGION, PREFIX.
import {
  DeleteBucketCommand,
  ListBucketsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3'

const endpoint = process.env.S3_ENDPOINT ?? 'https://tele-s3.monobase.io.vn'
const region = process.env.S3_REGION ?? 'us-east-1'
const prefix = process.env.PREFIX ?? 'probe-bsign-'
const confirmed = process.argv.includes('--yes')

const { S3_ACCESS_KEY: accessKeyId, S3_SECRET_KEY: secretAccessKey } = process.env
if (!accessKeyId || !secretAccessKey) {
  console.error('Missing S3_ACCESS_KEY or S3_SECRET_KEY')
  process.exit(1)
}

const client = new S3Client({
  endpoint,
  region,
  forcePathStyle: true,
  credentials: { accessKeyId, secretAccessKey },
})

const { Buckets = [] } = await client.send(new ListBucketsCommand({}))
const targets = Buckets.map((bucket) => bucket.Name).filter((name) =>
  name?.startsWith(prefix),
)

console.log(`${endpoint}: ${targets.length} bucket(s) match "${prefix}*"`)
if (!confirmed) {
  for (const name of targets) console.log(`  ${name}`)
  console.log('Dry run. Re-run with --yes to delete.')
  process.exit(0)
}

let deleted = 0
let skipped = 0
let failed = 0
for (const name of targets) {
  try {
    const listed = await client.send(
      new ListObjectsV2Command({ Bucket: name, MaxKeys: 1 }),
    )
    if ((listed.KeyCount ?? 0) > 0) {
      console.log(`skip    ${name} (not empty)`)
      skipped++
      continue
    }
    await client.send(new DeleteBucketCommand({ Bucket: name }))
    console.log(`deleted ${name}`)
    deleted++
  } catch (error) {
    console.error(`failed  ${name}: ${error.name ?? ''} ${error.message}`)
    failed++
  }
}

console.log(`Done: ${deleted} deleted, ${skipped} skipped, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
