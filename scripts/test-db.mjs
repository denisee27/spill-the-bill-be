// Prepare the local integration-test database: create it if missing and apply migrations.
// Uses TEST_DATABASE_URL, or the dev URL with the database name replaced by <name>_test.
import { execSync } from 'child_process';
import dotenv from 'dotenv';
import pg from '@prisma/client';

dotenv.config();
const base = process.env.DATABASE_URL_DEV || process.env.DATABASE_URL;
const url = new URL(process.env.TEST_DATABASE_URL || base);
if (!process.env.TEST_DATABASE_URL) url.pathname = `${url.pathname.replace(/_test$/, '')}_test`;
const dbName = url.pathname.slice(1);
if (!['localhost', '127.0.0.1'].includes(url.hostname) && !process.env.ALLOW_REMOTE_TEST_DB) {
  console.error(`Refusing to use a non-local test database (${url.hostname}). Set ALLOW_REMOTE_TEST_DB=1 to override.`);
  process.exit(1);
}

const admin = new pg.PrismaClient({ datasources: { db: { url: base } } });
const exists = await admin.$queryRawUnsafe(`SELECT 1 FROM pg_database WHERE datname = '${dbName.replace(/'/g, '')}'`);
if (!exists.length) {
  await admin.$executeRawUnsafe(`CREATE DATABASE "${dbName.replace(/"/g, '')}"`);
  console.log(`Created ${dbName}`);
}
await admin.$disconnect();

execSync('npx prisma migrate deploy', { stdio: 'inherit', env: { ...process.env, DATABASE_URL: url.toString() } });
console.log(`TEST_DATABASE_URL ready: ${url.hostname}/${dbName}`);
