import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {nativeApp,delay} from './native-release-driver.mjs';
import { verifyTimePicker } from './installed-time-picker.mjs';

const [mode,exe,dataDir,reportDir]=process.argv.slice(2);
assert.ok(['seed','package','updates-old','updates-new','fresh'].includes(mode));
fs.mkdirSync(reportDir,{recursive:true});
const app=await nativeApp({exe,dataDir,diagnosticsDir:reportDir,port:{seed:9481,package:9482,fresh:9483,'updates-old':9484,'updates-new':9485}[mode]});
try {
  const runtime=await app.evaluate("fetch('/api/runtime').then(r=>r.json())");
  const expectedVersion=['seed','updates-old'].includes(mode)?'4.0.6':'4.0.7';
  assert.equal(runtime.appVersion,expectedVersion);
  const updateInfo=await app.evaluate("window.__TAURI__.core.invoke('get_update_info')");
  assert.equal(updateInfo.currentVersion,expectedVersion);
  assert.equal(updateInfo.installSupported,true);
  await app.evaluate("(async()=>{const S=await import('/src/store.js');await S.updateSettings({uiLanguage:'ja',checkUpdatesOnStartup:false,outlookAutoSync:false,outlookWriteEnabled:false,urlAutoOpenEnabled:false,aiProvider:'none',aiCliEnabled:false});})()");
  if(mode==='seed') {
    const seeded=await app.evaluate("(async()=>{const S=await import('/src/store.js');const {todayInJst}=await import('/src/summary-model.js');const date=todayInJst();const tag=await S.createTag({name:'Release verification',color:'#0072bc'});const task=await S.createTask({title:'Upgrade compatibility fixture',date,startTime:'09:00',endTime:'10:00',tagId:tag.id,memo:'isolated release test',recurrence:{type:'none'}});return {tag,task,date};})()");
    assert.ok(seeded.tag.id&&seeded.task.id);
    fs.writeFileSync(path.join(reportDir,'seed.json'),JSON.stringify(seeded,null,2));
  } else if(mode==='fresh') {
    const tasks=await app.evaluate("fetch('/api/tasks').then(r=>r.json())");
    assert.equal(tasks.length,0);
    fs.writeFileSync(path.join(reportDir,'fresh.json'),JSON.stringify({runtime,taskCount:tasks.length},null,2));
  } else if(mode==='package') {
    const seed=JSON.parse(fs.readFileSync(path.join(reportDir,'seed.json'),'utf8'));
    const rows=await app.evaluate("fetch('/api/tasks').then(r=>r.json())");
    const task=rows.find(row=>row.id===seed.task.id);
    assert.ok(task,'previous-version task persists after installer upgrade');
    const tags=await app.evaluate("fetch('/api/tags').then(r=>r.json())");
    const tag=tags.find(row=>row.id===seed.tag.id);
    assert.equal(tag?.name,seed.tag.name);
    assert.equal(tag.color,seed.tag.color);
    for(const key of ['title','date','startTime','endTime','tagId','memo'])assert.equal(task[key],seed.task[key]);
    const picker = await verifyTimePicker(app);
    fs.writeFileSync(path.join(reportDir,'installed-time-picker.json'),JSON.stringify({runtime,updateInfo,taskPreserved:true,tagPreserved:true,picker},null,2));
  } else {
    let update;
    for (let attempt = 0; attempt < 8; attempt++) {
      update = await app.evaluate("window.__TAURI__.core.invoke('check_app_update')");
      if (mode === 'updates-new' || update?.version === '4.0.7') break;
      await delay(8000);
    }
    if(mode==='updates-old')assert.equal(update?.version,'4.0.7');
    else assert.equal(update,null);
    fs.writeFileSync(path.join(reportDir,`${mode}.json`),JSON.stringify({runtime,updateInfo,update},null,2));
  }
  assert.deepEqual(app.errors,[],'no native renderer errors');
  console.log(`PASS ${mode}: native installed version ${expectedVersion}`);
} finally {await app.close();}
