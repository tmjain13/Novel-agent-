import { proxyToStagingWorker, SameOriginProxyEnv } from '../../worker/sameOriginProxy.ts';

interface PagesFunctionContext {
  request: Request;
  env: SameOriginProxyEnv;
}

export async function onRequest(context: PagesFunctionContext): Promise<Response> {
  return proxyToStagingWorker(context.request, context.env);
}
