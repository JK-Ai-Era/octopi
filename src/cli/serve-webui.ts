/**
 * Static file server for prebuilt WebUI dist (product path — no Vite).
 *
 * Spawn: node dist/cli/serve-webui.js <distDir> [--host <host>] [--port <port>] [--gateway-port <port>]
 */
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, normalize, extname, resolve, sep } from 'node:path';
import { gatewayConfigScript, liveWebSettings, webConfigScript } from './helpers.js';
import { isValidGitStatusPollSeconds } from '../config-schema/webui.js';
import { getSuiteVersion } from './version.js';

const distArg = process.argv[2];
if (!distArg) {
  console.error(
    'usage: serve-webui <distDir> [--host host] [--port port] [--gateway-port port] [--git-status-poll-seconds n]',
  );
  process.exit(1);
}

const distDir = resolve(distArg);
let host = '127.0.0.1';
let port = 8180;
let gatewayPort: number | undefined;
let gatewayBaseUrl: string | undefined;
let consoleApiKey: string | undefined = process.env.OCTOPI_CONSOLE_API_KEY || undefined; // M-7：env 传递（argv 泄漏）
let deploymentMode: string | undefined;
let language: string | undefined;
let gitStatusPollSeconds: number | undefined;
let configPath: string | undefined;
for (let i = 3; i < process.argv.length; i++) {
  if (process.argv[i] === '--host' && process.argv[i + 1]) host = process.argv[++i];
  if (process.argv[i] === '--port' && process.argv[i + 1]) port = Number(process.argv[++i]);
  if (process.argv[i] === '--gateway-port' && process.argv[i + 1]) {
    const gp = Number(process.argv[++i]);
    if (Number.isInteger(gp) && gp >= 1 && gp <= 65535) gatewayPort = gp;
  }
  if (process.argv[i] === '--git-status-poll-seconds' && process.argv[i + 1]) {
    const n = Number(process.argv[++i]);
    if (isValidGitStatusPollSeconds(n)) gitStatusPollSeconds = n;
  }
  if (process.argv[i] === '--gateway-base-url' && process.argv[i + 1]) {
    gatewayBaseUrl = process.argv[++i];
  }
  if (process.argv[i] === '--deployment-mode' && process.argv[i + 1]) {
    deploymentMode = process.argv[++i];
  }
  if (process.argv[i] === '--language' && process.argv[i + 1]) {
    language = process.argv[++i];
  }
  if (process.argv[i] === '--config-path' && process.argv[i + 1]) {
    configPath = process.argv[++i];
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

function safeJoin(root: string, urlPath: string): string | null {
  const decoded = decodeURIComponent(urlPath.split('?')[0]);
  const rel = normalize(decoded).replace(/^([/\\])+/, '');
  const full = join(root, rel);
  if (!full.startsWith(root + sep) && full !== root) return null;
  return full;
}

const server = createServer(async (req, res) => {
  try {
    const reqPath = (req.url || '/').split('?')[0];
    // 运行时配置优先于静态文件：每次启动按 octopi.json 重新应答，no-store 防缓存
    if (req.method === 'GET' && reqPath === '/octopi-config.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(
        // M-8：按请求来源注入 apiKey（配置 host=localhost 不等于请求来自本机；远程可访问本机端口）
        gatewayConfigScript({
          port: gatewayPort,
          baseUrl: gatewayBaseUrl,
          consoleApiKey: ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')
            ? consoleApiKey
            : undefined,
        }) +
          (() => {
            // deploymentMode / language 每请求从配置文件重读（向导写盘后免重启生效；
            // 启动期 argv 是首启快照——首启时配置里还没有 deploymentMode）
            const live = liveWebSettings({ deploymentMode, language }, configPath);
            return webConfigScript(
              {
                ...(gitStatusPollSeconds !== undefined ? { gitStatusPollSeconds } : {}),
                ...(live.deploymentMode !== undefined ? { deploymentMode: live.deploymentMode } : {}),
                ...(live.language !== undefined ? { language: live.language } : {}),
              },
              getSuiteVersion(),
            );
          })(),
      );
      return;
    }
    let file = safeJoin(distDir, req.url || '/');
    if (!file) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    let st = await stat(file).catch(() => null);
    if (st?.isDirectory()) {
      file = join(file, 'index.html');
      st = await stat(file).catch(() => null);
    }
    // SPA fallback
    if (!st?.isFile()) {
      file = join(distDir, 'index.html');
      st = await stat(file).catch(() => null);
    }
    if (!st?.isFile()) {
      res.writeHead(404).end('Not Found');
      return;
    }
    const body = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(body);
  } catch {
    res.writeHead(500).end('Internal Server Error');
  }
});

server.listen(port, host, () => {
  console.log(`[serve-webui] ${distDir} → http://${host}:${port}`);
});
