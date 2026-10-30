// Minimal smart-HTTP git server (wraps `git http-backend` as CGI) so installation tests can
// exercise real git-based marketplace distribution, including shallow clones and tag pinning.
import http from 'node:http';
import { spawn } from 'node:child_process';

export function startGitServer(projectRoot, port = 0) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const child = spawn('git', ['http-backend'], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: projectRoot,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: decodeURIComponent(url.pathname),
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers['content-type'] || '',
        CONTENT_LENGTH: req.headers['content-length'] || '',
        HTTP_CONTENT_ENCODING: req.headers['content-encoding'] || '',
        HTTP_GIT_PROTOCOL: req.headers['git-protocol'] || '',
        REMOTE_ADDR: '127.0.0.1',
      },
    });
    req.pipe(child.stdin);
    let headerDone = false;
    let buffer = Buffer.alloc(0);
    child.stdout.on('data', (chunk) => {
      if (headerDone) {
        res.write(chunk);
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      const sep = buffer.indexOf('\r\n\r\n');
      if (sep === -1) return;
      const headers = buffer.slice(0, sep).toString('utf8').split('\r\n');
      let status = 200;
      for (const line of headers) {
        const idx = line.indexOf(':');
        const key = line.slice(0, idx).trim();
        const value = line.slice(idx + 1).trim();
        if (key.toLowerCase() === 'status') status = Number(value.split(' ')[0]);
        else res.setHeader(key, value);
      }
      res.statusCode = status;
      headerDone = true;
      res.write(buffer.slice(sep + 4));
    });
    child.on('close', () => res.end());
    child.on('error', () => {
      res.statusCode = 500;
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve({ server, port: server.address().port, close: () => new Promise((r) => server.close(r)) }));
  });
}

// CLI usage: node git-http-server.mjs <projectRoot> <port>
if (process.argv[1] && process.argv[1].endsWith('git-http-server.mjs')) {
  const [root, port] = process.argv.slice(2);
  startGitServer(root, Number(port || 8766)).then(({ port: p }) => process.stdout.write(`git smart-http on ${p}\n`));
}
