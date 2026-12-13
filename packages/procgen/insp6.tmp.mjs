import * as P from "./dist/index.js";
const s = P.buildPrefab("spawn-pad"); const m = s.meshes.root; let xs=[],zs=[];
for (let i=0;i<m.positions.length;i+=3) if (m.positions[i+1]>2) { xs.push(m.positions[i]); zs.push(m.positions[i+2]); }
console.log(Math.min(...xs),Math.max(...xs),Math.min(...zs),Math.max(...zs), JSON.stringify(s.entities[0].anchors));
