import { useCallback, useEffect, useRef, useState } from 'react';
import { safeParseExtensionToWebview } from '../../../shared/messages';
import type {
  VariableCatalogEntryWire,
  VariableFlowTraceWire,
} from '../../../shared/variableFlow';
import { acceptFlowResponse } from '../functionFlowState';
import { postToExtension } from './useExtensionMessages';

/**
 * Webview side of the "Variables" tab: asks the host for the variable list
 * (once per view; Refresh asks again) and for one variable's flow. Traces are
 * cached per key for the life of the view; only the newest request is shown.
 */
export function useVariableFlow(): {
  catalog: VariableCatalogEntryWire[] | undefined;
  catalogLoading: boolean;
  catalogError: string | undefined;
  refreshCatalog: () => void;
  trace: VariableFlowTraceWire | null;
  loading: boolean;
  request: (key: string) => void;
} {
  const [catalog, setCatalog] = useState<VariableCatalogEntryWire[] | undefined>();
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | undefined>();
  const [trace, setTrace] = useState<VariableFlowTraceWire | null>(null);
  const [loading, setLoading] = useState(false);
  const latest = useRef<number | undefined>(undefined);
  const nextId = useRef(0);
  const cache = useRef(new Map<string, VariableFlowTraceWire>());

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const parsed = safeParseExtensionToWebview(event.data);
      if (!parsed.success) {
        return;
      }
      if (parsed.data.type === 'variableCatalog:data') {
        const { variables, error } = parsed.data.payload;
        setCatalog(error ? undefined : variables);
        setCatalogError(error);
        setCatalogLoading(false);
        cache.current.clear();
        return;
      }
      if (parsed.data.type !== 'variableFlow:data') {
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

  const refreshCatalog = useCallback(() => {
    setCatalogLoading(true);
    setCatalogError(undefined);
    postToExtension({ type: 'variableCatalog:request' });
  }, []);

  // First open of the tab: load the list.
  useEffect(() => {
    refreshCatalog();
  }, [refreshCatalog]);

  const request = useCallback((key: string) => {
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
    postToExtension({ type: 'variableFlow:request', payload: { requestId: nextId.current, key } });
  }, []);

  return { catalog, catalogLoading, catalogError, refreshCatalog, trace, loading, request };
}
