<script lang="ts">
  import TimeText from '@agent/ui/TimeText.svelte';
  import ResourceRow from './ResourceRow.svelte';
  import type {Device} from './types.ts';
  import {language, translate, type Translation} from './i18n/index.ts';
  import {portalText} from './i18n/portal.ts';

  const notices = new Map<string, Translation>([
    ['restart_required', portalText.restart_required],
    ['legacy_plugin', portalText.legacy_plugin],
    ['bridge_update', portalText.bridge_update],
    ['update_failed', portalText.update_failed],
    ['updating', portalText.updating],
  ]);
  let {device, open}: {device: Device; open: () => void} = $props();
  let online = $derived(['ready', 'app_stopped', 'host_starting'].includes(device.state));
  let notice = $derived(device.state === 'ready' ? notices.get(device.restartStatus ?? '') : undefined);
  let taskCount = $derived(device.runningTasks ?? (device.state === 'app_stopped' ? 0 : undefined));
  let subtitle = $derived(
    device.state === 'connecting' ? translate($language, portalText.connecting) :
    device.route && device.state === 'not_configured' ? translate($language, portalText.not_configured) :
    device.state === 'direct_error' ? translate($language, portalText.direct_error) :
    device.activityUnavailable ? translate($language, portalText.taskStatusUnavailable) :
    taskCount !== undefined && Number.isInteger(taskCount)
      ? translate($language, taskCount === 1 ? portalText.taskCountOne : portalText.taskCountOther, {count: taskCount})
      : translate($language, device.state === 'ready' ? portalText.taskStatusLoading : portalText.taskStatusUnknown),
  );
  let completionLabel = $derived(translate($language, device.lastCompletedAt
    ? (device.activityError ? portalText.lastSyncedCompletion : portalText.lastCompletion)
    : portalText.noCompletion));
</script>

<ResourceRow label={device.label} icon="device" device={device.id} state={device.state} {subtitle} onclick={open}>
  {#snippet time()}
    <TimeText value={device.lastCompletedAt} locale={$language} label={completionLabel} class="list-row-time" />
  {/snippet}
  {#snippet accessory()}
    {#if device.route}<span data-route={device.route}>{translate($language, portalText[device.route])}</span>{/if}
    <i class="dot" class:online class:offline={!online} aria-label={translate($language, online ? portalText.online : portalText.offline)} role="img"></i>
    <span class="restart-notice" hidden={!notice} role="status">{notice ? translate($language, notice) : ''}</span>
  {/snippet}
</ResourceRow>

<style>
  [data-route]{font-size:12px;margin-inline-end:6px;white-space:nowrap}
</style>
