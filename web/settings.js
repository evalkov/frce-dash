import {el} from './ui.js';
import {setupAccountViews} from './accounts.js';
import {setupPlannerViews,revealPlannerView} from './planner.js';
import {setupStorageViews,storageBookmarkHidden} from './storage_views.js';

const byId=id=>document.getElementById(id);
// Preserve saved order and individual visibility flags while moving the
// related views as a single dashboard section.
const layoutIds={lab:'accounts-panel',jobs:'jobs-panel',compute:'planner-panel',
  history:'history-panel',usage:'storage-panel'};
const layoutPanel=key=>layoutIds[key] && byId(layoutIds[key]);
const sections={lab:'Usage by account',jobs:'Jobs',cluster:'Cluster usage by user',
  compute:'Resource planner',history:'Utilization history',efficiency:'Job efficiency',planner:'Job fit & tools',
  trends:'Storage history',usage:'Storage',pool:'Capacity & quotas',
  inventory:'BeeGFS folders',folders:'Pool 1 folder explorer',storage:'Locations',health:'BeeGFS health'};
const pages={layout:'Dashboard',look:'Appearance',defaults:'Defaults',profile:'Profile & lab',
  storage:'Storage',monitor:'Monitoring'};
const wizard=['profile','storage','defaults'];
const ranges={'7d':'7 days','30d':'30 days','3m':'3 months'};
const media=matchMedia('(prefers-color-scheme: dark)');
let appearance={};

function applyAppearance(prefs) {
  appearance=prefs;
  const root=document.documentElement;
  root.dataset.mode=(!prefs.theme || prefs.theme==='system') ? media.matches ? 'dark' : 'light' : prefs.theme;
  root.dataset.accent=prefs.accent || 'blue';
  root.dataset.density=prefs.density || 'comfortable';
}
media.addEventListener('change',()=>applyAppearance(appearance));
applyAppearance({});

export function applyLayout(status) {
  const {preferences:prefs={},personal_only:personalOnly}=status;
  applyAppearance(prefs);
  const marker=byId('source-details');
  for(const key of prefs.order || Object.keys(sections)) {
    const panel=layoutPanel(key);
    if(!panel?.classList.contains('panel')) continue;
    if(key==='lab') {
      setupAccountViews(prefs.hidden || [],personalOnly);
    } else if(key==='compute') {
      setupPlannerViews(prefs.hidden || []);
    } else if(key==='usage') {
      setupStorageViews(status);
    } else if(key==='history') {
      // Move each section as a unit while honoring existing visibility choices.
      const parts=[...panel.querySelectorAll('[data-history-part]')];
      for(const part of parts) part.hidden=Boolean(prefs.hidden?.includes(part.dataset.historyPart));
      panel.hidden=parts.every(part=>part.hidden);
    } else panel.hidden=Boolean(prefs.hidden?.includes(key));
    marker.before(panel);
  }
  for(const link of document.querySelectorAll('.masthead nav a:not(#inventory-link)'))
    link.hidden=byId(link.hash.slice(1)).closest('main > .panel').hidden;
}

const help=(text)=>el('p',{class:'help'},text);
const title=(text)=>el('h3',{},text);
const button=(id,label,onclick,props={})=>el('button',{id,type:'button',onclick,...props},label);
const group=(...children)=>el('div',{class:'settings-grid'},children);
function field(object,key,label,props={}) {
  const input=el('input',{id:'pref-'+key,type:'text',value:object[key] ?? '',autocomplete:'off',...props});
  input.addEventListener('input',()=>{
    object[key]=input.type==='number' ? input.value ? Number(input.value) : null : input.value.trim();
  });
  return el('label',{class:'settings-field'},label,input);
}
function choose(object,key,label,choices) {
  const input=el('select',{id:'pref-'+key,onchange:()=>{object[key]=input.value;}},
    Object.entries(choices).map(([value,name])=>el('option',{value},name)));
  input.value=object[key];
  return el('label',{class:'settings-field'},label,input);
}
function check(id,label,checked,action) {
  return el('label',{class:'settings-check'},el('input',{type:'checkbox',checked,id,
    onchange:event=>action(event.target.checked)}),label);
}
function rows(list,kind,fields,max) {
  const container=el('div',{class:'settings-rows'});
  const add=button('add-'+kind,kind==='share' ? '+ Add network share' : '+ Add former member',()=>{
    list.push({});
    draw();
    container.lastElementChild.querySelector('input').focus();
  });
  function draw() {
    container.replaceChildren(...list.map((row,i)=>el('div',{class:'settings-row '+kind},
      fields.map(([key,label,props])=>field(row,key,label,{...props,id:'pref-'+kind+'-'+i+'-'+key})),
      button(null,'×',()=>{
        list.splice(i,1);draw();add.focus();
      },{'aria-label':'Remove '+(kind==='share' ? 'share' : 'former member')+' '+(i+1)}))));
    add.disabled=list.length>=max;
  }
  draw();
  return [container,add];
}

