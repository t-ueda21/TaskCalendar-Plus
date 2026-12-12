import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openHarness } from './refactor-20261008-harness.mjs';

let app;
before(async () => {
  app = await openHarness({ root: process.argv[2] || process.cwd() });
  await app.boot();
});
after(async () => { await app?.close(); });

async function wheel(target, deltaY) {
  await target.hover();
  await target.evaluate(element => {
    window.pickerWheelHandled = undefined;
    element.addEventListener('wheel', event => {
      requestAnimationFrame(() => { window.pickerWheelHandled = event.defaultPrevented; });
    }, { once: true, passive: true });
  });
  await app.page.mouse.wheel(0, deltaY);
  await app.page.waitForFunction(() => window.pickerWheelHandled !== undefined, null, { timeout: 3000 });
  return app.page.evaluate(() => window.pickerWheelHandled);
}

for (const [view, width] of [['calendar', 1440], ['tasks', 390]]) {
  test(`time picker in ${view} at ${width}px`, async t => {
    const { page } = app;
    await page.setViewportSize({ width, height: 850 });
    await page.locator(`nav [data-nav-target="${view}"]`).click();
    const root = page.locator(`[data-view="${view}"]`);
    await root.locator('[data-new-task]').click();
    const dialog = root.locator('[data-task-dialog]');
    const title = dialog.locator('[name=title]');
    const start = dialog.locator('[name=startTime]');
    const end = dialog.locator('[name=endTime]');
    const taskTitle = `Wheel test – ${view}`;
    await title.fill(taskTitle);

    await t.test('both arrows divide the right edge of each field equally', async () => {
      for (const field of [start, end]) {
        const input = await field.boundingBox();
        const buttons = field.locator('..').getByRole('button');
        const up = await buttons.nth(0).boundingBox();
        const down = await buttons.nth(1).boundingBox();
        assert.equal(up.x, input.x + input.width);
        assert.equal(down.x, up.x);
        assert.equal(up.width, down.width);
        assert.ok(Math.abs(up.height - down.height) < 0.1, `unequal hit areas: ${up.height}px and ${down.height}px`);
        assert.ok(Math.abs(up.y - input.y - (input.y + input.height - down.y - down.height)) < 0.1);
      }
    });

    await t.test('hover changes only the pointed time by one minute and saves it', async () => {
      await start.fill('09:59');
      await end.fill('11:00');
      await title.focus();
      assert.equal(await wheel(start, -120), true, 'scrolling on the field is consumed');
      assert.equal(await start.inputValue(), '10:00');
      const downButton = end.locator('..').getByRole('button', { name: '1分戻す' });
      assert.equal(await wheel(downButton, 120), true, 'the arrow area belongs to the same field');
      assert.equal(await end.inputValue(), '10:59');
      assert.equal(await title.evaluate(el => el === document.activeElement), true, 'hover keeps keyboard focus');
      assert.equal(await wheel(title, 120), false, 'other parts of the form scroll normally');
      await dialog.locator('[data-save]').click();
      await dialog.waitFor({ state: 'hidden' });
      const saved = app.state().tasks.find(task => task.title === taskTitle);
      assert.deepEqual([saved?.startTime, saved?.endTime], ['10:00', '10:59']);
    });
    if (await dialog.isVisible()) await dialog.locator('[data-cancel]').click();
  });
}

test('minute adjustments respect time limits and leave other gestures and the list usable', async () => {
  const { page } = app;
  await page.locator('nav [data-nav-target="calendar"]').click();
  const root = page.locator('[data-view="calendar"]');
  await root.locator('[data-new-task]').click();
  const dialog = root.locator('[data-task-dialog]');
  const start = dialog.locator('[name=startTime]');
  const end = dialog.locator('[name=endTime]');
  await start.fill('23:59');
  await start.press('ArrowUp');
  assert.equal(await start.inputValue(), '23:59');
  await start.fill('00:00');
  await start.press('ArrowDown');
  assert.equal(await start.inputValue(), '00:00');
  await end.fill('23:59');
  await end.locator('..').getByRole('button', { name: '1分進める' }).click();
  assert.equal(await end.inputValue(), '24:00');
  await wheel(end, -120);
  assert.equal(await end.inputValue(), '24:00');
  await dialog.locator('[name=title]').focus();
  await end.fill('09:59:45');
  await wheel(end, -120);
  assert.equal(await end.inputValue(), '10:00');
  assert.equal(await dialog.locator('.timePickerItem.active').textContent(), '10:00');
  const list = dialog.locator('.timePicker');
  assert.equal(await wheel(list, 120), false);
  assert.equal(await end.inputValue(), '10:00');
  await list.locator('[data-value="10:15"]').click();
  assert.equal(await end.inputValue(), '10:15');
  const unclaimed = await end.evaluate(input =>
    [{ deltaY: -120, ctrlKey: true }, { deltaX: 120, deltaY: 1 }, { deltaY: 0 }].every(options =>
      input.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, ...options }))));
  assert.ok(unclaimed, 'zoom and horizontal gestures keep their defaults');
  assert.equal(await end.inputValue(), '10:15');
  await end.fill('10:');
  assert.equal(await wheel(end, -120), false);
  assert.equal(await end.inputValue(), '10:', 'unfinished typing is preserved');
  assert.deepEqual(app.pageErrors, []);
});
