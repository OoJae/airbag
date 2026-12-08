/**
 * The landing's one 3D object: an airbag. A single sphere mesh whose vertex shader blends a flat,
 * pleated, crumpled panel (inflate 0) into a stitched nylon cushion (inflate 1), with normals
 * recomputed in the shader by finite differences so the fabric lights correctly at every stage.
 * Loaded with a dynamic import on `/` only; nothing here runs on the server.
 */
import {
  ACESFilmicToneMapping,
  Color,
  DirectionalLight,
  Mesh,
  MeshPhysicalMaterial,
  PerspectiveCamera,
  PMREMGenerator,
  Scene,
  SphereGeometry,
  SRGBColorSpace,
  WebGLRenderer,
  type WebGLProgramParametersWithUniforms,
} from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";

// Ashima 3D simplex noise (MIT), compact.
const NOISE = /* glsl */ `
vec3 ab_mod289(vec3 x){return x-floor(x*(1.0/289.0))*289.0;}
vec4 ab_mod289(vec4 x){return x-floor(x*(1.0/289.0))*289.0;}
vec4 ab_perm(vec4 x){return ab_mod289(((x*34.0)+10.0)*x);}
vec4 ab_tis(vec4 r){return 1.79284291400159-0.85373472095314*r;}
float ab_snoise(vec3 v){
  const vec2 C=vec2(1.0/6.0,1.0/3.0);const vec4 D=vec4(0.0,0.5,1.0,2.0);
  vec3 i=floor(v+dot(v,C.yyy));vec3 x0=v-i+dot(i,C.xxx);
  vec3 g=step(x0.yzx,x0.xyz);vec3 l=1.0-g;vec3 i1=min(g.xyz,l.zxy);vec3 i2=max(g.xyz,l.zxy);
  vec3 x1=x0-i1+C.xxx;vec3 x2=x0-i2+C.yyy;vec3 x3=x0-D.yyy;i=ab_mod289(i);
  vec4 p=ab_perm(ab_perm(ab_perm(i.z+vec4(0.0,i1.z,i2.z,1.0))+i.y+vec4(0.0,i1.y,i2.y,1.0))+i.x+vec4(0.0,i1.x,i2.x,1.0));
  float n_=0.142857142857;vec3 ns=n_*D.wyz-D.xzx;vec4 j=p-49.0*floor(p*ns.z*ns.z);
  vec4 x_=floor(j*ns.z);vec4 y_=floor(j-7.0*x_);vec4 x=x_*ns.x+ns.yyyy;vec4 y=y_*ns.x+ns.yyyy;vec4 h=1.0-abs(x)-abs(y);
  vec4 b0=vec4(x.xy,y.xy);vec4 b1=vec4(x.zw,y.zw);vec4 s0=floor(b0)*2.0+1.0;vec4 s1=floor(b1)*2.0+1.0;vec4 sh=-step(h,vec4(0.0));
  vec4 a0=b0.xzyw+s0.xzyw*sh.xxyy;vec4 a1=b1.xzyw+s1.xzyw*sh.zzww;
  vec3 p0=vec3(a0.xy,h.x);vec3 p1=vec3(a0.zw,h.y);vec3 p2=vec3(a1.xy,h.z);vec3 p3=vec3(a1.zw,h.w);
  vec4 norm=ab_tis(vec4(dot(p0,p0),dot(p1,p1),dot(p2,p2),dot(p3,p3)));p0*=norm.x;p1*=norm.y;p2*=norm.z;p3*=norm.w;
  vec4 m=max(0.5-vec4(dot(x0,x0),dot(x1,x1),dot(x2,x2),dot(x3,x3)),0.0);m=m*m;
  return 105.0*dot(m*m,vec4(dot(p0,x0),dot(p1,x1),dot(p2,x2),dot(p3,x3)));
}
`;

// Where a point of the unit sphere ends up for a given inflation.
const SHAPE = /* glsl */ `
uniform float uInflate;
uniform float uTime;
varying float vRim;
varying float vAng;
varying float vInflate;
vec3 ab_shape(vec3 p){
  float u = clamp(uInflate, 0.0, 1.25);
  // inflated: a cushion, squarer than an ellipsoid, pinched along the stitched rim seam
  vec3 q = sign(p) * pow(abs(p), vec3(0.78, 0.82, 1.0));
  vec3 cushion = q * vec3(1.32, 1.0, 0.62);
  float rim = exp(-(p.z * p.z) / 0.0035);
  cushion.xy *= 1.0 - 0.05 * rim;
  cushion.z *= 1.0 - 0.16 * exp(-(p.z * p.z) / 0.02);
  // folded: a flat, boxy pack, accordion-pleated across its width, lightly crumpled
  vec3 b = sign(p) * pow(abs(p), vec3(0.42, 0.42, 1.0));
  vec3 folded = vec3(b.x * 0.92, b.y * 0.6, p.z * 0.07);
  folded.z += 0.055 * sin(b.x * 24.0) * (1.0 - 0.6 * abs(b.y));
  vec3 crumple = vec3(ab_snoise(p * 3.1 + 4.1), ab_snoise(p * 3.1 + 9.7), ab_snoise(p * 3.1 + 1.9));
  folded += crumple * 0.018;
  // slack that the pressure smooths out, plus fine wrinkles near the seam that stay
  float slack = ab_snoise(p * 6.0 + uTime * 0.04) * (0.02 * (1.0 - min(u, 1.0)) + 0.004 + 0.01 * rim * min(u, 1.0));
  vec3 s = mix(folded, cushion, u);
  return s + normalize(p) * slack;
}
`;

