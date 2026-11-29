import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { renderDicomFrame } from '../services/dicom'

function explicitElement(group: number, element: number, vr: string, value: Uint8Array) {
  const longVr = ['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'UC', 'UR', 'UT', 'UN'].includes(vr)
  const headerSize = longVr ? 12 : 8
  const buffer = new ArrayBuffer(headerSize + value.length)
  const view = new DataView(buffer)
  view.setUint16(0, group, true)
  view.setUint16(2, element, true)
  view.setUint8(4, vr.charCodeAt(0))
  view.setUint8(5, vr.charCodeAt(1))
  if (longVr) view.setUint32(8, value.length, true)
  else view.setUint16(6, value.length, true)
  new Uint8Array(buffer).set(value, headerSize)
  return new Uint8Array(buffer)
}

function us(value: number) {
  const buffer = new ArrayBuffer(2)
  new DataView(buffer).setUint16(0, value, true)
  return new Uint8Array(buffer)
}

function text(value: string) {
  return new TextEncoder().encode(value)
}

function undefinedSequence() {
  const sequence = new Uint8Array(12)
  const view = new DataView(sequence.buffer)
  view.setUint16(0, 0x0008, true)
  view.setUint16(2, 0x1111, true)
  view.setUint8(4, 0x53)
  view.setUint8(5, 0x51)
  view.setUint32(8, 0xffffffff, true)
  const item = new Uint8Array(8)
  const itemView = new DataView(item.buffer)
  itemView.setUint16(0, 0xfffe, true)
  itemView.setUint16(2, 0xe000, true)
  itemView.setUint32(4, 0xffffffff, true)
  const itemEnd = new Uint8Array(8)
  const itemEndView = new DataView(itemEnd.buffer)
  itemEndView.setUint16(0, 0xfffe, true)
  itemEndView.setUint16(2, 0xe00d, true)
  const sequenceEnd = new Uint8Array(8)
  const sequenceEndView = new DataView(sequenceEnd.buffer)
  sequenceEndView.setUint16(0, 0xfffe, true)
  sequenceEndView.setUint16(2, 0xe0dd, true)
  return join(sequence, item, explicitElement(0x0008, 0x1150, 'UI', text('1.2.3')), itemEnd, sequenceEnd)
}

function join(...parts: Uint8Array[]) {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0))
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.length
  }
  return result.buffer
}

function item(tag: number, value: Uint8Array) {
  const result = new Uint8Array(8 + value.length)
  const view = new DataView(result.buffer)
  view.setUint16(0, 0xfffe, true)
  view.setUint16(2, tag, true)
  view.setUint32(4, value.length, true)
  result.set(value, 8)
  return result
}

function jpegDicom(offsets: number[] = [], split = false, sixteenBit = false) {
  // Public, pinned decoder-package fixture; only its JPEG bitstream is used.
  const fixture = readFileSync(resolve('node_modules', 'jpeg-lossless-decoder-js', 'tests', 'data',
    sixteenBit ? 'jpeg_lossless_sel1.dcm' : 'jpeg_lossless_sel1-8bit.dcm'))
  const jpeg = new Uint8Array(fixture.subarray(sixteenBit ? 1848 : 1070, sixteenBit ? 50675 : 1070 + 74137))
  const first = split ? jpeg.subarray(0, 37000) : jpeg
  const second = split ? jpeg.subarray(37000) : new Uint8Array()
  const table = new Uint8Array(offsets.length * 4)
  offsets.forEach((value, i) => new DataView(table.buffer).setUint32(i * 4, value, true))
  const pixelHeader = new Uint8Array(12)
  const header = new DataView(pixelHeader.buffer)
  header.setUint16(0, 0x7fe0, true)
  header.setUint16(2, 0x0010, true)
  pixelHeader.set(text('OB'), 4)
  header.setUint32(8, 0xffffffff, true)
  return join(
    explicitElement(0x0002, 0x0010, 'UI', text('1.2.840.10008.1.2.4.70\0')),
    explicitElement(0x0028, 0x0002, 'US', us(1)),
    explicitElement(0x0028, 0x0004, 'CS', text('MONOCHROME2')),
    explicitElement(0x0028, 0x0008, 'IS', text(String(offsets.length || 1))),
    explicitElement(0x0028, 0x0010, 'US', us(sixteenBit ? 256 : 512)),
    explicitElement(0x0028, 0x0011, 'US', us(sixteenBit ? 256 : 512)),
    explicitElement(0x0028, 0x0100, 'US', us(sixteenBit ? 16 : 8)),
    explicitElement(0x0028, 0x0101, 'US', us(sixteenBit ? 16 : 8)),
    explicitElement(0x0028, 0x0102, 'US', us(sixteenBit ? 15 : 7)),
    explicitElement(0x0028, 0x0103, 'US', us(0)),
    pixelHeader, item(0xe000, table), item(0xe000, first),
    ...(split ? [item(0xe000, second)] : []),
    ...(offsets.length > 1 ? [item(0xe000, jpeg)] : []),
    item(0xe0dd, new Uint8Array()),
  )
}

describe('DICOM rendering', () => {
  it('renders uncompressed 8-bit grayscale pixels with the default window', () => {
    const bytes = join(
      new Uint8Array(undefinedSequence()),
      explicitElement(0x0028, 0x0002, 'US', us(1)),
      explicitElement(0x0028, 0x0004, 'CS', text('MONOCHROME2')),
      explicitElement(0x0028, 0x0010, 'US', us(1)),
      explicitElement(0x0028, 0x0011, 'US', us(2)),
      explicitElement(0x0028, 0x0100, 'US', us(8)),
      explicitElement(0x0028, 0x0101, 'US', us(8)),
      explicitElement(0x0028, 0x0102, 'US', us(7)),
      explicitElement(0x0028, 0x0103, 'US', us(0)),
      explicitElement(0x7fe0, 0x0010, 'OW', new Uint8Array([0, 255])),
    )

    const frame = renderDicomFrame(bytes)
    expect(frame).toMatchObject({ width: 2, height: 1, frameCount: 1 })
    expect([...frame.pixels]).toEqual([0, 0, 0, 255, 255, 255, 255, 255])
  })

  it('decodes JPEG Lossless from multiple fragments with an empty offset table', () => {
    const frame = renderDicomFrame(jpegDicom([], true))
    expect(frame).toMatchObject({ width: 512, height: 512, frameCount: 1 })
    expect(frame.pixels.length).toBe(512 * 512 * 4)
    expect(frame.pixels[3]).toBe(255)
    expect(new Set(frame.pixels.filter((_, i) => i % 4 === 0)).size).toBeGreaterThan(1)
  })

  it('uses the Basic Offset Table to select an encapsulated frame', () => {
    const secondOffset = 8 + 37000 + 8 + (74137 - 37000)
    const frame = renderDicomFrame(jpegDicom([0, secondOffset], true), 1)
    expect(frame.frameCount).toBe(2)
    expect(frame.pixels.length).toBe(512 * 512 * 4)
  })

  it('decodes 16-bit JPEG Lossless without losing the high byte', () => {
    const frame = renderDicomFrame(jpegDicom([], false, true))
    expect(frame).toMatchObject({ width: 256, height: 256 })
    expect(new Set(frame.pixels.filter((_, i) => i % 4 === 0)).size).toBeGreaterThan(1)
  })

  it('rejects invalid frame offsets instead of guessing JPEG boundaries', () => {
    expect(() => renderDicomFrame(jpegDicom([0, 2], true), 1)).toThrow('帧偏移表')
  })
})
