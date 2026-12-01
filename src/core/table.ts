export interface TableColumn {
  readonly header: string;
  readonly align?: 'left' | 'right';
}

export function formatTable(columns: readonly TableColumn[], rows: readonly (readonly string[])[]): string {
  const widths = columns.map((column, index) => {
    const cellWidths = rows.map((row) => (row[index] ?? '').length);
    return Math.max(column.header.length, ...cellWidths);
  });

  const renderRow = (cells: readonly string[]): string =>
    cells
      .map((cell, index) => {
        const width = widths[index] ?? cell.length;
        return columns[index]?.align === 'right' ? cell.padStart(width) : cell.padEnd(width);
      })
      .join('  ')
      .trimEnd();

  const header = renderRow(columns.map((column) => column.header));
  const divider = widths.map((width) => '-'.repeat(width)).join('  ');
  const body = rows.map(renderRow);
  return [header, divider, ...body].join('\n');
}

export function bullet(lines: readonly string[]): string {
  return lines.map((line) => `  - ${line}`).join('\n');
}
