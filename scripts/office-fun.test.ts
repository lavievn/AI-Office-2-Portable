import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
// @ts-ignore Shared browser modules.
import { PERSONAS, CAFE_BANTER, personaFor, presentAgent } from '../public/js/agent-dialogues.js';
// @ts-ignore Shared browser module.
import { DialogueDirector, MIN_BUBBLE_INTERVAL_MS, MAX_BUBBLE_INTERVAL_MS, BUBBLE_DURATION_MS, MAX_CONCURRENT_BUBBLES } from '../public/js/agent-speech.js';
import { sanitizeSnapshot, publicId } from '../src/liveViewer.ts';

test('16 personas plus fallback have distinct state-specific 5/4/3/3 dialogue sets; 15 cafe scripts',()=>{
  assert.equal(Object.keys(PERSONAS).length,17);
  assert.ok(PERSONAS.fallback);
  for(const p of Object.values(PERSONAS) as any[]) {
    for(const [state,min] of Object.entries({working:5,idle:4,done:3,error:3})) assert.ok(p.dialogues[state].length>=min,p.personaId+state);
    const lines=Object.values(p.dialogues).flat();assert.equal(new Set(lines).size,lines.length);
  }
  assert.equal(CAFE_BANTER.length,15);
  for(const script of CAFE_BANTER) assert.ok(script.length>=2 && script.length<=6);
});

test('presentation preserves routing, permissions, state and unknown agent fallback',()=>{
  const original={id:'dev',provider:'codex',model:'custom',allowedTools:['read_file'],departmentId:'custom-room',status:'working',currentTask:{id:'busy'},sessionId:'keep'};
  const display=presentAgent(original);
  for(const [k,v] of Object.entries(original)) assert.deepEqual(display[k],v);
  assert.equal(display.name,personaFor({id:'dev'}).name);
  assert.equal(personaFor({id:publicId('neon-cloud-2')}).personaId,'neon-cloud-2');
  assert.equal(personaFor({id:'future-agent'}).personaId,'fallback');
  assert.equal(personaFor({id:'constructor'}).personaId,'fallback');
  assert.equal(personaFor({id:'dev',personaId:'__proto__'}).personaId,'codex-0'); // dev is presented as codex-0
  assert.equal(personaFor({id:'neon'}).personaId,'neon-local');
});

test('public snapshot carries bounded safe persona and zone metadata',()=>{
  const a=sanitizeSnapshot({agents:[{id:'pm',status:'working',provider:'codex',zone:'cafe',departmentId:'management'}],tasks:[]}).agents[0];
  assert.equal(a.personaId,'pm'); assert.equal(a.zone,'cafe');assert.equal(a.name,PERSONAS.pm.name);
  assert.ok(a.personality.length>0);assert.equal(a.state,'working');
});

test('20-30s jitter, 7s lifetime, no repeats and immediate state-change priority',()=>{
  assert.equal(MIN_BUBBLE_INTERVAL_MS,20000);assert.equal(MAX_BUBBLE_INTERVAL_MS,30000);
  assert.equal(BUBBLE_DURATION_MS,7000);assert.equal(MAX_CONCURRENT_BUBBLES,4);
  let sample=0;const d=new DialogueDirector(()=>{sample=(sample+.17)%1;return sample;});
  const a={id:'dev',status:'idle'};const voices=d.tick([a],0);const v=voices.get('dev');
  assert.equal(v.revision,0);assert.ok(v.next>=20000 && v.next<=30000);
  const due=v.next;d.tick([a],due);const first={...v};assert.equal(v.until,due+7000);
  d.tick([a],due+6999);assert.ok(due+6999<v.until);
  d.tick([a],due+7000);assert.equal(v.revision,first.revision);assert.ok(due+7000>=v.until);
  d.tick([a],v.next);assert.notEqual(v.text,first.text);
  const now=v.since+1, before=v.revision;a.status='working';d.tick([a],now);
  assert.equal(v.revision,before+1);assert.equal(v.state,'working');assert.equal(v.since,now);
  a.status='waiting';d.tick([a],now+1);assert.equal(v.state,'error');
  const done={id:'dev',status:'idle',lastTaskStatus:'done',lastTaskId:'one'};
  d.tick([done],now+2);assert.equal(v.state,'done');assert.equal(v.until,now+7002);
  d.tick([done],now+13002);assert.equal(v.state,'idle');assert.ok(v.next>=now+20002);d.tick([done],now+14002);assert.equal(v.state,'idle');
  const initial=new DialogueDirector(()=>.5);initial.tick([done],0);assert.equal(initial.voices.get('dev').revision,1);
});

