export const MAX_IMPORT_BYTES = 10 * 1024 ** 2;
export const MAX_IMPORT_LINES = 100000;

export function inspectImport(text) {
  const bytes = new TextEncoder().encode(text).byteLength;
  // Bound temporary arrays even when a large paste contains mostly empty lines.
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/, MAX_IMPORT_LINES + 2);
  if (lines.at(-1) === '' && text.endsWith('\n')) lines.pop();
  const entries = lines.map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  const error = bytes > MAX_IMPORT_BYTES ? '每批内容不能超过 10 MiB，请分批导入；输入内容未被截断'
    : lines.length > MAX_IMPORT_LINES ? '每批最多导入 100000 行，请分批导入；输入内容未被截断' : null;
  return { count: entries.length, bytes, first: entries[0] ?? '', error };
}
