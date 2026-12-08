import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
await import(require.resolve("tsx/esm"));
const probe = await import("./co-agent-runner-probe.ts");
process.exitCode = await probe.main();
