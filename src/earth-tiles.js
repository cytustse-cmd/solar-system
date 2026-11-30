import * as THREE from 'three';

const SIZE = 256;
const COLUMNS = 6;
const MAX_ALTITUDE = 1200;
const DAY = {
  night: false, scale: 1, size: SIZE, min: 5, max: 14,
  url: (id) => `https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless/default/WGS84/${id}.jpg`,
};
// GIBS starts at 288° per tile with padding on the eastern and southern edges.
const NIGHT = {
  night: true, scale: 180 / 288, size: 2 * SIZE, min: 3, max: 7,
  url: (id) => `https://gibs.earthdata.nasa.gov/wmts/epsg4326/best/VIIRS_CityLights_2012/default/500m/${id}.jpeg`,
};

export const earthTileShader = /* glsl */`
uniform sampler2D earthAtlas;
uniform vec4 earthTiles[EARTH_TILE_SLOTS];
uniform int earthTileCount;
uniform mat3 earthInverse;
uniform vec3 earthEye;
uniform float earthRayC;

// Range reduction to |t| <= tan(pi/8) keeps angular errors below a low-altitude texel.
float earthAtan2(float y, float x) {
  vec2 v = abs(vec2(x, y));
  float z = min(v.x, v.y) / max(max(v.x, v.y), 1e-20);
  bool reduce = z > 0.41421356237;
  float t = reduce ? (z - 1.0) / (z + 1.0) : z;
  float t2 = t * t;
  float a = t * (1.0 - t2 * (1.0/3.0 - t2 * (1.0/5.0 - t2 * (1.0/7.0 -
                 t2 * (1.0/9.0 - t2 * (1.0/11.0 - t2 * (1.0/13.0 - t2 / 15.0)))))));
  if (reduce) a += PI * 0.25;
  if (v.y > v.x) a = PI * 0.5 - a;
  if (x < 0.0) a = PI - a;
  return y < 0.0 ? -a : a;
}

vec2 earthMapUv(vec3 meshNormal) {
  if (earthTileCount == 0) return vec2(0.0);
  // Intersect the smooth globe so the low-altitude map doesn't inherit the sphere mesh's chords.
  vec3 ray = normalize(earthInverse * meshNormal - earthEye);
  float b = -dot(ray, earthEye);
  vec3 p = normalize(earthEye + ray * (earthRayC / (b + sqrt(max(0.0, b * b - earthRayC)))));
  return vec2(fract(earthAtan2(-p.z, p.x) / (2.0 * PI) + 0.5),
              clamp(earthAtan2(length(p.xz), p.y) / PI, 0.0, 0.9999999));
}

vec3 earthTileColor(vec3 base, vec2 map, bool night) {
  for (int i = 0; i < EARTH_TILE_SLOTS; i++) {
    if (i >= earthTileCount) break;
    vec4 tile = earthTiles[i];
    if (night != (tile.z < 0.0)) continue;
    vec2 local = map * vec2(2.0, 1.0) * abs(tile.z) - tile.xy;
    if (all(greaterThanEqual(local, vec2(0.0))) && all(lessThan(local, vec2(1.0)))) {
      float slot = tile.w;
      vec2 origin = vec2(mod(slot, EARTH_ATLAS_COLS), floor(slot / EARTH_ATLAS_COLS));
      float width = night ? 2.0 : 1.0;
      vec2 atlasSize = vec2(EARTH_ATLAS_COLS, EARTH_ATLAS_ROWS);
      vec2 atlasUv = (origin + clamp(local * width, 0.5 / EARTH_TILE_SIZE, width - 0.5 / EARTH_TILE_SIZE)) / atlasSize;
      return texture2D(earthAtlas, atlasUv).rgb;
    }
  }
  return base;
}

vec3 earthDayColor(vec3 base, vec3 meshNormal) {
  return earthTileColor(base, earthMapUv(meshNormal), false);
}
`;

function childTiles({ z, x, y }) {
  return [
    { z: z + 1, x: 2 * x, y: 2 * y }, { z: z + 1, x: 2 * x + 1, y: 2 * y },
    { z: z + 1, x: 2 * x, y: 2 * y + 1 }, { z: z + 1, x: 2 * x + 1, y: 2 * y + 1 },
  ];
}

const rad = Math.PI;
function tileBounds({ z, x, y }, layer) {
  const step = rad / (layer.scale * 2 ** z);
  const west = x * step - rad, north = rad / 2 - y * step;
  if (west >= rad - 1e-12 || north <= -rad / 2 + 1e-12) return null;
  const east = Math.min(rad, west + step), south = Math.max(-rad / 2, north - step);
  const lon = (west + east) / 2, lat = (north + south) / 2;
  const half = (east - west) / 2;
  const center = new THREE.Vector3(Math.cos(lat) * Math.cos(lon), Math.sin(lat), -Math.cos(lat) * Math.sin(lon));
  const cornerDot = (edge) => Math.sin(lat) * Math.sin(edge) + Math.cos(lat) * Math.cos(edge) * Math.cos(half);
  const angle = half > rad / 2 ? rad :
    Math.acos(THREE.MathUtils.clamp(Math.min(cornerDot(south), cornerDot(north)), -1, 1));
  return { center, angle, chord: 2 * Math.sin(angle / 2), step };
}

