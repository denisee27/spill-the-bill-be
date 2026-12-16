import { z } from 'zod';
import dotenv from 'dotenv';
import { midtransKeyProblem } from '../infra/payment/midtrans.js';

dotenv.config();

const isProduction = process.env.NODE_ENV === 'production';
if (process.env.DATABASE_URL_PROD || process.env.DATABASE_URL_DEV) {
  process.env.DATABASE_URL = isProduction
    ? process.env.DATABASE_URL_PROD
    : process.env.DATABASE_URL_DEV;
}

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(1),
  JWT_EXPIRES_IN: z.string().default('7d'),
  PORT: z.coerce.number().default(3001),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  SMTP_HOST: z.string().default('smtp.gmail.com'),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_USER: z.string().default(''),
  SMTP_PASS: z.string().default(''),
  SMTP_FROM: z.string().default('Spill the Bill <no-reply@spillthebill.com>'),
  FRONTEND_URL: z.string().default('http://localhost:5173'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  RAJAONGKIR_API_KEY: z.string().default(''),
  SHIPPING_COURIERS: z.string().default('jne:jnt:tiki:sicepat'),
  PAYMENT_EXPIRY_MINUTES: z.coerce.number().int().positive().default(30),
  ADMIN_2FA_CODE: z.string().optional(),
  ADMIN_EMAIL: z.string().optional(),
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  UPLOAD_DIR: z.string().default('./uploads'),
  SITE_URL: z.string().default('http://localhost:3000'),
  // Midtrans — gateway is disabled (manual transfer only) when keys are empty.
  // Notification signatures are verified with the server key; Midtrans has no separate signature key.
  MIDTRANS_SERVER_KEY: z.string().default(''),
  MIDTRANS_CLIENT_KEY: z.string().default(''),
  MIDTRANS_IS_PRODUCTION: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // Comma-separated Snap enabled_payments. other_qris = universal QRIS.
  MIDTRANS_ENABLED_PAYMENTS: z.string().default('other_qris'),
  // Optional per-transaction notification URL override (e.g. an ngrok URL in development).
  MIDTRANS_NOTIFICATION_URL: z.string().url().optional().or(z.literal('')),
  // Legacy modules kept in the code but switched off for the marketplace.
  FEATURE_JASTIP: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  FEATURE_MEMBERSHIP: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  FEATURE_VOUCHERS: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  // Run cron jobs in this process (set false on extra instances).
  JOBS_ENABLED: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  FFMPEG_PATH: z.string().default('ffmpeg'),
  FFPROBE_PATH: z.string().default('ffprobe'),
  // Courier tracking lookups per run (every 2 hours). Free RajaOngkir plan ≈ 100 hits/day.
  RATE_LIMIT_PER_15MIN: z.coerce.number().int().min(50).default(1000),
  TRACKING_BATCH_SIZE: z.coerce.number().int().min(0).max(100).default(5),
  // Self-hosted Umami analytics (optional) for the superadmin traffic panel.
  UMAMI_URL: z.string().optional().transform((v) => (v ? v.replace(/\/+$/, '') : v)),
  UMAMI_WEBSITE_ID: z.string().optional(),
  UMAMI_API_KEY: z.string().optional(),
  UMAMI_USERNAME: z.string().optional(),
  UMAMI_PASSWORD: z.string().optional(),
  // Umami Cloud free plan has no API: embed the website's public Share URL in the admin dashboard instead.
  UMAMI_SHARE_URL: z.string().url().optional().or(z.literal('')),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment variables:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

const midtransProblem = midtransKeyProblem({
  serverKey: parsed.data.MIDTRANS_SERVER_KEY,
  clientKey: parsed.data.MIDTRANS_CLIENT_KEY,
  isProduction: parsed.data.MIDTRANS_IS_PRODUCTION,
});

export const config = {
  ...parsed.data,
  MIDTRANS_ENABLED: midtransProblem === null,
  MIDTRANS_DISABLED_REASON: midtransProblem,
};
