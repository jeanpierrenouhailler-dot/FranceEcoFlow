import { SourceConnector, ConnectorHealth, IngestionResult } from '../types.ts';
import { EnergyObservation } from '../../../db/repository.ts';
import { extractFilteredCsvLinesFromZip, parseDelimitedCsv, safeFetch } from '../httpClient.ts';

const JODI_PRIMARY_ZIP_URL =
  'https://www.jodidata.org/_resources/files/downloads/oil-data/world_primary_csv.zip';

export interface JodiRawPayload {
  csv: string;
  fileName: string;
  url: string;
  sha256: string;
  byteSize: number;
}

function mapJodiFlowMetric(flowBreakdown: string): EnergyObservation['flowMetric'] | undefined {
  const f = flowBreakdown.toUpperCase();
  if (f === 'INDPROD') return 'CRUDE_PRODUCTION';
  if (f === 'TOTIMPSB') return 'IMPORTS';
  if (f === 'TOTEXPSB') return 'EXPORTS';
  if (f === 'CLOSTLV') return 'CLOSING_STOCK';
  if (f === 'REFINOBS') return 'REFINERY_INTAKE';
  return undefined;
}

export class JodiConnector implements SourceConnector<EnergyObservation> {
  readonly id = 'jodi';
  readonly liveExtractionImplemented = true;
  readonly name = 'Joint Organisations Data Initiative (JODI Oil World Database)';
  readonly provider = 'IEF / IEA / OPEC / Eurostat / OLADE / APEC / UNSD / GECF';
  readonly type = 'file';
  readonly description =
    'Téléchargement direct de l’archive officielle JODI-Oil Primary Products (CSV) filtré sur la France et le pétrole brut.';
  readonly officialUrl = 'https://www.jodidata.org/oil/';

  async fetchRaw(): Promise<JodiRawPayload> {
    const res = await safeFetch(JODI_PRIMARY_ZIP_URL, {
      timeoutMs: 30_000,
      minIntervalMs: 1_000,
      maxBytes: 60 * 1024 * 1024,
    });

    const { fileName, header, lines } = await extractFilteredCsvLinesFromZip(
      res.body,
      (line) => line.startsWith('FR,') && line.includes('CRUDEOIL'),
      400 * 1024 * 1024,
    );

    return {
      csv: [header, ...lines].join('\n'),
      fileName,
      url: res.url,
      sha256: res.sha256,
      byteSize: res.body.byteLength,
    };
  }

  async parse(raw: JodiRawPayload | string): Promise<EnergyObservation[]> {
    const csv = typeof raw === 'string' ? raw : raw.csv;
    const rows = parseDelimitedCsv(csv, ',');
    if (rows.length < 2) return [];

    const header = rows[0].map((h) => h.toUpperCase());
    const idxRefArea = header.indexOf('REF_AREA');
    const idxTime = header.indexOf('TIME_PERIOD');
    const idxProduct = header.indexOf('ENERGY_PRODUCT');
    const idxFlow = header.indexOf('FLOW_BREAKDOWN');
    const idxUnit = header.indexOf('UNIT_MEASURE');
    const idxObs = header.indexOf('OBS_VALUE');

    if (idxRefArea === -1 || idxTime === -1 || idxFlow === -1 || idxUnit === -1 || idxObs === -1) {
      return [];
    }

    const observations: EnergyObservation[] = [];
    const now = new Date().toISOString();

    for (let i = 1; i < rows.length; i++) {
      const cols = rows[i];
      if ((cols[idxRefArea] || '').toUpperCase() !== 'FR') continue;
      if (idxProduct !== -1 && (cols[idxProduct] || '').toUpperCase() !== 'CRUDEOIL') continue;

      const metric = mapJodiFlowMetric(cols[idxFlow] || '');
      if (!metric) continue;

      const unit = (cols[idxUnit] || '').toUpperCase();
      if (unit !== 'KBBLD' && unit !== 'KTONS' && unit !== 'KT') continue;

      const value = Number(cols[idxObs]);
      if (!Number.isFinite(value) || value <= 0) continue;

      const period = (cols[idxTime] || '').trim();
      if (!period) continue;

      observations.push({
        id: `jodi_FR_${metric}_${unit}_${period}`,
        countryId: 'FR',
        flowMetric: metric,
        productId: 'crude_oil',
        period,
        volumeKboed: unit === 'KBBLD' ? Math.round(value * 100) / 100 : undefined,
        volumeTonnes:
          unit === 'KTONS' || unit === 'KT' ? Math.round(value * 1000 * 100) / 100 : undefined,
        sourceId: 'jodi',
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
      if (r.volumeTonnes !== undefined && r.volumeTonnes <= 0) {
        errors.push(`JODI record ${r.id} has invalid non-positive volume.`);
      }
      if (r.stockDaysNetImports !== undefined && r.stockDaysNetImports < 0) {
        errors.push(`JODI record ${r.id} has invalid negative stock days.`);
      }
    }
    return { valid: errors.length === 0, errors };
  }

  async healthCheck(): Promise<ConnectorHealth> {
    const checkedAt = new Date().toISOString();
    try {
      const res = await safeFetch(JODI_PRIMARY_ZIP_URL, {
        method: 'HEAD',
        timeoutMs: 8_000,
        maxRetries: 1,
        minIntervalMs: 0,
      });
      return {
        reachable: true,
        latencyMs: res.latencyMs,
        message: 'Archive officielle JODI-Oil accessible.',
        lastCheckedAt: checkedAt,
        status: 'SUCCESS',
      };
    } catch (err) {
      return {
        reachable: false,
        latencyMs: 0,
        message: err instanceof Error ? err.message : 'JODI health check failed.',
        lastCheckedAt: checkedAt,
        status: 'FAILED',
      };
    }
  }

  async run(): Promise<IngestionResult<EnergyObservation>> {
    const start = Date.now();
    const raw = await this.fetchRaw();
    const parsed = await this.parse(raw);
    const normalized = await this.normalize(parsed);
    const validation = await this.validate(normalized);

    return {
      sourceId: this.id,
      datasetId: 'jodi_oil_world_primary',
      status: normalized.length === 0 ? 'FAILED' : validation.valid ? 'SUCCESS' : 'PARTIAL',
      recordsCount: normalized.length,
      durationMs: Date.now() - start,
      records: normalized,
      warnings: validation.errors,
      sourceUrl: raw.url,
      license: 'JODI Data Terms of Use',
      rawSha256: raw.sha256,
      rawByteSize: raw.byteSize,
      rawFormat: 'zip-csv',
    };
  }
}
