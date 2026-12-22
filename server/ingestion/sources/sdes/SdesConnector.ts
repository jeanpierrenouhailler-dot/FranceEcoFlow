import { SourceConnector, ConnectorHealth, IngestionResult } from '../types.ts';
import { EnergyObservation } from '../../../db/repository.ts';
import { parseDelimitedCsv, safeFetch } from '../httpClient.ts';

const SDES_DATASET_URL =
  'https://data.statistiques.developpement-durable.gouv.fr/dido/api/v1/datasets/6b0593a1818fdc09e2888c28';
const SDES_DATAFILES_BASE =
  'https://data.statistiques.developpement-durable.gouv.fr/dido/api/v1/datafiles';

export interface SdesRawPayload {
  csv: string;
  millesime: string;
  datafileRid: string;
  url: string;
  sha256: string;
  byteSize: number;
}

interface SdesDatasetMeta {
  title?: string;
  license?: string;
  datafiles?: Array<{
    rid: string;
    title?: string;
    millesimes?: Array<{ millesime: string; rows?: number }>;
  }>;
}

function mapSdesMetric(
  typFlux: string,
  label: string,
): EnergyObservation['flowMetric'] | undefined {
  const f = typFlux.toLowerCase();
  const l = label.toLowerCase();
  if (f.includes('production primaire')) return 'CRUDE_PRODUCTION';
  if (f.includes('import')) return 'IMPORTS';
  if (f.includes('export')) return 'EXPORTS';
  if (f.includes('stock')) return 'CLOSING_STOCK';
  if (f.includes('branche énergie') || l.includes('raffin')) return 'REFINERY_INTAKE';
  return undefined;
}

export class SdesConnector implements SourceConnector<EnergyObservation> {
  readonly id = 'sdes';
  readonly liveExtractionImplemented = true;
  readonly name = 'Service des Données et Études Statistiques (SDES)';
  readonly provider = 'Ministère de la Transition Écologique et de la Cohésion des Territoires';
  readonly type = 'api';
  readonly description =
    'API officielle DiDo SDES — Bilan énergétique de la France (séries longues en kilotonnes, licence fr-lo).';
  readonly officialUrl = SDES_DATASET_URL;

  async fetchRaw(options?: { minYear?: number }): Promise<SdesRawPayload> {
    const metaRes = await safeFetch(SDES_DATASET_URL, {
      headers: { Accept: 'application/json' },
      timeoutMs: 12_000,
      minIntervalMs: 250,
    });

    const meta = JSON.parse(metaRes.body.toString('utf-8')) as SdesDatasetMeta;
    const datafile = meta.datafiles?.[0];
    if (!datafile?.rid || !datafile.millesimes?.length) {
      throw new Error('No SDES DiDo datafile or millesime found.');
    }

    const latestMillesime = datafile.millesimes
      .map((m) => m.millesime)
      .sort()
      .pop()!;

    const csvUrl = new URL(`${SDES_DATAFILES_BASE}/${datafile.rid}/csv`);
    csvUrl.searchParams.set('millesime', latestMillesime);
    csvUrl.searchParams.set('withColumnName', 'true');
    csvUrl.searchParams.set('withColumnDescription', 'false');

    const csvRes = await safeFetch(csvUrl.toString(), {
      headers: { Accept: 'text/csv' },
      timeoutMs: 25_000,
      minIntervalMs: 250,
      maxBytes: 40 * 1024 * 1024,
    });

    // Store minYear filter marker safely inside CSV parsing if needed via parse options
    void options;

    return {
      csv: csvRes.body.toString('utf-8'),
      millesime: latestMillesime,
      datafileRid: datafile.rid,
      url: csvRes.url,
      sha256: csvRes.sha256,
      byteSize: csvRes.body.byteLength,
    };
  }

