import { SourceConnector, ConnectorHealth, IngestionResult } from '../types.ts';
import { EconomicIndicator } from '../../../db/repository.ts';
import { safeFetch } from '../httpClient.ts';

const INSEE_BDM_BASE_URL = 'https://api.insee.fr/series/BDM/V1/data/SERIES_BDM';

export interface InseeSeriesConfig {
  idbank: string;
  indicatorCode: string;
  labelFr: string;
  unit: string;
}

const DEFAULT_SERIES: InseeSeriesConfig[] = [
  {
    idbank: '010537940',
    indicatorCode: 'INSEE_IPC_ENERGIE',
    labelFr: 'Série macroéconomique INSEE BDM (idbank 010537940)',
    unit: 'indice',
  },
];

export interface InseeRawPayload {
  xml: string;
  series: InseeSeriesConfig[];
  url: string;
  sha256: string;
  byteSize: number;
}

function getXmlAttr(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  return match?.[1];
}

export class InseeConnector implements SourceConnector<EconomicIndicator> {
  readonly id = 'insee';
  readonly liveExtractionImplemented = true;
  readonly name = 'Institut National de la Statistique et des Études Économiques (INSEE)';
  readonly provider = 'INSEE (API BDM SDMX 2.1)';
  readonly type = 'sdmx';
  readonly description =
    'Séries chronologiques macroéconomiques et énergétiques officielles via l’API SDMX 2.1 INSEE BDM.';
  readonly officialUrl = 'https://api.insee.fr/series/BDM/V1';

  async fetchRaw(options?: {
    series?: InseeSeriesConfig[];
    lastNObservations?: number;
  }): Promise<InseeRawPayload> {
    const series = options?.series ?? DEFAULT_SERIES;
    const lastN = Math.min(Math.max(options?.lastNObservations ?? 24, 1), 200);
    const idbanks = series.map((s) => s.idbank);

    for (const id of idbanks) {
      if (!/^\d{6,12}$/.test(id)) {
        throw new Error(`Invalid INSEE idbank '${id}'.`);
      }
    }

    const url = new URL(`${INSEE_BDM_BASE_URL}/${idbanks.join('+')}`);
    url.searchParams.set('lastNObservations', String(lastN));

    const res = await safeFetch(url.toString(), {
      headers: { Accept: 'application/xml' },
      timeoutMs: 15_000,
      minIntervalMs: 500,
      maxBytes: 10 * 1024 * 1024,
    });

    return {
      xml: res.body.toString('utf-8'),
      series,
      url: res.url,
      sha256: res.sha256,
      byteSize: res.body.byteLength,
    };
  }

  async parse(raw: InseeRawPayload): Promise<EconomicIndicator[]> {
    const indicators: EconomicIndicator[] = [];
    const now = new Date().toISOString();
    const configByIdbank = new Map(raw.series.map((s) => [s.idbank, s]));

    const seriesRegex = /<Series\b([^>]*)>([\s\S]*?)<\/Series>/g;
    let seriesMatch: RegExpExecArray | null;

    while ((seriesMatch = seriesRegex.exec(raw.xml)) !== null) {
      const seriesAttrs = seriesMatch[1];
      const seriesBody = seriesMatch[2];
      const idbank = getXmlAttr(seriesAttrs, 'IDBANK') || '';
      const cfg = configByIdbank.get(idbank);
      const titleFr = getXmlAttr(seriesAttrs, 'TITLE_FR') || cfg?.labelFr || `INSEE ${idbank}`;
      const indicatorCode = cfg?.indicatorCode || `INSEE_${idbank}`;
      const unit = cfg?.unit || getXmlAttr(seriesAttrs, 'UNIT_MEASURE') || 'unit';

      const obsRegex = /<Obs\b([^>]*)\/>/g;
      let obsMatch: RegExpExecArray | null;
      while ((obsMatch = obsRegex.exec(seriesBody)) !== null) {
        const obsAttrs = obsMatch[1];
        const period = getXmlAttr(obsAttrs, 'TIME_PERIOD') || '';
        const rawValue = getXmlAttr(obsAttrs, 'OBS_VALUE');
        const value = rawValue !== undefined ? Number(rawValue) : NaN;
        if (!period || !Number.isFinite(value)) continue;

        indicators.push({
          id: `insee_${idbank}_${period}`,
          indicatorCode,
          provider: 'INSEE',
          period,
          value,
          unit,
          labelFr: titleFr,
          seriesId: idbank,
          retrievedAt: now,
        });
      }
    }

    return indicators;
  }

  async normalize(records: EconomicIndicator[]): Promise<EconomicIndicator[]> {
    return records.sort((a, b) => b.period.localeCompare(a.period));
  }

  async validate(records: EconomicIndicator[]): Promise<{ valid: boolean; errors: string[] }> {
    const errors: string[] = [];
    for (const r of records) {
      if (!Number.isFinite(r.value)) errors.push(`Indicator ${r.id} has invalid value.`);
      if (!r.period) errors.push(`Indicator ${r.id} is missing period.`);
    }
    return { valid: errors.length === 0, errors };
  }

  async healthCheck(): Promise<ConnectorHealth> {
    const checkedAt = new Date().toISOString();
    try {
      const res = await safeFetch(`${INSEE_BDM_BASE_URL}/010537940?lastNObservations=1`, {
        headers: { Accept: 'application/xml' },
        timeoutMs: 8_000,
        maxRetries: 1,
        minIntervalMs: 0,
      });
      return {
        reachable: true,
        latencyMs: res.latencyMs,
        message: 'API INSEE BDM SDMX 2.1 accessible.',
        lastCheckedAt: checkedAt,
        status: 'SUCCESS',
      };
    } catch (err) {
      return {
        reachable: false,
        latencyMs: 0,
        message: err instanceof Error ? err.message : 'INSEE BDM health check failed.',
        lastCheckedAt: checkedAt,
        status: 'FAILED',
      };
    }
  }

  async run(): Promise<IngestionResult<EconomicIndicator>> {
    const start = Date.now();
    const raw = await this.fetchRaw();
    const parsed = await this.parse(raw);
    const normalized = await this.normalize(parsed);
    const validation = await this.validate(normalized);

    return {
      sourceId: this.id,
      datasetId: 'insee_bdm_sdmx',
      status: normalized.length === 0 ? 'FAILED' : validation.valid ? 'SUCCESS' : 'PARTIAL',
      recordsCount: normalized.length,
      durationMs: Date.now() - start,
      records: normalized,
      warnings: validation.errors,
      sourceUrl: raw.url,
      license: 'Licence Ouverte v2.0 (Etalab)',
      rawSha256: raw.sha256,
      rawByteSize: raw.byteSize,
      rawFormat: 'sdmx-ml-2.1',
    };
  }
}
