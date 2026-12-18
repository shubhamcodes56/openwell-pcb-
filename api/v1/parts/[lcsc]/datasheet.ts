import { handlePartDatasheetRequest } from "../../../../host/proxyCore.js";

export const maxDuration = 30;

export async function GET(request: Request) {
  const url = new URL(request.url, "http://127.0.0.1");
  const segments = url.pathname.split("/").filter(Boolean);
  const lcsc = segments.length >= 2 && segments[segments.length - 1] === "datasheet" ? segments[segments.length - 2] : "";
  return handlePartDatasheetRequest(lcsc, request);
}
