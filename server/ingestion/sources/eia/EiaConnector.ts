import { SourceConnector, ConnectorHealth, IngestionResult } from '../types.ts';
import { EnergyObservation } from '../../../db/repository.ts';
import { safeFetch, sha256Hex } from '../httpClient.ts';

const EIA_PETROLEUM_EXP_URL = 'https://api.eia.gov/v2/petroleum/move/exp/data/';

export interface EiaFetchOptions {
  frequency?: 'monthly' | 'annual';
  start?: string;
  maxPages?: number;
}

export interface EiaRawPayload {
  rows: any[];
  url: string;
  sha256: string;
  byteSize: number;
}

export class EiaConnector implements SourceConnector<EnergyObservation> {
  readonly id = 'eia';
  readonly liveExtractionImplemented = true;
  readonly name = 'U.S. Energy Information Administration (EIA)';
  readonly provider = 'U.S. Department of Energy (DOE)';
  readonly type = 'api';
  readonly description =
    'API officielle EIA v2 (nécessite EIA_API_KEY côté serveur). Extrait les volumes en unités physiques sans inventer de valorisation EUR.';
  readonly officialUrl = 'https://www.eia.gov/opendata/';

  private getApiKey(): string | undefined {
    const key = process.env.EIA_API_KEY?.trim();
    return key ? key : undefined;
  }

  async fetchRaw(options: EiaFetchOptions = {}): Promise<EiaRawPayload> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new Error('EIA_API_KEY is not configured.');
    }

    const frequency = options.frequency ?? 'monthly';
    const start = options.start ?? `${new Date().getUTCFullYear() - 2}-01`;
    const maxPages = Math.min(Math.max(options.maxPages ?? 3, 1), 10);
    const pageLength = 1000;

    const rows: any[] = [];
    const hashes: string[] = [];
    let totalBytes = 0;
    let firstUrl = '';

    for (let page = 0; page < maxPages; page++) {
      const url = new URL(EIA_PETROLEUM_EXP_URL);
      url.searchParams.set('frequency', frequency);
      url.searchParams.append('data[]', 'value');
      url.searchParams.set('start', start);
      url.searchParams.set('offset', String(page * pageLength));
      url.searchParams.set('length', String(pageLength));
      url.searchParams.append('sort[0][column]', 'period');
      url.searchParams.append('sort[0][direction]', 'desc');

      if (!firstUrl) firstUrl = url.toString();

      const res = await safeFetch(url.toString(), {
        headers: {
          Accept: 'application/json',
          'X-Api-Key': apiKey,
        },
        timeoutMs: 20_000,
        minIntervalMs: 500,
        maxBytes: 15 * 1024 * 1024,
      });

      const body = JSON.parse(res.body.toString('utf-8')) as {
        response?: { data?: any[]; total?: number | string };
      };
      const batch = Array.isArray(body.response?.data) ? body.response.data : [];
      rows.push(...batch);
      hashes.push(res.sha256);
      totalBytes += res.body.byteLength;

      const total = Number(body.response?.total ?? batch.length);
      if (batch.length < pageLength || rows.length >= total) {
        break;
      }
    }

    return {
      rows,
      url: firstUrl,
      sha256: sha256Hex(hashes.join(':')),
      byteSize: totalBytes,
    };
  }

  async parse(raw: EiaRawPayload): Promise<EnergyObservation[]> {
    const observations: EnergyObservation[] = [];
    const now = new Date().toISOString();

    for (let i = 0; i < raw.rows.length; i++) {
      const item = raw.rows[i];
      const period = String(item.period || '').trim();
      const value = Number(item.value);
      if (!period || !Number.isFinite(value) || value <= 0) continue;

      const series = String(item.series || item.product || i);
      observations.push({
        id: `eia_${series}_${period}`.slice(0, 100),
        countryId: 'US',
        flowMetric: 'EXPORTS',
        productId: 'crude_oil',
        period,
        volumeKboed: Math.round(value * 100) / 100,
        sourceId: 'eia',
        createdAt: now,
      });
    }

    return observations;
  }

  async normalize(records: EnergyObservation[]): Promise<EnergyObservation[]> {
    const deduped = new Map<string, EnergyObservation>();
    for (const r of records) deduped.set(r.id, r);
    return Array.from(deduped.values()).sort((a, b) => b.period.localeCompare(a.period));
  }

  async validate(records: EnergyObservation[]): Promise<{ valid: boolean; errors: string[] }> {
    const errors: string[] = [];
    for (const r of records) {
      if (r.volumeKboed !== undefined && r.volumeKboed <= 0) {
        errors.push(`EIA record ${r.id} has invalid non-positive volume.`);
      }
    }
    return { valid: errors.length === 0, errors };
  }

  async healthCheck(): Promise<ConnectorHealth> {
    const checkedAt = new Date().toISOString();
    const apiKey = this.getApiKey();
    if (!apiKey) {
      return {
        reachable: false,
        latencyMs: 0,
        message: 'EIA_API_KEY non configurée côté serveur.',
        lastCheckedAt: checkedAt,
        status: 'NOT_CONFIGURED',
      };
    }

    try {
      const url = `${EIA_PETROLEUM_EXP_URL}?frequency=annual&data[]=value&length=1`;
      const res = await safeFetch(url, {
        headers: {
          Accept: 'application/json',
          'X-Api-Key': apiKey,
        },
        timeoutMs: 8_000,
        maxRetries: 1,
        minIntervalMs: 0,
      });
      return {
        reachable: true,
        latencyMs: res.latencyMs,
        message: 'EIA API v2 accessible.',
        lastCheckedAt: checkedAt,
        status: 'SUCCESS',
      };
    } catch (err) {
      return {
        reachable: false,
        latencyMs: 0,
        message: err instanceof Error ? err.message : 'EIA API v2 health check failed.',
        lastCheckedAt: checkedAt,
        status: 'FAILED',
      };
    }
  }

  async run(options?: EiaFetchOptions): Promise<IngestionResult<EnergyObservation>> {
    const start = Date.now();
    if (!this.getApiKey()) {
      return {
        sourceId: this.id,
        datasetId: 'eia_petroleum_v2',
        status: 'NOT_CONFIGURED',
        recordsCount: 0,
        durationMs: Date.now() - start,
        records: [],
        warnings: ['EIA_API_KEY non configurée côté serveur.'],
      };
    }

    const raw = await this.fetchRaw(options);
    const parsed = await this.parse(raw);
    const normalized = await this.normalize(parsed);
    const validation = await this.validate(normalized);

    return {
      sourceId: this.id,
      datasetId: 'eia_petroleum_v2',
      status: normalized.length === 0 ? 'FAILED' : validation.valid ? 'SUCCESS' : 'PARTIAL',
      recordsCount: normalized.length,
      durationMs: Date.now() - start,
      records: normalized,
      warnings: validation.errors,
      sourceUrl: raw.url,
      license: 'U.S. Public Domain (EIA Open Data)',
      rawSha256: raw.sha256,
      rawByteSize: raw.byteSize,
      rawFormat: 'json',
    };
  }
}
