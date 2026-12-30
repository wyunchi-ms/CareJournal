import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../App'
import { RecordsPage } from '../pages/RecordsPage'
import * as browserCloudProfile from '../services/browserCloudProfile'
import type { ExamRecord } from '../types'

const { deleteRecordMock, saveRecordMock, syncCloudNowMock, cloudMockState } = vi.hoisted(() => ({
  deleteRecordMock: vi.fn(async () => undefined),
  saveRecordMock: vi.fn(async (record: ExamRecord) => { void record }),
  syncCloudNowMock: vi.fn(async () => null),
  cloudMockState: {
    available: false,
    syncing: false,
    progress: null as { message: string; detail?: string; count?: { done: number; total: number } } | null,
    error: null as string | null,
  },
}))
const rerecognizeRecordMock = vi.fn(async (id: string) => ({
  ...record(id, '实验室检验'),
  summary: '重新识别后的结论',
  images: records[0].images,
}))

const record = (id: string, reportType: string): ExamRecord => ({
  id,
  reportType,
  sampleDate: '2026-07-21',
  hospital: '测试医院',
  summary: id === '1' ? '测试报告结论' : undefined,
  indicators: id === '1' ? [{
    id: 'indicator-1',
    rawName: '白细胞',
    normalizedCode: 'WBC',
    normalizedName: '白细胞计数',
    value: 4.2,
    rawValue: '4.2 ↓ g/L',
    unit: 'g/L',
    referenceLow: 5,
    referenceHigh: 10,
    referenceText: '5–10',
    abnormalFlag: 'low',
  }] : [],
  images: id === '1' ? [
    { id: 'image-1', name: '报告.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=', sha256: 'image-1' },
    { id: 'pdf-1', name: '报告.pdf', mimeType: 'application/pdf', dataUrl: 'data:application/pdf;base64,JVBERi0xLjQ=', sha256: 'pdf-1' },
  ] : [],
  linkedEventIds: [],
  fingerprint: id,
  ocrStatus: 'completed',
  ocrAttempts: 1,
  createdAt: '2026-07-21T00:00:00.000Z',
  updatedAt: '2026-07-21T00:00:00.000Z',
})

const records = [
  record('1', '实验室检验'),
  record('2', '实验室检验报告'),
  { ...record('3', 'MRI'), sampleDate: '2026-06-12' },
  { ...record('4', 'CT'), sampleDate: '2025-12-30', hospital: '历史医院' },
]

vi.mock('echarts-for-react', () => ({
  default: ({ option }: { option: { series?: Array<{ data?: unknown[] }>; dataZoom?: Array<{ startValue?: string }> } }) => <div
    data-testid="indicator-trend-chart"
    data-series-data={JSON.stringify(option.series?.[0]?.data ?? [])}
    data-zoom-start={option.dataZoom?.[0]?.startValue ?? ''}
  />,
}))

vi.mock('../store/AppContext', () => ({
  useApp: () => ({
    ready: true,
    storageError: null,
    preferences: { locale: { region: 'CN', language: 'zh-CN', setupCompleted: true } },
    savePreferences: vi.fn(async () => undefined),
    ocrQueueStats: { queued: 0, processing: 0, completed: 0, failed: 0, progress: 0 },
    events: [],
    records,
    deleteRecord: deleteRecordMock,
    saveRecord: saveRecordMock,
    rerecognizeRecord: rerecognizeRecordMock,
    vocabulary: { hospitals: ['测试医院', '历史医院'], departments: ['肿瘤科'] },
    cloudSyncAvailable: cloudMockState.available,
    cloudSync: {
      syncing: cloudMockState.syncing,
      progress: cloudMockState.progress,
      error: cloudMockState.error,
      lastResult: null,
    },
    syncCloudNow: syncCloudNowMock,
    clearCloudSyncError: vi.fn(),
  }),
}))

