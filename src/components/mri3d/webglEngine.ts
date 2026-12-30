import type { Mri3dCameraPreset, Mri3dMarkerData, Mri3dTraceData } from '../../types'
import { computeSceneBounds, type DecodedMri3dMesh, type SceneBounds } from '../../services/mri3dProtocol'

export interface OrbitCameraState {
  target: [number, number, number]
  distance: number
  theta: number // azimuth radians around Y/Z-up medical axis
  phi: number // polar angle radians from +Z (superior)
  fovDeg: number
}

export interface ViewportRect {
  x: number
  y: number
  width: number
  height: number
}

export interface ProjectedMarker {
  id: string
  regionId: string
  code?: string
  label: string
  color: string
  x: number
  y: number
  viewport: 'overview' | 'detail'
  visible: boolean
}

export interface ProjectedFocusPoint {
  x: number
  y: number
  viewport: 'overview' | 'detail'
  visible: boolean
}

export interface PickedWorldPoint {
  point: [number, number, number]
  meshId?: string
  regionId?: string
  clientX?: number
  clientY?: number
}

export interface HoveredRegionInfo {
  regionId: string
  clientX: number
  clientY: number
}

export interface CameraViewInfo {
  viewDirection: [number, number, number]
  target: [number, number, number]
  viewport: 'overview' | 'detail'
}

export interface SlicePlaneRenderData {
  corners: [[number, number, number], [number, number, number], [number, number, number], [number, number, number]]
  image: HTMLImageElement | HTMLCanvasElement
  versionKey: string
}

export interface RenderableMeshPassItem {
  id: string
  regionId?: string
  layer: 0 | 1
  translucent: boolean
  opacity: number
  visible: boolean
  color: [number, number, number]
  draw: () => void
}

export interface AbDepthPassCallbacks {
  setModelViewProjection: (mvp: Float32Array) => void
  drawMesh: (item: RenderableMeshPassItem, mode: 'opaque' | 'depthPrepass' | 'translucentColor', effectiveOpacity: number, isSelected: boolean) => void
  drawSlicePlane?: () => void
  drawTraces?: (layer: 0 | 1) => void
}

export interface AbDepthPassParams {
  viewport: ViewportRect
  mvp: Float32Array
  meshes: RenderableMeshPassItem[]
  anatomyOpacity: number
  showHighlights: boolean
  showSlicePlane: boolean
  selectedRegionId: string | null
  clearColor: [number, number, number, number]
  callbacks: AbDepthPassCallbacks
}

/**
 * Pure, testable A/B depth-occlusion pass orchestrator matching the medical viewer spec:
 * 1) Layer-0 anatomy opaque -> Layer-0 translucent (depth prepass + blended color) -> 3D slice plane -> Layer-0 traces
 * 2) Depth buffer clear ONLY (gl.DEPTH_BUFFER_BIT) inside active viewport/scissor
 * 3) Layer-1 highlights opaque -> Layer-1 translucent (depth prepass + blended color) -> Layer-1 traces
 *
 * Selection NEVER alters transform, geometry, layer assignment, or draw order — only shader tinting.
 */
export function executeAbDepthRenderPass(
  gl: Pick<
    WebGLRenderingContext,
    | 'viewport'
    | 'scissor'
    | 'enable'
    | 'disable'
    | 'clearColor'
    | 'clear'
    | 'depthMask'
    | 'colorMask'
    | 'depthFunc'
    | 'blendFunc'
    | 'SCISSOR_TEST'
    | 'DEPTH_TEST'
    | 'BLEND'
    | 'COLOR_BUFFER_BIT'
    | 'DEPTH_BUFFER_BIT'
    | 'LEQUAL'
    | 'SRC_ALPHA'
    | 'ONE_MINUS_SRC_ALPHA'
  >,
  params: AbDepthPassParams,
): void {
  const { viewport, mvp, meshes, anatomyOpacity, showHighlights, showSlicePlane, selectedRegionId, clearColor, callbacks } = params
  if (viewport.width <= 0 || viewport.height <= 0) return

  gl.enable(gl.SCISSOR_TEST)
  gl.viewport(viewport.x, viewport.y, viewport.width, viewport.height)
  gl.scissor(viewport.x, viewport.y, viewport.width, viewport.height)
  gl.enable(gl.DEPTH_TEST)
  gl.depthFunc(gl.LEQUAL)
  gl.depthMask(true)
  gl.colorMask(true, true, true, true)
  gl.clearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3])
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)

  callbacks.setModelViewProjection(mvp)

  const layer0Opaque: RenderableMeshPassItem[] = []
  const layer0Translucent: RenderableMeshPassItem[] = []
  const layer1Opaque: RenderableMeshPassItem[] = []
  const layer1Translucent: RenderableMeshPassItem[] = []

  const clampedAnatomyOpacity = Math.max(0, Math.min(1, anatomyOpacity))

  for (const item of meshes) {
    if (!item.visible) continue
    if (item.layer === 0) {
      const effectiveOpacity = item.opacity * clampedAnatomyOpacity
      if (effectiveOpacity <= 0.01) continue
      if (item.translucent || effectiveOpacity < 0.99) {
        layer0Translucent.push(item)
      } else {
        layer0Opaque.push(item)
      }
    } else if (showHighlights) {
      if (item.opacity <= 0.01) continue
      if (item.translucent || item.opacity < 0.99) {
        layer1Translucent.push(item)
      } else {
        layer1Opaque.push(item)
      }
    }
  }

  // --- Layer 0: Anatomy opaque ---
  if (layer0Opaque.length > 0) {
    gl.disable(gl.BLEND)
    gl.colorMask(true, true, true, true)
    gl.depthMask(true)
    for (const item of layer0Opaque) {
      const selected = Boolean(selectedRegionId && item.regionId === selectedRegionId)
      callbacks.drawMesh(item, 'opaque', item.opacity * clampedAnatomyOpacity, selected)
    }
  }

  // --- Layer 0: Anatomy translucent (strict depth pre-pass then color pass) ---
  if (layer0Translucent.length > 0) {
    // Pass 0a: depth-only pre-pass removes internal self-overlap stripes
    gl.disable(gl.BLEND)
    gl.colorMask(false, false, false, false)
    gl.depthMask(true)
    for (const item of layer0Translucent) {
      const selected = Boolean(selectedRegionId && item.regionId === selectedRegionId)
      callbacks.drawMesh(item, 'depthPrepass', item.opacity * clampedAnatomyOpacity, selected)
    }

    // Pass 0b: blended color pass against pre-pass depth
    gl.colorMask(true, true, true, true)
    gl.depthMask(false)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    for (const item of layer0Translucent) {
      const selected = Boolean(selectedRegionId && item.regionId === selectedRegionId)
      callbacks.drawMesh(item, 'translucentColor', item.opacity * clampedAnatomyOpacity, selected)
    }
  }

  // --- Layer 0: 3D textured MRI slice plane & Layer-0 traces ---
  if (showSlicePlane && callbacks.drawSlicePlane) {
    gl.colorMask(true, true, true, true)
    gl.depthMask(false)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    callbacks.drawSlicePlane()
  }
  if (callbacks.drawTraces) {
    gl.colorMask(true, true, true, true)
    gl.depthMask(false)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    callbacks.drawTraces(0)
  }

  // --- Critical A/B depth separation: clear depth ONLY before Layer-1 highlights ---
  gl.depthMask(true)
  gl.colorMask(true, true, true, true)
  gl.clear(gl.DEPTH_BUFFER_BIT)

  // --- Layer 1: Highlight opaque ---
  if (layer1Opaque.length > 0) {
    gl.disable(gl.BLEND)
    gl.colorMask(true, true, true, true)
    gl.depthMask(true)
    for (const item of layer1Opaque) {
      const selected = Boolean(selectedRegionId && item.regionId === selectedRegionId)
      callbacks.drawMesh(item, 'opaque', item.opacity, selected)
    }
  }

  // --- Layer 1: Highlight translucent (strict depth pre-pass then blended color pass) ---
  if (layer1Translucent.length > 0) {
    gl.disable(gl.BLEND)
    gl.colorMask(false, false, false, false)
    gl.depthMask(true)
    for (const item of layer1Translucent) {
      const selected = Boolean(selectedRegionId && item.regionId === selectedRegionId)
      callbacks.drawMesh(item, 'depthPrepass', item.opacity, selected)
    }

    gl.colorMask(true, true, true, true)
    gl.depthMask(false)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    for (const item of layer1Translucent) {
      const selected = Boolean(selectedRegionId && item.regionId === selectedRegionId)
      callbacks.drawMesh(item, 'translucentColor', item.opacity, selected)
    }
  }

  if (showHighlights && callbacks.drawTraces) {
    gl.colorMask(true, true, true, true)
    gl.depthMask(false)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    callbacks.drawTraces(1)
  }

  gl.depthMask(true)
  gl.colorMask(true, true, true, true)
  gl.disable(gl.BLEND)
  gl.disable(gl.SCISSOR_TEST)
}

