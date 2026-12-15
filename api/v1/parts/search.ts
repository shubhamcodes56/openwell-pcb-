import { handlePartsSearchRequest } from "../../../host/proxyCore.js";

export const maxDuration = 30;

export async function GET(request: Request) {
  return handlePartsSearchRequest(request);
}
