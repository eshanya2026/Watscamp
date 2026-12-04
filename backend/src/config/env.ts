import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(process.cwd(), '../.env') });
dotenv.config();

export const ENV = {
  PORT: Number(process.env.PORT || 4000),
  NODE_ENV: process.env.NODE_ENV || 'development',
  APP_TIMEZONE: process.env.APP_TIMEZONE || 'Asia/Kolkata',
  CAMPAIGN_RULES_PATH: process.env.CAMPAIGN_RULES_PATH || path.resolve(process.cwd(), '../shared/campaign-rules.json'),
  DEMO_MODE: process.env.DEMO_MODE !== 'false',
  WATI_MODE: (process.env.WATI_MODE || 'demo').toLowerCase() === 'live' ? 'live' : 'demo',
  AI_PROVIDER: (process.env.AI_PROVIDER || 'gemini').toLowerCase() === 'groq' ? 'groq' : 'gemini',
  JWT_SECRET: process.env.JWT_SECRET || 'watscamp-local-dev-jwt-secret-change-in-prod',
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || '12h',
  MONGODB_URI: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27027/mapims_watscamp',
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',
  GROQ_API_KEY: process.env.GROQ_API_KEY || '',
  GROQ_MODEL: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
  WATI_API_BASE_URL: (process.env.WATI_API_BASE_URL || '').replace(/\/+$/, ''),
  WATI_API_TOKEN: process.env.WATI_API_TOKEN || '',
  WATI_CHANNEL_NUMBER: process.env.WATI_CHANNEL_NUMBER || '',
  WATI_WEBHOOK_SECRET: process.env.WATI_WEBHOOK_SECRET || '',
  RUST_DISPATCHER_URL: (process.env.RUST_DISPATCHER_URL || 'http://127.0.0.1:4010').replace(/\/+$/, ''),
  EMPLOYEE_MASTER_PATH: process.env.EMPLOYEE_MASTER_PATH || '',
  SEED_TEST_CONTACTS: process.env.SEED_TEST_CONTACTS || '',
  FRONTEND_ORIGIN: process.env.FRONTEND_ORIGIN || 'http://localhost:5173',
} as const;