describe('record type filter', () => {
  beforeEach(() => {
    records.splice(4)
    deleteRecordMock.mockClear()
    saveRecordMock.mockClear()
    rerecognizeRecordMock.mockClear()
    syncCloudNowMock.mockClear()
    cloudMockState.available = false
    cloudMockState.syncing = false
    cloudMockState.progress = null
    cloudMockState.error = null
  })

  it('places the organizer beside the record count instead of adding a toolbar row', () => {
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    const organizer = screen.getByRole('button', { name: '一键整理指标' })
    expect(organizer.closest('.record-list-heading-actions')).toContainElement(screen.getByText('显示 4 条'))
    expect(document.querySelector('.records-toolbar')).not.toContainElement(organizer)
  })

  it('blocks context menus on ordinary content and links but preserves input and textarea editing', () => {
    const { unmount } = render(<MemoryRouter initialEntries={['/records']}><App /></MemoryRouter>)
    expect(fireEvent.contextMenu(screen.getByText('病程记'))).toBe(false)
    expect(fireEvent.contextMenu(screen.getByRole('link', { name: '导入报告' }))).toBe(false)
    expect(fireEvent.contextMenu(screen.getByRole('textbox', { name: '搜索记录' }))).toBe(true)
    fireEvent.click(document.querySelector('.record-row')!)
    expect(fireEvent.contextMenu(screen.getByText('测试报告结论'))).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '编辑报告' }))
    expect(fireEvent.contextMenu(screen.getByRole('textbox', { name: '报告结论' }))).toBe(true)
    unmount()
    expect(fireEvent.contextMenu(document.body)).toBe(true)
  })

  it('opens indicator trends from the whole row with ordered history and shared range controls', () => {
    records.push({
      ...record('old', '血常规'), sampleDate: '2025-01-21',
      indicators: [{ ...records[0].indicators[0], id: 'old-wbc', value: 6.1, rawValue: '6.1', abnormalFlag: 'normal' }],
    })
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    fireEvent.click(document.querySelector('.record-row')!)
    fireEvent.click(within(screen.getByRole('row', { name: /白细胞计数，偏低/ })).getAllByRole('cell')[1])

    const trend = screen.getByRole('dialog', { name: '白细胞计数趋势' })
    expect(within(trend).getByTestId('indicator-trend-chart')).toHaveAttribute('data-series-data', '[["2025-01-21",6.1],["2026-07-21",4.2]]')
    expect(within(trend).getByRole('button', { name: '6个月' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(trend).getByTestId('indicator-trend-chart')).toHaveAttribute('data-zoom-start', '2026-01-21')
    fireEvent.click(within(trend).getByRole('button', { name: '全部' }))
    expect(within(trend).getByTestId('indicator-trend-chart')).toHaveAttribute('data-zoom-start', '')
    const history = within(trend).getAllByRole('link')
    expect(history.map((link) => link.querySelector('time')?.dateTime)).toEqual(['2026-07-21', '2025-01-21'])
    expect(history[0]).toHaveAccessibleDescription('4.2，偏低')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '白细胞计数趋势' })).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: '实验室检查' })).toHaveTextContent('测试报告结论')
  })

  it('offers the DICOM viewer for MRI source images', () => {
    records.push({
      ...record('mri-dicom', 'MRI'),
      sampleDate: '2026-08-03',
      images: [{
        id: 'mri-series',
        assetId: `sha256:${'a'.repeat(64)}`,
        name: 'series.dcm',
        mimeType: 'application/dicom',
        dataUrl: '',
        sha256: 'a'.repeat(64),
      }],
    })
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)

    fireEvent.click(document.querySelector('.record-row')!)

    expect(screen.getByRole('button', { name: '打开影像' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '核磁报告' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /指标明细/ })).not.toBeInTheDocument()
  })

  it('filters MRI records through the filter picker without showing a duplicate MRI toolbar shortcut', () => {
    records.push({
      ...record('mri-shortcut', 'MRI'),
      sampleDate: '2026-08-03',
      images: [{
        id: 'mri-slice',
        assetId: `sha256:${'a'.repeat(64)}`,
        name: 'scan.dcm',
        mimeType: 'application/dicom',
        dataUrl: '',
        sha256: 'a'.repeat(64),
      }],
    })
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    expect(screen.queryByRole('button', { name: /核磁影像/ })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '筛选检查记录：全部记录' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /磁共振（MRI）.*2 份记录/ }))
    fireEvent.click(screen.getByRole('button', { name: '完成' }))

    expect(screen.getByRole('button', { name: '移除类型筛选：磁共振（MRI）' })).toBeInTheDocument()
    expect(screen.getByText('显示 2 条')).toBeInTheDocument()
    fireEvent.click(document.querySelector('.record-row')!)
    fireEvent.click(screen.getByRole('button', { name: '打开影像' }))
    expect(screen.getByRole('dialog', { name: 'OHIF 影像阅片' })).toBeInTheDocument()
  })

  it('provides one OHIF trigger even for hundreds of DICOM instances', () => {
    records.push({
      ...record('mri-series', 'MRI'),
      images: Array.from({ length: 400 }, (_, i) => ({
        id: `slice-${i}`, name: `slice-${i}.dcm`, mimeType: 'application/dicom',
        relativePath: `series/one/slice-${i}.dcm`, dataUrl: '', sha256: `${i}`,
      })),
    })
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    fireEvent.click(screen.getAllByRole('button', { name: /磁共振（MRI）/ })[0])
    expect(screen.getAllByRole('button', { name: '打开影像' })).toHaveLength(1)
    expect(screen.queryByText(/个 DICOM 文件/)).not.toBeInTheDocument()
  })

  it('includes all exam DICOM series regardless of paths and leaves other attachments separate', () => {
    records.push({
      ...record('legacy-series', 'MRI'),
      images: [
        { id: 'a', name: '序列 1 · 影像 1.dcm', mimeType: 'application/dicom', dataUrl: '', sha256: 'a' },
        { id: 'b', name: '序列 2 · 影像 1.dcm', mimeType: 'application/dicom', dataUrl: '', sha256: 'b' },
        { id: 'c', name: '序列 1 · 影像 2.dcm', mimeType: 'application/dicom', dataUrl: '', sha256: 'c' },
        { id: 'd', name: '序列 1 · 影像 3.dcm', relativePath: 'another-series/slice.dcm', mimeType: 'application/dicom', dataUrl: '', sha256: 'd' },
        { id: 'e', name: '序列 2 · 影像 2.dcm', relativePath: 'another-series/next.dcm', mimeType: 'application/octet-stream', dataUrl: '', sha256: 'e' },
        { id: 'f', name: 'report.pdf', mimeType: 'application/pdf', dataUrl: '', sha256: 'f' },
      ],
    })
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    fireEvent.click(screen.getAllByRole('button', { name: /磁共振（MRI）/ })[0])
    expect(screen.getAllByRole('button', { name: '打开影像' })).toHaveLength(1)
    expect(screen.getByText('report.pdf')).toBeInTheDocument()
  })

  it('lists named MRI exams across filters without including CT or report-only entries', () => {
    const images = [{ id: 'slice', name: 'slice.dcm', mimeType: 'application/dicom', dataUrl: '', sha256: 'slice' }]
    records.push(
      { ...record('mri-a', 'MRI'), examTitle: '随访检查', bodyRegion: 'head', sampleDate: '2026-03-01', images },
      { ...record('mri-b', '核磁检查'), normalizedReportType: '核磁检查', examTitle: '术前检查', bodyRegion: 'spine', sampleDate: '2026-02-01', images },
      { ...record('ct-a', 'CT'), examTitle: 'CT 对照', images },
    )
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    fireEvent.change(screen.getByRole('textbox', { name: '搜索记录' }), { target: { value: '脊柱' } })
    fireEvent.click(screen.getByRole('button', { name: /术前检查.*脊柱/ }))
    expect(screen.getByRole('dialog', { name: '术前检查' })).toHaveTextContent('检查部位')
    fireEvent.click(screen.getByRole('button', { name: '打开影像' }))
    const frame = screen.getByTitle('OHIF DICOM 阅片器') as HTMLIFrameElement
    const port = { onmessage: vi.fn(), postMessage: vi.fn(), close: vi.fn() }
    window.dispatchEvent(Object.assign(new Event('message'), {
      origin: window.location.origin, source: frame.contentWindow,
      data: { type: 'carejournal-ohif:ready' }, ports: [port],
    }))
    expect(port.postMessage).toHaveBeenLastCalledWith({
      type: 'connect', examId: 'mri-b', total: 1, concurrency: 4, catalog: [
        { id: 'mri-a', date: '2026-03-01', title: '随访检查', bodyRegion: '头颅' },
        { id: 'mri-b', date: '2026-02-01', title: '术前检查', bodyRegion: '脊柱' },
      ],
    })
  })

  it('opens a historical report from the trend without leaving a stale report detail', () => {
    records.push({
      ...record('old', '血常规'), sampleDate: '2025-01-21', summary: '历史报告结论',
      indicators: [{ ...records[0].indicators[0], id: 'old-wbc', value: 6.1, rawValue: '6.1' }],
    })
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    fireEvent.click(document.querySelector('.record-row')!)
    fireEvent.click(screen.getByRole('button', { name: '查看指标趋势：白细胞计数' }))
    fireEvent.click(screen.getByRole('link', { name: '打开相关检查报告：2025-01-21' }))
    expect(screen.queryByRole('dialog', { name: '白细胞计数趋势' })).not.toBeInTheDocument()
    const detail = screen.getByRole('dialog', { name: '血常规' })
    expect(detail).toHaveTextContent('历史报告结论')
    expect(detail).toHaveTextContent('2025-01-21')
    expect(detail).not.toHaveTextContent('测试报告结论')
  })

  it('keeps the report open when swiping the nested trend and closes only the trend on Escape', () => {
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    fireEvent.click(document.querySelector('.record-row')!)
    fireEvent.click(screen.getByRole('button', { name: '查看指标趋势：白细胞计数' }))
    const trend = screen.getByRole('dialog', { name: '白细胞计数趋势' })
    fireEvent.touchStart(trend, { touches: [{ clientX: 20, clientY: 220 }] })
    fireEvent.touchEnd(trend, { changedTouches: [{ clientX: 150, clientY: 225 }] })
    expect(screen.getByRole('dialog', { name: '实验室检查' })).toBeInTheDocument()
    expect(trend).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '白细胞计数趋势' })).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: '实验室检查' })).toBeInTheDocument()
  })

  it('shows an explicit empty state for an indicator without numeric history', () => {
    records.push({
      ...record('text', '尿常规'), sampleDate: '2026-08-01',
      indicators: [{
        ...records[0].indicators[0], id: 'text-result', normalizedCode: 'CUSTOM_URINE', normalizedName: '尿蛋白',
        value: null, rawValue: '阴性',
      }],
    })
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    fireEvent.click(document.querySelector('.record-row')!)
    fireEvent.click(screen.getByRole('button', { name: '查看指标趋势：尿蛋白' }))
    const trend = screen.getByRole('dialog', { name: '尿蛋白趋势' })
    expect(within(trend).getByText('没有相关数值报告')).toBeInTheDocument()
    expect(within(trend).getByTestId('indicator-trend-chart')).toHaveAttribute('data-series-data', '[]')
  })

  it('groups aliases and allows selecting multiple normalized types', () => {
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)

    const importLink = screen.getByRole('link', { name: '导入报告' })
    expect(importLink).toHaveAttribute('href', '/import')
    expect(importLink).toHaveClass('icon-button')
    expect(document.querySelector('.records-toolbar')).toContainElement(importLink)
    expect(within(importLink).queryByText('导入报告')).not.toBeInTheDocument()
    const filterButton = screen.getByRole('button', { name: '筛选检查记录：全部记录' })
    expect(filterButton.querySelector('.record-filter-count')).not.toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: '只看异常' })).not.toBeInTheDocument()
    expect(document.querySelector('.records-grid')).not.toBeInTheDocument()
    expect(document.querySelector('.page-header .eyebrow')).not.toBeInTheDocument()

    fireEvent.click(filterButton)
    const laboratory = screen.getByRole('checkbox', { name: /实验室检查.*2 份记录/ })
    const mri = screen.getByRole('checkbox', { name: /磁共振（MRI）.*1 份记录/ })

    fireEvent.click(laboratory)
    fireEvent.click(mri)
    expect(laboratory).toHaveAttribute('aria-checked', 'true')
    expect(mri).toHaveAttribute('aria-checked', 'true')

    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    expect(screen.getByRole('button', { name: '筛选检查记录：已选 2 个条件' })).toBeInTheDocument()
    expect(screen.getByText('显示 3 条')).toBeInTheDocument()
    expect(screen.queryByText('CT', { selector: '.record-main strong' })).not.toBeInTheDocument()
  })

  it('filters by hospital and keeps the fixed action bar outside the scrolling list', () => {
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)

    fireEvent.click(screen.getByRole('button', { name: '筛选检查记录：全部记录' }))
    const dialog = screen.getByRole('dialog', { name: '筛选检查记录' })
    const scroll = dialog.querySelector<HTMLElement>('.record-filter-scroll')
    const footer = dialog.querySelector<HTMLElement>('.record-filter-footer')
    expect(scroll).toBeInTheDocument()
    expect(footer).toBeInTheDocument()
    expect(scroll).not.toContainElement(footer)

    fireEvent.click(within(dialog).getByRole('tab', { name: '医院' }))
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /历史医院.*1 份记录/ }))
    fireEvent.click(within(dialog).getByRole('button', { name: '完成' }))

    expect(screen.getByText('医院：历史医院')).toBeInTheDocument()
    expect(screen.getByText('显示 1 条')).toBeInTheDocument()
    expect(screen.getByText('CT', { selector: '.record-main strong' })).toBeInTheDocument()
    expect(screen.queryByText('实验室检查', { selector: '.record-main strong' })).not.toBeInTheDocument()
  })

  it('groups records by year, month and day and exposes a date fast scroller', () => {
    const { container } = render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    const page = within(container)

    expect(page.getByText('2026年7月21日')).toBeInTheDocument()
    expect(page.getByText('2026年6月12日')).toBeInTheDocument()
    expect(page.getByText('2025年12月30日')).toBeInTheDocument()
    const scroller = page.getByRole('slider', { name: '按日期快速滑动' })
    expect(scroller).toHaveAttribute('aria-valuemax', '3')
    fireEvent.keyDown(scroller, { key: 'End' })
    expect(scroller).toHaveAttribute('aria-valuetext', '2025-12-30')
    expect(page.getByText('2025/12/30')).toBeInTheDocument()
  })

  it('uses the simplified table, previews images, and confirms deletion twice', async () => {
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    fireEvent.click(document.querySelector('.record-row')!)

    expect(screen.queryByText('OCR')).not.toBeInTheDocument()
    expect(screen.queryByRole('columnheader', { name: '状态' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '关闭' })).not.toBeInTheDocument()
    const editButton = screen.getByRole('button', { name: '编辑报告' })
    expect(editButton).toHaveClass('icon-button')
    expect(within(editButton).queryByText('编辑报告')).not.toBeInTheDocument()
    expect(document.querySelector('.modal-header')).toContainElement(editButton)
    const detailActions = document.querySelector('.record-detail-actions')!
    expect(detailActions).toContainElement(screen.getByRole('button', { name: '删除记录' }))
    expect(detailActions).toContainElement(screen.getByRole('button', { name: '重新识别' }))

    const indicatorRow = screen.getByRole('row', { name: /白细胞计数，偏低/ })
    const cells = within(indicatorRow).getAllByRole('cell')
    expect(indicatorRow).toHaveClass('low')
    expect(cells[0]).toHaveTextContent(/^白细胞计数（g\/L）$/)
    expect(cells[0]).not.toHaveTextContent('白细胞白细胞计数')
    expect(cells[1]).toHaveTextContent(/^4.2偏低$/)
    expect(cells[1]).not.toHaveTextContent('↓')
    expect(cells[1]).not.toHaveTextContent('g/L')
    expect(cells[1].querySelector('.indicator-direction.low')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /放大预览/ }))
    expect(screen.getByRole('dialog', { name: '图片预览' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '关闭图片预览' }))

    fireEvent.click(screen.getByRole('button', { name: '预览 PDF：报告.pdf' }))
    expect(screen.getByRole('dialog', { name: 'PDF 预览' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '关闭 PDF 预览' }))

    fireEvent.click(screen.getByRole('button', { name: '删除记录' }))
    expect(deleteRecordMock).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: '删除检查记录' })).toHaveClass('bottom-sheet')
    expect(screen.getByText('确定删除这份记录吗？')).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog', { name: '删除检查记录' })).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog', { name: '删除检查记录' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '删除记录' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: '删除检查记录' })).getByRole('button', { name: '确认删除' }))
    expect(deleteRecordMock).toHaveBeenCalledWith('1')
  })

  it('opens a requested record detail from the route query', () => {
    render(<MemoryRouter initialEntries={['/records?recordId=1']}><RecordsPage /></MemoryRouter>)

    expect(screen.getByRole('dialog', { name: '实验室检查' })).toBeInTheDocument()
    expect(screen.getByText('测试报告结论')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '实验室检查' })).not.toBeInTheDocument()
  })

  it('returns to the route that opened a linked examination detail', () => {
    render(
      <MemoryRouter
        initialEntries={[
          '/calendar',
          { pathname: '/records', search: '?recordId=1', state: { recordDetailOrigin: '/calendar' } },
        ]}
        initialIndex={1}
      >
        <Routes>
          <Route path="/calendar" element={<h1>病程页面</h1>} />
          <Route path="/records" element={<RecordsPage />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.getByRole('dialog', { name: '实验室检查' })).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByRole('heading', { name: '病程页面' })).toBeInTheDocument()
  })

  it('re-recognizes the current report and replaces the visible detail', async () => {
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    fireEvent.click(document.querySelector('.record-row')!)
    fireEvent.click(screen.getByRole('button', { name: '重新识别' }))

    await waitFor(() => expect(rerecognizeRecordMock).toHaveBeenCalledWith('1'))
    expect(screen.getByText('重新识别后的结论')).toBeInTheDocument()
  })

  it('closes report detail on a left-to-right swipe', () => {
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    fireEvent.click(document.querySelector('.record-row')!)
    const detail = screen.getByRole('dialog', { name: '实验室检查' })

    fireEvent.touchStart(detail, { touches: [{ clientX: 20, clientY: 220 }] })
    fireEvent.touchEnd(detail, { changedTouches: [{ clientX: 150, clientY: 225 }] })

    expect(screen.queryByRole('dialog', { name: '实验室检查' })).not.toBeInTheDocument()
  })

  it('edits report details and indicators', async () => {
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    fireEvent.click(document.querySelector('.record-row')!)
    fireEvent.click(screen.getByRole('button', { name: '编辑报告' }))

    expect(screen.getByRole('dialog', { name: '编辑检查报告' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('医院原报告名称'), { target: { value: '血常规报告' } })
    fireEvent.change(screen.getByLabelText('医院'), { target: { value: '历史医院' } })
    expect(screen.queryByLabelText('指标名称')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '展开指标：白细胞计数' }))
    expect(screen.queryByLabelText('参考下限')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('参考上限')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^异常状态/ })).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('指标名称'), { target: { value: '  白细胞总数  ' } })
    fireEvent.change(screen.getByLabelText('结果（数值或文字）'), { target: { value: '5.6' } })
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }))

    await vi.waitFor(() => expect(saveRecordMock).toHaveBeenCalledTimes(1))
    expect(saveRecordMock.mock.calls[0][0]).toMatchObject({ reportType: '血常规报告', hospital: '历史医院' })
    expect(saveRecordMock.mock.calls[0][0].indicators[0]).toMatchObject({
      rawValue: '5.6', value: 5.6, rawName: '白细胞', normalizedCode: 'WBC', normalizedName: '白细胞总数', abnormalFlag: 'normal',
    })
    expect(screen.getByRole('button', { name: '编辑报告' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '查看指标趋势：白细胞总数' }))
    expect(screen.getByRole('dialog', { name: '白细胞总数趋势' })).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: '编辑报告' }))
    fireEvent.click(screen.getByRole('button', { name: '展开指标：白细胞总数' }))
    expect(screen.getByLabelText('指标名称')).toHaveValue('白细胞总数')
  })

  it('omits duplicate reference units in report details and the editor', () => {
    records.push({
      ...record('unit-reference', '血常规'), sampleDate: '2026-11-02',
      indicators: [{ ...records[0].indicators[0], referenceText: '5–10 (g/L)' }],
    })
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    fireEvent.click(document.querySelector('.record-row')!)
    const row = screen.getByRole('row', { name: /白细胞计数，偏低/ })
    expect(within(row).getAllByRole('cell')[2]).toHaveTextContent(/^5–10$/)
    expect(within(row).getAllByRole('cell')[0]).toHaveTextContent('g/L')
    fireEvent.click(screen.getByRole('button', { name: '编辑报告' }))
    fireEvent.click(screen.getByRole('button', { name: '展开指标：白细胞计数' }))
    expect(screen.getByLabelText('参考范围')).toHaveValue('5–10')
    expect(screen.getByLabelText('单位')).toHaveValue('g/L')
  })

  it('renames custom indicators without changing their history code or original report name', async () => {
    records.push({
      ...record('custom', '血常规'), sampleDate: '2026-08-01',
      indicators: [{
        ...records[0].indicators[0], id: 'custom-indicator', rawName: '原指标',
        normalizedCode: 'CUSTOM_ORIGINAL', normalizedName: '原显示名称',
      }],
    })
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    fireEvent.click(document.querySelector('.record-row')!)
    fireEvent.click(screen.getByRole('button', { name: '编辑报告' }))
    fireEvent.click(screen.getByRole('button', { name: '展开指标：原显示名称' }))
    fireEvent.change(screen.getByLabelText('指标名称'), { target: { value: '更正后的名称' } })
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(saveRecordMock).toHaveBeenCalledTimes(1))
    expect(saveRecordMock.mock.calls[0][0].indicators[0]).toMatchObject({
      rawName: '原指标', normalizedCode: 'CUSTOM_ORIGINAL', normalizedName: '更正后的名称',
    })
    expect(screen.getByRole('button', { name: '查看指标趋势：更正后的名称' })).toBeInTheDocument()
  })

  it('saves a newly named indicator and rejects blank names', async () => {
    render(<MemoryRouter initialEntries={['/records?recordId=2']}><RecordsPage /></MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: '编辑报告' }))
    fireEvent.click(screen.getByRole('button', { name: '添加指标' }))
    fireEvent.change(screen.getByLabelText('指标名称'), { target: { value: '   ' } })
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }))
    expect(screen.getByRole('alert')).toHaveTextContent('请填写每一项指标的名称')
    expect(saveRecordMock).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('指标名称'), { target: { value: '自定义检查项' } })
    fireEvent.change(screen.getByLabelText('结果（数值或文字）'), { target: { value: '12' } })
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(saveRecordMock).toHaveBeenCalledTimes(1))
    expect(saveRecordMock.mock.calls[0][0].indicators[0]).toMatchObject({
      rawName: '自定义检查项', normalizedName: '自定义检查项', normalizedCode: 'CUSTOM_自定义检查项', value: 12,
    })
  })

  it('honors an explicitly corrected standard indicator instead of reverting to the raw-name alias', async () => {
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    fireEvent.click(document.querySelector('.record-row')!)
    fireEvent.click(screen.getByRole('button', { name: '编辑报告' }))
    fireEvent.click(screen.getByRole('button', { name: '展开指标：白细胞计数' }))
    fireEvent.click(screen.getByText('调整图表归类'))
    fireEvent.click(screen.getByRole('button', { name: '图表归类：白细胞计数' }))
    fireEvent.click(screen.getByRole('radio', { name: /^血红蛋白/ }))
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(saveRecordMock).toHaveBeenCalledTimes(1))
    expect(saveRecordMock.mock.calls[0][0].indicators[0]).toMatchObject({
      rawName: '白细胞', normalizedCode: 'HGB', normalizedName: '血红蛋白',
    })
  })

  it('moves import out of the main navigation and keeps it on the records page', () => {
    render(<MemoryRouter initialEntries={['/records']}><App /></MemoryRouter>)
    const navigation = screen.getByRole('navigation', { name: '主导航' })
    const links = within(navigation).getAllByRole('link')
    expect(links).toHaveLength(7)
    expect(links.map((link) => link.textContent)).toEqual(['方案', '检查', '时间线', '病程', '图表', '报销', '设置'])
    expect(within(navigation).getByRole('link', { name: '方案' })).toHaveAttribute('href', '/chemotherapy-templates')
    expect(within(navigation).getByRole('link', { name: '检查' })).toHaveClass('active')
    expect(within(navigation).queryByRole('link', { name: '导入' })).not.toBeInTheDocument()
    expect(screen.getByRole('main').querySelector('a[href="/import"]')).toBeInTheDocument()
  })

  it('animates bottom navigation according to page order', () => {
    const { container } = render(<MemoryRouter initialEntries={['/records']}><App /></MemoryRouter>)
    const navigation = within(container).getByRole('navigation', { name: '主导航' })
    const main = within(container).getByRole('main')
    const selection = navigation.querySelector('.nav-selection')

    expect(selection).toHaveClass('nav-selection-1')
    fireEvent.click(within(navigation).getByRole('link', { name: '病程' }))
    expect(main.querySelector('.page-transition')).toHaveClass('page-transition-forward')
    expect(selection).toHaveClass('nav-selection-3')

    fireEvent.click(within(navigation).getByRole('link', { name: '检查' }))
    expect(main.querySelector('.page-transition')).toHaveClass('page-transition-backward')
    expect(selection).toHaveClass('nav-selection-1')
    expect(navigation.querySelectorAll('.nav-item.active')).toHaveLength(1)

    fireEvent.click(within(navigation).getByRole('link', { name: '方案' }))
    expect(main.querySelector('.page-transition')).toHaveClass('page-transition-backward')
    expect(selection).toHaveClass('nav-selection-0')
  })

  it('toggles compact inline advanced filters and syncs active chips in browser mode', () => {
    const spy = vi.spyOn(browserCloudProfile, 'getBrowserCloudProfile').mockReturnValue({
      endpoint: 'https://sync.example.test',
      username: 'demo',
    })
    try {
      render(<MemoryRouter><RecordsPage /></MemoryRouter>)
      const toggle = screen.getByRole('button', { name: /更多筛选/ })
      expect(toggle).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByRole('region', { name: '更多筛选条件' })).not.toBeInTheDocument()

      fireEvent.click(toggle)
      expect(toggle).toHaveAttribute('aria-expanded', 'true')
      const region = screen.getByRole('region', { name: '更多筛选条件' })
      expect(within(region).queryByLabelText('科室')).not.toBeInTheDocument()

      fireEvent.change(within(region).getByLabelText('文件'), { target: { value: 'attached' } })
      expect(screen.getByText('显示 1 条')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '移除文件筛选：有附件' })).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: '移除文件筛选：有附件' }))
      expect(screen.getByText('显示 4 条')).toBeInTheDocument()
    } finally {
      spy.mockRestore()
    }
  })

  it('shows up/down direction arrows only for indicators outside the reference range', () => {
    records.push({
      ...record('arrows', '血常规'),
      sampleDate: '2026-12-21',
      indicators: [
        { id: 'i-high', rawName: '平均红细胞体积', normalizedCode: 'MCV', normalizedName: '平均红细胞体积', value: 94.9, rawValue: '94.9', unit: 'fL', referenceLow: 76, referenceHigh: 88, referenceText: '76.0–88.0', abnormalFlag: 'high' },
        { id: 'i-low', rawName: '淋巴细胞百分比', normalizedCode: 'LYM%', normalizedName: '淋巴细胞百分比', value: 9.3, rawValue: '9.3', unit: '%', referenceLow: 26, referenceHigh: 67, referenceText: '26.0–67.0', abnormalFlag: 'low' },
        { id: 'i-ok', rawName: '白细胞计数', normalizedCode: 'WBC', normalizedName: '白细胞计数', value: 4.94, rawValue: '4.94', unit: '10^9/L', referenceLow: 4.9, referenceHigh: 12.7, referenceText: '4.90–12.70', abnormalFlag: 'normal' },
      ],
    })
    render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    fireEvent.click(document.querySelector('.record-row')!)

    expect(screen.getByRole('row', { name: /平均红细胞体积，偏高/ }).querySelector('.indicator-direction.high')).toBeInTheDocument()
    expect(screen.getByRole('row', { name: /淋巴细胞百分比，偏低/ }).querySelector('.indicator-direction.low')).toBeInTheDocument()
    expect(screen.getByRole('row', { name: /白细胞计数，正常/ }).querySelector('.indicator-direction')).not.toBeInTheDocument()
  })

  it('triggers cloud sync on pull-to-refresh and shows a progress bar while syncing', () => {
    cloudMockState.available = true
    const { rerender } = render(<MemoryRouter><RecordsPage /></MemoryRouter>)
    const shell = document.querySelector('.records-page-shell')!
    expect(screen.queryByRole('button', { name: '从云端刷新检查记录' })).not.toBeInTheDocument()

    // Short pull does not trigger sync
    fireEvent.touchStart(shell, { touches: [{ clientX: 120, clientY: 10 }] })
    fireEvent.touchMove(shell, { touches: [{ clientX: 120, clientY: 60 }] })
    fireEvent.touchEnd(shell)
    expect(syncCloudNowMock).not.toHaveBeenCalled()

    // Horizontal swipe does not trigger pull-to-refresh
    fireEvent.touchStart(shell, { touches: [{ clientX: 200, clientY: 20 }] })
    fireEvent.touchMove(shell, { touches: [{ clientX: 40, clientY: 40 }] })
    fireEvent.touchEnd(shell)
    expect(syncCloudNowMock).not.toHaveBeenCalled()

    // Pull past threshold triggers cloud refresh
    fireEvent.touchStart(shell, { touches: [{ clientX: 120, clientY: 10 }] })
    fireEvent.touchMove(shell, { touches: [{ clientX: 120, clientY: 160 }] })
    expect(screen.getByText('松开立即同步最新记录')).toBeInTheDocument()
    fireEvent.touchEnd(shell)
    expect(syncCloudNowMock).toHaveBeenCalledWith({ silent: false })

    // Live progress bar renders while syncing
    cloudMockState.syncing = true
    cloudMockState.progress = { message: '正在合并到本机', detail: '累计 300 条记录与附件索引', count: { done: 300, total: 810 } }
    rerender(<MemoryRouter><RecordsPage /></MemoryRouter>)
    expect(screen.getByRole('progressbar', { name: '正在合并到本机' })).toHaveAttribute('value', '300')
    expect(screen.getByRole('status')).toHaveTextContent('37%')
  })

  it('merges MRI and advanced filter shortcuts into the toolbar and animates the desktop detail drawer open and closed', () => {
    vi.useFakeTimers()
    records.push({ ...record('mri-inline', '核磁共振检查'), sampleDate: '2026-12-22', reportType: '核磁共振检查' })
    const profileSpy = vi.spyOn(browserCloudProfile, 'getBrowserCloudProfile').mockReturnValue({
      endpoint: 'https://sync.example.test',
      username: 'demo',
    })
    const originalMatchMedia = window.matchMedia
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(min-width: 1280px)',
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
    try {
      render(<MemoryRouter><RecordsPage /></MemoryRouter>)
      const toolbar = document.querySelector('.records-toolbar')!
      expect(toolbar).not.toContainElement(screen.queryByRole('button', { name: /核磁影像/ }))
      expect(toolbar).toContainElement(screen.getByRole('button', { name: /更多筛选/ }))

      const split = document.querySelector('.browser-records-split')!
      expect(split).not.toHaveClass('detail-open')
      fireEvent.click(document.querySelector('.record-row')!)

      expect(split).toHaveClass('detail-open')
      const detail = document.querySelector('.browser-records-detail')!
      expect(detail).toHaveClass('open')
      expect(detail.querySelector('.detail-pane-actions')).toContainElement(screen.getByRole('button', { name: '编辑报告' }))
      expect(detail.querySelector('.detail-pane-actions')).toContainElement(screen.getByRole('button', { name: '关闭详情' }))

      fireEvent.click(screen.getByRole('button', { name: '关闭详情' }))
      expect(split).not.toHaveClass('detail-open')
      expect(document.querySelector('.browser-records-detail')).toHaveClass('closing')

      act(() => { vi.advanceTimersByTime(260) })
      expect(document.querySelector('.browser-records-detail')).not.toBeInTheDocument()
    } finally {
      window.matchMedia = originalMatchMedia
      profileSpy.mockRestore()
      vi.useRealTimers()
    }
  })
})