export class WebGLUnavailableError extends Error {
  constructor(message = '当前设备或浏览器不支持 WebGL 3D 渲染') {
    super(message)
    this.name = 'WebGLUnavailableError'
  }
}

// --- Linear Algebra helpers (column-major 4x4 matrices for WebGL) ---

function mat4Multiply(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16)
  for (let col = 0; col < 4; col += 1) {
    const b0 = b[col * 4]
    const b1 = b[col * 4 + 1]
    const b2 = b[col * 4 + 2]
    const b3 = b[col * 4 + 3]
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3
  }
  return out
}

function mat4Perspective(fovRad: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovRad / 2)
  const nf = 1 / (near - far)
  const out = new Float32Array(16)
  out[0] = f / Math.max(0.1, aspect)
  out[5] = f
  out[10] = (far + near) * nf
  out[11] = -1
  out[14] = 2 * far * near * nf
  return out
}

function mat4LookAt(eye: [number, number, number], target: [number, number, number], up: [number, number, number]): Float32Array {
  let zx = eye[0] - target[0]
  let zy = eye[1] - target[1]
  let zz = eye[2] - target[2]
  const zLen = Math.hypot(zx, zy, zz) || 1
  zx /= zLen; zy /= zLen; zz /= zLen

  let xx = up[1] * zz - up[2] * zy
  let xy = up[2] * zx - up[0] * zz
  let xz = up[0] * zy - up[1] * zx
  let xLen = Math.hypot(xx, xy, xz)
  if (xLen < 1e-5) {
    xx = 1; xy = 0; xz = 0; xLen = 1
  } else {
    xx /= xLen; xy /= xLen; xz /= xLen
  }

  const yx = zy * xz - zz * xy
  const yy = zz * xx - zx * xz
  const yz = zx * xy - zy * xx

  const out = new Float32Array(16)
  out[0] = xx; out[1] = yx; out[2] = zx; out[3] = 0
  out[4] = xy; out[5] = yy; out[6] = zy; out[7] = 0
  out[8] = xz; out[9] = yz; out[10] = zz; out[11] = 0
  out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2])
  out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2])
  out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2])
  out[15] = 1
  return out
}

function cameraEyePosition(cam: OrbitCameraState): [number, number, number] {
  const sinPhi = Math.sin(cam.phi)
  return [
    cam.target[0] + cam.distance * sinPhi * Math.sin(cam.theta),
    cam.target[1] + cam.distance * Math.cos(cam.phi),
    cam.target[2] + cam.distance * sinPhi * Math.cos(cam.theta),
  ]
}

function cameraViewDirection(cam: OrbitCameraState): [number, number, number] {
  const sinPhi = Math.sin(cam.phi)
  return [
    -sinPhi * Math.sin(cam.theta),
    -Math.cos(cam.phi),
    -sinPhi * Math.cos(cam.theta),
  ]
}

function cameraBasis(cam: OrbitCameraState): {
  eye: [number, number, number]
  forward: [number, number, number]
  right: [number, number, number]
  up: [number, number, number]
} {
  const eye = cameraEyePosition(cam)
  const forward = cameraViewDirection(cam)
  // Standard Y-up (matches glTF / .glb and MRI head-to-spine vertical axis)
  const worldUp: [number, number, number] = [0, 1, 0]
  let rx = forward[1] * worldUp[2] - forward[2] * worldUp[1]
  let ry = forward[2] * worldUp[0] - forward[0] * worldUp[2]
  let rz = forward[0] * worldUp[1] - forward[1] * worldUp[0]
  const rLen = Math.hypot(rx, ry, rz)
  if (rLen < 1e-5) {
    rx = 1; ry = 0; rz = 0
  } else {
    rx /= rLen; ry /= rLen; rz /= rLen
  }
  const ux = ry * forward[2] - rz * forward[1]
  const uy = rz * forward[0] - rx * forward[2]
  const uz = rx * forward[1] - ry * forward[0]
  return { eye, forward, right: [rx, ry, rz], up: [ux, uy, uz] }
}

function presetToOrbitCamera(preset: Mri3dCameraPreset | undefined, bounds: SceneBounds, distanceScale = 2.6): OrbitCameraState {
  if (preset) {
    return {
      target: [...preset.target],
      distance: Math.max(12, preset.distance),
      theta: preset.yaw,
      phi: Math.max(0.08, Math.min(Math.PI - 0.08, Math.PI / 2 - preset.pitch)),
      fovDeg: 36,
    }
  }
  return {
    target: [...bounds.center],
    distance: Math.max(40, bounds.radius * distanceScale),
    theta: 0.45, // Slight 3/4 anterior-oblique view in standard Y-up coordinates
    phi: Math.PI * 0.46,
    fovDeg: 36,
  }
}

export function computeSmoothNormals(positions: Float32Array, indices: Uint32Array): Float32Array {
  const normals = new Float32Array(positions.length)
  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i] * 3
    const i1 = indices[i + 1] * 3
    const i2 = indices[i + 2] * 3
    const ax = positions[i1] - positions[i0]
    const ay = positions[i1 + 1] - positions[i0 + 1]
    const az = positions[i1 + 2] - positions[i0 + 2]
    const bx = positions[i2] - positions[i0]
    const by = positions[i2 + 1] - positions[i0 + 1]
    const bz = positions[i2 + 2] - positions[i0 + 2]
    const nx = ay * bz - az * by
    const ny = az * bx - ax * bz
    const nz = ax * by - ay * bx
    normals[i0] += nx; normals[i0 + 1] += ny; normals[i0 + 2] += nz
    normals[i1] += nx; normals[i1 + 1] += ny; normals[i1 + 2] += nz
    normals[i2] += nx; normals[i2 + 1] += ny; normals[i2 + 2] += nz
  }
  for (let i = 0; i < normals.length; i += 3) {
    const len = Math.hypot(normals[i], normals[i + 1], normals[i + 2])
    if (len > 1e-6) {
      normals[i] /= len
      normals[i + 1] /= len
      normals[i + 2] /= len
    } else {
      normals[i + 2] = 1
    }
  }
  return normals
}

function projectWorldPoint(
  point: [number, number, number],
  mvp: Float32Array,
  viewportCss: ViewportRect,
): { x: number; y: number; visible: boolean } {
  const cx = mvp[0] * point[0] + mvp[4] * point[1] + mvp[8] * point[2] + mvp[12]
  const cy = mvp[1] * point[0] + mvp[5] * point[1] + mvp[9] * point[2] + mvp[13]
  const cz = mvp[2] * point[0] + mvp[6] * point[1] + mvp[10] * point[2] + mvp[14]
  const cw = mvp[3] * point[0] + mvp[7] * point[1] + mvp[11] * point[2] + mvp[15]
  if (cw <= 1e-4) return { x: -9999, y: -9999, visible: false }
  const ndcX = cx / cw
  const ndcY = cy / cw
  const ndcZ = cz / cw
  const visible = ndcX >= -1.05 && ndcX <= 1.05 && ndcY >= -1.05 && ndcY <= 1.05 && ndcZ >= -1 && ndcZ <= 1
  return {
    x: viewportCss.x + (ndcX * 0.5 + 0.5) * viewportCss.width,
    y: viewportCss.y + (0.5 - ndcY * 0.5) * viewportCss.height,
    visible,
  }
}

function rayIntersectsAabb(
  origin: [number, number, number],
  dir: [number, number, number],
  min: [number, number, number],
  max: [number, number, number],
): boolean {
  let tMin = -Infinity
  let tMax = Infinity
  for (let axis = 0; axis < 3; axis += 1) {
    const d = dir[axis]
    if (Math.abs(d) < 1e-8) {
      if (origin[axis] < min[axis] || origin[axis] > max[axis]) return false
    } else {
      let t1 = (min[axis] - origin[axis]) / d
      let t2 = (max[axis] - origin[axis]) / d
      if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp }
      if (t1 > tMin) tMin = t1
      if (t2 < tMax) tMax = t2
      if (tMin > tMax) return false
    }
  }
  return tMax >= 0
}

