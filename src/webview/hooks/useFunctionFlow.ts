import { useCallback, useEffect, useRef, useState } from 'react';
import { safeParseExtensionToWebview } from '../../../shared/messages';
import type { StaticFunctionTraceWire } from '../../../shared/routeTrace';
import { acceptFlowResponse } from '../functionFlowState';
import { postToExtension } from './useExtensionMessages';

/**
 * Webview side of "trace by function": asks the host for a function's static
 * call flow and keeps the newest answer. Successful traces are cached per
 * function key for the life of the view, so Back and re-visits are instant.
 */
export function useFunctionFlow(): {
  trace: StaticFunctionTraceWire | null;
  loading: boolean;
  request: (filePath: string, functionName: string) => void;
} {
  const [trace, setTrace] = useState<StaticFunctionTraceWire | null>(null);
  const [loading, setLoading] = useState(false);
  const latest = useRef<number | undefined>(undefined);
  const nextId = useRef(0);
  const cache = useRef(new Map<string, StaticFunctionTraceWire>());

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const parsed = safeParseExtensionToWebview(event.data);
      if (!parsed.success || parsed.data.type !== 'functionFlow:data') {
        return;
      }
      const { requestId, trace: answer } = parsed.data.payload;
      if (!acceptFlowResponse(latest.current, requestId)) {
        return;
      }
      latest.current = undefined;
      if (!answer.error) {
        cache.current.set(answer.key, answer);
      }
      setTrace(answer);
      setLoading(false);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const request = useCallback((filePath: string, functionName: string) => {
    const key = `${filePath.replace(/\\/g, '/')}#${functionName}`;
    const hit = cache.current.get(key);
    if (hit) {
      latest.current = undefined;
      setTrace(hit);
      setLoading(false);
      return;
    }
    nextId.current += 1;
    latest.current = nextId.current;
    setLoading(true);
    postToExtension({
      type: 'functionFlow:request',
      payload: { requestId: nextId.current, filePath, functionName },
    });
  }, []);

  return { trace, loading, request };
}
