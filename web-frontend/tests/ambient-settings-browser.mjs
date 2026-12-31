import assert from 'node:assert/strict';
import {join} from 'node:path';

export async function checkAmbientSettings(browser, origin) {
  for (const [width, locale] of [[320, 'zh-CN'], [1100, 'en-US']]) {
    const zh = locale === 'zh-CN';
    const page = await browser.newPage({viewport: {width, height: 780}, locale});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const assistants = [
      {id: 'a1', name: 'Ava', mainModelId: null, classifierModelId: null, emailThreadCount: 10, emailCharacterLimit: 40000, chatHistoryCount: 30},
      {id: 'a2', name: 'Ben', mainModelId: 'removed', classifierModelId: null, emailThreadCount: 3, emailCharacterLimit: 5000, chatHistoryCount: 9},
    ];
    const patches = [], rules = [];
    let unavailable = false;
    await page.route('**/api/ambient/models', route => unavailable
      ? route.fulfill({status: 503, json: {error: 'private diagnostic'}})
      : route.fulfill({json: {defaultModel: 'fast', models: [{id: 'fast', name: 'Fast'}, {id: 'full', name: 'Reasoning '.repeat(15)}]}}));
    await page.route('**/api/ambient/assistants', route => route.fulfill({json: {assistants}}));
    await page.route('**/api/ambient/assistants/a1', route => {
      assert.equal(route.request().method(), 'PATCH');
      const patch = route.request().postDataJSON();
      patches.push(patch);
      Object.assign(assistants[0], patch);
      return route.fulfill({json: {assistant: assistants[0]}});
    });
    await page.route('**/api/ambient/sources', route => route.fulfill({json: {sources: [
      {id: 'inbox:mail', accountId: 'inbox', kind: 'mail', label: 'Inbox', provider: 'outlook', readEnabled: true},
      {id: 'team:chat', accountId: 'team', kind: 'chat', label: 'Team', provider: 'google-chat', readEnabled: true},
    ]}}));
    await page.route('**/api/ambient/schedules/all', route => route.fulfill({json: {
      tasks: [], events: rules.map(rule => ({...rule, assistantId: 'a1'})),
    }}));
    await page.route('**/api/ambient/assistants/a1/rules', route => {
      if (route.request().method() === 'GET') return route.fulfill({json: {rules}});
      rules.push({id: 'r1', ...route.request().postDataJSON()});
      return route.fulfill({status: 201, json: {rule: rules[0]}});
    });
    try {
      const general = origin + '/#ambient/a1/settings/general';
      await page.goto(general);
      const form = page.locator('.assistant-pane form.setting-form');
      const main = form.getByRole('combobox', {name: zh ? '主模型' : 'Main model'});
      const classifier = form.getByRole('combobox', {name: zh ? '分类模型' : 'Classifier model'});
      const save = form.getByRole('button', {name: zh ? '保存' : 'Save', exact: true});
      await main.locator('option[value=full]').waitFor({state: 'attached'});
      assert.equal(await main.inputValue(), '');
      assert.match(await classifier.locator('option:checked').innerText(), /Fast/);
      if (process.env.AMBIENT_SCREENSHOTS) await page.screenshot({path: join(process.env.AMBIENT_SCREENSHOTS, 'assistant-models-' + width + '.png')});
      const preset = form.locator('select[name=preset]');
      assert.equal(await preset.inputValue(), 'personal');
      await preset.selectOption('code_manager');
      await main.selectOption('full');
      await classifier.selectOption('fast');
      const limits = [['emailThreadCount', 1, 10], ['emailCharacterLimit', 1, 40000], ['chatHistoryCount', 0, 30]];
      for (const [key, min, max] of limits) {
        const field = form.locator('input[name=' + key + ']');
        assert.equal(await field.inputValue(), String(max));
        for (const invalid of [min - 1, max + 1, min + 0.5]) {
          await field.fill(String(invalid));
          assert.equal(await field.evaluate(input => input.checkValidity()), false);
        }
        await field.fill(String(min));
      }
      assert.equal(await form.evaluate(node => node.scrollWidth - node.clientWidth), 0);
      if (process.env.AMBIENT_SCREENSHOTS) await page.screenshot({path: join(process.env.AMBIENT_SCREENSHOTS, 'assistant-history-' + width + '.png')});
      await save.click();
      await form.getByText(zh ? '设置已保存' : 'Settings saved').waitFor();
      assert.deepEqual(patches, [{name: 'Ava', instruction: '', preset: 'code_manager', mainModelId: 'full', classifierModelId: 'fast',
        emailThreadCount: 1, emailCharacterLimit: 1, chatHistoryCount: 0}]);

      await page.goto(origin + '/#ambient/a2/settings/general');
      await form.getByText(zh ? '不可用：removed' : 'Unavailable: removed').waitFor({state: 'attached'});
      assert.equal(await main.inputValue(), 'removed');
      assert.equal(await form.locator('input[name=chatHistoryCount]').inputValue(), '9');
      unavailable = true;
      await page.goto(general);
      await form.getByText(zh ? '暂时无法获取模型列表。' : 'The model list is unavailable.').waitFor();
      assert.doesNotMatch(await form.innerText(), /private diagnostic/);
      assert.equal(await preset.inputValue(), 'code_manager');
      assert.equal(await main.inputValue(), 'full');
      assert.equal(await classifier.inputValue(), 'fast');
      assert.equal(await form.locator('input[name=chatHistoryCount]').inputValue(), '0');
      await main.selectOption('');
      await classifier.selectOption('');
      await save.click();
      await form.getByText(zh ? '设置已保存' : 'Settings saved').waitFor();
      assert.equal(patches[1].mainModelId, null);
      assert.equal(patches[1].classifierModelId, null);

      await page.goto(origin + '/#ambient/a1/settings/triggers');
      await page.getByRole('button', {name: zh ? '添加触发器' : 'Add trigger'}).click();
      await form.getByRole('combobox', {name: zh ? '触发类型' : 'Trigger type'}).selectOption('connector');
      const source = form.getByRole('combobox', {name: zh ? '信息来源' : 'Information source'});
      await source.selectOption('team:chat');
      const scope = form.getByRole('combobox', {name: zh ? '会话范围' : 'Conversation scope'});
      assert.equal(await scope.inputValue(), '');
      assert.ok(await save.isDisabled());
      await scope.selectOption('all');
      assert.ok(await save.isEnabled());
      await source.selectOption('inbox:mail');
      await source.selectOption('team:chat');
      assert.equal(await scope.inputValue(), '');
      assert.ok(await save.isDisabled());
      await source.selectOption('inbox:mail');
      const ask = form.locator('details').filter({hasText: zh ? '判断是否询问' : 'Decide whether to ask'});
      await ask.locator('summary').click();
      await ask.getByText(zh ? /不会自动提问/ : /does not automatically send a question/).waitFor();
      const condition = '需要核实项目时间，且发件人是项目负责人。'.repeat(12);
      await ask.getByRole('textbox', {name: zh ? '触发条件' : 'When this happens'}).fill(condition);
      await save.click();
      await page.getByRole('button', {name: zh ? '编辑' : 'Edit', exact: true}).click();
      assert.deepEqual(rules, [{id: 'r1', sourceId: 'inbox:mail', type: 'connector', enabled: true,
        mustWhen: '', mustTask: '', askWhen: condition, askTask: '', ignoreWhen: ''}]);
      assert.ok((await ask.locator('summary').innerText()).includes(condition));
      await ask.locator('summary').click();
      assert.equal(await ask.getByRole('textbox', {name: zh ? '触发条件' : 'When this happens'}).inputValue(), condition);
      assert.equal(await ask.getByRole('textbox', {name: zh ? /可选/ : /optional/}).inputValue(), '');
      if (process.env.AMBIENT_SCREENSHOTS) await page.screenshot({path: join(process.env.AMBIENT_SCREENSHOTS, 'assistant-rule-' + width + '.png')});
      console.log('PASS: assistant model choices, classification history, defaults and context-aware questions', width, locale);
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  }
}
