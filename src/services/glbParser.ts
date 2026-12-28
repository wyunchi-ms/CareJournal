import { Mri3dProtocolError, type DecodedMri3dMesh } from './mri3dProtocol'

const GLB_MAGIC = 0x46546c67 // 'glTF'
const GLB_VERSION = 2
const CHUNK_JSON = 0x4e4f534a // 'JSON'
const CHUNK_BIN = 0x004e4942  // 'BIN\0'

interface GltfAccessor {
  bufferView?: number
  byteOffset?: number
  componentType: number
  count: number
  type: 'SCALAR' | 'VEC2' | 'VEC3' | 'VEC4' | 'MAT4'
}

interface GltfBufferView {
  buffer: number
  byteOffset?: number
  byteLength: number
  byteStride?: number
}

interface GltfPrimitive {
  attributes?: Record<string, number>
  indices?: number
  material?: number
  mode?: number
}

interface GltfMesh {
  name?: string
  primitives?: GltfPrimitive[]
}

interface GltfMaterial {
  name?: string
  alphaMode?: 'OPAQUE' | 'MASK' | 'BLEND'
  pbrMetallicRoughness?: {
    baseColorFactor?: number[]
  }
}

interface GltfNode {
  name?: string
  mesh?: number
  children?: number[]
  matrix?: number[]
  translation?: number[]
  rotation?: number[]
  scale?: number[]
}

interface GltfJson {
  scenes?: Array<{ nodes?: number[] }>
  scene?: number
  nodes?: GltfNode[]
  meshes?: GltfMesh[]
  materials?: GltfMaterial[]
  accessors?: GltfAccessor[]
  bufferViews?: GltfBufferView[]
}

type Mat4 = Float64Array

function mat4Identity(): Mat4 {
  const m = new Float64Array(16)
  m[0] = 1
  m[5] = 1
  m[10] = 1
  m[15] = 1
  return m
}

function mat4Multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float64Array(16)
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      out[col * 4 + row] =
        a[row] * b[col * 4]
        + a[4 + row] * b[col * 4 + 1]
        + a[8 + row] * b[col * 4 + 2]
        + a[12 + row] * b[col * 4 + 3]
    }
  }
  return out
}

function nodeLocalMatrix(node: GltfNode): Mat4 {
  if (Array.isArray(node.matrix) && node.matrix.length === 16) {
    return Float64Array.from(node.matrix)
  }
  const [tx, ty, tz] = node.translation ?? [0, 0, 0]
  const [qx, qy, qz, qw] = node.rotation ?? [0, 0, 0, 1]
  const [sx, sy, sz] = node.scale ?? [1, 1, 1]

  const x2 = qx + qx
  const y2 = qy + qy
  const z2 = qz + qz
  const xx = qx * x2
  const xy = qx * y2
  const xz = qx * z2
  const yy = qy * y2
  const yz = qy * z2
  const zz = qz * z2
  const wx = qw * x2
  const wy = qw * y2
  const wz = qw * z2

  const out = new Float64Array(16)
  out[0] = (1 - (yy + zz)) * sx
  out[1] = (xy + wz) * sx
  out[2] = (xz - wy) * sx
  out[3] = 0
  out[4] = (xy - wz) * sy
  out[5] = (1 - (xx + zz)) * sy
  out[6] = (yz + wx) * sy
  out[7] = 0
  out[8] = (xz + wy) * sz
  out[9] = (yz - wx) * sz
  out[10] = (1 - (xx + yy)) * sz
  out[11] = 0
  out[12] = tx
  out[13] = ty
  out[14] = tz
  out[15] = 1
  return out
}

function readAccessorPositions(
  gltf: GltfJson,
  bin: Uint8Array,
  accessorIndex: number,
  worldMatrix: Mat4,
): Float32Array {
  const accessor = gltf.accessors?.[accessorIndex]
  if (!accessor || accessor.type !== 'VEC3' || accessor.componentType !== 5126 || accessor.bufferView === undefined) {
    throw new Mri3dProtocolError('corrupt_binary', 'GLB 顶点属性不受支持或已损坏')
  }
  const view = gltf.bufferViews?.[accessor.bufferView]
  if (!view) throw new Mri3dProtocolError('corrupt_binary', 'GLB 缓冲区视图缺失')
  const baseOffset = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
  const stride = view.byteStride ?? 12
  if (stride < 12 || baseOffset + (accessor.count - 1) * stride + 12 > bin.byteLength) {
    throw new Mri3dProtocolError('corrupt_binary', 'GLB 顶点缓冲区越界')
  }

  const dataView = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const out = new Float32Array(accessor.count * 3)
  const m = worldMatrix
  for (let i = 0; i < accessor.count; i += 1) {
    const offset = baseOffset + i * stride
    const x = dataView.getFloat32(offset, true)
    const y = dataView.getFloat32(offset + 4, true)
    const z = dataView.getFloat32(offset + 8, true)
    out[i * 3] = m[0] * x + m[4] * y + m[8] * z + m[12]
    out[i * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13]
    out[i * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14]
  }
  return out
}

