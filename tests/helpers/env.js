// Must be imported before anything from src/: points the app at the test database.
import dotenv from 'dotenv';
import os from 'os';
import path from 'path';

dotenv.config();
const base = process.env.DATABASE_URL_DEV || process.env.DATABASE_URL;
const url = new URL(process.env.TEST_DATABASE_URL || base);
if (!process.env.TEST_DATABASE_URL) url.pathname = `${url.pathname.replace(/_test$/, '')}_test`;
if (!['localhost', '127.0.0.1'].includes(url.hostname) && !process.env.ALLOW_REMOTE_TEST_DB) {
  throw new Error('Integration tests only run against a local database');
}
process.env.DATABASE_URL = url.toString();
process.env.DATABASE_URL_DEV = url.toString();
delete process.env.DATABASE_URL_PROD;
process.env.NODE_ENV = 'test';
process.env.NO_LISTEN = '1';
process.env.SMTP_HOST = '127.0.0.1';
process.env.SMTP_PORT = '1';
process.env.MIDTRANS_SERVER_KEY = 'SB-Mid-server-TESTKEY';
process.env.MIDTRANS_CLIENT_KEY = 'SB-Mid-client-TESTKEY';
process.env.MIDTRANS_IS_PRODUCTION = 'false';
process.env.FRONTEND_URL = 'http://localhost:5173';
process.env.UPLOAD_DIR = process.env.TEST_UPLOAD_DIR || path.join(os.tmpdir(), 'stb-test-uploads');
process.env.STORAGE_DRIVER = 'local';
