import * as THREE from 'three';

/** Every layer material passes the UVs straight through. */
const PASS_THROUGH_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

/**
 * A layer drawn through another layer's alpha, for irises and catchlights inside
 * the eye white. The layer's own texture moves with the gaze (`uGazeOffset`) and
 * scales about its centre (`uScale`); the mask stays put, squashed toward its
 * middle as the eye closes (`uOpenness`), so nothing shows outside the eye.
 *
 * The mask is sampled with this layer's UVs, so the layer and its mask must share
 * a box (and move together).
 */
export function createClippedIrisMaterial(colorMap: THREE.Texture, scleraMaskMap: THREE.Texture): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
    uniforms: {
      uMap: { value: colorMap },
      uMaskMap: { value: scleraMaskMap },
      uGazeOffset: { value: new THREE.Vector2(0, 0) },
      uOpenness: { value: 1.0 },
      uScale: { value: 1.0 },
      uOpacity: { value: 1.0 },
      uBrightBoost: { value: 0.0 },
    },
    vertexShader: PASS_THROUGH_VERTEX,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMap;
      uniform sampler2D uMaskMap;
      uniform vec2 uGazeOffset;
      uniform float uOpenness;
      uniform float uScale;
      uniform float uOpacity;
      uniform float uBrightBoost;
      varying vec2 vUv;

      void main() {
        // The eye white, squashed vertically as the eye closes.
        float openSafe = max(uOpenness, 0.02);
        vec2 maskUv = vec2(vUv.x, 0.5 + (vUv.y - 0.5) / openSafe);
        if (maskUv.y < 0.0 || maskUv.y > 1.0) discard;

        // Tightened a little so the iris stays inside the white's soft edge.
        float maskAlpha = texture2D(uMaskMap, maskUv).a;
        maskAlpha = smoothstep(0.08, 0.42, maskAlpha);
        if (maskAlpha < 0.01) discard;

        // The iris itself, shifted by the gaze and scaled about its centre.
        vec2 centered = (vUv - vec2(0.5) - uGazeOffset) / max(uScale, 0.2);
        vec2 sampleUv = centered + vec2(0.5);
        if (sampleUv.x < 0.0 || sampleUv.x > 1.0 || sampleUv.y < 0.0 || sampleUv.y > 1.0) discard;

        vec4 tex = texture2D(uMap, sampleUv);
        float finalAlpha = tex.a * maskAlpha * uOpacity;
        if (finalAlpha < 0.008) discard;

        vec3 rgb = tex.rgb + vec3(uBrightBoost * 0.14);
        gl_FragColor = vec4(clamp(rgb, 0.0, 1.0), finalAlpha);
        #include <colorspace_fragment>
      }
    `,
  });
}

/** A plain textured character layer with an opacity uniform. */
export function createDeformableLayerMaterial(colorMap: THREE.Texture): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
    uniforms: {
      uMap: { value: colorMap },
      uOpacity: { value: 1.0 },
    },
    vertexShader: PASS_THROUGH_VERTEX,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMap;
      uniform float uOpacity;
      varying vec2 vUv;

      void main() {
        vec4 tex = texture2D(uMap, vUv);
        float a = tex.a * uOpacity;
        if (a < 0.008) discard;
        gl_FragColor = vec4(tex.rgb, a);
        #include <colorspace_fragment>
      }
    `,
  });
}

/**
 * Background plane material with an optional soft-focus blur, used to throw the
 * scene out of focus behind a closeup. `uBlur` is the blur radius in UV units
 * (0 = sharp); `uLodBias` picks a matching mip level so the taps stay smooth.
 */
export function createBackgroundPlaneMaterial(colorMap: THREE.Texture, isOpaque: boolean): THREE.ShaderMaterial {
  const image = colorMap.image as { width: number; height: number };
  return new THREE.ShaderMaterial({
    transparent: !isOpaque,
    depthWrite: isOpaque,
    depthTest: true,
    side: THREE.DoubleSide,
    uniforms: {
      uMap: { value: colorMap },
      uOpacity: { value: 1.0 },
      uBlur: { value: 0.0 },
      uLodBias: { value: 0.0 },
      uAspect: { value: image.width / image.height },
    },
    vertexShader: PASS_THROUGH_VERTEX,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMap;
      uniform float uOpacity;
      uniform float uBlur;
      uniform float uLodBias;
      uniform float uAspect;
      varying vec2 vUv;

      // Accumulate premultiplied colour so transparent texels do not darken edges.
      void tap(vec2 offset, float weight, inout vec4 acc, inout float total) {
        vec4 t = texture2D(uMap, vUv + offset * vec2(uBlur, uBlur * uAspect), uLodBias);
        acc += vec4(t.rgb * t.a, t.a) * weight;
        total += weight;
      }

      void main() {
        vec4 tex;
        if (uBlur < 0.00005) {
          tex = texture2D(uMap, vUv);
        } else {
          vec4 acc = vec4(0.0);
          float total = 0.0;
          tap(vec2(0.0), 1.0, acc, total);
          for (int i = 0; i < 6; i++) {
            float a = float(i) * 1.0471976;
            tap(vec2(cos(a), sin(a)) * 0.5, 0.8, acc, total);
            tap(vec2(cos(a + 0.5235988), sin(a + 0.5235988)), 0.5, acc, total);
          }
          acc /= total;
          tex = vec4(acc.a > 0.0001 ? acc.rgb / acc.a : vec3(0.0), acc.a);
        }
        float a = tex.a * uOpacity;
        if (a < 0.008) discard;
        gl_FragColor = vec4(tex.rgb, a);
        #include <colorspace_fragment>
      }
    `,
  });
}

/**
 * The mesh overlay for the Mesh and Layers views: the grid is drawn strongly over
 * the layer's artwork and faintly over its transparent margins.
 */
export function createDeformableWireframeMaterial(colorMap: THREE.Texture, colorHex: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    wireframe: true,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    uniforms: {
      uMap: { value: colorMap },
      uColor: { value: new THREE.Color(colorHex) },
      uOpacity: { value: 0.42 },
    },
    vertexShader: PASS_THROUGH_VERTEX,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMap;
      uniform vec3 uColor;
      uniform float uOpacity;
      varying vec2 vUv;

      void main() {
        float texA = texture2D(uMap, vUv).a;
        float a = uOpacity * (0.14 + 0.86 * smoothstep(0.05, 0.35, texA));
        if (a < 0.02) discard;
        gl_FragColor = vec4(uColor, a);
        #include <colorspace_fragment>
      }
    `,
  });
}
