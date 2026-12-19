import { useEffect } from "react";
import Lenis from "lenis";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";

gsap.registerPlugin(ScrollTrigger);

let activeLenis: Lenis | null = null;
let scrollProgress = 0;

/** Normalized page scroll progress (0..1), updated on Lenis scroll without layout reads. */
export function getScrollProgress(): number {
  return scrollProgress;
}

export function getLenis(): Lenis | null {
  return activeLenis;
}

export function scrollToTopImmediate(): void {
  if (activeLenis) {
    activeLenis.scrollTo(0, { immediate: true });
    scrollProgress = 0;
    ScrollTrigger.refresh();
  } else if (typeof window !== "undefined") {
    window.scrollTo(0, 0);
    scrollProgress = 0;
  }
}

/**
 * Single-clock smooth scroll engine:
 * Lenis runs with autoRaf: false and is driven strictly by gsap.ticker.
 * Bypassed completely when prefers-reduced-motion: reduce is active.
 */
export function useSmoothScroll(): void {
  useEffect(() => {
    if (typeof window === "undefined") return;

    ScrollTrigger.config({ ignoreMobileResize: true });

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (reducedMotion.matches) {
      const onNativeScroll = () => {
        const max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
        scrollProgress = Math.min(1, Math.max(0, window.scrollY / max));
      };
      onNativeScroll();
      window.addEventListener("scroll", onNativeScroll, { passive: true });
      return () => {
        window.removeEventListener("scroll", onNativeScroll);
      };
    }

    const lenis = new Lenis({
      autoRaf: false,
      lerp: 0.09,
      smoothWheel: true,
      syncTouch: false,
    });
    activeLenis = lenis;

    const onScroll = (instance: Lenis) => {
      scrollProgress = instance.progress || 0;
      ScrollTrigger.update();
    };

    lenis.on("scroll", onScroll);

    const onTick = (timeSeconds: number) => {
      lenis.raf(timeSeconds * 1000);
    };

    gsap.ticker.add(onTick);
    gsap.ticker.lagSmoothing(0);

    return () => {
      gsap.ticker.remove(onTick);
      lenis.off("scroll", onScroll);
      lenis.destroy();
      if (activeLenis === lenis) {
        activeLenis = null;
      }
      scrollProgress = 0;
    };
  }, []);
}
