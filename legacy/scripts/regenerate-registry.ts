import { rewriteCustomRegistry } from "../server/lib/codegen/compile.ts";

async function main() {
  try {
    console.log("Regenerating custom registry...");
    await rewriteCustomRegistry();
    console.log("Custom registry regenerated successfully.");
  } catch (error) {
    console.error("Failed to regenerate custom registry:", error);
    process.exit(1);
  }
}

main();
