// Viewport-aware floating positioning powered by @floating-ui/dom.
// Keeps every popover, line menu, team/kind picker, and @mention list inside the viewport
// at 360px phone widths and near bottom scroll edges, with a crisp spring entrance.
import { useEffect, useLayoutEffect } from 'preact/hooks';
import { computePosition, autoUpdate, offset, flip, shift } from '@floating-ui/dom';
import { springPop } from './motion.js';

export function useFloat(anchorRef, popRef, open, { placement = 'bottom-end', gap = 6, padding = 10, strategy = 'fixed' } = {}) {
  useLayoutEffect(() => {
    const anchor = anchorRef && anchorRef.current;
    const pop = popRef && popRef.current;
    if (!open || !anchor || !pop) return undefined;

    pop.style.position = strategy;
    pop.style.top = '0px';
    pop.style.left = '0px';
    pop.style.margin = '0';

    let animated = false;
    const update = () => {
      computePosition(anchor, pop, {
        strategy,
        placement,
        middleware: [offset(gap), flip({ padding }), shift({ padding })],
      }).then(({ x, y, placement: finalPlacement }) => {
        if (!pop.isConnected) return;
        pop.style.left = `${Math.round(x)}px`;
        pop.style.top = `${Math.round(y)}px`;
        pop.dataset.side = finalPlacement.split('-')[0];
        if (!animated) {
          animated = true;
          const dy = finalPlacement.startsWith('top') ? 5 : -5;
          springPop(pop, dy);
        }
      }).catch(() => {});
    };

    const cleanup = autoUpdate(anchor, pop, update);
    return () => { cleanup(); };
  }, [open, placement, gap, padding, strategy]);

  // Close-friendly scroll/resize sync already handled by autoUpdate; reset visibility cleanly.
  useEffect(() => {
    const pop = popRef && popRef.current;
    if (!open && pop) delete pop.dataset.side;
  }, [open]);
}
