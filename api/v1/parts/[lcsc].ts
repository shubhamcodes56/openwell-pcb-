import { handlePartLookupRequest, handlePartsSearchRequest } from "../../../host/proxyCore.js";

export const maxDuration = 30;

export async function GET(request: Request) {
  const url = new URL(request.url, "http://127.0.0.1");
  const segment = url.pathname.split("/").filter(Boolean).pop() ?? "";
  if (segment === "search") {
    return handlePartsSearchRequest(request);
  }
  return handlePartLookupRequest(segment);
}
