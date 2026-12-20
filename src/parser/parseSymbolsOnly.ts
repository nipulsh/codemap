import * as ts from 'typescript';
import { readFileSync } from 'node:fs';
import { normalizePath } from '../utils/path';
import { extractSymbols } from './extractSymbols';
import { extractDeclarations, type Declaration } from './extractDeclarations';
import type { SymbolInfo } from './types';

export interface SymbolsOnlyResult {
  filePath: string;
  symbols: SymbolInfo[];
  /** Everything declared in the file, for the symbol index. */
  declarations?: Declaration[];
  error?: string;
}

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (filePath.endsWith('.tsx')) {
    return ts.ScriptKind.TSX;
  }
  if (filePath.endsWith('.jsx')) {
    return ts.ScriptKind.JSX;
  }
  if (/\.[cm]?js$/.test(filePath)) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

/**
 * Syntax-only parse for "show me the function names" file expansion.
 * No tsconfig loading and no module resolution, so its cost is just the
 * TypeScript scanner/parser over one file.
 */
export function parseSymbolsOnly(file: {
  absolutePath: string;
  content?: string;
}): SymbolsOnlyResult {
  const filePath = normalizePath(file.absolutePath);
  let content: string;
  try {
    content = (file.content ?? readFileSync(file.absolutePath, 'utf8')).replace(/^﻿/, '');
  } catch (err) {
    return {
      filePath,
      symbols: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  try {
    const sourceFile = ts.createSourceFile(
      filePath,
      content,
      ts.ScriptTarget.Latest,
      true,
      scriptKindFor(filePath),
    );
    const parseDiagnostics = (sourceFile as ts.SourceFile & {
      parseDiagnostics?: readonly ts.Diagnostic[];
    }).parseDiagnostics;
    const syntaxError = parseDiagnostics?.find(
      (d) => d.category === ts.DiagnosticCategory.Error,
    );
    return {
      filePath,
      symbols: extractSymbols(sourceFile),
      declarations: extractDeclarations(sourceFile),
      error: syntaxError
        ? ts.flattenDiagnosticMessageText(syntaxError.messageText, '\n')
        : undefined,
    };
  } catch (err) {
    return {
      filePath,
      symbols: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
