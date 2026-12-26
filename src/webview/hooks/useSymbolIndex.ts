import { useCallback, useEffect, useRef, useState } from 'react';
import { safeParseExtensionToWebview } from '../../../shared/messages';
import type { IndexSearchResult, IndexStatusWire } from '../../../shared/symbolIndex';
import { cleanSummary, shouldQueryIndex } from '../symbolSearch';
import { postToExtension } from './useExtensionMessages';

export interface FocusRequest {
  nodeId: string;
  seq: number;
}

/** Webview side of the symbol index: search results, coverage, Clean, focus requests. */
export function useSymbolIndex(): {
  status: IndexStatusWire | null;
  results: IndexSearchResult[];
  resultsQuery: string;
  search: (query: string) => void;
  reveal: (result: IndexSearchResult) => void;
  clean: () => void;
  cleanMessage: string | null;
  focusRequest: FocusRequest | null;
} {
  const [status, setStatus] = useState<IndexStatusWire | null>(null);
  const [results, setResults] = useState<IndexSearchResult[]>([]);
  const [resultsQuery, setResultsQuery] = useState('');
  const [cleanMessage, setCleanMessage] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState<FocusRequest | null>(null);
  const latestQuery = useRef('');
  const debounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cleanTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const parsed = safeParseExtensionToWebview(event.data);
      if (!parsed.success) {
        return;
      }
      const msg = parsed.data;
      switch (msg.type) {
        case 'index:status':
          setStatus(msg.payload);
          if (msg.payload.available && !msg.payload.running && shouldQueryIndex(latestQuery.current)) {
            postToExtension({ type: 'index:search', payload: { query: latestQuery.current } });
          }
          break;
        case 'index:results':
          // Drop answers to queries the user has already typed past.
          if (msg.payload.query === latestQuery.current) {
            setResults(msg.payload.results);
            setResultsQuery(msg.payload.query);
          }
          break;
        case 'index:cleaned':
          setCleanMessage(cleanSummary(msg.payload));
          clearTimeout(cleanTimer.current);
          cleanTimer.current = setTimeout(() => setCleanMessage(null), 6000);
          break;
        case 'graph:focus':
          setFocusRequest((prev) => ({ nodeId: msg.payload.nodeId, seq: (prev?.seq ?? 0) + 1 }));
          break;
      }
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      clearTimeout(debounce.current);
      clearTimeout(cleanTimer.current);
    };
  }, []);

  const search = useCallback((query: string) => {
    latestQuery.current = query;
    clearTimeout(debounce.current);
    if (!shouldQueryIndex(query)) {
      setResults([]);
      setResultsQuery('');
      return;
    }
    debounce.current = setTimeout(() => {
      postToExtension({ type: 'index:search', payload: { query } });
    }, 120);
  }, []);

  const reveal = useCallback((r: IndexSearchResult) => {
    postToExtension({
      type: 'symbol:reveal',
      payload: { filePath: r.filePath, qualifiedName: r.qualifiedName, kind: r.kind, line: r.line },
    });
  }, []);

  const clean = useCallback(() => postToExtension({ type: 'index:clean' }), []);

  return { status, results, resultsQuery, search, reveal, clean, cleanMessage, focusRequest };
}
