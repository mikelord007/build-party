/**
 * Settings switch "Detailed 3D models (<model>)": OFF by default, remembered per player. Shown only
 * when the server offers detailed models (GET agent/usage `detailedModels`); disabled with the
 * server's one-line reason while they can't be used (not set up / paused for today).
 */
import { useEffect } from "react";
import { detailedModelsStore, setWantsDetailedModels, wantsDetailedModels } from "../lib/detailedModels";
import { useStore } from "../lib/store";
import { Switch } from "../ui/primitives";
import type { AgentController } from "./controller";

export function DetailedModelsSetting({ agent, userId }: { agent: AgentController | null; userId: string }) {
  return agent ? <DetailedModelsSwitch agent={agent} userId={userId} /> : null;
}

function DetailedModelsSwitch({ agent, userId }: { agent: AgentController; userId: string }) {
  useEffect(() => {
    void agent.refreshUsage();
  }, [agent]);
  const info = useStore(agent.store, (s) => s.usage?.detailedModels ?? null);
  const wanted = useStore(detailedModelsStore, (s) => wantsDetailedModels(userId, s));
  if (!info) return null;
  const minutes = info.etaSeconds ? Math.max(1, Math.round(info.etaSeconds / 60)) : 3;
  return (
    <>
      <h3 className="subhead">Building</h3>
      <Switch
        label={info.modelName ? `Detailed 3D models (${info.modelName})` : "Detailed 3D models"}
        helper={info.available ? `New objects the library can't make are modelled by ${info.modelName ?? "a 3D model generator"} (about ${minutes} minutes each). Off: quick simple shapes.` : (info.message ?? "Not available right now")}
        checked={info.available && wanted}
        disabled={!info.available}
        onChange={(v) => setWantsDetailedModels(userId, v)}
        testId="detailed-models"
      />
    </>
  );
}
