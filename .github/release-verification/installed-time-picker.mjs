import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export async function verifyTimePicker(app) {
  const run = (fn, value = null) => app.evaluate(`(${fn})(${JSON.stringify(value)})`);
  async function until(fn, value) {
    for (let i = 0; i < 60; i++) {
      const result = await run(fn, value);
      if (result) return result;
      await delay(100);
    }
    throw Error('Timed out checking the packaged time picker');
  }
  const results = [];
  for (const view of ['calendar', 'tasks']) {
    const title = `Installer wheel check – ${view}`;
    await run(view => document.querySelector(`nav [data-nav-target="${view}"]`).click(), view);
    await until(view => {
      const root = document.querySelector(`[data-view="${view}"]`);
      return !root.hidden && root.querySelector('[data-new-task]')?.getClientRects().length;
    }, view);
    await run(view => document.querySelector(`[data-view="${view}"] [data-new-task]`).click(), view);
    await until(() => Boolean(document.querySelector('[data-task-dialog][open]')));
    await run(title => {
      const form = document.querySelector('[data-task-dialog][open] form');
      form.elements.namedItem('title').value = title;
      form.elements.namedItem('startTime').value = '09:59';
      form.elements.namedItem('endTime').value = '11:00';
      form.elements.namedItem('title').focus({preventScroll:true});
    }, title);
    const geometry = [];
    for (const [name, deltaY, expected] of [['startTime',-120,'10:00'], ['endTime',120,'10:59']]) {
      const point = await run(async name => {
        const input = document.querySelector(`[data-task-dialog][open] [name="${name}"]`);
        input.scrollIntoView({block:'nearest'});
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const [up, down] = [...input.parentElement.querySelectorAll('button')].map(b => b.getBoundingClientRect());
        const rect = input.getBoundingClientRect();
        const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
        return {x,y, hit:document.elementFromPoint(x,y) === input, right:rect.right,
          upX:up.x,downX:down.x,upHeight:up.height,downHeight:down.height};
      }, name);
      assert.ok(point.hit && point.upHeight > 0 && Math.abs(point.upHeight-point.downHeight)<0.1);
      assert.ok(Math.abs(point.upX-point.downX)<0.1 && Math.abs(point.right-point.upX)<0.1);
      const {x,y} = point;
      await app.send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y});
      await app.send('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,deltaX:0,deltaY});
      await until(({name,expected}) => document.querySelector(`[data-task-dialog][open] [name="${name}"]`).value === expected, {name,expected});
      geometry.push({name, upHeight:point.upHeight, downHeight:point.downHeight});
    }
    assert.equal(await run(() => document.activeElement.name),'title');
    await run(() => document.querySelector('[data-task-dialog][open] [data-save]').click());
    await until(() => !document.querySelector('[data-task-dialog][open]'));
    const saved = await until(async title => (await (await fetch('/api/tasks')).json()).find(task => task.title === title), title);
    assert.deepEqual([saved.startTime,saved.endTime],['10:00','10:59']);
    results.push({view, startTime:saved.startTime, endTime:saved.endTime, geometry});
  }
  return results;
}
