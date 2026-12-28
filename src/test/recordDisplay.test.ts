import { describe, expect, it } from 'vitest'
import { flagLabel, indicatorDirection, indicatorRangeFlag, referenceRangeText, resultText } from '../services/recordDisplay'
import type { AbnormalFlag, LabIndicator } from '../types'

const indicator: LabIndicator = {
  id: 'wbc', rawName: 'WBC', normalizedCode: 'WBC', normalizedName: '白细胞计数',
  value: 4, rawValue: '', unit: '10^9/L', referenceLow: 3.5, referenceHigh: 9.5,
  referenceText: '3.5–9.5', abnormalFlag: 'unknown',
}

describe('indicator result display', () => {
  it.each<{ changes: Partial<LabIndicator>; expected: AbnormalFlag }>([
    { changes: { value: 3.2, abnormalFlag: 'normal' }, expected: 'low' },
    { changes: { value: 10, abnormalFlag: 'normal' }, expected: 'high' },
    { changes: { value: 3.5, abnormalFlag: 'low' }, expected: 'normal' },
    { changes: { value: 9.5, abnormalFlag: 'high' }, expected: 'normal' },
    { changes: { value: 4 }, expected: 'normal' },
    { changes: { value: 0, referenceLow: 0, referenceHigh: 0 }, expected: 'normal' },
    { changes: { value: -1, referenceLow: 0, referenceHigh: null }, expected: 'low' },
    { changes: { value: 1, referenceLow: null, referenceHigh: 0 }, expected: 'high' },
    { changes: { referenceLow: null, referenceHigh: null, abnormalFlag: 'high' }, expected: 'high' },
    { changes: { referenceLow: null, referenceHigh: null, abnormalFlag: 'low' }, expected: 'low' },
    { changes: { referenceLow: null, referenceHigh: null }, expected: 'unknown' },
    { changes: { value: null }, expected: 'unknown' },
    { changes: { referenceLow: null, value: 4 }, expected: 'unknown' },
    { changes: { value: 1, abnormalFlag: 'critical' }, expected: 'critical' },
  ])('uses reference bounds without losing report-only or critical flags: $changes', ({ changes, expected }) => {
    expect(indicatorRangeFlag({ ...indicator, ...changes })).toBe(expected)
  })

  it.each<{ changes: Partial<LabIndicator>; expected: 'high' | 'low' | null }>([
    { changes: { value: 94.9, referenceLow: 76, referenceHigh: 88, abnormalFlag: 'high' }, expected: 'high' },
    { changes: { value: 9.3, referenceLow: 26, referenceHigh: 67, abnormalFlag: 'low' }, expected: 'low' },
    { changes: { value: 4.94, referenceLow: 4.9, referenceHigh: 12.7, abnormalFlag: 'normal' }, expected: null },
    { changes: { value: 1.0, referenceLow: 3.5, referenceHigh: 9.5, abnormalFlag: 'critical' }, expected: 'low' },
    { changes: { value: 25, referenceLow: 3.5, referenceHigh: 9.5, abnormalFlag: 'critical' }, expected: 'high' },
    { changes: { value: null, referenceLow: null, referenceHigh: null, abnormalFlag: 'high' }, expected: 'high' },
    { changes: { value: null, referenceLow: null, referenceHigh: null, abnormalFlag: 'low' }, expected: 'low' },
    { changes: { value: null, referenceLow: null, referenceHigh: null, abnormalFlag: 'unknown' }, expected: null },
  ])('derives up/down arrow direction from range and report flags: $changes', ({ changes, expected }) => {
    expect(indicatorDirection({ ...indicator, ...changes })).toBe(expected)
  })

  it.each([
    ['high', '偏高'], ['low', '偏低'], ['critical', '危急'], ['normal', '正常'], ['unknown', ''],
  ] as const)('labels %s without relying on color alone', (flag, label) => {
    expect(flagLabel(flag)).toBe(label)
  })

  it('preserves reported precision and removes duplicate units and arrows', () => {
    expect(resultText({ ...indicator, rawValue: '4.00 10^9/L ↑' })).toBe('4.00')
    expect(resultText({ ...indicator, rawValue: '<0.01 L' })).toBe('<0.01')
    expect(resultText({ ...indicator, value: 0 })).toBe('0')
  })

  it('omits redundant reference units without removing differing unit scales or descriptive qualifiers', () => {
    expect(referenceRangeText({ ...indicator, referenceText: '3.50–9.50 10^9/L' })).toBe('3.50–9.50')
    expect(referenceRangeText({ ...indicator, referenceText: '成人：3.5–9.5（10^9/L）' })).toBe('成人：3.5–9.5')
    expect(referenceRangeText({ ...indicator, unit: 'mmol/L', referenceText: '≤1.00mmol/L' })).toBe('≤1.00')
    expect(referenceRangeText({ ...indicator, unit: 'g/L', referenceText: '1–2 mg/L' })).toBe('1–2 mg/L')
    expect(referenceRangeText({ ...indicator, unit: 'mIU/mL', referenceText: '1–2 MIU/mL' })).toBe('1–2 MIU/mL')
    expect(referenceRangeText({ ...indicator, referenceText: '', referenceLow: null, referenceHigh: 5 })).toBe('≤5')
  })
})
