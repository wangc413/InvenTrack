import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { LoadSolution, PlacedBox } from '../lib/loadSolver'
import { PACK_ART, artTexture, faceTexture, sideTexture, topTexture } from '../lib/box3d'
import type { Sku } from '../lib/store'

/**
 * 车厢三维视图：半透明车框 + 按算法坐标摆好的每个箱。
 * 箱子外包装复用装板（box3d）那一整套：外箱稿 webp / 牛皮纸示意箱面，
 * 正面品名 + 侧面配料表条码 + 顶面中缝「此面朝上」，跟装板看到的是同一个箱子。
 */

const MM = 0.001
const SHRINK = 0.99

function lineBox(L: number, H: number, W: number, color: number, opacity: number) {
  const geo = new THREE.BoxGeometry(L, H, W)
  const edges = new THREE.EdgesGeometry(geo)
  geo.dispose()
  const mat = new THREE.LineBasicMaterial({ color, transparent: true, opacity })
  return new THREE.LineSegments(edges, mat)
}

/** 每种箱规只生成一次几何与四向材质，多箱共用（跟 box3d.assetFor 一致） */
type BoxAsset = { mats: THREE.Material[] }

const papery = { roughness: 0.86, metalness: 0 }

/** 为某个品建一套「正面/侧面/顶面/底面」材质，贴图与装板完全一致 */
function assetFor(sku: Sku, disposables: { dispose: () => void }[]): BoxAsset {
  const art = PACK_ART[sku.id]

  let matFront: THREE.Material
  let matSide: THREE.Material
  let matTop: THREE.Material

  if (art) {
    const face = faceTexture(sku)
    const flank = sideTexture(sku)
    const top = topTexture(sku)
    matFront = new THREE.MeshStandardMaterial({
      map: artTexture(art.front, () => { matFront.map = face; matFront.needsUpdate = true }),
      ...papery,
    })
    if (art.side) {
      matSide = new THREE.MeshStandardMaterial({
        map: artTexture(art.side, () => { matSide.map = flank; matSide.needsUpdate = true }),
        ...papery,
      })
    } else {
      matSide = new THREE.MeshStandardMaterial({ map: flank, ...papery })
    }
    if (art.top) {
      matTop = new THREE.MeshStandardMaterial({
        map: artTexture(art.top, () => { matTop.map = top; matTop.needsUpdate = true }),
        roughness: 0.9,
      })
    } else {
      matTop = new THREE.MeshStandardMaterial({ map: top, roughness: 0.9 })
    }
    disposables.push(face, flank, top)
  } else {
    const face = faceTexture(sku)
    const flank = sideTexture(sku)
    matFront = new THREE.MeshStandardMaterial({ map: face, ...papery })
    matSide = new THREE.MeshStandardMaterial({ map: flank, ...papery })
    matTop = new THREE.MeshStandardMaterial({ map: topTexture(sku), roughness: 0.9 })
    disposables.push(face, flank)
  }

  const matBottom = new THREE.MeshStandardMaterial({ color: sku.boxColor, roughness: 0.92 })
  const mats = [matSide, matTop, matBottom, matFront]
  disposables.push(matBottom, matTop, matFront)
  if (matSide !== matFront) disposables.push(matSide)
  for (const m of mats) {
    const map = (m as THREE.MeshStandardMaterial).map
    if (map) disposables.push(map)
  }
  return { mats }
}

