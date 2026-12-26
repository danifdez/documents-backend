import { readTableAnchors } from '../../../src/dataset/table-provenance';
const table = (value: string) =>
  '<table><tr><th>Place</th></tr><tr><td>' + value + '</td></tr></table>';
const source = { resourceId: 7, tables: [1, 2] };
const read = (html: string, which = source) =>
  readTableAnchors(
    html,
    which,
    ['Place'],
    [['Park'], ['Plaza']],
    [{ key: 'place', name: 'Place', type: 'text', required: false }],
  );
it('matches each row to the selected source table', () => {
  const anchors = read(table('Park') + table(' Plaza '));
  expect(anchors[1].place).toMatchObject({
    table: 2,
    row: 1,
    column: 1,
    sourceResourceId: 7,
    quote: 'Plaza',
    page: null,
  });
});
it('rejects repeated, stale or merged tables', () => {
  const html = table('Park') + table('Plaza');
  expect(() => read(html, { ...source, tables: [1, 1] })).toThrow();
  expect(() => read(html.replace('Park', 'Street'))).toThrow();
  expect(() => read(html.replace('<td>', '<td colspan="2">'))).toThrow();
});
