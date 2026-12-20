import { useEffect, useRef } from "react";

export function useSceneVisibility<T extends Element>() {
  const ref = useRef<T>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;

    let inView = false;
    const sync = () => element.setAttribute("data-visible", String(inView && !document.hidden));
    const observer = new IntersectionObserver((entries) => {
      inView = entries.at(-1)!.intersectionRatio >= 0.25;
      sync();
    }, { threshold: 0.25 });

    observer.observe(element);
    document.addEventListener("visibilitychange", sync);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);

  return ref;
}
