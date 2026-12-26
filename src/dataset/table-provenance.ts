import { BadRequestException } from '@nestjs/common';
import { load } from 'cheerio';
import { CellAnchor } from './cell-anchor.type';
import { DatasetField } from './dataset.entity';
export interface TableOrigin {
  resourceId: number;
  tables: number[];
}
export function readTableAnchors(
  html: string,
  source: TableOrigin,
  headers: string[],
  rows: string[][],
  schema: DatasetField[],
) {
  const $ = load(html);
  const tables = $('table');
  const anchors: Record<string, CellAnchor>[] = [];
  const extractedAt = new Date().toISOString();
  const fail = () =>
    new BadRequestException(
      'The source tables changed or contain unsupported cells. Review them again.',
    );
  if (
    !Array.isArray(source.tables) ||
    !source.tables.length ||
    new Set(source.tables).size !== source.tables.length ||
    schema.length !== headers.length ||
    new Set(schema.map((f) => f.key)).size !== schema.length
  )
    throw fail();
  for (const n of source.tables) {
    if (!Number.isSafeInteger(n) || n < 1 || n > tables.length) throw fail();
    const table = tables.eq(n - 1);
    if (table.find('table').length || table.parents('table').length)
      throw fail();
    const lines = table.find('tr').toArray();
    if (lines.length < 2) throw fail();
    lines.forEach((tr, i) => {
      const cells = $(tr).children('th,td').toArray();
      const values = cells.map((c) => {
        if (
          Number($(c).attr('colspan') ?? 1) !== 1 ||
          Number($(c).attr('rowspan') ?? 1) !== 1
        )
          throw fail();
        return $(c).text().replace(/\s+/g, ' ').trim();
      });
      const expected = i === 0 ? headers : rows[anchors.length];
      if (
        values.length !== headers.length ||
        !expected ||
        values.length !== expected.length ||
        values.some((v, j) => v !== expected[j])
      )
        throw fail();
      if (i)
        anchors.push(
          Object.fromEntries(
            schema.map((f, j) => [
              f.key,
              {
                sourceResourceId: source.resourceId,
                table: n,
                row: i,
                column: j + 1,
                page: null,
                quote: values[j],
                extractedAt,
                model: 'Table import',
                promptVersion: 'table-v1',
                editedByUser: false,
              },
            ]),
          ),
        );
    });
  }
  if (anchors.length !== rows.length) throw fail();
  return anchors;
}
