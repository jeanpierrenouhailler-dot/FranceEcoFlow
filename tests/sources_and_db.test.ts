import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { sourceRegistry, SourceRegistry } from '../server/ingestion/sources/index.ts';
import { dbRepository } from '../server/db/repository.ts';
import { getDatabaseStatus } from '../server/db/connection.ts';
import { SourceConnector } from '../server/ingestion/sources/types.ts';

describe('Production source and database safeguards', () => {
  test('All 9 source connectors are registered and declare live extraction support', () => {
    const connectors = sourceRegistry.getAllConnectors();
    assert.equal(connectors.length, 9);

    const expectedIds = [
      'dgddi',
      'insee',
      'eurostat',
      'comtrade',
      'jodi',
      'eia',
      'sdes',
      'osm',
      'ign',
    ];
    assert.deepEqual(
      connectors.map((connector) => connector.id),
      expectedIds,
    );
    assert.ok(connectors.every((connector) => connector.liveExtractionImplemented === true));
  });

  test('Unimplemented connectors remain quarantined and never expose synthetic data', async () => {
    const registry = new SourceRegistry({ registerDefaults: false });
    const stubConnector: SourceConnector = {
      id: 'stub-source',
      name: 'Stub',
      provider: 'Test',
      type: 'api',
      description: 'Unimplemented test connector',
      officialUrl: 'https://example.invalid',
      fetchRaw: async () => [],
      parse: async () => [],
      normalize: async (records) => records,
      validate: async () => ({ valid: true, errors: [] }),
      healthCheck: async () => ({
        reachable: false,
        latencyMs: 0,
        message: 'Not implemented',
        lastCheckedAt: new Date().toISOString(),
      }),
      run: async () => {
        throw new Error('Should not run');
      },
    };
    registry.register(stubConnector);

    const result = await registry.runAllIngestions();
    assert.equal(result.results['stub-source'].status, 'NOT_AVAILABLE');
    assert.equal(result.results['stub-source'].recordsCount, 0);
    assert.deepEqual(result.results['stub-source'].records, []);
  });

  test('EIA connector fails closed with NOT_CONFIGURED when EIA_API_KEY is missing', async () => {
    const prevKey = process.env.EIA_API_KEY;
    delete process.env.EIA_API_KEY;
    try {
      const eia = sourceRegistry.getConnector('eia')!;
      const health = await eia.healthCheck();
      assert.equal(health.reachable, false);
      assert.equal(health.status, 'NOT_CONFIGURED');

      const run = await eia.run();
      assert.equal(run.status, 'NOT_CONFIGURED');
      assert.equal(run.recordsCount, 0);
      assert.deepEqual(run.records, []);
    } finally {
      if (prevKey !== undefined) process.env.EIA_API_KEY = prevKey;
    }
  });

  test('Database status contains no simulated PostgreSQL or PostGIS versions', () => {
    const status = getDatabaseStatus();
    assert.equal(status.connected, false);
    assert.equal(status.engine, 'Unavailable');
    assert.equal(status.version, 'unavailable');
    assert.equal(status.postgisVersion, undefined);
  });

  test('Database repository propagates unavailable-connection errors', async () => {
    await assert.rejects(
      dbRepository.findTransportRoutes(),
      /DATABASE_URL is not configured|PostgreSQL\/PostGIS is not connected/,
    );
  });

  test('An empty extraction is failed rather than a successful partial ingestion', async () => {
    const registry = new SourceRegistry({ registerDefaults: false });
    const connector: SourceConnector = {
      id: 'empty-fixture',
      liveExtractionImplemented: true,
      name: 'Empty fixture',
      provider: 'Test',
      type: 'file',
      description: 'Test connector',
      officialUrl: 'https://example.invalid',
      fetchRaw: async () => [],
      parse: async () => [],
      normalize: async (records) => records,
      validate: async () => ({ valid: true, errors: [] }),
      healthCheck: async () => ({
        reachable: true,
        latencyMs: 1,
        message: 'Test only',
        lastCheckedAt: new Date().toISOString(),
      }),
      run: async () => ({
        sourceId: 'empty-fixture',
        status: 'PARTIAL',
        recordsCount: 0,
        durationMs: 1,
        records: [],
        warnings: [],
      }),
    };
    registry.register(connector);

    const result = await registry.runAllIngestions();

    assert.equal(result.results['empty-fixture'].status, 'FAILED');
    assert.equal(result.totalRecords, 0);
  });
});
