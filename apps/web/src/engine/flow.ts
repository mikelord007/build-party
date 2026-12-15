/**
 * Flowing water look for waterfalls (procgen `waterfall` recipe and the floating island's falls):
 * materials named `waterFlow` get bright streaks that run DOWN the sheet, `foam` a faster churn.
 * Procgen meshes have no UVs, so the pattern is computed from the world position in the fragment
 * shader (forward pass only; shadow / pick / depth passes are untouched). One global uniform,
 * `bp_time`, drives every flowing material: call {@link setFlowTime} once per frame.
 */
import { pc } from "./pc";

export type FlowKind = "flow" | "foam";

const DECL = /* glsl */ `
uniform float bp_time;
`;

const FLOW_END = /* glsl */ `
#if !defined(PICK_PASS) && !defined(PREPASS_PASS) && !defined(SHADOW_PASS)
	{
		float bpWob = sin(vPositionW.x * 1.7 + vPositionW.z * 1.3) * 0.35 + sin(vPositionW.x * 0.45 - vPositionW.z * 0.6) * 0.6;
		float bpA = fract(vPositionW.y * 0.32 + bp_time * 1.5 + bpWob);
		float bpB = fract(vPositionW.y * 0.71 + bp_time * 2.3 + bpWob * 1.7 + 0.37);
		float bpStreak = smoothstep(0.0, 0.06, bpA) * smoothstep(0.32, 0.1, bpA);
		float bpFine = smoothstep(0.0, 0.04, bpB) * smoothstep(0.16, 0.05, bpB);
		gl_FragColor.rgb = gl_FragColor.rgb * (0.84 + 0.22 * bpStreak) + vec3(0.16) * bpStreak + vec3(0.08) * bpFine;
	}
#endif
`;

const FOAM_END = /* glsl */ `
#if !defined(PICK_PASS) && !defined(PREPASS_PASS) && !defined(SHADOW_PASS)
	{
		float bpN = sin(vPositionW.x * 2.3 + bp_time * 3.1) * sin(vPositionW.z * 2.1 - bp_time * 2.7) + sin((vPositionW.x + vPositionW.z) * 0.9 + bp_time * 1.9) * 0.5;
		gl_FragColor.rgb *= 0.9 + 0.14 * bpN;
	}
#endif
`;

/** Make a material flow (idempotent). */
export function enableFlow(m: pc.StandardMaterial, kind: FlowKind): void {
  const holder = m as unknown as { __bpFlow?: FlowKind };
  if (holder.__bpFlow === kind) return;
  const chunks = m.getShaderChunks(pc.SHADERLANGUAGE_GLSL);
  chunks.set("litUserDeclarationPS", DECL);
  chunks.set("litUserMainEndPS", kind === "flow" ? FLOW_END : FOAM_END);
  m.shaderChunksVersion = "2.24";
  holder.__bpFlow = kind;
  m.update();
}

/** Flow kind of a procgen material / part name, if it is one. */
export function flowKindOf(materialName: string | undefined | null): FlowKind | null {
  if (materialName === "waterFlow") return "flow";
  if (materialName === "foam") return "foam";
  return null;
}

export function setFlowTime(device: pc.GraphicsDevice, seconds: number): void {
  device.scope.resolve("bp_time").setValue(seconds % 1000);
}
