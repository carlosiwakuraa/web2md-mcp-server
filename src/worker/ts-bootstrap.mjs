// Dev/tests only: the .ts worker. `--import tsx` in the Worker's `execArgv` does not take effect inside the thread
// (the .ts entry fails to resolve `./x.js`), so tsx is registered here and the real worker is imported afterwards.
import { workerData } from "node:worker_threads";
import { register } from "tsx/esm/api";

register();
await import(workerData.tsEntry);
