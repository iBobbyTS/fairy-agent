<script lang="ts">
  import { t } from './i18n';
  import { chatText } from './locale-text';
  import type { ChatQuestion, QuestionResponse } from './api';

  let { questions, answer, disabled }: {
    questions: ChatQuestion[];
    answer: (body: QuestionResponse) => Promise<void>;
    disabled: boolean;
  } = $props();

  function submit(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void answer({ answers: questions.map(({ id }, index) => {
      const custom = fields.get('text-' + index)?.toString().trim();
      const selected = fields.getAll('choice-' + index).map(choice => choice.toString());
      return { id, selected, ...(custom ? { custom } : {}) };
    }) });
  }
</script>

{#if questions.length === 1 && questions[0].confirmation}
  {@const question = questions[0]}
  <div class="ac-interaction ac-connector-confirmation" role="group" aria-label={$t(chatText.confirmConnectorAction)}>
    <p>{question.prompt}</p>
    <button type="button" {disabled} onclick={() => answer({ answers: [{ id: question.id, selected: [] }] })}>{$t(chatText.cancel)}</button>
    <button type="button" {disabled} onclick={() => answer({ answers: [{ id: question.id, selected: question.choices }] })}>{$t(chatText.confirmConnectorAction)}</button>
  </div>
{:else}
<form onsubmit={submit} class="ac-interaction">
  {#each questions as question, index (question.id)}
    <fieldset>
      <legend>{question.prompt}</legend>
      {#each question.choices as choice (choice)}
        <label>
          <input type={question.multiple ? 'checkbox' : 'radio'} name={'choice-' + index} value={choice} /> {choice}
        </label>
      {/each}
      <input aria-label={$t(chatText.writeAnAnswer)} name={'text-' + index} placeholder={$t(chatText.writeAnAnswer)} maxlength="1000" />
    </fieldset>
  {/each}
  <button type="submit" {disabled}>{$t(chatText.sendReply)}</button>
  <button type="button" {disabled} onclick={() => answer({
    answers: questions.map(({ id }) => ({ id, selected: [] })),
  })}>{$t(chatText.skip)}</button>
</form>
{/if}
