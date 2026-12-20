import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EventBus } from './EventBus.js';
import { easeInOutCubic, easeOutCubic } from './easing.js';
import {
  buildFeatureGeometry,
  featureBoundaryRings,
  featureCenter,
  lonLatToUnitVector,
  sampleParticleGeometry
} from './geo.js';

const ASSET_ROOT = '/assets';
const POLAR_SAFE_TILT = THREE.MathUtils.degToRad(45);

const COUNTRY_PARTICLE_VERTEX = `
  attribute float aSize;
  attribute float aPhase;
  attribute float aSeed;
  uniform float uTime;
  uniform float uProgress;
  uniform float uOpacity;
  varying float vAlpha;
  varying float vMix;
  void main() {
    vec3 normal = normalize(position);
    float speed = 1.5 + aSeed * 4.0;
    float pulse = sin(uTime * speed + aPhase * 40.0);
    float twinkle = 0.55 + 0.45 * sin(uTime * (1.2 + aSeed * 2.5) + aPhase * 80.0);
    vec3 drift = vec3(cos(aPhase * 6.28318), sin(aPhase * 6.28318), aSeed - 0.5);
    vec3 animated = position + normal * (0.004 * pulse + 0.028 * uProgress);
    animated += drift * (0.0025 * twinkle);
    vec4 viewPosition = modelViewMatrix * vec4(animated, 1.0);
    gl_Position = projectionMatrix * viewPosition;
    float pointSize = aSize * (48.0 / max(1.0, -viewPosition.z));
    gl_PointSize = max(pointSize, 1.0);
    vAlpha = uOpacity * (0.58 + 0.34 * twinkle) * min(pointSize * pointSize, 1.0);
    vMix = aSeed;
  }
`;

const COUNTRY_PARTICLE_FRAGMENT = `
  precision mediump float;
  uniform vec3 uColorA;
  uniform vec3 uColorB;
  varying float vAlpha;
  varying float vMix;
  void main() {
    vec2 point = gl_PointCoord - 0.5;
    float glow = smoothstep(0.5, 0.12, length(point));
    vec3 color = mix(uColorA, uColorB, vMix);
    gl_FragColor = vec4(color, glow * vAlpha);
  }
`;

