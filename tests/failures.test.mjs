import test from 'node:test';
import assert from 'node:assert/strict';
import {failureSummary, renderFailures} from '../web/failures.js';

const at='2026-12-16T16:00:00Z', now=Date.parse(at);
const members=['owner','service','current','past'].map((name,id)=>({name,id,former:id===3}));
const data=(member,day={},week=day)=>({account:member.name,id:member.id,observed_at:at,
  days:[{date:'2026-12-16',cpu_seconds:0,gpu_seconds:0,models:{}}],
  failures:{'24h':day,'7d':week,undated:0}});
const section=data=>({data,collection_state:'ok',cadence_seconds:3600});
function fixture() {
  return {account:'owner',service_account:'service',storage_history:{},sections:{
    compute:{data:{lab:{members:members.slice(0,3)}}},quotas:{data:null},
    history:section(data(members[0],{FAILED:2},{FAILED:3,TIMEOUT:2})),
    lab_history:section({observed_at:at,members,accounts:[data(members[1],{OUT_OF_MEMORY:1}),
      data(members[2],{},{FAILED:1}),data(members[3],{FAILED:999})]})
  }};
}

test('both windows use current identities, personal data and verified CryoSPARC',()=>{
  const status=fixture();
  const day=failureSummary(status,'24h',true,now);
  assert.equal(day.total,3);
  assert.equal(day.measured,3);
  assert.equal(day.partial,false);
  assert.equal(day.cached,false);
  assert.deepEqual(day.rows.map(r=>[r.label,r.total]),[['owner',2],['CryoSPARC',1],['current',0]]);
  const week=failureSummary(status,'7d',true,now);
  assert.equal(week.total,7);
  assert.deepEqual(week.causes,{FAILED:4,TIMEOUT:2,OUT_OF_MEMORY:1});
  status.sections.lab_history.data.accounts[1].id=88;
  const changed=failureSummary(status,'7d',true,now);
  assert.equal(changed.measured,2);
  assert.equal(changed.total,6);
  assert.equal(changed.partial,true);
});

test('zero, missing legacy fields, unusable counts, partial and cached are distinct',()=>{
  const status=fixture();
  const {history,lab_history:lab}=status.sections;
  delete history.data.failures;
  lab.data.accounts[0].failures['24h'].OUT_OF_MEMORY=-1;
  const zero=failureSummary(status,'24h',true,now);
  assert.equal(zero.total,0);
  assert.equal(zero.measured,1);
  assert.equal(zero.partial,true);
  delete lab.data.accounts[1].failures;
  assert.equal(failureSummary(status,'24h',true,now).total,null);
  history.data=data(members[0]);
  lab.data.accounts=members.slice(1).map(m=>data(m));
  assert.equal(failureSummary(status,'24h',true,now).partial,false);
  assert.equal(failureSummary(status,'24h',false,now).cached,true);
  assert.equal(failureSummary(status,'24h',true,now+3*3600000).cached,true);
  lab.collection_state='partial';
  assert.equal(failureSummary(status,'24h',true,now).partial,true);
  lab.collection_state='error';
  history.data.failures.undated=1;
  const snapshot=failureSummary(status,'24h',true,now);
  assert.equal(snapshot.cached,true);
  assert.equal(snapshot.partial,true);
  assert.equal(snapshot.undated,1);
});

test('period switches locally and survives a new status render',t=>{
  class Element {
    constructor(text='') {this.children=[];this.text=text;this.id='';this.style={};}
    setAttribute(k,v) {this[k]=String(v);}
    addEventListener(event,fn) {this[event]=fn;}
    replaceChildren(...nodes) {this.children=nodes;}
    append(node) {this.children.push(node);}
    get textContent() {return this.text+this.children.map(child=>child.textContent).join('');}
    find(id) {return this.id===id ? this : this.children.map(child=>child.find(id)).find(Boolean);}
  }
  globalThis.Node=Element;
  globalThis.document={createElement:()=>new Element(),createTextNode:text=>new Element(text)};
  t.after(()=>{delete globalThis.document;delete globalThis.Node;});
  const status=fixture();
  let panel=renderFailures(status,true);
  assert.equal(panel.find('failures-total').textContent,'3');
  panel.find('failures-7d').click();
  assert.equal(panel.find('failures-total').textContent,'7');
  assert.equal(panel.find('failures-7d')['aria-pressed'],'true');
  assert.doesNotMatch(panel.textContent,/past|999/);
  status.sections.history.data.failures['7d'].FAILED=4;
  panel=renderFailures(status,false);
  assert.equal(panel.find('failures-total').textContent,'8');
  assert.match(panel.textContent,/Cached/);
});
