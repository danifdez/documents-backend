import { sourceWarning } from '../../src/execution/chat-source-warning';

describe('source warnings', () => {
  const missing = { filename: 'report.txt', outcome: 'not_executed' };
  const recovered = { ...missing, outcome: 'succeeded' };
  it('only lists missing sources once', () => {
    expect(
      sourceWarning([
        missing,
        missing,
        { ...recovered, filename: 'other.txt' },
      ]),
    ).toEqual({ kind: 'source_unavailable', filenames: ['report.txt'] });
  });
  it('clears a recovered source in the same turn', () => {
    expect(sourceWarning([missing, recovered])).toBeNull();
    expect(sourceWarning([])).toBeNull();
  });
});
