export interface DicomFrame {
  pixels: Uint8ClampedArray
  width: number
  height: number
  frameCount: number
  windowCenter: number
  windowWidth: number
}

const LONG_VALUE_REPRESENTATIONS = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'UC', 'UR', 'UT', 'UN'])
const EXPLICIT_LITTLE_ENDIAN = '1.2.840.10008.1.2.1'
const IMPLICIT_LITTLE_ENDIAN = '1.2.840.10008.1.2'
const JPEG_LOSSLESS = '1.2.840.10008.1.2.4.70'

interface ElementHeader {
  group: number
  element: number
  valueOffset: number
  valueLength: number
  nextOffset: number
  vr: string
}

function skipUndefinedItem(view: DataView, offset: number, explicit: boolean): number {
  while (offset + 8 <= view.byteLength) {
    if (view.getUint16(offset, true) === 0xfffe && view.getUint16(offset + 2, true) === 0xe00d) {
      return offset + 8
    }
    offset = readElement(view, offset, explicit).nextOffset
  }
  throw new Error('DICOM 序列项目没有结束标记')
}

function skipUndefinedSequence(view: DataView, offset: number, explicit: boolean): number {
  while (offset + 8 <= view.byteLength) {
    if (view.getUint16(offset, true) === 0xfffe) {
      const element = view.getUint16(offset + 2, true)
      const length = view.getUint32(offset + 4, true)
      if (element === 0xe0dd) return offset + 8
      if (element === 0xe000) {
        offset += 8
        offset = length === 0xffffffff ? skipUndefinedItem(view, offset, explicit) : offset + length
        continue
      }
    }
    offset = readElement(view, offset, explicit).nextOffset
  }
  throw new Error('DICOM 序列没有结束标记')
}

function readElement(view: DataView, offset: number, explicit: boolean): ElementHeader {
  if (offset + 8 > view.byteLength) throw new Error('DICOM 文件在像素数据前意外结束')
  const group = view.getUint16(offset, true)
  const element = view.getUint16(offset + 2, true)
  let vr = ''
  let valueLength: number
  let valueOffset: number
  if (explicit) {
    vr = String.fromCharCode(view.getUint8(offset + 4), view.getUint8(offset + 5))
    if (!/^[A-Z]{2}$/.test(vr)) throw new Error('不支持的 DICOM 显式 VR 编码')
    if (LONG_VALUE_REPRESENTATIONS.has(vr)) {
      if (offset + 12 > view.byteLength) throw new Error('DICOM 元素长度字段不完整')
      valueLength = view.getUint32(offset + 8, true)
      valueOffset = offset + 12
    } else {
      valueLength = view.getUint16(offset + 6, true)
      valueOffset = offset + 8
    }
  } else {
    valueLength = view.getUint32(offset + 4, true)
    valueOffset = offset + 8
  }
  if (valueLength === 0xffffffff) {
    if (vr === 'SQ') {
      valueLength = skipUndefinedSequence(view, valueOffset, explicit) - valueOffset
    } else {
      throw new Error('不支持封装或未定义长度的 DICOM 像素数据')
    }
  }
  if (valueOffset + valueLength > view.byteLength) throw new Error('DICOM 元素超出文件范围')
  return { group, element, valueOffset, valueLength, nextOffset: valueOffset + valueLength, vr }
}

function elementText(bytes: Uint8Array, element: ElementHeader) {
  return new TextDecoder().decode(bytes.subarray(element.valueOffset, element.nextOffset)).replace(/[\0 ]+$/g, '').trim()
}

function elementNumber(view: DataView, bytes: Uint8Array, element: ElementHeader, fallback = 0) {
  if (element.vr === 'US' && element.valueLength >= 2) return view.getUint16(element.valueOffset, true)
  if (element.vr === 'SS' && element.valueLength >= 2) return view.getInt16(element.valueOffset, true)
  const value = Number.parseFloat(elementText(bytes, element).split('\\')[0])
  return Number.isFinite(value) ? value : fallback
}

function isDicomPreamble(bytes: Uint8Array) {
  return bytes.length >= 132
    && bytes[128] === 0x44
    && bytes[129] === 0x49
    && bytes[130] === 0x43
    && bytes[131] === 0x4d
}

