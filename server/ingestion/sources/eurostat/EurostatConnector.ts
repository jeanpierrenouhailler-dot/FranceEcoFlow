import { SourceConnector, ConnectorHealth, IngestionResult } from '../types.ts';
import { EconomicFlow } from '../../../../src/types/index.ts';
import {
  JsonStatDataset,
  computeJsonStatStrides,
  getJsonStatIndexMap,
  getJsonStatValue,
  safeFetch,
  sha256Hex,
} from '../httpClient.ts';

const EUROSTAT_NRG_TI_OIL_URL =
  'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/nrg_ti_oil';
const EUROSTAT_COMEXT_URL =
  'https://ec.europa.eu/eurostat/api/comext/dissemination/statistics/1.0/data/ds-045409';

const AGGREGATE_CODES = new Set([
  'TOTAL',
  'WORLD',
  'NSP',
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
  'EA20',
  'EA19',
]);

export interface EurostatFetchOptions {
  geo?: string;
  years?: number[];
  siec?: string;
}

export interface EurostatRawPayload {
  oilImports: JsonStatDataset;
  comextValues: JsonStatDataset;
  url: string;
  sha256: string;
  byteSize: number;
}

export class EurostatConnector implements SourceConnector<EconomicFlow> {
  readonly id = 'eurostat';
  readonly liveExtractionImplemented = true;
  readonly name = 'Eurostat (Commission Européenne)';
  readonly provider = 'Eurostat — Directorate-General of the European Commission';
  readonly type = 'sdmx';
  readonly description =
    'API REST JSON-stat 2.0 officielle Eurostat (nrg_ti_oil croisé avec Comext ds-045409 pour la valorisation exacte en EUR).';
  readonly officialUrl = 'https://ec.europa.eu/eurostat';

  private readonly license = 'Commission Decision 2011/833/EU (Eurostat reuse notice)';

  async fetchRaw(options: EurostatFetchOptions = {}): Promise<EurostatRawPayload> {
    const geo = (options.geo ?? 'FR').toUpperCase();
    const siec = options.siec ?? 'O4100_TOT';
    const currentYear = new Date().getUTCFullYear();
    const years = options.years ?? [currentYear - 2];

    if (!/^[A-Z]{2}$/.test(geo)) {
      throw new Error(`Invalid Eurostat geo code '${geo}'.`);
    }

    const oilUrl = new URL(EUROSTAT_NRG_TI_OIL_URL);
    oilUrl.searchParams.set('format', 'JSON');
    oilUrl.searchParams.set('lang', 'EN');
    oilUrl.searchParams.set('geo', geo);
    oilUrl.searchParams.set('siec', siec);
    oilUrl.searchParams.set('unit', 'THS_T');
    for (const year of years) {
      oilUrl.searchParams.append('time', String(year));
    }

    const comextUrl = new URL(EUROSTAT_COMEXT_URL);
    comextUrl.searchParams.set('format', 'JSON');
    comextUrl.searchParams.set('lang', 'EN');
    comextUrl.searchParams.set('freq', 'A');
    comextUrl.searchParams.set('reporter', geo);
    comextUrl.searchParams.set('product', '2709');
    comextUrl.searchParams.set('flow', '1');
    comextUrl.searchParams.append('indicators', 'VALUE_IN_EUROS');
    comextUrl.searchParams.append('indicators', 'QUANTITY_IN_100KG');
    for (const year of years) {
      comextUrl.searchParams.append('time', String(year));
    }

    const [oilRes, comextRes] = await Promise.all([
      safeFetch(oilUrl.toString(), { timeoutMs: 20_000, minIntervalMs: 300 }),
      safeFetch(comextUrl.toString(), { timeoutMs: 20_000, minIntervalMs: 300 }),
    ]);

    return {
      oilImports: JSON.parse(oilRes.body.toString('utf-8')) as JsonStatDataset,
      comextValues: JSON.parse(comextRes.body.toString('utf-8')) as JsonStatDataset,
      url: oilRes.url,
      sha256: sha256Hex(`${oilRes.sha256}:${comextRes.sha256}`),
      byteSize: oilRes.body.byteLength + comextRes.body.byteLength,
    };
  }

