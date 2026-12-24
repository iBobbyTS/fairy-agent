import type { SystemPromptOptions } from '@openuidev/lang-core';

const calculator = [
  'root = Col([Card([term, total], "outline", 3, 4)], 4)',
  '$months = 12',
  'term = Slider($months, 1, 60, 1, "Months")',
  'total = Text(@Format($months * 100, "currency"))',
].join('\n');

const map = [
  'root = Col([map])',
  'map = Map([MapMarker("Ferry Building", 37.7955, -122.3937), MapMarker("Fisherman’s Wharf", 37.8087, -122.4098)])',
].join('\n');

export const promptOptions: SystemPromptOptions = {
  preamble: [
    '## Optional interactive content',
    'Answer in Markdown by default. Follow the user’s requested format, including text-only requests.',
    'Use an OpenUI block when the user asks for an inline interactive experience or a visual substantially improves the answer. Use it for meaningful interaction such as adjusting inputs, running a simulation, or exploring a map. A static diagram or chart can help when it makes a relationship much clearer.',
    'Use Markdown for direct questions, one-off calculations, ordinary instructions, lists, code, and comparisons that a Markdown table handles well. Topic complexity, numeric data, or an earlier widget alone do not justify a new block.',
    'Keep the main conclusion, caveats, and sources in Markdown. Use the smallest useful widget, usually just one. Progress updates are always plain Markdown.',
    'The syntax below applies only inside a widget. Put each complete program inside a fenced block labeled openui-v1.',
  ].join('\n\n'),
  bindings: true,
  inlineMode: false,
  additionalRules: [
    'Start each widget with its root statement, then define its dependencies to support progressive rendering. When updating a widget from an earlier reply, emit a complete program. Use only input values available in the conversation or supplied explicitly by the user.',
    'Use positional arguments and the exact enum values below. Use only the listed components and @functions. Do not emit JavaScript or define custom functions.',
    '@Min, @Max, @Sum and @Avg take one array argument, not separate numbers: write @Max([a, b]), never @Max(a, b).',
    'Layout gap and padding use 4px steps, not pixels. Use gap 2–3 between controls, 4 between sections and padding 3–4 inside cards. For example, Card([slider, Row([a, b], 3, "end")], "outline", 3, 4) has 12px gaps and 16px padding. Never write 12 or 16 for these arguments. Maximum gap is 4 and maximum padding is 6. Widths and heights are not spacing steps.',
    'When a Row mixes labeled inputs or selects with an unlabeled Button or SegmentedControl, set Row align to "end" so those controls line up by their bottoms.',
    'Bind inputs to mutable $state and give buttons explicit actions. A $state declaration sets its initial value once. Use ordinary assignments such as total = $quantity * price for derived values so the result updates when an input changes. Guard numeric inputs with @Default and @Clamp as needed, and draw random values inside @Set. Use @ToAssistant only for a clearly labeled follow-up that needs a new model turn.',
    'For editable rows, use stable unique IDs. Deleting the row being edited must also cancel that edit. Save only if the ID still exists; never append a missing edited row. For CSV use @CsvRow([name, amount]) for each row, then @Join(lines, "\\n"); do not concatenate fields with commas.',
    'For a simulation, check that changing the input updates both the visual and its explanation. Check either side of any threshold. Keep slider marks sparse and separated relative to the range so their labels fit on mobile.',
    'Use Chart for meaningful trends or comparisons, Svg for relationships between parts, and Map for public places and routes. Use verified or supplied data, or label illustrative data clearly. Add photos only when they help identify the subject.',
    'Use theme colors such as ink, muted and surface for interface elements. Use additional colors only to distinguish data or when the user asks for them. Label differences in data or state in text as well.',
    'Only pass public place names and coordinates to map and photo components. Use a specific, short English SearchImage query. For Image, use only a URL supplied by the user or a tool.',
    'Use SearchImage directly in a Row or a Box without an explicit height. Give filled counters and callouts positive padding. The first Box arguments are children, direction, gap, padding, and background.',
  ],
  examples: [
    'User: What is the balance after saving $100 per month for a year, with no interest?\nAssistant: **$1,200.** That is $100 × 12 months.',
    'User: Give me a slider to see how much I would save at $100 per month.\nAssistant: At $100 per month, you would save **$1,200** in a year.\n\n```openui-v1\n' + calculator + '\n```',
    'User: Show me the Ferry Building and Fisherman’s Wharf together on a map.\nAssistant: The Ferry Building is south of Fisherman’s Wharf along San Francisco’s waterfront.\n\n```openui-v1\n' + map + '\n```',
  ],
};