function encapsulatedFrame(view: DataView, bytes: Uint8Array, offset: number, count: number, index: number): Uint8Array {
  const item = (at: number, tag: number) => {
    if (at + 8 > bytes.length || view.getUint16(at, true) !== 0xfffe || view.getUint16(at + 2, true) !== tag) {
      throw new Error('DICOM 封装像素数据项目无效')
    }
    const length = view.getUint32(at + 4, true)
    if (length === 0xffffffff || length > bytes.length - at - 8) throw new Error('DICOM 封装像素数据长度无效')
    return length
  }
  const tableLength = item(offset, 0xe000)
  if (tableLength % 4) throw new Error('DICOM 帧偏移表无效')
  const offsets = Array.from({ length: tableLength / 4 }, (_, i) => view.getUint32(offset + 8 + i * 4, true))
  offset += 8 + tableLength
  const fragments: { position: number; data: Uint8Array }[] = []
  let position = 0
  while (offset + 8 <= bytes.length && view.getUint16(offset + 2, true) !== 0xe0dd) {
    const length = item(offset, 0xe000)
    if (!length) throw new Error('DICOM 封装像素数据片段为空')
    fragments.push({ position, data: bytes.subarray(offset + 8, offset + 8 + length) })
    position += 8 + length
    offset += 8 + length
  }
  if (item(offset, 0xe0dd) !== 0 || !fragments.length) throw new Error('DICOM 封装像素数据没有结束标记')
  if (offset + 8 !== bytes.length) throw new Error('DICOM 封装像素数据后存在多余内容')
  if (!offsets.length && count !== 1) throw new Error('多帧 DICOM 缺少基本偏移表，无法确定帧边界')
  if (offsets.length && (offsets.length !== count || offsets[0] !== 0
    || offsets.some((value, i) => i > 0 && value <= offsets[i - 1]
      || !fragments.some((fragment) => fragment.position === value)))) {
    throw new Error('DICOM 帧偏移表无效')
  }
  const start = offsets[index] ?? 0
  const parts = fragments.filter((fragment) => fragment.position >= start
    && fragment.position < (offsets[index + 1] ?? position))
  const frame = new Uint8Array(parts.reduce((size, part) => size + part.data.length, 0))
  let at = 0
  for (const part of parts) { frame.set(part.data, at); at += part.data.length }
  return frame
}

