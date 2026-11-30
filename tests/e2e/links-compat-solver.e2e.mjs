import { boot, tick, calls } from './harness.mjs';
let pass=0, fail=0; const ok=(c,m)=>{ if(c){pass++;console.log('  ok  ',m);} else {fail++;console.log('  FAIL',m);} };
const click=(w,el)=>el.dispatchEvent(new w.MouseEvent('click',{bubbles:true}));
const enc=(o)=>'s='+Buffer.from(JSON.stringify(o)).toString('base64').replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const base={v:1,i:'custom',t:'real:harman_ie_2019',tl:0,bs:0,nf:500,pa:-3,ap:0,eq:1,b:[[1,'PK',1000,-2,1.5,'x']]};
const toast=(d)=>d.getElementById('toastBanner')?.textContent||'';

console.log('A) valid share link: IEM + custom target both re-fetched, sender tilt/bass re-applied');
let r = await boot(enc({...base, sq:['squig','Moondrop Variations','Moondrop Variations'], t:'iem:custom', ta:['sq','hangout-5128','Truthear Hexa','Truthear Hexa'], tl:0.5, bs:2}));
await tick(400);
ok(r.errors.length===0,'no runtime errors');
ok(r.d.getElementById('activeIemTitleBadge').textContent.includes('Moondrop Variations'),'IEM restored from squig tuple');
ok(r.d.getElementById('targetSelect').value==='iem:custom','custom target restored');
ok(r.d.querySelector('#targetSelect option[value="iem:custom"]')?.textContent.includes('Truthear Hexa'),'target is the right model');
ok(r.d.getElementById('tiltSlider').value==='0.5' && r.d.getElementById('bassShelfSlider').value==='2','tilt/bass re-applied after target load');
ok(calls.some(u=>u.includes('Truthear%20Hexa%20L.txt')) && calls.some(u=>u.includes('Moondrop%20Variations%20L.txt')),'both measurements fetched');

console.log('B) tampered target key is ignored');
r = await boot(enc({...base, t:'<img src=x onerror=alert(1)>'})); await tick(100);
ok(r.errors.length===0 && r.d.getElementById('targetSelect').value==='real:harman_ie_2019','unknown key -> default kept');
r = await boot(enc({...base, t:'iem:nonexistent'})); await tick(100);
ok(r.d.getElementById('targetSelect').value==='real:harman_ie_2019','bogus iem: key rejected');

console.log('C) link cannot point the app at arbitrary hosts or paths');
r = await boot(enc({...base, sq:['https://evil.example','x','x']})); await tick(150);
ok(!calls.some(u=>u.includes('evil')),'unknown site id -> no request');
r = await boot(enc({...base, sq:['squig','../../etc/passwd','x']})); await tick(150);
ok(!calls.some(u=>u.includes('passwd')),'path traversal in squig file -> no request');
r = await boot(enc({...base, t:'iem:custom', ta:['ae','X','../../evil','src','rig']})); await tick(300);
ok(!calls.some(u=>u.includes('evil')),'path traversal in AutoEq path -> no request');

console.log('D) custom target without a source degrades gracefully');
globalThis.__toasts=[]; 
r = await boot(enc({...base, t:'iem:custom'}), (w)=>{ const mo=()=>{}; w.__log=[]; const orig=Object.getOwnPropertyDescriptor(w.Node.prototype,'textContent'); Object.defineProperty(w.Element.prototype,'textContent',{configurable:true,get(){return orig.get.call(this)},set(v){ if(this.id==='toastBanner') w.__log.push(String(v)); orig.set.call(this,v);} }); }); await tick(150);
ok(r.d.getElementById('targetSelect').value==='real:harman_ie_2019','falls back to default target');
ok(r.w.__log.some(t=>/cannot be restored/.test(t)),`user was told (toast history: ${r.w.__log.length} messages)`);

console.log('E) old saved sessions still work (backward compatibility)');
const snap=(o)=>w=>w.localStorage.setItem('sonadsp_session_v1',JSON.stringify({v:1,ts:Date.now(),bands:[{id:'b1',enabled:true,filterType:'peaking',frequency:1000,gain:-2,Q:1,rationale:''}],...o}));
r = await boot('', snap({targetCurveKey:'jm1',targetTiltDbPerOct:-0.8,targetBassShelfDb:4.5})); await tick(100);
ok(r.errors.length===0 && r.d.getElementById('targetSelect').value==='jm1' && r.d.getElementById('tiltSlider').value==='-0.8','legacy jm1 session keeps its target and sliders');
r = await boot('', snap({targetCurveKey:'evil-key'})); await tick(100);
ok(r.errors.length===0 && r.d.getElementById('targetSelect').value==='real:harman_ie_2019','invalid stored key -> default');
r = await boot('', snap({targetCurveKey:'iem:custom'})); await tick(100);
ok(r.errors.length===0 && r.d.getElementById('targetSelect').value==='real:harman_ie_2019','iem:custom stored without a curve -> default (previously a silent flat target)');

console.log('F) AutoEQ button on a squig measurement runs the solver');
r = await boot(); const {w,d}=r;
click(w,d.getElementById('btnToggleAutoEqPopover')); click(w,d.getElementById('tabSquig')); await tick(150);
const inp=d.getElementById('squigSearchInput'); inp.value='variations'; inp.dispatchEvent(new w.Event('input',{bubbles:true})); await tick(200);
const decode=()=>JSON.parse(Buffer.from(w.location.hash.slice(3).replace(/-/g,'+').replace(/_/g,'/'),'base64').toString());
click(w,d.getElementById('btnCopyShareLinkBar')); await tick(80); const before=decode().b.length;
click(w,d.querySelector('#squigResultsBox button[data-mode="solve"]')); await tick(600);
click(w,d.getElementById('btnCopyShareLinkBar')); await tick(80); const after=decode();
ok(r.errors.length===0,'no runtime errors');
ok(after.b.length>=3 && after.b.length<=10, `solver produced ${after.b.length} bands (was ${before})`);
ok(after.b.every(b=>Math.abs(b[3])<=15 && b[4]>=0.1 && b[4]<=18),'all bands within gain/Q limits');
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail?1:0);
