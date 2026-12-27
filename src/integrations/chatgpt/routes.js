import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { READ_OPERATIONS, ReadError, runReadOperation } from './read.service.js';
import { authenticateRead, publicBaseUrl } from './auth.js';
import logger from '../../utils/logger.js';

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const INSTRUCTIONS = 'Gazelle read-only data. Use these tools to read orders, returns, pending refunds, and inventory. All money is in EGP. Dates are filtered in Africa/Cairo. Follow pagination when hasMore is true. This connection cannot change data.';

export function buildOpenApi(base) {
  const paths = {};
  for (const op of READ_OPERATIONS) {
    paths[op.path] = {
      get: {
        operationId: op.name,
        summary: op.description,
        parameters: Object.entries(op.properties).map(([name, schema]) => ({
          name,
          in: op.path.includes(`{${name}}`) ? 'path' : 'query',
          required: op.required.includes(name),
          description: schema.description,
          schema,
        })),
        responses: {
          200: { description: 'Requested Gazelle data', content: { 'application/json': { schema: { type: 'object' } } } },
          400: { description: 'Invalid parameters' },
          401: { description: 'Authentication required' },
          404: { description: 'Not found' },
          429: { description: 'Too many requests' },
        },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: { title: 'Gazelle Read-only API', version: '1.0.0', description: INSTRUCTIONS },
    servers: [{ url: `${base}/api/v1/read` }],
    security: [{ bearerAuth: [] }],
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    paths,
  };
}

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

export function createChatGptRouter() {
  const router = Router();

  // Public documentation only; contains no business data or credentials.
  router.get('/api/v1/read/openapi.json', (req, res) => {
    res.json(buildOpenApi(publicBaseUrl(req)));
  });

  const limiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 120,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many requests. Try again in a minute.' },
  });

  router.use(['/api/v1/read', '/mcp'], limiter, authenticateRead);

  for (const op of READ_OPERATIONS) {
    const path = `/api/v1/read${op.path.replace(/\{(\w+)\}/g, ':$1')}`;
    router.get(path, async (req, res, next) => {
      try {
        const input = { ...req.query, ...req.params };
        res.json(await runReadOperation(op.name, input));
      } catch (err) {
        if (err instanceof ReadError) return res.status(err.statusCode).json({ error: err.message });
        logger.error({ err }, 'Read-only API request failed');
        return res.status(500).json({ error: 'Could not read Gazelle data' });
      }
    });
  }

  router.all(['/api/v1/read', '/api/v1/read/*'], (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.set('Allow', 'GET, HEAD');
      return res.status(405).json({ error: 'This API is read-only' });
    }
    return res.status(404).json({ error: 'Read-only endpoint not found' });
  });

  router.post('/mcp', async (req, res) => {
    const origin = req.get('Origin');
    if (origin && origin !== 'https://chatgpt.com' && origin !== publicBaseUrl(req)) {
      return res.status(403).json(rpcError(null, -32000, 'Origin not allowed'));
    }
    const version = req.get('MCP-Protocol-Version');
    if (version && !PROTOCOLS.includes(version)) {
      return res.status(400).json(rpcError(null, -32600, 'Unsupported MCP protocol version'));
    }
    const msg = req.body;
    if (!msg || Array.isArray(msg) || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      return res.status(400).json(rpcError(null, -32600, 'Invalid JSON-RPC request'));
    }
    if (typeof msg.method !== 'string') {
      if (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error')) return res.status(202).end();
      return res.status(400).json(rpcError(msg.id, -32600, 'Invalid JSON-RPC request'));
    }
    if (!Object.hasOwn(msg, 'id')) return res.status(202).end();

    const reply = (result) => res.json({ jsonrpc: '2.0', id: msg.id, result });
    switch (msg.method) {
      case 'initialize': {
        const requested = msg.params?.protocolVersion;
        return reply({
          protocolVersion: PROTOCOLS.includes(requested) ? requested : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'gazelle-readonly', version: '1.0.0' },
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({
          tools: READ_OPERATIONS.map((op) => ({
            name: op.name,
            description: op.description,
            inputSchema: {
              type: 'object',
              properties: op.properties,
              required: op.required,
              additionalProperties: false,
            },
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              idempotentHint: true,
              openWorldHint: false,
            },
            securitySchemes: [{ type: 'oauth2', scopes: ['gazelle:read'] }],
          })),
        });
      case 'tools/call': {
        const name = msg.params?.name;
        if (!READ_OPERATIONS.some((op) => op.name === name)) {
          return res.json(rpcError(msg.id, -32602, 'Unknown tool'));
        }
        try {
          const result = await runReadOperation(name, msg.params?.arguments ?? {});
          return reply({
            content: [{ type: 'text', text: JSON.stringify(result) }],
            structuredContent: result,
          });
        } catch (err) {
          if (!(err instanceof ReadError)) logger.error({ err }, 'Read-only MCP tool failed');
          return reply({
            isError: true,
            content: [{
              type: 'text',
              text: err instanceof ReadError ? err.message : 'Could not read Gazelle data',
            }],
          });
        }
      }
      default:
        return res.json(rpcError(msg.id, -32601, 'Method not found'));
    }
  });

  router.all('/mcp', (_req, res) => {
    res.set('Allow', 'POST');
    res.status(405).json({ error: 'Use POST for MCP' });
  });

  return router;
}
