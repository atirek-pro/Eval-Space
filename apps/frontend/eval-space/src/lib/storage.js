// Neon Object Storage, used only by server code (the upload route). It's S3-compatible, so this is the AWS SDK's
// S3 client pointed at the Neon branch's storage endpoint. The credentials are server-only environment variables
// (no NEXT_PUBLIC_ prefix), so they never reach the browser. Names follow Neon's docs: AWS_ENDPOINT_URL_S3,
// AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION, plus NEON_STORAGE_BUCKET.
//
// Neon only supports path-style addressing and SigV4, and asks for checksums only when an operation needs them.
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

let client = null;

export function storageConfigured() {
  const e = process.env;
  return Boolean(e.AWS_ENDPOINT_URL_S3 && e.AWS_ACCESS_KEY_ID && e.AWS_SECRET_ACCESS_KEY && e.NEON_STORAGE_BUCKET);
}

function getClient() {
  client ??= new S3Client({
    endpoint: process.env.AWS_ENDPOINT_URL_S3,
    region: process.env.AWS_REGION || "us-east-2",
    forcePathStyle: true, // Neon doesn't support virtual-hosted style
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    maxAttempts: 3, // 3 tries in all: Neon may answer 503 SlowDown under load
  });
  return client;
}

// Stores a dataset's bytes under key. Throws the SDK's error if storage refuses or can't be reached.
export async function putDataset(key, body, metadata) {
  await getClient().send(
    new PutObjectCommand({
      Bucket: process.env.NEON_STORAGE_BUCKET,
      Key: key,
      Body: body,
      ContentType: "text/csv; charset=utf-8",
      Metadata: metadata,
    })
  );
}
