import http from 'node:http';
import { createApp } from './app.js';

const port = Number(process.env.PORT || 3000);
http.createServer(createApp()).listen(port, () => {
  process.stdout.write(`task tracker listening on http://localhost:${port}\n`);
});