/**
 * Double-sided Möller–Trumbore ray-triangle intersection against an indexed mesh.
 * Returns closest positive ray distance t, or null if no hit.
 */
export function raycastMeshTriangles(
  rayOrigin: [number, number, number],
  rayDir: [number, number, number],
  positions: Float32Array,
  indices: Uint32Array,
  boundsMin: [number, number, number],
  boundsMax: [number, number, number],
): number | null {
  if (!rayIntersectsAabb(rayOrigin, rayDir, boundsMin, boundsMax)) return null
  let bestT = Infinity
  const ox = rayOrigin[0], oy = rayOrigin[1], oz = rayOrigin[2]
  const dx = rayDir[0], dy = rayDir[1], dz = rayDir[2]

  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i] * 3
    const i1 = indices[i + 1] * 3
    const i2 = indices[i + 2] * 3

    const v0x = positions[i0], v0y = positions[i0 + 1], v0z = positions[i0 + 2]
    const e1x = positions[i1] - v0x, e1y = positions[i1 + 1] - v0y, e1z = positions[i1 + 2] - v0z
    const e2x = positions[i2] - v0x, e2y = positions[i2 + 1] - v0y, e2z = positions[i2 + 2] - v0z

    const hx = dy * e2z - dz * e2y
    const hy = dz * e2x - dx * e2z
    const hz = dx * e2y - dy * e2x
    const det = e1x * hx + e1y * hy + e1z * hz
    if (Math.abs(det) < 1e-8) continue

    const invDet = 1 / det
    const sx = ox - v0x, sy = oy - v0y, sz = oz - v0z
    const u = (sx * hx + sy * hy + sz * hz) * invDet
    if (u < 0 || u > 1) continue

    const qx = sy * e1z - sz * e1y
    const qy = sz * e1x - sx * e1z
    const qz = sx * e1y - sy * e1x
    const v = (dx * qx + dy * qy + dz * qz) * invDet
    if (v < 0 || u + v > 1) continue

    const t = (e2x * qx + e2y * qy + e2z * qz) * invDet
    if (t > 1e-4 && t < bestT) bestT = t
  }

  return Number.isFinite(bestT) ? bestT : null
}

// --- GLSL Shaders ---

const MESH_VERTEX_SHADER = `
attribute vec3 aPosition;
attribute vec3 aNormal;
attribute float aAo;

uniform mat4 uMvp;
uniform vec3 uEyePos;

varying vec3 vNormal;
varying vec3 vViewDir;
varying float vAo;

void main() {
  vNormal = aNormal;
  vViewDir = normalize(uEyePos - aPosition);
  vAo = aAo;
  gl_Position = uMvp * vec4(aPosition, 1.0);
}
`

const MESH_FRAGMENT_SHADER = `
precision mediump float;

uniform vec3 uColor;
uniform float uOpacity;
uniform float uSelected;
uniform float uIsTranslucent;

varying vec3 vNormal;
varying vec3 vViewDir;
varying float vAo;

void main() {
  vec3 N = normalize(vNormal);
  vec3 V = normalize(vViewDir);
  if (dot(N, V) < 0.0) {
    N = -N;
  }

  vec3 keyDir = normalize(vec3(0.55, -0.65, 0.72));
  vec3 fillDir = normalize(vec3(-0.70, 0.45, -0.25));
  float keyDiff = max(dot(N, keyDir), 0.0);
  float fillDiff = max(dot(N, fillDir), 0.0);
  float hemi = 0.5 + 0.5 * N.z;

  vec3 H = normalize(keyDir + V);
  float specPower = mix(34.0, 20.0, uIsTranslucent);
  float spec = pow(max(dot(N, H), 0.0), specPower) * mix(0.28, 0.16, uIsTranslucent);
  float fresnel = pow(1.0 - max(dot(N, V), 0.0), 2.6);

  float ao = mix(0.55, 1.0, clamp(vAo, 0.0, 1.0));
  vec3 ambient = mix(vec3(0.20, 0.24, 0.30), vec3(0.42, 0.46, 0.54), hemi) * ao;
  vec3 diffuse = uColor * (ambient + keyDiff * 0.74 * ao + fillDiff * 0.24 * ao);
  vec3 col = diffuse + vec3(spec);

  // Subtle rim edge definition for translucent anatomy shells
  if (uIsTranslucent > 0.5) {
    col += uColor * fresnel * 0.26;
  }

  // Selection highlight: strictly visual rim/emissive emphasis, zero geometry or depth change
  if (uSelected > 0.5) {
    col = mix(col, vec3(1.0, 0.96, 0.86), 0.18 + fresnel * 0.45);
  }

  float alpha = clamp(uOpacity + uIsTranslucent * fresnel * 0.16, 0.0, 1.0);
  gl_FragColor = vec4(col, alpha);
}
`

const SLICE_VERTEX_SHADER = `
attribute vec3 aPosition;
attribute vec2 aUv;
uniform mat4 uMvp;
varying vec2 vUv;
void main() {
  vUv = aUv;
  gl_Position = uMvp * vec4(aPosition, 1.0);
}
`

const SLICE_FRAGMENT_SHADER = `
precision mediump float;
uniform sampler2D uTexture;
uniform float uAlpha;
varying vec2 vUv;
void main() {
  vec4 tex = texture2D(uTexture, vUv);
  gl_FragColor = vec4(tex.rgb, tex.a * uAlpha);
}
`

const LINE_VERTEX_SHADER = `
attribute vec3 aPosition;
uniform mat4 uMvp;
void main() {
  gl_Position = uMvp * vec4(aPosition, 1.0);
}
`

const LINE_FRAGMENT_SHADER = `
precision mediump float;
uniform vec4 uColor;
void main() {
  gl_FragColor = uColor;
}
`

function compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type)
  if (!shader) throw new WebGLUnavailableError('无法创建 WebGL 着色器')
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) || 'shader compile error'
    gl.deleteShader(shader)
    throw new WebGLUnavailableError(`WebGL 着色器编译失败：${log}`)
  }
  return shader
}

function linkProgram(gl: WebGLRenderingContext, vertexSource: string, fragmentSource: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertexSource)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource)
  const program = gl.createProgram()
  if (!program) {
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    throw new WebGLUnavailableError('无法创建 WebGL 程序')
  }
  gl.attachShader(program, vs)
  gl.attachShader(program, fs)
  gl.linkProgram(program)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) || 'program link error'
    gl.deleteProgram(program)
    throw new WebGLUnavailableError(`WebGL 程序链接失败：${log}`)
  }
  return program
}

interface GpuMeshRecord {
  id: string
  regionId?: string
  layer: 0 | 1
  translucent: boolean
  opacity: number
  visible: boolean
  color: [number, number, number]
  positions: Float32Array
  indices: Uint32Array
  boundsMin: [number, number, number]
  boundsMax: [number, number, number]
  posBuffer: WebGLBuffer
  normBuffer: WebGLBuffer
  aoBuffer: WebGLBuffer
  idxBuffer: WebGLBuffer
  indexCount: number
  indexType: number
  center: [number, number, number]
  radius: number
}

interface GpuTraceRecord {
  id: string
  layer: 0 | 1
  color: [number, number, number]
  buffer: WebGLBuffer
  vertexCount: number
}

export interface Mri3dEngineOptions {
  canvas: HTMLCanvasElement
  meshes: DecodedMri3dMesh[]
  traces?: Mri3dTraceData[]
  markers?: Mri3dMarkerData[]
  defaultViews?: {
    overview?: Mri3dCameraPreset
    detail?: Mri3dCameraPreset
    byRegion?: Record<string, Mri3dCameraPreset>
  }
  darkMode?: boolean
  preserveDrawingBuffer?: boolean
  interactive?: boolean
  onSelectRegion?: (regionId: string | null) => void
  onHoverRegion?: (info: HoveredRegionInfo | null) => void
  onPickPoint?: (hit: PickedWorldPoint) => void
  onCameraChange?: (info: CameraViewInfo) => void
  onMarkersProjected?: (markers: ProjectedMarker[]) => void
  onFocusProjected?: (points: ProjectedFocusPoint[]) => void
}

