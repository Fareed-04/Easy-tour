// Engine check on synthetic rooms (needs Python with OpenCV for the fixture):
//   python web/tests/make_fixture.py <dir>
//   ET_FIXTURE=<dir> node web/tests/engine-check.mjs
// Writes ring_out.ppm and guided_out.ppm into <dir> to look at.
import fs from "node:fs"; import path from "node:path"; import { createRequire } from "node:module";
import { align } from "../src/engine/align.js"; import { stitch } from "../src/engine/stitch.js";
import { mul, T, rotAngle, fitRotation, column, expRot, D2R } from "../src/engine/math.js";
const DIR = process.env.ET_FIXTURE, require = createRequire(import.meta.url);
const cv = require("@techstark/opencv-js"); await new Promise((r) => cv.Mat ? r() : (cv.onRuntimeInitialized = r));
function load(set){ return JSON.parse(fs.readFileSync(path.join(DIR,"fixture.json"),"utf8"))[set].map((m)=>{const data=new Uint8ClampedArray(fs.readFileSync(path.join(DIR,m.file)));const g=new Uint8Array(m.w*m.h);for(let i=0;i<g.length;i++)g[i]=(data[i*4]*77+data[i*4+1]*150+data[i*4+2]*29)>>8;return {...m,data,gray:g};});}
function errDeg(solved, truth){const A=[],B=[];solved.forEach((R,i)=>{for(let k=0;k<3;k++){A.push(column(R,k));B.push(column(truth[i],k));}});const G=fitRotation(A,B);return Math.max(...solved.map((R,i)=>rotAngle(mul(mul(G,R),T(truth[i])))))/D2R;}
function save(name,r){const hdr=Buffer.from(`P6\n${r.width} ${r.height}\n255\n`);const rgb=Buffer.alloc(r.width*r.height*3);for(let i=0;i<r.width*r.height;i++){rgb[i*3]=r.rgba[i*4];rgb[i*3+1]=r.rgba[i*4+1];rgb[i*3+2]=r.rgba[i*4+2];}fs.writeFileSync(path.join(DIR,name+".ppm"),Buffer.concat([hdr,rgb]));}
for (const set of ["ring","guided"]) {
  const imgs = load(set); const hf = set==="ring"?69.4:56.8; const f = imgs[0].w/2/Math.tan(hf/2*D2R);
  let seed=5; const rnd=()=>((seed=(seed*16807)%2147483647)/2147483647-0.5);
  const priors = set==="guided" ? imgs.map((m)=>mul(expRot([rnd()*5*D2R,rnd()*3*D2R,rnd()*3*D2R]),m.R)) : null;
  const t0=Date.now();
  const r = align(cv, imgs, set==="ring" ? { f0: f*1.25, focalRange:[0.6,1.4] } : { f0: f*0.95, priors });
  console.log(set, "pairs", r.pairs, "groups", r.groups, "f", (r.f/f).toFixed(3), "err", errDeg(r.R, imgs.map(m=>m.R)).toFixed(2), priors?"(sensors "+errDeg(priors, imgs.map(m=>m.R)).toFixed(2)+")":"", Date.now()-t0,"ms", r.notes.join(" "));
  const t1=Date.now(); const s = stitch(imgs.map((m,i)=>({w:m.w,h:m.h,data:m.data,R:r.R[i],f:r.f})),{width:2048});
  console.log(set, "stitch", Date.now()-t1, "ms coverage", s.coverage.toFixed(3)); save(set+"_out", s);
  const e = errDeg(r.R, imgs.map(m=>m.R));
  if (set === "guided" && (e > 0.5 || s.coverage < 0.98)) { console.error("FAIL guided"); process.exit(1); }
  if (set === "ring" && (Math.abs(r.f/f - 1) > 0.03 || e > 3)) { console.error("FAIL ring"); process.exit(1); }
}
console.log("OK"); process.exit(0);
