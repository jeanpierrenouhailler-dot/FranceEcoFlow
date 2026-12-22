import { SourceConnector, ConnectorHealth, IngestionResult } from '../types.ts';
import { EconomicFlow } from '../../../../src/types/index.ts';
import { resolveProductFromNC8 } from '../../../normalization/products.ts';
import {
  JsonStatDataset,
  computeJsonStatStrides,
  getJsonStatIndexMap,
  getJsonStatValue,
  safeFetch,
  sha256Hex,
} from '../httpClient.ts';

const COMEXT_BASE_URL =
  'https://ec.europa.eu/eurostat/api/comext/dissemination/statistics/1.0/data/ds-045409';
const AGGREGATE_PARTNERS = new Set([
  'WORLD',
  'EXT_EU',
  'INT_EU',
  'EXT_EU27_2020',
  'INT_EU27_2020',
  'EU27_2020',
  'EXT_EA',
  'INT_EA',
  'EXT_EA20',
  'INT_EA20',
  'EXT_EA21',
  'INT_EA21',
  'QU',
  'QV',
  'QR',
  'QS',
  'QX',
  'QZ',
]);

export interface DgddiFetchOptions {
  reporter?: string;
  productCodes?: string[];
  flow?: '1' | '2';
  years?: number[];
  freq?: 'A' | 'M';
}

export interface DgddiRawBatch {
  datasets: Array<{
    year: number;
    productCode: string;
    flow: '1' | '2';
    url: string;
    sha256: string;
    byteSize: number;
    payload: JsonStatDataset;
  }>;
}

export class DgddiConnector implements SourceConnector<EconomicFlow> {
  readonly id = 'dgddi';
  readonly liveExtractionImplemented = true;
  readonly name = 'Direction Générale des Douanes et Droits Indirects (via Eurostat Comext)';
  readonly provider = 'Douanes Françaises (DGDDI) / Eurostat Comext ds-045409';
  readonly type = 'api';
  readonly description =
    'Statistiques officielles françaises par code NC8 (valeur en EUR et masse en tonnes) issues des déclarations DGDDI publiées dans Eurostat Comext (ds-045409).';
  readonly officialUrl = 'https://data.economie.gouv.fr/explore/dataset/statistiques-nationales-du-commerce-exterieur';

  private readonly license =
    'Licence Ouverte v2.0 (Etalab) / Commission Decision 2011/833/EU (Eurostat reuse notice)';

  async fetchRaw(options: DgddiFetchOptions = {}): Promise<DgddiRawBatch> {
    const reporter = (options.reporter ?? 'FR').toUpperCase();
    const productCodes = options.productCodes ?? ['27090090', '27090010'];
    const flow = options.flow ?? '1';
    const freq = options.freq ?? 'A';
    const currentYear = new Date().getUTCFullYear();
    const years = options.years ?? [currentYear - 2, currentYear - 1];

    if (!/^[A-Z]{2}$/.test(reporter)) {
      throw new Error(`Invalid reporter country code '${reporter}'.`);
    }

    const datasets: DgddiRawBatch['datasets'] = [];
    for (const year of years) {
      if (!Number.isInteger(year) || year < 1988 || year > currentYear) {
        throw new Error(`Invalid year '${year}' for DGDDI/Comext extraction.`);
      }
      for (const productCode of productCodes) {
        if (!/^\d{2,8}$/.test(productCode)) {
          throw new Error(`Invalid CN8/HS code '${productCode}'.`);
        }

        const url = new URL(COMEXT_BASE_URL);
        url.searchParams.set('format', 'JSON');
        url.searchParams.set('lang', 'fr');
        url.searchParams.set('freq', freq);
        url.searchParams.set('reporter', reporter);
        url.searchParams.set('product', productCode);
        url.searchParams.set('flow', flow);
        url.searchParams.append('indicators', 'VALUE_IN_EUROS');
        url.searchParams.append('indicators', 'QUANTITY_IN_100KG');
        url.searchParams.set('time', String(year));

        const response = await safeFetch(url.toString(), {
          timeoutMs: 20_000,
          minIntervalMs: 300,
          maxBytes: 25 * 1024 * 1024,
        });

        const payload = JSON.parse(response.body.toString('utf-8')) as JsonStatDataset;
        datasets.push({
          year,
          productCode,
          flow,
          url: response.url,
          sha256: response.sha256,
          byteSize: response.body.byteLength,
          payload,
        });
      }
    }

    return { datasets };
  }

