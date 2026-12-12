import path from 'node:path';
import { pathToFileURL } from 'node:url';

// A separate global installation can update bridge-current-install.json.
// Keep this relay on the same release as our desktop and Sidecar adapters.
const root = process.argv[2];
const { runSupervisor } = await import(pathToFileURL(path.join(root, 'src/mcp-supervisor.mjs')));
await runSupervisor('native-relay-companion.mjs', { root, followInstall: false });