  async parse(raw: SdesRawPayload | string): Promise<EnergyObservation[]> {
    const csv = typeof raw === 'string' ? raw : raw.csv;
    const rows = parseDelimitedCsv(csv, ';');
    if (rows.length < 2) return [];

    const header = rows[0].map((h) => h.toUpperCase());
    const idxCod = header.indexOf('CODTOT');
    const idxLib = header.indexOf('LIBSERIE');
    const idxEnergie = header.indexOf('ENERGIE');
    const idxUnite = header.indexOf('UNITE');
    const idxNivGeo = header.indexOf('NIVGEO');
    const idxTypFlux = header.indexOf('TYPFLUX');
    const idxAnnee = header.indexOf('ANNEE');
    const idxValeur = header.indexOf('VALEUR');

    if (idxEnergie === -1 || idxUnite === -1 || idxAnnee === -1 || idxValeur === -1) {
      return [];
    }

    const observations: EnergyObservation[] = [];
    const now = new Date().toISOString();

    for (let i = 1; i < rows.length; i++) {
      const cols = rows[i];
      const energie = (cols[idxEnergie] || '').toLowerCase();
      if (!energie.includes('pétrole') && !energie.includes('petrole')) continue;

      const unite = (cols[idxUnite] || '').toLowerCase();
      if (unite !== 'kilotonne') continue;

      const nivGeo = (cols[idxNivGeo] || '').toLowerCase();
      if (idxNivGeo !== -1 && nivGeo && !nivGeo.includes('france')) continue;

      const label = idxLib !== -1 ? cols[idxLib] || '' : '';
      const typFlux = idxTypFlux !== -1 ? cols[idxTypFlux] || '' : '';
      const metric = mapSdesMetric(typFlux, label);
      if (!metric) continue;

      const year = (cols[idxAnnee] || '').trim();
      const rawVal = Number((cols[idxValeur] || '').replace(',', '.'));
      if (!/^\d{4}$/.test(year) || !Number.isFinite(rawVal) || rawVal <= 0) continue;

      const cod = idxCod !== -1 && cols[idxCod] ? cols[idxCod] : metric;
      const productId = label.toLowerCase().includes('raffin') ? 'refined_fuels' : 'crude_oil';

      observations.push({
        id: `sdes_${cod}_${year}`,
        countryId: 'FR',
        flowMetric: metric,
        productId,
        period: year,
        volumeTonnes: Math.round(rawVal * 1000 * 100) / 100,
        sourceId: 'sdes',
        createdAt: now,
      });
    }

    return observations;
  }

  async normalize(records: EnergyObservation[]): Promise<EnergyObservation[]> {
    const deduped = new Map<string, EnergyObservation>();
    for (const record of records) {
      deduped.set(record.id, record);
    }
    return Array.from(deduped.values()).sort((a, b) => b.period.localeCompare(a.period));
  }

  async validate(records: EnergyObservation[]): Promise<{ valid: boolean; errors: string[] }> {
    const errors: string[] = [];
    for (const r of records) {
      if (!r.volumeTonnes || r.volumeTonnes <= 0) {
        errors.push(`SDES record ${r.id} invalid volume.`);
      }
    }
    return { valid: errors.length === 0, errors };
  }

  async healthCheck(): Promise<ConnectorHealth> {
    const checkedAt = new Date().toISOString();
    try {
      const res = await safeFetch(SDES_DATASET_URL, {
        headers: { Accept: 'application/json' },
        timeoutMs: 8_000,
        maxRetries: 1,
        minIntervalMs: 0,
      });
      const meta = JSON.parse(res.body.toString('utf-8')) as SdesDatasetMeta;
      const latest = meta.datafiles?.[0]?.millesimes?.slice(-1)[0]?.millesime || 'n/a';
      return {
        reachable: true,
        latencyMs: res.latencyMs,
        message: `SDES DiDo accessible (dernier millésime ${latest}).`,
        lastCheckedAt: checkedAt,
        status: 'SUCCESS',
      };
    } catch (err) {
      return {
        reachable: false,
        latencyMs: 0,
        message: err instanceof Error ? err.message : 'SDES DiDo health check failed.',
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
      datasetId: 'sdes_bilan_energetique',
      status: normalized.length === 0 ? 'FAILED' : validation.valid ? 'SUCCESS' : 'PARTIAL',
      recordsCount: normalized.length,
      durationMs: Date.now() - start,
      records: normalized,
      warnings: validation.errors,
      sourceUrl: raw.url,
      license: 'fr-lo (Licence Ouverte v2.0 Etalab)',
      sourceVersion: raw.millesime,
      rawSha256: raw.sha256,
      rawByteSize: raw.byteSize,
      rawFormat: 'csv',
    };
  }
}