  async parse(raw: DgddiRawBatch): Promise<EconomicFlow[]> {
    const flows: EconomicFlow[] = [];

    for (const entry of raw.datasets) {
      const ds = entry.payload;
      if (!ds?.dimension?.partner || !ds.dimension.time || !ds.id || !ds.size) {
        continue;
      }

      const strides = computeJsonStatStrides(ds.size);
      const indexMaps: Record<string, Record<string, number>> = {};
      for (const dim of ds.id) {
        indexMaps[dim] = getJsonStatIndexMap(ds.dimension[dim].category.index);
      }

      const partners = Object.keys(indexMaps.partner || {});
      const times = Object.keys(indexMaps.time || {});
      const reporter = ds.dimension.reporter
        ? Object.keys(indexMaps.reporter || {})[0] || 'FR'
        : 'FR';
      const productLabels = ds.dimension.product?.category?.label || {};

      const resolution = resolveProductFromNC8(entry.productCode);
      if (!resolution.productId) {
        continue;
      }

      for (const timeCode of times) {
        const yearMatch = /^(\d{4})(?:-(\d{2}))?$/.exec(timeCode);
        if (!yearMatch) continue;
        const periodYear = Number(yearMatch[1]);
        const periodMonth = yearMatch[2] ? Number(yearMatch[2]) : undefined;

        for (const partner of partners) {
          if (AGGREGATE_PARTNERS.has(partner) || !/^[A-Z]{2}$/.test(partner)) {
            continue;
          }

          const coords: Record<string, string> = {
            freq: Object.keys(indexMaps.freq || {})[0] || 'A',
            reporter,
            partner,
            product: entry.productCode,
            flow: entry.flow,
            time: timeCode,
          };

          const valueEur = getJsonStatValue(ds, strides, indexMaps, {
            ...coords,
            indicators: 'VALUE_IN_EUROS',
          });
          const qty100kg = getJsonStatValue(ds, strides, indexMaps, {
            ...coords,
            indicators: 'QUANTITY_IN_100KG',
          });

          if (valueEur === undefined || qty100kg === undefined || valueEur <= 0 || qty100kg <= 0) {
            continue;
          }

          const quantityTonnes = Math.round((qty100kg / 10) * 1000) / 1000;
          const implicitPriceEurPerTonne = Math.round((valueEur / quantityTonnes) * 100) / 100;
          const flowType = entry.flow === '1' ? 'import' : 'export';
          const monthSuffix = periodMonth ? `_${String(periodMonth).padStart(2, '0')}` : '';

          flows.push({
            id: `dgddi_${reporter}_${partner}_${entry.productCode}_${flowType}_${periodYear}${monthSuffix}`,
            reporterCountryId: reporter,
            partnerCountryId: partner,
            productId: resolution.productId,
            periodYear,
            periodMonth,
            flowType,
            valueEur: Math.round(valueEur * 100) / 100,
            quantityTonnes,
            implicitPriceEurPerTonne,
            confidence: 'DOCUMENTED',
            sourceId: this.id,
            datasetId: 'eurostat_comext_ds045409_dgddi',
            rawNcCode: entry.productCode,
            rawNcDescription: productLabels[entry.productCode] || resolution.nc8DescriptionFr,
          });
        }
      }
    }

    return flows;
  }

  async normalize(records: EconomicFlow[]): Promise<EconomicFlow[]> {
    return records.sort((a, b) => b.periodYear - a.periodYear || b.valueEur - a.valueEur);
  }

  async validate(records: EconomicFlow[]): Promise<{ valid: boolean; errors: string[] }> {
    const errors: string[] = [];
    for (const r of records) {
      if (r.valueEur <= 0) errors.push(`Record ${r.id} has invalid non-positive value.`);
      if (r.quantityTonnes <= 0) errors.push(`Record ${r.id} has invalid non-positive mass.`);
      if (!Number.isFinite(r.implicitPriceEurPerTonne)) {
        errors.push(`Record ${r.id} has invalid implicit price.`);
      }
      if (!r.rawNcCode) errors.push(`Record ${r.id} is missing preserved raw NC8 code.`);
    }
    return { valid: errors.length === 0, errors };
  }

  async healthCheck(): Promise<ConnectorHealth> {
    const checkedAt = new Date().toISOString();
    try {
      const url = `${COMEXT_BASE_URL}?format=JSON&lang=fr&freq=A&reporter=FR&product=27090090&flow=1&indicators=VALUE_IN_EUROS&time=${new Date().getUTCFullYear() - 2}`;
      const res = await safeFetch(url, { timeoutMs: 8_000, maxRetries: 1, minIntervalMs: 0 });
      const data = JSON.parse(res.body.toString('utf-8')) as JsonStatDataset;
      return {
        reachable: true,
        latencyMs: res.latencyMs,
        message: `DGDDI/Comext ds-045409 accessible (mis à jour ${data.updated || 'n/a'}).`,
        lastCheckedAt: checkedAt,
        status: 'SUCCESS',
      };
    } catch (err) {
      return {
        reachable: false,
        latencyMs: 0,
        message: err instanceof Error ? err.message : 'DGDDI/Comext health check failed.',
        lastCheckedAt: checkedAt,
        status: 'FAILED',
      };
    }
  }

  async run(options?: DgddiFetchOptions): Promise<IngestionResult<EconomicFlow>> {
    const start = Date.now();
    const raw = await this.fetchRaw(options);
    const parsed = await this.parse(raw);
    const normalized = await this.normalize(parsed);
    const validation = await this.validate(normalized);

    const totalBytes = raw.datasets.reduce((sum, d) => sum + d.byteSize, 0);
    const latestUpdate = raw.datasets.map((d) => d.payload.updated).filter(Boolean).sort().pop();
    const combinedSha = sha256Hex(raw.datasets.map((d) => d.sha256).join(':'));

    return {
      sourceId: this.id,
      datasetId: 'eurostat_comext_ds045409_dgddi',
      status: normalized.length === 0 ? 'FAILED' : validation.valid ? 'SUCCESS' : 'PARTIAL',
      recordsCount: normalized.length,
      durationMs: Date.now() - start,
      records: normalized,
      warnings: validation.errors,
      sourceUrl: raw.datasets[0]?.url || COMEXT_BASE_URL,
      license: this.license,
      sourceVersion: latestUpdate,
      rawSha256: combinedSha,
      rawByteSize: totalBytes,
      rawFormat: 'json-stat-2.0',
    };
  }
}