export class Mri3dWebGLEngine {
  private readonly canvas: HTMLCanvasElement
  private readonly gl: WebGLRenderingContext
  private readonly meshProgram: WebGLProgram
  private readonly sliceProgram: WebGLProgram
  private readonly lineProgram: WebGLProgram
  private readonly gpuMeshes: GpuMeshRecord[] = []
  private readonly gpuTraces: GpuTraceRecord[] = []
  private readonly markers: Mri3dMarkerData[]
  private readonly bounds: SceneBounds
  private readonly defaultOverview: OrbitCameraState
  private readonly defaultDetail: OrbitCameraState
  private readonly regionPresets: Record<string, Mri3dCameraPreset>
  private readonly onSelectRegion?: (regionId: string | null) => void
  private readonly onHoverRegion?: (info: HoveredRegionInfo | null) => void
  private readonly onPickPoint?: (hit: PickedWorldPoint) => void
  private readonly onCameraChange?: (info: CameraViewInfo) => void
  private readonly onMarkersProjected?: (markers: ProjectedMarker[]) => void
  private readonly onFocusProjected?: (points: ProjectedFocusPoint[]) => void

  private overviewCam: OrbitCameraState
  private detailCam: OrbitCameraState
  private splitView = false
  private anatomyOpacity = 0.55
  private showHighlights = true
  private showSlicePlane = true
  private selectedRegionId: string | null = null
  private focusPoint: [number, number, number] | null = null
  private darkMode: boolean

  private sliceQuadBuffer: WebGLBuffer
  private sliceUvBuffer: WebGLBuffer
  private sliceBorderBuffer: WebGLBuffer
  private sliceTexture: WebGLTexture | null = null
  private sliceVersionKey = ''
  private hasSliceQuad = false

  private dirty = true
  private disposed = false
  private rafId = 0
  private readonly hostWindow: Window
  private resizeObserver: ResizeObserver | null = null

  // Pointer + multi-touch interaction state (desktop mouse + tablet pinch/pan/orbit)
  private activePointers = new Map<number, { x: number; y: number }>()
  private activeViewport: 'overview' | 'detail' = 'overview'
  private dragMoved = false
  private dragMode: 'orbit' | 'pan' = 'orbit'
  private dragButton = 0
  private lastPointerX = 0
  private lastPointerY = 0
  private lastPinchDist = 0
  private lastMidX = 0
  private lastMidY = 0
  private lastProjectedSignature = ''
  private lastFocusSignature = ''
  private pendingCameraNotify: 'overview' | 'detail' | null = null
  private lastHoverCheckAt = 0
  private lastHoveredRegionId: string | null = null

  constructor(options: Mri3dEngineOptions) {
    this.canvas = options.canvas
    this.hostWindow = options.canvas.ownerDocument?.defaultView ?? window
    const ctxOpts: WebGLContextAttributes = {
      antialias: true,
      alpha: false,
      depth: true,
      preserveDrawingBuffer: Boolean(options.preserveDrawingBuffer),
      powerPreference: 'high-performance',
    }
    const gl = (this.canvas.getContext('webgl2', ctxOpts) || this.canvas.getContext('webgl', ctxOpts)) as WebGLRenderingContext | null
    if (!gl) {
      throw new WebGLUnavailableError()
    }
    this.gl = gl
    const supportsUint32 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext
      ? true
      : Boolean(gl.getExtension('OES_element_index_uint'))

    this.meshProgram = linkProgram(gl, MESH_VERTEX_SHADER, MESH_FRAGMENT_SHADER)
    this.sliceProgram = linkProgram(gl, SLICE_VERTEX_SHADER, SLICE_FRAGMENT_SHADER)
    this.lineProgram = linkProgram(gl, LINE_VERTEX_SHADER, LINE_FRAGMENT_SHADER)

    this.bounds = computeSceneBounds(options.meshes)
    this.defaultOverview = presetToOrbitCamera(options.defaultViews?.overview, this.bounds, 3.45)
    this.defaultDetail = presetToOrbitCamera(options.defaultViews?.detail, this.bounds, 1.55)
    this.overviewCam = { ...this.defaultOverview, target: [...this.defaultOverview.target] }
    this.detailCam = { ...this.defaultDetail, target: [...this.defaultDetail.target] }
    this.regionPresets = options.defaultViews?.byRegion ?? {}
    this.markers = options.markers ?? []
    this.darkMode = Boolean(options.darkMode)
    this.onSelectRegion = options.onSelectRegion
    this.onHoverRegion = options.onHoverRegion
    this.onPickPoint = options.onPickPoint
    this.onCameraChange = options.onCameraChange
    this.onMarkersProjected = options.onMarkersProjected
    this.onFocusProjected = options.onFocusProjected

    // Upload meshes
    for (const mesh of options.meshes) {
      const normals = computeSmoothNormals(mesh.positions, mesh.indices)
      const vertexCount = mesh.positions.length / 3
      const aoFloat = new Float32Array(vertexCount)
      if (mesh.ao && mesh.ao.length === vertexCount) {
        for (let i = 0; i < vertexCount; i += 1) aoFloat[i] = mesh.ao[i] / 255
      } else {
        aoFloat.fill(1)
      }

      const posBuffer = gl.createBuffer()
      const normBuffer = gl.createBuffer()
      const aoBuffer = gl.createBuffer()
      const idxBuffer = gl.createBuffer()
      if (!posBuffer || !normBuffer || !aoBuffer || !idxBuffer) {
        throw new WebGLUnavailableError('无法分配 WebGL 缓冲区')
      }

      gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer)
      gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.STATIC_DRAW)

      gl.bindBuffer(gl.ARRAY_BUFFER, normBuffer)
      gl.bufferData(gl.ARRAY_BUFFER, normals, gl.STATIC_DRAW)

