import { useEffect } from 'react';

// Browser side panels shrink the layout without resizing window.innerWidth.
// An injected extension frame may instead cover it. Report that weaker signal
// for review only. Never collect a URL, extension identifier or frame content.
export function useExamPanels(active: boolean, report: (type: string) => void) {
  useEffect(() => {
    if (!active) return;
    const width = () => document.documentElement.getBoundingClientRect().width;
    let baseline = 0;
    let shrink = 0;
    let overlay = 0;
    const reset = () => {
      baseline = document.fullscreenElement ? width() : 0;
      shrink = overlay = 0;
    };
    reset();
    const timer = setInterval(() => {
      if (!document.fullscreenElement || !baseline) return reset();
      shrink = baseline - width() > 80 ? shrink + 1 : 0;
      if (shrink === 2) report('extension_panel');

      const visibleFrame = Array.from(document.querySelectorAll<HTMLIFrameElement>(
        'iframe[src^="chrome-extension:"],iframe[src^="moz-extension:"],iframe[src^="safari-web-extension:"]',
      )).some(frame => {
        const rect = frame.getBoundingClientRect();
        const style = getComputedStyle(frame);
        return style.visibility === 'visible' && Number(style.opacity) > 0 &&
          Math.min(innerWidth, rect.right) - Math.max(0, rect.left) >= 160 &&
          Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top) >= 120;
      });
      overlay = visibleFrame ? overlay + 1 : 0;
      if (overlay === 2 && !shrink) report('extension_overlay');
    }, 1500);
    document.addEventListener('fullscreenchange', reset);
    return () => {
      clearInterval(timer);
      document.removeEventListener('fullscreenchange', reset);
    };
  }, [active, report]);
}