export class GlobeApp {
  constructor(container, options = {}) {
    this.container = container;
    this.options = options;
    this.events = new EventBus();
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x02050b);
    this.camera = new THREE.PerspectiveCamera(38, 1, 0.01, 300);
    // Start farther out over the northern hemisphere at approximately 15°N.
    // The 32-unit distance gives the global view a little more breathing room.
    this.camera.position.set(0, 8.28, 30.91);
    this.controls = null;
    this.renderer = null;
    this.mixer = null;
    this.globe = null;
    this.earthRoot = null;
    this.globeCenter = new THREE.Vector3();
    this.sunLight = null;
    this.planetRadius = 5.84;
    this.countryEntries = new Map();
    this.countryPickMeshes = [];
    this.serverObjects = new Map();
    this.serverMeshes = [];
    this.selectedGroupId = null;
    this.countryTween = null;
    this.cameraTween = null;
    this.polarRebound = null;
    this.globalView = null;
    this.clock = new THREE.Clock();
    this.pointer = new THREE.Vector2();
    this.raycaster = new THREE.Raycaster();
    this.rotationEnabled = true;
    this.time = new Date();
    this.pointerDown = null;
    this._onPointerMove = event => this.#handlePointerMove(event);
    this._onPointerDown = event => this.#handlePointerDown(event);
    this._onPointerUp = event => this.#handlePointerUp(event);
    this._onPointerCancel = () => { this.pointerDown = null; };
    this._onControlsEnd = () => this.#handleControlsEnd();
    this._onResize = () => this.#resize();
  }

  async load() {
    this.#setupRenderer();
    this.#setupLights();
    const [groups, geojson, servers, gltf, overlays] = await Promise.all([
      fetch(`${ASSET_ROOT}/country_groups.json`).then(response => response.json()),
      fetch(`${ASSET_ROOT}/countries.geojson`).then(response => response.json()),
      fetch(`${ASSET_ROOT}/servers_demo.json`).then(response => response.json()),
      this.#loadGlb(),
      this.#loadCountryOverlays()
    ]);

    this.groups = groups;
    this.geojson = geojson;
    this.servers = servers.servers || [];
    this.#mountGlobe(gltf);
    this.#mountCountryOverlays(overlays);
    this.#buildCountryInteractionLayer();
    this.#indexServers();
    this.#bindEvents();
    this.#resize();
    this.#startLoop();
    this.events.emit('ready', { app: this });
    return this;
  }

  on(eventName, listener) { return this.events.on(eventName, listener); }

  selectCountry(groupId, options = {}) {
    const entry = this.countryEntries.get(groupId);
    if (!entry) return false;
    if (this.selectedGroupId === groupId) {
      this.resetView({ duration: options.cameraDuration ?? 1500 });
      return true;
    }
    const duration = options.duration ?? 1500;
    const from = this.selectedGroupId;
    if (!from && !this.globalView) {
      this.#settleControls();
      this.globalView = this.#captureGlobalView();
    }
    this.selectedGroupId = groupId;
    this.setRotationEnabled(false);
    this.#ensureCountryHighlight(entry);
    this.countryTween = {
      start: performance.now(),
      duration,
      from,
      to: groupId
    };
    for (const [id, item] of this.countryEntries) {
      if (item.highlight) item.highlight.group.visible = id === groupId || id === from;
    }
    this.focusOnLocalVector(entry.center, {
      duration: options.cameraDuration ?? 1700,
      distance: options.cameraDistance ?? 10,
      source: 'country'
    });
    this.events.emit('country:selected', {
      groupId,
      group: entry.group,
      features: entry.features,
      source: options.source || 'api'
    });
    return true;
  }

  focusServer(serverId, options = {}) {
    const server = this.servers.find(item => item.id === serverId);
    if (!server) return false;
    const localVector = lonLatToUnitVector(server.longitude, server.latitude);
    if (!this.selectedGroupId && !this.globalView) {
      this.#settleControls();
      this.globalView = this.#captureGlobalView();
    }
    this.setRotationEnabled(false);
    this.focusOnLocalVector(localVector, {
      duration: options.duration ?? 1200,
      distance: options.distance ?? 3.8,
      source: 'server'
    });
    this.events.emit('server:focused', { server, source: options.source || 'api' });
    return true;
  }

  focusOnLocalVector(localVector, options = {}) {
    const local = localVector.clone().normalize();
    const center = this.#earthCenter();
    this.polarRebound = null;
    this.#pauseControls();
    this.controls.target.copy(center);
    const startPosition = this.camera.position.clone();
    this.cameraTween = {
      start: performance.now(),
      duration: options.duration ?? 1500,
      distance: options.distance ?? 10,
      local,
      startPosition,
      center,
      source: options.source || 'api'
    };
  }

  resetView(options = {}) {
    this.selectedGroupId = null;
    this.countryTween = null;
    this.polarRebound = null;
    this.#pauseControls();
    this.setRotationEnabled(true);
    for (const entry of this.countryEntries.values()) {
      if (!entry.highlight) continue;
      entry.highlight.group.visible = false;
      entry.highlight.maskMaterials.forEach(material => { material.opacity = 0; });
      entry.highlight.boundaryMaterials.forEach(material => { material.opacity = 0; });
      entry.highlight.particleMaterial.uniforms.uOpacity.value = 0;
      entry.highlight.particleMaterial.uniforms.uProgress.value = 0;
    }
    const center = this.#earthCenter();
    const currentOffset = this.camera.position.clone().sub(center);
    const fallbackDirection = currentOffset.lengthSq() > 0.000001
      ? currentOffset.normalize()
      : new THREE.Vector3(0, -1, 0);
    this.cameraTween = {
      start: performance.now(),
      duration: options.duration ?? 1500,
      distance: null,
      local: null,
      startPosition: this.camera.position.clone(),
      center,
      endPosition: this.globalView?.position.clone()
        || center.clone().add(fallbackDirection.multiplyScalar(options.distance ?? 28)),
      source: 'reset'
    };
    this.events.emit('view:reset');
  }

  setRotationEnabled(enabled) {
    this.rotationEnabled = Boolean(enabled);
    if (this.mixer) {
      for (const action of this.mixer._actions) {
        if (action.getClip().name.toLowerCase().includes('earth_rotate')) action.paused = !this.rotationEnabled;
      }
    }
    this.events.emit('rotation:changed', { enabled: this.rotationEnabled });
  }

  setTime(date) {
    this.time = date instanceof Date ? date : new Date(date);
    this.#updateSun(this.time);
    this.events.emit('time:changed', { date: this.time });
  }

  registerCountryAction(groupId, action) {
    this.events.on(`country:selected:${groupId}`, action);
  }

  dispose() {
    window.removeEventListener('resize', this._onResize);
    this.container.removeEventListener('pointermove', this._onPointerMove);
    this.container.removeEventListener('pointerdown', this._onPointerDown);
    this.container.removeEventListener('pointerup', this._onPointerUp);
    this.container.removeEventListener('pointercancel', this._onPointerCancel);
    this.controls?.removeEventListener('end', this._onControlsEnd);
    this.events.clear();
    this.renderer?.dispose();
  }

  #setupRenderer() {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.container.appendChild(this.renderer.domElement);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.rotateSpeed = 0.45;
    this.controls.zoomSpeed = 0.55;
    this.controls.minDistance = 8.2;
    this.controls.maxDistance = 36;
    // Leave a small elastic zone near both poles. The end handler below
    // springs the camera back to the safe latitude after the drag ends.
    this.controls.minPolarAngle = THREE.MathUtils.degToRad(2);
    this.controls.maxPolarAngle = THREE.MathUtils.degToRad(178);
    this.controls.enablePan = false;
    this.controls.screenSpacePanning = false;
    this.controls.target.set(0, 0, 0);
    this.controls.addEventListener('end', this._onControlsEnd);
  }

  #setupLights() {
    this.scene.add(new THREE.AmbientLight(0x52708f, 0.24));
    this.sunLight = new THREE.DirectionalLight(0xffe1bc, 2.7);
    this.sunLight.position.set(-20, -20, 18);
    this.sunLight.target.position.set(0, 0, 0);
    this.scene.add(this.sunLight, this.sunLight.target);
  }

  #loadGlb() {
    const loader = this.#createGltfLoader();
    return new Promise((resolve, reject) => loader.load(`${ASSET_ROOT}/earth_rotation_clean.glb`, resolve, undefined, reject));
  }

  #loadCountryOverlays() {
    const loader = this.#createGltfLoader();
    return new Promise((resolve, reject) => loader.load(`${ASSET_ROOT}/country_overlays.glb`, resolve, undefined, reject));
  }

  #createGltfLoader() {
    const loader = new GLTFLoader();
    const draco = new DRACOLoader();
    draco.setDecoderPath('https://www.gstatic.com/draco/versioned/decoders/1.5.7/');
    loader.setDRACOLoader(draco);
    return loader;
  }

  #mountGlobe(gltf) {
    this.globe = gltf.scene;
    this.scene.add(this.globe);
    this.earthRoot = this.globe.getObjectByName('pSphere1') || this.globe.getObjectByName('EarthRotation') || this.globe;
    this.globe.updateMatrixWorld(true);
    this.earthRoot.getWorldPosition(this.globeCenter);
    this.globe.traverse(object => {
      if (object.isLight) object.visible = false;
      if (object.name.startsWith('RaisedCountry_')) object.visible = false;
    });
    this.mixer = new THREE.AnimationMixer(this.globe);
    for (const clip of gltf.animations || []) {
      const lower = clip.name.toLowerCase();
      if (lower.includes('earth_rotate') || lower.includes('day night')) this.mixer.clipAction(clip).play();
    }
  }

  #mountCountryOverlays(gltf) {
    this.countryOverlayRoot = gltf.scene;
    this.earthRoot.add(this.countryOverlayRoot);
    this.countryOverlayRoot.traverse(object => {
      if (!object.isMesh) return;
      const geometry = object.geometry;
      const position = geometry.getAttribute('position');
      if (!position) return;
      const base = Float32Array.from(position.array);
      const raised = Float32Array.from(position.array);
      // Keep the extrusion thickness invariant. Every surface moves by the
      // same radial distance, so the bottom, top, and both ends of each wall
      // remain aligned throughout the animation.
      const raiseHeight = Number(object.userData?.raise_height) || 0.044;
      for (let index = 0; index < position.count; index += 1) {
        const offset = index * 3;
        const radius = Math.hypot(base[offset], base[offset + 1], base[offset + 2]) || 1;
        const scale = (radius + raiseHeight) / radius;
        raised[offset] *= scale;
        raised[offset + 1] *= scale;
        raised[offset + 2] *= scale;
      }
      geometry.userData.basePositions = base;
      geometry.userData.raisedPositions = raised;
      const surfaceRole = object.userData?.surface_role || 'top';
      object.material = new THREE.MeshBasicMaterial({
        color: 0xff8b3d,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        depthTest: true,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
        side: THREE.DoubleSide
      });
      object.renderOrder = 20;
      // Keep the top shell in the scene at zero opacity so the selected area
      // can be shown immediately during its raise. The actual hit target is a
      // separate GeoJSON proxy created below. Bottom and wall objects remain
      // hidden until their country starts raising.
      object.visible = surfaceRole === 'top';
      object.userData.surfaceRole = surfaceRole;
    });
  }

  #buildCountryInteractionLayer() {
    const featureGroupMap = new Map();
    for (const [groupId, group] of Object.entries(this.groups.groups || {})) {
      for (const member of group.members || []) featureGroupMap.set(member, { groupId, group });
    }
    // Picking is deliberately independent of the visible Blender surfaces.
    // The proxy stays at the globe surface while the rendered country is
    // being raised, so a click cannot be lost in a tiny triangulation gap or
    // because the selected country has moved above the globe.
    const pickMaterial = new THREE.MeshBasicMaterial({
      color: 0xff8b3d,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      depthTest: true,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      side: THREE.DoubleSide
    });
    const overlayObjects = new Map();
    this.countryOverlayRoot?.traverse(object => {
      if (!object.isMesh || !object.name.startsWith('CountrySurface_')) return;
      const data = object.userData || {};
      overlayObjects.set(
        `${data.country_iso_a3 || ''}::${data.country_name || ''}::${data.surfaceRole || data.surface_role || 'top'}`,
        object
      );
    });
    for (const feature of this.geojson.features || []) {
      const properties = feature.properties || {};
      const name = properties.name || 'Unknown';
      const iso = properties['ISO3166-1-Alpha-3'] || '';
      const groupInfo = featureGroupMap.get(name) || {
        groupId: iso && iso !== '-99' ? iso : name,
        group: { display_name: name }
      };
      if (!this.countryEntries.has(groupInfo.groupId)) {
        this.countryEntries.set(groupInfo.groupId, {
          group: { id: groupInfo.groupId, ...groupInfo.group },
          features: [],
          pickMeshes: [],
          surfaces: [],
          sourceGeometries: [],
          highlight: null,
          center: new THREE.Vector3()
        });
      }
      const entry = this.countryEntries.get(groupInfo.groupId);
      const key = `${iso}::${name}`;
      // Generate one conforming top mesh from GeoJSON and use a clone as the
      // transparent hit proxy. The old exported top mesh could contain a
      // triangulation seam, especially around the Antarctic pole, so it is
      // kept out of the render while Blender remains authoritative for the
      // bottom and wall objects.
      const exportedTop = overlayObjects.get(`${key}::top`);
      if (exportedTop) exportedTop.visible = false;
      const displayGeometry = buildFeatureGeometry(feature, 1.006, 1.05, true);
      const pickGeometry = displayGeometry.clone();
      const pickPositions = pickGeometry.getAttribute('position');
      if (pickPositions) {
        pickGeometry.userData.basePositions = Float32Array.from(pickPositions.array);
        pickGeometry.userData.raisedPositions = Float32Array.from(pickPositions.array);
      }
      const pick = new THREE.Mesh(pickGeometry, pickMaterial);
      const userData = {
        countryName: name,
        countryIsoA3: iso,
        countryGroupId: groupInfo.groupId,
        feature
      };
      pick.name = `CountryPick_${iso}_${name}`;
      pick.userData = userData;
      pick.renderOrder = 40;
      pick.frustumCulled = false;
      this.earthRoot.add(pick);
      this.countryPickMeshes.push(pick);

      // The filled country shell is deliberately excluded from highlighting.
      // Keeping only the transparent pick proxy removes the triangulation
      // artifacts from the visual path. The visible selection is built from a
      // holographic boundary and a point cloud below.
      const surfaces = [];
      for (const role of ['bottom', 'walls']) {
        const exported = overlayObjects.get(`${key}::${role}`);
        if (exported) exported.visible = false;
      }
      entry.features.push(feature);
      entry.pickMeshes.push(pick);
      entry.surfaces.push(...surfaces);
      entry.sourceGeometries.push(displayGeometry);
      entry.center.add(featureCenter(feature));
    }
    for (const entry of this.countryEntries.values()) entry.center.normalize();
  }

  #indexServers() {
    this.globe.traverse(object => {
      if (object.name.startsWith('Server_') && object.userData?.server_id) this.serverObjects.set(object.userData.server_id, object);
      if (object.name.includes('_Icon_')) this.serverMeshes.push(object);
    });
  }

  #ensureCountryHighlight(entry) {
    if (entry.highlight) return entry.highlight;
    const group = new THREE.Group();
    group.name = `CountryHologram_${entry.group.id}`;
    group.visible = false;
    this.earthRoot.add(group);

    const maskMaterials = [];
    for (let sourceIndex = 0; sourceIndex < entry.sourceGeometries.length; sourceIndex += 1) {
      const source = entry.sourceGeometries[sourceIndex];
      // Antarctica is a polar cap whose filled triangulation can sit below
      // the globe at grazing angles. Its hologram stays outline-plus-particles
      // only, which avoids bringing polar radial artifacts back into view.
      if (entry.features[sourceIndex]?.properties?.name === 'Antarctica') continue;
      const material = new THREE.MeshBasicMaterial({
        color: 0x03141d,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        depthTest: true,
        side: THREE.DoubleSide
      });
      const mask = new THREE.Mesh(source.clone(), material);
      mask.renderOrder = 29;
      group.add(mask);
      maskMaterials.push(material);
    }

    const boundaryMaterials = [];
    for (const feature of entry.features) {
      const rings = featureBoundaryRings(feature, 1.018);
      for (const points of rings) {
        const geometry = new THREE.BufferGeometry().setFromPoints(points);
        const glowMaterial = new THREE.LineBasicMaterial({
          color: 0x28c8e8,
          transparent: true,
          opacity: 0,
          depthWrite: false,
          depthTest: true,
          blending: THREE.AdditiveBlending,
          side: THREE.DoubleSide
        });
        const coreMaterial = new THREE.LineBasicMaterial({
          color: 0x7defff,
          transparent: true,
          opacity: 0,
          depthWrite: false,
          depthTest: true,
          blending: THREE.AdditiveBlending,
          side: THREE.DoubleSide
        });
        const glow = new THREE.LineLoop(geometry, glowMaterial);
        const core = new THREE.LineLoop(geometry.clone(), coreMaterial);
        glow.scale.setScalar(1.0015);
        glow.renderOrder = 30;
        core.renderOrder = 31;
        group.add(glow, core);
        boundaryMaterials.push(glowMaterial, coreMaterial);
      }
    }

    const particleGeometries = entry.sourceGeometries
      .map(source => sampleParticleGeometry(source, 2400, 1.022));
    const particlePositions = [];
    const particleSizes = [];
    const particlePhases = [];
    const particleSeeds = [];
    for (const geometry of particleGeometries) {
      const position = geometry.getAttribute('position');
      const sizes = geometry.getAttribute('aSize');
      const phases = geometry.getAttribute('aPhase');
      const seeds = geometry.getAttribute('aSeed');
      for (let i = 0; i < position.count; i += 1) {
        particlePositions.push(position.getX(i), position.getY(i), position.getZ(i));
        particleSizes.push(sizes.getX(i));
        particlePhases.push(phases.getX(i));
        particleSeeds.push(seeds.getX(i));
      }
      geometry.dispose();
    }
    const particleGeometry = new THREE.BufferGeometry();
    particleGeometry.setAttribute('position', new THREE.Float32BufferAttribute(particlePositions, 3));
    particleGeometry.setAttribute('aSize', new THREE.Float32BufferAttribute(particleSizes, 1));
    particleGeometry.setAttribute('aPhase', new THREE.Float32BufferAttribute(particlePhases, 1));
    particleGeometry.setAttribute('aSeed', new THREE.Float32BufferAttribute(particleSeeds, 1));
    const particleMaterial = new THREE.ShaderMaterial({
      vertexShader: COUNTRY_PARTICLE_VERTEX,
      fragmentShader: COUNTRY_PARTICLE_FRAGMENT,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uTime: { value: 0 },
        uProgress: { value: 0 },
        uOpacity: { value: 0 },
        uColorA: { value: new THREE.Color(0x3dc5e0) },
        uColorB: { value: new THREE.Color(0xffb25a) }
      }
    });
    const particles = new THREE.Points(particleGeometry, particleMaterial);
    particles.renderOrder = 32;
    group.add(particles);
    entry.highlight = { group, maskMaterials, boundaryMaterials, particleMaterial, particles };
    return entry.highlight;
  }

  #bindEvents() {
    window.addEventListener('resize', this._onResize);
    this.container.addEventListener('pointermove', this._onPointerMove);
    this.container.addEventListener('pointerdown', this._onPointerDown);
    this.container.addEventListener('pointerup', this._onPointerUp);
    this.container.addEventListener('pointercancel', this._onPointerCancel);
  }

  #handlePointerMove(event) {
    if (this.pointerDown) {
      const dx = event.clientX - this.pointerDown.x;
      const dy = event.clientY - this.pointerDown.y;
      if (dx * dx + dy * dy > 36) this.pointerDown.moved = true;
      const now = performance.now();
      const elapsed = now - this.pointerDown.lastSampleTime;
      if (elapsed > 0) {
        const phi = this.#cameraPolar();
        const spherical = new THREE.Spherical().setFromVector3(
          this.camera.position.clone().sub(this.#earthCenter())
        );
        const velocity = THREE.MathUtils.clamp(
          (phi - this.pointerDown.lastPolar) / (elapsed / 1000),
          -3.5,
          3.5
        );
        const thetaDelta = THREE.MathUtils.euclideanModulo(
          spherical.theta - this.pointerDown.lastTheta + Math.PI,
          Math.PI * 2
        ) - Math.PI;
        const thetaVelocity = THREE.MathUtils.clamp(
          thetaDelta / (elapsed / 1000),
          -3.5,
          3.5
        );
        this.pointerDown.polarVelocity = THREE.MathUtils.lerp(
          this.pointerDown.polarVelocity,
          velocity,
          0.35
        );
        this.pointerDown.thetaVelocity = THREE.MathUtils.lerp(
          this.pointerDown.thetaVelocity,
          thetaVelocity,
          0.35
        );
        this.pointerDown.lastPolar = phi;
        this.pointerDown.lastTheta = spherical.theta;
        this.pointerDown.lastSampleTime = now;
      }
      this.container.style.cursor = this.pointerDown.moved ? 'grabbing' : 'grab';
      return;
    }
    const hit = this.#raycast(event);
    this.container.style.cursor = hit ? 'pointer' : 'grab';
    this.events.emit('pointer:hover', hit ? hit.object.userData : null);
  }

  #handlePointerDown(event) {
    const now = performance.now();
    this.pointerDown = {
      x: event.clientX,
      y: event.clientY,
      hit: this.#raycast(event),
      moved: false,
      lastSampleTime: now,
      lastPolar: this.#cameraPolar(),
      lastTheta: new THREE.Spherical().setFromVector3(
        this.camera.position.clone().sub(this.#earthCenter())
      ).theta,
      polarVelocity: 0,
      thetaVelocity: 0
    };
    this.container.style.cursor = 'grabbing';
  }

  #handlePointerUp(event) {
    const pointerDown = this.pointerDown;
    this.pointerDown = null;
    if (!pointerDown) return;
    if (pointerDown.moved) {
      this.#handleControlsEnd(pointerDown);
      return;
    }
    const dx = event.clientX - pointerDown.x;
    const dy = event.clientY - pointerDown.y;
    if (dx * dx + dy * dy > 36) {
      this.#handleControlsEnd(pointerDown);
      return;
    }

    const hit = pointerDown.hit || this.#raycast(event);
    if (!hit) return;
    const data = this.#findServerData(hit.object) || hit.object.userData || {};
    if (data.server_id) {
      this.focusServer(data.server_id, { source: 'pointer' });
      return;
    }
    if (data.countryGroupId) {
      this.selectCountry(data.countryGroupId, { source: 'pointer' });
      this.events.emit(`country:selected:${data.countryGroupId}`, data);
    }
    this.#handleControlsEnd(pointerDown);
  }

  #findServerData(object) {
    let current = object;
    while (current) {
      if (current.userData?.server_id) return current.userData;
      current = current.parent;
    }
    return null;
  }

  #raycast(event) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const frontPoint = this.raycaster.ray.intersectSphere(
      new THREE.Sphere(this.#earthCenter(), this.planetRadius * 1.01),
      new THREE.Vector3()
    );
    const frontDistance = frontPoint
      ? this.raycaster.ray.origin.distanceTo(frontPoint)
      : Number.POSITIVE_INFINITY;
    const hits = this.raycaster.intersectObjects([...this.serverMeshes, ...this.countryPickMeshes], false);
    // A ray can intersect a country on the far hemisphere after it has passed
    // through an ocean on the near side. Only accept hits at or before the
    // first globe surface intersection.
    const frontHit = hits.find(hit => hit.distance <= frontDistance + 0.2);
    if (frontHit) return frontHit;
    return null;
  }

  #earthCenter() {
    return this.globeCenter.clone();
  }

  #cameraPolar() {
    return new THREE.Spherical().setFromVector3(
      this.camera.position.clone().sub(this.#earthCenter())
    ).phi;
  }

  #settleControls() {
    if (!this.controls) return;
    const position = this.camera.position.clone();
    const quaternion = this.camera.quaternion.clone();
    const damping = this.controls.enableDamping;
    this.controls.enableDamping = false;
    this.controls.update();
    this.controls.enableDamping = damping;
    // OrbitControls has no public API for clearing sphericalDelta. Consume it
    // once, then restore the visible pose so the cleanup itself cannot create
    // a release-time jump.
    this.camera.position.copy(position);
    this.camera.quaternion.copy(quaternion);
  }

  #pauseControls() {
    if (!this.controls) return;
    this.#settleControls();
    this.controls.enabled = false;
  }

  #resumeControls() {
    if (!this.controls) return;
    this.controls.target.copy(this.#earthCenter());
    this.controls.enabled = true;
    this.controls.enableDamping = true;
    this.controls.update();
  }

  #captureGlobalView() {
    return {
      position: this.camera.position.clone(),
      target: this.controls.target.clone()
    };
  }

  #constrainPolarDirection(direction) {
    const spherical = new THREE.Spherical().setFromVector3(direction);
    spherical.phi = THREE.MathUtils.clamp(
      spherical.phi,
      Math.PI / 2 - POLAR_SAFE_TILT,
      Math.PI / 2 + POLAR_SAFE_TILT
    );
    return new THREE.Vector3().setFromSpherical(spherical).normalize();
  }

  #handleControlsEnd(release = this.pointerDown) {
    if (!this.controls || this.cameraTween || this.pointerDown) return;
    // Consume the final OrbitControls damping delta before measuring the
    // released camera position. This prevents a second, visible nudge during
    // the spring-back animation.
    this.#settleControls();
    const center = this.#earthCenter();
    const offset = this.camera.position.clone().sub(center);
    const spherical = new THREE.Spherical().setFromVector3(offset);
    // The requested visual limit is approximately 45° latitude. The same
    // limit is used for country focus directions so a polar country cannot
    // bypass the elastic camera boundary.
    const minPolar = Math.PI / 2 - POLAR_SAFE_TILT;
    const maxPolar = Math.PI / 2 + POLAR_SAFE_TILT;
    const targetPolar = THREE.MathUtils.clamp(spherical.phi, minPolar, maxPolar);
    if (Math.abs(targetPolar - spherical.phi) < 0.0001) {
      // The user may have dragged back inside the safe band while the spring
      // was paused. Discard the old target instead of resuming that stale
      // rebound on release.
      this.polarRebound = null;
      this.#resumeControls();
      return;
    }

    this.polarRebound = {
      start: performance.now(),
      lastTime: performance.now(),
      radius: spherical.radius,
      theta: spherical.theta,
      polar: spherical.phi,
      targetPolar,
      velocity: release?.polarVelocity || 0,
      thetaVelocity: release?.thetaVelocity || 0,
      center
    };
    this.controls.enableDamping = false;
    // Keep the control listener active while the spring is running. A new
    // pointer gesture can pause the spring on its first pointerdown event.
    this.controls.enabled = true;
  }

  #updateCameraTween(now) {
    if (!this.cameraTween) return;
    const tween = this.cameraTween;
    const progress = Math.min(1, (now - tween.start) / tween.duration);
    const eased = easeInOutCubic(progress);
    let endPosition = tween.endPosition;
    if (tween.local) {
      const center = tween.center;
      const worldPoint = this.earthRoot.localToWorld(tween.local.clone());
      const normal = this.#constrainPolarDirection(worldPoint.clone().sub(center).normalize());
      endPosition = center.clone().add(normal.multiplyScalar(this.planetRadius + tween.distance));
    }
    this.camera.position.lerpVectors(tween.startPosition, endPosition, eased);
    this.camera.lookAt(tween.center);
    this.controls.target.copy(tween.center);
    if (progress >= 1) {
      this.cameraTween = null;
      if (tween.source === 'reset') this.globalView = null;
      this.#resumeControls();
      this.events.emit('camera:focus-complete', { source: tween.source });
    }
  }

  #updatePolarRebound(now) {
    if (!this.polarRebound) return;
    if (this.pointerDown) return;
    const rebound = this.polarRebound;
    const elapsed = Math.min(0.05, Math.max(0.001, (now - rebound.lastTime) / 1000));
    rebound.lastTime = now;
    const displacement = rebound.targetPolar - rebound.polar;
    const springStrength = 160;
    const damping = 18;
    rebound.velocity += (displacement * springStrength - rebound.velocity * damping) * elapsed;
    rebound.polar += rebound.velocity * elapsed;
    rebound.theta += rebound.thetaVelocity * elapsed;
    rebound.thetaVelocity *= Math.exp(-6 * elapsed);
    const offset = new THREE.Vector3().setFromSpherical(new THREE.Spherical(
      rebound.radius,
      rebound.polar,
      rebound.theta
    ));
    this.camera.position.copy(rebound.center).add(offset);
    this.camera.lookAt(rebound.center);
    this.controls.target.copy(rebound.center);
    if (
      Math.abs(rebound.targetPolar - rebound.polar) < 0.0008
      && Math.abs(rebound.velocity) < 0.008
      && Math.abs(rebound.thetaVelocity) < 0.008
    ) {
      const endOffset = new THREE.Vector3().setFromSpherical(new THREE.Spherical(
        rebound.radius,
        rebound.targetPolar,
        rebound.theta
      ));
      this.camera.position.copy(rebound.center).add(endOffset);
      this.camera.lookAt(rebound.center);
      this.polarRebound = null;
      this.#resumeControls();
    }
  }

  #updateCountryTween(now) {
    if (!this.countryTween) return;
    const tween = this.countryTween;
    const progress = Math.min(1, (now - tween.start) / tween.duration);
    const eased = easeOutCubic(progress);
    for (const [id, entry] of this.countryEntries) {
      let value = 0;
      if (id === tween.to) value = eased;
      else if (id === tween.from) value = 1 - eased;
      if (entry.highlight && (id === tween.to || id === tween.from)) {
        entry.highlight.group.visible = value > 0.001;
        entry.highlight.maskMaterials.forEach(material => {
          material.opacity = value * 0.74;
        });
        entry.highlight.boundaryMaterials.forEach((material, index) => {
          material.opacity = value * (index % 2 === 0 ? 0.42 : 0.78);
        });
        entry.highlight.particleMaterial.uniforms.uOpacity.value = value;
        entry.highlight.particleMaterial.uniforms.uProgress.value = value;
      }
    }
    if (progress >= 1) this.countryTween = null;
  }

  #updateSun(date) {
    const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
    const dayOfYear = Math.floor((date.getTime() - day) / 86400000) + 1;
    const declination = THREE.MathUtils.degToRad(-23.44 * Math.cos(THREE.MathUtils.degToRad((360 / 365) * (dayOfYear + 10))));
    const utcHours = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
    const subsolarLongitude = 180 - utcHours * 15;
    const direction = lonLatToUnitVector(subsolarLongitude, THREE.MathUtils.radToDeg(declination), 30);
    this.sunLight.position.copy(direction);
    this.sunLight.target.position.set(0, 0, 0);
    this.sunLight.target.updateMatrixWorld();
  }

  #resize() {
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  }

  #startLoop() {
    const tick = now => {
      const delta = this.clock.getDelta();
      if (this.mixer && this.rotationEnabled) this.mixer.update(delta);
      this.#updateCameraTween(now);
      this.#updatePolarRebound(now);
      this.#updateCountryTween(now);
      this.#updateSun(new Date());
      for (const entry of this.countryEntries.values()) {
        if (entry.highlight) entry.highlight.particleMaterial.uniforms.uTime.value = now * 0.001;
      }
      if (!this.cameraTween && (!this.polarRebound || this.pointerDown)) this.controls.update();
      this.renderer.render(this.scene, this.camera);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
}
