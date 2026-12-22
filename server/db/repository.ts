import { executeQuery } from './connection.ts';
import { EconomicFlow, Infrastructure, TransportRoute } from '../../src/types/index.ts';
import type { FlowQueryFilter } from '../data/store.ts';

export interface SpatialInfrastructureResult extends Infrastructure {
  distanceKm?: number;
  geometryGeoJson?: any;
}

export interface EconomicIndicator {
  id: string;
  indicatorCode: string;
  provider: 'INSEE';
  period: string;
  value: number;
  unit: string;
  labelFr: string;
  seriesId?: string;
  retrievedAt: string;
}

export interface EnergyObservation {
  id: string;
  countryId: string;
  flowMetric: 'REFINERY_INTAKE' | 'CLOSING_STOCK' | 'CRUDE_PRODUCTION' | 'IMPORTS' | 'EXPORTS';
  productId: string;
  period: string;
  volumeKboed?: number;
  volumeTonnes?: number;
  stockDaysNetImports?: number;
  sourceId: 'jodi' | 'sdes' | 'eia';
  createdAt: string;
}

function mapInfrastructureRow(row: any): SpatialInfrastructureResult {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    countryId: row.country_id,
    operator: row.operator,
    coordinates: [Number(row.longitude), Number(row.latitude)],
    capacityAnnualTonnes:
      row.capacity_annual_tonnes == null ? undefined : Number(row.capacity_annual_tonnes),
    currentStatus: row.current_status,
    osmId: row.osm_id || undefined,
    confidence: row.confidence,
    sourceId: row.source_id,
    descriptionFr: row.description_fr,
    distanceKm: row.distance_km == null ? undefined : Math.round(Number(row.distance_km) * 10) / 10,
    geometryGeoJson: row.geometry_geojson ? JSON.parse(row.geometry_geojson) : undefined,
  };
}

