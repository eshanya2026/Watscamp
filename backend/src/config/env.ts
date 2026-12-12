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
  WAHA_API_BASE_URL: (process.env.WAHA_API_BASE_URL || 'http://179.67.196.81:2007').replace(/\/+$/, ''),
  WAHA_API_KEY: process.env.WAHA_API_KEY || '',
  WAHA_SESSION: process.env.WAHA_SESSION || 'tenant_mapims',
  RUST_DISPATCHER_URL: (process.env.RUST_DISPATCHER_URL || 'http://127.0.0.1:4010').replace(/\/+$/, ''),
  // Voice Input (Groq Whisper + Gemini) & Swappable TTS (Sarvam Bulbul v3 primary, Gemini/Verba fallback)
  VOICE_TTS_PROVIDER: (['sarvam', 'verba', 'gemini'].includes((process.env.VOICE_TTS_PROVIDER || 'sarvam').toLowerCase())
    ? (process.env.VOICE_TTS_PROVIDER || 'sarvam').toLowerCase()
    : 'sarvam') as 'sarvam' | 'verba' | 'gemini',
  VOICE_TTS_FALLBACK: (['gemini', 'verba', 'none'].includes((process.env.VOICE_TTS_FALLBACK || 'gemini').toLowerCase())
    ? (process.env.VOICE_TTS_FALLBACK || 'gemini').toLowerCase()
    : 'gemini') as 'gemini' | 'verba' | 'none',
  SARVAM_API_KEY: process.env.SARVAM_API_KEY || '',
  SARVAM_STT_MODEL: process.env.SARVAM_STT_MODEL || 'saaras:v4',
  SARVAM_TTS_MODEL: process.env.SARVAM_TTS_MODEL || 'bulbul:v4-flash',
  SARVAM_TTS_SPEAKER: process.env.SARVAM_TTS_SPEAKER || 'chaitra_hi_customer',
  SARVAM_TAMIL_SPEAKER: process.env.SARVAM_TAMIL_SPEAKER || 'chaitra_hi_customer',
  SARVAM_TTS_PACE: Number(process.env.SARVAM_TTS_PACE || 1),
  SARVAM_TTS_SAMPLE_RATE: Number(process.env.SARVAM_TTS_SAMPLE_RATE || 24000),
  SARVAM_TTS_LOUDNESS: Number(process.env.SARVAM_TTS_LOUDNESS || 1.2),
  VERBA_TTS_URL: (process.env.VERBA_TTS_URL || '').replace(/\/+$/, ''),
  VERBA_TTS_API_KEY: process.env.VERBA_TTS_API_KEY || '',
  VERBA_TTS_VOICE: ((process.env.VERBA_TTS_VOICE || 'female').toLowerCase() === 'male' ? 'male' : 'female') as 'female' | 'male',
  VERBA_TAMIL_VOICE: process.env.VERBA_TAMIL_VOICE || 'female',
  GEMINI_TTS_MODEL: process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-lite-tts',
  GEMINI_TTS_VOICE: process.env.GEMINI_TTS_VOICE || 'Kore',
  GEMINI_TAMIL_VOICE: process.env.GEMINI_TAMIL_VOICE || 'Kore',
  EMPLOYEE_MASTER_PATH: process.env.EMPLOYEE_MASTER_PATH || '',
  SEED_TEST_CONTACTS: process.env.SEED_TEST_CONTACTS || '',
  FRONTEND_ORIGIN: process.env.FRONTEND_ORIGIN || 'http://localhost:5173',
  PUBLIC_MEDIA_ORIGIN: (process.env.PUBLIC_MEDIA_ORIGIN || '').replace(/\/+$/, ''),
} as const;

