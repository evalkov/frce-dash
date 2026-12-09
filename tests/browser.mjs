// Real Chrome/CDP checks using Node's built-in WebSocket; no npm dependencies.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const url = process.env.FRCE_TEST_URL || 'http://127.0.0.1:8765';
assert(['127.0.0.1','localhost'].includes(new URL(url).hostname), 'Browser checks are limited to the local dashboard');
const info = JSON.parse(await fs.readFile(process.env.FRCE_CHROME_INFO || '/tmp/frce-dashboard-browser-info.json','utf8'));
const [port, endpoint] = (await fs.readFile(path.join(info.directory,'DevToolsActivePort'),'utf8')).trim().split('\n');
const socket = new WebSocket(`ws://127.0.0.1:${port}${endpoint}`);
await new Promise((resolve,reject) => {socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
let serial=0, sessionId;
const pending = new Map(), errors=[], requests=[];
socket.addEventListener('message', event => {
  const message=JSON.parse(event.data);
  if(message.id) {
    const task=pending.get(message.id);
    if(task) {pending.delete(message.id); message.error ? task.reject(new Error(JSON.stringify(message.error))) : task.resolve(message.result);}
  } else if(message.sessionId===sessionId) {
    if(message.method==='Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text + ': ' + (message.params.exceptionDetails.exception?.description || ''));
    if(message.method==='Log.entryAdded' && ['error','warning'].includes(message.params.entry.level)) errors.push(message.params.entry.text);
    if(message.method==='Network.requestWillBeSent') requests.push({url:message.params.request.url,method:message.params.request.method});
  }
});
function send(method,params={},targetSession=sessionId) {
  const id=++serial;
  return new Promise((resolve,reject) => {
    const timer=setTimeout(()=>{pending.delete(id);reject(new Error(`CDP timeout: ${method}`));},15000);
    pending.set(id,{resolve:value=>{clearTimeout(timer);resolve(value);},reject:error=>{clearTimeout(timer);reject(error);}});
    socket.send(JSON.stringify({id,method,params,...(targetSession ? {sessionId:targetSession} : {})}));
  });
}
async function evaluate(expression) {
  const value=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
  if(value.exceptionDetails) throw new Error(value.exceptionDetails.text);
  return value.result.value;
}
async function until(expression, timeout=15000) {
  const deadline=Date.now()+timeout;
  while(Date.now()<deadline) {if(await evaluate(expression)) return;await delay(150);}
  throw new Error(`Browser condition timed out: ${expression}`);
}
async function viewport(width,height) {
  await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
  await evaluate('document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))');
}
async function click(selector) {
  let rect=await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,viewport:innerHeight}})()`);
  assert(rect,`Missing click target ${selector}`);
  if(rect.y<0 || rect.y+rect.height>rect.viewport) {
    await send('Input.dispatchMouseEvent',{type:'mouseWheel',x:5,y:Math.min(300,rect.viewport-10),deltaX:0,deltaY:rect.y-100});
    await delay(100);
    rect=await evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height}})()`);
  }
  const point={x:rect.x+Math.min(rect.width/2,40),y:rect.y+rect.height/2,button:'left',clickCount:1};
  await send('Input.dispatchMouseEvent',{type:'mousePressed',...point});
  await send('Input.dispatchMouseEvent',{type:'mouseReleased',...point});
}
async function key(key,code=key) {
  const virtualKey={ArrowDown:40,ArrowUp:38,Enter:13,Escape:27,Tab:9,Home:36,End:35,Space:32}[key] || 0;
  await send('Input.dispatchKeyEvent',{type:'rawKeyDown',key,code,windowsVirtualKeyCode:virtualKey});
  await send('Input.dispatchKeyEvent',{type:'keyUp',key,code,windowsVirtualKeyCode:virtualKey});
}

const {targetId}=await send('Target.createTarget',{url:'about:blank'},null);
({sessionId}=await send('Target.attachToTarget',{targetId,flatten:true},null));
try {
  for(const method of ['Page.enable','Runtime.enable','Log.enable','Network.enable','Performance.enable','Accessibility.enable']) await send(method);
  await viewport(1440,900);
  await send('Page.navigate',{url});
  await until("document.querySelector('#connection')?.textContent === 'Sources current'",30000);
  assert.equal(await evaluate("document.querySelectorAll('.metric').length"),5);
  assert.equal(await evaluate("document.querySelectorAll('#storage-content tbody:first-of-type tr').length >= 5"),true);
  assert.equal(await evaluate("document.querySelector('#beegfs-health-status').textContent"),'Healthy checks');
  await fs.mkdir('docs/verification',{recursive:true});
  const screenshot=await send('Page.captureScreenshot',{format:'png'});
  await fs.writeFile('docs/verification/dashboard-desktop.png',Buffer.from(screenshot.data,'base64'));
  const overview=await evaluate("[...document.querySelectorAll('.metric')].map(e=>e.innerText)");
  console.log(JSON.stringify({overview,bodyWidth:await evaluate('document.body.scrollWidth'),errors,requests:requests.length}));
  for(const width of [1024,768,320]) {
    await viewport(width,900);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'),true,`Page overflows at ${width}px`);
  }
  const mobile=await send('Page.captureScreenshot',{format:'png'});
  await fs.writeFile('docs/verification/dashboard-mobile.png',Buffer.from(mobile.data,'base64'));
  await viewport(1440,900);
  await click('#partition-picker-summary');
  await click('#partition-norm');
  assert.equal(await evaluate("document.querySelector('#partition-norm').checked"),false);
  await click('#partition-norm');
  await click('#gpu-model');
  await key('Escape');
  assert.equal(await evaluate('document.activeElement.id'),'gpu-model');
  await key('ArrowDown');
  await key('ArrowDown');
  await key('Enter');
  const selected=await evaluate("document.querySelector('#gpu-model').value");
  assert.notEqual(selected,'all');
  await click('#refresh');
  await delay(300);
  assert.equal(await evaluate("document.querySelector('#gpu-model').value"),selected);
  assert.equal(await evaluate("document.querySelector('#partition-picker').open"),true);
  const ax=await send('Accessibility.getFullAXTree');
  const unnamed=ax.nodes.filter(n=>!n.ignored && ['button','checkbox','combobox','link'].includes(n.role?.value) && !n.name?.value);
  assert.equal(unnamed.length,0,'Interactive controls need accessible names');
  const performance=await send('Performance.getMetrics');
  assert.deepEqual(errors,[],'Browser console must be clean');
  console.log(JSON.stringify({result:'passed',widths:[1440,1024,768,320],selectedModel:selected,accessibleControls:true,
    performance:performance.metrics.filter(m=>['TaskDuration','ScriptDuration','LayoutDuration','JSHeapUsedSize'].includes(m.name))}));
} finally {
  await send('Target.closeTarget',{targetId},null);
  socket.close();
}