const id = (tile) => `${tile.z}/${tile.y}/${tile.x}`;

function selectTiles(frustum, eye, look, focal, limit, layer, sun, uniformLevel = false) {
  const distance = eye.length();
  const overhead = eye.clone().divideScalar(distance);
  const horizon = Math.acos(1 / distance);
  const planes = [...frustum.planes, new THREE.Plane(overhead, -1 / distance)];
  function intersects(tile, center, chord, depth) {
    let boundary = false;
    for (const plane of planes) {
      const side = plane.distanceToPoint(center);
      if (side < -chord) return false;
      if (side < 0) boundary = true;
    }
    if (!boundary || depth === 0) return true;
    return childTiles(tile).some((child) => {
      const bounds = tileBounds(child, layer);
      return bounds && intersects(child, bounds.center, bounds.chord, depth - 1);
    });
  }
  function classify(tile) {
    const bounds = tileBounds(tile, layer);
    if (!bounds) return null;
    const { center, angle, chord, step } = bounds;
    if (sun && (layer.night ? sun.dot(center) - chord >= 0.08 : sun.dot(center) + chord <= -0.08)) return null;
    const separation = overhead.angleTo(center);
    if (separation > horizon + angle || !intersects(tile, center, chord, 3)) return null;
    const gap = Math.max(0, separation - angle);
    const range = Math.hypot(distance - 1, 2 * Math.sqrt(distance) * Math.sin(gap / 2));
    const alignment = look.dot(center.clone().sub(eye).normalize());
    const pixels = focal * step / range;
    return { ...tile, pixels, priority: pixels * (0.25 + 0.75 * Math.max(0, alignment) ** 4) };
  }
  const refine = (tile) => tile.z < layer.max && (tile.z < layer.min || tile.pixels > layer.size * 1.25);
  const childrenOf = (tile) => childTiles(tile).map(classify).filter(Boolean);
  let leaves = [{ z: 0, x: 0, y: 0 }, { z: 0, x: 1, y: 0 }].map(classify).filter(Boolean);
  if (uniformLevel) {
    while (leaves.some(refine)) {
      const children = leaves.flatMap(childrenOf);
      if (!children.length || children.length > limit) break;
      leaves = children;
    }
    return leaves.sort((a, b) => b.priority - a.priority);
  }
  const settled = [];
  while (leaves.length) {
    leaves.sort((a, b) => b.priority - a.priority);
    const tile = leaves.shift();
    if (refine(tile)) {
      const children = childrenOf(tile);
      if (children.length + leaves.length + settled.length <= limit) {
        leaves.push(...children);
        continue;
      }
    }
    settled.push(tile);
  }
  return settled.sort((a, b) => b.priority - a.priority);
}

