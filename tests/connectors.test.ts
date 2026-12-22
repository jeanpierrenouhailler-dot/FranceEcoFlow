import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertAllowedSourceUrl,
  extractFirstCsvFromZip,
  parseDelimitedCsv,
} from '../server/ingestion/sources/httpClient.ts';
import { DgddiConnector } from '../server/ingestion/sources/dgddi/DgddiConnector.ts';
import { EurostatConnector } from '../server/ingestion/sources/eurostat/EurostatConnector.ts';
import { SdesConnector } from '../server/ingestion/sources/sdes/SdesConnector.ts';
import { InseeConnector } from '../server/ingestion/sources/insee/InseeConnector.ts';
import { ComtradeConnector } from '../server/ingestion/sources/comtrade/ComtradeConnector.ts';
import { JodiConnector } from '../server/ingestion/sources/jodi/JodiConnector.ts';
import { EiaConnector } from '../server/ingestion/sources/eia/EiaConnector.ts';
import { OverpassConnector } from '../server/ingestion/sources/overpass/OverpassConnector.ts';
import { IgnConnector } from '../server/ingestion/sources/ign/IgnConnector.ts';

function buildStoredZip(fileName: string, content: string): Buffer {
  const nameBuf = Buffer.from(fileName, 'utf-8');
  const dataBuf = Buffer.from(content, 'utf-8');

  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(0, 8); // stored (no compression)
  localHeader.writeUInt32LE(dataBuf.length, 18);
  localHeader.writeUInt32LE(dataBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(localHeader, 30);

  const cdOffset = localHeader.length + dataBuf.length;
  const centralDir = Buffer.alloc(46 + nameBuf.length);
  centralDir.writeUInt32LE(0x02014b50, 0);
  centralDir.writeUInt16LE(20, 4);
  centralDir.writeUInt16LE(20, 6);
  centralDir.writeUInt16LE(0, 10);
  centralDir.writeUInt32LE(dataBuf.length, 20);
  centralDir.writeUInt32LE(dataBuf.length, 24);
  centralDir.writeUInt16LE(nameBuf.length, 28);
  centralDir.writeUInt32LE(0, 42);
  nameBuf.copy(centralDir, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([localHeader, dataBuf, centralDir, eocd]);
}

describe('HTTP client security & archive helpers', () => {
  test('assertAllowedSourceUrl allows official HTTPS hosts and blocks unsafe URLs', () => {
    assert.equal(
      assertAllowedSourceUrl('https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/nrg_ti_oil').hostname,
      'ec.europa.eu',
    );
    assert.throws(() => assertAllowedSourceUrl('http://ec.europa.eu/test'));
    assert.throws(() => assertAllowedSourceUrl('https://127.0.0.1/admin'));
    assert.throws(() => assertAllowedSourceUrl('https://localhost/admin'));
    assert.throws(() => assertAllowedSourceUrl('https://169.254.169.254/latest/meta-data'));
    assert.throws(() => assertAllowedSourceUrl('https://evil.example.com/data'));
  });

  test('parseDelimitedCsv handles quoted semicolons and BOM', () => {
    const rows = parseDelimitedCsv('\uFEFF"COL1";"COL2"\r\n"a;b";"42.5"\r\n', ';');
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[1], ['a;b', '42.5']);
  });

  test('extractFirstCsvFromZip reads stored CSV entries safely', () => {
    const zip = buildStoredZip('nested/jodi_test.csv', 'REF_AREA,OBS_VALUE\nFR,123');
    const extracted = extractFirstCsvFromZip(zip);
    assert.equal(extracted.fileName, 'jodi_test.csv');
    assert.ok(extracted.content.includes('FR,123'));
  });
});

describe('Connector parsers on official-schema fixtures', () => {
  test('DgddiConnector parses Comext ds-045409 JSON-stat and filters aggregates', async () => {
    const connector = new DgddiConnector();
    const flows = await connector.parse({
      datasets: [
        {
          year: 2024,
          productCode: '27090090',
          flow: '1',
          url: 'https://ec.europa.eu/test',
          sha256: 'abc',
          byteSize: 100,
          payload: {
            id: ['freq', 'reporter', 'partner', 'product', 'flow', 'indicators', 'time'],
            size: [1, 1, 2, 1, 1, 2, 1],
            dimension: {
              freq: { category: { index: { A: 0 } } },
              reporter: { category: { index: { FR: 0 } } },
              partner: { category: { index: { US: 0, EXT_EA: 1 } } },
              product: { category: { index: { '27090090': 0 }, label: { '27090090': 'Crude oil' } } },
              flow: { category: { index: { '1': 0 } } },
              indicators: { category: { index: { QUANTITY_IN_100KG: 0, VALUE_IN_EUROS: 1 } } },
              time: { category: { index: { '2024': 0 } } },
            },
            value: {
              '0': 1000000, // 100,000 t
              '1': 60000000, // 60M EUR => 600 EUR/t
              '2': 5000000,
              '3': 300000000,
            },
          },
        },
      ],
    });
    assert.equal(flows.length, 1);
    assert.equal(flows[0].partnerCountryId, 'US');
    assert.equal(flows[0].quantityTonnes, 100000);
    assert.equal(flows[0].implicitPriceEurPerTonne, 600);
    assert.equal(flows[0].rawNcCode, '27090090');
  });

  test('EurostatConnector joins nrg_ti_oil volumes with Comext EUR values', async () => {
    const connector = new EurostatConnector();
    const flows = await connector.parse({
      url: 'https://ec.europa.eu/test',
      sha256: 'abc',
      byteSize: 100,
      oilImports: {
        id: ['freq', 'siec', 'partner', 'unit', 'geo', 'time'],
        size: [1, 1, 2, 1, 1, 1],
        dimension: {
          freq: { category: { index: { A: 0 } } },
          siec: { category: { index: { O4100_TOT: 0 } } },
          partner: { category: { index: { US: 0, ZZ: 1 } } },
          unit: { category: { index: { THS_T: 0 } } },
          geo: { category: { index: { FR: 0 } } },
          time: { category: { index: { '2024': 0 } } },
        },
        value: { '0': 500, '1': 100 },
      },
      comextValues: {
        id: ['freq', 'reporter', 'partner', 'product', 'flow', 'indicators', 'time'],
        size: [1, 1, 1, 1, 1, 1, 1],
        dimension: {
          freq: { category: { index: { A: 0 } } },
          reporter: { category: { index: { FR: 0 } } },
          partner: { category: { index: { US: 0 } } },
          product: { category: { index: { '2709': 0 } } },
          flow: { category: { index: { '1': 0 } } },
          indicators: { category: { index: { VALUE_IN_EUROS: 0 } } },
          time: { category: { index: { '2024': 0 } } },
        },
        value: { '0': 300000000 },
      },
    });
    assert.equal(flows.length, 1); // ZZ skipped because no EUR value exists
    assert.equal(flows[0].quantityTonnes, 500000);
    assert.equal(flows[0].implicitPriceEurPerTonne, 600);
  });

  test('SdesConnector extracts kilotonne petroleum rows only', async () => {
    const connector = new SdesConnector();
    const csv = [
      '"CODTOT";"LIBSERIE";"ENERGIE";"UNITE";"NIVGEO";"TYPDONNEE";"TYPFLUX";"ANNEE";"VALEUR"',
      '"PB001";"Production brut";"Pétrole";"kilotonne";"France";"Réelles";"Production primaire";"2024";"750.5"',
      '"PB002";"Cours";"Pétrole";"€ / baril";"France";"Réelles";"Cours-Prix";"2024";"74.1"',
    ].join('\n');
    const obs = await connector.parse(csv);
    assert.equal(obs.length, 1);
    assert.equal(obs[0].volumeTonnes, 750500);
    assert.equal(obs[0].flowMetric, 'CRUDE_PRODUCTION');
  });

  test('InseeConnector parses SDMX 2.1 XML Series and Obs elements', async () => {
    const connector = new InseeConnector();
    const obs = await connector.parse({
      xml: '<Series IDBANK="010537940" TITLE_FR="Indice test"><Obs TIME_PERIOD="2024-06" OBS_VALUE="112.4"/></Series>',
      series: [],
      url: 'https://api.insee.fr/test',
      sha256: 'abc',
      byteSize: 100,
    });
    assert.equal(obs.length, 1);
    assert.equal(obs[0].value, 112.4);
    assert.equal(obs[0].period, '2024-06');
  });

  test('ComtradeConnector preserves USD values and skips world aggregate', async () => {
    const connector = new ComtradeConnector();
    const obs = await connector.parse({
      previewMode: true,
      url: 'https://comtradeapi.un.org/test',
      sha256: 'abc',
      byteSize: 100,
      items: [
        { reporterCode: 251, partnerCode: 0, period: '2023', cmdCode: '2709', flowCode: 'M', primaryValue: 100, netWgt: 1000 },
        { reporterCode: 251, partnerCode: 12, period: '2023', cmdCode: '2709', flowCode: 'M', primaryValue: 3042655857.775, netWgt: 4442668600 },
      ],
    });
    assert.equal(obs.length, 1);
    assert.equal(obs[0].partnerCode, 12);
    assert.equal(obs[0].netWeightTonnes, 4442668.6);
  });

  test('JodiConnector parses FR crude oil rows from CSV', async () => {
    const connector = new JodiConnector();
    const csv = 'REF_AREA,TIME_PERIOD,ENERGY_PRODUCT,FLOW_BREAKDOWN,UNIT_MEASURE,OBS_VALUE\nFR,2024-06,CRUDEOIL,TOTIMPSB,KBBLD,950.5\nUS,2024-06,CRUDEOIL,TOTIMPSB,KBBLD,6500';
    const obs = await connector.parse(csv);
    assert.equal(obs.length, 1);
    assert.equal(obs[0].volumeKboed, 950.5);
  });

  test('EiaConnector parses v2 API rows', async () => {
    const connector = new EiaConnector();
    const obs = await connector.parse({
      rows: [{ period: '2024-05', value: 4100.2, series: 'MCREXUS2' }],
      url: 'https://api.eia.gov/test',
      sha256: 'abc',
      byteSize: 100,
    });
    assert.equal(obs.length, 1);
    assert.equal(obs[0].volumeKboed, 4100.2);
  });

  test('OverpassConnector parses nodes and way centers inside France', async () => {
    const connector = new OverpassConnector();
    const list = await connector.parse({
      elements: [
        { type: 'way', id: 123, center: { lat: 43.4, lon: 5.0 }, tags: { industrial: 'refinery', name: 'Lavéra' } },
      ],
      url: 'https://overpass-api.de/test',
      sha256: 'abc',
      byteSize: 100,
    });
    assert.equal(list.length, 1);
    assert.equal(list[0].type, 'refinery');
    assert.deepEqual(list[0].coordinates, [5, 43.4]);
  });

  test('IgnConnector parses WMTS GetCapabilities layers', async () => {
    const connector = new IgnConnector();
    const layers = await connector.parse({
      xml: '<Layer><ows:Identifier>GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2</ows:Identifier><ows:Title>Plan IGN v2</ows:Title><Format>image/png</Format><ows:WGS84BoundingBox><ows:LowerCorner>-5.5 41.0</ows:LowerCorner><ows:UpperCorner>9.8 51.2</ows:UpperCorner></ows:WGS84BoundingBox></Layer>',
      url: 'https://data.geopf.fr/wmts',
      sha256: 'abc',
      byteSize: 100,
    });
    assert.equal(layers.length, 1);
    assert.equal(layers[0].layerName, 'GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2');
    assert.deepEqual(layers[0].bbox, [-5.5, 41, 9.8, 51.2]);
  });
});
