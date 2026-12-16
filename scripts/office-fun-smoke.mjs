import {chromium} from 'playwright';
import fs from 'node:fs/promises';import {resolve,extname} from 'node:path';import assert from 'node:assert/strict';
const root=resolve('viewer-dist');const browser=await chromium.launch({channel:'msedge',headless:true,args:['--enable-webgl','--use-angle=swiftshader']});
try {
const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error')errors.push(m.text());});
const agents=[{id:'dev',name:'old dev',role:'Developer',state:'working',personaId:'dev'},{id:'pm',name:'old pm',role:'PM',state:'idle',personaId:'pm'},{id:'reviewer',name:'old reviewer',role:'Reviewer',state:'idle',personaId:'reviewer'}];
await page.route('**/*',async route=>{const u=new URL(route.request().url());if(u.pathname.endsWith('live-status.json'))return route.fulfill({json:{updatedAt:new Date().toISOString(),agents,activeTasks:[],recentTasks:[],feed:[]}});const relative=decodeURIComponent(u.pathname.replace(/^\/repo\//,''))||'index.html';const file=resolve(root,relative);if(!file.startsWith(root))return route.abort();try{return route.fulfill({body:await fs.readFile(file),contentType:{'.html':'text/html','.js':'text/javascript','.json':'application/json','.css':'text/css','.woff2':'font/woff2'}[extname(file)]??'application/octet-stream'});}catch{return route.fulfill({status:404,body:''});}});
await page.goto('https://viewer.test/repo/?q=low&auto=0');await page.waitForFunction(()=>window.__office?.agents.size===3 && window.__office.stats().triangles>0);
await page.waitForFunction(()=>document.querySelectorAll('.office-speech-layer .office-bubble').length===3);
await page.waitForFunction(()=>window.__office.speech.director.voices.get('dev')?.revision>0,{timeout:40000});
const first=await page.evaluate(()=>{const o=window.__office,d=o.speech.director,v=d.voices.get('dev');return {text:v.text,state:v.state,next:v.next-v.since,names:[...o.speech.agents.values()].map(a=>a.name),pointers:getComputedStyle(document.querySelector('.office-bubble')).pointerEvents};});
assert.equal(first.state,'working');assert.ok(first.next>=20000&&first.next<=30000);assert.equal(first.pointers,'none');assert.ok(first.names.includes('Thánh Code Thâu Đêm'));
const cafe=await page.evaluate(()=>{const o=window.__office;const seats=o.spots.filter(s=>s.kind==='cafe');if(seats.length<2)throw Error('Cafe seats missing');for(const [index,id] of ['pm','reviewer'].entries()){const v=o.agents.get(id),seat=seats[index];o.leaveSpot(v);seat.occupant=id;v.spot=seat;v.where='leisure';v.stay=120;v.person.place(seat.x,seat.seatH,seat.z,seat.facing);o.syncAgent(v);}o.speech.director.nextChat=0;o.speech.director.chat=null;for(const id of ['pm','reviewer']){const voice=o.speech.director.voices.get(id);voice.next=0;voice.until=0;}o.speech.update(o,performance.now());return {pair:o.speech.director.chat?.pair,script:o.speech.director.lastScript};});
assert.ok(cafe.pair?.includes('pm')&&cafe.pair?.includes('reviewer'));
await page.evaluate(()=>window.__office.flyTo('pm'));
await page.waitForTimeout(4200);
assert.equal(await page.evaluate(()=>window.__office.speech.director.chat===null),true);
assert.equal(await page.evaluate(()=>['pm','reviewer'].every(id=>!document.querySelector('[data-agent-id="'+id+'"]').classList.contains('quiet'))),true);
await page.screenshot({path:process.env.OFFICE_FUN_SCREENSHOT || 'viewer-dist/office-fun-smoke.png'});
await page.evaluate(()=>{const o=window.__office;o.setStatus('pm','working');o.speech.update(o,performance.now());});
assert.equal(await page.evaluate(()=>window.__office.speech.director.chat),null);
assert.equal(await page.evaluate(()=>window.__office.speech.director.voices.get('pm').state),'working');
assert.deepEqual(errors,[]);console.log(JSON.stringify({verdict:'PASS',webgl:true,bubbles:3,cafePair:cafe.pair,consoleErrors:errors}));
} finally {await browser.close();}