export function renderDicomFrame(source: ArrayBuffer, frameIndex = 0, window?: { center: number; width: number }): DicomFrame {
  const bytes = new Uint8Array(source)
  const view = new DataView(source)
  let offset = isDicomPreamble(bytes) ? 132 : 0
  let transferSyntax = ''
  let explicit = true

  while (offset + 8 <= bytes.length && view.getUint16(offset, true) === 0x0002) {
    const element = readElement(view, offset, true)
    if (element.element === 0x0010) transferSyntax = elementText(bytes, element)
    offset = element.nextOffset
  }
  if (transferSyntax === IMPLICIT_LITTLE_ENDIAN) explicit = false
  else if (transferSyntax && transferSyntax !== EXPLICIT_LITTLE_ENDIAN && transferSyntax !== JPEG_LOSSLESS) {
    throw new Error('当前阅片器不支持此 DICOM 传输语法')
  } else if (!transferSyntax && offset + 6 <= bytes.length) {
    const firstVr = String.fromCharCode(bytes[offset + 4], bytes[offset + 5])
    explicit = /^[A-Z]{2}$/.test(firstVr)
  }

  let rows = 0
  let columns = 0
  let bitsAllocated = 0
  let bitsStored = 0
  let highBit = -1
  let signed = false
  let frameCount = 1
  let samplesPerPixel = 1
  let photometric = ''
  let slope = 1
  let intercept = 0
  let center: number | undefined
  let width: number | undefined
  let pixelOffset = -1
  let pixelLength = 0
  let encapsulated = false

  while (offset + 8 <= bytes.length) {
    if (transferSyntax === JPEG_LOSSLESS && view.getUint16(offset, true) === 0x7fe0
      && view.getUint16(offset + 2, true) === 0x0010 && view.getUint32(offset + 8, true) === 0xffffffff) {
      if (String.fromCharCode(bytes[offset + 4], bytes[offset + 5]) !== 'OB') throw new Error('DICOM 压缩像素数据格式无效')
      pixelOffset = offset + 12
      encapsulated = true
      break
    }
    const element = readElement(view, offset, explicit)
    const key = `${element.group.toString(16).padStart(4, '0')},${element.element.toString(16).padStart(4, '0')}`
    switch (key) {
      case '0028,0002': samplesPerPixel = elementNumber(view, bytes, element, samplesPerPixel); break
      case '0028,0004': photometric = elementText(bytes, element); break
      case '0028,0008': frameCount = Math.max(1, Number.parseInt(elementText(bytes, element), 10) || 1); break
      case '0028,0010': rows = elementNumber(view, bytes, element); break
      case '0028,0011': columns = elementNumber(view, bytes, element); break
      case '0028,0100': bitsAllocated = elementNumber(view, bytes, element); break
      case '0028,0101': bitsStored = elementNumber(view, bytes, element); break
      case '0028,0102': highBit = elementNumber(view, bytes, element); break
      case '0028,0103': signed = elementNumber(view, bytes, element) === 1; break
      case '0028,1050': center = elementNumber(view, bytes, element); break
      case '0028,1051': width = elementNumber(view, bytes, element); break
      case '0028,1052': intercept = elementNumber(view, bytes, element, intercept); break
      case '0028,1053': slope = elementNumber(view, bytes, element, slope); break
      case '7fe0,0010':
        pixelOffset = element.valueOffset
        pixelLength = element.valueLength
        offset = bytes.length
        continue
    }
    offset = element.nextOffset
  }

  if (pixelOffset < 0 || !rows || !columns) throw new Error('DICOM 中没有可显示的图像像素数据')
  if (transferSyntax === JPEG_LOSSLESS && !encapsulated) throw new Error('DICOM JPEG Lossless 像素数据未封装')
  if (photometric !== 'MONOCHROME1' && photometric !== 'MONOCHROME2') throw new Error('当前阅片器仅支持单通道灰度 DICOM 图像')
  if (samplesPerPixel !== 1 || ![8, 16].includes(bitsAllocated)) {
    throw new Error('当前阅片器支持 8 位或 16 位单通道 DICOM 图像')
  }
  if (frameCount > 1 && (!Number.isSafeInteger(frameCount) || frameCount > 10000)) {
    throw new Error('DICOM 帧数无效')
  }
  const pixelsPerFrame = rows * columns
  const bytesPerSample = bitsAllocated / 8
  const frameBytes = pixelsPerFrame * bytesPerSample
  if (!Number.isSafeInteger(pixelsPerFrame) || pixelsPerFrame < 1 || pixelsPerFrame > 16_000_000
    || !encapsulated && frameBytes * frameCount > pixelLength) {
    throw new Error('DICOM 像素数据长度与图像尺寸不匹配')
  }
  if (!Number.isInteger(frameIndex) || frameIndex < 0 || frameIndex >= frameCount) {
    throw new Error('DICOM 帧超出范围')
  }
  const storedBits = bitsStored || bitsAllocated
  const effectiveHighBit = highBit < 0 ? storedBits - 1 : highBit
  if (!Number.isInteger(storedBits) || storedBits < 1 || storedBits > bitsAllocated
    || effectiveHighBit < storedBits - 1 || effectiveHighBit >= bitsAllocated) throw new Error('DICOM 像素位数无效')
  const shift = encapsulated ? 0 : Math.max(0, effectiveHighBit + 1 - storedBits)
  const mask = 2 ** storedBits - 1
  let sampleView = view
  let start = pixelOffset + frameIndex * frameBytes
  if (encapsulated) {
    const jpeg = encapsulatedFrame(view, bytes, pixelOffset, frameCount, frameIndex)
    try {
      const decoder = new Decoder()
      const decoded: ArrayBuffer = decoder.decompress(jpeg.slice().buffer)
      if (decoder.frame.dimX !== columns || decoder.frame.dimY !== rows
        || decoder.frame.numComp !== 1 || decoder.frame.precision !== storedBits
        || decoded.byteLength !== frameBytes) throw new Error('JPEG 图像尺寸或精度不匹配')
      sampleView = new DataView(decoded)
      start = 0
    } catch {
      throw new Error('无法解码此 DICOM JPEG Lossless 灰度图像')
    }
  }
  const scaledValues = new Float64Array(pixelsPerFrame)
  let minimum = Number.POSITIVE_INFINITY
  let maximum = Number.NEGATIVE_INFINITY
  for (let index = 0; index < pixelsPerFrame; index += 1) {
    const sampleOffset = start + index * bytesPerSample
    let value = bitsAllocated === 8
      ? signed ? sampleView.getInt8(sampleOffset) : sampleView.getUint8(sampleOffset)
      : signed
        ? sampleView.getInt16(sampleOffset, true)
        : sampleView.getUint16(sampleOffset, true)
    if (signed && shift) value >>= shift
    else value = Math.floor(value / 2 ** shift)
    if (bitsStored < bitsAllocated) {
      value &= mask
      if (signed && value >= 2 ** (storedBits - 1)) value -= 2 ** storedBits
    }
    value = value * slope + intercept
    scaledValues[index] = value
    minimum = Math.min(minimum, value)
    maximum = Math.max(maximum, value)
  }

  const windowCenter = window?.center ?? center ?? (minimum + maximum) / 2
  const windowWidth = window?.width ?? width ?? Math.max(1, maximum - minimum)
  const pixels = new Uint8ClampedArray(pixelsPerFrame * 4)
  for (let index = 0; index < pixelsPerFrame; index += 1) {
    const value = scaledValues[index]
    let gray = windowWidth <= 1
      ? value <= windowCenter - 0.5 ? 0 : 255
      : Math.max(0, Math.min(255, ((value - (windowCenter - 0.5)) / (windowWidth - 1) + 0.5) * 255))
    if (photometric === 'MONOCHROME1') gray = 255 - gray
    pixels.set([gray, gray, gray, 255], index * 4)
  }
  return { pixels, width: columns, height: rows, frameCount, windowCenter, windowWidth }
}
// The published 2.1.2 package declares a types path but does not ship its declaration file.
// @ts-expect-error jpeg-lossless-decoder-js has no published declarations
import { Decoder } from 'jpeg-lossless-decoder-js'
