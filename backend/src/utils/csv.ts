/**
 * A tiny, dependency-free RFC-4180-ish CSV tokenizer. We deliberately don't
 * pull a CSV library for the one place we parse CSV (plan ingestion) — this
 * handles the cases that actually occur in spreadsheet exports:
 *
 *   - quoted fields (`"a,b"`) so commas can appear inside a value,
 *   - escaped quotes inside a quoted field (`""` → `"`),
 *   - newlines inside a quoted field,
 *   - CRLF / CR / LF line endings,
 *   - a trailing newline (does not yield a phantom empty row).
 *
 * It returns a matrix of raw string cells; higher layers trim + interpret.
 * Fully-empty rows are dropped so a blank line between sections is ignored.
 */
export function parseCsv(text: string): string[][] {
  const s = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } // escaped quote
        else inQuotes = false;
      } else {
        field += c;
      }
      continue;
    }
    if (c === '"') { inQuotes = true; continue; }
    if (c === ',') { row.push(field); field = ''; continue; }
    if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
    field += c;
  }
  // Flush the final field/row if the text didn't end on a newline.
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }

  // Drop rows where every cell is blank (trailing newline, separator lines).
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}
