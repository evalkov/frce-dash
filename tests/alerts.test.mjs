import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultRules} from '../web/alert_rules.js';

test('alerts isolate saved inboxes by profile and discard pending transactions from another profile',async t=>{
  class Element {
    constructor(tag,text=''){this.tag=tag;this.text=text;this.children=[];this.id='';}
    setAttribute(key,value){this[key]=String(value);}
    append(...nodes){this.children.push(...nodes);}
    replaceChildren(...nodes){this.text='';this.children=nodes;}
    addEventListener(){}
    get textContent(){return this.text+this.children.map(n=>n.textContent).join('');}
    set textContent(value){this.text=value;this.children=[];}
  }
  const previous=new Map(['Node','window','document','navigator','localStorage'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  const nodes=new Map(['alerts-banner','plan-alerts','alert-count'].map(key=>[key,new Element('div')]));
  const saved=new Map(),readKeys=[],pending=[];
  const set=(key,value)=>Object.defineProperty(globalThis,key,{configurable:true,value});
  set('Node',Element);
  set('window',{addEventListener(){}});
  set('document',{hidden:false,addEventListener(){},getElementById:key=>nodes.get(key),
    createElement:tag=>new Element(tag),createTextNode:text=>new Element('#text',text)});
  set('navigator',{locks:{request:(key,run)=>pending.push(run)}});
  set('localStorage',{getItem:key=>{readKeys.push(key);return saved.get(key);},setItem:(key,value)=>saved.set(key,value)});
  t.after(()=>{for(const [key,descriptor] of previous) {
    if(descriptor) Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];
  }});
  const record=title=>JSON.stringify({settings:defaultRules(),state:{},events:[{rule:'pool',title,message:'A saved capacity alert',at:new Date().toISOString()}]});
  saved.set('frce-alerts-v1-one',record('First profile'));
  saved.set('frce-alerts-v1-two',record('Second profile'));
  saved.set('frce-alerts-v1-config',record('Legacy configuration'));
  const {checkAlerts}=await import('../web/alerts.js');
  checkAlerts({profile_id:'one',config_id:'config'},true);
  checkAlerts({profile_id:'two',config_id:'config'},true);
  pending.shift()();
  assert.deepEqual(readKeys,[],'Superseded lock callback must not read either inbox');
  pending.shift()();
  assert.deepEqual(readKeys,['frce-alerts-v1-two']);
  assert.match(nodes.get('alerts-banner').textContent,/Second profile/);
  assert.equal(nodes.get('alert-count').hidden,false);
  assert.equal(nodes.get('plan-alerts')['aria-label'],'Alerts (1)');
  assert.doesNotMatch(nodes.get('alerts-banner').textContent,/First profile/);
  checkAlerts({profile_id:'empty',config_id:'config'},true);
  assert.equal(nodes.get('alert-count').hidden,true);
  assert.equal(nodes.get('alerts-banner').textContent,'','Previous inbox clears before the new profile acquires its lock');
  pending.shift()();
  assert.equal(nodes.get('alerts-banner').textContent,'');
  checkAlerts({config_id:'config'},true);pending.shift()();
  assert.match(nodes.get('alerts-banner').textContent,/Legacy configuration/);
});
