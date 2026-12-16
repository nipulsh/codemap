import { withCodeMapSpan } from '../../../src/runtime/client/index.ts';

export async function loadOrder(id: string): Promise<{ id: string }> {
  return withCodeMapSpan('loadOrder', async () => ({ id }), {
    functionName: 'loadOrder',
    filePath: __filename,
  });
}
