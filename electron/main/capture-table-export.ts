import { validateTableCells } from '../../shared/capture-table'

// 只将无前导零、精度安全的普通十进制写成数值，其余保留原文和编号格式。
export function excelCellValue(text: string): string | number {
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text) || text.replace(/[-.]/g, '').length > 15 || Object.is(Number(text), -0)) return text
  return Number(text)
}

// ExcelJS 仅在用户导出时加载，正常截图不增加启动开销，也不调用外部服务。
export async function createCaptureWorkbook(value: unknown): Promise<Buffer> {
  const cells = validateTableCells(value)
  const { default: ExcelJS } = await import('exceljs')
  const workbook = new ExcelJS.Workbook()
  workbook.creator = 'Shitie'
  const sheet = workbook.addWorksheet('Table', { views: [{ state: 'frozen', ySplit: 1 }] })
  for (const row of cells) sheet.addRow(row.map(excelCellValue))
  sheet.eachRow(row => {
    row.eachCell({ includeEmpty: true }, cell => {
      cell.font = { name: 'Arial', size: 11, color: { argb: 'FF292C30' } }
      cell.alignment = { vertical: 'top', wrapText: true }
      // 数值仍可计算，显示时保留截图中的小数位数。
      const original = cells[row.number - 1][Number(cell.col) - 1]
      if (typeof cell.value === 'number' && original.includes('.')) cell.numFmt = `0.${'0'.repeat(original.split('.')[1].length)}`
      cell.border = { bottom: { style: 'hair', color: { argb: 'FFDEE0E1' } } }
    })
    row.height = Math.min(150, Math.max(22, ...cells[row.number - 1].map(text => Math.ceil([...text].length / 32) * 16 + 6)))
  })
  for (let index = 0; index < cells[0].length; index++) {
    sheet.getColumn(index + 1).width = Math.min(48, Math.max(12, ...cells.map(row => Math.max(...row[index].split('\n').map(line => [...line].reduce((width, char) => width + (char.charCodeAt(0) > 255 ? 2 : 1), 0))) + 2)))
  }
  return Buffer.from(await workbook.xlsx.writeBuffer())
}
