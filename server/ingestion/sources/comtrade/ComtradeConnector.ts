import { SourceConnector, ConnectorHealth, IngestionResult } from '../types.ts';
import { safeFetch, sha256Hex } from '../httpClient.ts';

const COMTRADE_AUTH_BASE = 'https://comtradeapi.un.org/data/v1/get/C/A/HS';
const COMTRADE_PREVIEW_BASE = 'https://comtradeapi.un.org/public/v1/preview/C/A/HS';

export interface ComtradeObservation {
  id: string;
  reporterCode: number;
  partnerCode: number;
  partnerISO: string | null;
  period: string;
  cmdCode: string;
  flowCode: string;
  primaryValueUsd: number;
  netWeightTonnes: number;
  sourceId: 'comtrade';
  previewMode: boolean;
}

interface ComtradeCacheEntry {
  timestamp: number;
  data: ComtradeRawPayload;
}

export interface ComtradeFetchOptions {
  reporterCode?: string;
  cmdCode?: string;
  flowCode?: 'M' | 'X';
  period?: string;
  maxPages?: number;
}

export interface ComtradeRawPayload {
  items: any[];
  previewMode: boolean;
  url: string;
  sha256: string;
  byteSize: number;
}

export class ComtradeConnector implements SourceConnector<ComtradeObservation> {
  readonly id = 'comtrade';
  readonly liveExtractionImplemented = true;
  readonly name = 'United Nations Comtrade Database';
  readonly provider = 'United Nations Statistics Division (UNSD)';
  readonly type = 'api';
  readonly description =
    'API officielle UN Comtrade v1 (authentifiée via COMTRADE_API_KEY, ou mode aperçu public limité à 500 lignes). Valeurs conservées en USD sans conversion EUR inventée.';
  readonly officialUrl = 'https://comtradeplus.un.org';

  private cache: Map<string, ComtradeCacheEntry> = new Map();
  private readonly CACHE_TTL_MS = 1000 * 60 * 60; // 1 hour cache

  private getApiKey(): string | undefined {
    const key = process.env.COMTRADE_API_KEY?.trim();
    return key ? key : undefined;
  }

  async fetchRaw(options: ComtradeFetchOptions = {}): Promise<ComtradeRawPayload> {
    const reporterCode = options.reporterCode ?? '251'; // France UN M49 code
    const cmdCode = options.cmdCode ?? '2709';
    const flowCode = options.flowCode ?? 'M';
    const period = options.period ?? String(new Date().getUTCFullYear() - 2);
    const maxPages = Math.min(Math.max(options.maxPages ?? 5, 1), 20);

    if (!/^\d{1,4}$/.test(reporterCode) || !/^\d{2,6}$/.test(cmdCode) || !/^\d{4}$/.test(period)) {
      throw new Error('Invalid UN Comtrade query parameters.');
    }

    const apiKey = this.getApiKey();
    const previewMode = !apiKey;
    const cacheKey = `${previewMode ? 'preview' : 'auth'}_${reporterCode}_${cmdCode}_${flowCode}_${period}`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < this.CACHE_TTL_MS) {
      return cached.data;
    }

    const baseUrl = previewMode ? COMTRADE_PREVIEW_BASE : COMTRADE_AUTH_BASE;
    const pageSize = previewMode ? 500 : 1000;
    const items: any[] = [];
    const hashes: string[] = [];
    let totalBytes = 0;
    let firstUrl = '';

    for (let page = 0; page < (previewMode ? 1 : maxPages); page++) {
      const url = new URL(baseUrl);
      url.searchParams.set('reporterCode', reporterCode);
      url.searchParams.set('cmdCode', cmdCode);
      url.searchParams.set('flowCode', flowCode);
      url.searchParams.set('period', period);
      url.searchParams.set('maxRecords', String(pageSize));
      if (page > 0) {
        url.searchParams.set('offset', String(page * pageSize));
      }

      if (!firstUrl) firstUrl = url.toString();

      const headers: Record<string, string> = { Accept: 'application/json' };
      if (apiKey) {
        headers['Ocp-Apim-Subscription-Key'] = apiKey;
      }

      const res = await safeFetch(url.toString(), {
        headers,
        timeoutMs: 20_000,
        minIntervalMs: 1_000,
        maxBytes: 15 * 1024 * 1024,
      });

      const body = JSON.parse(res.body.toString('utf-8')) as { data?: any[] };
      const batch = Array.isArray(body.data) ? body.data : [];
      items.push(...batch);
      hashes.push(res.sha256);
      totalBytes += res.body.byteLength;

      if (batch.length < pageSize) break;
    }

    const payload: ComtradeRawPayload = {
      items,
      previewMode,
      url: firstUrl,
      sha256: sha256Hex(hashes.join(':')),
      byteSize: totalBytes,
    };

