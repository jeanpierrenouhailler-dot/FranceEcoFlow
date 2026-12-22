import { SourceConnector, ConnectorHealth, IngestionResult } from '../types.ts';
import { Infrastructure } from '../../../../src/types/index.ts';
import { safeFetch } from '../httpClient.ts';

const OVERPASS_INTERPRETER_URL = 'https://overpass-api.de/api/interpreter';

export interface OverpassElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
}

export interface OverpassRawPayload {
  elements: OverpassElement[];
  url: string;
  sha256: string;
  byteSize: number;
}

function classifyOsmType(tags: Record<string, string>): Infrastructure['type'] {
  if (tags.industrial === 'refinery') return 'refinery';
  if (tags.man_made === 'pipeline') return 'pipeline';
  if (tags.harbour === 'oil_terminal' || tags.seamark_type === 'harbour') return 'terminal';
  if (tags.man_made === 'storage_tank') return 'depot';
  return 'terminal';
}

export class OverpassConnector implements SourceConnector<Infrastructure> {
  readonly id = 'osm';
  readonly liveExtractionImplemented = true;
  readonly name = 'OpenStreetMap & Overpass API';
  readonly provider = 'OpenStreetMap Foundation & Contributors';
  readonly type = 'overpass';
  readonly description =
    'Extraction Overpass API ciblée sur la France métropolitaine (terminaux pétroliers, raffineries, oléoducs, licence ODbL).';
  readonly officialUrl = 'https://overpass-api.de';

  // Geographic Bounding Box for Metropolitan France
  private readonly BBOX = '41.0,-5.5,51.5,9.5';

  buildOverpassQuery(): string {
    return `
[out:json][timeout:25];
(
  node["harbour"="oil_terminal"](${this.BBOX});
  way["industrial"="refinery"](${this.BBOX});
  relation["industrial"="refinery"](${this.BBOX});
  way["man_made"="pipeline"]["substance"~"oil|petroleum"](${this.BBOX});
);
out center tags;
`.trim();
  }

  async fetchRaw(): Promise<OverpassRawPayload> {
    const query = this.buildOverpassQuery();
    const res = await safeFetch(OVERPASS_INTERPRETER_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Accept: 'application/json',
      },
      body: new URLSearchParams({ data: query }).toString(),
      timeoutMs: 30_000,
      minIntervalMs: 2_000,
      maxBytes: 25 * 1024 * 1024,
    });

    const data = JSON.parse(res.body.toString('utf-8')) as { elements?: OverpassElement[] };
    return {
      elements: Array.isArray(data.elements) ? data.elements : [],
      url: res.url,
      sha256: res.sha256,
      byteSize: res.body.byteLength,
    };
  }

  async parse(raw: OverpassRawPayload): Promise<Infrastructure[]> {
    const infrastructures: Infrastructure[] = [];

    for (const el of raw.elements) {
      const lat = el.lat ?? el.center?.lat;
      const lon = el.lon ?? el.center?.lon;
      if (lat === undefined || lon === undefined || !Number.isFinite(lat) || !Number.isFinite(lon)) {
        continue;
      }

      const tags = el.tags || {};
      const type = classifyOsmType(tags);
      const name = tags.name || tags.operator || `OSM ${el.type}/${el.id}`;

      infrastructures.push({
        id: `osm_${el.type}_${el.id}`,
        name,
        type,
        countryId: 'FR',
        operator: tags.operator || 'Inconnu',
        coordinates: [Math.round(lon * 100000) / 100000, Math.round(lat * 100000) / 100000],
        currentStatus: 'active',
        osmId: `${el.type}/${el.id}`,
        confidence: 'DOCUMENTED',
        sourceId: 'osm',
        descriptionFr: tags.description || `Infrastructure énergétique extraite d’OpenStreetMap (${el.type}/${el.id}).`,
      });
    }

    return infrastructures;
  }

  async normalize(records: Infrastructure[]): Promise<Infrastructure[]> {
    return records.sort((a, b) => a.name.localeCompare(b.name));
  }

  async validate(records: Infrastructure[]): Promise<{ valid: boolean; errors: string[] }> {
    const errors: string[] = [];
    for (const r of records) {
      if (!r.coordinates || r.coordinates.length !== 2) {
        errors.push(`Infrastructure ${r.id} missing valid [lon, lat] coordinates.`);
      } else {
        const [lon, lat] = r.coordinates;
        if (lat < 41 || lat > 52 || lon < -6 || lon > 10) {
          errors.push(`Infrastructure ${r.id} outside Metropolitan France bounding box.`);
        }
      }
    }
    return { valid: errors.length === 0, errors };
  }

  async healthCheck(): Promise<ConnectorHealth> {
    const checkedAt = new Date().toISOString();
    try {
      const res = await safeFetch(OVERPASS_INTERPRETER_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Accept: 'application/json',
        },
        body: new URLSearchParams({ data: '[out:json][timeout:5];out count;' }).toString(),
        timeoutMs: 8_000,
        maxRetries: 1,
        minIntervalMs: 0,
      });
      return {
        reachable: true,
        latencyMs: res.latencyMs,
        message: 'Overpass API accessible.',
        lastCheckedAt: checkedAt,
        status: 'SUCCESS',
      };
    } catch (err) {
      return {
        reachable: false,
        latencyMs: 0,
        message: err instanceof Error ? err.message : 'Overpass API health check failed.',
        lastCheckedAt: checkedAt,
        status: 'FAILED',
      };
    }
  }

  async run(): Promise<IngestionResult<Infrastructure>> {
    const start = Date.now();
    const raw = await this.fetchRaw();
    const parsed = await this.parse(raw);
    const normalized = await this.normalize(parsed);
    const validation = await this.validate(normalized);

    return {
      sourceId: this.id,
      datasetId: 'osm_maritime_energy',
      status: normalized.length === 0 ? 'FAILED' : validation.valid ? 'SUCCESS' : 'PARTIAL',
      recordsCount: normalized.length,
      durationMs: Date.now() - start,
      records: normalized,
      warnings: validation.errors,
      sourceUrl: raw.url,
      license: 'ODbL 1.0 (OpenStreetMap Contributors)',
      rawSha256: raw.sha256,
      rawByteSize: raw.byteSize,
      rawFormat: 'json',
    };
  }
}
