import { PlaceholderMeshProvider, placeholderKind } from "./src/engine/placeholders";
const req = { entityId: "d1-bba4f78dad-b1", entityType: "vegetation", name: "plant (5)", assets: { model: "sha256:b4", recipe: "sha256:05", instancing: { batch: "x" } }, bounds: { min: [14.1759, 4.0451, -72.6133], max: [26.9567, 4.8519, -56.8421] }, material: { baseColour: "#CCCCCC", opacity: 1, metalness: 0, roughness: 0.8 }, tags: ["instanced", "plant"] } as never;
console.log(placeholderKind(req));
const r = await new PlaceholderMeshProvider().resolve(req) as any;
console.log(r.kind, JSON.stringify(r.data.bounds), r.data.parts.map((p: any) => [p.name, p.positions.length / 9]));