export const dbRepository = {
  async findPublishedTradeFlows(filter: FlowQueryFilter): Promise<EconomicFlow[]> {
    const conditions = [
      "f.validation_status = 'VALIDATED'",
      "rf.validation_status = 'VALIDATED'",
      'f.source_id IS NOT NULL',
      'f.dataset_id IS NOT NULL',
      'rf.source_url IS NOT NULL',
      "btrim(rf.source_url) <> ''",
      'rf.license IS NOT NULL',
      "btrim(rf.license) <> ''",
      'p.source_id = f.source_id',
      'rf.source_id = f.source_id',
      'rf.dataset_id = f.dataset_id',
    ];
    const params: (string | number)[] = [];
    const addCondition = (sql: string, value: string | number) => {
      params.push(value);
      conditions.push(sql.replace('?', `$${params.length}`));
    };

    if (filter.reporterCountryId)
      addCondition('f.reporter_country_id = ?', filter.reporterCountryId);
    if (filter.flowType) addCondition('f.flow_type = ?', filter.flowType);
    if (filter.productId) addCondition('f.product_id = ?', filter.productId);
    if (filter.startYear !== undefined) addCondition('f.period_year >= ?', filter.startYear);
    if (filter.endYear !== undefined) addCondition('f.period_year <= ?', filter.endYear);
    if (filter.partnerCountryId && filter.partnerCountryId !== 'all') {
      addCondition('f.partner_country_id = ?', filter.partnerCountryId);
    }
    if (filter.periodType === 'annual') conditions.push('f.period_month IS NULL');
    if (filter.periodType === 'monthly') conditions.push('f.period_month IS NOT NULL');

    const result = await executeQuery(
      `SELECT DISTINCT f.id, f.reporter_country_id, f.partner_country_id, f.product_id,
              f.period_year, f.period_month, f.flow_type, f.value_eur, f.quantity_tonnes,
              f.implicit_price_eur_per_tonne, f.confidence, f.source_id, f.dataset_id,
              f.raw_nc_code, f.raw_nc_description, f.dau_reference
       FROM trade_flows f
       JOIN data_provenance p ON p.trade_flow_id = f.id
       JOIN raw_files rf ON rf.id = p.raw_file_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY f.period_year, f.period_month, f.partner_country_id, f.id;`,
      params,
    );

    return result.rows.map((row: any) => ({
      id: row.id,
      reporterCountryId: row.reporter_country_id,
      partnerCountryId: row.partner_country_id,
      productId: row.product_id,
      periodYear: row.period_year,
      periodMonth: row.period_month ?? undefined,
      flowType: row.flow_type,
      valueEur: Number(row.value_eur),
      quantityTonnes: Number(row.quantity_tonnes),
      implicitPriceEurPerTonne: Number(row.implicit_price_eur_per_tonne),
      confidence: row.confidence,
      sourceId: row.source_id,
      datasetId: row.dataset_id,
      rawNcCode: row.raw_nc_code ?? undefined,
      rawNcDescription: row.raw_nc_description ?? undefined,
      dauReference: row.dau_reference ?? undefined,
    }));
  },

  async findInfrastructuresWithinRadius(
    centerLng: number,
    centerLat: number,
    radiusKm: number,
  ): Promise<SpatialInfrastructureResult[]> {
    const result = await executeQuery(
      `SELECT id, name, type, country_id, operator, capacity_annual_tonnes, current_status,
              osm_id, confidence, source_id, description_fr, ST_AsGeoJSON(geom) AS geometry_geojson,
              ST_X(ST_PointOnSurface(geom)) AS longitude,
              ST_Y(ST_PointOnSurface(geom)) AS latitude,
              ST_Distance(geom::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography) / 1000.0 AS distance_km
       FROM infrastructures
       WHERE ST_DWithin(geom::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3 * 1000)
       ORDER BY distance_km ASC;`,
      [centerLng, centerLat, radiusKm],
    );

    return result.rows.map(mapInfrastructureRow);
  },

  async findInfrastructures(type?: string): Promise<SpatialInfrastructureResult[]> {
    const result = await executeQuery(
      `SELECT id, name, type, country_id, operator, capacity_annual_tonnes, current_status,
              osm_id, confidence, source_id, description_fr, ST_AsGeoJSON(geom) AS geometry_geojson,
              ST_X(ST_PointOnSurface(geom)) AS longitude,
              ST_Y(ST_PointOnSurface(geom)) AS latitude
       FROM infrastructures${type ? ' WHERE type = $1' : ''}
       ORDER BY name;`,
      type ? [type] : undefined,
    );
    return result.rows.map(mapInfrastructureRow);
  },

  async findInfrastructureById(id: string): Promise<SpatialInfrastructureResult | undefined> {
    const result = await executeQuery(
      `SELECT id, name, type, country_id, operator, capacity_annual_tonnes, current_status,
              osm_id, confidence, source_id, description_fr, ST_AsGeoJSON(geom) AS geometry_geojson,
              ST_X(ST_PointOnSurface(geom)) AS longitude,
              ST_Y(ST_PointOnSurface(geom)) AS latitude
       FROM infrastructures WHERE id = $1;`,
      [id],
    );
    return result.rows[0] ? mapInfrastructureRow(result.rows[0]) : undefined;
  },

  async findTransportRoutes(): Promise<TransportRoute[]> {
    const result = await executeQuery(
      `SELECT id, source_partner_id, destination_reporter_id, product_id, mode,
              ST_AsGeoJSON(geom) AS geom_geojson, distance_km, confidence, evidence, source_id
       FROM transport_routes;`,
    );
    return result.rows.map((row: any) => ({
      id: row.id,
      sourcePartnerId: row.source_partner_id,
      destinationReporterId: row.destination_reporter_id,
      productId: row.product_id,
      mode: row.mode,
      waypoints: row.geom_geojson ? JSON.parse(row.geom_geojson).coordinates : [],
      confidence: row.confidence,
      evidence: row.evidence,
      sourceId: row.source_id,
    }));
  },

  async findInseeIndicators(code?: string): Promise<EconomicIndicator[]> {
    const result = await executeQuery(
      `SELECT id, indicator_code, provider, period, value, unit, label_fr, series_id, retrieved_at
       FROM economic_indicators${code ? ' WHERE indicator_code = $1' : ''}
       ORDER BY period DESC;`,
      code ? [code] : undefined,
    );
    return result.rows.map((row: any) => ({
      id: row.id,
      indicatorCode: row.indicator_code,
      provider: row.provider,
      period: row.period,
      value: Number(row.value),
      unit: row.unit,
      labelFr: row.label_fr,
      seriesId: row.series_id || undefined,
      retrievedAt: new Date(row.retrieved_at).toISOString(),
    }));
  },

  async saveInseeIndicators(indicators: EconomicIndicator[]): Promise<void> {
    for (const indicator of indicators) {
      await executeQuery(
        `INSERT INTO economic_indicators
           (id, indicator_code, provider, period, value, unit, label_fr, series_id, retrieved_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (id) DO UPDATE SET
           value = EXCLUDED.value, unit = EXCLUDED.unit, label_fr = EXCLUDED.label_fr,
           series_id = EXCLUDED.series_id, retrieved_at = EXCLUDED.retrieved_at;`,
        [
          indicator.id,
          indicator.indicatorCode,
          indicator.provider,
          indicator.period,
          indicator.value,
          indicator.unit,
          indicator.labelFr,
          indicator.seriesId ?? null,
          indicator.retrievedAt,
        ],
      );
    }
  },

  async findEnergyObservations(metric?: string): Promise<EnergyObservation[]> {
    const result = await executeQuery(
      `SELECT id, country_id, flow_metric, product_id, period, volume_kboed, volume_tonnes,
              stock_days_net_imports, source_id, created_at
       FROM energy_observations${metric ? ' WHERE flow_metric = $1' : ''}
       ORDER BY period DESC;`,
      metric ? [metric] : undefined,
    );
    return result.rows.map((row: any) => ({
      id: row.id,
      countryId: row.country_id,
      flowMetric: row.flow_metric,
      productId: row.product_id,
      period: row.period,
      volumeKboed: row.volume_kboed === null ? undefined : Number(row.volume_kboed),
      volumeTonnes: row.volume_tonnes === null ? undefined : Number(row.volume_tonnes),
      stockDaysNetImports:
        row.stock_days_net_imports === null ? undefined : Number(row.stock_days_net_imports),
      sourceId: row.source_id,
      createdAt: new Date(row.created_at).toISOString(),
    }));
  },

  async saveEnergyObservations(observations: EnergyObservation[]): Promise<void> {
    for (const observation of observations) {
      await executeQuery(
        `INSERT INTO energy_observations
           (id, country_id, flow_metric, product_id, period, volume_kboed, volume_tonnes,
            stock_days_net_imports, source_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (id) DO UPDATE SET
           volume_kboed = EXCLUDED.volume_kboed, volume_tonnes = EXCLUDED.volume_tonnes,
           stock_days_net_imports = EXCLUDED.stock_days_net_imports, created_at = EXCLUDED.created_at;`,
        [
          observation.id,
          observation.countryId,
          observation.flowMetric,
          observation.productId,
          observation.period,
          observation.volumeKboed ?? null,
          observation.volumeTonnes ?? null,
          observation.stockDaysNetImports ?? null,
          observation.sourceId,
          observation.createdAt,
        ],
      );
    }
  },

  async saveTradeFlowsWithProvenance(
    flows: EconomicFlow[],
    lineage: {
      sourceId: string;
      datasetId: string;
      sourceUrl?: string;
      license?: string;
      sourceVersion?: string;
      sha256: string;
      byteSize: number;
      format: string;
    },
  ): Promise<{ rawFileId: string; savedCount: number }> {
    const runRes = await executeQuery<{ id: string }>(
      `INSERT INTO ingestion_runs (source_id, dataset_id, status, records_received, records_validated)
       VALUES ($1, $2, 'RUNNING', $3, 0)
       RETURNING id;`,
      [lineage.sourceId, lineage.datasetId, flows.length],
    );
    const runId = runRes.rows[0].id;

    const rawFileRes = await executeQuery<{ id: string }>(
      `INSERT INTO raw_files (
         ingestion_run_id, source_id, dataset_id, source_url, file_name, format,
         byte_size, sha256, license, source_version, extracted_at, validation_status, storage_reference
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CURRENT_TIMESTAMP, 'PENDING_VALIDATION', $11)
       ON CONFLICT (sha256) DO UPDATE SET
         extracted_at = EXCLUDED.extracted_at,
         source_version = COALESCE(EXCLUDED.source_version, raw_files.source_version)
       RETURNING id;`,
      [
        runId,
        lineage.sourceId,
        lineage.datasetId,
        lineage.sourceUrl ?? null,
        `${lineage.sourceId}_${lineage.datasetId}.${lineage.format}`,
        lineage.format,
        lineage.byteSize,
        lineage.sha256,
        lineage.license ?? null,
        lineage.sourceVersion ?? null,
        lineage.sourceUrl ?? `connector://${lineage.sourceId}`,
      ],
    );
    const rawFileId = rawFileRes.rows[0].id;

    let savedCount = 0;
    for (const flow of flows) {
      await executeQuery(
        `INSERT INTO trade_flows (
           id, reporter_country_id, partner_country_id, product_id, period_year, period_month,
           flow_type, value_eur, quantity_tonnes, confidence, source_id, dataset_id,
           raw_nc_code, raw_nc_description, validation_status
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'PENDING_VALIDATION')
         ON CONFLICT (id) DO UPDATE SET
           value_eur = EXCLUDED.value_eur,
           quantity_tonnes = EXCLUDED.quantity_tonnes,
           confidence = EXCLUDED.confidence,
           raw_nc_code = EXCLUDED.raw_nc_code,
           raw_nc_description = EXCLUDED.raw_nc_description;`,
        [
          flow.id,
          flow.reporterCountryId,
          flow.partnerCountryId,
          flow.productId,
          flow.periodYear,
          flow.periodMonth ?? null,
          flow.flowType,
          flow.valueEur,
          flow.quantityTonnes,
          flow.confidence,
          flow.sourceId,
          flow.datasetId,
          flow.rawNcCode ?? null,
          flow.rawNcDescription ?? null,
        ],
      );

      await executeQuery(
        `INSERT INTO data_provenance (trade_flow_id, raw_file_id, source_id, source_record_key, retrieved_at)
         VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP);`,
        [flow.id, rawFileId, flow.sourceId, flow.id],
      );
      savedCount++;
    }

    await executeQuery(
      `UPDATE ingestion_runs
       SET status = 'SUCCESS', records_validated = $2, completed_at = CURRENT_TIMESTAMP
       WHERE id = $1;`,
      [runId, savedCount],
    );

    return { rawFileId, savedCount };
  },

  async saveInfrastructures(infrastructures: Infrastructure[]): Promise<void> {
    for (const infra of infrastructures) {
      await executeQuery(
        `INSERT INTO infrastructures (
           id, name, type, country_id, operator, geom, capacity_annual_tonnes,
           current_status, osm_id, confidence, source_id, description_fr
         )
         VALUES ($1, $2, $3, $4, $5, ST_SetSRID(ST_MakePoint($6, $7), 4326), $8, $9, $10, $11, $12, $13)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           operator = EXCLUDED.operator,
           geom = EXCLUDED.geom,
           current_status = EXCLUDED.current_status,
           description_fr = EXCLUDED.description_fr;`,
        [
          infra.id,
          infra.name,
          infra.type,
          infra.countryId,
          infra.operator,
          infra.coordinates[0],
          infra.coordinates[1],
          infra.capacityAnnualTonnes ?? null,
          infra.currentStatus,
          infra.osmId ?? null,
          infra.confidence,
          infra.sourceId,
          infra.descriptionFr,
        ],
      );
    }
  },
};

