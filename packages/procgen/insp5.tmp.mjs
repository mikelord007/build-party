import * as P from "./dist/index.js";
const s = P.buildPrefab("spawn-pad"); console.log(s.entities.map(e=>e.id+":"+e.type), JSON.stringify(s.entities[0].bounds));
const ch = P.buildPrefab("treasure-chest"); console.log(ch.entities.map(e=>e.id+":"+e.type+":"+JSON.stringify(e.behaviours.map(b=>b.key))), JSON.stringify(ch.entities[0].anchors));
const k = P.buildPrefab("kart"); console.log(JSON.stringify(k.entities[0]).slice(0,700));
const h = P.buildPrefab("horse"); console.log(JSON.stringify(h.entities[0].collision), JSON.stringify(h.entities[0].anchors));
const g = P.buildToGlb(P.prefabRecipe(P.getPrefabEntry("spawn-pad"))); console.log(g.manifest.glbHash, g.glb.length);
