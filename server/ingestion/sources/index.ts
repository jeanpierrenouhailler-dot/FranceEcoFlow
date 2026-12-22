import { SourceConnector, ConnectorHealth, IngestionResult } from './types.ts';
import { DgddiConnector } from './dgddi/DgddiConnector.ts';
import { InseeConnector } from './insee/InseeConnector.ts';
import { EurostatConnector } from './eurostat/EurostatConnector.ts';
import { ComtradeConnector } from './comtrade/ComtradeConnector.ts';
import { JodiConnector } from './jodi/JodiConnector.ts';
import { EiaConnector } from './eia/EiaConnector.ts';
import { SdesConnector } from './sdes/SdesConnector.ts';
import { OverpassConnector } from './overpass/OverpassConnector.ts';
import { IgnConnector } from './ign/IgnConnector.ts';
import { dbRepository } from '../../db/repository.ts';
import { getDatabaseStatus } from '../../db/connection.ts';

export class SourceRegistry {
  private connectors: Map<string, SourceConnector> = new Map();

  constructor(options?: { registerDefaults?: boolean }) {
    if (options?.registerDefaults === false) return;
    this.register(new DgddiConnector());
    this.register(new InseeConnector());
    this.register(new EurostatConnector());
    this.register(new ComtradeConnector());
    this.register(new JodiConnector());
    this.register(new EiaConnector());
    this.register(new SdesConnector());
    this.register(new OverpassConnector());
    this.register(new IgnConnector());
  }

  register(connector: SourceConnector): void {
    this.connectors.set(connector.id, connector);
  }

  getConnector(id: string): SourceConnector | undefined {
    return this.connectors.get(id);
  }

  getAllConnectors(): SourceConnector[] {
    return Array.from(this.connectors.values());
  }

  async checkAllConnectorsHealth(): Promise<{ [sourceId: string]: ConnectorHealth }> {
    const results: { [sourceId: string]: ConnectorHealth } = {};
    for (const [id, connector] of this.connectors.entries()) {
      if (connector.liveExtractionImplemented !== true) {
        results[id] = {
          reachable: false,
          latencyMs: 0,
          message: 'Aucune extraction réelle implémentée; la source n’a pas été interrogée.',
          lastCheckedAt: new Date().toISOString(),
          status: 'NOT_AVAILABLE',
        };
        continue;
      }
      try {
        results[id] = await connector.healthCheck();
      } catch (err) {
        const errorName = err instanceof Error ? err.name : 'UnknownError';
        console.error(`[Ingestion] Health check failed for ${id} (${errorName}).`);
        results[id] = {
          reachable: false,
          latencyMs: 0,
          message: 'Source health check failed.',
          lastCheckedAt: new Date().toISOString(),
          status: 'FAILED',
        };
      }
    }
    return results;
  }

  async runAllIngestions(): Promise<{
    results: { [sourceId: string]: IngestionResult<any> };
    totalRecords: number;
    totalDurationMs: number;
  }> {
    const start = Date.now();
    const results: { [sourceId: string]: IngestionResult<any> } = {};
    let totalRecords = 0;
    const dbConnected = getDatabaseStatus().connected;

    for (const [id, connector] of this.connectors.entries()) {
      if (connector.liveExtractionImplemented !== true) {
        results[id] = {
          sourceId: id,
          status: 'NOT_AVAILABLE',
          recordsCount: 0,
          durationMs: 0,
          records: [],
          warnings: ['Live extraction is not implemented; synthetic connector data is disabled.'],
        };
        continue;
      }
      try {
        const res = await connector.run();

        if (res.status === 'NOT_CONFIGURED') {
          results[id] = { ...res, recordsCount: 0, records: [] };
          continue;
        }

        const warnings = [...res.warnings];

        // Persist extracted records only when PostgreSQL/PostGIS is connected
        if (dbConnected && res.records.length > 0) {
          if (id === 'insee') {
            await dbRepository.saveInseeIndicators(res.records);
          } else if (id === 'jodi' || id === 'sdes' || id === 'eia') {
            await dbRepository.saveEnergyObservations(res.records);
          } else if ((id === 'dgddi' || id === 'eurostat') && res.rawSha256) {
            await dbRepository.saveTradeFlowsWithProvenance(res.records, {
              sourceId: id,
              datasetId: res.datasetId || `${id}_live`,
              sourceUrl: res.sourceUrl,
              license: res.license,
              sourceVersion: res.sourceVersion,
              sha256: res.rawSha256,
              byteSize: res.rawByteSize ?? 0,
              format: res.rawFormat || 'json',
            });
          } else if (id === 'osm') {
            await dbRepository.saveInfrastructures(res.records);
          }
        } else if (!dbConnected && res.records.length > 0) {
          warnings.push('PostgreSQL/PostGIS non connecté : résultats non persistés en base.');
        }

        const status =
          res.recordsCount === 0
            ? 'FAILED'
            : (res.status ?? (warnings.length > 0 ? 'PARTIAL' : 'SUCCESS'));
        results[id] = { ...res, status, warnings };
        totalRecords += res.recordsCount;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown ingestion error.';
        results[id] = {
          sourceId: id,
          status: 'FAILED',
          recordsCount: 0,
          durationMs: 0,
          records: [],
          warnings: [`Ingestion execution failed: ${message}`],
        };
      }
    }

    return {
      results,
      totalRecords,
      totalDurationMs: Date.now() - start,
    };
  }
}

export const sourceRegistry = new SourceRegistry();
