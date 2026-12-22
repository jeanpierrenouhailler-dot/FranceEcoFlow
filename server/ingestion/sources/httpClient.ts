import crypto from 'crypto';
import zlib from 'zlib';

export const ALLOWED_SOURCE_HOSTS = new Set<string>([
  'ec.europa.eu',
  'data.economie.gouv.fr',
  'data.statistiques.developpement-durable.gouv.fr',
  'api.insee.fr',
  'comtradeapi.un.org',
  'www.jodidata.org',
  'api.eia.gov',
  'overpass-api.de',
  'data.geopf.fr',
]);

export interface SafeFetchOptions {
  method?: 'GET' | 'POST' | 'HEAD';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxRetries?: number;
  maxBytes?: number;
  minIntervalMs?: number;
  allowedHosts?: ReadonlySet<string>;
}

export interface SafeFetchResponse {
  status: number;
  headers: Headers;
  body: Buffer;
  sha256: string;
  url: string;
  latencyMs: number;
}

const lastRequestByHost = new Map<string, number>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isBlockedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.local') || lower.endsWith('.internal')) {
    return true;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(lower) || lower.includes(':')) {
    return true;
  }
  return false;
}

export function assertAllowedSourceUrl(
  rawUrl: string,
  allowedHosts: ReadonlySet<string> = ALLOWED_SOURCE_HOSTS,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid source URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol '${parsed.protocol}'; only https: is allowed.`);
  }
  const host = parsed.hostname.toLowerCase();
  if (isBlockedHost(host) || !allowedHosts.has(host)) {
    throw new Error(`Host '${host}' is not in the configured official source allowlist.`);
  }
  return parsed;
}

async function applyHostRateLimit(host: string, minIntervalMs: number): Promise<void> {
  if (minIntervalMs <= 0) return;
  const now = Date.now();
  const prev = lastRequestByHost.get(host) ?? 0;
  const waitMs = prev + minIntervalMs - now;
  if (waitMs > 0) {
    await sleep(waitMs);
  }
  lastRequestByHost.set(host, Date.now());
}

async function readBodyBounded(response: Response, maxBytes: number): Promise<Buffer> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`Response exceeds maximum allowed size (${maxBytes} bytes).`);
    }
  }

  if (!response.body) {
    return Buffer.alloc(0);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`Response exceeds maximum allowed size (${maxBytes} bytes).`);
    }
    chunks.push(value);
  }

  return Buffer.concat(chunks);
}

export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResponse> {
  const parsedUrl = assertAllowedSourceUrl(rawUrl, options.allowedHosts ?? ALLOWED_SOURCE_HOSTS);
  const method = options.method ?? 'GET';
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxRetries = options.maxRetries ?? 2;
  const maxBytes = options.maxBytes ?? 40 * 1024 * 1024;
  const minIntervalMs = options.minIntervalMs ?? 250;

  const headers: Record<string, string> = {
    'User-Agent': 'FranceEcoFlow/0.1 (official-data-ingestion)',
    ...options.headers,
  };

  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    await applyHostRateLimit(parsedUrl.hostname.toLowerCase(), minIntervalMs);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const start = Date.now();

    try {
      const response = await fetch(parsedUrl.toString(), {
        method,
        headers,
        body: options.body,
        signal: controller.signal,
        redirect: 'error',
      });

      const latencyMs = Date.now() - start;

      if (
        (response.status === 429 ||
          response.status === 502 ||
          response.status === 503 ||
          response.status === 504) &&
        attempt < maxRetries
      ) {
        const retryAfter = Number(response.headers.get('retry-after'));
        const backoffMs =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 10_000)
            : Math.min(500 * 2 ** attempt + Math.floor(Math.random() * 250), 8_000);
        await response.body?.cancel().catch(() => undefined);
        await sleep(backoffMs);
        continue;
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`HTTP ${response.status} from ${parsedUrl.hostname}`);
      }

      const body = method === 'HEAD' ? Buffer.alloc(0) : await readBodyBounded(response, maxBytes);
      const sha256 = crypto.createHash('sha256').update(body).digest('hex');

      return {
        status: response.status,
        headers: response.headers,
        body,
        sha256,
        url: parsedUrl.toString(),
        latencyMs,
      };
    } catch (err) {
      lastError = err instanceof Error ? err : new Error('Network request failed.');
      if (attempt < maxRetries && !/allowlist|protocol|maximum allowed size/i.test(lastError.message)) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      throw lastError;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError ?? new Error(`Failed to fetch ${parsedUrl.hostname}`);
}

export function sha256Hex(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function parseDelimitedCsv(content: string, delimiter: string = ';'): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  const text = content.replace(/^\uFEFF/, '');

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') {
        i++;
      }
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) {
        rows.push(row);
      }
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell.length > 0)) {
      rows.push(row);
    }
  }

  return rows;
}

/**
 * Extracts a single CSV file from a ZIP buffer using Node's built-in zlib
 * with strict entry-size limits and no filesystem writes (prevents zip-slip/zip-bomb).
 */
export function extractFirstCsvFromZip(
  zipBuffer: Buffer,
  maxUncompressedBytes: number = 150 * 1024 * 1024,
): { fileName: string; content: string } {
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP archive: end of central directory not found.');
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  let cursor = cdOffset;

  for (let entry = 0; entry < totalEntries; entry++) {
    if (cursor + 46 > zipBuffer.length || zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Invalid ZIP central directory entry.');
    }

    const compressionMethod = zipBuffer.readUInt16LE(cursor + 10);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
    const fileNameLength = zipBuffer.readUInt16LE(cursor + 28);
    const extraLength = zipBuffer.readUInt16LE(cursor + 30);
    const commentLength = zipBuffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);
    const fileName = zipBuffer.toString('utf8', cursor + 46, cursor + 46 + fileNameLength);

    cursor += 46 + fileNameLength + extraLength + commentLength;

    if (!fileName.toLowerCase().endsWith('.csv')) {
      continue;
    }
    if (uncompressedSize > maxUncompressedBytes) {
      throw new Error(`ZIP CSV entry '${fileName}' exceeds maximum allowed size.`);
    }
    if (localHeaderOffset + 30 > zipBuffer.length || zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error('Invalid ZIP local file header.');
    }

    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuffer.length) {
      throw new Error('Truncated ZIP entry payload.');
    }

    const compressedData = zipBuffer.subarray(dataStart, dataEnd);
    let raw: Buffer;
    if (compressionMethod === 0) {
      raw = compressedData;
    } else if (compressionMethod === 8) {
      raw = zlib.inflateRawSync(compressedData, { maxOutputLength: maxUncompressedBytes });
    } else {
      throw new Error(`Unsupported ZIP compression method: ${compressionMethod}`);
    }

    return {
      fileName: fileName.split('/').pop() || fileName,
      content: raw.toString('utf-8'),
    };
  }

  throw new Error('No CSV file found inside ZIP archive.');
}

/**
 * Streams a CSV entry from a ZIP buffer line-by-line keeping only matching lines
 * (prevents holding multi-hundred-MB CSVs in memory while still capping decompressed bytes).
 */
export async function extractFilteredCsvLinesFromZip(
  zipBuffer: Buffer,
  keepLine: (line: string) => boolean,
  maxUncompressedBytes: number = 400 * 1024 * 1024,
): Promise<{ fileName: string; header: string; lines: string[] }> {
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP archive: end of central directory not found.');
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  let cursor = cdOffset;

  for (let entry = 0; entry < totalEntries; entry++) {
    if (cursor + 46 > zipBuffer.length || zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Invalid ZIP central directory entry.');
    }

    const compressionMethod = zipBuffer.readUInt16LE(cursor + 10);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
    const fileNameLength = zipBuffer.readUInt16LE(cursor + 28);
    const extraLength = zipBuffer.readUInt16LE(cursor + 30);
    const commentLength = zipBuffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);
    const fileName = zipBuffer.toString('utf8', cursor + 46, cursor + 46 + fileNameLength);

    cursor += 46 + fileNameLength + extraLength + commentLength;

    if (!fileName.toLowerCase().endsWith('.csv')) continue;
    if (uncompressedSize > maxUncompressedBytes) {
      throw new Error(`ZIP CSV entry '${fileName}' exceeds maximum allowed size.`);
    }
    if (
      localHeaderOffset + 30 > zipBuffer.length ||
      zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50
    ) {
      throw new Error('Invalid ZIP local file header.');
    }

    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuffer.length) {
      throw new Error('Truncated ZIP entry payload.');
    }

    const compressedData = zipBuffer.subarray(dataStart, dataEnd);
    let header = '';
    const lines: string[] = [];

    const processTextLines = (rawLines: string[]) => {
      for (const line of rawLines) {
        if (!line.trim()) continue;
        if (!header) {
          header = line.replace(/^\uFEFF/, '');
        } else if (keepLine(line)) {
          lines.push(line);
        }
      }
    };

    if (compressionMethod === 0) {
      processTextLines(compressedData.toString('utf-8').split(/\r?\n/));
    } else if (compressionMethod === 8) {
      await new Promise<void>((resolve, reject) => {
        const inflater = zlib.createInflateRaw();
        let bytesSeen = 0;
        let remainder = '';

        inflater.on('data', (chunk: Buffer) => {
          bytesSeen += chunk.byteLength;
          if (bytesSeen > maxUncompressedBytes) {
            inflater.destroy(new Error(`ZIP CSV entry '${fileName}' exceeds maximum allowed size.`));
            return;
          }
          const text = remainder + chunk.toString('utf-8');
          const parts = text.split(/\r?\n/);
          remainder = parts.pop() ?? '';
          processTextLines(parts);
        });
        inflater.on('end', () => {
          if (remainder.trim()) processTextLines([remainder]);
          resolve();
        });
        inflater.on('error', reject);
        inflater.end(compressedData);
      });
    } else {
      throw new Error(`Unsupported ZIP compression method: ${compressionMethod}`);
    }

    return {
      fileName: fileName.split('/').pop() || fileName,
      header,
      lines,
    };
  }

  throw new Error('No CSV file found inside ZIP archive.');
}

export interface JsonStatDataset {
  id: string[];
  size: number[];
  updated?: string;
  label?: string;
  dimension: Record<
    string,
    {
      label?: string;
      category: {
        index: Record<string, number> | string[];
        label?: Record<string, string>;
      };
    }
  >;
  value: Record<string, number | null> | Array<number | null>;
}

export function getJsonStatIndexMap(
  categoryIndex: Record<string, number> | string[],
): Record<string, number> {
  if (Array.isArray(categoryIndex)) {
    const map: Record<string, number> = {};
    categoryIndex.forEach((code, idx) => {
      map[code] = idx;
    });
    return map;
  }
  return categoryIndex;
}

export function computeJsonStatStrides(sizes: number[]): number[] {
  const strides = Array.from<number>({ length: sizes.length }).fill(0);
  let stride = 1;
  for (let i = sizes.length - 1; i >= 0; i--) {
    strides[i] = stride;
    stride *= sizes[i];
  }
  return strides;
}

export function getJsonStatValue(
  dataset: JsonStatDataset,
  strides: number[],
  indexMaps: Record<string, Record<string, number>>,
  coords: Record<string, string>,
): number | undefined {
  let flat = 0;
  for (let i = 0; i < dataset.id.length; i++) {
    const dim = dataset.id[i];
    const code = coords[dim];
    const idx = indexMaps[dim]?.[code];
    if (idx === undefined) return undefined;
    flat += idx * strides[i];
  }
  const value = Array.isArray(dataset.value) ? dataset.value[flat] : dataset.value[String(flat)];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