export function initSettings(getToken,getStatus) {
  const dialog=byId('settings'), nav=byId('settings-nav'), content=byId('settings-content');
  const apply=byId('settings-save'), cancel=byId('settings-cancel'), close=byId('settings-close');
  const message=byId('settings-message');
  let data, savedAppearance, selected, busy=false, first=false, detected=false;
  async function api(path='', body) {
    const options=body ? {method:'POST',headers:{'Content-Type':'application/json','X-Dashboard-Token':getToken()},
      body:JSON.stringify(body)} : {cache:'no-store'};
    const response=await fetch('/api/settings'+path,options);
    const result=await response.json();
    if(!response.ok) throw new Error(result.error || 'Settings unavailable');
    return result;
  }
  function lock(value) {
    busy=value;
    apply.disabled=value || !data || (first && !detected);
    nav.inert=content.inert=value;
    cancel.disabled=value;
    close.disabled=value;
  }
  function dismiss() {
    if(first || busy) return;
    dialog.close();
  }
  dialog.addEventListener('cancel',event=>{if(first || busy) event.preventDefault();});
  dialog.addEventListener('close',()=>applyAppearance(savedAppearance));
  close.onclick=dismiss;
  cancel.onclick=()=>{
    if(first) show(wizard[wizard.indexOf(selected)-1]);
    else dismiss();
  };
  function dashboard() {
    const prefs=data.preferences;
    const list=el('div',{class:'panel-order'});
    function orderRows() {
      // Keep the legacy folder slot in saved layouts without showing a
      // control for an unavailable panel or making it an extra reorder step.
      const visible=prefs.order.filter(name=>layoutPanel(name)?.classList.contains('panel'));
      list.replaceChildren(...visible.map((name,index)=>{
        const move=(delta)=>{
          const i=prefs.order.indexOf(name), j=prefs.order.indexOf(visible[index+delta]);
          [prefs.order[i],prefs.order[j]]=[prefs.order[j],prefs.order[i]];
          orderRows();
          const next=byId('move-'+name+'-'+delta);
          (next.disabled ? byId('show-'+name) : next).focus();
        };
        const toggle=(key,label)=>check('show-'+key,label,!prefs.hidden.includes(key),enabled=>{
          prefs.hidden=prefs.hidden.filter(item=>item!==key);
          if(!enabled) prefs.hidden.push(key);
        });
        return el('div',{class:'order-row'},
          name==='lab' ? el('fieldset',{class:'accounts-settings'},el('legend',{},sections[name]),
            toggle('lab',getStatus()?.personal_only ? 'My account' : 'Lab'),toggle('cluster','Cluster')) :
          name==='compute' ? el('fieldset',{class:'planner-settings'},el('legend',{},sections[name]),
            toggle('compute','CPU & GPU availability'),toggle('planner',sections.planner)) :
          name==='history' ? el('fieldset',{class:'history-settings'},el('legend',{},sections[name]),
            toggle('history','Allocated hours'),toggle('efficiency',sections.efficiency)) :
          name==='usage' ? el('fieldset',{class:'storage-settings'},el('legend',{},sections[name]),
            toggle('health','BeeGFS health'),toggle('pool','Capacity, quotas & forecast'),
            toggle('usage','Pool 1 accounts'),toggle('inventory','BeeGFS folders'),
            byId('folders-panel') && toggle('folders','Pool 1 explorer'),
            toggle('storage','Locations & access'),toggle('trends','Usage history')) :
            toggle(name,sections[name]),
          [-1,1].map(delta=>button('move-'+name+'-'+delta,delta===1?'↓':'↑',()=>move(delta),
            {'aria-label':'Move '+sections[name]+(delta===1?' down':' up'),disabled:!visible[index+delta]})));
      }));
    }
    orderRows();
    return [title('Dashboard sections'),help('Choose what appears below the overview. Use the arrows to move a section.'),
      list,button('restore-panels','Restore default layout',()=>{
        prefs.order=Object.keys(sections);prefs.hidden=[];orderRows();
      },{class:'settings-link'})];
  }
  function look() {
    const prefs=data.preferences;
    function choice(key,label,items) {
      const fieldset=el('fieldset',{class:'appearance-options'},el('legend',{},label));
      for(const [value,text] of Object.entries(items)) {
        fieldset.append(button('pref-'+key+'-'+value,text,()=>{
          prefs[key]=value;
          for(const option of fieldset.querySelectorAll('button'))
            option.setAttribute('aria-pressed',String(option.id==='pref-'+key+'-'+value));
          applyAppearance(prefs);
        },{'aria-pressed':String(prefs[key]===value),'data-choice':value}));
      }
      return fieldset;
    }
    return [title('Appearance'),help('Preview changes here. Cancel to return to your saved appearance.'),
      choice('theme','Color mode',{system:'System',light:'Light',dark:'Dark'}),
      choice('accent','Usage bars & highlights',{blue:'Blue',teal:'Teal',indigo:'Indigo',slate:'Slate'}),
      choice('density','Spacing',{comfortable:'Comfortable',compact:'Compact'}),
      el('div',{class:'settings-preview','aria-label':'Example usage bar'},
        el('div',{},el('strong',{},'GPU allocation'),el('span',{},'6 of 8')),
        el('div',{class:'meter'},el('span',{class:'segment allocated',style:{width:'75%'}})))];
  }
  function defaults() {
    const prefs=data.preferences;
    const models=new Set(['all','h200','a100','l40s','v100','p100',prefs.gpu]);
    for(const node of getStatus()?.sections.compute?.data?.nodes || [])
      for(const card of node.gpus) models.add(card.model);
    const partitions=field({partitions:data.profile.default_partitions.join(', ')},'partitions','Slurm partitions');
    partitions.querySelector('input').oninput=e=>{
      data.profile.default_partitions=e.target.value.split(/[,\s]+/).filter(Boolean);
    };
    return [title('Opening view'),help('Choose the initial filters. You can still change them while using the dashboard.'),
      group(data.profile.lab_group ? choose(prefs,'scope','Jobs and history',{lab:'Whole lab',personal:'My account'}) : null,
        choose(prefs,'gpu','Preferred GPU',Object.fromEntries([...models].map(m=>[m,m==='all'?'All models':m.toUpperCase()])))),
      group(choose(prefs,'range','Utilization & account history',ranges),
        choose(prefs,'storage_range','Storage history',{'24h':'24 hours',...ranges})),
      partitions,help('Separate partition names with commas. These select the availability view.'),
      check('pref-auto','Start with auto-refresh on',prefs.auto_refresh,on=>{prefs.auto_refresh=on;}),
      first ? el('div',{class:'settings-note'},'Ready to connect as ',el('strong',{},data.profile.account),
        data.profile.lab_group ? ' · '+data.profile.lab_name : '',
        data.profile.beegfs_path ? [el('br'),data.profile.beegfs_path] : null) : null];
  }
  async function detect() {
    lock(true);
    message.textContent='Checking both FRCE hosts…';
    try {
      const found=await api('/detect',{});
      const same=found.profile.account===data.profile.account;
      if(!same) {
        Object.assign(data,found);
        applyAppearance(data.preferences);
      } else {
        data.groups=found.groups;
        data.profile.home=found.profile.home;
        data.profile.scratch=found.profile.scratch;
      }
      if(data.profile.lab_group && !found.groups.includes(data.profile.lab_group)) changeGroup('');
      detected=true;
      show('profile');
    } catch(error) {
      message.textContent=error.message+' Check your VPN and SSH aliases, then try again.';
    } finally {lock(false);}
  }
  function changeGroup(name) {
    Object.assign(data.profile,{lab_group:name,lab_name:name,service_account:'',beegfs_path:''});
    data.former_members=[];
  }
  function profile() {
    const p=data.profile;
    const groups=data.groups || (p.lab_group ? [p.lab_group] : []);
    const groupInput=choose(p,'lab_group','FRCE group (optional)',
      Object.fromEntries([['','My account only'],...groups.map(name=>[name,name])]));
    const select=groupInput.querySelector('select');
    select.disabled=!detected || !groups.length;
    select.addEventListener('change',()=>{
      changeGroup(select.value);
      show('profile');
      byId('pref-lab_group').focus();
    });
    const login=el('div',{class:'login-card'},
      el('div',{},el('strong',{},p.account || 'FRCE login'),
        help((detected ? 'Verified on ' : 'SSH hosts · ')+data.hosts.compute+' and '+data.hosts.storage)),
      button('detect-profile',detected?'Detect again':'Detect account',detect));
    if(!p.account) return [title('Connect to FRCE'),help('Use your SSH setup to verify your login on both hosts. No passwords are stored.'),login];
    return [title('Profile & lab'),login,
      help(detected ? 'Continue with your account, or choose a group to include lab jobs and storage.' :
        'Use Detect account to change groups. To switch logins, update both SSH aliases first.'),
      group(groupInput,p.lab_group ? field(p,'lab_name','Lab display name') : null),
      field(p,'beegfs_path','BeeGFS folder (optional)',{placeholder:'/mnt/beegfs/your-folder'}),
      help('Add a folder to enable the folder explorer. You can come back to this later.'),
      p.lab_group ? [
        field(p,'service_account','CryoSPARC service account (optional)'),
        help('A service account needs a BeeGFS folder so only jobs linked to that folder are included.'),
        el('details',{class:'settings-former'},el('summary',{},'Former members · storage only'),
          help('Enter the FRCE login and, if available, the verified numeric UID.'),
          rows(data.former_members,'member',[['name','Login'],['id','UID',{type:'number',min:1}],['label','Name']],64))
      ] : null];
  }
  function storage() {
    const p=data.profile;
    const paths=[['Home',p.home],['Scratch',p.scratch],['BeeGFS',p.beegfs_path]];
    return [title('Storage locations'),help('Personal directories follow the verified login.'),
      el('dl',{class:'profile-paths'},paths.filter(([,path])=>path).map(([label,path])=>
        [el('dt',{},label),el('dd',{},path)])),
      title('Network shares (optional)'),help('Add a display name and a path under /mnt for each share you use.'),
      rows(p.shares,'share',[['label','Name'],['path','Path']],12)];
  }
  function bookmarkAccess() {
    const access=data.bookmark;
    if(!access) return null;
    if(!access.supported) return [title('Open from a bookmark'),help(access.reason)];
    const enabled=access.enabled;
    const action=button('bookmark-access',enabled?'Disable bookmark':'Enable bookmark',async()=>{
      lock(true);
      message.textContent='';
      try {
        data.bookmark=await api('/bookmark',{enabled:!enabled,revision:data.revision});
        show('monitor');
      } catch(error) { message.textContent=error.message; }
      finally {
        lock(false);
        byId('bookmark-access')?.focus({preventScroll:true});
      }
    },{'aria-describedby':'bookmark-help'});
    return [title('Open from a bookmark'),
      el('div',{class:'login-card bookmark-card'},
        el('div',{},el('strong',{'role':'status'},enabled?'Enabled on this Mac':'Off on this Mac'),
          el('code',{id:'bookmark-address'},'http://127.0.0.1:8765/')),
        action),
      el('p',{class:'help',id:'bookmark-help'},enabled ?
        'Bookmark this address. macOS opens the dashboard on demand after you sign in. Keep the dashboard folder in place. Disabling removes the login item and leaves this session open.' :
        'Add a macOS login item so this address works after a restart. The dashboard starts when you open it. This applies immediately and leaves background sampling unchanged.')];
  }
  function monitor() {
    const p=data.profile, c=p.cadence, t=p.capacity_thresholds;
    const seconds={type:'number',min:15,max:86400,step:1};
    const schedule=data.schedule;
    const alerts=button('settings-alerts','Configure alerts',()=>{
      dismiss();byId('plan-alerts').click();
    });
    const sampling=button('settings-sampling','Background sampling',()=>{
      dismiss();revealPlannerView('planner-panel');byId('plan-availability').click();
      byId('sampling-controls').scrollIntoView({block:'center'});
      byId('sampling-enabled').focus({preventScroll:true});
    });
    return [bookmarkAccess(),
      title('Refresh intervals'),help('Seconds between checks while auto-refresh is on. Use 15 to 86,400 seconds.'),
      group(Object.entries({compute:'Jobs & availability',beegfs:'BeeGFS health',filesystems:'Network shares',
        quotas:'Quotas',policy:'Slurm limits'}).map(([key,label])=>field(c,key,label,seconds))),
      title('Low space warnings'),help('Alert when free BeeGFS space falls below these percentages.'),
      group(['warning','critical'].map((level,i)=>field(t,level+'_free_percent',i?'Critical (%)':'Warning (%)',
        {type:'number',min:0.01,max:99.99,step:'any'}))),
      title('Daily scratch measurement'),
      schedule.supported && p.account===getStatus()?.account ?
        [help('Runs on a compute node after 7:15 AM Eastern. Enabling the Mac schedule can submit today’s job immediately. This control applies separately.'),
          button('schedule-scratch',schedule.enabled?'Disable daily measurement':'Enable daily measurement',async()=>{
            lock(true);
            try {
              const info=await api('/schedule',{enabled:!schedule.enabled,revision:data.revision});
              data.revision=info.revision;
              data.schedule=info.schedule;
              show('monitor');
              message.textContent='Daily measurement '+(info.schedule.enabled?'enabled.':'disabled.');
            } catch(error) { message.textContent=error.message; }
            finally {lock(false);}
          })] : help('Available after setup in the standard Mac installation.'),
      title('Alerts & sampling'),help('Opening either control closes Settings and discards unsaved changes.'),
      el('div',{class:'settings-links'},alerts,sampling)];
  }
  const renderers={layout:dashboard,look,defaults,profile,storage,monitor};
  function show(page) {
    selected=page;
    message.textContent='';
    const index=wizard.indexOf(page);
    byId('settings-title').textContent=first?'Set up FRCE':'Settings';
    nav.replaceChildren(...(first?wizard:Object.keys(pages)).map((key,i)=>
      button('settings-'+key,(first?(i+1)+'. ':'')+pages[key],()=>show(key),
        {'aria-current':page===key?'page':null,disabled:first && i>index})));
    content.replaceChildren(...renderers[page]().flat(Infinity).filter(Boolean));
    content.scrollTop=0;
    close.hidden=first;
    cancel.hidden=first && !index;
    cancel.textContent=first?'Back':'Cancel';
    apply.textContent=first ? index===wizard.length-1 ? 'Open dashboard' : 'Continue' : 'Save changes';
  }
  async function open(firstRun=false) {
    if(dialog.open) return;
    first=firstRun;detected=false;data=null;
    savedAppearance=structuredClone(appearance);
    nav.replaceChildren();
    content.replaceChildren(help('Loading settings…'));
    message.textContent='';
    close.hidden=first;cancel.hidden=first;
    dialog.showModal();
    lock(true);
    try {
      data=await api();
      first=data.setup;
      show(first?'profile':'layout');
      if(first) await detect();
    } catch(error) {
      message.textContent=error.message;
      if(first) content.replaceChildren(button('retry-setup','Retry setup',()=>location.reload()));
    } finally {lock(false);}
  }
  apply.onclick=async()=>{
    const p=data.profile;
    if(!p.account || (p.lab_group && (!p.lab_name || (data.groups && !data.groups.includes(p.lab_group)))) ||
       (p.service_account && (!p.lab_group || !p.beegfs_path))) {
      show('profile');
      message.textContent=!p.account ? 'Detect your FRCE login.' :
        p.service_account && !p.beegfs_path ? 'Enter a BeeGFS folder or remove the service account.' :
        'Choose a verified group and enter a display name.';
      return;
    }
    if(first && selected!==wizard.at(-1)) {
      show(wizard[wizard.indexOf(selected)+1]);return;
    }
    lock(true);
    message.textContent='Saving…';
    const {revision,profile,preferences,former_members}=data;
    try {
      await api('',{revision,profile,preferences,former_members});
      // A saved visibility change takes precedence over the current tab's bookmark.
      const hidden=preferences.hidden || [];
      const scope=location.hash==='#lab-panel' ? 'lab' : location.hash==='#cluster-panel' ? 'cluster' : null;
      const hideAccounts=hidden.includes('lab') && hidden.includes('cluster');
      if((scope && hidden.includes(scope)) || (location.hash==='#accounts-panel' && hideAccounts)) {
        history.replaceState(history.state,'',hideAccounts ? '#overview' : '#accounts-panel');
      }
      if((location.hash==='#compute-panel' && hidden.includes('compute')) ||
         (location.hash==='#planner-panel' && hidden.includes('planner'))) {
        history.replaceState(history.state,'',!hidden.includes('planner') ? '#planner-panel' :
          !hidden.includes('compute') ? '#compute-panel' : '#overview');
      }
      if(storageBookmarkHidden(location.hash,hidden)) history.replaceState(history.state,'','#overview');
      if(location.hash==='#jobs-panel' && hidden.includes('jobs')) history.replaceState(history.state,'','#overview');
      const hideHistory=hidden.includes('history') && hidden.includes('efficiency');
      if((location.hash==='#allocation-panel' && hidden.includes('history')) ||
         (location.hash==='#efficiency-panel' && hidden.includes('efficiency')) ||
         (hideHistory && ['#history-panel','#history-failures'].includes(location.hash))) {
        history.replaceState(history.state,'',hideHistory ? '#overview' : '#history-panel');
      }
      location.reload();
    } catch(error) {lock(false);message.textContent=error.message;}
  };
  byId('open-settings').onclick=()=>open();
  return open;
}