    this.cache.set(cacheKey, { timestamp: Date.now(), data: payload });
    return payload;
  }

  async parse(raw: ComtradeRawPayload): Promise<ComtradeObservation[]> {
    const observations: ComtradeObservation[] = [];

    for (const item of raw.items) {
      const partnerCode = Number(item.partnerCode);
      const netWgtKg = Number(item.netWgt);
      const primaryValueUsd = Number(item.primaryValue);
      // Skip world aggregate (0) and rows missing mass or value
      if (!Number.isFinite(partnerCode) || partnerCode === 0) continue;
      if (!Number.isFinite(netWgtKg) || netWgtKg <= 0) continue;
      if (!Number.isFinite(primaryValueUsd) || primaryValueUsd <= 0) continue;

      const period = String(item.period || '');
      const cmdCode = String(item.cmdCode || '');
      const flowCode = String(item.flowCode || 'M');
      const reporterCode = Number(item.reporterCode || 251);

      observations.push({
        id: `comtrade_${reporterCode}_${partnerCode}_${cmdCode}_${flowCode}_${period}`,
        reporterCode,
        partnerCode,
        partnerISO: typeof item.partnerISO === 'string' ? item.partnerISO : null,
        period,
        cmdCode,
        flowCode,
        primaryValueUsd: Math.round(primaryValueUsd * 100) / 100,
        netWeightTonnes: Math.round((netWgtKg / 1000) * 1000) / 1000,
        sourceId: 'comtrade',
        previewMode: raw.previewMode,
      });
    }

    return observations;
  }

  async normalize(records: ComtradeObservation[]): Promise<ComtradeObservation[]> {
    return records.sort((a, b) => b.primaryValueUsd - a.primaryValueUsd);
  }

  async validate(records: ComtradeObservation[]): Promise<{ valid: boolean; errors: string[] }> {
    const errors: string[] = [];
    for (const r of records) {
      if (r.primaryValueUsd <= 0) errors.push(`UN Comtrade record ${r.id} invalid USD value.`);
      if (r.netWeightTonnes <= 0) errors.push(`UN Comtrade record ${r.id} invalid mass.`);
    }
    return { valid: errors.length === 0, errors };
  }

  async healthCheck(): Promise<ConnectorHealth> {
    const checkedAt = new Date().toISOString();
    const apiKey = this.getApiKey();
    try {
      const year = new Date().getUTCFullYear() - 2;
      const base = apiKey ? COMTRADE_AUTH_BASE : COMTRADE_PREVIEW_BASE;
      const url = `${base}?reporterCode=251&cmdCode=2709&flowCode=M&period=${year}&maxRecords=1`;
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (apiKey) headers['Ocp-Apim-Subscription-Key'] = apiKey;

      const res = await safeFetch(url, {
        headers,
        timeoutMs: 8_000,
        maxRetries: 1,
        minIntervalMs: 0,
      });
      return {
        reachable: true,
        latencyMs: res.latencyMs,
        message: apiKey
          ? 'UN Comtrade API v1 authentifiée accessible.'
          : 'UN Comtrade accessible en mode aperçu public (COMTRADE_API_KEY non configurée, limite 500 lignes).',
        lastCheckedAt: checkedAt,
        status: apiKey ? 'SUCCESS' : 'PARTIAL',
      };
    } catch (err) {
      return {
        reachable: false,
        latencyMs: 0,
        message: err instanceof Error ? err.message : 'UN Comtrade health check failed.',
        lastCheckedAt: checkedAt,
        status: 'FAILED',
      };
    }
  }

  async run(options?: ComtradeFetchOptions): Promise<IngestionResult<ComtradeObservation>> {
    const start = Date.now();
    const raw = await this.fetchRaw(options);
    const parsed = await this.parse(raw);
    const normalized = await this.normalize(parsed);
    const validation = await this.validate(normalized);

    const warnings = [...validation.errors];
    if (raw.previewMode) {
      warnings.push(
        'COMTRADE_API_KEY absente : extraction via l’endpoint aperçu public (max 500 lignes).',
      );
    }
    warnings.push(
      'Les valeurs UN Comtrade sont exprimées en USD ; aucune conversion implicite en EUR n’est appliquée.',
    );

    return {
      sourceId: this.id,
      datasetId: 'un_comtrade_v1',
      status: normalized.length === 0 ? 'FAILED' : raw.previewMode ? 'PARTIAL' : 'SUCCESS',
      recordsCount: normalized.length,
      durationMs: Date.now() - start,
      records: normalized,
      warnings,
      sourceUrl: raw.url,
      license: 'UN Comtrade Terms of Use',
      rawSha256: raw.sha256,
      rawByteSize: raw.byteSize,
      rawFormat: 'json',
    };
  }
}
