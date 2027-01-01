// CSV dan XLSX tanpa paket tambahan. XLSX = beberapa berkas XML di dalam ZIP.
import { crc32, deflateRawSync } from 'node:zlib'

export type Cell = string | number | null
export interface Sheet {
  title: string
  info: string[]
  head: string[]
  rows: Cell[][]
}

// Excel menjalankan sel yang diawali tanda ini sebagai rumus. Angka asli tidak lewat sini karena bertipe number.
export const safeText = (v: string) =>
  /^[\s\u00a0\ufeff]*[=+\-@\t\r＝＋－＠]/.test(v) ? `'${v}` : v
const csvCell = (v: Cell) =>
  v === null ? '' : typeof v === 'number' ? String(v) : `"${safeText(v).replace(/"/g, '""')}"`
export const toCsv = (s: Sheet) =>
  Buffer.from(
    '\ufeff' +
      [[s.title], ...s.info.map((x) => [x]), [], s.head, ...s.rows]
        .map((r) => r.map(csvCell).join(','))
        .join('\r\n') +
      '\r\n',
    'utf8',
  )

const xml = (v: string) =>
  v
    .replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
const col = (i: number): string =>
  (i >= 26 ? col(Math.floor(i / 26) - 1) : '') + String.fromCharCode(65 + (i % 26))
export function toXlsx(s: Sheet): Buffer {
  const lines: { cells: Cell[]; style: number }[] = [
    { cells: [s.title], style: 1 },
    ...s.info.map((x) => ({ cells: [x] as Cell[], style: 0 })),
    { cells: [], style: 0 },
    { cells: s.head, style: 1 },
    ...s.rows.map((cells) => ({ cells, style: 0 })),
  ]
  const body = lines
    .map(
      ({ cells, style }, r) =>
        `<row r="${r + 1}">${cells.map((v, i) => (v === null ? '' : typeof v === 'number' ? `<c r="${col(i)}${r + 1}" s="2"><v>${v}</v></c>` : `<c r="${col(i)}${r + 1}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xml(safeText(v))}</t></is></c>`)).join('')}</row>`,
    )
    .join('')
  const widths = s.head.map((h, i) =>
    Math.min(
      48,
      Math.max(h.length, ...s.rows.slice(0, 200).map((r) => String(r[i] ?? '').length)) + 3,
    ),
  )
  const top = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
    rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
    pkg = 'http://schemas.openxmlformats.org/package/2006',
    type = 'application/vnd.openxmlformats-officedocument.spreadsheetml'
  return zip({
    '[Content_Types].xml': `${top}<Types xmlns="${pkg}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${type}.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/></Types>`,
    '_rels/.rels': `${top}<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `${top}<workbook xmlns="${main}" xmlns:r="${rel}"><sheets><sheet name="Laporan" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `${top}<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${rel}/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': `${top}<styleSheet xmlns="${main}"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`,
    'xl/worksheets/sheet1.xml': `${top}<worksheet xmlns="${main}"><cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols><sheetData>${body}</sheetData></worksheet>`,
  })
}
function zip(files: Record<string, string>): Buffer {
  const parts: Buffer[] = [],
    dir: Buffer[] = []
  let at = 0
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text, 'utf8'),
      data = deflateRawSync(raw),
      n = Buffer.from(name),
      h = Buffer.alloc(30),
      d = Buffer.alloc(46)
    const common = (b: Buffer, o: number) => {
      b.writeUInt16LE(20, o)
      b.writeUInt16LE(0x800, o + 2)
      b.writeUInt16LE(8, o + 4)
      b.writeUInt16LE(0, o + 6)
      b.writeUInt16LE(0x21, o + 8)
      b.writeUInt32LE(crc32(raw), o + 10)
      b.writeUInt32LE(data.length, o + 14)
      b.writeUInt32LE(raw.length, o + 18)
      b.writeUInt16LE(n.length, o + 22)
    }
    h.writeUInt32LE(0x04034b50, 0)
    common(h, 4)
    d.writeUInt32LE(0x02014b50, 0)
    d.writeUInt16LE(20, 4)
    common(d, 6)
    d.writeUInt32LE(at, 42)
    parts.push(h, n, data)
    dir.push(d, n)
    at += h.length + n.length + data.length
  }
  const cd = Buffer.concat(dir),
    end = Buffer.alloc(22),
    count = Object.keys(files).length
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(count, 8)
  end.writeUInt16LE(count, 10)
  end.writeUInt32LE(cd.length, 12)
  end.writeUInt32LE(at, 16)
  return Buffer.concat([...parts, cd, end])
}
