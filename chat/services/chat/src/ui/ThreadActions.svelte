<script lang="ts" module>
  export type ThreadAction = 'move' | 'archive' | 'pin' | 'delete-thread' | 'rename';
</script>

<script lang="ts">
  import { t } from './i18n';
  import { chatText } from './locale-text';
  import { onDestroy } from 'svelte';
  import Icon from './Icon.svelte';
  import type { Thread } from './api';

  let { thread, onAction }: { thread: Thread; onAction: (action: ThreadAction) => void } = $props();
  let trigger: HTMLButtonElement;
  let menu: HTMLDivElement;
  const id = $props.id();

  function close() {
    if (menu?.matches(':popover-open')) menu.hidePopover();
  }

  function position() {
    const rect = trigger.getBoundingClientRect();
    const above = window.innerHeight - rect.bottom < 200;
    menu.style.right = Math.max(8, window.innerWidth - rect.right) + 'px';
    menu.style.top = above ? 'auto' : rect.bottom + 4 + 'px';
    menu.style.bottom = above ? window.innerHeight - rect.top + 4 + 'px' : 'auto';
  }

  function followTrigger() {
    const rect = trigger.getBoundingClientRect();
    const visible = trigger.closest('.ac-history')?.getBoundingClientRect();
    if (visible && (rect.bottom <= visible.top || rect.top >= visible.bottom)) close();
    else position();
  }

  function stopFollowing() {
    document.removeEventListener('scroll', followTrigger, true);
    window.removeEventListener('resize', followTrigger);
  }

  function toggle(event: ToggleEvent) {
    if (event.newState === 'closed') {
      stopFollowing();
      return;
    }
    position();
    document.addEventListener('scroll', followTrigger, true);
    window.addEventListener('resize', followTrigger);
  }

  onDestroy(stopFollowing);

  function run(action: ThreadAction) {
    close();
    trigger.focus({ preventScroll: true });
    onAction(action);
  }
</script>

<div class="ac-thread-actions">
  <button type="button" class="ac-icon" bind:this={trigger} popovertarget={id}
    aria-label={$t(chatText.moreActionsForTitle, { title: thread.title })} title={$t(chatText.moreActions)}><Icon name="more" /></button>
  <div class="ac-thread-menu" popover="auto" {id} bind:this={menu} onbeforetoggle={toggle}
    role="group" aria-label={$t(chatText.chatActions)}>
    <button type="button" onclick={() => run('move')}>{$t(chatText.move)}</button>
    {#if !thread.archived}<button type="button" onclick={() => run('pin')}>{thread.pinned ? $t(chatText.unpin) : $t(chatText.pin)}</button>{/if}
    <button type="button" onclick={() => run('archive')}>{thread.archived ? $t(chatText.unarchive) : $t(chatText.archive)}</button>
    <button type="button" onclick={() => run('delete-thread')}>{$t(chatText.delete)}</button>
    <button type="button" onclick={() => run('rename')}>{$t(chatText.rename)}</button>
  </div>
</div>