export function createEarthTiles(isTouch) {
  const rows = isTouch ? 4 : 6;
  const limit = COLUMNS * rows;
  const concurrency = isTouch ? 2 : 4;
  const defines = {
    EARTH_TILE_SLOTS: limit, EARTH_ATLAS_COLS: COLUMNS.toFixed(1),
    EARTH_ATLAS_ROWS: rows.toFixed(1), EARTH_TILE_SIZE: SIZE.toFixed(1),
    EARTH_NIGHT_TILES: 1,
    EARTH_MAP_COVERAGE: 1,
  };
  const uniforms = {
    earthAtlas: { value: null },
    earthTiles: { value: Array.from({ length: limit }, () => new THREE.Vector4()) },
    earthTileCount: { value: 0 },
    earthNightTileCount: { value: 0 },
    earthMapBlend: { value: 0 },
    earthInverse: { value: new THREE.Matrix3() },
    earthEye: { value: new THREE.Vector3() },
    earthRayC: { value: 0 },
  };
  const resident = new Map(), pending = new Map(), retryAt = new Map();
  const frustum = new THREE.Frustum(), planeCamera = new THREE.Matrix4(), model = new THREE.Matrix4();
  const look = new THREE.Vector3(), localSun = new THREE.Vector3();
  let wanted = new Map(), lastSelection = -Infinity, lastMapMode, nightSlots = 0, lastBlend = 0, ctx;

  // Each 2×2 block can hold one 512 px night tile or four 256 px day tiles.
  function atlasSlot(slot) {
    const block = Math.floor(slot / 4), col = (block % (COLUMNS / 2)) * 2;
    return (Math.floor(block / (COLUMNS / 2)) * 2 + ((slot % 4) >> 1)) * COLUMNS + col + slot % 2;
  }

  async function load(key, tile) {
    const { layer } = tile;
    const controller = new AbortController();
    pending.set(key, controller);
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch(layer.url(id(tile)), { signal: controller.signal });
      if (!response.ok) throw new Error('Earth tile unavailable');
      const bitmap = await createImageBitmap(await response.blob());
      try {
        if (!wanted.has(key) || controller.signal.aborted) return;
        if (bitmap.width !== layer.size || bitmap.height !== layer.size) throw new Error('Invalid Earth tile size');
        const first = layer.night ? 0 : nightSlots, end = layer.night ? nightSlots : limit, stride = layer.night ? 4 : 1;
        let slot = first;
        while (slot < end && [...resident.values()].some((entry) => entry.slot === slot)) slot += stride;
        if (slot >= end) {
          const evict = [...resident].find(([k, entry]) => entry.night === layer.night && !wanted.has(k));
          if (!evict) return;
          slot = evict[1].slot;
          resident.delete(evict[0]);
        }
        if (!ctx) {
          const canvas = document.createElement('canvas');
          canvas.width = COLUMNS * SIZE;
          canvas.height = rows * SIZE;
          ctx = canvas.getContext('2d', { alpha: false });
          const atlas = new THREE.CanvasTexture(canvas);
          atlas.colorSpace = THREE.SRGBColorSpace;
          atlas.flipY = false;
          atlas.generateMipmaps = false;
          atlas.minFilter = THREE.LinearFilter;
          uniforms.earthAtlas.value = atlas;
        }
        const cell = atlasSlot(slot);
        ctx.drawImage(bitmap, (cell % COLUMNS) * SIZE, Math.floor(cell / COLUMNS) * SIZE);
        resident.set(key, { slot, night: layer.night });
        uniforms.earthAtlas.value.needsUpdate = true;
      } finally {
        bitmap.close();
      }
    } catch {
      if (wanted.has(key)) retryAt.set(key, performance.now() + 30000);
    } finally {
      clearTimeout(timeout);
      pending.delete(key);
    }
  }

  function update(now, camera, earth, height, enabled, mapMode) {
    const { basis, rel, R } = earth;
    const active = enabled && rel.length() > R && rel.length() - R < MAX_ALTITUDE;
    if (!active) {
      wanted.clear();
      for (const controller of pending.values()) controller.abort();
      lastSelection = -Infinity;
      uniforms.earthTileCount.value = 0;
      uniforms.earthNightTileCount.value = 0;
      uniforms.earthMapBlend.value = 0;
      return;
    }
    const eye = uniforms.earthEye.value;
    const inverse = uniforms.earthInverse.value.setFromMatrix4(basis).transpose();
    eye.copy(rel).multiplyScalar(-1 / R).applyMatrix3(inverse);
    uniforms.earthRayC.value = eye.lengthSq() - 1;
    if (now - lastSelection >= 90 || lastMapMode !== mapMode) {
      lastSelection = now;
      lastMapMode = mapMode;
      camera.updateMatrixWorld();
      model.copy(basis).scale(new THREE.Vector3(R, R, R)).setPosition(rel);
      planeCamera.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(model);
      frustum.setFromProjectionMatrix(planeCamera);
      camera.getWorldDirection(look).applyMatrix3(inverse);
      const focal = height * camera.projectionMatrix.elements[5] / 2;
      localSun.copy(earth.mat.uniforms.sunDir.value).applyMatrix3(inverse);
      const select = (layer, budget) => selectTiles(frustum, eye, look, focal, budget, layer,
        mapMode === false ? localSun : null, mapMode === true);
      let day = select(DAY, limit), night = mapMode === false ? select(NIGHT, limit / 4) : [];
      if (day.length && night.length) {
        night = select(NIGHT, Math.floor(limit / 8));
        day = select(DAY, limit - night.length * 4);
      }
      nightSlots = night.length * 4;
      for (const [key, { slot, night }] of resident) {
        if (night !== (slot < nightSlots)) resident.delete(key);
      }
      wanted = new Map([
        ...day.map((tile) => [`day/${id(tile)}`, { ...tile, layer: DAY }]),
        ...night.map((tile) => [`night/${id(tile)}`, { ...tile, layer: NIGHT }]),
      ]);
      for (const [key, controller] of pending) if (!wanted.has(key)) controller.abort();
      for (const [key, deadline] of retryAt) if (!wanted.has(key) || deadline <= now) retryAt.delete(key);
    }
    let count = 0, nightCount = 0;
    for (const [key, tile] of wanted) {
      const entry = resident.get(key);
      if (entry) {
        if (entry.night) nightCount++;
        const scale = tile.layer.scale * 2 ** tile.z;
        uniforms.earthTiles.value[count++].set(tile.x, tile.y, entry.night ? -scale : scale, atlasSlot(entry.slot));
      } else if (navigator.onLine && pending.size < concurrency && !pending.has(key) && !retryAt.has(key)) load(key, tile);
    }
    uniforms.earthTileCount.value = count;
    uniforms.earthNightTileCount.value = nightCount;
    const complete = mapMode && count > 0 && count === wanted.size;
    uniforms.earthMapBlend.value = complete
      ? Math.min(1, uniforms.earthMapBlend.value + Math.min(40, now - lastBlend) / 220) : 0;
    lastBlend = now;
  }
  return { defines, uniforms, update };
}
