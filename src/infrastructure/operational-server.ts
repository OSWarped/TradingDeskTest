import { createServer } from 'node:http';
import { z } from 'zod';
import {
  barsQuery,
  endpoints,
  envelope,
  symbol,
  type Endpoint,
} from '../core/contracts/operational-api.js';
import type { BrokerageReader, MarketDataReader } from '../core/contracts/provider-readers.js';

export function createOperationalServer(deps: {
  readonly brokerage?: BrokerageReader;
  readonly marketData?: MarketDataReader;
  readonly version: string;
}) {
  let active = 0;
  let requestWindow = 0;
  let providerRequests = 0;
  const { brokerage, marketData } = deps;
  const server = createServer(
    { maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 10000 },
    (request, response) => {
      const send = (status: number, body: unknown) => {
        if (response.destroyed) return response;
        response.writeHead(status, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        return response.end(JSON.stringify(body));
      };
      const handle = async () => {
        if (
          request.headers['sec-fetch-site'] === 'cross-site' ||
          (request.headers.origin &&
            request.headers.origin !== 'http://' + (request.headers.host ?? '')) ||
          !/^127\.0\.0\.1(?::\d+)?$/.test(request.headers.host ?? '')
        )
          return send(403, { error: 'FORBIDDEN' });
        if (request.method !== 'GET') return send(405, { error: 'METHOD_NOT_ALLOWED' });
        const target = request.url ?? '';
        if (
          !target.startsWith('/api/v1/') ||
          target.length > 4096 ||
          request.headers['transfer-encoding'] ||
          (request.headers['content-length'] ?? '0') !== '0'
        )
          return send(400, { error: 'INVALID_REQUEST' });
        const url = new URL(target, 'http://127.0.0.1');
        const route = url.pathname.slice(8) as Endpoint;
        if (!Object.hasOwn(endpoints, route)) return send(404, { error: 'NOT_FOUND' });
        const entries = [...url.searchParams];
        const query = Object.fromEntries(entries);
        const schema =
          route === 'market/bars'
            ? barsQuery
            : route === 'market/quotes' || route === 'market/trades/latest'
              ? z.strictObject({ symbol })
              : z.strictObject({});
        if (
          new Set(entries.map(([key]) => key)).size !== entries.length ||
          !schema.safeParse(query).success
        )
          return send(400, { error: 'INVALID_QUERY' });
        if ((route.startsWith('brokerage/') || route === 'market/clock') && !brokerage)
          return send(503, { error: 'UNAVAILABLE' });
        if (route.startsWith('market/') && route !== 'market/clock' && !marketData)
          return send(503, { error: 'UNAVAILABLE' });
        if (active >= 8) return send(429, { error: 'BUSY' });
        if (route.startsWith('brokerage/') || route.startsWith('market/')) {
          const minute = Math.floor(performance.now() / 60000);
          if (minute !== requestWindow) {
            requestWindow = minute;
            providerRequests = 0;
          }
          if (providerRequests >= 30) return send(429, { error: 'RATE_LIMITED' });
          providerRequests++;
        }
        active++;
        const controller = new AbortController();
        response.once('close', () => {
          controller.abort();
        });
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
        try {
          let data: unknown;
          switch (route) {
            case 'health':
              data = { status: 'OK' };
              break;
            case 'capabilities':
              data = {
                brokerage: !!brokerage,
                marketData: !!marketData,
                monitoring: { state: 'UNAVAILABLE', reason: 'M02_APPROVAL_PENDING' },
              };
              break;
            case 'system/status':
              data = {
                version: deps.version,
                node: process.version,
                platform: process.platform,
                uptimeSeconds: process.uptime(),
                residentBytes: process.memoryUsage.rss(),
                execution: 'PAPER',
              };
              break;
            case 'brokerage/account':
              data = await brokerage?.getAccount(signal);
              break;
            case 'brokerage/positions':
              data = await brokerage?.getPositions(signal);
              break;
            case 'market/clock':
              data = await brokerage?.getMarketClock(signal);
              break;
            case 'market/quotes':
              data = await marketData?.getLatestQuote(symbol.parse(query.symbol), signal);
              break;
            case 'market/trades/latest':
              data = await marketData?.getLatestTrade(symbol.parse(query.symbol), signal);
              break;
            case 'market/bars': {
              const { pageToken, ...input } = barsQuery.parse(query);
              data = await marketData?.getHistoricalBars(
                { ...input, ...(pageToken ? { pageToken } : {}) },
                signal,
              );
              break;
            }
          }
          const result = envelope(endpoints[route]).safeParse({
            mode: 'OPERATIONAL_READ_ONLY',
            refreshedAt: new Date().toISOString(),
            data,
          });
          if (!result.success) return send(502, { error: 'INVALID_UPSTREAM_RESPONSE' });
          send(200, result.data);
        } finally {
          active--;
        }
      };
      void handle().catch(() => {
        send(502, { error: 'UPSTREAM_FAILURE' });
      });
    },
  );
  server.maxConnections = 32;
  server.maxRequestsPerSocket = 50;
  return server;
}
