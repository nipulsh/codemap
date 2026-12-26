import { findUser } from '../../../src/service';

export async function GET() {
  return Response.json(findUser('all'));
}

export const POST = async () => Response.json(findUser('new'));

export function helper() {
  return 1;
}
