import { handleMeRequest } from "../../host/proxyCore.js";

export function GET() {
  return handleMeRequest();
}
