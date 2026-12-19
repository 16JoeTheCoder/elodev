import { useEffect, useRef, useState } from "react";
import gsap from "gsap";
import {
  Color,
  Mesh,
  MeshBasicNodeMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  WebGPURenderer,
} from "three/webgpu";
import {
  abs,
  clamp,
  cos,
  float,
  fract,
  length,
  max,
  mix,
  positionLocal,
  pow,
  sin,
  smoothstep,
  uniform,
  uv,
  vec2,
  vec3,
} from "three/tsl";
import { getScrollProgress } from "../lib/smoothScroll";

export default function HeroShaderCanvas() {
  const containerRef = useRef<HTMLDivElement>(null);
  const [fallback, setFallback] = useState<boolean>(() => {
    if (typeof window === "undefined") return true;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });

  useEffect(() => {
    if (fallback) return;
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    let visible = true;
    let tickerAttached = false;
    let initialized = false;

    const uTime = uniform(0);
    const uScroll = uniform(0);
    const uPointerX = uniform(0);
    const uPointerY = uniform(0);

    const pointerTarget = { x: 0, y: 0 };
    const pointerCurrent = { x: 0, y: 0 };

    let renderer: WebGPURenderer | null = null;
    let geometry: PlaneGeometry | null = null;
    let material: MeshBasicNodeMaterial | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let intersectionObserver: IntersectionObserver | null = null;

    const scene = new Scene();
    const camera = new PerspectiveCamera(46, 16 / 9, 0.1, 100);
    camera.position.set(0, 4.4, 8.6);
    camera.lookAt(0, -0.8, 0);

    const onPointerMove = (e: PointerEvent) => {
      const w = window.innerWidth || 1;
      const h = window.innerHeight || 1;
      pointerTarget.x = (e.clientX / w) * 2 - 1;
      pointerTarget.y = -((e.clientY / h) * 2 - 1);
    };

    const onTick = (_time: number, deltaMs: number) => {
      if (disposed || !visible || !initialized || !renderer) return;
      const dt = Math.min(deltaMs, 50) * 0.001;
      uTime.value += dt;

      const damp = 1 - Math.exp(-5.5 * dt);
      pointerCurrent.x += (pointerTarget.x - pointerCurrent.x) * damp;
      pointerCurrent.y += (pointerTarget.y - pointerCurrent.y) * damp;

      uPointerX.value = pointerCurrent.x;
      uPointerY.value = pointerCurrent.y;
      uScroll.value = getScrollProgress();

      camera.position.x = pointerCurrent.x * 0.42;
      camera.position.y = 4.4 - uScroll.value * 1.15 + pointerCurrent.y * 0.24;
      camera.lookAt(0, -0.85, -0.6);

      renderer.render(scene, camera);
    };

    const setTicker = (active: boolean) => {
      if (active && !tickerAttached && !disposed) {
        gsap.ticker.add(onTick);
        tickerAttached = true;
      } else if (!active && tickerAttached) {
        gsap.ticker.remove(onTick);
        tickerAttached = false;
      }
    };

    async function boot() {
      const host = containerRef.current;
      if (!host || disposed) return;

      try {
        const nextRenderer = new WebGPURenderer({
          antialias: true,
          alpha: true,
          powerPreference: "high-performance",
        });
        renderer = nextRenderer;
        nextRenderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
        nextRenderer.setClearColor(new Color(0x04060a), 0);

        const rect = host.getBoundingClientRect();
        const width = Math.max(1, Math.floor(rect.width));
        const height = Math.max(1, Math.floor(rect.height));
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        nextRenderer.setSize(width, height, false);

        await nextRenderer.init();
        if (disposed) {
          try {
            nextRenderer.dispose();
          } catch {
            // ignore disposal race
          }
          return;
        }
        initialized = true;

        nextRenderer.domElement.className = "hero-shader-canvas";
        nextRenderer.domElement.setAttribute("aria-hidden", "true");
        host.replaceChildren(nextRenderer.domElement);

        geometry = new PlaneGeometry(26, 18, 96, 64);
        material = new MeshBasicNodeMaterial();
        material.transparent = true;
        material.depthWrite = false;

        const pos = positionLocal;
        const uvCoord = uv();

        const ptrPlaneX = uPointerX.mul(6.8);
        const ptrPlaneY = uPointerY.mul(4.2);
        const ptrDist3d = length(vec2(pos.x.sub(ptrPlaneX), pos.y.sub(ptrPlaneY)));

        const waveA = sin(pos.x.mul(0.52).add(uTime.mul(0.42)).add(uScroll.mul(3.6))).mul(
          cos(pos.y.mul(0.46).sub(uTime.mul(0.28))),
        );
        const waveB = sin(pos.x.mul(1.1).sub(pos.y.mul(0.82)).add(uTime.mul(0.24))).mul(0.32);
        const ptrRipple = float(1.0).sub(smoothstep(0.0, 5.4, ptrDist3d)).mul(0.75);
        const elevation = waveA.mul(0.72).add(waveB).add(ptrRipple);

        material.positionNode = vec3(pos.x, pos.y, pos.z.add(elevation));

        // Dual-scale precision wireframe & topographic contour lines in TSL
        const gridUv = vec2(uvCoord.x.mul(30.0), uvCoord.y.mul(20.0).add(uScroll.mul(2.4)).add(uTime.mul(0.09)));
        const minorCell = abs(fract(gridUv.sub(0.5)).sub(0.5));
        const minorLine = max(
          float(1.0).sub(smoothstep(0.0, 0.042, minorCell.x)),
          float(1.0).sub(smoothstep(0.0, 0.042, minorCell.y)),
        );

        const majorUv = gridUv.mul(0.25);
        const majorCell = abs(fract(majorUv.sub(0.5)).sub(0.5));
        const majorLine = max(
          float(1.0).sub(smoothstep(0.0, 0.022, majorCell.x)),
          float(1.0).sub(smoothstep(0.0, 0.022, majorCell.y)),
        );

        const contourBand = float(1.0).sub(smoothstep(0.0, 0.075, abs(fract(elevation.mul(1.65)).sub(0.5))));

        const ptrUvX = uPointerX.mul(0.5).add(0.5);
        const ptrUvY = uPointerY.mul(0.5).add(0.5);
        const ptrUvDist = length(vec2(uvCoord.x.sub(ptrUvX), uvCoord.y.sub(ptrUvY).mul(0.75)));
        const ptrEnergy = pow(clamp(float(1.0).sub(ptrUvDist.mul(1.65)), 0.0, 1.0), 2.1);

        const edgeFadeX = smoothstep(0.0, 0.2, uvCoord.x).mul(smoothstep(0.0, 0.2, float(1.0).sub(uvCoord.x)));
        const edgeFadeY = smoothstep(0.0, 0.24, uvCoord.y).mul(smoothstep(0.0, 0.28, float(1.0).sub(uvCoord.y)));
        const vignette = edgeFadeX.mul(edgeFadeY);

        const cCobalt = vec3(0.231, 0.51, 0.965);
        const cCyan = vec3(0.024, 0.714, 0.831);
        const cIce = vec3(0.878, 0.949, 0.996);

        const baseColor = mix(cCobalt, cCyan, clamp(uvCoord.y.mul(0.8).add(ptrEnergy.mul(0.6)), 0.0, 1.0));
        const ridgeColor = mix(baseColor, cIce, clamp(contourBand.mul(0.45).add(ptrEnergy.mul(0.5)), 0.0, 1.0));

        const lineIntensity = clamp(
          minorLine.mul(0.24).add(majorLine.mul(0.56)).add(contourBand.mul(0.28)).add(ptrEnergy.mul(0.22)),
          0.0,
          1.0,
        );

        material.colorNode = ridgeColor;
        material.opacityNode = lineIntensity.mul(vignette).mul(0.82);

        const mesh = new Mesh(geometry, material);
        mesh.rotation.x = -Math.PI * 0.43;
        mesh.position.set(0, -1.6, -1.4);
        scene.add(mesh);

        window.addEventListener("pointermove", onPointerMove, { passive: true });

        resizeObserver = new ResizeObserver((entries) => {
          const entry = entries[0];
          if (!entry || !renderer || disposed) return;
          const nextW = Math.max(1, Math.floor(entry.contentRect.width));
          const nextH = Math.max(1, Math.floor(entry.contentRect.height));
          camera.aspect = nextW / nextH;
          camera.updateProjectionMatrix();
          renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
          renderer.setSize(nextW, nextH, false);
        });
        resizeObserver.observe(host);

        intersectionObserver = new IntersectionObserver(
          (entries) => {
            const isIntersecting = Boolean(entries[0]?.isIntersecting);
            visible = isIntersecting;
            setTicker(isIntersecting);
          },
          { threshold: 0.01 },
        );
        intersectionObserver.observe(host);

        // Render an immediate frame so hero is crisp before first scroll tick
        nextRenderer.render(scene, camera);
        setTicker(visible);
      } catch {
        if (!disposed) {
          setFallback(true);
        }
      }
    }

    void boot();

    return () => {
      disposed = true;
      setTicker(false);
      window.removeEventListener("pointermove", onPointerMove);
      resizeObserver?.disconnect();
      intersectionObserver?.disconnect();
      geometry?.dispose();
      material?.dispose();
      if (renderer && initialized) {
        try {
          renderer.dispose();
        } catch {
          // ignore disposal error on context teardown
        }
      }
    };
  }, [fallback]);

  return (
    <div ref={containerRef} className="hero-shader-layer" aria-hidden="true">
      {fallback && <div className="hero-css-grid" />}
    </div>
  );
}
