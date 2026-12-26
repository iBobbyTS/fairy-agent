import { createElement, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { ComponentRenderProps, ComponentRenderer } from '@openuidev/react-lang';

// The library table scrolls inside its own .openui-table-container. Once that container is scrolled
// right, its first columns are out of view. The wrapper reserves a local row beside the table and
// offers a way back while the scroller is away from its first column. It observes only this table:
// no page-level listeners, no layout change when the control appears, no reset of the scroll on data.
const TABLE_SCROLLER = '.openui-table-container';
const RETURN_TEXT = { en: 'Back to first column', 'zh-CN': '返回首列' } as const;

function returnLabel() {
  return /^zh(?:-|$)/i.test(document.documentElement.lang) ? RETURN_TEXT['zh-CN'] : RETURN_TEXT.en;
}

export function withTableScroll<T extends { component: ComponentRenderer<any> }>(definition: T): T {
  const Table = definition.component;

  function ScrollableTable(input: ComponentRenderProps) {
    const frameRef = useRef<HTMLDivElement | null>(null);
    const scrollerRef = useRef<HTMLElement | null>(null);
    const tapping = useRef(false);
    const [overflow, setOverflow] = useState(false);
    const [scrolled, setScrolled] = useState(false);

    useLayoutEffect(() => {
      const frame = frameRef.current;
      if (!frame) return;
      const read = () => {
        const scroller = frame.querySelector<HTMLElement>(TABLE_SCROLLER);
        if (scroller !== scrollerRef.current) {
          scrollerRef.current?.removeEventListener('scroll', read);
          scrollerRef.current = scroller;
          scroller?.addEventListener('scroll', read, { passive: true });
        }
        const nextOverflow = scroller !== null && scroller.scrollWidth - scroller.clientWidth > 1;
        const nextScrolled = nextOverflow && scroller !== null && scroller.scrollLeft > 1;
        setOverflow(value => value === nextOverflow ? value : nextOverflow);
        setScrolled(value => value === nextScrolled ? value : nextScrolled);
      };
      read();
      const sizing = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(read);
      sizing?.observe(frame);
      return () => {
        sizing?.disconnect();
        scrollerRef.current?.removeEventListener('scroll', read);
        scrollerRef.current = null;
      };
    });

    const backToFirstColumn = () => {
      const scroller = scrollerRef.current;
      if (!scroller) return;
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
      scroller.scrollTo({ left: 0, behavior: reduced ? 'auto' : 'smooth' });
      if (!scroller.hasAttribute('tabindex')) scroller.tabIndex = -1;
      scroller.focus({ preventScroll: true });
    };

    const label = returnLabel();
    return createElement('div', { ref: frameRef, className: 'ac-openui-table-frame' },
      createElement(Table, input),
      overflow
        ? createElement('div', { className: 'ac-openui-table-return-row' },
            scrolled
              ? createElement('button', {
                  type: 'button', className: 'ac-openui-table-return',
                  'aria-label': label, title: label, onClick: backToFirstColumn,
                  // A tap during inertial scrolling can stop the fling without a click.
                  // Handle only stationary, single-finger taps; leave pans and zoom to the browser.
                  onTouchStart: event => { tapping.current = event.touches.length === 1; },
                  onTouchMove: () => { tapping.current = false; },
                  onTouchCancel: () => { tapping.current = false; },
                  onTouchEnd: event => {
                    if (!tapping.current || event.touches.length) return;
                    event.preventDefault(); // Do not also synthesize a click.
                    backToFirstColumn();
                  },
                },
                createElement('svg', {
                  viewBox: '0 0 24 24', width: 14, height: 14, 'aria-hidden': true, focusable: 'false',
                  fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
                }, createElement('path', { d: 'M19 12H5m0 0 6-6m-6 6 6 6' })),
                createElement('span', null, label))
              : null)
        : null);
  }

  return { ...definition, component: ScrollableTable as T['component'] };
}