  async parse(raw: EurostatRawPayload): Promise<EconomicFlow[]> {
    const oil = raw.oilImports;
    const comext = raw.comextValues;
    if (!oil?.dimension?.partner || !oil?.dimension?.time) {
      return [];
    }

    // Build exact EUR value lookup from Comext HS 2709 by partner + year
    const valueLookup = new Map<string, number>();
    if (comext?.dimension?.partner && comext?.dimension?.time) {
      const cStrides = computeJsonStatStrides(comext.size);
      const cMaps: Record<string, Record<string, number>> = {};
      for (const dim of comext.id) {
        cMaps[dim] = getJsonStatIndexMap(comext.dimension[dim].category.index);
      }
      const reporter = Object.keys(cMaps.reporter || {})[0] || 'FR';
      const product = Object.keys(cMaps.product || {})[0] || '2709';
      for (const year of Object.keys(cMaps.time || {})) {
        for (const partner of Object.keys(cMaps.partner || {})) {
          if (AGGREGATE_CODES.has(partner) || !/^[A-Z]{2}$/.test(partner)) continue;
          const v = getJsonStatValue(comext, cStrides, cMaps, {
            freq: Object.keys(cMaps.freq || {})[0] || 'A',
            reporter,
            partner,
            product,
            flow: Object.keys(cMaps.flow || {})[0] || '1',
            indicators: 'VALUE_IN_EUROS',
            time: year,
          });
          if (v !== undefined && v > 0) {
            valueLookup.set(`${partner}_${year}`, v);
          }
        }
      }
    }

    const strides = computeJsonStatStrides(oil.size);
    const maps: Record<string, Record<string, number>> = {};
    for (const dim of oil.id) {
      maps[dim] = getJsonStatIndexMap(oil.dimension[dim].category.index);
    }

    const geo = Object.keys(maps.geo || {})[0] || 'FR';
    const freq = Object.keys(maps.freq || {})[0] || 'A';
    const siec = Object.keys(maps.siec || {})[0] || 'O4100_TOT';
    const unit = Object.keys(maps.unit || {})[0] || 'THS_T';

    const flows: EconomicFlow[] = [];
    for (const yearStr of Object.keys(maps.time || {})) {
      const year = Number(yearStr);
      if (!Number.isInteger(year)) continue;
      for (const partner of Object.keys(maps.partner || {})) {
        if (AGGREGATE_CODES.has(partner) || !/^[A-Z]{2}$/.test(partner)) continue;
        const thsTonnes = getJsonStatValue(oil, strides, maps, {
          freq,
          siec,
          partner,
          unit,
          geo,
          time: yearStr,
        });
        if (thsTonnes === undefined || thsTonnes <= 0) continue;

        const valueEur = valueLookup.get(`${partner}_${yearStr}`);
        // Do not fabricate EUR values when Comext value is absent
        if (valueEur === undefined || valueEur <= 0) continue;

        const quantityTonnes = Math.round(thsTonnes * 1000 * 1000) / 1000;
        const implicitPriceEurPerTonne = Math.round((valueEur / quantityTonnes) * 100) / 100;

        flows.push({
          id: `eurostat_${geo}_${partner}_${year}`,
          reporterCountryId: geo,
          partnerCountryId: partner,
          productId: 'crude_oil',
          periodYear: year,
          flowType: 'import',
          valueEur: Math.round(valueEur * 100) / 100,
          quantityTonnes,
          implicitPriceEurPerTonne,
          confidence: 'DOCUMENTED',
          sourceId: this.id,
          datasetId: 'eurostat_nrg_ti_oil',
          rawNcCode: '2709',
          rawNcDescription: oil.label || 'Oil and petroleum products imports',
        });
      }
    }

    return flows;
  }

  async normalize(records: EconomicFlow[]): Promise<EconomicFlow[]> {
    return records.sort((a, b) => b.quantityTonnes - a.quantityTonnes);
  }

  async validate(records: EconomicFlow[]): Promise<{ valid: boolean; errors: string[] }> {
    const errors: string[] = [];
    for (const r of records) {
      if (r.valueEur <= 0 || r.quantityTonnes <= 0) {
        errors.push(`Eurostat record ${r.id} has invalid non-positive volume or value.`);
      }
    }
    return { valid: errors.length === 0, errors };
  }

  async healthCheck(): Promise<ConnectorHealth> {
    const checkedAt = new Date().toISOString();
    try {
      const year = new Date().getUTCFullYear() - 2;
      const res = await safeFetch(
        `${EUROSTAT_NRG_TI_OIL_URL}?format=JSON&lang=EN&geo=FR&siec=O4100_TOT&unit=THS_T&time=${year}`,
        { timeoutMs: 8_000, maxRetries: 1, minIntervalMs: 0 },
      );
      const data = JSON.parse(res.body.toString('utf-8')) as JsonStatDataset;
      return {
        reachable: true,
        latencyMs: res.latencyMs,
        message: `Eurostat nrg_ti_oil accessible (mis à jour ${data.updated || 'n/a'}).`,
        lastCheckedAt: checkedAt,
        status: 'SUCCESS',
      };
    } catch (err) {
      return {
        reachable: false,
        latencyMs: 0,
        message: err instanceof Error ? err.message : 'Eurostat health check failed.',
        lastCheckedAt: checkedAt,
        status: 'FAILED',
      };
    }
  }

  async run(options?: EurostatFetchOptions): Promise<IngestionResult<EconomicFlow>> {
    const start = Date.now();
    const raw = await this.fetchRaw(options);
    const parsed = await this.parse(raw);
    const normalized = await this.normalize(parsed);
    const validation = await this.validate(normalized);

    return {
      sourceId: this.id,
      datasetId: 'eurostat_nrg_ti_oil',
      status: normalized.length === 0 ? 'FAILED' : validation.valid ? 'SUCCESS' : 'PARTIAL',
      recordsCount: normalized.length,
      durationMs: Date.now() - start,
      records: normalized,
      warnings: validation.errors,
      sourceUrl: raw.url,
      license: this.license,
      sourceVersion: raw.oilImports.updated,
      rawSha256: raw.sha256,
      rawByteSize: raw.byteSize,
      rawFormat: 'json-stat-2.0',
    };
  }
}