export interface AirbagScene {
  setInflate(v: number): void;
  setZoom(v: number): void;
  setActive(on: boolean): void;
  resize(): void;
  dispose(): void;
}

export function createAirbagScene(canvas: HTMLCanvasElement, opts: { lowPower?: boolean } = {}): AirbagScene | null {
  let renderer: WebGLRenderer;
  try {
    renderer = new WebGLRenderer({ canvas, antialias: !opts.lowPower, alpha: true, powerPreference: "high-performance" });
  } catch {
    return null;
  }
  if (!renderer.capabilities.isWebGL2) {
    renderer.dispose();
    return null;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, opts.lowPower ? 1.5 : 1.75));
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new Scene();
  const pmrem = new PMREMGenerator(renderer);
  const env = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = env;

  const camera = new PerspectiveCamera(30, 1, 0.1, 50);
  camera.position.set(0, 0, 6);

  const key = new DirectionalLight(new Color("#fff6e5"), 1.6);
  key.position.set(-3, 4, 5);
  scene.add(key);

  const seg = opts.lowPower ? [96, 72] : [160, 120];
  const geometry = new SphereGeometry(1, seg[0], seg[1]);
  const material = new MeshPhysicalMaterial({
    color: new Color("#f3f1ea"),
    roughness: 0.78,
    sheen: 1,
    sheenRoughness: 0.55,
    sheenColor: new Color("#ffffff"),
    clearcoat: 0.08,
    clearcoatRoughness: 0.6,
  });
  const uniforms = { uInflate: { value: 0 }, uTime: { value: 0 } };
  material.onBeforeCompile = (shader: WebGLProgramParametersWithUniforms) => {
    shader.uniforms.uInflate = uniforms.uInflate;
    shader.uniforms.uTime = uniforms.uTime;
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", `#include <common>\n${NOISE}\n${SHAPE}`)
      .replace(
        "#include <beginnormal_vertex>",
        /* glsl */ `
        vec3 ab_p = normalize(position);
        vec3 ab_up = abs(ab_p.y) > 0.99 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
        vec3 ab_t = normalize(cross(ab_up, ab_p));
        vec3 ab_b = normalize(cross(ab_p, ab_t));
        float ab_e = 0.01;
        vec3 ab_s0 = ab_shape(ab_p);
        vec3 ab_s1 = ab_shape(normalize(ab_p + ab_t * ab_e));
        vec3 ab_s2 = ab_shape(normalize(ab_p + ab_b * ab_e));
        vec3 objectNormal = normalize(cross(ab_s1 - ab_s0, ab_s2 - ab_s0));
        if (dot(objectNormal, ab_s0) < 0.0) objectNormal = -objectNormal;
        #ifdef USE_TANGENT
          vec3 objectTangent = vec3(tangent.xyz);
        #endif
        `,
      )
      .replace("#include <begin_vertex>", "vec3 transformed = ab_s0;\n vRim = exp(-(ab_p.z * ab_p.z) / 0.0016);\n vAng = atan(ab_p.y, ab_p.x);\n vInflate = clamp(uInflate, 0.0, 1.0);");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying float vRim;\nvarying float vAng;\nvarying float vInflate;")
      .replace(
        "#include <color_fragment>",
        /* glsl */ `#include <color_fragment>
        // the stitched seam around the rim: a shadowed band with stitches, visible once inflated
        float ab_stitch = step(0.5, fract(vAng * 72.0 / 6.28318));
        diffuseColor.rgb *= 1.0 - vInflate * vRim * (0.14 + 0.2 * ab_stitch);`,
      );
  };
  const mesh = new Mesh(geometry, material);
  mesh.rotation.set(0.35, -0.5, 0.08);
  scene.add(mesh);

  let inflate = 0;
  let zoom = 0;
  // framing: portrait screens keep the bag smaller and higher, clear of the hero copy
  let baseZ = 6;
  let lift = 0;
  let active = false;
  let raf = 0;
  let last = performance.now();
  let t = 0;

  const frame = (now: number) => {
    raf = active ? requestAnimationFrame(frame) : 0;
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    t += dt;
    uniforms.uTime.value = t;
    uniforms.uInflate.value = inflate;
    // a slow turn while it sits folded; it squares up to the camera as it deploys
    const folded = 1 - Math.min(1, inflate);
    mesh.rotation.y = -0.5 * folded + Math.sin(t * 0.35) * 0.18 * folded - 0.08 * (1 - folded);
    mesh.rotation.x = 0.95 * folded + 0.06;
    mesh.scale.setScalar(1 + zoom * (lift > 0 ? 3.4 : 2.6));
    mesh.position.y = lift * (1 - zoom);
    camera.position.z = baseZ - zoom * 1.2;
    renderer.render(scene, camera);
  };

  const api: AirbagScene = {
    setInflate(v) {
      inflate = v;
      if (!active) renderer.render(scene, camera);
    },
    setZoom(v) {
      zoom = v;
    },
    setActive(on) {
      if (on === active) return;
      active = on;
      if (on) {
        last = performance.now();
        raf = requestAnimationFrame(frame);
      } else if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    },
    resize() {
      const w = canvas.clientWidth || 1;
      const h = canvas.clientHeight || 1;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      const portrait = w / h < 0.8;
      camera.fov = portrait ? 40 : 30;
      baseZ = portrait ? 8.6 : 6;
      lift = portrait ? 0.55 : 0;
      camera.updateProjectionMatrix();
      renderer.render(scene, camera);
    },
    dispose() {
      api.setActive(false);
      geometry.dispose();
      material.dispose();
      env.dispose();
      pmrem.dispose();
      renderer.dispose();
    },
  };
  api.resize();
  return api;
}
