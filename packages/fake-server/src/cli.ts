#!/usr/bin/env node
// Starts on a free port unless --port or PORT is supplied; prints the selected URL.
import { startFakeServer } from "./server.ts";

const i = process.argv.indexOf("--port");
const port = Number(i >= 0 ? process.argv[i + 1] : (process.env.PORT ?? "0"));
const host = process.env.HOST ?? "127.0.0.1";
const fake = await startFakeServer({ port, host });
console.log(`fake server listening on ${fake.url}`);
const stop = () => void fake.close().then(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
