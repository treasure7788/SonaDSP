// End-to-end harness: boots index.html + the bundled app in jsdom with a mocked squig.link and offline AutoEq.
import { JSDOM, VirtualConsole } from 'jsdom';
import { build } from 'esbuild';
import fs from 'fs';
const html = fs.readFileSync(new URL('../../index.html', import.meta.url),'utf8')
  .replace(/<script[\s\S]*?<\/script>/gi,'');   // drop CDN + module tags; we eval the bundle ourselves
// Bundle js/app.js (+ its imports) in memory, exactly as a browser would resolve them.
const bundle = (await build({ entryPoints: [process.env.SONA_APP || new URL('../../js/app.js', import.meta.url).pathname], bundle: true, format: 'iife', write: false, logLevel: 'error' })).outputFiles[0].text;

// ---- mock squig.link ----
const rew = (fn)=> '* REW\n' + Array.from({length:240},(_,i)=>{const f=20*Math.pow(1000,i/239);return `${f.toFixed(2)}\t${fn(f).toFixed(2)}`}).join('\n');
const L = rew(f=>70+6*Math.exp(-Math.pow(Math.log10(f/3000)/0.2,2))), R = rew(f=>70.6+6*Math.exp(-Math.pow(Math.log10(f/3100)/0.2,2)));
const BOOKS = {
  'https://squig.link/data/phone_book.json': [{name:'Moondrop',phones:['Blessing 3','Variations']}],
  'https://graph.hangout.audio/iem/5128/data/phone_book.json': [{name:'Truthear',phones:['Hexa']}],
};
const FILES = {
  'https://squig.link/data/Moondrop%20Variations%20L.txt': L, 'https://squig.link/data/Moondrop%20Variations%20R.txt': R,
  'https://graph.hangout.audio/iem/5128/data/Truthear%20Hexa%20L.txt': L, 'https://graph.hangout.audio/iem/5128/data/Truthear%20Hexa%20R.txt': R,
};
export const calls = [];
function mockFetch(url){
  calls.push(url);
  if (url in BOOKS) return Promise.resolve({ok:true,status:200,text:async()=>JSON.stringify(BOOKS[url])});
  if (url in FILES) return Promise.resolve({ok:true,status:200,text:async()=>FILES[url]});
  if (url.includes('squig.link')||url.includes('hangout.audio')) return Promise.resolve({ok:false,status:404,text:async()=>''});
  return Promise.reject(new TypeError('Failed to fetch'));   // AutoEq index etc: offline
}

export async function boot(hash='', seed=null, opts={}) {
  const dom = new JSDOM(html, { url: 'https://example.test/'+(hash?('#'+hash):''), runScripts:'outside-only', pretendToBeVisual:true, virtualConsole: new VirtualConsole() });
  const w = dom.window;
  const noop = ()=>{};
  w.__draws = 0;   // counts full canvas redraws (each one strokes the plot frame once)
  const ctx = new Proxy({}, { get:(t,k)=> k==='strokeRect'?()=>{ w.__draws++; }: k==='measureText'?()=>({width:10}): (k==='createLinearGradient'||k==='createRadialGradient')?()=>({addColorStop:noop}): k==='canvas'?{}: (k in t?t[k]:noop), set:(t,k,v)=>{t[k]=v;return true;} });
  w.HTMLCanvasElement.prototype.getContext = ()=>ctx;
  w.HTMLCanvasElement.prototype.getBoundingClientRect = () => ({ left:0, top:0, right:900, bottom:420, x:0, y:0, width:900, height:420 });
  // opts.fetch(url, init) may return a Promise to take over a request (e.g. a fake LLM endpoint); otherwise the squig/AutoEq mock answers.
  w.fetch = (url, init) => (opts.fetch && opts.fetch(url, init)) || mockFetch(url); w.matchMedia = ()=>({matches:false,addEventListener:noop,addListener:noop});
  w.__resizeCallbacks = []; w.ResizeObserver = class{ constructor(cb){ w.__resizeCallbacks.push(cb); } observe(){} disconnect(){} unobserve(){} };
  Object.defineProperty(w.navigator,'clipboard',{value:{ writeText: async()=>{} },configurable:true});
  const errors = []; w.addEventListener('error', e=>errors.push(e.message||String(e.error)));
  calls.length = 0;
  if (seed) seed(w);
  w.eval(bundle);
  await new Promise(r=>setTimeout(r,60));
  return { w, errors, d: w.document };
}
export const tick = (ms=80)=>new Promise(r=>setTimeout(r,ms));
