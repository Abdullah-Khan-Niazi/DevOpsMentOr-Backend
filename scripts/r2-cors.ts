/**
 * Applies the browser CORS policy to the R2 bucket so admin uploads (presigned PUT
 * and multipart parts) and previews work from the frontend origin.
 *
 * Usage: npm run r2:cors
 * Reads R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET and
 * CORS_ORIGIN (comma-separated list) from the environment / .env.
 */
import dotenv from 'dotenv';
import { PutBucketCorsCommand, S3Client } from '@aws-sdk/client-s3';

dotenv.config();

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required to configure R2 CORS.`);
  }
  return value;
}

async function main(): Promise<void> {
  const endpoint = requireEnv('R2_ENDPOINT');
  const bucket = requireEnv('R2_BUCKET');
  const origins = (process.env.CORS_ORIGIN ?? 'http://localhost:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  const client = new S3Client({
    region: 'auto',
    endpoint,
    credentials: {
      accessKeyId: requireEnv('R2_ACCESS_KEY_ID'),
      secretAccessKey: requireEnv('R2_SECRET_ACCESS_KEY'),
    },
  });

  await client.send(
    new PutBucketCorsCommand({
      Bucket: bucket,
      CORSConfiguration: {
        CORSRules: [
          {
            AllowedOrigins: origins,
            AllowedMethods: ['PUT', 'GET', 'HEAD'],
            AllowedHeaders: ['*'],
            ExposeHeaders: ['ETag'],
            MaxAgeSeconds: 3600,
          },
        ],
      },
    }),
  );

  console.log(`CORS policy applied to bucket "${bucket}" for origins: ${origins.join(', ')}`);
}

main().catch((error: unknown) => {
  console.error('Failed to apply R2 CORS policy:', error);
  process.exit(1);
});
