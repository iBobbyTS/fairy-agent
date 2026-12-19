import { library as upstream } from '@openuidev/intelligent-ui-library';
import type { ComponentRenderProps } from '@openuidev/react-lang';
import { createElement } from 'react';
import { actions } from './actions';
import { MapMarker, MapView } from './components/map/map';
import { SearchImage } from './components/search-image';

// Clamp resolved layout values only. Keep defaults, bindings and pixel sizes intact.
const layouts = ['Col', 'Row', 'Card', 'Box', 'Grid', 'Carousel', 'Pressable'].map(name => {
  const original = upstream.components[name];
  function BoundedLayout(input: ComponentRenderProps) {
    const props = { ...input.props };
    if (typeof props.gap === 'number' && props.gap > 4) props.gap = 4;
    if (typeof props.padding === 'number' && props.padding > 6) props.padding = 6;
    return createElement(original.component, { ...input, props });
  }
  return { ...original, component: BoundedLayout };
});

export const library = upstream.extend({
  components: {
    override: layouts,
    add: [SearchImage, MapView, MapMarker],
    remove: ['HtmlView', 'YouTube'],
  },
  actions: { add: actions },
});