      gl.bindBuffer(gl.ARRAY_BUFFER, aoBuffer)
      gl.bufferData(gl.ARRAY_BUFFER, aoFloat, gl.STATIC_DRAW)

      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuffer)
      let indexType: number
      if (supportsUint32) {
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW)
        indexType = gl.UNSIGNED_INT
      } else {
        const shortIdx = new Uint16Array(mesh.indices.length)
        for (let i = 0; i < mesh.indices.length; i += 1) shortIdx[i] = Math.min(65535, mesh.indices[i])
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, shortIdx, gl.STATIC_DRAW)
        indexType = gl.UNSIGNED_SHORT
      }

      const meshBounds = computeSceneBounds([mesh])
      this.gpuMeshes.push({
        id: mesh.id,
        regionId: mesh.regionId,
        layer: mesh.layer,
        translucent: mesh.translucent,
        opacity: mesh.opacity,
        visible: mesh.defaultVisible,
        color: mesh.color,
        positions: mesh.positions,
        indices: mesh.indices,
        boundsMin: meshBounds.min,
        boundsMax: meshBounds.max,
        posBuffer,
        normBuffer,
        aoBuffer,
        idxBuffer,
        indexCount: mesh.indices.length,
        indexType,
        center: meshBounds.center,
        radius: meshBounds.radius,
      })
    }

    // Upload traces
    for (const trace of options.traces ?? []) {
      const flat = new Float32Array(trace.points.length * 3)
      for (let i = 0; i < trace.points.length; i += 1) {
        flat[i * 3] = trace.points[i][0]
        flat[i * 3 + 1] = trace.points[i][1]
        flat[i * 3 + 2] = trace.points[i][2]
      }
      const buffer = gl.createBuffer()
      if (!buffer) continue
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
      gl.bufferData(gl.ARRAY_BUFFER, flat, gl.STATIC_DRAW)
      const hex = trace.color.startsWith('#') && trace.color.length === 7 ? trace.color : '#94a3b8'
      this.gpuTraces.push({
        id: trace.id,
        layer: trace.layer ?? 0,
        color: [
          parseInt(hex.slice(1, 3), 16) / 255,
          parseInt(hex.slice(3, 5), 16) / 255,
          parseInt(hex.slice(5, 7), 16) / 255,
        ],
        buffer,
        vertexCount: trace.points.length,
      })
    }

    // Reusable buffers for 3D MRI slice quad
    const quadBuf = gl.createBuffer()
    const uvBuf = gl.createBuffer()
    const borderBuf = gl.createBuffer()
    if (!quadBuf || !uvBuf || !borderBuf) throw new WebGLUnavailableError('无法创建切片缓冲区')
    this.sliceQuadBuffer = quadBuf
    this.sliceUvBuffer = uvBuf
    this.sliceBorderBuffer = borderBuf
    gl.bindBuffer(gl.ARRAY_BUFFER, this.sliceUvBuffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]), gl.STATIC_DRAW)

    if (options.interactive !== false) {
      this.attachEvents()
      this.scheduleRender()
    }
  }

  setSplitView(enabled: boolean): void {
    if (this.splitView === enabled) return
    this.splitView = enabled
    this.dirty = true
    this.scheduleRender()
  }

  setAnatomyOpacity(opacity: number): void {
    this.anatomyOpacity = Math.max(0, Math.min(1, opacity))
    this.dirty = true
    this.scheduleRender()
  }

  setShowHighlights(show: boolean): void {
    this.showHighlights = show
    this.dirty = true
    this.scheduleRender()
  }

  setShowSlicePlane(show: boolean): void {
    this.showSlicePlane = show
    this.dirty = true
    this.scheduleRender()
  }

  setDarkMode(dark: boolean): void {
    this.darkMode = dark
    this.dirty = true
    this.scheduleRender()
  }

  setSelectedRegion(regionId: string | null, focusCamera = false): void {
    this.selectedRegionId = regionId
    if (focusCamera && regionId) {
      this.focusRegion(regionId)
    }
    this.dirty = true
    this.scheduleRender()
  }

  setFocusPoint(point: [number, number, number] | null): void {
    this.focusPoint = point ? [point[0], point[1], point[2]] : null
    this.dirty = true
    this.scheduleRender()
  }

  /**
   * Moves the active 3D camera to frame a world point clicked on a 2D slice and aligns
   * the viewing direction cleanly toward the slice normal (with subtle 3D oblique tilt).
   */
  focusWorldPoint(point: [number, number, number], preferredNormal?: [number, number, number]): void {
    this.focusPoint = [point[0], point[1], point[2]]
    const cam = this.splitView ? this.detailCam : this.overviewCam
    cam.target = [point[0], point[1], point[2]]
    if (preferredNormal) {
      const currentEyeDir = [
        Math.sin(cam.phi) * Math.sin(cam.theta),
        Math.cos(cam.phi),
        Math.sin(cam.phi) * Math.cos(cam.theta),
      ]
      const nLen = Math.hypot(preferredNormal[0], preferredNormal[1], preferredNormal[2]) || 1
      let nx = preferredNormal[0] / nLen
      let ny = preferredNormal[1] / nLen
      let nz = preferredNormal[2] / nLen
      if (nx * currentEyeDir[0] + ny * currentEyeDir[1] + nz * currentEyeDir[2] < 0) {
        nx = -nx; ny = -ny; nz = -nz
      }
      const tilt = 0.24
      const vx = nx + tilt * 0.45
      const vy = ny + tilt * 0.28
      const vz = nz + tilt * 0.35
      const vLen = Math.hypot(vx, vy, vz) || 1
      cam.phi = Math.max(0.18, Math.min(Math.PI - 0.18, Math.acos(Math.max(-0.98, Math.min(0.98, vy / vLen)))))
      cam.theta = Math.atan2(vx, vz)
    }
    this.dirty = true
    this.scheduleRender()
  }

  setMeshVisibility(meshId: string, visible: boolean): void {
    const mesh = this.gpuMeshes.find((item) => item.id === meshId)
    if (!mesh) return
    mesh.visible = visible
    this.dirty = true
    this.scheduleRender()
  }

  focusRegion(regionId: string): void {
    const preset = this.regionPresets[regionId]
    const targetCam = this.splitView ? this.detailCam : this.overviewCam
    if (preset) {
      const next = presetToOrbitCamera(preset, this.bounds)
      targetCam.target = [...next.target]
      targetCam.distance = next.distance
      targetCam.theta = next.theta
      targetCam.phi = next.phi
      targetCam.fovDeg = next.fovDeg
    } else {
      const matched = this.gpuMeshes.find((m) => m.regionId === regionId || m.id === regionId)
      const marker = this.markers.find((m) => m.regionId === regionId)
      const center = matched?.center ?? marker?.point
      if (center) {
        targetCam.target = [...center]
        targetCam.distance = Math.max(45, (matched?.radius ?? 20) * 3.8)
      }
    }
    this.dirty = true
    this.scheduleRender()
  }

  resetCameras(): void {
    this.overviewCam = { ...this.defaultOverview, target: [...this.defaultOverview.target] }
    this.detailCam = { ...this.defaultDetail, target: [...this.defaultDetail.target] }
    this.focusPoint = null
    this.dirty = true
    this.scheduleRender()
  }

  setSlicePlane(data: SlicePlaneRenderData | null): void {
    if (!data) {
      this.hasSliceQuad = false
      this.dirty = true
      this.scheduleRender()
      return
    }
    const { gl } = this
    const [tl, tr, br, bl] = data.corners
    const quadVerts = new Float32Array([
      tl[0], tl[1], tl[2],
      tr[0], tr[1], tr[2],
      br[0], br[1], br[2],
      tl[0], tl[1], tl[2],
      br[0], br[1], br[2],
      bl[0], bl[1], bl[2],
    ])
    const borderVerts = new Float32Array([
      tl[0], tl[1], tl[2],
      tr[0], tr[1], tr[2],
      br[0], br[1], br[2],
      bl[0], bl[1], bl[2],
      tl[0], tl[1], tl[2],
    ])

    gl.bindBuffer(gl.ARRAY_BUFFER, this.sliceQuadBuffer)
    gl.bufferData(gl.ARRAY_BUFFER, quadVerts, gl.DYNAMIC_DRAW)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.sliceBorderBuffer)
    gl.bufferData(gl.ARRAY_BUFFER, borderVerts, gl.DYNAMIC_DRAW)

    if (this.sliceVersionKey !== data.versionKey) {
      this.sliceVersionKey = data.versionKey
      if (!this.sliceTexture) {
        this.sliceTexture = gl.createTexture()
      }
      if (this.sliceTexture) {
        gl.bindTexture(gl.TEXTURE_2D, this.sliceTexture)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, data.image)
      }
    }

    this.hasSliceQuad = true
    this.dirty = true
    this.scheduleRender()
  }

  resize(): void {
    if (this.canvas.clientWidth <= 0 || this.canvas.clientHeight <= 0) return
    const dpr = Math.min(this.hostWindow.devicePixelRatio || 1, 2)
    const width = Math.max(1, Math.floor(this.canvas.clientWidth * dpr))
    const height = Math.max(1, Math.floor(this.canvas.clientHeight * dpr))
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width
      this.canvas.height = height
      this.dirty = true
      this.scheduleRender()
    }
  }

  private scheduleRender(): void {
    if (this.disposed || this.rafId) return
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0
      if (!this.disposed && this.dirty) {
        this.render()
      }
    })
  }

  private computeViewportLayout(): {
    overviewPx: ViewportRect
    overviewCss: ViewportRect
    detailPx?: ViewportRect
    detailCss?: ViewportRect
  } {
    const wPx = this.canvas.width
    const hPx = this.canvas.height
    const wCss = Math.max(1, this.canvas.clientWidth || wPx)
    const hCss = Math.max(1, this.canvas.clientHeight || hPx)
    if (!this.splitView || wCss < 540) {
      return {
        overviewPx: { x: 0, y: 0, width: wPx, height: hPx },
        overviewCss: { x: 0, y: 0, width: wCss, height: hCss },
      }
    }
    const halfPx = Math.floor(wPx / 2)
    const halfCss = Math.floor(wCss / 2)
    return {
      overviewPx: { x: 0, y: 0, width: halfPx - 1, height: hPx },
      overviewCss: { x: 0, y: 0, width: halfCss, height: hCss },
      detailPx: { x: halfPx + 1, y: 0, width: wPx - halfPx - 1, height: hPx },
      detailCss: { x: halfCss, y: 0, width: wCss - halfCss, height: hCss },
    }
  }

  private renderViewport(
    cam: OrbitCameraState,
    vpPx: ViewportRect,
    vpCss: ViewportRect,
    vpName: 'overview' | 'detail',
    projectedOut: ProjectedMarker[],
    focusOut: ProjectedFocusPoint[],
  ): void {
    const { gl } = this
    const eye = cameraEyePosition(cam)
    const aspect = vpPx.width / Math.max(1, vpPx.height)
    const near = Math.max(0.5, cam.distance * 0.01)
    const far = Math.max(2000, cam.distance + this.bounds.radius * 8)
    const proj = mat4Perspective((cam.fovDeg * Math.PI) / 180, aspect, near, far)
    const view = mat4LookAt(eye, cam.target, [0, 1, 0])
    const mvp = mat4Multiply(proj, view)

    const clearColor: [number, number, number, number] = this.darkMode
      ? [0.075, 0.095, 0.135, 1]
      : [0.945, 0.96, 0.985, 1]

    const meshLocPos = gl.getAttribLocation(this.meshProgram, 'aPosition')
    const meshLocNorm = gl.getAttribLocation(this.meshProgram, 'aNormal')
    const meshLocAo = gl.getAttribLocation(this.meshProgram, 'aAo')
    const meshUniMvp = gl.getUniformLocation(this.meshProgram, 'uMvp')
    const meshUniEye = gl.getUniformLocation(this.meshProgram, 'uEyePos')
    const meshUniColor = gl.getUniformLocation(this.meshProgram, 'uColor')
    const meshUniOpacity = gl.getUniformLocation(this.meshProgram, 'uOpacity')
    const meshUniSelected = gl.getUniformLocation(this.meshProgram, 'uSelected')
    const meshUniTranslucent = gl.getUniformLocation(this.meshProgram, 'uIsTranslucent')

    const passItems: RenderableMeshPassItem[] = this.gpuMeshes.map((mesh) => ({
      id: mesh.id,
      regionId: mesh.regionId,
      layer: mesh.layer,
      translucent: mesh.translucent,
      opacity: mesh.opacity,
      visible: mesh.visible,
      color: mesh.color,
      draw: () => {
        gl.bindBuffer(gl.ARRAY_BUFFER, mesh.posBuffer)
        gl.enableVertexAttribArray(meshLocPos)
        gl.vertexAttribPointer(meshLocPos, 3, gl.FLOAT, false, 0, 0)

        gl.bindBuffer(gl.ARRAY_BUFFER, mesh.normBuffer)
        gl.enableVertexAttribArray(meshLocNorm)
        gl.vertexAttribPointer(meshLocNorm, 3, gl.FLOAT, false, 0, 0)

        gl.bindBuffer(gl.ARRAY_BUFFER, mesh.aoBuffer)
        gl.enableVertexAttribArray(meshLocAo)
        gl.vertexAttribPointer(meshLocAo, 1, gl.FLOAT, false, 0, 0)

        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.idxBuffer)
        gl.drawElements(gl.TRIANGLES, mesh.indexCount, mesh.indexType, 0)
      },
    }))

    executeAbDepthRenderPass(gl, {
      viewport: vpPx,
      mvp,
      meshes: passItems,
      anatomyOpacity: this.anatomyOpacity,
      showHighlights: this.showHighlights,
      showSlicePlane: this.showSlicePlane && this.hasSliceQuad && Boolean(this.sliceTexture),
      selectedRegionId: this.selectedRegionId,
      clearColor,
      callbacks: {
        setModelViewProjection: (matrix) => {
          gl.useProgram(this.meshProgram)
          gl.uniformMatrix4fv(meshUniMvp, false, matrix)
          gl.uniform3fv(meshUniEye, eye)
        },
        drawMesh: (item, mode, effectiveOpacity, isSelected) => {
          gl.useProgram(this.meshProgram)
          gl.uniform3fv(meshUniColor, item.color)
          gl.uniform1f(meshUniOpacity, mode === 'depthPrepass' ? 1 : effectiveOpacity)
          gl.uniform1f(meshUniSelected, isSelected ? 1 : 0)
          gl.uniform1f(meshUniTranslucent, mode === 'translucentColor' ? 1 : 0)
          item.draw()
        },
        drawSlicePlane: () => {
          if (!this.sliceTexture) return
          gl.useProgram(this.sliceProgram)
          const posLoc = gl.getAttribLocation(this.sliceProgram, 'aPosition')
          const uvLoc = gl.getAttribLocation(this.sliceProgram, 'aUv')
          gl.uniformMatrix4fv(gl.getUniformLocation(this.sliceProgram, 'uMvp'), false, mvp)
          gl.uniform1f(gl.getUniformLocation(this.sliceProgram, 'uAlpha'), 0.88)
          gl.activeTexture(gl.TEXTURE0)
          gl.bindTexture(gl.TEXTURE_2D, this.sliceTexture)
          gl.uniform1i(gl.getUniformLocation(this.sliceProgram, 'uTexture'), 0)

          gl.bindBuffer(gl.ARRAY_BUFFER, this.sliceQuadBuffer)
          gl.enableVertexAttribArray(posLoc)
          gl.vertexAttribPointer(posLoc, 3, gl.FLOAT, false, 0, 0)

          gl.bindBuffer(gl.ARRAY_BUFFER, this.sliceUvBuffer)
          gl.enableVertexAttribArray(uvLoc)
          gl.vertexAttribPointer(uvLoc, 2, gl.FLOAT, false, 0, 0)

          gl.drawArrays(gl.TRIANGLES, 0, 6)
          gl.disableVertexAttribArray(uvLoc)

          // Crisp border frame around the slice plane
          gl.useProgram(this.lineProgram)
          const linePosLoc = gl.getAttribLocation(this.lineProgram, 'aPosition')
          gl.uniformMatrix4fv(gl.getUniformLocation(this.lineProgram, 'uMvp'), false, mvp)
          gl.uniform4f(gl.getUniformLocation(this.lineProgram, 'uColor'), 0.22, 0.74, 0.97, 0.92)
          gl.bindBuffer(gl.ARRAY_BUFFER, this.sliceBorderBuffer)
          gl.enableVertexAttribArray(linePosLoc)
          gl.vertexAttribPointer(linePosLoc, 3, gl.FLOAT, false, 0, 0)
          gl.drawArrays(gl.LINE_STRIP, 0, 5)
        },
        drawTraces: (layer) => {
          const traces = this.gpuTraces.filter((trace) => trace.layer === layer)
          if (traces.length === 0) return
          gl.useProgram(this.lineProgram)
          const linePosLoc = gl.getAttribLocation(this.lineProgram, 'aPosition')
          gl.uniformMatrix4fv(gl.getUniformLocation(this.lineProgram, 'uMvp'), false, mvp)
          const colorLoc = gl.getUniformLocation(this.lineProgram, 'uColor')
          for (const trace of traces) {
            gl.uniform4f(colorLoc, trace.color[0], trace.color[1], trace.color[2], 0.88)
            gl.bindBuffer(gl.ARRAY_BUFFER, trace.buffer)
            gl.enableVertexAttribArray(linePosLoc)
            gl.vertexAttribPointer(linePosLoc, 3, gl.FLOAT, false, 0, 0)
            gl.drawArrays(gl.LINE_STRIP, 0, trace.vertexCount)
          }
        },
      },
    })

    // Project 3D markers for crisp HTML badges
    for (const marker of this.markers) {
      const projected = projectWorldPoint(marker.point, mvp, vpCss)
      projectedOut.push({
        id: `${vpName}:${marker.id}`,
        regionId: marker.regionId,
        code: marker.code,
        label: marker.label,
        color: marker.color,
        x: Math.round(projected.x),
        y: Math.round(projected.y),
        viewport: vpName,
        visible: projected.visible && this.showHighlights,
      })
    }

    if (this.focusPoint) {
      const projected = projectWorldPoint(this.focusPoint, mvp, vpCss)
      focusOut.push({
        x: Math.round(projected.x),
        y: Math.round(projected.y),
        viewport: vpName,
        visible: projected.visible,
      })
    }
  }

  render(): void {
    if (this.disposed) return
    this.resize()
    this.dirty = false

    const layout = this.computeViewportLayout()
    const projectedMarkers: ProjectedMarker[] = []
    const projectedFocus: ProjectedFocusPoint[] = []
    this.renderViewport(this.overviewCam, layout.overviewPx, layout.overviewCss, 'overview', projectedMarkers, projectedFocus)
    if (layout.detailPx && layout.detailCss) {
      this.renderViewport(this.detailCam, layout.detailPx, layout.detailCss, 'detail', projectedMarkers, projectedFocus)
    }

    if (this.onMarkersProjected) {
      const sig = projectedMarkers.map((m) => `${m.id}:${m.x},${m.y},${m.visible ? 1 : 0}`).join('|')
      if (sig !== this.lastProjectedSignature) {
        this.lastProjectedSignature = sig
        this.onMarkersProjected(projectedMarkers)
      }
    }

    if (this.onFocusProjected) {
      const sig = projectedFocus.map((p) => `${p.viewport}:${p.x},${p.y},${p.visible ? 1 : 0}`).join('|')
      if (sig !== this.lastFocusSignature) {
        this.lastFocusSignature = sig
        this.onFocusProjected(projectedFocus)
      }
    }

    if (this.pendingCameraNotify && this.onCameraChange) {
      const vp = this.pendingCameraNotify
      this.pendingCameraNotify = null
      const cam = vp === 'detail' ? this.detailCam : this.overviewCam
      this.onCameraChange({
        viewDirection: cameraViewDirection(cam),
        target: [...cam.target],
        viewport: vp,
      })
    }
  }

  private pickWorldPointAt(clientX: number, clientY: number): PickedWorldPoint | null {
    const rect = this.canvas.getBoundingClientRect()
    const localX = clientX - rect.left
    const localY = clientY - rect.top
    const layout = this.computeViewportLayout()
    const inDetail = Boolean(layout.detailCss && localX >= layout.detailCss.x)
    const cam = inDetail ? this.detailCam : this.overviewCam
    const vpCss = inDetail && layout.detailCss ? layout.detailCss : layout.overviewCss

    const ndcX = ((localX - vpCss.x) / Math.max(1, vpCss.width)) * 2 - 1
    const ndcY = 1 - ((localY - vpCss.y) / Math.max(1, vpCss.height)) * 2
    const aspect = vpCss.width / Math.max(1, vpCss.height)
    const tanHalfFov = Math.tan(((cam.fovDeg * Math.PI) / 180) / 2)

    const { eye, forward, right, up } = cameraBasis(cam)
    const rx = forward[0] + right[0] * (ndcX * aspect * tanHalfFov) + up[0] * (ndcY * tanHalfFov)
    const ry = forward[1] + right[1] * (ndcX * aspect * tanHalfFov) + up[1] * (ndcY * tanHalfFov)
    const rz = forward[2] + right[2] * (ndcX * aspect * tanHalfFov) + up[2] * (ndcY * tanHalfFov)
    const rLen = Math.hypot(rx, ry, rz) || 1
    const rayDir: [number, number, number] = [rx / rLen, ry / rLen, rz / rLen]

    // Layer-1 highlight meshes first (always visually in front via A/B depth occlusion)
    let bestLayer1: { t: number; mesh: GpuMeshRecord } | null = null
    if (this.showHighlights) {
      for (const mesh of this.gpuMeshes) {
        if (!mesh.visible || mesh.layer !== 1) continue
        const t = raycastMeshTriangles(eye, rayDir, mesh.positions, mesh.indices, mesh.boundsMin, mesh.boundsMax)
        if (t !== null && (!bestLayer1 || t < bestLayer1.t)) {
          bestLayer1 = { t, mesh }
        }
      }
    }
    if (bestLayer1) {
      return {
        point: [
          eye[0] + rayDir[0] * bestLayer1.t,
          eye[1] + rayDir[1] * bestLayer1.t,
          eye[2] + rayDir[2] * bestLayer1.t,
        ],
        meshId: bestLayer1.mesh.id,
        regionId: bestLayer1.mesh.regionId,
      }
    }

    // Layer-0 anatomy meshes next so clicking any brain/spine surface links to exact slices
    let bestLayer0: { t: number; mesh: GpuMeshRecord } | null = null
    for (const mesh of this.gpuMeshes) {
      if (!mesh.visible || mesh.layer !== 0) continue
      const t = raycastMeshTriangles(eye, rayDir, mesh.positions, mesh.indices, mesh.boundsMin, mesh.boundsMax)
      if (t !== null && (!bestLayer0 || t < bestLayer0.t)) {
        bestLayer0 = { t, mesh }
      }
    }
    if (bestLayer0) {
      return {
        point: [
          eye[0] + rayDir[0] * bestLayer0.t,
          eye[1] + rayDir[1] * bestLayer0.t,
          eye[2] + rayDir[2] * bestLayer0.t,
        ],
        meshId: bestLayer0.mesh.id,
        regionId: bestLayer0.mesh.regionId,
      }
    }

    return null
  }

  private pickHighlightRegionAt(clientX: number, clientY: number): string | null {
    if (!this.showHighlights) return null
    const rect = this.canvas.getBoundingClientRect()
    const localX = clientX - rect.left
    const localY = clientY - rect.top
    if (localX < 0 || localY < 0 || localX > rect.width || localY > rect.height) return null
    const layout = this.computeViewportLayout()
    const inDetail = Boolean(layout.detailCss && localX >= layout.detailCss.x)
    const cam = inDetail ? this.detailCam : this.overviewCam
    const vpCss = inDetail && layout.detailCss ? layout.detailCss : layout.overviewCss

    const ndcX = ((localX - vpCss.x) / Math.max(1, vpCss.width)) * 2 - 1
    const ndcY = 1 - ((localY - vpCss.y) / Math.max(1, vpCss.height)) * 2
    const aspect = vpCss.width / Math.max(1, vpCss.height)
    const tanHalfFov = Math.tan(((cam.fovDeg * Math.PI) / 180) / 2)

    const { eye, forward, right, up } = cameraBasis(cam)
    const rx = forward[0] + right[0] * (ndcX * aspect * tanHalfFov) + up[0] * (ndcY * tanHalfFov)
    const ry = forward[1] + right[1] * (ndcX * aspect * tanHalfFov) + up[1] * (ndcY * tanHalfFov)
    const rz = forward[2] + right[2] * (ndcX * aspect * tanHalfFov) + up[2] * (ndcY * tanHalfFov)
    const rLen = Math.hypot(rx, ry, rz) || 1
    const rayDir: [number, number, number] = [rx / rLen, ry / rLen, rz / rLen]

    let best: { t: number; regionId: string } | null = null
    for (const mesh of this.gpuMeshes) {
      if (!mesh.visible || mesh.layer !== 1 || !mesh.regionId) continue
      const t = raycastMeshTriangles(eye, rayDir, mesh.positions, mesh.indices, mesh.boundsMin, mesh.boundsMax)
      if (t !== null && (!best || t < best.t)) {
        best = { t, regionId: mesh.regionId }
      }
    }
    return best?.regionId ?? null
  }

  private clearHover(): void {
    if (this.lastHoveredRegionId !== null) {
      this.lastHoveredRegionId = null
      this.canvas.style.cursor = ''
      this.onHoverRegion?.(null)
    }
  }

  private panCamera(cam: OrbitCameraState, dxPx: number, dyPx: number): void {
    const { right, up } = cameraBasis(cam)
    const scale = cam.distance * 0.002
    cam.target[0] -= (right[0] * dxPx - up[0] * dyPx) * scale
    cam.target[1] -= (right[1] * dxPx - up[1] * dyPx) * scale
    cam.target[2] -= (right[2] * dxPx - up[2] * dyPx) * scale
  }

  private readonly handleMouseDown = (event: MouseEvent) => {
    // Prevent browser middle-button auto-scroll cursor so middle-drag pans cleanly
    if (event.button === 1) event.preventDefault()
  }

  private readonly handlePointerDown = (event: PointerEvent) => {
    if (event.button === 1) event.preventDefault()
    this.clearHover()
    this.canvas.setPointerCapture?.(event.pointerId)
    this.activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    const rect = this.canvas.getBoundingClientRect()
    const layout = this.computeViewportLayout()
    this.activeViewport = layout.detailCss && (event.clientX - rect.left) >= layout.detailCss.x ? 'detail' : 'overview'
    this.dragMoved = false
    this.dragButton = event.button
    // Desktop mouse: middle button (button === 1) or Shift+drag pans; left (0) & right (2) orbit.
    // Tablet touch: 1 finger orbits; 2 fingers simultaneously pinch-zoom & pan.
    this.dragMode = (event.button === 1 || event.shiftKey) ? 'pan' : 'orbit'
    this.lastPointerX = event.clientX
    this.lastPointerY = event.clientY
    if (this.activePointers.size === 2) {
      const pts = [...this.activePointers.values()]
      this.lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)
      this.lastMidX = (pts[0].x + pts[1].x) / 2
      this.lastMidY = (pts[0].y + pts[1].y) / 2
    }
  }

  private readonly handlePointerMove = (event: PointerEvent) => {
    if (!this.activePointers.has(event.pointerId)) return
    this.activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    const cam = this.activeViewport === 'detail' ? this.detailCam : this.overviewCam

    if (this.activePointers.size === 2) {
      const pts = [...this.activePointers.values()]
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)
      const midX = (pts[0].x + pts[1].x) / 2
      const midY = (pts[0].y + pts[1].y) / 2
      if (this.lastPinchDist > 4 && dist > 4) {
        const factor = this.lastPinchDist / dist
        cam.distance = Math.max(15, Math.min(this.bounds.radius * 10, cam.distance * factor))
      }
      if (this.lastMidX !== 0 || this.lastMidY !== 0) {
        this.panCamera(cam, midX - this.lastMidX, midY - this.lastMidY)
      }
      this.lastPinchDist = dist
      this.lastMidX = midX
      this.lastMidY = midY
      this.dragMoved = true
      this.dirty = true
      this.scheduleRender()
      return
    }

    const dx = event.clientX - this.lastPointerX
    const dy = event.clientY - this.lastPointerY
    this.lastPointerX = event.clientX
    this.lastPointerY = event.clientY
    if (Math.hypot(dx, dy) > 2.5) this.dragMoved = true

    if (this.dragMode === 'pan') {
      this.panCamera(cam, dx, dy)
    } else {
      cam.theta -= dx * 0.0085
      cam.phi = Math.max(0.08, Math.min(Math.PI - 0.08, cam.phi - dy * 0.0085))
      this.pendingCameraNotify = this.activeViewport
    }
    this.dirty = true
    this.scheduleRender()
  }

  private readonly handlePointerUp = (event: PointerEvent) => {
    const wasSingle = this.activePointers.size === 1
    this.activePointers.delete(event.pointerId)
    this.lastPinchDist = 0
    this.lastMidX = 0
    this.lastMidY = 0

    // Prevent jump when lifting 1 finger from a 2-finger tablet gesture
    if (this.activePointers.size === 1) {
      const remaining = [...this.activePointers.values()][0]
      this.lastPointerX = remaining.x
      this.lastPointerY = remaining.y
      this.dragMoved = true
      return
    }

    if (wasSingle && !this.dragMoved && this.dragButton === 0) {
      const hit = this.pickWorldPointAt(event.clientX, event.clientY)
      if (hit) {
        hit.clientX = event.clientX
        hit.clientY = event.clientY
        this.focusPoint = [...hit.point]
        this.dirty = true
        this.scheduleRender()
        this.onPickPoint?.(hit)
        if (hit.regionId) {
          this.onSelectRegion?.(hit.regionId)
        }
      }
    }
  }

  private readonly handleCanvasHoverMove = (event: PointerEvent) => {
    if (!this.onHoverRegion || event.pointerType !== 'mouse' || this.activePointers.size > 0) return
    const now = performance.now()
    if (now - this.lastHoverCheckAt < 50) return
    this.lastHoverCheckAt = now
    const regionId = this.pickHighlightRegionAt(event.clientX, event.clientY)
    if (regionId) {
      this.lastHoveredRegionId = regionId
      this.canvas.style.cursor = 'pointer'
      this.onHoverRegion({ regionId, clientX: event.clientX, clientY: event.clientY })
    } else if (this.lastHoveredRegionId !== null) {
      this.clearHover()
    }
  }

  private readonly handleCanvasPointerLeave = () => {
    this.clearHover()
  }

  private readonly handleWheel = (event: WheelEvent) => {
    event.preventDefault()
    const rect = this.canvas.getBoundingClientRect()
    const layout = this.computeViewportLayout()
    const inDetail = Boolean(layout.detailCss && (event.clientX - rect.left) >= layout.detailCss.x)
    const cam = inDetail ? this.detailCam : this.overviewCam
    const factor = event.deltaY > 0 ? 1.1 : 0.91
    cam.distance = Math.max(15, Math.min(this.bounds.radius * 10, cam.distance * factor))
    this.dirty = true
    this.scheduleRender()
  }

  private readonly handleContextMenu = (event: MouseEvent) => {
    event.preventDefault()
  }

  private readonly handleResize = () => {
    this.resize()
  }

  private attachEvents(): void {
    this.canvas.addEventListener('mousedown', this.handleMouseDown)
    this.canvas.addEventListener('pointerdown', this.handlePointerDown)
    this.canvas.addEventListener('pointermove', this.handleCanvasHoverMove)
    this.canvas.addEventListener('pointerleave', this.handleCanvasPointerLeave)
    this.hostWindow.addEventListener('pointermove', this.handlePointerMove)
    this.hostWindow.addEventListener('pointerup', this.handlePointerUp)
    this.hostWindow.addEventListener('pointercancel', this.handlePointerUp)
    this.canvas.addEventListener('wheel', this.handleWheel, { passive: false })
    this.canvas.addEventListener('contextmenu', this.handleContextMenu)
    this.hostWindow.addEventListener('resize', this.handleResize)
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.handleResize())
      this.resizeObserver.observe(this.canvas.parentElement ?? this.canvas)
    }
  }

  zoomForThumbnail(factor = 0.84): void {
    this.overviewCam.distance = Math.max(15, this.overviewCam.distance * factor)
    this.dirty = true
  }

  dispose(releaseContext = false): void {
    if (this.disposed) return
    this.disposed = true
    if (this.rafId) {
      cancelAnimationFrame(this.rafId)
      this.rafId = 0
    }
    this.resizeObserver?.disconnect()
    this.resizeObserver = null
    this.canvas.removeEventListener('mousedown', this.handleMouseDown)
    this.canvas.removeEventListener('pointerdown', this.handlePointerDown)
    this.canvas.removeEventListener('pointermove', this.handleCanvasHoverMove)
    this.canvas.removeEventListener('pointerleave', this.handleCanvasPointerLeave)
    this.hostWindow.removeEventListener('pointermove', this.handlePointerMove)
    this.hostWindow.removeEventListener('pointerup', this.handlePointerUp)
    this.hostWindow.removeEventListener('pointercancel', this.handlePointerUp)
    this.canvas.removeEventListener('wheel', this.handleWheel)
    this.canvas.removeEventListener('contextmenu', this.handleContextMenu)
    this.hostWindow.removeEventListener('resize', this.handleResize)

    const { gl } = this
    for (const mesh of this.gpuMeshes) {
      gl.deleteBuffer(mesh.posBuffer)
      gl.deleteBuffer(mesh.normBuffer)
      gl.deleteBuffer(mesh.aoBuffer)
      gl.deleteBuffer(mesh.idxBuffer)
    }
    for (const trace of this.gpuTraces) {
      gl.deleteBuffer(trace.buffer)
    }
    gl.deleteBuffer(this.sliceQuadBuffer)
    gl.deleteBuffer(this.sliceUvBuffer)
    gl.deleteBuffer(this.sliceBorderBuffer)
    if (this.sliceTexture) gl.deleteTexture(this.sliceTexture)
    gl.deleteProgram(this.meshProgram)
    gl.deleteProgram(this.sliceProgram)
    gl.deleteProgram(this.lineProgram)
    // Only call loseContext() on detached one-shot canvases (e.g. offscreen thumbnails);
    // calling it on a mounted <canvas> permanently poisons that element if re-initialized.
    if (releaseContext) {
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  }
}

export function renderMri3dThumbnailDataUrl(options: {
  meshes: DecodedMri3dMesh[]
  traces?: Mri3dTraceData[]
  defaultViews?: {
    overview?: Mri3dCameraPreset
    detail?: Mri3dCameraPreset
    byRegion?: Record<string, Mri3dCameraPreset>
  }
  width?: number
  height?: number
  anatomyOpacity?: number
}): string | null {
  if (typeof document === 'undefined' || options.meshes.length === 0) return null
  const canvas = document.createElement('canvas')
  canvas.width = options.width ?? 256
  canvas.height = options.height ?? 228
  let engine: Mri3dWebGLEngine | null = null
  try {
    engine = new Mri3dWebGLEngine({
      canvas,
      meshes: options.meshes,
      traces: options.traces,
      defaultViews: options.defaultViews,
      darkMode: true,
      preserveDrawingBuffer: true,
      interactive: false,
    })
    engine.setAnatomyOpacity(options.anatomyOpacity ?? 0.65)
    engine.zoomForThumbnail(0.84)
    engine.render()
    return canvas.toDataURL('image/png')
  } catch {
    return null
  } finally {
    engine?.dispose(true)
  }
}