export default function TruckLoad3D({ solution }: { solution: LoadSolution }) {
  const host = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = host.current
    if (!el) return

    const { L, W, H } = solution.truck
    const scene = new THREE.Scene()

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    renderer.shadowMap.enabled = true
    renderer.shadowMap.type = THREE.PCFSoftShadowMap
    renderer.domElement.style.cssText = 'display:block;width:100%;height:100%;touch-action:none'
    el.appendChild(renderer.domElement)

    const camera = new THREE.PerspectiveCamera(38, 1, 0.05, 400)
    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.dampingFactor = 0.09
    controls.rotateSpeed = 0.7
    controls.zoomSpeed = 0.9
    controls.minDistance = 1
    controls.maxDistance = 40
    controls.maxPolarAngle = Math.PI / 2.02
    controls.enablePan = false

    scene.add(new THREE.HemisphereLight(0xffffff, 0xb9bfc9, 1.4))
    const key = new THREE.DirectionalLight(0xffffff, 2.0)
    key.position.set(4, 9, 6)
    key.castShadow = true
    key.shadow.mapSize.set(2048, 2048)
    key.shadow.bias = -0.0012
    key.shadow.normalBias = 0.02
    const sc = key.shadow.camera as THREE.OrthographicCamera
    sc.left = -12; sc.right = 12; sc.top = 12; sc.bottom = -12; sc.near = 0.5; sc.far = 50
    sc.updateProjectionMatrix()
    scene.add(key)
    const fill = new THREE.DirectionalLight(0xffffff, 0.5)
    fill.position.set(-6, 4, -5)
    scene.add(fill)

    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(200, 200),
      new THREE.ShadowMaterial({ opacity: 0.12 }),
    )
    ground.rotation.x = -Math.PI / 2
    ground.receiveShadow = true
    scene.add(ground)

    /** 车厢内的所有东西平移到中心，方便相机绕着转 */
    const truck = new THREE.Group()
    truck.position.set(-L * MM / 2, 0, -W * MM / 2)
    scene.add(truck)

    // 车厢地板
    const floorGeo = new THREE.PlaneGeometry(L * MM, W * MM)
    const floorMat = new THREE.MeshStandardMaterial({ color: 0x6f7c8a, roughness: 1, transparent: true, opacity: 0.28 })
    const floor = new THREE.Mesh(floorGeo, floorMat)
    floor.rotation.x = -Math.PI / 2
    floor.position.set(L * MM / 2, 0.001, W * MM / 2)
    floor.receiveShadow = true
    truck.add(floor)

    // 车厢框：离地 0~H，x 长 L，z 宽 W
    const frame = lineBox(L * MM, H * MM, W * MM, 0x58a6ff, 0.65)
    frame.position.set(L * MM / 2, H * MM / 2, W * MM / 2)
    truck.add(frame)

    // 车头端（x=0，算法里的"最里"）画一道蓝面，方便一眼看出朝向
    const headGeo = new THREE.PlaneGeometry(W * MM, H * MM)
    const headMat = new THREE.MeshBasicMaterial({
      color: 0x2f81f7, transparent: true, opacity: 0.12, side: THREE.DoubleSide, depthWrite: false,
    })
    const head = new THREE.Mesh(headGeo, headMat)
    head.rotation.y = Math.PI / 2
    head.position.set(0.004, H * MM / 2, W * MM / 2)
    truck.add(head)

    const disposables: { dispose: () => void }[] = []
    const geoList: THREE.BufferGeometry[] = []
    const assetCache = new Map<string, BoxAsset>()
    const shrink = SHRINK

    for (const p of solution.placed) {
      const sku = p.box.sku
      let asset = assetCache.get(sku.id)
      if (!asset) {
        asset = assetFor(sku, disposables)
        assetCache.set(sku.id, asset)
      }

      // position 是角点，three 的 BoxGeometry 以中心为原点
      const cx = (p.x + p.dx / 2) * MM
      const cy = (p.y + p.dy / 2) * MM
      const cz = (p.z + p.dz / 2) * MM
      const geo = new THREE.BoxGeometry(p.dx * MM * shrink, p.dy * MM * shrink, p.dz * MM * shrink)
      geo.clearGroups()
      // 与 box3d 同一套分组：±x 侧面、+y 顶、-y 底、±z 正面
      geo.addGroup(0, 12, 0)
      geo.addGroup(12, 6, 1)
      geo.addGroup(18, 6, 2)
      geo.addGroup(24, 12, 3)
      geoList.push(geo)
      const mesh = new THREE.Mesh(geo, asset.mats)
      mesh.position.set(cx, cy, cz)
      mesh.castShadow = true
      mesh.receiveShadow = true
      truck.add(mesh)
    }

    // 相机取景：按车厢包围盒的 8 个角在当前视角下投影算距离
    const center = new THREE.Vector3(L * MM / 2, H * MM * 0.42, W * MM / 2)
    const sizeVec = new THREE.Vector3(L * MM, Math.max(H * MM, 0.4), W * MM)
    const dir = new THREE.Vector3(0.85, 0.72, 1).normalize()
    const fit = () => {
      const tanV = Math.tan((camera.fov * Math.PI) / 360)
      const tanH = tanV * camera.aspect
      const right = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), dir).normalize()
      const up = new THREE.Vector3().crossVectors(dir, right).normalize()
      const h = sizeVec.clone().multiplyScalar(0.5)
      let dist = 1
      for (let i = 0; i < 8; i++) {
        const pt = new THREE.Vector3(i & 1 ? h.x : -h.x, i & 2 ? h.y : -h.y, i & 4 ? h.z : -h.z)
        const depth = pt.dot(dir)
        dist = Math.max(dist, Math.abs(pt.dot(right)) / tanH + depth, Math.abs(pt.dot(up)) / tanV + depth)
      }
      dist *= 1.28
      camera.position.copy(truck.position).add(center).addScaledVector(dir, dist)
      controls.target.copy(truck.position).add(center)
      controls.update()
    }

    const resize = () => {
      const w = el.clientWidth || 1
      const h = el.clientHeight || 1
      renderer.setSize(w, h, false)
      camera.aspect = w / h
      camera.updateProjectionMatrix()
      fit()
    }
    resize()
    const ro = new ResizeObserver(resize)
    ro.observe(el)

    let raf = 0
    let stopped = false
    const loop = () => {
      if (stopped) return
      controls.update()
      if (controls.target.distanceTo(camera.position) > 0.001) {
        dir.copy(camera.position).sub(controls.target).normalize()
      }
      renderer.render(scene, camera)
      raf = requestAnimationFrame(loop)
    }
    loop()

    return () => {
      stopped = true
      cancelAnimationFrame(raf)
      ro.disconnect()
      controls.dispose()
      for (const g of geoList) g.dispose()
      for (const d of disposables) d.dispose()
      floorGeo.dispose(); floorMat.dispose()
      headGeo.dispose(); headMat.dispose()
      frame.geometry.dispose(); ;(frame.material as THREE.Material).dispose()
      ground.geometry.dispose(); ;(ground.material as THREE.Material).dispose()
      renderer.dispose()
      if (renderer.domElement.parentElement === el) el.removeChild(renderer.domElement)
    }
  }, [solution])

  return <div className="truck3d" ref={host} />
}
