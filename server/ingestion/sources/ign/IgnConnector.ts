import { SourceConnector, ConnectorHealth, IngestionResult } from '../types.ts';
import { safeFetch } from '../httpClient.ts';

const IGN_WMTS_BASE = 'https://data.geopf.fr/wmts';
const IGN_CAPABILITIES_URL = `${IGN_WMTS_BASE}?SERVICE=WMTS&VERSION=1.0.0&REQUEST=GetCapabilities`;

export interface CartoLayer {
  id: string;
  name: string;
  provider: 'IGN';
  type: 'WMS' | 'WMTS' | 'VectorTile' | 'GeoJSON';
  serviceUrl: string;
  layerName: string;
  format: string;
  attribution: string;
  bbox: [number, number, number, number]; // [minLng, minLat, maxLng, maxLat]
  descriptionFr: string;
}

export interface IgnRawPayload {
  xml: string;
  url: string;
  sha256: string;
  byteSize: number;
}

function extractXmlTag(block: string, tagName: string): string | undefined {
  const regex = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${tagName}[^>]*>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${tagName}>`);
  const match = regex.exec(block);
  return match?.[1]?.trim();
}

function parseBbox(layerBlock: string): [number, number, number, number] {
  const lower = extractXmlTag(layerBlock, 'LowerCorner');
  const upper = extractXmlTag(layerBlock, 'UpperCorner');
  if (lower && upper) {
    const [minLng, minLat] = lower.split(/\s+/).map(Number);
    const [maxLng, maxLat] = upper.split(/\s+/).map(Number);
    if ([minLng, minLat, maxLng, maxLat].every((n) => Number.isFinite(n))) {
      return [minLng, minLat, maxLng, maxLat];
    }
  }
  return [-5.5, 41.0, 9.8, 51.2];
}

export class IgnConnector implements SourceConnector<CartoLayer> {
  readonly id = 'ign';
  readonly liveExtractionImplemented = true;
  readonly name = 'Institut National de l’Information Géographique et Forestière (IGN)';
  readonly provider = 'IGN Géoplateforme (data.geopf.fr)';
  readonly type = 'wmts';
  readonly description =
    'Lecture en direct du GetCapabilities WMTS 1.0.0 de la Géoplateforme IGN (data.geopf.fr).';
  readonly officialUrl = IGN_WMTS_BASE;

  async fetchRaw(): Promise<IgnRawPayload> {
    const res = await safeFetch(IGN_CAPABILITIES_URL, {
      headers: { Accept: 'application/xml,text/xml' },
      timeoutMs: 15_000,
      minIntervalMs: 500,
      maxBytes: 25 * 1024 * 1024,
    });

    return {
      xml: res.body.toString('utf-8'),
      url: res.url,
      sha256: res.sha256,
      byteSize: res.body.byteLength,
    };
  }

  async parse(raw: IgnRawPayload): Promise<CartoLayer[]> {
    const layers: CartoLayer[] = [];
    const layerRegex = /<Layer\b[^>]*>([\s\S]*?)<\/Layer>/g;
    let match: RegExpExecArray | null;

    while ((match = layerRegex.exec(raw.xml)) !== null) {
      const block = match[1];
      const identifier = extractXmlTag(block, 'Identifier');
      if (!identifier) continue;

      const title = extractXmlTag(block, 'Title') || identifier;
      const abstract = extractXmlTag(block, 'Abstract') || '';
      const format = extractXmlTag(block, 'Format') || 'image/png';
      const bbox = parseBbox(block);

      layers.push({
        id: `ign_wmts_${identifier}`.slice(0, 120),
        name: title,
        provider: 'IGN',
        type: 'WMTS',
        serviceUrl: IGN_WMTS_BASE,
        layerName: identifier,
        format,
        attribution: '© IGN Géoplateforme (Licence Ouverte v2.0)',
        bbox,
        descriptionFr: abstract || title,
      });
    }

    return layers;
  }

  async normalize(records: CartoLayer[]): Promise<CartoLayer[]> {
    return records.sort((a, b) => a.layerName.localeCompare(b.layerName));
  }

  async validate(records: CartoLayer[]): Promise<{ valid: boolean; errors: string[] }> {
    const errors: string[] = [];
    for (const r of records) {
      if (!r.serviceUrl) errors.push(`IGN layer ${r.id} missing service URL.`);
      if (!r.layerName) errors.push(`IGN layer ${r.id} missing layer name.`);
    }
    return { valid: errors.length === 0, errors };
  }

  async healthCheck(): Promise<ConnectorHealth> {
    const checkedAt = new Date().toISOString();
    try {
      const res = await safeFetch(IGN_CAPABILITIES_URL, {
        method: 'HEAD',
        timeoutMs: 8_000,
        maxRetries: 1,
        minIntervalMs: 0,
      });
      return {
        reachable: true,
        latencyMs: res.latencyMs,
        message: 'IGN Géoplateforme WMTS accessible.',
        lastCheckedAt: checkedAt,
        status: 'SUCCESS',
      };
    } catch (err) {
      return {
        reachable: false,
        latencyMs: 0,
        message: err instanceof Error ? err.message : 'IGN WMTS health check failed.',
        lastCheckedAt: checkedAt,
        status: 'FAILED',
      };
    }
  }

  async run(): Promise<IngestionResult<CartoLayer>> {
    const start = Date.now();
    const raw = await this.fetchRaw();
    const parsed = await this.parse(raw);
    const normalized = await this.normalize(parsed);
    const validation = await this.validate(normalized);

    return {
      sourceId: this.id,
      datasetId: 'ign_geoplateforme_wmts',
      status: normalized.length === 0 ? 'FAILED' : validation.valid ? 'SUCCESS' : 'PARTIAL',
      recordsCount: normalized.length,
      durationMs: Date.now() - start,
      records: normalized,
      warnings: validation.errors,
      sourceUrl: raw.url,
      license: 'Licence Ouverte v2.0 (Etalab)',
      rawSha256: raw.sha256,
      rawByteSize: raw.byteSize,
      rawFormat: 'wmts-xml',
    };
  }
}
