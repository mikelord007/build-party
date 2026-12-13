/**
 * Avatar material (art pass): avatars must read at a glance in any light. Vertex-coloured like
 * the rest of the world, plus
 * - a small self-light (emissive = 22% of the vertex colour) so the shade side never goes muddy;
 * - a coloured fresnel rim in the player's colour (`emissivePS` override), strongest at grazing
 *   angles, so silhouettes separate from terrain and buildings.
 * One cached material per rim colour (at most eight player colours).
 */
import { pc, type Resources } from "./pc";
import { hexToRgb } from "./palette";

const RIM_EMISSIVE_PS = /* glsl */ `
uniform vec3 material_emissive;
uniform float material_emissiveIntensity;
uniform vec3 bp_rimColour;
uniform float bp_rimStrength;
void getEmission() {
	dEmission = material_emissive * material_emissiveIntensity;
	#ifdef STD_EMISSIVE_VERTEX
	dEmission *= saturate(vVertexColor.{STD_EMISSIVE_VERTEX_CHANNEL});
	#endif
	#ifdef NORMALS
	vec3 bpView = normalize(view_position - vPositionW);
	float bpRim = pow(1.0 - clamp(dot(normalize(vNormalW), bpView), 0.0, 1.0), 2.6);
	dEmission += bp_rimColour * bpRim * bp_rimStrength;
	#endif
}
`;

const cache = new WeakMap<Resources, Map<string, pc.StandardMaterial>>();

export function avatarMaterial(res: Resources, rimHex: string): pc.StandardMaterial {
  let byRim = cache.get(res);
  if (!byRim) cache.set(res, (byRim = new Map()));
  let m = byRim.get(rimHex);
  if (m) return m;
  m = res.material({ vertexColour: true, colour: "#FFFFFF", variant: `avatar-rim:${rimHex}` });
  m.emissive = new pc.Color(0.22, 0.22, 0.22);
  m.emissiveVertexColor = true;
  m.getShaderChunks(pc.SHADERLANGUAGE_GLSL).set("emissivePS", RIM_EMISSIVE_PS);
  m.shaderChunksVersion = "2.24";
  const [r, g, b] = hexToRgb(rimHex);
  // Linear rim colour (uniforms are not gamma-decoded).
  m.setParameter("bp_rimColour", [Math.pow(r, 2.2), Math.pow(g, 2.2), Math.pow(b, 2.2)]);
  m.setParameter("bp_rimStrength", 0.85);
  m.update();
  byRim.set(rimHex, m);
  return m;
}
