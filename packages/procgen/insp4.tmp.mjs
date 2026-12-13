import * as P from "./dist/index.js";
const c = P.buildPrefab("castle", {}, {rootId:"ent_castle"});
for (const e of c.entities.slice(0,4)) console.log(e.id, JSON.stringify(e.material), JSON.stringify(e.assets));
console.log(Object.keys(c.meshes)); const m=c.meshes["tower-fl"]; console.log(m.materials, m.groups.length);
const g=c.entities.find(e=>e.id==="ent_castle-gate"); console.log(JSON.stringify(g).slice(0,900));
const d=c.entities.find(e=>e.id==="ent_castle-drawbridge"); console.log(JSON.stringify(d).slice(0,1200));
const mo=c.entities.find(e=>e.id==="ent_castle-moat"); console.log(JSON.stringify(mo).slice(0,600), c.meshes["moat"]?.materials);
const w = P.buildPrefab("windmill"); console.log(w.animations.map(a=>a.name+":"+a.loop)); 
for (const id of ["dragon","horse","kart","treasure-chest"]) { const a=P.buildPrefab(id); console.log(id, a.animations.map(x=>x.name+":"+x.loop), a.stats.triangles); }
const v = P.build({kind:"village", seed:3, params:{}}); console.log("village anims", v.animations.map(a=>a.name+":"+a.loop+":"+a.tracks.map(t=>t.part).join("/")));
