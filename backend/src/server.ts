import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import { ENV } from './config/env.js';
import { connectDatabase } from './config/db.js';
import apiRoutes from './routes/apiRoutes.js';
import { UserModel } from './models/User.js';
import { ShortLinkModel } from './models/ShortLink.js';
import { runSeed, syncStaffCredentials } from './scripts/seed.js';

export function createApp() {
  const app = express();

  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(
    cors({
      origin: ENV.FRONTEND_ORIGIN ? [ENV.FRONTEND_ORIGIN, 'http://localhost:5173', 'http://127.0.0.1:5173'] : '*',
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Wati-Signature', 'X-Webhook-Secret'],
    })
  );
  app.use(morgan(':method :url :status :res[content-length] - :response-time ms'));
  app.use(express.json({ limit: '25mb' }));
  app.use(express.urlencoded({ extended: true, limit: '25mb' }));

  const uploadsDir = path.resolve(process.cwd(), 'uploads');
  fs.mkdirSync(path.join(uploadsDir, 'campaigns'), { recursive: true });
  app.use('/api/uploads', express.static(uploadsDir));

  app.get('/s/:code', async (req: express.Request, res: express.Response) => {
    const code = String(req.params.code || '').trim();
    if (!code) {
      res.status(404).send('Shortlink not found.');
      return;
    }
    const link = await ShortLinkModel.findOneAndUpdate(
      { shortCode: code },
      { $inc: { clickCount: 1 }, $set: { lastClickedAt: new Date() } },
      { new: true }
    ).lean();
    if (!link || !/^https?:\/\//i.test(link.targetUrl)) {
      res.status(404).send('Shortlink not found.');
      return;
    }
    res.redirect(302, link.targetUrl);
  });

  app.use('/api', apiRoutes);

  app.use((err: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('[API Error]', err.message);
    res.status(err.status || 500).json({
      success: false,
      message: err.message || 'Internal server error.',
    });
  });

  return app;
}

async function start() {
  await connectDatabase();

  const existingUsers = await UserModel.countDocuments();
  if (existingUsers === 0 && ENV.DEMO_MODE) {
    console.log('[Startup] Empty database detected in demo mode — seeding initial dataset...');
    await runSeed({ resetExisting: false });
  } else {
    await syncStaffCredentials();
  }

  const app = createApp();
  app.listen(ENV.PORT, () => {
    console.log(`[MAPIMS API] Listening on http://127.0.0.1:${ENV.PORT} (mode=${ENV.WATI_MODE}, tz=${ENV.APP_TIMEZONE})`);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  start().catch((err) => {
    console.error('[Startup] Fatal error:', err);
    process.exit(1);
  });
}

