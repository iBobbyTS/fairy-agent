<script lang="ts">
  import DOMPurify from 'dompurify';
  import {tick} from 'svelte';
  import {language, translate} from './i18n/index.ts';
  import {artifactText} from './i18n/artifacts.ts';
  import type {DraftAttachment, DraftBody} from './artifact-api.ts';

  let {body, attachments, readonly = false, onInput}: {
    body: DraftBody;
    attachments: DraftAttachment[];
    readonly?: boolean;
    onInput: (body: DraftBody) => void;
  } = $props();

  let editor: HTMLElement;
  let previous: DraftBody | undefined;
  let t = $derived((key: keyof typeof artifactText) => translate($language, artifactText[key]));
  let linking = $state(false);
  let link = $state('');
  let linkError = $state(false);
  let linkField = $state<HTMLInputElement>();
  let selection: Range | undefined;
  let rich = $state(false);
  const styleFields = new Set([
    'color','background-color','font-family','font-size','font-style','font-weight','line-height',
    'text-align','text-decoration','text-indent','vertical-align','white-space','border','border-collapse',
    'border-color','border-width','border-style','border-radius','padding','padding-left','padding-right',
    'padding-top','padding-bottom','margin','margin-left','margin-right','margin-top','margin-bottom',
    'width','height','max-width',
  ]);
  const inlineImage = /^data:image\/(?:png|gif|jpeg|webp);base64,[a-z0-9+/=]+$/i;
  const inputUrl = /^(?:https?:\/\/|mailto:)/i;
  const commands = [
    ['bold', 'bold', 'B'],
    ['italic', 'italic', 'I'],
    ['underline', 'underline', 'U'],
    ['insertUnorderedList', 'bulletList', '•≡'],
    ['insertOrderedList', 'numberedList', '1≡'],
  ] as const;

  function sanitise(html: string, mode: 'display' | 'save') {
    const fragment = DOMPurify.sanitize(html, {
      RETURN_DOM_FRAGMENT: true,
      ALLOWED_TAGS: ['a','b','blockquote','br','caption','center','code','del','div','em','font','h1','h2','h3','h4','h5','h6',
        'hr','i','img','li','ol','p','pre','s','small','span','strike','strong','sub','sup','table','tbody','td','tfoot','th',
        'thead','tr','u','ul'],
      ALLOWED_ATTR: ['align','alt','bgcolor','border','cellpadding','cellspacing','color','colspan','face','height','href',
        'rowspan','size','src','start','style','title','type','valign','width','data-fairy-src'],
      ALLOW_DATA_ATTR: false,
      ALLOWED_URI_REGEXP: /^(?:(?:https?:|mailto:|cid:|tel:)|[#/]|[^a-z]|[a-z+.-]+(?:[^a-z+.-:]|$))/i,
    });
    for (const element of fragment.querySelectorAll<HTMLElement>('[style]')) {
      const safe = Array.from(element.style).flatMap(prop => {
        const value = element.style.getPropertyValue(prop);
        return styleFields.has(prop) && !/url\s*\(|expression\s*\(|image\s*\(|[\\{}]/i.test(value) ? [prop + ':' + value] : [];
      });
      if (safe.length) element.setAttribute('style', safe.join(';'));
      else element.removeAttribute('style');
    }
    for (const image of fragment.querySelectorAll('img')) {
      const source = image.getAttribute('data-fairy-src') || image.getAttribute('src') || '';
      image.removeAttribute('src');
      image.removeAttribute('data-fairy-src');
      if (!/^(?:cid:|https?:\/\/)/i.test(source) && !inlineImage.test(source)) continue;
      if (mode === 'save') {
        image.setAttribute('src', source);
      } else {
        image.setAttribute('data-fairy-src', source);
        if (!image.alt) image.alt = t('embeddedImage');
        const cid = source.toLowerCase().startsWith('cid:') ? source.slice(4).replace(/^<|>$/g, '') : '';
        const preview = cid ? attachments.find(file => file.contentId?.replace(/^<|>$/g, '') === cid)?.previewDataUrl : source;
        if (preview && inlineImage.test(preview)) image.src = preview;
      }
    }
    const holder = document.createElement('div');
    holder.append(fragment);
    return holder.innerHTML;
  }

  function update() {
    const content = rich
      ? sanitise(editor.innerHTML, 'save')
      : (editor.innerText || '').replace(/\r/g, '');
    onInput({format: rich ? 'html' : 'text', content});
  }

  $effect(() => {
    const value = body;
    if (!editor || previous === value) return;
    previous = value;
    rich = value.format === 'html';
    if (rich) editor.innerHTML = sanitise(value.content, 'display');
    else editor.textContent = value.content;
  });

  function format(command: string, value?: string) {
    if (readonly) return;
    editor.focus();
    if (!rich) {
      rich = true;
      // Preserve original plaintext line breaks when converting to HTML.
      if (editor.childNodes.length === 1 && editor.firstChild?.nodeType === Node.TEXT_NODE &&
          editor.textContent?.includes('\n')) {
        const current = window.getSelection();
        const range = current?.rangeCount ? current.getRangeAt(0) : undefined;
        const offset = range?.startOffset ?? 0;
        const end = range?.endOffset ?? offset;
        const source = editor.textContent;
        const div = document.createElement('div');
        const lines = source.split('\n');
        for (const [index, line] of lines.entries()) {
          if (index) div.append(document.createElement('br'));
          div.append(document.createTextNode(line));
        }
        editor.replaceChildren(...div.childNodes);
        function point(position: number): [Node, number] {
          let consumed = 0;
          for (const child of editor.childNodes) {
            const length = child.nodeType === Node.TEXT_NODE ? child.textContent!.length : 1;
            if (child.nodeType === Node.TEXT_NODE && position <= consumed + length) return [child, position - consumed];
            consumed += length;
          }
          return [editor, editor.childNodes.length];
        }
        if (range && editor.childNodes.length) {
          range.setStart(...point(offset));
          range.setEnd(...point(end));
        }
      }
    }
    document.execCommand(command, false, value);
    update();
  }

  async function showLink() {
    const current = window.getSelection();
    selection = current?.rangeCount && editor.contains(current.anchorNode) ? current.getRangeAt(0).cloneRange() : undefined;
    link = '';
    linkError = false;
    linking = true;
    await tick();
    linkField?.focus();
  }

  function applyLink() {
    const url = link.trim();
    if (!inputUrl.test(url)) {
      linkError = true;
      return;
    }
    linking = false;
    editor.focus();
    if (selection && editor.contains(selection.commonAncestorContainer)) {
      const current = window.getSelection();
      current?.removeAllRanges();
      current?.addRange(selection);
    }
    if (window.getSelection()?.isCollapsed) {
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.textContent = url;
      format('insertHTML', anchor.outerHTML);
    } else format('createLink', url);
  }

  function paste(event: ClipboardEvent) {
    event.preventDefault();
    if (readonly) return;
    const clipboard = event.clipboardData;
    const html = clipboard?.getData('text/html');
    if (html) format('insertHTML', sanitise(html, 'display'));
    else formatPlain(clipboard?.getData('text/plain') ?? '');
  }

  function formatPlain(text: string) {
    document.execCommand('insertText', false, text);
    update();
  }
</script>

{#if !readonly}
  <div class="rich-tools artifact-actions" aria-label={t('message')} role="group">
    {#each commands as [command, key, glyph]}
      <button type="button" class="artifact-btn quiet format-btn" class:italic={key === 'italic'} class:underline={key === 'underline'}
        aria-label={t(key)} title={t(key)} onmousedown={event => event.preventDefault()}
        onclick={() => format(command)}>{glyph}</button>
    {/each}
    <button type="button" class="artifact-btn quiet format-btn" aria-label={t('link')} title={t('link')}
      aria-expanded={linking} onmousedown={event => event.preventDefault()} onclick={showLink}>↗</button>
  </div>
  {#if linking}
    <div class="link-dialog">
      <label class="artifact-field">
        <span>{t('linkUrl')}</span>
        <input type="url" value={link} oninput={event => link = event.currentTarget.value} bind:this={linkField}
          onkeydown={event => {
            if (event.key === 'Enter') {
              event.preventDefault();
              applyLink();
            } else if (event.key === 'Escape') {
              event.stopPropagation();
              event.preventDefault();
              linking = false;
              editor.focus();
            }
          }} />
      </label>
      {#if linkError}<small role="alert">{t('invalidLink')}</small>{/if}
      <div class="artifact-actions">
        <button type="button" class="artifact-btn quiet" onclick={() => { linking = false; editor.focus(); }}>{t('cancel')}</button>
        <button type="button" class="artifact-btn" onclick={applyLink}>{t('applyLink')}</button>
      </div>
    </div>
  {/if}
{/if}
<div class="rich-editor" class:plain={!rich} contenteditable={!readonly} bind:this={editor}
  role="textbox" tabindex={readonly ? 0 : undefined} aria-multiline="true" aria-label={t('message')} aria-readonly={readonly}
  oninput={update} onpaste={paste} ondrop={event => event.preventDefault()}></div>

<style>
  .rich-tools{padding:3px 0;gap:3px}
  .format-btn{min-width:34px;min-height:34px;padding:5px;font-size:15px}
  .format-btn.italic{font-style:italic;font-family:Georgia,serif}
  .format-btn.underline{text-decoration:underline}
  .rich-editor{min-height:190px;padding:12px;border:1px solid var(--agent-border);border-radius:9px;
    color:var(--agent-text);font-size:16px;line-height:1.5;overflow:auto;overflow-wrap:anywhere;background:var(--agent-page)}
  .rich-editor.plain{white-space:pre-wrap}
  .rich-editor[aria-readonly=true]{background:var(--agent-surface)}
  .rich-editor :global(a){color:var(--agent-text);text-decoration:underline}
  .rich-editor :global(img){object-fit:contain;max-width:100%;max-height:260px;font-size:12px}
  .rich-editor :global(blockquote){margin-inline:0;border-inline-start:2px solid var(--agent-border-strong);padding-inline-start:12px}
  .link-dialog{display:grid;gap:7px;padding:8px;margin:4px 0 8px;border:1px solid var(--agent-border);border-radius:9px}
</style>
