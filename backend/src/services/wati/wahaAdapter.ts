import { ENV } from '../../config/env.js';
import { WatiApiLogModel } from '../../models/WatiApiLog.js';

interface WahaSessionItem {
  name?: string;
  status?: string;
  me?: { id?: string; pushName?: string };
}

export class WahaAdapter {
  public static isConfigured(): boolean {
    return Boolean(ENV.WAHA_API_BASE_URL && ENV.WAHA_API_KEY);
  }

  public static async testConnection(): Promise<{
    ok: boolean;
    statusCode: number;
    latencyMs: number;
    sessionStatus: string;
    message: string;
  }> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        statusCode: 0,
        latencyMs: 0,
        sessionStatus: 'NOT_CONFIGURED',
        message: 'WAHA_API_KEY is not configured in .env.',
      };
    }

    const started = Date.now();
    const url = `${ENV.WAHA_API_BASE_URL}/api/sessions`;
    try {
      const res = await fetch(url, {
        headers: { 'X-Api-Key': ENV.WAHA_API_KEY },
        signal: AbortSignal.timeout(8000),
      });
      const latencyMs = Date.now() - started;
      const bodyText = await res.text().catch(() => '');
      void WatiApiLogModel.create({
        operation: 'waha_connectionTest',
        method: 'GET',
        endpoint: '/api/sessions',
        statusCode: res.status,
        ok: res.ok,
        durationMs: latencyMs,
        ...(res.ok ? {} : { errorMessage: bodyText.slice(0, 200) || `HTTP ${res.status}` }),
      }).catch(() => {});

      if (!res.ok) {
        return {
          ok: false,
          statusCode: res.status,
          latencyMs,
          sessionStatus: 'ERROR',
          message: bodyText.slice(0, 200) || `WAHA returned HTTP ${res.status}`,
        };
      }

      const sessions = (JSON.parse(bodyText || '[]') as WahaSessionItem[]) || [];
      const target = sessions.find((s) => s.name === ENV.WAHA_SESSION) || sessions[0];
      const sessionStatus = (target?.status || 'UNKNOWN').toUpperCase();
      const healthy = sessionStatus === 'WORKING';

      return {
        ok: healthy,
        statusCode: res.status,
        latencyMs,
        sessionStatus,
        message: healthy
          ? `WAHA session "${target?.name || ENV.WAHA_SESSION}" is WORKING (${latencyMs} ms).`
          : `WAHA reachable (HTTP ${res.status}), but session "${ENV.WAHA_SESSION}" status is ${sessionStatus}.`,
      };
    } catch (err) {
      const latencyMs = Date.now() - started;
      const msg = err instanceof Error ? err.message : 'Unable to reach WAHA server.';
      void WatiApiLogModel.create({
        operation: 'waha_connectionTest',
        method: 'GET',
        endpoint: '/api/sessions',
        statusCode: 0,
        ok: false,
        durationMs: latencyMs,
        errorMessage: msg,
      }).catch(() => {});
      return {
        ok: false,
        statusCode: 0,
        latencyMs,
        sessionStatus: 'UNREACHABLE',
        message: msg,
      };
    }
  }
}