function readAccessorIndices(
  gltf: GltfJson,
  bin: Uint8Array,
  accessorIndex: number | undefined,
  vertexCount: number,
): Uint32Array {
  if (accessorIndex === undefined) {
    const out = new Uint32Array(vertexCount)
    for (let i = 0; i < vertexCount; i += 1) out[i] = i
    return out
  }
  const accessor = gltf.accessors?.[accessorIndex]
  if (!accessor || accessor.type !== 'SCALAR' || accessor.bufferView === undefined) {
    throw new Mri3dProtocolError('corrupt_binary', 'GLB 索引访问器无效')
  }
  const view = gltf.bufferViews?.[accessor.bufferView]
  if (!view) throw new Mri3dProtocolError('corrupt_binary', 'GLB 索引缓冲区缺失')
  const baseOffset = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
  const bytesPerIndex = accessor.componentType === 5121 ? 1 : accessor.componentType === 5123 ? 2 : accessor.componentType === 5125 ? 4 : 0
  if (!bytesPerIndex || baseOffset + accessor.count * bytesPerIndex > bin.byteLength) {
    throw new Mri3dProtocolError('corrupt_binary', 'GLB 索引数据越界或类型无效')
  }
  const dataView = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const out = new Uint32Array(accessor.count)
  for (let i = 0; i < accessor.count; i += 1) {
    const offset = baseOffset + i * bytesPerIndex
    const idx = bytesPerIndex === 1
      ? dataView.getUint8(offset)
      : bytesPerIndex === 2
        ? dataView.getUint16(offset, true)
        : dataView.getUint32(offset, true)
    if (idx >= vertexCount) throw new Mri3dProtocolError('corrupt_binary', 'GLB 三角形索引越界')
    out[i] = idx
  }
  return out
}

function rgbToHex(r: number, g: number, b: number): string {
  const c = (value: number) => Math.max(0, Math.min(255, Math.round(value * 255))).toString(16).padStart(2, '0')
  return `#${c(r)}${c(g)}${c(b)}`
}

/**
 * Lightweight zero-dependency glTF 2.0 binary (.glb) parser for triangle meshes.
 * Enables direct rendering of standalone GLB models without external CDN loaders.
 */
