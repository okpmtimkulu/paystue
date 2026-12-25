/** API with reload on 8080 and the web app with hot reload on 5173. */
import { spawn } from 'node:child_process';

const run = (cmd: string, args: string[]) => spawn(cmd, args, { stdio: 'inherit', env: { ...process.env, PUBLIC_URL: process.env.PUBLIC_URL ?? 'http://localhost:5173' } });
const all = [run(process.execPath, ['--watch-path=server', 'server/index.ts']), run('npx', ['vite', 'web'])];
for (const c of all) c.on('exit', (code) => { for (const o of all) o.kill(); process.exitCode = code ?? 0; });