test('global cap covers ordinary and cafe speech, defers crowded state transitions',()=>{
  const d=new DialogueDirector(()=>.5);
  const agents=Array.from({length:12},(_,i)=>({id:'agent-'+i,status:'idle',zone:i<2?'cafe':'desk',x:i,z:0}));
  d.tick(agents,0);
  const starts=new Map(), previous=new Map();let maximum=0;
  for(let now=250;now<=100000;now+=250) {
    const voices=d.tick(agents,now);
    const active=[...voices.values()].filter((v:any)=>!v.hidden&&now<v.until);
    maximum=Math.max(maximum,active.length);assert.ok(active.length<=4);
    for(const [id,v] of voices) if(v.revision!==(previous.get(id)??0)) {
      const last=starts.get(id);if(last!==undefined)assert.ok(v.since-last>=20000,id+' spoke too soon');
      assert.equal(v.until-v.since,7000);starts.set(id,v.since);previous.set(id,v.revision);
    }
  }
  assert.equal(maximum,4);assert.equal(starts.size,12);assert.ok(d.lastScript>=0);
  const full=new DialogueDirector(()=>.5);const busy=agents.slice(0,5).map(a=>({...a,zone:'desk'}));
  full.tick(busy,0);full.tick(busy,25000);busy[4].status='working';full.tick(busy,25001);
  assert.equal(full.voices.get(busy[4].id).priority,true);
  full.tick(busy,32250);assert.equal(full.voices.get(busy[4].id).since,32250);
  assert.equal(full.voices.get(busy[4].id).state,'working');
});

test('cafe pairs nearby idle agents, replies at 3-4s, cancels immediately on work',()=>{
  const d=new DialogueDirector(()=>.5);
  const agents=[{id:'dev',status:'idle',zone:'cafe',x:0,z:0},{id:'pm',status:'idle',zone:'cafe',x:1,z:0},{id:'reviewer',status:'idle',zone:'cafe',x:9,z:0}];
  d.tick(agents,0);d.tick(agents,25000);assert.deepEqual(d.chat.pair,['dev','pm']);assert.equal(d.chat.turn,1);assert.equal(d.chat.next,28500);
  const revision=d.voices.get('pm').revision;d.tick(agents,28500);assert.equal(d.voices.get('pm').revision,revision+1);
  // Scripts now run up to 6 lines; play the rest of the exchange until the chat ends.
  for(let now=28500;d.chat&&now<200000;now+=500)d.tick(agents,now);assert.equal(d.chat,null);
  const restart=d.nextChat;const previous=d.lastScript;d.tick(agents,restart);assert.notEqual(d.lastScript,previous);
  agents[0].status='working';d.tick(agents,restart+1);assert.equal(d.chat,null);assert.equal(d.voices.get('dev').state,'working');
  for(const subset of [[agents[1]],[agents[1],agents[2]],agents.map(a=>({...a,zone:'desk'}))]) {
    const other=new DialogueDirector(()=>.5);other.tick(subset,0);other.tick(subset,25000);assert.equal(other.chat,null);
  }
  d.tick([],restart+100000);assert.equal(d.voices.size,0);
});

test('new agents stagger their first speech and offline agents stay quiet',()=>{
  let sample=0;const d=new DialogueDirector(()=>{sample=(sample+.11)%1;return sample;});
  const agents=[{id:'pm',status:'idle'},{id:'dev',status:'idle'},{id:'reviewer',status:'offline'}];
  d.tick(agents,0);assert.notEqual(d.voices.get('pm').next,d.voices.get('dev').next);
  for(let now=0;now<60000;now+=500)d.tick(agents,now);
  assert.equal(d.voices.get('reviewer').revision,0);assert.equal(d.voices.get('reviewer').hidden,true);
});

test('config edits are display-only and local additions need no routing config changes',async()=>{
  const config=JSON.parse(await readFile('office.config.json','utf8'));
  assert.equal(config.agents.length,10);
  for(const a of config.agents) {assert.equal(a.personaId,a.id);assert.ok(a.personality);}
  const scene=await readFile('public/js/scene/office3d.js','utf8');
  assert.match(scene,/kind: 'cafe'/);assert.match(scene,/this.speech.update/);
});

test('completed task history does not exclude idle cafe participants',()=>{
  const d=new DialogueDirector(()=>.5);
  const agents=[{id:'dev',status:'idle',zone:'cafe',x:0,z:0,lastTaskStatus:'done',lastTaskId:'old-dev'},{id:'pm',status:'idle',zone:'cafe',x:1,z:0,lastTaskStatus:'done',lastTaskId:'old-pm'}];
  d.tick(agents,0);d.tick(agents,13000);d.tick(agents,25000);
  assert.deepEqual(d.chat?.pair,['dev','pm']);assert.equal(d.chat?.turn,1);
});
