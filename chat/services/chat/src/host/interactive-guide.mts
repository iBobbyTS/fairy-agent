import type { Agent } from '../../../../packages/runtime/index.mjs';
import { defineTool } from '../../../../packages/runtime/tools.mjs';
import type { Personalization } from './personalization.mjs';
import { isDeepSeekChat } from './provider-tools.mjs';

type Visualization = Personalization['visualization'];

const hint = [
  '## Optional interactive content',
  'Use Markdown by default, including for one-off calculations and ordinary tables. Respect text-only requests.',
  'For an inline interactive widget, simulation, or useful interactive visualization, first read openui_reference unless its full syntax is already in context. Return the widget in an openui-v1 fence. Keep the conclusion in Markdown.',
].join('\n');

export function createInteractiveGuide(spec: string, preview: boolean) {
  // Large number styles are Title sizes, not valid Text sizes. Keep the hint local to widget calls.
  const reference = spec + '\nFor a large value use Title(value, "2xl"). Text sizes stop at "lg"; do not copy Title sizes to Text.';
  const state = '\nFor inline editing, use a widget with actual editing controls. Chat can restore widget state, but changes do not update a source file or create a saved document. Never claim that arbitrary JavaScript runs in Markdown.';
  const verification = preview ? '\nBefore delivering an interactive widget, unless tools are forbidden, use preview_ui on its complete program. Check the sampled outputs against the requested behavior, including invalid ranges and zero denominators. Fix problems and preview the revision. Return the exact checked program inside the openui-v1 fence. If preview fails, do not claim it was verified.' : '';
  const tool = defineTool({
    name: 'openui_reference',
    description: 'Get the local OpenUI component and expression reference for an interactive answer. No network or user data. Not needed for Markdown.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute() { return reference; },
  });
  function enabled(agent: Agent | undefined, visualization: Visualization) {
    return visualization === 'Default' && isDeepSeekChat(agent);
  }
  return { tool, enabled,
    text(agent: Agent | undefined, visualization: Visualization) {
      if (visualization === 'Simple') return '';
      return (enabled(agent, visualization) ? hint : spec) + state + verification;
    },
  };
}
