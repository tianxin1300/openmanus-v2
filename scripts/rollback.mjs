import { execSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

export function rollbackWorker(deploymentId = "c4bfe046-b344-425c-9936-5acdbd88d2b3") {
  if (!deploymentId) {
    throw new Error("Deployment ID is required for rollback.");
  }
  const workerName = process.env.CF_WORKER_NAME || "openmanus-v2";
  const message = process.env.ROLLBACK_MESSAGE || "Rollback to previous production version";
  const cmd = `npx wrangler rollback ${deploymentId} --name ${workerName} --message "${message}"`;
  
  console.log(`Executing rollback command: ${cmd}`);
  try {
    const output = execSync(cmd, { stdio: "inherit" });
    return { success: true, deploymentId, output };
  } catch (error) {
    console.error(`Rollback failed: ${error.message}`);
    throw error;
  }
}

async function main() {
  const deploymentId = process.argv[2] || "c4bfe046-b344-425c-9936-5acdbd88d2b3";
  rollbackWorker(deploymentId);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
