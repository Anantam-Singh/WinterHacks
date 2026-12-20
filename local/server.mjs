// Local dev server. It turns each HTTP request into the same API Gateway
// (HTTP API, payload v2) event that Lambda receives, and calls the real
// handler, so what you test here is what runs on AWS.
//
//   npm run dev                      -> in-memory data, kept in .data/local-db.json
//   TABLE_NAME=... npm run dev       -> talk to a real DynamoDB table
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

process.env.LOCAL_DB_FILE ??= fileURLToPath(new URL('../.data/local-db.json', import.meta.url));
const { handler } = await import('../app/handler.mjs');

const PORT = Number(process.env.PORT) || 3000;

createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let url;
  try {
    url = new URL(`http://localhost${req.url}`);
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end('Bad request');
    return;
  }

  const event = {
    version: '2.0',
    rawPath: url.pathname,
    rawQueryString: url.search.slice(1),
    queryStringParameters: Object.fromEntries(url.searchParams),
    headers: req.headers,
    requestContext: { http: { method: req.method, path: url.pathname } },
    body: chunks.length ? Buffer.concat(chunks).toString('base64') : undefined,
    isBase64Encoded: chunks.length > 0,
  };

  try {
    const out = await handler(event);
    res.writeHead(out.statusCode, out.headers);
    res.end(out.isBase64Encoded ? Buffer.from(out.body, 'base64') : out.body);
  } catch (err) {
    console.error(err);
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('Local server error');
  }
}).listen(PORT, () => {
  const mode = process.env.TABLE_NAME ? `DynamoDB table ${process.env.TABLE_NAME}` : 'in-memory store';
  console.log(`Secret Santa, Sorted running at http://localhost:${PORT} (${mode})`);
});
