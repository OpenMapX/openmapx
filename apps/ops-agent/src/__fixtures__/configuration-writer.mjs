import { once } from "node:events";
import { join } from "node:path";
import { services as coreServices } from "@openmapx/core/server";
import { renderComposeForRepo } from "../../../../packages/cli/src/commands/compose";

const [root, mode, letter, expected, hold] = process.argv.slice(2);
const infraDir = join(root, "infra/docker");
const service = {
  manifest: {
    id: "alpha",
    name: "Alpha",
    version: "1.0.0",
    quality: "built-in",
    container: { image: "example/alpha", tag: "1" },
    configSchema: { properties: { LABEL: { type: "string" } } },
  },
  directory: join(root, "services/alpha"),
  isBuiltIn: true,
  enabled: true,
};
process.send?.({ event: "started" });
try {
  let result;
  if (mode === "cli") {
    result = await renderComposeForRepo({
      rootDir: root,
      domain: "cli.example.test",
      services: ["alpha"],
    });
  } else if (mode === "initialize") {
    result = await coreServices.initializeConfigurationGenerations(infraDir);
  } else {
    const barrier = async () => {
      const released = once(process, "message");
      process.send?.({ event: "held" });
      await released;
    };
    const expectedCurrentRevisionId=expected ? (expected==="null"?null:expected) : coreServices.currentConfigurationGeneration(infraDir);
    if(hold==="captured")await barrier();
    try {
      result=await coreServices.commitConfigurationGeneration({
        infraDir,services:[service],revisionId:`cfg1_${letter.repeat(43)}`,
        expectedCurrentRevisionId, input:{domain:`${letter}.example.test`,selectedRoots:["alpha"],serviceConfigs:[{serviceId:"alpha",values:{LABEL:letter}}],serviceSecrets:[]},
        ...(hold==="before"?{beforeCommit:barrier}:hold==="after"?{afterCommit:barrier}:hold==="renamed"?{afterGenerationRename:barrier}:{})
      });
    result={outcome:"committed",revisionId:result.revisionId};
    }catch(error){
      if (!error.result) throw error;
      result=error.result;
    }
  }
  process.send?.({ event: "done", result });
} catch (error) {
  process.send?.({ event: "error", message: error instanceof Error ? error.message : "unknown" });
} finally {
  process.disconnect?.();
}
