import { library as upstream } from '@openuidev/intelligent-ui-library';
import { defineFunction, type ComponentRenderProps } from '@openuidev/react-lang';
import { createElement, Fragment } from 'react';
import { z } from 'zod/v4';
import { csvRow } from '../ui/table-export';
import { actions } from './actions';
import { MapMarker, MapView } from './components/map/map';
import { SearchImage } from './components/search-image';
import { withTableScroll } from './table-scroll';

type Primitive = string | number | boolean;
const isText = (value: unknown): value is Primitive =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

// A bare expression child renders as a text node. Adjacent text nodes in a vertical
// flex layout merge into one anonymous item and run together with nothing between them.
// When such a run would join visible text without whitespace, give each visible part its
// own unstyled block so it keeps inherited typography and gets normal block spacing and
// copy boundaries. A lone text (including beside empty conditional placeholders) keeps
// its original node, and horizontal layouts keep intentional inline text untouched.
function joinedTextIndices(children: unknown): Set<number> | null {
  if (!Array.isArray(children)) return null;
  const split = new Set<number>();
  let run: number[] = [];
  const flush = () => {
    if (run.length > 1) {
      const joined = run.some((index, position) => {
        if (position === 0) return false;
        return !/\s$/.test(String(children[run[position - 1]])) && !/^\s/.test(String(children[index]));
      });
      if (joined) {
        for (const index of run) {
          if (String(children[index]).trim()) split.add(index);
        }
      }
    }
    run = [];
  };
  children.forEach((value, index) => {
    if (isText(value)) {
      // An explicit space is a separator and stays an untouched text node. Empty
      // strings and nullish conditional placeholders render nothing and are transparent.
      if (String(value).length > 0) run.push(index);
    } else if (value != null) {
      flush();
    }
  });
  flush();
  return split.size > 0 ? split : null;
}

function splitTextRender(
  renderNode: ComponentRenderProps['renderNode'],
  children: unknown[],
  split: Set<number>,
): ComponentRenderProps['renderNode'] {
  return value => {
    const rendered = renderNode(value);
    if (value !== children || !Array.isArray(rendered)) return rendered;
    return rendered.map((node, index) =>
      split.has(index)
        ? createElement(Fragment, { key: index }, createElement('div', { className: 'openui-raw-text' }, String(children[index])))
        : node,
    );
  };
}

// Clamp resolved layout values only. Keep defaults, bindings and pixel sizes intact.
const layouts = ['Col', 'Row', 'Card', 'Box', 'Grid', 'Carousel', 'Pressable'].map(name => {
  const original = upstream.components[name];
  function BoundedLayout(input: ComponentRenderProps) {
    const props = { ...input.props };
    if (typeof props.gap === 'number' && props.gap > 4) props.gap = 4;
    if (typeof props.padding === 'number' && props.padding > 6) props.padding = 6;
    const vertical = name === 'Col' || name === 'Card' || (name === 'Box' && props.direction !== 'row');
    const split = vertical ? joinedTextIndices(props.children) : null;
    const renderNode = split && Array.isArray(props.children)
      ? splitTextRender(input.renderNode, props.children, split)
      : input.renderNode;
    return createElement(original.component, { ...input, props, renderNode });
  }
  return { ...original, component: BoundedLayout };
});

const CsvRow = defineFunction({
  name: 'CsvRow',
  description: 'Encode one CSV row including quotes, commas, line breaks and spreadsheet formula protection.',
  params: z.object({ cells: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])) }),
  returns: z.string(),
  fn: ({ cells }) => csvRow(cells),
});

export const library = upstream.extend({
  functions: { add: [CsvRow] },
  components: {
    override: [...layouts, withTableScroll(upstream.components.Table)],
    add: [SearchImage, MapView, MapMarker],
    remove: ['HtmlView', 'YouTube'],
  },
  actions: { add: actions },
});
