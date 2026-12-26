import { BadRequestException } from '@nestjs/common';
import { parseDatasetAnalysisRequest } from '../../../src/dataset/dataset-analysis-request';

describe('parseDatasetAnalysisRequest', () => {
  it('builds only the payload fields accepted by the selected operation', () => {
    expect(
      parseDatasetAnalysisRequest(
        'distribution',
        { field: 'amount', bins: 12, ignored: 'value' },
        'summary',
      ),
    ).toEqual({
      operation: 'distribution',
      params: { field: 'amount', bins: 12 },
    });
  });

  it('uses the endpoint default operation when none is provided', () => {
    expect(parseDatasetAnalysisRequest(undefined, {}, 'summary')).toEqual({
      operation: 'summary',
      params: {},
    });
  });

  it.each([undefined, '', 42])(
    'uses the supplied default for %p',
    (operation) => {
      expect(
        parseDatasetAnalysisRequest(
          operation,
          { field: 'amount' },
          'distribution',
        ),
      ).toStrictEqual({
        operation: 'distribution',
        params: { field: 'amount' },
      });
    },
  );

  it('rejects an unsupported operation before validating the parameter object', () => {
    expect(() => parseDatasetAnalysisRequest('other', [], 'summary')).toThrow(
      'Unsupported dataset analysis operation',
    );
    expect(() => parseDatasetAnalysisRequest('summary', [], 'summary')).toThrow(
      'Dataset analysis params must be an object',
    );
  });

  it.each([
    [
      'correlation',
      { field1: 'temperature', field2: 'humidity' },
      { field1: 'temperature', field2: 'humidity' },
    ],
    [
      'correlation-matrix',
      { fields: ['temperature', 'humidity'] },
      { fields: ['temperature', 'humidity'] },
    ],
    [
      'group-by',
      { valueField: 'amount', groupField: 'city', fn: 'sum' },
      { valueField: 'amount', groupField: 'city', fn: 'sum' },
    ],
    [
      'time-series',
      { dateField: 'day', valueField: 'amount', period: 'ME' },
      { dateField: 'day', valueField: 'amount', period: 'ME' },
    ],
    ['outliers', { field: 'amount' }, { field: 'amount' }],
    [
      'pivot-table',
      { rowField: 'city', colField: 'day', valueField: 'amount', fn: 'mean' },
      { rowField: 'city', colField: 'day', valueField: 'amount', fn: 'mean' },
    ],
    ['summary', { field: 'discarded' }, {}],
    [
      'query',
      { select: ['city'], filters: [{ field: 'active', value: true }] },
      {
        select: ['city'],
        filters: [{ field: 'active', operator: 'eq', value: true }],
      },
    ],
  ] as const)(
    'builds the exact parameters for %s',
    (operation, input, params) => {
      expect(
        parseDatasetAnalysisRequest(
          operation,
          { ...input, ignored: true },
          'summary',
        ),
      ).toStrictEqual({ operation, params });
    },
  );

  it.each(['D', 'W'])(
    'keeps %s buckets and table scope in statistical requests',
    (period) => {
      const params = {
        dateField: 'date',
        valueField: 'visits',
        period,
        search: 'park',
        filters: [{ field: 'visits', operator: 'gte', value: '0' }],
      };
      expect(
        parseDatasetAnalysisRequest('time-series', params, 'summary').params,
      ).toEqual(params);
    },
  );

  it('normalizes chart filters and optional controls', () => {
    expect(
      parseDatasetAnalysisRequest(
        'chart',
        {
          xField: 'month',
          yField: 'total',
          chartType: 'line',
          aggregation: 'sum',
          sortBy: 'label',
          sortOrder: 'asc',
          limit: 20,
          filters: [{ field: 'active', value: true }],
        },
        'summary',
      ),
    ).toEqual({
      operation: 'chart',
      params: {
        xField: 'month',
        yField: 'total',
        chartType: 'line',
        aggregation: 'sum',
        sortBy: 'label',
        sortOrder: 'asc',
        limit: 20,
        filters: [{ field: 'active', operator: 'eq', value: true }],
      },
    });
  });

  it.each([
    ['unsupported operation', 'other', {}],
    ['missing required field', 'correlation', { field1: 'amount' }],
    ['invalid bins', 'distribution', { field: 'amount', bins: 0 }],
    [
      'invalid filter value',
      'query',
      { filters: [{ field: 'owner', value: { id: 1 } }] },
    ],
  ])('rejects %s', (_case, operation, params) => {
    expect(() =>
      parseDatasetAnalysisRequest(operation, params, 'summary'),
    ).toThrow(BadRequestException);
  });
});