export function parseGlbMeshes(bytes: Uint8Array): DecodedMri3dMesh[] {
  if (bytes.byteLength < 20) {
    throw new Mri3dProtocolError('corrupt_binary', 'GLB 文件头不完整')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(0, true) !== GLB_MAGIC || view.getUint32(4, true) !== GLB_VERSION) {
    throw new Mri3dProtocolError('corrupt_binary', '不是有效的 glTF 2.0 GLB 文件')
  }
  const totalLength = view.getUint32(8, true)
  if (totalLength > bytes.byteLength) {
    throw new Mri3dProtocolError('corrupt_binary', 'GLB 文件长度损坏')
  }

  let offset = 12
  let gltf: GltfJson | null = null
  let binChunk: Uint8Array | null = null

  while (offset + 8 <= totalLength) {
    const chunkLen = view.getUint32(offset, true)
    const chunkType = view.getUint32(offset + 4, true)
    offset += 8
    if (offset + chunkLen > totalLength) {
      throw new Mri3dProtocolError('corrupt_binary', 'GLB 分块长度越界')
    }
    const slice = bytes.subarray(offset, offset + chunkLen)
    if (chunkType === CHUNK_JSON) {
      try {
        gltf = JSON.parse(new TextDecoder('utf-8').decode(slice)) as GltfJson
      } catch {
        throw new Mri3dProtocolError('corrupt_binary', 'GLB 元数据 JSON 无效')
      }
    } else if (chunkType === CHUNK_BIN) {
      binChunk = slice
    }
    offset += chunkLen
  }

  if (!gltf || !binChunk || !Array.isArray(gltf.meshes) || gltf.meshes.length === 0) {
    throw new Mri3dProtocolError('corrupt_binary', 'GLB 文件未包含可渲染的 3D 网格')
  }

  const meshes: DecodedMri3dMesh[] = []

  const emitMesh = (meshIndex: number, worldMatrix: Mat4, nodeName?: string) => {
    const gltfMesh = gltf!.meshes?.[meshIndex]
    if (!gltfMesh?.primitives?.length) return
    gltfMesh.primitives.forEach((primitive, primitiveIdx) => {
      if (primitive.mode !== undefined && primitive.mode !== 4) return
      const posAccessor = primitive.attributes?.POSITION
      if (posAccessor === undefined) return
      const positions = readAccessorPositions(gltf!, binChunk!, posAccessor, worldMatrix)
      const indices = readAccessorIndices(gltf!, binChunk!, primitive.indices, positions.length / 3)
      if (indices.length < 3) return
      const material = primitive.material !== undefined ? gltf!.materials?.[primitive.material] : undefined
      const rgba = material?.pbrMetallicRoughness?.baseColorFactor ?? [0.78, 0.84, 0.9, 1]
      const r = Number.isFinite(rgba[0]) ? rgba[0] : 0.78
      const g = Number.isFinite(rgba[1]) ? rgba[1] : 0.84
      const b = Number.isFinite(rgba[2]) ? rgba[2] : 0.9
      const a = Number.isFinite(rgba[3]) ? rgba[3] : 1
      const name = gltfMesh.name || nodeName || `mesh-${meshIndex}-${primitiveIdx}`
      const isHighlight = /focus|lesion|surgery|target|sample|highlight|nodule/i.test(name)
      meshes.push({
        id: `${name}-${primitiveIdx}`,
        label: name,
        layer: isHighlight ? 1 : 0,
        color: [r, g, b],
        colorHex: rgbToHex(r, g, b),
        opacity: a,
        translucent: material?.alphaMode === 'BLEND' || a < 0.99,
        defaultVisible: true,
        positions,
        indices,
      })
    })
  }

  const nodes = gltf.nodes ?? []
  const visited = new Set<number>()
  const walkNode = (nodeIndex: number, parentMatrix: Mat4) => {
    if (visited.has(nodeIndex)) return
    visited.add(nodeIndex)
    const node = nodes[nodeIndex]
    if (!node) return
    const world = mat4Multiply(parentMatrix, nodeLocalMatrix(node))
    if (node.mesh !== undefined) emitMesh(node.mesh, world, node.name)
    for (const child of node.children ?? []) {
      walkNode(child, world)
    }
  }

  const defaultScene = gltf.scenes?.[gltf.scene ?? 0]
  if (defaultScene?.nodes?.length) {
    for (const root of defaultScene.nodes) walkNode(root, mat4Identity())
  } else {
    gltf.meshes.forEach((_, idx) => emitMesh(idx, mat4Identity()))
  }

  if (meshes.length === 0) {
    throw new Mri3dProtocolError('corrupt_binary', 'GLB 文件未包含三角形网格')
  }

  // If exported in meters (span < 10), scale up to mm (x1000) to stay consistent with CareJournal camera defaults
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  for (const mesh of meshes) {
    for (let i = 0; i < mesh.positions.length; i += 3) {
      if (mesh.positions[i] < minX) minX = mesh.positions[i]
      if (mesh.positions[i] > maxX) maxX = mesh.positions[i]
      if (mesh.positions[i + 1] < minY) minY = mesh.positions[i + 1]
      if (mesh.positions[i + 1] > maxY) maxY = mesh.positions[i + 1]
      if (mesh.positions[i + 2] < minZ) minZ = mesh.positions[i + 2]
      if (mesh.positions[i + 2] > maxZ) maxZ = mesh.positions[i + 2]
    }
  }
  const span = Math.max(maxX - minX, maxY - minY, maxZ - minZ)
  if (span > 0 && span < 5) {
    for (const mesh of meshes) {
      for (let i = 0; i < mesh.positions.length; i += 1) {
        mesh.positions[i] *= 1000
      }
    }
  }

  return meshes
}
